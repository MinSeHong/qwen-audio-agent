import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { checkCoverage } from '../coverage.mjs'
import { validateDatabase } from '../db-validate.mjs'
import { CustomerService } from '../../service/service.mjs'

const load = (domain, file) => JSON.parse(
  readFileSync(new URL(`../../domains/${domain}/${file}`, import.meta.url), 'utf8'),
)
const guardsOf = domain => load(domain, 'guards.json')
// 【데이터베이스에는 로드된 데이터를 사용해야 합니다. 파일 원문을 사용할 수 없습니다】: 파일 내 deliveredAt는 절대 날짜이고, state-store가
// 로드할 때 _anchorDate를 기준으로 오늘로 평이 이동합니다(anchorToToday 참조). 원문으로 일수를 계산하면 "데이터 생성 당시"의 일수가 되어
// 실행 시점과 불일치합니다. 커버리지 검증은 실행 시점에 해당 규칙을 적용할 수 있는지를 판단하므로 반드시 로드된 데이터를 사용해야 합니다.
const dbOf = domain => new CustomerService().snapshot(`cov-${domain}`, domain).db

// ── 커버리지 ──

test('两个域的初始数据都能覆盖全部规则', () => {
  for (const domain of ['retail', 'airline']) {
    const result = checkCoverage(guardsOf(domain), dbOf(domain))
    assert.equal(result.ok, true,
      `${domain} 有缺口：${result.gaps.map(g => g.detail).join(' / ')}`)
  }
})

test('顶层键是 decisions 不是 tables', () => {
  // 【이 규칙은 실제 버그를 막아줍니다】: 제 첫 번째 버전에서 guards.tables를 기억에 의존해 작성했더니, 전체 검증 로직이 실행되지 않았습니다. 두 도메인
  // 모두 "전체 커버"로 반환되어 '모두 초록색'으로 보였지만, 실제로는 검사가 아예 작동하지 않았던 것입니다.
  const guards = guardsOf('retail')
  assert.ok(guards.decisions, 'guards.decisions 应该存在')
  assert.equal(guards.tables, undefined, '如果这里有 tables，说明结构变了，coverage.mjs 要跟着改')
})

test('policy 引用了库里没有的商品类别时报缺口', () => {
  const guards = structuredClone(guardsOf('retail'))
  guards.decisions.return_window.rules.unshift({ when: { category: 'fresh_food' }, then: 3 })
  const result = checkCoverage(guards, dbOf('retail'))
  assert.equal(result.ok, false)
  const gap = result.gaps.find(item => item.value === 'fresh_food')
  assert.ok(gap, '没报出 fresh_food 这个缺口')
  assert.equal(gap.kind, 'table_value')
  assert.match(gap.detail, /没有任何 category 是 fresh_food/)
})

test('决策表引用了没出现过的订单状态时报缺口', () => {
  const guards = structuredClone(guardsOf('retail'))
  guards.decisions.cancellable.rules.unshift({ when: { status: 'refunding' }, then: 'allow' })
  const result = checkCoverage(guards, dbOf('retail'))
  assert.equal(result.ok, false)
  const gap = result.gaps.find(item => item.value === 'refunding')
  assert.ok(gap)
  // 누락된 값을 참조하는 행을 함께 알려 관리자가 어디를 수정해야 하는지 찾을 수 있게 한다.
  assert.ok(gap.sources.some(text => text.includes('cancellable')))
})

test('枚举里有库里用不到的取值时报缺口', () => {
  const guards = structuredClone(guardsOf('airline'))
  guards.enums.cabin = [...guards.enums.cabin, 'first']
  const result = checkCoverage(guards, dbOf('airline'))
  assert.equal(result.ok, false)
  const gap = result.gaps.find(item => item.value === 'first')
  assert.ok(gap)
  assert.equal(gap.kind, 'enum_value')
})

test('时限改成没有样本能落进去时报缺口', () => {
  // 일반화 후 판정 기준이 바뀌어 테스트도 수정했다. 이전에는 경계 양쪽에 샘플이 필요해 기한을 늘려 모든 샘플이 기한 안에 들면 실패했다. 이제 해당 행에 맞는 샘플
  // 하나만 있으면 되므로 기한을 늘려도 실패하지 않는다.
  //
  // 실제 새로운 판정 기준을 검증할 수 있는 방법은 특정 클래스의 시간 제한을 샘플이 하나도 들어갈 만큼 좁은 구간으로 변경하는 것입니다. 예를 들어, digital
  // 클래스의 수령 일수는 1/2/4/4/23/50으로 설정되어 있는데, 윈도우를 0 일로 변경하면 샘플이 하나도 해당되지 않습니다 (<= 0은 당일 수령을 요구하지만
  // 최소값은 1 일이기 때문입니다).
  const guards = structuredClone(guardsOf('retail'))
  for (const rule of guards.decisions.return_window.rules) {
    if (rule.when?.daysSinceDelivery && rule.when?.category === 'digital') {
      rule.when.daysSinceDelivery = '<= 0'
    }
  }
  const result = checkCoverage(guards, dbOf('retail'))
  assert.equal(result.ok, false, '时限窄到没有样本时应该报缺口')
  const gap = result.gaps.find(item => item.kind === 'no_sample')
  assert.ok(gap, `没报出 no_sample：${result.gaps.map(g => g.kind).join('/')}`)
  assert.match(gap.detail, /找不到任何能命中它的记录/)
})

test('缺口带修复建议，不只报问题', () => {
  const guards = structuredClone(guardsOf('retail'))
  guards.decisions.return_window.rules.unshift({ when: { category: 'fresh_food' }, then: 3 })
  const result = checkCoverage(guards, dbOf('retail'))
  for (const gap of result.gaps) {
    assert.ok(gap.fix, `${gap.detail} 没给修复建议`)
  }
})

test('布尔类输入不查库', () => {
  // hasFlownSegment: 'true'는 데이터베이스에 저장된 필드가 아니라 계산된 값입니다. 이 값을 기준으로 데이터베이스에서 조회하면 가짜 누적을 보고받게
  // 됩니다.
  const result = checkCoverage(guardsOf('airline'), dbOf('airline'))
  assert.ok(!result.gaps.some(gap => gap.value === 'true' || gap.value === 'false'))
})

// ── 데이터베이스 검증 ──

test('两个域的初始数据引用自洽', () => {
  for (const domain of ['retail', 'airline']) {
    const result = validateDatabase(domain, dbOf(domain))
    assert.equal(result.ok, true,
      `${domain} 有问题：${result.errors.map(e => `${e.path} ${e.message}`).join(' / ')}`)
  }
})

test('订单指向不存在的商品会被拦', () => {
  const db = dbOf('retail')
  db.orders[0].items[0].productId = 'P_GONE'
  const result = validateDatabase('retail', db)
  assert.equal(result.ok, false)
  assert.match(result.errors[0].path, /orders\[0\]\.items\[0\]\.productId/)
  // "각 오류의 결과를 명시하라": 단순히 "참조 오류"라고만 하면 관리자가 데모가 어떻게 파손되는지 알 수 없어 이를 진지하게 받아들이지 않을 것입니다.
  assert.match(result.errors[0].hint, /商品名/)
})

test('订单指向不存在的用户会被拦', () => {
  const db = dbOf('retail')
  db.orders[0].userId = 'U_GONE'
  const result = validateDatabase('retail', db)
  assert.equal(result.ok, false)
  assert.match(result.errors[0].hint, /list_orders 会漏掉这笔/)
})

test('主键重复会被拦 —— 它比缺失更隐蔽', () => {
  const db = dbOf('retail')
  db.products[1].productId = db.products[0].productId
  const result = validateDatabase('retail', db)
  assert.equal(result.ok, false)
  assert.match(result.errors[0].message, /主键重复/)
  assert.match(result.errors[0].hint, /find\(\) 只会命中第一条/)
})

test('已签收但没有签收时间会被拦', () => {
  // 반품 기한을 계산할 때 이 값이 필요하다. 값이 없으면 해당 규칙은 기본 행을 따른다.
  const db = dbOf('retail')
  const order = db.orders.find(item => item.status === 'delivered')
  delete order.deliveredAt
  const result = validateDatabase('retail', db)
  assert.equal(result.ok, false)
  assert.match(result.errors[0].message, /没有签收时间/)
})

test('支付方式不在本人名下会被拦', () => {
  const db = dbOf('retail')
  db.orders[0].payment.methodId = 'pm_someone_else'
  const result = validateDatabase('retail', db)
  assert.equal(result.ok, false)
  assert.match(result.errors[0].message, /不在用户/)
})

test('航段指向不存在的航班会被拦', () => {
  const db = dbOf('airline')
  db.reservations[0].segments[0].flightNo = 'CY9999'
  const result = validateDatabase('airline', db)
  assert.equal(result.ok, false)
  assert.match(result.errors[0].message, /指向不存在的航班/)
  assert.match(result.errors[0].hint, /退票与改签的资格判定全部失灵/)
})

test('航班主键是航班号加日期，不是航班号', () => {
  // 동일한 항공편 번호에는 여러 날짜가 있을 수 있습니다. get_flight_status 에서도 이를 동일하게 처리합니다.
  const db = dbOf('airline')
  const first = db.flights[0]
  db.flights[1].flightNo = first.flightNo
  db.flights[1].date = first.date
  const result = validateDatabase('airline', db)
  assert.equal(result.ok, false)
  assert.match(result.errors[0].message, /航班号加日期重复/)
})

test('同航班号不同日期是合法的', () => {
  const db = dbOf('airline')
  db.flights.push({ ...db.flights[0], date: '2026-12-25' })
  const result = validateDatabase('airline', db)
  assert.equal(result.ok, true, '同号不同天被误判成重复了')
})

test('航班缺票价或余量会被拦', () => {
  for (const [field, pattern] of [['prices', /缺少票价/], ['seats', /缺少余量/]]) {
    const db = dbOf('airline')
    delete db.flights[0][field].business
    const result = validateDatabase('airline', db)
    assert.equal(result.ok, false)
    assert.match(result.errors[0].message, pattern)
  }
})

test('预订没有航段会被拦', () => {
  const db = dbOf('airline')
  db.reservations[0].segments = []
  const result = validateDatabase('airline', db)
  assert.equal(result.ok, false)
  assert.match(result.errors[0].message, /一个航段都没有/)
})

test('缺集合时不往下查 —— 否则噪声压过真问题', () => {
  const db = dbOf('retail')
  delete db.products
  const result = validateDatabase('retail', db)
  assert.equal(result.ok, false)
  // 오직 "products가 누락됨"이라는 한 가지 오류만 보고하고, 수십 개의 "상품 없음" 오류는 제외합니다.
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0].message, /缺少集合 products/)
})

test('不是对象或未知域时给明确错误', () => {
  assert.equal(validateDatabase('retail', null).ok, false)
  assert.equal(validateDatabase('retail', []).ok, false)
  assert.match(validateDatabase('nope', {}).errors[0].message, /未知的域/)
})
