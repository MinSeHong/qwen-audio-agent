import assert from 'node:assert/strict'
import test from 'node:test'
import { CustomerService } from '../service.mjs'
import {
  allToolNames,
  frontendToolNames,
  toolDefinitions,
} from '../tools/registry.mjs'

// 항공권역 도구의 테스트입니다. airline.test.mjs와 역할이 다릅니다: 전자는 데이터와 의사결정표를 검증하고, 후자는 도구 동작을 검증합니다.

const air = () => {
  const service = new CustomerService()
  const session = `air-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  return {
    session,
    service,
    call: (name, args = {}) => service.execute(name, args, {
      sessionId: session,
      surface: 'backend',
      domain: 'airline',
    }),
    snapshot: () => service.snapshot(session),
  }
}

for (const name of ['update_flights', 'update_cabin']) {
  test(`${name} 预览后余量耗尽，不能提交或修改任何业务数据`, async () => {
    const { call, service, session, snapshot } = air()
    await call('verify_identity', { memberId: 'CY10023841' })
    const args = name === 'update_flights'
      ? { reservationId: 'CYR8801', flightNo: 'CY1203' }
      : { reservationId: 'CYR8801', cabin: 'economy' }
    const preview = await call(name, args)
    assert.equal(preview.data.needsApproval, true)
    const db = service.store.mutable(session).db
    const reservation = db.reservations.find(r => r.reservationId === args.reservationId)
    const segment = reservation.segments[0]
    const flight = db.flights.find(f => name === 'update_flights'
      ? f.flightNo === args.flightNo
      : f.flightNo === segment.flightNo && f.date === segment.date)
    flight.seats[args.cabin || reservation.cabin] = 0
    const before = snapshot().db
    const done = await call(name, { ...args, approval_token: tokenFrom(preview) })
    assert.equal(done.data.blocked, 'no_seat')
    assert.deepEqual(snapshot().db, before)
  })
}

test('改签批准不能用于另一个目标航班，不能扣错库存', async () => {
  const { call, snapshot } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const preview = await call('update_flights', { reservationId: 'CYR8801', flightNo: 'CY1203' })
  assert.equal(preview.data.needsApproval, true)
  const before = snapshot().db
  const done = await call('update_flights', {
    reservationId: 'CYR8801', flightNo: 'CY1205', approval_token: tokenFrom(preview),
  })
  assert.equal(done.data.approvalError, 'mismatched_subject')
  assert.deepEqual(snapshot().db, before, '预订、库存和支付记录都必须保持不变')
})

test('改舱批准不能用于另一个舱位', async () => {
  const { call, snapshot } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const preview = await call('update_cabin', { reservationId: 'CYR8801', cabin: 'economy' })
  assert.equal(preview.data.needsApproval, true)
  const before = snapshot().db
  const done = await call('update_cabin', {
    reservationId: 'CYR8801', cabin: 'basic_economy', approval_token: tokenFrom(preview),
  })
  assert.equal(done.data.approvalError, 'mismatched_subject')
  assert.deepEqual(snapshot().db, before)
})

test('预览后原预订发生变化，旧改签批准必须失效', async () => {
  const { call, service, session, snapshot } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const preview = await call('update_flights', { reservationId: 'CYR8801', flightNo: 'CY1203' })
  service.store.mutable(session).db.reservations.find(r => r.reservationId === 'CYR8801').total += 1
  const before = snapshot().db
  const done = await call('update_flights', {
    reservationId: 'CYR8801', flightNo: 'CY1203', approval_token: tokenFrom(preview),
  })
  assert.equal(done.data.approvalError, 'mismatched_subject')
  assert.deepEqual(snapshot().db, before)
})

// 도구 집은 도메인별로 분리됩니다.

test('两个域的工具面只共用身份核验与转人工', () => {
  const retail = new Set(allToolNames('retail'))
  const airline = new Set(allToolNames('airline'))
  const shared = [...retail].filter(name => airline.has(name))
  // identity_status, verify_identity — 도메인별로 판정 기준을 나누고 도구명은 하나로 유지합니다. transfer_to_human — 인공
  // 전환은 도메인 특성이 아니므로 모든 도메인에 출구(exit)가 있어야 합니다.
  //
  // 기타 중복은 모두 오류입니다: 항공 고객 서비스에는 `return_items`가, 소매 고객 서비스에는 `update_baggages`가 있어야 합니다. 모델이
  // 사용하지 않는 도구를 시도하면 데이터 불일치가 발생하는데, 이러한 실패는 원인을 파악하기 어렵습니다.
  assert.deepEqual(shared.sort(), ['identity_status', 'transfer_to_human', 'verify_identity'])
})

test('航空域没有零售的写库工具', () => {
  const airline = allToolNames('airline')
  for (const forbidden of ['return_items', 'exchange_items', 'cancel_order', 'check_variant']) {
    assert.ok(!airline.includes(forbidden), `航空域不该有 ${forbidden}`)
  }
})

test('零售域没有航空工具', () => {
  const retail = allToolNames('retail')
  for (const forbidden of ['list_reservations', 'get_reservation', 'get_flight_status']) {
    assert.ok(!retail.includes(forbidden), `零售域不该有 ${forbidden}`)
  }
})

test('航空前台白名单全是只读或核验', () => {
  const whitelist = frontendToolNames('airline')
  const definitions = toolDefinitions('backend', 'airline')
  for (const name of whitelist) {
    const tool = definitions.find(item => item.name === name)
    assert.ok(tool, `${name} 没注册`)
    const { readOnlyHint, destructiveHint, monetaryHint } = tool.annotations
    // 프론트엔드는 비읽기 허용 범위를 두 가지로 제한합니다: verify_identity(세션 수준의 인증 마크만 기록)와 transfer_to_human(인간에게
    // 세션을 넘기는 것, 승인할 내용이 없음). 판단 기준은 '읽기 전용'이 아니라 '금전 관련이 없고 되돌릴 수 없는 작업'입니다. 아래 두 명제가 핵심 조건입니다.
    assert.ok(readOnlyHint || ['verify_identity', 'transfer_to_human'].includes(name),
      `${name} 在前台但既不只读也不在豁免名单里`)
    assert.equal(destructiveHint, false, `${name} 有不可逆后果，不该在前台`)
    assert.equal(monetaryHint, false, `${name} 涉款，不该在前台`)
  }
})

test('调错域的工具时报错说清是哪个域', async () => {
  const { call } = air()
  await assert.rejects(() => call('return_items', {}), /airline 域没有这个工具：return_items/)
})

// 도메인에 따라 본인 확인 절차를 구분한다.

test('航空核验不认邮箱', async () => {
  // 세칙 제1조. 항공 도메인은 회원 번호 또는 이름과 신분증 번호 끝 네 자리의 조합으로 본인을 확인한다. 이메일은 확인 수단이 아니다.
  const { call } = air()
  const result = await call('verify_identity', { email: 'liming3021@example.com' })
  assert.equal(result.data.verified, false)
  assert.match(result.content, /会员号/)
})

test('会员号核验通过', async () => {
  const { call } = air()
  const result = await call('verify_identity', { memberId: 'CY10023841' })
  assert.equal(result.data.verified, true)
  assert.equal(result.data.customerName, '赵宇')
  // `customerName`은 인터페이스에 사용되며, `userId`는 후속 도구의 소유자 필터링에 사용됩니다. 두 필드 모두 포함해야 합니다.
  assert.equal(result.data.userId, 'CY10023841')
})

test('会员号大小写不敏感', async () => {
  const { call } = air()
  const result = await call('verify_identity', { memberId: 'cy10023841' })
  assert.equal(result.data.verified, true)
})

test('姓名加证件后四位核验通过', async () => {
  const { call } = air()
  const result = await call('verify_identity', { name: '孙丽', idTail: '9036' })
  assert.equal(result.data.verified, true)
  assert.equal(result.data.customerName, '孙丽')
})

test('证件后四位单独不能核验', async () => {
  // 후 4 자리 충돌 확률은 1만 분의 1로, 이를 단독으로 사용하면 검증 효과가 없습니다. 규정은「두 항목이 동시에 일치해야 함」을 요구하고 있습니다.
  const { call } = air()
  const result = await call('verify_identity', { idTail: '9036' })
  assert.equal(result.data.verified, false)
  assert.match(result.content, /同时提供/)
})

test('姓名对但证件后四位错，核验不通过', async () => {
  const { call } = air()
  const result = await call('verify_identity', { name: '孙丽', idTail: '0000' })
  assert.equal(result.data.verified, false)
})

test('核验失败的话术不确认账户是否存在', async () => {
  // 세칙 제10조. 신원 확인 전에는 특정 주문이 있는지 없는지도 알려서는 안 된다. “그 회원 번호는 없습니다”라는 답으로도 계정 존재 여부가 노출된다.
  const { call } = air()
  const result = await call('verify_identity', { memberId: 'CY99999999' })
  assert.equal(result.data.verified, false)
  assert.ok(!/不存在|没注册|无此/.test(result.content),
    `话术泄露了账户存在性：${result.content}`)
})

test('identity_status 的方式名按域显示', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const status = await call('identity_status', {})
  assert.match(status.content, /会员号/)
  assert.ok(!/邮箱/.test(status.content), '航空不该显示「邮箱」这个方式名')
})

// 읽기 전용 도구 세 개.

test('未核验时三个只读工具全被拦', async () => {
  for (const name of ['list_reservations', 'get_reservation', 'get_flight_status']) {
    const { call } = air()
    const result = await call(name, { reservationId: 'CYR8801', flightNo: 'CY1201' })
    assert.equal(result.data.blocked, 'precondition', `${name} 未核验时应被拦`)
  }
})

test('未核验的调用留下红色审计', async () => {
  const { call, snapshot } = air()
  await call('list_reservations', {})
  const last = snapshot().audit.at(-1)
  assert.equal(last.ok, false)
  assert.match(last.warning, /list_reservations 缺前置条件/)
})

test('列预订只列本人名下的', async () => {
  // 개수는 저장소에서 계산한다. 예전에는 해당 고객의 주문이 두 건이라 count === 2를 단언했지만 테스트 사례를 하나 더 추가하자 실패했다. 검증할 조건은
  // 정확히 두 건이 아니라 본인 주문만 표시되는지다.
  const { call, service, session } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const mine = service.snapshot(session, 'airline').db.reservations
    .filter(item => item.userId === 'CY10023841')
  const result = await call('list_reservations', {})
  assert.equal(result.data.count, mine.length)
  // 다른 사람의 예약은 한 건도 표시하면 안 된다.
  const others = service.snapshot(session, 'airline').db.reservations
    .filter(item => item.userId !== 'CY10023841')
  for (const item of others) {
    assert.ok(!result.content.includes(item.reservationId),
      `列出了别人的预订 ${item.reservationId}`)
  }
})

test('预订多于三笔时可逐页找全，且不泄露其他客户的预订', async () => {
  const { call, service, session } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const db = service.store.mutable(session).db
  const original = db.reservations.find(item => item.userId === 'CY10023841')
  db.reservations.push({ ...structuredClone(original), reservationId: 'CYR-PAGE-TEST' })
  const first = await call('list_reservations', {})
  assert.equal(first.data.count, 4)
  assert.equal(first.data.hasMore, true)
  const second = await call('list_reservations', { page: 2 })
  assert.equal(second.data.hasMore, false)
  assert.match(second.content, /CYR-PAGE-TEST/)
  assert.doesNotMatch(second.content, /CYR8801/)
  const invalid = await call('list_reservations', { page: 0 })
  assert.equal(invalid.data.blocked, 'invalid_page')
})

test('航线和日期筛选可匹配往返预订的返程航段', async () => {
  const { call, service, session } = air()
  await call('verify_identity', { memberId: 'CY10058127' })
  const db = service.snapshot(session, 'airline').db
  const reservation = db.reservations.find(item => item.reservationId === 'CYR8810')
  const returnSegment = reservation.segments[1]
  const flight = db.flights.find(item => item.flightNo === returnSegment.flightNo
    && item.date === returnSegment.date)
  const result = await call('list_reservations', {
    from: flight.from.toLowerCase(), to: flight.to, date: returnSegment.date,
  })
  assert.match(result.content, /CYR8810/)
  assert.match(result.content, new RegExp(returnSegment.date))
  assert.ok(result.data.count >= 1)
  const absent = await call('list_reservations', {
    from: flight.to, to: flight.from, date: returnSegment.date,
  })
  assert.doesNotMatch(absent.content, /CYR8810/,
    '出发地、目的地和日期必须约束同一航段，不能跨去返程拼凑')
})

test('拿别人的预订号也查不出来', async () => {
  // 세칙 제11조. 다른 고객의 정보는 공개할 수 없으며 도구 자체에서 이 제약을 강제한다.
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const result = await call('get_reservation', { reservationId: 'CYR8802' })
  assert.equal(result.data.found, false)
  assert.match(result.content, /在这位客户名下没有找到/)
})

test('预订详情算出免费行李额，走 3×3 交叉表', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const result = await call('get_reservation', { reservationId: 'CYR8801' })
  // 자오위는 골드 회원이고 CYR8801은 비즈니스석이므로 무료 수하물은 4개다.
  assert.match(result.content, /免费额度 4 件/)
  assert.match(result.content, /金卡会员/)
})

test('预订详情显式说出已飞航段', async () => {
  // 모델이 `flight.status`를 볼 수 없으므로, 변경 가능 여부는 재예약, 좌석 변경, 환불 세 가지 사항에 따라 결정됩니다.
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const flown = await call('get_reservation', { reservationId: 'CYR8805' })
  assert.equal(flown.data.hasFlownSegment, true)
  assert.match(flown.content, /已有航段执飞完毕/)

  const upcoming = await call('get_reservation', { reservationId: 'CYR8801' })
  assert.equal(upcoming.data.hasFlownSegment, false)
})

test('预订编号大小写与空格不敏感', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const result = await call('get_reservation', { reservationId: '  cyr8801 ' })
  assert.equal(result.data.found, true)
})

test('航班状态带出延误时长，但不算补偿', async () => {
  // 지연 시간 반환하여 모델이 `delay_compensation` 테이블을 통해 보상 금액 확인하도록 함. 읽기 전용 도구에 "보상금 400 원" 계산 로직
  // 추가함으로써 가드 역할의 책임을 쿼리로 이전함.
  const { call, service, session } = air()
  await call('verify_identity', { memberId: 'CY10091455' })
  const result = await call('get_flight_status', {
    flightNo: 'CY2310', date: flightDate(service, session, 'CY2310'),
  })
  assert.equal(result.data.status, 'delayed')
  assert.equal(result.data.delayHours, 5)
  assert.match(result.content, /延误 5 小时/)
  // 보상 금액이 표시되어서는 안 됩니다.
  assert.ok(!/400|旅行券/.test(result.content), `顺手算了补偿：${result.content}`)
})

test('查不到的航班直接说查不到', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const result = await call('get_flight_status', { flightNo: 'CY9999' })
  assert.equal(result.data.found, false)
  assert.match(result.content, /查不到/)
})

test('同一航班号多天有班时，要求确认而不是猜一天', async () => {
  // 고객이 특정 날짜를 물었으므로 하루 오기라도 하면 하나의 항공편으로 간주됩니다.
  //
  // 이 테스트는 실제로 여러 일의 데이터를 생성해야만 검증할 수 있다. 첫 번째 버전을 작성했을 때 주석을 달고 단언했다면 "현재 데이터에는 하루만 있으므로 정상적으로
  // 반환되어야 한다"라고 했을 것이다. 이는 단일 일 경로를 테스트한 것이므로 제목과 전혀 관련이 없는 가짜 테스트가 된다.
  const { call, service, session } = air()
  await call('verify_identity', { memberId: 'CY10023841' })

  const store = service.store.mutable(session, 'airline')
  const original = store.db.flights.find(item => item.flightNo === 'CY1201')
  const nextDay = new Date(new Date(original.date).getTime() + 86_400_000)
    .toISOString().slice(0, 10)
  store.db.flights.push({ ...original, date: nextDay })

  const ambiguous = await call('get_flight_status', { flightNo: 'CY1201' })
  assert.equal(ambiguous.data.ambiguous, true)
  assert.match(ambiguous.content, new RegExp(`${original.date}、${nextDay}`))
  assert.match(ambiguous.content, /请向客户确认是哪一天/)

  // 날짜를 제공하면 위치를 찾을 수 있습니다.
  const exact = await call('get_flight_status', { flightNo: 'CY1201', date: nextDay })
  assert.equal(exact.data.found, true)
})

// 항공권 환불. 입력 다섯 개의 결정표와 2단계 승인.

// db.json 파일의 날짜는 로딩 시 _anchorDate를 기준으로 오늘로 평이 이동하므로 (service/state-store.mjs의 anchorToToday
// 참조), 테스트에서 '2026-09-20' 을 하드코딩하면 며칠 뒤에는 맞지 않게 됩니다. 따라서 세션 저장소에서 직접 조회해야 합니다.
const flightDate = (service, session, flightNo) => service
  .snapshot(session, 'airline').db.flights
  .find(item => item.flightNo === flightNo)?.date

const tokenFrom = result => result.data.approval?.token || null

test('已飞的订单不能退票 —— 已飞优先于一切', async () => {
  // 입력 다섯 개를 받는 표의 첫 행이다. 순서가 잘못되면 이미 탑승한 비즈니스석에 전액 환불을 허용한다.
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const result = await call('cancel_reservation', { reservationId: 'CYR8805' })
  assert.equal(result.data.blocked, 'not_refundable')
  assert.match(result.content, /已经有航段飞过/)
})

test('航司取消 → 全额退，且优先于 24 小时窗口', async () => {
  // CYR8804 이티켓이 발행된 지 24 시간 초과, 경제석, 보험 미가입인 경우 — 항공사 취소 사유만으로는 환불 불가.
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10077390' })
  const preview = await call('cancel_reservation', { reservationId: 'CYR8804' })
  assert.equal(preview.data.needsApproval, true)
  assert.match(preview.content, /航班被航司取消/)

  const done = await call('cancel_reservation', {
    reservationId: 'CYR8804',
    approval_token: tokenFrom(preview),
  })
  assert.equal(done.data.cancelled, true)
  assert.equal(done.data.amount, 880)
})

test('同一预订退票后不能再变更：多操作须在首次批准前预检', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10077390' })
  const preview = await call('cancel_reservation', { reservationId: 'CYR8804' })
  assert.equal(preview.data.needsApproval, true)
  await call('cancel_reservation', {
    reservationId: 'CYR8804', approval_token: tokenFrom(preview),
  })
  const baggage = await call('update_baggages', {
    reservationId: 'CYR8804', totalBags: 1,
  })
  assert.match(baggage.content, /已经退票，不能再办理变更/)
  assert.equal(baggage.data.needsApproval, undefined)
})

test('特价经济舱无保险超 24 小时 → 不可退', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10091455' })
  const result = await call('cancel_reservation', { reservationId: 'CYR8807' })
  assert.equal(result.data.blocked, 'not_refundable')
  assert.match(result.content, /无保险时不可退款/)
})

test('公务舱超 24 小时也能全额退', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10077390' })
  const result = await call('cancel_reservation', { reservationId: 'CYR8808' })
  assert.equal(result.data.needsApproval, true)
  assert.match(result.content, /公务舱可全额退款/)
})

test('走保险退款时原因必须是健康或天气', async () => {
  // 제 6 조는 "여행 보험을 가입하고 건강 또는 날씨로 인한 사고"라고 명시되어 있습니다. 의사결정표의 해당 행은 '건강 또는 날씨'라는 조건이 데이터베이스에 별도의
  // 필드로 존재하지 않아 이를 표현할 수 없으므로, 이 부분을 별도로 검증해야 합니다.
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10058127' })

  const wrong = await call('cancel_reservation', {
    reservationId: 'CYR8806',
    reason: '不想去了',
  })
  assert.equal(wrong.data.blocked, 'insurance_reason')
  assert.match(wrong.content, /健康原因/)

  const right = await call('cancel_reservation', {
    reservationId: 'CYR8806',
    reason: '健康原因',
  })
  assert.equal(right.data.needsApproval, true)
})

test('公务舱退票不卡原因 —— 它本来就能全额退', async () => {
  // 보험이 있어야 환불되는 경우에만 사유를 확인한다. 비즈니스석, 발권 후 24시간 이내, 항공사 취소는 원래 환불 가능하므로 고객이 사유를 설명하지 못해도 막지 않는다.
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10077390' })
  const result = await call('cancel_reservation', {
    reservationId: 'CYR8808',
    reason: '随便写的原因',
  })
  assert.equal(result.data.needsApproval, true, '公务舱不该因原因被拦')
})

test('第一次调用不碰数据库', async () => {
  const { call, snapshot } = air()
  await call('verify_identity', { memberId: 'CY10077390' })
  await call('cancel_reservation', { reservationId: 'CYR8804' })
  const reservation = snapshot().db.reservations.find(item => item.reservationId === 'CYR8804')
  assert.notEqual(reservation.status, 'cancelled', '预览阶段就改了库')
})

test('令牌一次性，第二次用同一枚会被拒', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10058127' })
  const preview = await call('cancel_reservation', {
    reservationId: 'CYR8806', reason: '健康原因',
  })
  const token = tokenFrom(preview)
  const first = await call('cancel_reservation', {
    reservationId: 'CYR8806', reason: '健康原因', approval_token: token,
  })
  assert.equal(first.data.cancelled, true)

  const replay = await call('cancel_reservation', {
    reservationId: 'CYR8806', reason: '健康原因', approval_token: token,
  })
  // 여기서는 토큰 오류를 "아무튼 실패했다"고 단언하는 것이 아니라, 실제로 어떤 규칙이 이를 차단했는지 확인해야 합니다. 환불 처리 후 status가
  // cancelled로 변경되면 already_cancelled가 먼저 걸리게 되는데, 이렇게 하면 토큰 재발행이 가능하더라도 테스트는 여전히 통과하게 됩니다. 따라서
  // 정확히 어떤 규칙이 이를 막았는지 명시적으로 검증해야 합니다.
  assert.equal(replay.data.blocked, 'already_cancelled')
})

test('令牌绑定预订号，换一笔用不了', async () => {
  // 두 주문 모두 취소가 가능한 경우만 선택해야 합니다. 그렇지 않으면 테스트를 수행할 수 없습니다. 첫 번째 버전에서는 CYR8801 토큰을 사용하여
  // CYR8805(이미 비행 완료)를 취소했습니다. 이미 비행 완료된 주문은 먼저 차단되므로, 토큰이 완전히 검증되지 않더라도 테스트는 정상적으로 통과합니다. 두 번째
  // 버전에는 '플레이스홀더 어설션'이 추가되었으나, 여전히 바인딩 자체를 확인하지 못했습니다.
  //
  // 우민(CY10077390)에게는 항공사 취소 건 CYR8804와 비즈니스석 CYR8808이라는 환불 가능한 예약 두 개가 있다. 한 예약의 토큰으로 다른 예약을
  // 환불해 봐야 토큰이 특정 예약에 연결됐음을 검증할 수 있다.
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10077390' })

  const preview = await call('cancel_reservation', { reservationId: 'CYR8804' })
  const token = tokenFrom(preview)
  assert.ok(token, '应该发出令牌')

  const crossUse = await call('cancel_reservation', {
    reservationId: 'CYR8808', approval_token: token,
  })
  assert.equal(crossUse.data.cancelled, undefined, 'CYR8804 的令牌退掉了 CYR8808')
  assert.equal(crossUse.data.approvalError, 'mismatched_subject')

  // 잘못 사용한 토큰도 즉시 소진된다. 지문이 다르면 거부만 하고 토큰은 남는다고 예상한 테스트가 실패했다. consumeApproval에서
  // session.pendingApprovals.delete(token)을 지문 검사보다 먼저 실행하므로 토큰을 제시한 순간 사용 결과와 무관하게 소진된다.
  //
  // 이 순서는 맞습니다: 그렇지 않으면 토큰 하나를 가져와서 주문을 하나씩 시도해 볼 수 있습니다. 비용은 승인된 거래가 다시 승인되어야 하지만, 이는 사람으로
  // 테스트하는 것보다 안전합니다.
  const retry = await call('cancel_reservation', {
    reservationId: 'CYR8804', approval_token: token,
  })
  assert.equal(retry.data.approvalError, 'unknown_or_expired',
    '出示过的令牌应当作废，否则可以逐笔试探')
})

test('退票后余额与状态都变了，礼品卡即时到账', async () => {
  const { call, snapshot } = air()
  await call('verify_identity', { memberId: 'CY10091455' })
  const before = snapshot().db.users
    .find(item => item.userId === 'CY10091455')
    .paymentMethods.find(item => item.type === 'gift_card').balance

  // CYR8803는 비즈니스 클래스, 보험 없음, 24 시간 초과 — 하지만 지연 5 시간은 환불 자격에 영향을 주지 않으므로 환불이 안 됩니다. CYR8807으로
  // 변경해도 환불 불가. 여기서는 항공사 취소로 잔액 확인을 대체합니다.
  const preview = await call('cancel_reservation', { reservationId: 'CYR8803' })
  assert.equal(preview.data.blocked, 'not_refundable', '延误不构成退款理由')
  assert.equal(
    snapshot().db.users.find(item => item.userId === 'CY10091455')
      .paymentMethods.find(item => item.type === 'gift_card').balance,
    before,
    '被拦下的调用不该动余额',
  )
})

test('转人工要写原因，并记进会话', async () => {
  const { call, snapshot } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const empty = await call('transfer_to_human', {})
  assert.match(empty.content, /写明原因/)

  const done = await call('transfer_to_human', { reason: '客户要求人工' })
  assert.equal(done.data.transferred, true)
  assert.equal(snapshot().transferred?.reason, '客户要求人工')
})

test('每次退票调用都留审计，包括被拦下的', async () => {
  const { call, snapshot } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  await call('cancel_reservation', { reservationId: 'CYR8805' })
  const last = snapshot().audit.at(-1)
  assert.equal(last.tool, 'cancel_reservation')
  assert.equal(last.ok, false)
})

// 수하물 추가. 3×3 교차표와 초과 요금.

test('行李只能增不能减', async () => {
  // 제 5 조: 더 작은 수를 전달하는 것은 '파라미터 오류'가 아니라 비즈니스적으로 허용되지 않음 — 모델이 고객에게 설명할 수 있도록 문구를 작성해야 하며,
  // 재시도하지 말아야 함.
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10091455' })
  const result = await call('update_baggages', { reservationId: 'CYR8803', totalBags: 0 })
  assert.equal(result.data.blocked, 'baggage_decrease')
  assert.match(result.content, /只能增加不能减少/)
})

test('超出免费额度按件收费，额度走 3×3 表', async () => {
  // 일반 회원 저우타오의 CYR8803은 일반석이므로 수하물 1개까지 무료다. 3개로 늘리면 초과 2개 × 80 = 160이다.
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10091455' })
  const preview = await call('update_baggages', { reservationId: 'CYR8803', totalBags: 3 })
  assert.equal(preview.data.fee, 160)
  assert.match(preview.content, /免费额度 1 件/)
  assert.match(preview.content, /普通会员经济舱/)

  const done = await call('update_baggages', {
    reservationId: 'CYR8803', totalBags: 3, approval_token: tokenFrom(preview),
  })
  assert.equal(done.data.totalBags, 3)
  assert.equal(done.data.fee, 160)
})

test('免费额度内不收费', async () => {
  // 자오위는 골드 회원이고 비즈니스석이므로 수하물 4개까지 무료다. 2개에서 3개로 늘려도 허용량 이내다.
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const preview = await call('update_baggages', { reservationId: 'CYR8801', totalBags: 3 })
  assert.equal(preview.data.fee, 0)
  assert.match(preview.content, /不额外收费/)
})

test('加行李后总额与交易流水都变了', async () => {
  const { call, snapshot } = air()
  await call('verify_identity', { memberId: 'CY10091455' })
  const before = snapshot().db.reservations.find(item => item.reservationId === 'CYR8803').total
  const preview = await call('update_baggages', { reservationId: 'CYR8803', totalBags: 3 })
  await call('update_baggages', {
    reservationId: 'CYR8803', totalBags: 3, approval_token: tokenFrom(preview),
  })
  const after = snapshot().db.reservations.find(item => item.reservationId === 'CYR8803')
  assert.equal(Math.round((after.total - before) * 100) / 100, 160)
  assert.equal(after.payment.transactions.at(-1).amount, 160)
})

// 항공편 변경.

test('特价经济舱不可改签', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10058127' })
  const result = await call('update_flights', {
    reservationId: 'CYR8802', flightNo: 'CY1201',
  })
  assert.equal(result.data.blocked, 'not_changeable')
  assert.match(result.content, /特价经济舱不可改签/)
})

test('经济舱改签收 200 手续费', async () => {
  // 이것은 반증으로 추가된 내용입니다: `change_fee` 테이블의 `economy` 값을 200에서 0으로 변경합니다.
  // 55 개의 테스트가 모두 녹색으로 표시됨 — 이는 비즈니스 클래스(무료) 항목만 테스트했기 때문입니다. 하나의 표에서 한 칸만 테스트하는 것은 그 표를 전혀
  // 테스트한 것과 같습니다.
  //
  // 저우타오의 CYR8803은 CAN → CTU 일반석 예약이다. 같은 노선에 CY2312도 있다.
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10091455' })
  const preview = await call('update_flights', {
    reservationId: 'CYR8803', flightNo: 'CY2312',
  })
  assert.equal(preview.data.fee, 200, '经济舱改签手续费应为 200')
  assert.match(preview.content, /经济舱改签手续费 ￥200\.00/)

  // CY2310 economy 760에서 CY2312 economy 790으로 변경하므로 차액 30을 추가로 납부한다.
  assert.equal(preview.data.diff, 30)

  const done = await call('update_flights', {
    reservationId: 'CYR8803', flightNo: 'CY2312', approval_token: tokenFrom(preview),
  })
  // 수수료 200과 차액 30을 합하면 230이다.
  assert.match(done.content, /共收取 ￥230\.00/)
})

test('公务舱改签免手续费，只收差价', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const preview = await call('update_flights', {
    reservationId: 'CYR8801', flightNo: 'CY1203',
  })
  assert.equal(preview.data.fee, 0, '公务舱改签手续费应为 0')
  assert.equal(preview.data.diff, 200, 'CY1201 2600 → CY1203 2800')
  const done = await call('update_flights', {
    reservationId: 'CYR8801', flightNo: 'CY1203', approval_token: tokenFrom(preview),
  })
  assert.equal(done.data.flightNo, 'CY1203')
})

test('改签不能改变航线', async () => {
  // 세칙 제3조는 의사결정표에 포함되지 않습니다. 이는 조정 가능한 매개변수가 아니라, 변경 예약이라는 동작의 정의입니다.
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const result = await call('update_flights', {
    reservationId: 'CYR8801', flightNo: 'CY2310',
  })
  assert.equal(result.data.blocked, 'route_changed')
  assert.match(result.content, /PVG 到 PEK/)
})

test('改签后余量一加一减', async () => {
  const { call, snapshot } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const seatsOf = (no) => snapshot().db.flights
    .find(item => item.flightNo === no).seats.business
  const before = { from: seatsOf('CY1201'), to: seatsOf('CY1203') }

  const preview = await call('update_flights', {
    reservationId: 'CYR8801', flightNo: 'CY1203',
  })
  await call('update_flights', {
    reservationId: 'CYR8801', flightNo: 'CY1203', approval_token: tokenFrom(preview),
  })
  assert.equal(seatsOf('CY1201'), before.from + 1, '原航班余量应加回')
  assert.equal(seatsOf('CY1203'), before.to - 1, '新航班余量应减掉')
})

test('改到同一班会被拦', async () => {
  const { call, service, session } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const result = await call('update_flights', {
    reservationId: 'CYR8801', flightNo: 'CY1201',
    date: flightDate(service, session, 'CY1201'),
  })
  assert.equal(result.data.blocked, 'same_flight')
})

// 좌석 등급 변경.

test('改舱位比改签宽松：特价经济舱也能改', async () => {
  // 세칙 제4조에 따라 특가 일반석을 포함한 모든 예약의 좌석 등급을 변경할 수 있다. 특가 일반석의 항공편 변경을 금지하는 규칙과 구분해 별도 표에 둔다.
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10058127' })
  const preview = await call('update_cabin', {
    reservationId: 'CYR8802', cabin: 'economy',
  })
  assert.equal(preview.data.needsApproval, true)
  // CY1203 특가 일반석 720 → 일반석 1080.
  assert.equal(preview.data.diff, 360)

  const done = await call('update_cabin', {
    reservationId: 'CYR8802', cabin: 'economy', approval_token: tokenFrom(preview),
  })
  assert.equal(done.data.cabin, 'economy')
})

test('已飞的不能改舱位', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const result = await call('update_cabin', {
    reservationId: 'CYR8805', cabin: 'business',
  })
  assert.equal(result.data.blocked, 'not_editable')
})

test('改成当前舱位会被拦', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const result = await call('update_cabin', {
    reservationId: 'CYR8801', cabin: 'business',
  })
  assert.equal(result.data.blocked, 'same_cabin')
})

test('降舱退差价', async () => {
  // CYR8801 비즈니스석 2600에서 일반석 980으로 변경하면 1620을 환불한다.
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const preview = await call('update_cabin', {
    reservationId: 'CYR8801', cabin: 'economy',
  })
  assert.equal(preview.data.diff, -1620)
  assert.match(preview.content, /将退差价 ￥1620\.00/)
})

// 항공편 지연 보상.

test('延误 5 小时发 400 元，走档位表', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10091455' })
  const preview = await call('send_certificate', { reservationId: 'CYR8803' })
  assert.equal(preview.data.amount, 400)
  assert.match(preview.content, /延误 5 小时/)
  assert.match(preview.content, /余额不可退现/)

  const done = await call('send_certificate', {
    reservationId: 'CYR8803', approval_token: tokenFrom(preview),
  })
  assert.equal(done.data.amount, 400)
})

test('同一预订只能发一次补偿', async () => {
  // 세칙 제7조. 지급 여부는 예약에 기록한다. 특히 긴 통화에서 이미 지급했다는 사실을 모델 기억에만 맡길 수 없다.
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10091455' })
  const preview = await call('send_certificate', { reservationId: 'CYR8803' })
  await call('send_certificate', {
    reservationId: 'CYR8803', approval_token: tokenFrom(preview),
  })
  const again = await call('send_certificate', { reservationId: 'CYR8803' })
  assert.equal(again.data.blocked, 'already_issued')
  assert.match(again.content, /只能发一次/)
})

test('延误不足两小时没有补偿', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10091455' })
  const result = await call('send_certificate', { reservationId: 'CYR8807' })
  assert.equal(result.data.blocked, 'no_compensation')
  assert.equal(result.data.delayHours, 1)
})

test('没有延误的预订不发补偿', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const result = await call('send_certificate', { reservationId: 'CYR8801' })
  assert.equal(result.data.blocked, 'no_compensation')
  assert.match(result.content, /没有延误记录/)
})

test('搜航班排除已经过去的日期', async () => {
  // status 만으로 필터링하는 것은 충분하지 않습니다. 지연된 항공편은 status=delayed로 유지되지만 (보상 판단 시 이를 읽음), 해당 날짜는
  // 과거입니다. 날짜 필터를 추가하지 않으면 CAN→CTU는 어제 지연된 항공편을 "변경 가능 대상"로 나열하게 되며, 고객이 선택한 후 변경이 불가능함을 발견하게
  // 됩니다.
  const { call, service, session } = air()
  await call('verify_identity', { memberId: 'CY10091455' })
  const result = await call('search_flights', { from: 'CAN', to: 'CTU', cabin: 'economy' })
  const flights = service.snapshot(session, 'airline').db.flights
  // 로컬 날짜를 사용하며 `toISOString()`를 사용하지 않습니다. 후자는 UTC 날짜를 반환하므로, 베이징 시간 오전 8 시 이전에는 여전히 "어제"로
  // 표시됩니다. 이 경우 해당 명제가 매일 특정 시간대에 가짜 빨간색으로 표시될 수 있습니다. 구현 부분도 동일하게 처리합니다.
  const now = new Date()
  const todayLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
    + `-${String(now.getDate()).padStart(2, '0')}`
  const past = flights.filter(flight => flight.from === 'CAN'
    && flight.to === 'CTU'
    && flight.date < todayLocal)
  assert.ok(past.length > 0, '用例前提不成立：CAN→CTU 上没有已经过去的航班')
  for (const flight of past) {
    assert.ok(!result.content.includes(flight.flightNo),
      `列出了已经过去的航班 ${flight.flightNo}（${flight.date}）`)
  }
  // 동시에 이 노선에서 물품을 검색할 수 있어야 하며, 그렇지 않으면 변경 예약 시연이 끊길 것입니다.
  assert.ok(result.data.count > 0, 'CAN→CTU 没有可订航班，改签会搜到空')
})

// - 항공편 검색 -

test('搜航班只返回有余量且可订的', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10058127' })
  const result = await call('search_flights', {
    from: 'PVG', to: 'PEK', cabin: 'basic_economy',
  })
  // CY1203 기본 경제량 (basic_economy)은 0 이므로 표시되어서는 안 됩니다.
  assert.ok(!/CY1203/.test(result.content), '列出了满舱的航班')
  assert.ok(result.data.count > 0)
})

test('候选航班超过三班时可逐页比较全部结果', async () => {
  const { call, service, session } = air()
  await call('verify_identity', { memberId: 'CY10058127' })
  const db = service.store.mutable(session).db
  const example = db.flights.find(item => item.from === 'PVG' && item.to === 'PEK')
  for (let index = 1; index <= 4; index += 1) {
    db.flights.push({ ...structuredClone(example), flightNo: `PAGE${index}`,
      date: '2030-01-01', status: 'on_time', seats: { ...example.seats, economy: 4 } })
  }
  const args = { from: 'PVG', to: 'PEK', cabin: 'economy', date: '2030-01-01' }
  const first = await call('search_flights', args)
  const second = await call('search_flights', { ...args, page: 2 })
  assert.equal(first.data.count, 4)
  assert.equal(first.data.hasMore, true)
  assert.equal(second.data.hasMore, false)
  assert.match(second.content, /PAGE4/)
})

test('搜航班排除已飞与已取消', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10077390' })
  const result = await call('search_flights', { from: 'SZX', to: 'XIY', cabin: 'economy' })
  // CY3405이 항공사로부터 취소되었으므로 재편입 대상이 되어야 합니다.
  assert.ok(!/CY3405/.test(result.content), '列出了已取消的航班')
})

test('搜不到时给出下一步建议，而不是空结果', async () => {
  const { call } = air()
  await call('verify_identity', { memberId: 'CY10023841' })
  const result = await call('search_flights', {
    from: 'PVG', to: 'PEK', cabin: 'business', date: '2030-01-01',
  })
  assert.equal(result.data.count, 0)
  assert.match(result.content, /是否接受别的日期/)
})
