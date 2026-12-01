import { readFileSync } from 'node:fs'
import { logToolCall } from '../tool-log.mjs'
import { executeIdentityTool } from './identity/execute.mjs'
import { executeOrdersTool } from './orders/execute.mjs'
import { executeReturnsTool } from './returns/execute.mjs'
import { executeReservationsTool } from './reservations/execute.mjs'

// 도구셋은 도메인별로 조립됩니다. 첫 번째 버전은 전역 싱글톤으로, GROUPS가 세 그룹을 고정하여 두 도메인이 동일한 도구 집합을 공유합니다. 이는 소매만 있는
// 경우엔 문제가 없으나 항공이 추가되면 오류가 발생합니다. 항공 고객 서비스에는 return_items가 필요 없고, 소매 고객 서비스에는
// update_baggages가 필요 없습니다. 모델은 사용하지 않는 도구를 시도하고, 실패 시 데이터 불일치로 인해 원인을 파악하기 어렵습니다.
//
// `identity`는 유일한 크로스 도메인 공유 그룹입니다: 도구 이름이 동일하며 (`verify_identity`) 판정은 `session.domain`에 따라
// `execute` 내부에서 분기됩니다. 자세한 이유는 `identity/execute.mjs`를 참조하세요.

// 실제 검증을 반영한 프런트엔드 허용 기준은 도구 호출 한 번으로 한 가지 작업을 끝내며, 외부 서비스에 의존하지 않고, 되돌릴 수 없는 결과를 일으키지 않는 것이다.
//
// 핵심 검증 및 읽기 전용 조회를 프론트엔드로 배치한 이유는 각 워크플로우의 전제 조건이기 때문에 지연이 사용자 경험에 직접적인 영향을 미치기 때문입니다. #291과
// ff1928f에서 저지연 제어를 프론트엔드로 이전시킨 것도 이 원리입니다.
//
// 라이브러리 클래스는 여기에 없습니다: 백엔드를 거쳐야 `auth_required`로 작업을 대기시켜 고객 승인을 받을 수 있기 때문입니다. 프론트엔드 도구는 이
// 메커니즘이 없으므로, 확인은 프롬프트에 의존해야 하는데 그것은 유지할 수 없습니다.
const FRONTEND_BY_DOMAIN = Object.freeze({
  retail: Object.freeze([
    'verify_identity',
    'identity_status',
    'list_orders',
    'get_order',
    'check_variant',
    // 상담원 연결은 프런트엔드에서 처리한다. 고객이 직접 요청하면 승인이 된 셈이고, 결제 없이 한 번의 호출로 끝난다. 백엔드로 보내면 A2A 왕복이 한 번 추가돼
    // 연결을 기다려야 한다.
    'transfer_to_human',
  ]),
  airline: Object.freeze([
    'verify_identity',
    'identity_status',
    'list_reservations',
    'get_reservation',
    'get_flight_status',
    // search_flights: 이 함수는 프론트엔드에서 호출해야 합니다. 처음에 이 부분을 놓쳤습니다. 이 함수는 읽기 전용이며, 단계를 하나씩 처리하고, 금액을
    // 변경하지 않으며, 되돌릴 수 없습니다. 따라서 논리적으로도 여기가 맞습니다. 더 실용적인 이유는 이 함수가 리스케줄링 프로세스에서 몇 번의 일시 정지가 발생하는지를
    // 결정하기 때문입니다.
    //
    //   백엔드에서만 처리할 때: 백엔드 작업 시작 → 항공편 3개 검색 → 고객이 항공편을 선택할 때까지 일시 중지 → 재개.
    //            → 미리보기 → 승인을 기다리며 다시 일시 중지. 총 두 번 멈춘다.
    //   프런트엔드에 배치한 경우 검색 결과를 고객에게 읽고, 고객이 선택하면 백그라운드 작업을 시작해 미리보기를 제공한다.
    //            → 한 번만 일시정지 (실제로 승인해야 할 경우)
    //
    // 백그라운드에는 여전히 전체 집합이 있으므로 프론트엔드 변경에 영향을 주지 않습니다.
    'search_flights',
    // 두 도메인 모두 프론트엔드에서 처리합니다 — 이유는 리테일 섹션에 있습니다.
    'transfer_to_human',
  ]),
})

// 기존 참조 호환성: `console/surfaces.mjs`와 몇몇 테스트에서 이 이름을 사용하여 백색 명단 (whitelist)을 설정합니다.
// 도메인을 나눈 뒤에도 소매 도구만 필요한 코드가 있으므로 기존 이름을 명시적인 별칭으로 둔다. 호출하는 곳마다 FRONTEND_BY_DOMAIN.retail을 쓰는
// 것보다 의도가 드러난다.
export const FRONTEND_TOOL_NAMES = FRONTEND_BY_DOMAIN.retail

// MCP 표준 라벨링과 비표준 monetaryHint 추가. destructiveHint는 "복원 불가능"을, monetaryHint는 "금전 관련"을 표현합니다 —
// 고객 서비스 시나리오에서는 이 두 개념을 반드시 구분해야 합니다:
//   modify_address로 바꾼 주소는 다시 수정할 수 있고 결제도 발생하지 않지만 잘못 입력하면 상품이 엉뚱한 곳으로 배송된다.
//   cancel_order: 취소 주문 (복원 불가) 및 결제 금액 관련 설정은 이 두 필드를 기반으로 '프론트엔드 직접 출력 여부'에 대한 자동 제안을 제공합니다.
//
// transfer_to_human에서 destructive 표시를 제거했다. 예전에는 대화를 넘기는 작업을 되돌릴 수 없다는 이유로 표시했지만, 여기서
// destructiveHint는 auth_required로 고객 승인을 기다릴지 결정한다. 고객이 직접 상담원 연결을 요청하면 이미 승인한 것이므로 이때 A2A
// 왕복을 추가해 기다리게 할 필요가 없다.
const READ_ONLY = new Set([
  'identity_status', 'list_orders', 'get_order', 'check_variant',
  'list_reservations', 'get_reservation', 'get_flight_status', 'search_flights',
])
const DESTRUCTIVE = new Set([
  'cancel_order', 'return_items', 'exchange_items',
  'cancel_reservation', 'update_flights', 'update_cabin',
])
const MONETARY = new Set([
  'cancel_order', 'return_items', 'exchange_items',
  'cancel_reservation', 'update_flights', 'update_cabin', 'update_baggages',
  'send_certificate',
])

function loadManifest(name) {
  return JSON.parse(readFileSync(new URL(`./${name}/manifest.json`, import.meta.url), 'utf8'))
}

// identity 그룹이 두 도메인에서 공유되지만, verify_identity의 인자는 두 도메인마다 다릅니다(리테일=이메일/성함+우편번호,
// 항공=회원번호/성함+신분증 후 4 자리). 처음에는 domain을 전달하지 않아 두 도메인이 모두 리테일 스타일을 가져오게 되었고, 모델은 schema에 따라
// email만 채워 넣었기 때문에 항공 도메인의 검증이【필연적으로 실패】하게 되었습니다. 또한 고객 서비스 담당자는 description을 보고 고객에게「배송 주소
// 우편번호」를 요청했습니다. 실제 재현 사례에서 로그는 args={"email":"CY10023841"}로 확인되었습니다.
function definition(tool, domain) {
  const scoped = tool.byDomain?.[domain]
  if (tool.byDomain && !scoped) {
    // 신규 도메인 추가 시 즉시 실패하는 문제의 근본 원인은 무음 방식으로 리테일 환경으로 회귀되는 데 있습니다. 표면적으로는 모든 도구가 준비되어 있고 호출이
    // 성공적으로 완료되지만, 실제 전달된 파라미터만 오류가 발생하므로 해당 문제를 파악하기가 매우 어렵습니다.
    throw new Error(`${tool.name} 没有为域 ${domain} 定义参数（manifest 的 byDomain 缺这一项）`)
  }
  return Object.freeze({
    name: tool.name,
    title: tool.label,
    description: scoped?.description ?? tool.description,
    inputSchema: scoped?.parameters ?? tool.parameters,
    annotations: {
      readOnlyHint: READ_ONLY.has(tool.name),
      destructiveHint: DESTRUCTIVE.has(tool.name),
      monetaryHint: MONETARY.has(tool.name),
    },
  })
}

function toolGroup(name, execute) {
  const manifest = Object.freeze(loadManifest(name))
  // 디렉토리 이름과 `manifest.domain`이 일치해야 합니다. 일치하지 않으면 레지스트리는 설치되지만, 도구 이름이 잘못된 실행자(executor)에 매핑되어
  // 런타임에 오류가 발생합니다.
  if (manifest.domain !== name || !Array.isArray(manifest.functions)) {
    throw new Error(`Invalid customer-service tool group manifest: ${name}`)
  }
  if (typeof execute !== 'function') {
    throw new TypeError(`Customer-service tool group ${name} requires an executor`)
  }
  const enabled = manifest.functions.filter(tool => tool.enabled !== false)
  return Object.freeze({
    name,
    manifest,
    execute,
    // 각 도메인마다 별도의 인스턴스를 유지합니다. 동일한 그룹 인스턴스가 여러 도메인에 공유되므로 (identity가 바로 그 경우), 정의는 여기서 고정될 수 없습니다
    // — 이것이 항공사가 리테일 스키마를 획득한 이유입니다.
    definitionsFor(domain) {
      return this.definitionsByDomain[domain] || this.definitionsByDomain.retail
    },
    definitionsByDomain: Object.freeze(Object.fromEntries(
      Object.keys(FRONTEND_BY_DOMAIN).map(domain => [
        domain,
        Object.freeze(enabled.map(tool => definition(tool, domain))),
      ]),
    )),
    // 도구(명사)는 도메인과 무관하며, 인덱스 구축 시 어느 복사본을 사용해도 동일합니다 — 오직 스키마만이 도메인을 구분합니다.
    names: Object.freeze(enabled.map(tool => tool.name)),
  })
}

const identityGroup = toolGroup('identity', executeIdentityTool)

// 각 도메인마다 하나의 도구 세트가 있습니다. identity 도구는 양쪽에 모두 존재합니다.
const GROUPS_BY_DOMAIN = Object.freeze({
  retail: Object.freeze([
    identityGroup,
    toolGroup('orders', executeOrdersTool),
    toolGroup('returns', executeReturnsTool),
  ]),
  airline: Object.freeze([
    identityGroup,
    toolGroup('reservations', executeReservationsTool),
  ]),
})

const BY_NAME_BY_DOMAIN = new Map()
for (const [domain, groups] of Object.entries(GROUPS_BY_DOMAIN)) {
  const byName = new Map()
  for (const group of groups) {
    for (const name of group.names) {
      if (byName.has(name)) {
        throw new Error(`Duplicate tool name in ${domain}: ${name}`)
      }
      byName.set(name, group)
    }
  }
  // 백색 목록에 작성되어도 구현되지 않은 도구명은 가장 조용히 남을 수 있는 오류입니다: 설정 대시보드에서 사람이 이름을 수정하면, 레지스트리 측이 이를 따르지 않아
  // 프론트엔드에서 도구가 하나 빠졌지만 아무도 알아채지 못합니다.
  for (const name of FRONTEND_BY_DOMAIN[domain] || []) {
    if (!byName.has(name)) {
      throw new Error(`${domain} 的前台白名单里有未注册的工具：${name}`)
    }
  }
  BY_NAME_BY_DOMAIN.set(domain, byName)
}

export const DOMAINS = Object.freeze(Object.keys(GROUPS_BY_DOMAIN))

export function frontendToolNames(domain = 'retail') {
  return FRONTEND_BY_DOMAIN[domain] || FRONTEND_BY_DOMAIN.retail
}

export function allToolNames(domain = 'retail') {
  const byName = BY_NAME_BY_DOMAIN.get(domain)
  return Object.freeze([...(byName?.keys() || [])])
}

// 구버전 참조 호환성 지원.
export const ALL_TOOL_NAMES = allToolNames('retail')

// 백엔드는 전체 도구를, 프론트엔드는 화이트리스트의 부분집합을 가져옵니다. 이는 '전체 집합과 그 부분집합' 관계이며, 두 개의 상호 배타적인 목록이 아닙니다. 실제
// 테스트 결과: 두 면은 동일한 상태를 읽고 쓰며 동기화됩니다.
export function toolDefinitions(surface, domain = 'retail') {
  const groups = GROUPS_BY_DOMAIN[domain] || GROUPS_BY_DOMAIN.retail
  // domain 매개변수를 반드시 전달해야 합니다. group에서 고정된 값을 사용하면 항공사가 retail 파라미터 스키마를 받을 수 있습니다.
  const all = groups.flatMap(group => group.definitionsFor(domain))
  const whitelist = frontendToolNames(domain)
  return surface === 'frontend'
    ? all.filter(tool => whitelist.includes(tool.name))
    : all
}

// 이곳에서 수출 감사의 증거 수집이 구현됩니다. 감사는 "모델이 말한 숫자가 근거가 있는가"를 판단해야 하며, 그 기준은 도구가 실제로 반환한 내용입니다. 이 지점은
// 모든 도구 호출의 유일한 출로이므로, 여기에 기록함으로써 전체 도구를 포괄하며 20 여 개의 appendAudit 호출 위치를 수정할 필요가 없습니다.
//
// 초기에는 audit 요약본을 읽었는데, 이는 인터페이스에 표시되는 액션 요약("CYR8809 조회")으로 최대 200 자로 잘려서 금액 정보가 전혀 포함되지
// 않았습니다. 그 결과 모델이 【모든】금액을 위반 사항으로 판단하게 되었고, 화면 가득한 오검출 이후에는 실제 위반 사항을 아무도 보지 않게 되었습니다.
function recordOutput(context, result) {
  const content = result?.content
  if (!content || !context?.store?.recordToolOutput) return
  context.store.recordToolOutput(context.sessionId, content)
}

export function executeTool(name, args, context) {
  const domain = context?.domain || 'retail'
  const byName = BY_NAME_BY_DOMAIN.get(domain) || BY_NAME_BY_DOMAIN.get('retail')
  const group = byName.get(name)
  const startedAt = Date.now()
  const payload = args || {}
  if (!group) {
    // [에러는 어떤 도메인인지 명확히 명시해야 합니다.] 그렇지 않으면 "Unknown tool: return_items"가 도구 구현이 누락된 것으로 오해될 수
    // 있으며, 실제로는 항공 도메인에 해당 도구가 존재하지 않기 때문입니다.
    const error = new Error(`${domain} 域没有这个工具：${name}`)
    // 모델이 해당 도메인에 존재하지 않는 도구를 호출한 경우, 이는 도구 매핑 설정 오류 또는 모델의 추측에 의한 호출을 의미합니다. 이러한 호출은 조회 단계에서 예외를
    // 발생시키므로 기록해야 합니다. 기록하지 않으면 로그에는 전혀 흔적이 남지 않아, 오직 예외 스택 트레이스를 통해만 확인할 수 있습니다.
    logToolCall({ name, args: payload, context, error, startedAt })
    throw error
  }
  // 모든 도구 호출이 거치는 최외곽에서 모델이 보낸 원래 인자를 기록한다. audit에는 도구 응답만 남으므로 호출은 됐는데 인자가 없다는 오류의 원인을 찾으려면 이
  // 로그가 필요하다.
  let outcome
  try {
    outcome = group.execute(name, payload, context)
  } catch (error) {
    logToolCall({ name, args: payload, context, error, startedAt })
    throw error
  }
  // 동기 값을 그대로 반환해야 합니다. 동기 처리를 Promise로 감싸면 호출 시맨틱이 변경되므로 주의하세요.
  if (!outcome || typeof outcome.then !== 'function') {
    logToolCall({ name, args: payload, context, result: outcome, startedAt })
    recordOutput(context, outcome)
    return outcome
  }
  return outcome.then(
    result => {
      logToolCall({ name, args: payload, context, result, startedAt })
      recordOutput(context, result)
      return result
    },
    error => {
      logToolCall({ name, args: payload, context, error, startedAt })
      throw error
    },
  )
}
