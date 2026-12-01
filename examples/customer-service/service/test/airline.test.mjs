import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { decide, enumValues, loadGuards, threshold } from '../guards.mjs'
import { toolDefinitions } from '../tools/registry.mjs'
import { CustomerService } from '../service.mjs'

const db = JSON.parse(readFileSync(
  new URL('../../domains/airline/db.json', import.meta.url), 'utf8',
))
const guards = loadGuards('airline')

// 데이터 무결성.

test('用户与订单的引用自洽', () => {
  const users = new Set(db.users.map(user => user.userId))
  for (const item of db.reservations) {
    assert.ok(users.has(item.userId), `${item.reservationId} 的 userId 不存在`)
  }
})

test('订单里的航班号都能找到航班', () => {
  const flights = new Set(db.flights.map(flight => flight.flightNo))
  for (const item of db.reservations) {
    for (const segment of item.segments) {
      assert.ok(flights.has(segment.flightNo),
        `${item.reservationId} 引用了不存在的航班 ${segment.flightNo}`)
    }
  }
})

test('订单支付方式属于下单用户', () => {
  const owned = new Map(db.users.map(user => [
    user.userId, new Set(user.paymentMethods.map(method => method.id)),
  ]))
  for (const item of db.reservations) {
    assert.ok(owned.get(item.userId).has(item.payment.methodId),
      `${item.reservationId} 用了不属于 ${item.userId} 的支付方式`)
  }
})

test('订单总额与航班票价对得上', () => {
  const priceOf = new Map(db.flights.map(flight => [flight.flightNo, flight.prices]))
  for (const item of db.reservations) {
    const fare = item.segments.reduce(
      (acc, segment) => acc + priceOf.get(segment.flightNo)[item.cabin], 0,
    )
    const insurance = item.insurance ? 60 * item.passengers.length : 0
    assert.equal(
      Math.round(item.total * 100), Math.round((fare + insurance) * 100),
      `${item.reservationId} 总额 ${item.total} 与票价${insurance ? '+保险' : ''} ${fare + insurance} 不符`,
    )
  }
})

test('舱位与会员等级都在枚举内', () => {
  const cabins = new Set(enumValues(guards, 'cabin'))
  const tiers = new Set(enumValues(guards, 'member_tier'))
  for (const item of db.reservations) {
    assert.ok(cabins.has(item.cabin), `${item.reservationId} 舱位 ${item.cabin} 不在枚举内`)
  }
  for (const user of db.users) {
    assert.ok(tiers.has(user.memberTier), `${user.userId} 会员等级不在枚举内`)
  }
})

// 시나리오 커버리지. 한 유형이라도 누락되면 해당 시연을 진행할 수 없다.

test('场景覆盖：三个舱位都有订单', () => {
  const cabins = new Set(db.reservations.map(item => item.cabin))
  for (const wanted of ['basic_economy', 'economy', 'business']) {
    assert.ok(cabins.has(wanted), `缺少 ${wanted} 的订单`)
  }
})

test('场景覆盖：三个会员等级都有用户', () => {
  const tiers = new Set(db.users.map(user => user.memberTier))
  for (const wanted of ['regular', 'silver', 'gold']) {
    assert.ok(tiers.has(wanted), `缺少 ${wanted} 会员`)
  }
})

test('场景覆盖：延误落在补偿的不同档位', () => {
  const delays = db.flights.filter(f => f.status === 'delayed').map(f => f.delayHours)
  assert.ok(delays.some(h => h <= 2), '缺少「不够补偿门槛」的延误')
  assert.ok(delays.some(h => h > 4 && h <= 8), '缺少 400 元档的延误')
})

test('场景覆盖：有被航司取消的航班、有已飞的航班', () => {
  assert.ok(db.flights.some(f => f.status === 'cancelled'), '缺少取消的航班')
  assert.ok(db.flights.some(f => f.status === 'flown'), '缺少已飞的航班')
})

test('预订的乘客信息和持有人对得上', () => {
  // CYR8810는 나중에 추가된 고가 예약으로, passengers 블록이 조우에서 복사되어 이름 변경이 누락되었습니다. 이로 인해 손리는 검증 통과 후 자신의
  // 항공권 페이지에 "승객: 조우"로 표시됩니다. 이 오류는 예외를 발생시키지 않으며, 실제 사람이 읽어낼 때만 드러납니다. 해당 오류는 '환불 권한 초과 시 수동
  // 처리'라는 주요 데모 경로에 정확히 위치해 있습니다.
  //
  // 다른 사람을 대신해 항공권을 예약하는 사례를 추가할 때는 해당 데이터에 _note로 이유를 명시하고 그 _note에 따라 허용하도록 검사를 고친다. 설명 없는
  // 불일치를 그대로 허용하지 않는다.
  for (const item of db.reservations) {
    const holder = db.users.find(user => user.userId === item.userId)
    const names = item.passengers.map(passenger => passenger.name)
    assert.ok(names.includes(holder.name),
      `${item.reservationId} 的持有人是 ${holder.name}，乘客却只有 ${names.join('、')}`)
    const self = item.passengers.find(passenger => passenger.name === holder.name)
    assert.equal(self.idTail, holder.idTail,
      `${item.reservationId} 里 ${holder.name} 的证件后四位和用户档案不一致`)
  }
})

test('延误航班的日期都在锚点之前，也就是「已经发生过」', () => {
  // 지연은 이미 발생한 사실입니다: 미래의 항공편이 몇 시간 지연되었는지 미리 알 수 없습니다. 원래 4 개의 지연된 날짜는 모두 앵커 포인트 이후에 위치해 있었으며,
  // 실제 시간으로 평행 이동하면 향후 2 주 내에 해당됩니다 — 고객 서비스 담당자는 "9월 24일 편이 5 시간 지연되었습니다"라고 말하게 되는데, 그날은 아직 오지
  // 않았습니다.
  //
  // 날짜는 `_anchorDate`와 직접 비교하며 `Date.now()` 와는 비교하지 않습니다. 저장된 날짜는 이동 전의 원본 날짜이므로, 테스트 실행 시간과 앵커
  // 포인트 간의 차이가 이 단언에 영향을 주지 않습니다.
  const anchor = db._anchorDate.slice(0, 10)
  for (const flight of db.flights.filter(item => item.status === 'delayed')) {
    assert.ok(flight.date < anchor,
      `${flight.flightNo} 标着延误 ${flight.delayHours} 小时，日期 ${flight.date} 却不早于锚点 ${anchor}`)
  }
})

test('每条有预订挂着的航线都还有未来的可订航班', () => {
  // 지연 항공편을 과거로 옮기니 CAN→CTU의 네 항공편이 모두 과거편이 되어 예약 가능한 편이 사라졌다. CYR8803과 CYR8807 모두 이 노선이어서 변경할
  // 항공편을 검색하면 빈 결과가 나왔다. 데이터의 내부 정합성과 실제 시나리오의 실행 가능성을 각각 검사한다.
  const anchor = db._anchorDate.slice(0, 10)
  const routes = new Set()
  for (const item of db.reservations) {
    for (const segment of item.segments) {
      const flight = db.flights.find(candidate => candidate.flightNo === segment.flightNo
        && candidate.date === segment.date)
      if (flight) routes.add(`${flight.from}-${flight.to}`)
    }
  }
  for (const route of routes) {
    const [from, to] = route.split('-')
    const future = db.flights.filter(flight => flight.from === from
      && flight.to === to
      && flight.date >= anchor
      && flight.status !== 'flown'
      && flight.status !== 'cancelled'
      && (flight.seats?.economy ?? 0) > 0)
    assert.ok(future.length > 0,
      `航线 ${route} 上有预订，但没有未来的可订航班 —— 改签会搜到空`)
  }
})

test('场景覆盖：有买了保险的订单，也有没买的', () => {
  assert.ok(db.reservations.some(item => item.insurance), '缺少有保险的订单')
  assert.ok(db.reservations.some(item => !item.insurance), '缺少无保险的订单')
})

test('场景覆盖：有航班某个舱位售罄（用于换班时的余量校验）', () => {
  assert.ok(
    db.flights.some(f => Object.values(f.seats).some(n => n === 0)),
    '所有航班所有舱位都有余量，售罄场景测不到',
  )
})

// 결정표.

test('免费行李额：3×3 交叉表九格全对', () => {
  // 이것은 의사결정표 스키마의 평탄한 구성에 대한 핵심 검증입니다. 두 입력 열은 본질적으로 교차 지원되므로 중첩 구조가 불필요합니다.
  const expected = {
    regular: { basic_economy: 0, economy: 1, business: 2 },
    silver: { basic_economy: 1, economy: 2, business: 3 },
    gold: { basic_economy: 2, economy: 3, business: 4 },
  }
  for (const [memberTier, row] of Object.entries(expected)) {
    for (const [cabin, want] of Object.entries(row)) {
      const got = decide(guards, 'free_baggage_allowance', { memberTier, cabin })
      assert.equal(got.outcome, want, `${memberTier} × ${cabin} 应为 ${want}`)
    }
  }
})

test('免费行李额：未覆盖的组合走兜底并标记出来', () => {
  const out = decide(guards, 'free_baggage_allowance', { memberTier: 'platinum', cabin: 'first' })
  assert.equal(out.outcome, 0)
  assert.equal(out.viaCatchAll, true)
  assert.match(out.reason, /没有规定/)
})

test('延误补偿：区间开闭边界精确', () => {
  // 2~4시간은 ]2..4]로 표시한다. 2시간은 제외돼 보상이 없고 4시간은 포함돼 200을 지급한다. 하루나 한 시간 차이에도 처리 결과가 달라지므로 경계값을 각각
  // 검사한다.
  const cases = [[1, 0], [2, 0], [2.5, 200], [4, 200], [4.5, 400], [8, 400], [9, 600]]
  for (const [hours, want] of cases) {
    assert.equal(
      decide(guards, 'delay_compensation', { delayHours: hours }).outcome, want,
      `延误 ${hours} 小时应补 ${want} 元`,
    )
  }
})

test('延误 2 小时命中兜底行，不是 200 那一行', () => {
  // 이 패치는 위의 테스트 그룹의 버그를 수정한 것입니다. 반증 시 `]2..4]`를 `[2..4]`로 변경하면 위의 7개 명제가 모두 통과합니다 —
  // `delayHours=2`는 두 가지 표기법 하에서 최종 결과가 모두 0 이기 때문입니다: 닫힌 구간에서는 3번째 줄을 맞혀야 200이 되지만, 실제로는【4번째
  // 줄의 기본값】이 적용되므로 3번째 줄의 열린/닫힌 구간의 여부는 결과에 영향을 주지 않습니다. 단순히 "값이 0 이다"라고만 명제하면 열린/닫힌 구간을 구분할 수
  // 없으므로, 반드시 "어떤 줄이 맞혔는지"를 명제해야 합니다.
  const at2 = decide(guards, 'delay_compensation', { delayHours: 2 })
  assert.equal(at2.viaCatchAll, true, '延误 2 小时应落到兜底行')
  const at2point5 = decide(guards, 'delay_compensation', { delayHours: 2.5 })
  assert.equal(at2point5.viaCatchAll, false, '延误 2.5 小时应命中具体规则')
  assert.equal(at2point5.outcome, 200)
})

test('延误补偿：上界含、下界不含，逐行核对命中位置', () => {
  // ]4..8] 행에서 4는 제외되어 ]2..4] 행에 속하고, 8은 포함된다.
  const at4 = decide(guards, 'delay_compensation', { delayHours: 4 })
  assert.equal(at4.outcome, 200, '4 小时属于 2-4 档')
  const at8 = decide(guards, 'delay_compensation', { delayHours: 8 })
  assert.equal(at8.outcome, 400, '8 小时属于 4-8 档')
  const at8point1 = decide(guards, 'delay_compensation', { delayHours: 8.1 })
  assert.equal(at8point1.outcome, 600, '超过 8 小时进最高档')
  // 행렬의 행 번호도 일치시켜야 합니다. 그렇지 않으면 "값이 우연히 같음"이 규칙 불일치를 가릴 수 있습니다.
  assert.equal(at4.rule, 3, '4 小时应命中第 3 行')
  assert.equal(at8.rule, 2, '8 小时应命中第 2 行')
  assert.equal(at8point1.rule, 1, '8.1 小时应命中第 1 行')
})

test('退票资格：规则顺序决定结果', () => {
  // 이미 탑승한 경우를 가장 먼저 검사한다. 그렇지 않으면 탑승이 끝난 비즈니스석도 전액 환불 대상으로 잘못 판정한다.
  assert.equal(
    decide(guards, 'refundable', { hasFlownSegment: 'true', cabin: 'business' }).outcome,
    'refuse',
  )
  // 항공사 취소는 반드시 "24 시간 초과"보다 우선되어야 합니다.
  assert.equal(
    decide(guards, 'refundable', {
      flightStatus: 'cancelled', cabin: 'basic_economy', hoursSinceBooking: 100,
    }).outcome,
    'full_refund',
  )
  assert.equal(
    decide(guards, 'refundable', { hoursSinceBooking: 5, cabin: 'basic_economy' }).outcome,
    'full_refund',
  )
  assert.equal(
    decide(guards, 'refundable', { hoursSinceBooking: 100, cabin: 'business' }).outcome,
    'full_refund',
  )
  assert.equal(
    decide(guards, 'refundable', {
      hoursSinceBooking: 100, cabin: 'economy', hasInsurance: 'true',
    }).outcome,
    'full_refund',
  )
  assert.equal(
    decide(guards, 'refundable', { hoursSinceBooking: 100, cabin: 'basic_economy' }).outcome,
    'refuse',
  )
})

test('改签资格：特价经济舱不可改，已飞不可改', () => {
  assert.equal(decide(guards, 'changeable', { cabin: 'basic_economy' }).outcome, 'refuse')
  assert.match(decide(guards, 'changeable', { cabin: 'basic_economy' }).reason, /升舱/)
  assert.equal(decide(guards, 'changeable', { cabin: 'economy' }).outcome, 'allow')
  assert.equal(decide(guards, 'changeable', { cabin: 'business' }).outcome, 'allow')
  assert.equal(
    decide(guards, 'changeable', { cabin: 'business', hasFlownSegment: 'true' }).outcome,
    'refuse',
  )
})

test('改舱位比改签宽松：特价经济舱也能改', () => {
  // 세칙 제4조에 따라 특가 일반석을 포함한 모든 예약의 좌석 등급을 변경할 수 있다. 특가 일반석의 항공편 변경 금지와 혼동하기 쉬우므로 두 규칙을 별도 표에 둔다.
  assert.equal(decide(guards, 'cabin_changeable', {}).outcome, 'allow')
  assert.equal(decide(guards, 'cabin_changeable', { hasFlownSegment: 'true' }).outcome, 'refuse')
})

test('改签手续费按舱位', () => {
  assert.equal(decide(guards, 'change_fee', { cabin: 'economy' }).outcome, 200)
  assert.equal(decide(guards, 'change_fee', { cabin: 'business' }).outcome, 0)
  // -1은 "변경 불가"를 나타내며, "무료(0)"와 구별됩니다.
  assert.equal(decide(guards, 'change_fee', { cabin: 'basic_economy' }).outcome, -1)
})

test('航空的退款上限是 3000，比零售高', () => {
  assert.equal(decide(guards, 'refund_authority', { amount: 2600 }).outcome, 'allow')
  assert.equal(decide(guards, 'refund_authority', { amount: 3001 }).outcome, 'escalate')
  const retail = loadGuards('retail')
  assert.equal(decide(retail, 'refund_authority', { amount: 2600 }).outcome, 'escalate')
})

test('下划线开头的键是注释，不进配置', () => {
  // `guards.json` 파일의 각 테이블 옆에 `_xxx_note` 필드가 배치되어 정렬 이유를 설명합니다. JSON은 주석을 지원하지 않으므로, 이 파일은
  // 사람이 직접 수정해야 하므로 설명이 반드시 해당 테이블과 함께 있어야 합니다.
  for (const key of Object.keys(guards.decisions)) {
    assert.ok(!key.startsWith('_'), `${key} 是注释键，不该被当成决策表`)
  }
  assert.ok(Object.keys(guards.decisions).length >= 7)
})

test('单值阈值从 thresholds 读', () => {
  assert.equal(threshold(guards, 'extra_baggage_fee'), 80)
  assert.equal(threshold(guards, 'insurance_per_passenger'), 60)
  assert.equal(threshold(guards, 'free_cancel_hours'), 24)
  // 요율을 불러올 수 없으면 fallback을 반환한다. 요율 하나가 없다는 이유로 예외를 던져 통화 전체를 중단하지 않는다.
  assert.equal(threshold(guards, 'nope', 999), 999)
})

test('每个订单都能算出免费行李额', () => {
  const tierOf = new Map(db.users.map(user => [user.userId, user.memberTier]))
  for (const item of db.reservations) {
    const out = decide(guards, 'free_baggage_allowance', {
      memberTier: tierOf.get(item.userId),
      cabin: item.cabin,
    })
    assert.equal(typeof out.outcome, 'number', `${item.reservationId} 算不出行李额`)
    assert.equal(out.viaCatchAll, false, `${item.reservationId} 走了兜底，说明组合没覆盖`)
  }
})

// 도구 스키마와 구현이 일치해야 합니다.
// 이 그룹을 왜 보충했는지: 원래 모든 테스트는 service.execute('verify_identity', { memberId })를 직접 호출하여 진행했는데,
// 이는 스키마 계층을 우회한 방식이라 191개 항목 모두 녹색으로 표시되었습니다. 실제 음성 데이터에서는 항공사 인증이 한 번도 성공하지 못했습니다. 모델이 인식하는
// 스키마는 리테일 관련 정보 (email / name+zip) 였기 때문에, 이를 그대로 채워 넣었으므로 도구는 이를 식별할 수 없었습니다.
//
// 판단 기준: 모델은 스키마에서 선언된 필드만 채울 수 있으므로, 스키마의 필드명은 실제로 인식하는 것들과 일치해야 합니다. 양쪽을 서로 대응시켜야 하며, 각각이
// 독립적으로 올바른 것이 아닙니다.

test('航空的 verify_identity schema 声明的是实现真正认的字段', () => {
  const tool = toolDefinitions('frontend', 'airline')
    .find(item => item.name === 'verify_identity')
  const fields = Object.keys(tool.inputSchema.properties)
  assert.deepEqual(fields.sort(), ['idTail', 'memberId', 'name'],
    `航空核验的参数不对：${fields.join('/')} —— 模型只会填 schema 里有的字段`)
  // 항공 schema에 소매 필드를 포함하지 않는다. 이전에 모델이 회원 번호를 email에 입력해 본인 확인이 항상 실패한 적이 있다.
  assert.ok(!fields.includes('email'), 'schema 里还有零售的 email')
  assert.ok(!fields.includes('zip'), 'schema 里还有零售的 zip')
})

test('航空的核验描述不提邮箱和邮编', () => {
  // 모델은 설명(description)에 따라 고객에게 정보를 요청합니다 — 실제로 "배송 주소의 우편번호는 무엇입니까?"라고 말했지만, 항공 고객에게는 배송 주소가
  // 없습니다.
  const tool = toolDefinitions('frontend', 'airline')
    .find(item => item.name === 'verify_identity')
  assert.ok(!/邮箱|邮编/.test(tool.description),
    `航空的核验描述里还有零售话术：${tool.description}`)
  assert.match(tool.description, /会员号/)
  for (const [field, spec] of Object.entries(tool.inputSchema.properties)) {
    assert.ok(!/邮箱|邮编/.test(spec.description),
      `参数 ${field} 的说明里还有零售话术：${spec.description}`)
  }
})

test('schema 里声明的字段，实现拿它真能核验成功', async () => {
  // 이 코드는 두 레이어를 납땜하여 연결합니다. 스키마와 구현 모두 정확하지만 양쪽의 필드명이 일치하지 않아 발생한 버그입니다. 따라서 스키마에서 선언된 필드명을
  // 기준으로 실제 값을 한 번 조회해 확인해야 합니다.
  const service = new CustomerService()
  const call = (args) => service.execute('verify_identity', args,
    { sessionId: 'schema-check', surface: 'frontend', domain: 'airline' })
  const tool = toolDefinitions('frontend', 'airline')
    .find(item => item.name === 'verify_identity')
  const fields = Object.keys(tool.inputSchema.properties)

  const user = db.users[0]
  const byMember = await call({ [fields.find(f => f === 'memberId')]: user.userId })
  assert.equal(byMember.data.verified, true,
    '照 schema 填 memberId 却核验不过 —— schema 与实现对不上')

  const service2 = new CustomerService()
  const byName = await service2.execute('verify_identity',
    { name: user.name, idTail: user.idTail },
    { sessionId: 'schema-check-2', surface: 'frontend', domain: 'airline' })
  assert.equal(byName.data.verified, true,
    '照 schema 填 name+idTail 却核验不过')
})

test('零售那一套没被航空的改动带坏', () => {
  const tool = toolDefinitions('frontend', 'retail')
    .find(item => item.name === 'verify_identity')
  const fields = Object.keys(tool.inputSchema.properties)
  assert.deepEqual(fields.sort(), ['email', 'name', 'zip'])
  assert.match(tool.description, /邮箱/)
})
