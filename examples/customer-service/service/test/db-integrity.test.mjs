import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { CustomerService } from '../service.mjs'

// db.json은 수동으로 작성된 데이터이므로, 20 개의 주문 × 각 주문당 여러 itemId 참조 구조에서 오류가 발생할 가능성이 높습니다. 이러한 단언은 '코드
// 검증'이 아니라 '데이터 무결성 검증'입니다: τ² 에서 추출한 라이브러리는 자체적으로 일관성을 유지해야 하며, 그렇지 않으면 실행 시점에 undefined가
// 발생하여 디버깅 비용이 크게 증가하기 때문입니다.

const db = JSON.parse(readFileSync(
  new URL('../../domains/retail/db.json', import.meta.url), 'utf8',
))

test('用户 id 唯一', () => {
  const ids = db.users.map(user => user.userId)
  assert.equal(new Set(ids).size, ids.length)
})

test('订单 id 唯一', () => {
  const ids = db.orders.map(order => order.orderId)
  assert.equal(new Set(ids).size, ids.length)
})

test('变体 itemId 全局唯一', () => {
  const ids = db.products.flatMap(p => p.variants.map(v => v.itemId))
  assert.equal(new Set(ids).size, ids.length)
})

test('每个订单的 userId 都能找到用户', () => {
  const users = new Set(db.users.map(user => user.userId))
  for (const order of db.orders) {
    assert.ok(users.has(order.userId), `${order.orderId} 的 userId 不存在: ${order.userId}`)
  }
})

test('每个订单条目的 itemId 与 productId 都能对上', () => {
  const variantOwner = new Map()
  for (const product of db.products) {
    for (const variant of product.variants) variantOwner.set(variant.itemId, product.productId)
  }
  for (const order of db.orders) {
    for (const item of order.items) {
      assert.ok(variantOwner.has(item.itemId), `${order.orderId} 引用了不存在的变体: ${item.itemId}`)
      assert.equal(
        variantOwner.get(item.itemId), item.productId,
        `${order.orderId} 的 ${item.itemId} 属于 ${variantOwner.get(item.itemId)}，不是 ${item.productId}`,
      )
    }
  }
})

test('订单支付方式属于下单用户', () => {
  const owned = new Map(db.users.map(user => [
    user.userId, new Set(user.paymentMethods.map(method => method.id)),
  ]))
  for (const order of db.orders) {
    assert.ok(
      owned.get(order.userId).has(order.payment.methodId),
      `${order.orderId} 用了不属于 ${order.userId} 的支付方式: ${order.payment.methodId}`,
    )
  }
})

test('订单总额等于条目金额之和', () => {
  for (const order of db.orders) {
    const sum = order.items.reduce((acc, item) => acc + item.price * item.quantity, 0)
    assert.equal(
      Math.round(sum * 100), Math.round(order.total * 100),
      `${order.orderId} 总额 ${order.total} 与条目之和 ${sum} 不符`,
    )
  }
})

test('付款流水金额等于订单总额', () => {
  for (const order of db.orders) {
    const paid = order.payment.transactions
      .filter(item => item.type === 'payment')
      .reduce((acc, item) => acc + item.amount, 0)
    assert.equal(
      Math.round(paid * 100), Math.round(order.total * 100),
      `${order.orderId} 付款流水 ${paid} 与总额 ${order.total} 不符`,
    )
  }
})

test('已取消的订单必须有等额退款流水', () => {
  for (const order of db.orders.filter(item => item.status === 'cancelled')) {
    const refunded = order.payment.transactions
      .filter(item => item.type === 'refund')
      .reduce((acc, item) => acc + item.amount, 0)
    assert.equal(
      Math.round(refunded * 100), Math.round(order.total * 100),
      `${order.orderId} 已取消但退款金额是 ${refunded}`,
    )
  }
})

test('状态与时间戳一致', () => {
  for (const order of db.orders) {
    if (order.status === 'delivered') {
      assert.ok(order.deliveredAt, `${order.orderId} 状态 delivered 但没有 deliveredAt`)
      assert.ok(
        new Date(order.deliveredAt) >= new Date(order.placedAt),
        `${order.orderId} 的收货时间早于下单时间`,
      )
    }
    if (order.status === 'shipped') assert.ok(order.shippedAt, `${order.orderId} 缺 shippedAt`)
    if (order.status === 'cancelled') assert.ok(order.cancelledAt, `${order.orderId} 缺 cancelledAt`)
    // pending 상태에는 이 타임스탬프가 없어야 한다. 값이 있으면 취소 가능 여부를 잘못 판단한다.
    if (order.status === 'pending') {
      assert.equal(order.shippedAt, undefined, `${order.orderId} 是 pending 却有 shippedAt`)
      assert.equal(order.deliveredAt, undefined, `${order.orderId} 是 pending 却有 deliveredAt`)
    }
  }
})

// 아래 항목들은 데이터 유효성을 지키는 것이 아니라 【시나리오 커버리지】를 준수합니다: 계획 §3.1 에는 6 가지 소매 시나리오가 나열되어 있으며, 각 시나리오에는
// 특정 형태의 주문이 필요합니다. 어떤 유형이 누락되면 해당 시나리오의 데모가 불가능해집니다.
test('场景覆盖：四种订单状态都有', () => {
  const statuses = new Set(db.orders.map(order => order.status))
  for (const wanted of ['pending', 'shipped', 'delivered', 'cancelled']) {
    assert.ok(statuses.has(wanted), `缺少 ${wanted} 状态的订单`)
  }
})

test('场景覆盖：有用户没有邮箱（逼出 name+zip 核验分支）', () => {
  assert.ok(db.users.some(user => !user.email), '所有用户都有邮箱，核验的第二条分支测不到')
})

test('场景覆盖：有订单金额超过 2000 元退款上限（转人工用例）', () => {
  assert.ok(
    db.orders.some(order => order.status === 'pending' && order.total > 2000),
    '没有超过退款上限的可取消订单，转人工场景测不到',
  )
})

test('场景覆盖：键盘有 clicky 轴的变体且有货（换货主场景）', () => {
  const keyboard = db.products.find(product => product.productId === 'P_KEYBOARD')
  assert.ok(
    keyboard.variants.some(v => v.options.switch === 'clicky' && v.stock > 0),
    '换货目标变体无货，主场景走不通',
  )
})

test('场景覆盖：有缺货变体（库存校验用例）', () => {
  assert.ok(
    db.products.some(product => product.variants.some(variant => variant.stock === 0)),
    '所有变体都有货，库存校验测不到',
  )
})

// 시간이 지나도 데모가 같은 결과를 내도록 기준 날짜를 고정한다.

test('两个域都声明了 _anchorDate', () => {
  // `db.json` 내의 `deliveredAt` 값은 고정되어 있습니다. 해당 값을 작성한 날 (#W2094558)은 "3일 전 수령"으로, digital 카테고리
  // 7일 반환 창구 내에 있었습니다. 한 주가 지난 후 해당 날짜는 8 일이 되어 반품 테스트가 빨간색으로 표시되지만 코드는 수정되지 않았습니다. 다른 변경 사항이
  // 적용된 후 전체 실행을 수행하면서 두 가지 문제가 이미 발생하고 있음을 발견했습니다.
  for (const domain of ['retail', 'airline']) {
    const raw = JSON.parse(readFileSync(
      new URL(`../../domains/${domain}/db.json`, import.meta.url), 'utf8',
    ))
    assert.ok(raw._anchorDate, `${domain} 缺 _anchorDate`)
    assert.ok(!Number.isNaN(new Date(raw._anchorDate).getTime()),
      `${domain} 的 _anchorDate 不是合法时间`)
  }
})

test('装载之后没有「未来的过去事件」', () => {
  // 이동량이 잘못 계산되면 `bookedAt`/`deliveredAt`가 미래로 이동하게 됩니다. 이때 "발권 후 24 시간 이내 무료 취소" 같은 판단이 모두
  // 깨지고, 증상이 매우 특이하게 나타납니다: 고객이 바로 주문한 주문이 음의 일수(-days)로 표시됩니다.
  for (const domain of ['retail', 'airline']) {
    const db = new CustomerService().snapshot(`anchor-${domain}`, domain).db
    for (const order of db.orders || []) {
      for (const field of ['placedAt', 'deliveredAt', 'shippedAt']) {
        if (!order[field]) continue
        assert.ok(new Date(order[field]).getTime() <= Date.now() + 60_000,
          `${order.orderId} 的 ${field} 在未来`)
      }
    }
    for (const reservation of db.reservations || []) {
      assert.ok(new Date(reservation.bookedAt).getTime() <= Date.now() + 60_000,
        `${reservation.reservationId} 的出票时间在未来`)
    }
  }
})

test('零售的签收天数分布跨过每一个退货时限', () => {
  // 이동 후 각 시간대의 양쪽 모두 샘플이 있어야 "되돌리기"와 "거부하기"가 반만 수행되는 문제가 발생하지 않습니다. 이 규칙은 동시에 앵커 포인트가 손상되지 않도록
  // 보장합니다 — 앵커 포인트가 하루씩 치우치면 특정 경계가 비어날 수 있기 때문입니다.
  const db = new CustomerService().snapshot('anchor-window', 'retail').db
  const daysOf = order => Math.floor(
    (Date.now() - new Date(order.deliveredAt).getTime()) / 86_400_000,
  )
  const byCategory = new Map()
  for (const order of db.orders) {
    if (!order.deliveredAt) continue
    for (const line of order.items || []) {
      const product = db.products.find(item => item.productId === line.productId)
      if (!product) continue
      if (!byCategory.has(product.category)) byCategory.set(product.category, [])
      byCategory.get(product.category).push(daysOf(order))
    }
  }
  // `digital`의 윈도우는 7 일이며 양쪽 모두에 있어야 합니다.
  const digital = byCategory.get('digital') || []
  assert.ok(digital.some(days => days <= 7), `digital 没有 7 天内的样本：${digital}`)
  assert.ok(digital.some(days => days > 7), `digital 没有超期样本：${digital}`)
})

test('航空的出票时长与航班状态都还原了写测试那天的事实', () => {
  const db = new CustomerService().snapshot('anchor-air', 'airline').db
  const hoursOf = iso => (Date.now() - new Date(iso).getTime()) / 3_600_000

  // 이 세 환불 테스트의 예약은 발권 후 24시간을 넘어야 한다. 특가석 환불 불가, 비즈니스석 환불 가능, 보험을 통한 환불을 각각 검증하기 때문이다. 하나라도
  // 24시간 이내라면 의도와 다른 분기를 검사하게 된다.
  for (const id of ['CYR8806', 'CYR8807', 'CYR8808']) {
    const reservation = db.reservations.find(item => item.reservationId === id)
    assert.ok(hoursOf(reservation.bookedAt) > 24,
      `${id} 出票只有 ${hoursOf(reservation.bookedAt).toFixed(1)} 小时，落进了 24 小时窗口`)
  }
  // 각 상태(출발 완료, 취소, 지연)마다 최소 하나의 항공편이 있어야 합니다 — 세 가지 상태는 각각 다른 판단 기준을 지원합니다.
  const statuses = new Set(db.flights.map(flight => flight.status))
  for (const status of ['flown', 'cancelled', 'delayed']) {
    assert.ok(statuses.has(status), `没有 status=${status} 的航班`)
  }
})

test('航段指向的航班在平移之后仍然对得上', () => {
  // 이 항목의 강도는 제한적입니다. 실제 기록 그대로 유지합니다. 구간과 항공편은 동일한 필드명 `date`를 사용하므로, 이동 로직은 모두 적용되거나 모두 적용되지
  // 않아 양쪽이 항상 일치합니다. 두 가지 변이를 시도해도 빨간색으로 표시되지는 않았습니다:
  //   DATE_FIELDS에서 'date' 제거 → 양쪽 모두 평이하지 않아서 여전히 동일함
  //   날짜 전용 필드에도 시각을 붙이면 양쪽이 모두 같은 ISO 형식으로 바뀌어 여전히 일치한다.
  //
  // 이 코드는 "연결 끊기"가 아니라, "병렬 이동 후 참조 관계 유지"라는 더 약한 속성을 지키고 있습니다. 실제로 연결을 끊으려면 두 가지 필드에 서로 다른 병렬
  // 이동량을 적용해야 하지만, 현재 구현 구조상 이를 지원할 수 없습니다. 이 코드를 남겨두는 이유는 가치가 있기 때문입니다: 만약 누군가 항공기 날짜를 외부에서
  // 계산하도록 변경한다면, 이 줄이 빨간색으로 표시됩니다.
  const db = new CustomerService().snapshot('anchor-seg', 'airline').db
  for (const reservation of db.reservations) {
    for (const segment of reservation.segments) {
      const flight = db.flights.find(item => (
        item.flightNo === segment.flightNo && item.date === segment.date
      ))
      assert.ok(flight,
        `${reservation.reservationId} 的航段 ${segment.flightNo}@${segment.date} 找不到航班`)
    }
  }
})

test('纯日期字段平移后仍是 YYYY-MM-DD', () => {
  // 항공편의 date에는 날짜만 들어간다. 날짜를 이동한 후 바로 toISOString()을 쓰면 시각까지 붙지만 get_flight_status의 안내와
  // search_flights의 후보 목록 등은 YYYY-MM-DD로 비교·표시한다. 위 테스트보다 날짜 형식 오류를 더 잘 잡는다.
  const db = new CustomerService().snapshot('anchor-fmt', 'airline').db
  for (const flight of db.flights) {
    assert.match(flight.date, /^\d{4}-\d{2}-\d{2}$/,
      `${flight.flightNo} 的 date 变成了 ${flight.date}`)
  }
  for (const reservation of db.reservations) {
    for (const segment of reservation.segments) {
      assert.match(segment.date, /^\d{4}-\d{2}-\d{2}$/,
        `${reservation.reservationId} 的航段日期变成了 ${segment.date}`)
    }
  }
})
