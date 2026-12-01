// 커버리지 검증: 새로 전송된 정책에서 추출한 규칙들이 기존 데이터베이스로 시연할 수 있는지 확인합니다.
//
// [왜 이 단계가 필요한지 — 두 번째 장애점의 올바른 해결책] 사용자의 원래 생각은 '정책을 재전송한 후 데이터베이스를 편집해야 한다'는 것이었으며, 인과관계는
// 맞습니다. 새로운 정책에서 '가구류 30일 환불 가능'이라고 명시했는데 데이터베이스에 가구류 상품이 없으면 해당 규칙이 영원히 실행되지 않아 관리자가 수정 효과를
// 확인할 수 없습니다.
//
// 하지만 해결책은 데이터베이스에 CRUD를 제공하는 것이 아님. 관리자가 orders.items[].productId가 실제 products를 가리킨다는 것을 알아야
// 하므로, 한 곳을 잘못 고치면 전체 시연이 무너집니다. 실제로 필요한 것은【어떤 부분이 부족한지 알려주는 것】: 어떤 카테고리가 부족하고, 어떤 상태가 부족하며,
// 어떤 열거형 값이 부족한지를 아는 것입니다. 무엇을 부족한지 알았으면 데이터를 보충할지 정책(policy)을 수정할지 결정합니다.
//
// 검증 대상 세 가지:
//   1. 의사결정표의 입력 값 도메인: 표에 등장한 각 값이 데이터베이스에 대응하는 데이터가 있는지 확인합니다.
//   2. 열거형: enums 정의된 값들이 실제로 데이터베이스에서 사용되고 있는지 확인합니다.
//   3. 구간 경계: 시간 제한 규칙에서 경계 양쪽에 있는 샘플이 데이터베이스에 있는지 확인합니다.
//
// 최상위 키는 decisions다. 첫 구현에서 guards.tables로 잘못 접근해 한 행도 검사하지 않고 두 도메인 모두 전체 커버리지를 보고했다. 반례 검증
// 스크립트가 TypeError를 내면서 문제가 드러났다. console/test/coverage.test.mjs에서 이 구조를 검사한다.

import { matchesCondition } from '../service/decision-table.mjs'

const CATEGORY_FIELDS = Object.freeze(['category', 'status', 'cabin', 'memberTier'])

// 데이터베이스에서 실제로 사용된 필드 값을 수집합니다.
// [여러 집합을 가로질러 검색해야 함] category는 products에, status는 orders에, cabin은 reservations에,
// memberTier는 users에 있습니다 — 하나의 테이블만 보면 안 됩니다.
function observedValues(db, field) {
  const found = new Set()
  const visit = rows => {
    for (const row of rows || []) {
      if (row && row[field] !== undefined && row[field] !== null) {
        found.add(String(row[field]))
      }
    }
  }
  visit(db.products)
  visit(db.orders)
  visit(db.reservations)
  visit(db.users)
  visit(db.flights)
  // 주문 행의 상품은 카테고리 조회를 위해 테이블을 다시 참조해야 합니다 — '데이터베이스에 가구류 상품이 있는지'는 '고객이 가구를 구매한 적이 있는지'와 같지
  // 않습니다. 후자가 시연 가능한 것입니다.
  for (const order of db.orders || []) {
    for (const line of order.items || []) {
      const product = (db.products || []).find(item => item.productId === line.productId)
      if (product && product[field] !== undefined) found.add(String(product[field]))
    }
  }
  return found
}

// decision table의 한 줄에서 특정 입력 열에 쓰인 구체적인 값을 확인합니다. 리터럴만 인식하며, 비교식(> 3000)과 구간([2..4])은 별도로
// 처리합니다.
function literalOf(condition) {
  if (condition === undefined || condition === null) return null
  const text = String(condition).trim()
  if (!text || text === '-' || text === '*') return null
  if (/^[<>=!]/.test(text) || /\.\./.test(text)) return null
  return text
}

function checkTables(guards, db) {
  const gaps = []
  for (const [tableName, table] of Object.entries(guards.decisions || {})) {
    if (tableName.startsWith('_')) continue
    for (const [index, rule] of (table.rules || []).entries()) {
      for (const [field, condition] of Object.entries(rule.when || {})) {
        const literal = literalOf(condition)
        if (!literal) continue
        // 부울형 입력(hasFlownSegment: 'true')은 데이터베이스를 조회하지 않습니다. 이들은 계산된 값이므로 데이터베이스 필드가 아닙니다.
        if (literal === 'true' || literal === 'false') continue
        if (!CATEGORY_FIELDS.includes(field)) continue
        if (!observedValues(db, field).has(literal)) {
          gaps.push({
            kind: 'table_value',
            table: tableName,
            ruleIndex: index,
            field,
            value: literal,
            detail: `决策表 ${tableName} 第 ${index + 1} 行按 ${field}=${literal} 判定，`
              + `但数据库里没有任何 ${field} 是 ${literal} 的记录 —— 这条规则演示不出来`,
            fix: `往库里加一条 ${field}=${literal} 的记录，或者确认 policy 里真有这一类`,
          })
        }
      }
    }
  }
  return gaps
}

function checkEnums(guards, db) {
  const gaps = []
  for (const [enumName, values] of Object.entries(guards.enums || {})) {
    if (enumName.startsWith('_')) continue
    if (!Array.isArray(values)) continue
    // 열거형 이름과 데이터베이스 필드의 매핑: cabin → cabin, member_tier → memberTier.
    const field = enumName === 'member_tier' ? 'memberTier' : enumName
    if (!CATEGORY_FIELDS.includes(field)) continue
    const observed = observedValues(db, field)
    for (const value of values) {
      if (!observed.has(String(value))) {
        gaps.push({
          kind: 'enum_value',
          enum: enumName,
          value,
          detail: `枚举 ${enumName} 允许 ${value}，但库里没有用到 —— `
            + '客户不可能提出这种情形，这个取值走不到',
          fix: `加一条 ${field}=${value} 的记录`,
        })
      }
    }
  }
  return gaps
}

// [샘플 출처 — decision table의 입력 필드에서 데이터베이스의 조회 방식]
//
// 첫 번째 버전에서는 return_window 테이블만 하드코딩되어 있었기 때문에 항공사의 refundable, delay_compensation,
// change_fee는 모두 검출되지 않았습니다. 또한 '발매 24 시간 이내 무료 반품'이라는 실제 사례는 데이터베이스에 [샘플 0 건] 이지만, 검사 결과는
// '전체 커버리지'로 보고되었습니다.
//
// 일반화된 판단 기준이 변경되었습니다. 이제 '경계 양쪽에 샘플이 있는지' 대신
// [이 줄에 매칭될 수 있는 샘플이 있는지 확인]. 후자가 더 강력하고 간단합니다: 각 테이블의 모든 행은 데이터가 도달할 수 있어야 하며, 도달하지 못하는 행은
// 시연할 수 없습니다.
const SAMPLE_SOURCES = Object.freeze({
  // 배송받은 뒤 경과한 일수는 반품 기한 테이블의 입력값이다. return_window는 상품 유형과 일수를 함께 받으므로 유형별로 묶는다.
  daysSinceDelivery: (db) => {
    const now = Date.now()
    const rows = []
    for (const order of db.orders || []) {
      if (!order.deliveredAt) continue
      const days = Math.floor((now - new Date(order.deliveredAt).getTime()) / 86_400_000)
      for (const line of order.items || []) {
        const product = (db.products || []).find(item => item.productId === line.productId)
        rows.push({ daysSinceDelivery: days, category: product?.category })
      }
    }
    return rows
  },

  // 발권 후 경과 시간. refundable 테이블의 hoursSinceBooking에 해당한다.
  hoursSinceBooking: (db) => {
    const now = Date.now()
    return (db.reservations || []).map(reservation => ({
      hoursSinceBooking: (now - new Date(reservation.bookedAt).getTime()) / 3_600_000,
      cabin: reservation.cabin,
      hasInsurance: String(Boolean(reservation.insurance)),
    }))
  },

  // 항공편 지연 시간 — delay_compensation 테이블의 입력.
  // [지연된 항공편만 선택] 정상 항공편의 delayHours는 undefined 이므로, 이를 '> 8' 과 매칭하면 Number(undefined)가 NaN을
  // 반환하여 항상 매칭되지 않게 됩니다. 결과적으로 모든 행에 대해 '샘플 없음'이 보고되어서 허위 경보가 발생합니다.
  delayHours: (db) => (db.flights || [])
    .filter(flight => flight.status === 'delayed')
    .map(flight => ({ delayHours: flight.delayHours || 0 })),

  // 금액 — refund_authority 테이블의 입력. 주문과 예약 모두 포함됩니다.
  amount: (db) => [
    ...(db.orders || []).map(order => ({ amount: order.total })),
    ...(db.reservations || []).map(reservation => ({ amount: reservation.total })),
  ],
})

// 이 줄에서 '데이터베이스에서 샘플을 가져올 수 있는' 필드들은 무엇인가?
// [한 줄에는 선택 가능 필드와 선택 불가능 필드가 혼재할 수 있음] refundable 테이블은 hoursSinceBooking(선택 가능)과
// hasFlownSegment(계산된 값, 데이터베이스 필드가 아님)을 모두 포함합니다. 선택 가능한 필드가 하나라도 있다면 이 행은 검출 대상이 됩니다 — 해당
// 필드의 샘플로 전체 행을 시도합니다.
function sampleFieldsOf(rule) {
  return Object.keys(rule.when || {}).filter(field => SAMPLE_SOURCES[field])
}

// 이 행의 조건에 맞는 샘플이 저장소에 있는지 확인한다. 구간 경계 포함 여부까지 같은 기준을 적용하도록 decision-table의 matchesCondition을
// 사용한다. 개별 구현은 시간이 지나면 결과가 달라질 수 있다.
function anySampleHits(rule, samples) {
  return samples.some(sample => Object.entries(rule.when || {}).every(([field, condition]) => {
    // 샘플에 해당 필드가 없으면 건너뜁니다 — 이는 계산된 입력(hasFlownSegment 등)이므로, '데이터가 있는지 여부' 판단에는 참여하지 않습니다.
    if (!(field in sample)) return true
    return matchesCondition(condition, sample[field])
  }))
}

function checkBoundaries(guards, db) {
  const gaps = []
  for (const [tableName, table] of Object.entries(guards.decisions || {})) {
    if (tableName.startsWith('_')) continue
    const rules = table.rules || []
    for (const [index, rule] of rules.entries()) {
      // 어떤 조건도 맞지 않을 때 사용하는 기본 행은 검사에서 제외한다.
      if (!Object.keys(rule.when || {}).length) continue

      const fields = sampleFieldsOf(rule)
      if (!fields.length) continue

      // 여러 선택 가능한 필드가 있을 때 샘플을 병합합니다: 첫 번째 필드의 샘플 집합을 사용하며, 해당 집합에는 이미 같은 기록의 다른 필드들이
      // 포함됩니다(SAMPLE_SOURCES 반환 구조 참조).
      const samples = SAMPLE_SOURCES[fields[0]](db)
      if (!samples.length) continue

      if (!anySampleHits(rule, samples)) {
        const shown = Object.entries(rule.when)
          .map(([field, condition]) => `${field} ${condition}`)
          .join('、')
        gaps.push({
          kind: 'no_sample',
          table: tableName,
          ruleIndex: index,
          field: fields[0],
          value: shown,
          detail: `决策表 ${tableName} 第 ${index + 1} 行（${shown}）`
            + '在库里找不到任何能命中它的记录 —— 这条规则演示不出来',
          fix: `造一条满足「${shown}」的记录`,
        })
      }
    }
  }
  return gaps
}

export function checkCoverage(guards, db) {
  if (!guards || !db) {
    throw new TypeError('覆盖度检查需要 guards 与 db 两份数据')
  }
  const gaps = [
    ...checkTables(guards, db),
    ...checkEnums(guards, db),
    ...checkBoundaries(guards, db),
  ]
  // 동일한 field=value가 여러 테이블에 참조될 경우 중복 제거 후 유형별로 정렬합니다. 관리자는 '어떤 항목이 누락되었는지'가 관심사이며, '어떤 행에서
  // 언급되었는지'는 아닙니다.
  const seen = new Map()
  for (const gap of gaps) {
    const key = `${gap.kind}:${gap.field || gap.enum}:${gap.value}`
    if (!seen.has(key)) {
      seen.set(key, { ...gap, sources: [] })
    }
    if (gap.table) seen.get(key).sources.push(`${gap.table} 第 ${gap.ruleIndex + 1} 行`)
  }
  const unique = [...seen.values()]
  return {
    ok: unique.length === 0,
    gaps: unique,
    summary: unique.length === 0
      ? '现有数据能覆盖所有规则，每一条都演示得出来。'
      : `有 ${unique.length} 处规则演示不出来，需要补数据或确认 policy。`,
  }
}
