// DMN 스키마를 기반으로 한 의사결정 테이블 평가기입니다. 입력 열, 규칙 행, 히트 정책, 그리고 기본값 행으로 구성됩니다.
//
// 왜 의사결정표(decision table)를 사용하되, 논리를 코드나 프롬프트에 직접 작성하지 않는가? arXiv 2505.11701(DMN-Guided
// Prompting)에서 지적한 문제와 우리 연구의 핵심 동기는 바로 이것이다:
//   "Since decision logic is typically embedded in prompts, it becomes
//    challenging for end users to modify or refine it."
// 관리자는 프롬프트 내의 로직을 수정할 수 없으며, executor 내부의 `if` 문도 변경할 수 없습니다. 다만 테이블은 수정이 가능합니다.
//
// FEEL의 가장 작은 하위 집합만 구현합니다. 전체 FEEL은 표현식 언어이지만 여기서는 비교, 구간, 리터럴, 와일드카드 네 가지 기능만 포함됩니다. 추가된
// 표현력은 얻을 수 있는 대가를 치르게 하지만, '관리자가 이 표를 이해할 수 있다'는 전제를 무너뜨리기 때문입니다.

// hitPolicy는 여러 행이 동시에 히트되었을 때 어떻게 처리할지 결정합니다. DMN은 더 많은 종류를 정의하지만 여기서는 세 가지만 다룹니다.
export const HIT_POLICY = Object.freeze({
  // 위에서 아래로 평가해 처음 일치하는 행을 반환한다. 규칙이 겹치면 표의 순서가 우선순위를 결정한다.
  FIRST: 'first',
  // 규칙이 중복되지 않아야 합니다. 여러 규칙이 일치하면 표에 오류가 있으므로 임의로 하나를 선택하는 대신 직접 에러를 발생시켜야 합니다. 예를 들어, '환불 기간이
  // 30 일과 7일 모두인 경우'와 같은 충돌은 반드시 드러나야 합니다.
  UNIQUE: 'unique',
  // 모든 매칭된 행을 수집합니다. 여러 개의 '인공 개입 조건'이 동시에 충족되는 경우 등에 사용됩니다.
  COLLECT: 'collect',
})

const COMPARATORS = Object.freeze([
  ['<=', (left, right) => left <= right],
  ['>=', (left, right) => left >= right],
  ['<', (left, right) => left < right],
  ['>', (left, right) => left > right],
  ['==', (left, right) => left === right],
  ['!=', (left, right) => left !== right],
])

// DMN의 구간 표기법: [a..b] 는 닫힌 구간, ]a..b[ 는 열린 구간으로 혼용 가능. "7일 이내"와 "7 일을 초과한 경우"의 경계는 하루 차이가 두
// 가지 다른 비즈니스 결과를 내므로, 열림/닫힘을 정확하게 표현할 수 있어야 하며, 모두 닫힌 구간으로 취급해서는 안 됨.
const RANGE = /^([[\]])\s*(-?\d+(?:\.\d+)?)\s*\.\.\s*(-?\d+(?:\.\d+)?)\s*([[\]])$/

export class DecisionTableError extends Error {
  constructor(message, { table, rule } = {}) {
    super(message)
    this.name = 'DecisionTableError'
    this.table = table
    this.rule = rule
  }
}

// 와일드카드 여부는 독립된 함수로 판정한다. 일치할 수 없는 값을 넣어 추정하려고 첫 구현에서 Symbol을 사용하자 Number(Symbol)이 TypeError를
// 던졌다. 이 예외가 isCatchAll 안에서 발생해 표 전체를 평가할 수 없게 됐다.
function isWildcard(condition) {
  if (condition === undefined || condition === null) return true
  const text = String(condition).trim()
  return !text || text === '-' || text === '*'
}

// `console/coverage.mjs`에서 "이 줄을 타격할 수 있는 샘플이 있는지"를 판단하려면, 동일한 매칭 로직을 사용해야 합니다. 각기 별도로 작성하면
// 구간 포함 여부나 타입 변환 같은 세부 사항에서 차이가 생길 수 있으며, 그 결과 커버리지 보고서는 "샘플 존재"라고 표시하는 반면 실제 실행 시에는 "타격되지
// 않음"으로 판정되는 불일치가 발생할 수 있습니다.
export function matchesCondition(condition, value) {
  // 필드 생략, '-' 또는 빈 문자열은 어떤 값과도 일치하는 와일드카드다. 모든 열이 와일드카드인 행이 기본 행이다.
  if (isWildcard(condition)) return true
  const text = String(condition).trim()

  const range = text.match(RANGE)
  if (range) {
    const [, open, low, high, close] = range
    const numeric = Number(value)
    if (!Number.isFinite(numeric)) return false
    const lowOk = open === '[' ? numeric >= Number(low) : numeric > Number(low)
    const highOk = close === ']' ? numeric <= Number(high) : numeric < Number(high)
    return lowOk && highOk
  }

  for (const [token, compare] of COMPARATORS) {
    if (!text.startsWith(token)) continue
    const operand = text.slice(token.length).trim()
    const right = Number(operand)
    // 비교 연산자 뒤에 숫자가 아닌 값이 오면 문자열로 비교되므로, `'== apparel'`과 같은 표현도 사용할 수 있습니다.
    if (!Number.isFinite(right)) return compare(String(value), operand)
    const left = Number(value)
    return Number.isFinite(left) ? compare(left, right) : false
  }

  // - 연산자가 없음: 리터럴 값이 서로 같으면 일치한다. 숫자 (30)와 문자열 ("30")도 일치하며, 이는 JSON 설정에서 관리자가 두 가지 형태 중 하나로
  // 작성할 수 있기 때문이다.
  if (typeof value === 'number' && String(value) === text) return true
  return String(value) === text
}

function matchesRule(rule, inputs) {
  const when = rule.when || {}
  return Object.keys(when).every(key => matchesCondition(when[key], inputs[key]))
}

// 기본 행은 when이 비어 있거나 모든 조건이 와일드카드인 행이다. 기본 행이 없으면 어느 규칙에도 해당하지 않는 입력에 undefined를 반환하고, 호출자가
// 이를 제한 없음으로 해석해 통과시킬 수 있다.
function isCatchAll(rule) {
  const when = rule.when || {}
  const keys = Object.keys(when)
  if (!keys.length) return true
  return keys.every(key => isWildcard(when[key]))
}

export function validateTable(table, name = 'table') {
  if (!table || typeof table !== 'object') {
    throw new DecisionTableError(`Decision table ${name} is missing`, { table: name })
  }
  if (!Array.isArray(table.rules) || !table.rules.length) {
    throw new DecisionTableError(`Decision table ${name} has no rules`, { table: name })
  }
  const policy = table.hitPolicy || HIT_POLICY.FIRST
  if (!Object.values(HIT_POLICY).includes(policy)) {
    throw new DecisionTableError(
      `Decision table ${name} has unknown hit policy: ${policy}`, { table: name },
    )
  }
  for (const [index, rule] of table.rules.entries()) {
    if (rule.then === undefined) {
      throw new DecisionTableError(
        `Decision table ${name} rule ${index + 1} has no outcome`, { table: name, rule: index + 1 },
      )
    }
  }
  // collect 전략은 결과 하나만 고르지 않으므로 기본 행이 의미가 없다.
  if (policy !== HIT_POLICY.COLLECT && !table.rules.some(isCatchAll)) {
    throw new DecisionTableError(
      `Decision table ${name} has no catch-all rule; an uncovered input would silently return nothing`,
      { table: name },
    )
  }
  return true
}

export function evaluate(table, inputs = {}, name = 'table') {
  validateTable(table, name)
  const policy = table.hitPolicy || HIT_POLICY.FIRST
  const hits = table.rules
    .map((rule, index) => ({ rule, index }))
    .filter(entry => matchesRule(entry.rule, inputs))

  if (policy === HIT_POLICY.COLLECT) {
    return {
      matched: hits.length > 0,
      outcomes: hits.map(entry => entry.rule.then),
      rules: hits.map(entry => entry.index + 1),
      reasons: hits.map(entry => entry.rule.reason).filter(Boolean),
    }
  }

  if (policy === HIT_POLICY.UNIQUE) {
    // 기본 행은 설계상 다른 행과 겹치므로 제외한 뒤 일치한 행을 센다. 기본 행과의 중복을 충돌로 보지 않는다.
    const specific = hits.filter(entry => !isCatchAll(entry.rule))
    if (specific.length > 1) {
      throw new DecisionTableError(
        `Decision table ${name} is declared unique but rules `
        + `${specific.map(entry => entry.index + 1).join(', ')} all match`,
        { table: name },
      )
    }
  }

  const chosen = hits[0]
  if (!chosen) return { matched: false, outcome: undefined, rule: null, reason: null }
  return {
    matched: true,
    outcome: chosen.rule.then,
    rule: chosen.index + 1,
    reason: chosen.rule.reason || null,
    // 호출자는 기본 행으로 허용했는지 개별 규칙으로 허용했는지 구분해야 한다. 감사에서 두 경우의 의미가 다르다.
    viaCatchAll: isCatchAll(chosen.rule),
  }
}
