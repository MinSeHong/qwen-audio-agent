import { readFileSync } from 'node:fs'
import { evaluate, validateTable } from './decision-table.mjs'

// `guards.json` 파일의 로드 및 평가 진입점입니다. executor가 이를 통해 판정합니다 — 이는 "관리자가 설정을 변경하면 실제 동작이 달라진다"는
// 논리가 구현되는 핵심 지점입니다.
//
// 설계상 가장 중요한 규칙: 누락된 선언은 기본값으로 허용한다. 이전 라운드에서 '도구 레벨 상태 머신'을 하지 않는 것이 타당함을 논증했는데, 그 이유는 사전
// 조건이 시나리오마다 달라서 하드코딩하면 도구 정의에 시나리오 차이가 고정되어버리고, 열거가 불완전할 경우 해당 시나리오를 사용할 수 없기 때문이다. 구성화가 앞의
// 두 문제를 해결했고, 세 번째 문제는 이 기본값 행위로 해결한다 — preconditions에 선언되지 않은 도구는 여전히 실행되지만 보호 단계 하나가 줄어든다.
// 따라서 '열거 불완전'은 '기능 부재'에서 '보호 부재'로 퇴화되어 수용 가능한 비용이 된다.

const GUARD_FILES = Object.freeze({
  retail: new URL('../domains/retail/guards.json', import.meta.url),
  airline: new URL('../domains/airline/guards.json', import.meta.url),
})

const EMPTY = Object.freeze({
  version: 0,
  domain: '',
  preconditions: Object.freeze({}),
  decisions: Object.freeze({}),
  enums: Object.freeze({}),
  thresholds: Object.freeze({}),
})

// 캐싱 비활성화: guards.json 설정 후 다음 도구 호출 시 즉시 새 규칙이 반영됩니다. 파일 크기가 몇 KB 수준이므로, 한 번 읽는 비용보다
// '인터페이스에는 성공 표시되지만 실제로는 이전 규칙이 실행되는' 위험이 훨씬 큽니다. 설정 대시보드는 원자적 rename를 통해 파일을 작성하므로, 여기서는 반쪽
// JSON을 읽을 일이 없습니다.

// - 접두사 `_`가 붙은 키는 주석이며 설정 항목이 아닙니다. JSON은 주석을 지원하지 않지만, 이 파일들은 사람이 읽고 수정하는 것이므로 각 테이블 옆에 "왜
// 이렇게 정렬했는지"를 설명하는 것이 별도의 문서보다 유용합니다. _ 접두사를 사용하는 것은 JSON Schema 생태계에서 통용되는 관례입니다.
function isComment(key) {
  return key.startsWith('_')
}

function withoutComments(source) {
  const out = {}
  for (const [key, value] of Object.entries(source || {})) {
    if (!isComment(key)) out[key] = value
  }
  return out
}

export function loadGuardsFrom(url, domain) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(url, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return EMPTY
    throw new Error(`guards.json for ${domain} is not valid JSON: ${error.message}`)
  }
  const decisions = withoutComments(parsed.decisions)
  // 각 테이블을 로딩 시점에 검증합니다. 그렇지 않으면, 덮어쓰지 않은 입력이 해당 테이블에 도달할 때까지 결여된 기본 행이 발견되지 않아 호출 중 오류가 발생할 수
  // 있습니다.
  for (const [name, table] of Object.entries(decisions)) {
    validateTable(table, `${domain}.${name}`)
  }
  return Object.freeze({
    version: parsed.version || 1,
    domain: parsed.domain || domain,
    preconditions: Object.freeze(withoutComments(parsed.preconditions)),
    decisions: Object.freeze(decisions),
    enums: Object.freeze(withoutComments(parsed.enums)),
    thresholds: Object.freeze(withoutComments(parsed.thresholds)),
  })
}

export function loadGuards(domain) {
  const url = GUARD_FILES[domain]
  return url ? loadGuardsFrom(url, domain) : EMPTY
}

// 기존 호출 호환성 유지. loadGuards가 이제 매번 파일을 읽도록 변경되었으므로, 여기서는 별도의 작업이 필요 없습니다.
export function clearGuardCache() {}

// 회의에서 이미 확정된 사실들입니다. preconditions의 requires는 이 이름들 중 선택하여 설정합니다.
// 이름은 안정적이어야 합니다. guards.json에 정의되어 있으므로 이름을 변경하면 기존 모든 설정이 무효화됩니다.
export function sessionFacts(session) {
  return {
    identity_verified: Boolean(session.identity?.verified),
    transferred: Boolean(session.transferred),
  }
}

export function checkPreconditions(guards, tool, session) {
  const rule = guards.preconditions?.[tool]
  // 선언하지 않은 항목은 차단하지 않는다. 파일 상단의 설명을 참고한다.
  if (!rule) return { ok: true }
  const facts = sessionFacts(session)
  const missing = (rule.requires || []).filter(fact => !facts[fact])
  if (!missing.length) return { ok: true }
  return {
    ok: false,
    missing,
    // `onMissing` 필드는 현재 `refuse`만 지원합니다. 이 필드를 유지한 이유는 "경고 기록 후 통과"가 실제 가능한 옵션이기 때문입니다. 읽기 전용
    // 도구는 특정 시나리오에서 먼저 조회하고 나중에 검증하는 방식을 허용할 수 있습니다.
    action: rule.onMissing || 'refuse',
    message: rule.message || `需要先满足 ${missing.join('、')} 才能执行 ${tool}。`,
    policyLine: rule.policyLine ?? null,
  }
}

export function decide(guards, name, inputs) {
  const table = guards.decisions?.[name]
  if (!table) {
    // 결정 표가 누락되었을 때 무조건 통과시키면 안 됩니다. 이는 '자격 판단' 단계를 삭제하는 것과 같습니다. unavailable를 반환하여 호출자가 명시적으로
    // 처리할 수 있도록 하세요(보통은 인공 개입으로 전환).
    return { available: false, outcome: null, reason: `没有配置 ${name} 决策表` }
  }
  const result = evaluate(table, inputs, `${guards.domain}.${name}`)
  return {
    available: true,
    outcome: result.outcome,
    reason: result.reason,
    rule: result.rule,
    viaCatchAll: result.viaCatchAll,
    policyLine: table.policyLine ?? null,
  }
}

export function enumValues(guards, name) {
  const values = guards.enums?.[name]
  return Array.isArray(values) ? values : null
}

// 단일 값 임계값 (수하물 요금, 보험료, 무료 환불 창구)에 대해 각각 별도의 의사결정표를 생성할 필요는 없습니다. 값을 찾을 수 없을 때는 예외를 던지는 대신
// fallback을 반환해야 합니다: 하나의 요금 정보가 없더라도 전체 통화 연결이 끊기지 않아야 합니다.
export function threshold(guards, name, fallback = null) {
  const value = guards.thresholds?.[name]
  return typeof value === 'number' ? value : fallback
}
