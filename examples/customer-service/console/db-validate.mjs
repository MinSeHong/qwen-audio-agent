// 데이터베이스 편집 검증 계층입니다.
//
// [왜 편집에는 검증이 필수적인지 — 세 번째 장애점] 데이터베이스의 참조는 일관되어 있습니다: orders.items[].productId는 products를,
// orders.userId는 users를, reservations.segments[].flightNo는 flights를, payment.methodId는
// users.paymentMethods를 가리킵니다.
//
// 수동으로 한 곳을 수정하면 연결이 끊길 수 있으며, 그 후의 증상은 에러가 아닌 [도구가 침묵하여 빈 값을 반환]하는 것입니다: 고객이 "내가 산 냉장고"라고
// 물으면 `get_order`는 주문은 찾을 수 있지만 상품명은 찾지 못하므로 모델이 "주문 내 상품 정보가 불완전하다"고 말합니다. 데모가 즉시 실패하며 원인을
// 파악하기 어렵습니다.
//
// service/test/db-integrity.test.mjs에 있는 15 가지 무결성 테스트는 초기 데이터를 지키고 있습니다. 이 계층은 관리자가 수정한 후 즉시
// 어떤 제약이 위반되었는지 알 수 있게 하는 런타임 버전입니다.
//
// [전체 교체만 수행하고 필드별 CRUD는 하지 않음] 필드별 편집은 경로를 노출하게 되며(orders[2].items[0].quantity), 관리자가
// 인터페이스에서 한 칸 잘못 누르면 데이터가 파손됩니다. 전체 JSON 제출 + 일괄 검증으로 모든 항목이 통과하거나 모두 실패해야 하며, 이는 여러 개의 작은
// API 보다 의미가 명확합니다.

const REQUIRED_COLLECTIONS = Object.freeze({
  retail: ['users', 'products', 'orders'],
  airline: ['users', 'flights', 'reservations'],
})

function fail(errors, path, message, hint) {
  errors.push({ path, message, hint: hint || null })
}

// 주키가 유일해야 합니다. 중복 주키는 누락보다 더 은밀합니다. find()가 첫 번째 결과만 반환하므로 '주문을 수정했으나 변경사항이 보이지 않는다'는 문제가
// 발생합니다.
function checkUnique(rows, key, label, errors) {
  const seen = new Set()
  for (const [index, row] of (rows || []).entries()) {
    const value = row?.[key]
    if (value === undefined || value === null || value === '') {
      fail(errors, `${label}[${index}].${key}`, `缺少主键 ${key}`)
      continue
    }
    if (seen.has(value)) {
      fail(errors, `${label}[${index}].${key}`, `主键重复：${value}`,
        'find() 只会命中第一条，于是改了后面那条却看不到任何变化')
    }
    seen.add(value)
  }
}

function idSet(rows, key) {
  return new Set((rows || []).map(row => row?.[key]).filter(Boolean))
}

function checkRetail(db, errors) {
  const users = idSet(db.users, 'userId')
  const products = idSet(db.products, 'productId')

  checkUnique(db.users, 'userId', 'users', errors)
  checkUnique(db.products, 'productId', 'products', errors)
  checkUnique(db.orders, 'orderId', 'orders', errors)

  for (const [index, order] of (db.orders || []).entries()) {
    const at = `orders[${index}]`
    if (!users.has(order.userId)) {
      fail(errors, `${at}.userId`, `指向不存在的用户 ${order.userId}`,
        'list_orders 会漏掉这笔，而客户明明记得下过单')
    }
    for (const [line, item] of (order.items || []).entries()) {
      if (!products.has(item.productId)) {
        fail(errors, `${at}.items[${line}].productId`,
          `指向不存在的商品 ${item.productId}`,
          'get_order 查得到订单但查不到商品名，模型会说「商品信息不完整」')
      }
    }
    // 결제 방식은 해당 사용자의 결제 수단이어야 합니다. 환불금이 이 카드로 입금됩니다.
    const owner = (db.users || []).find(user => user.userId === order.userId)
    const methods = idSet(owner?.paymentMethods, 'id')
    if (order.payment?.methodId && !methods.has(order.payment.methodId)) {
      fail(errors, `${at}.payment.methodId`,
        `指向的支付方式不在用户 ${order.userId} 名下`,
        '退款话术会说不出到账渠道')
    }
    // 수령 완료된 주문에는 반드시 수령 시간이 있어야 합니다. 환불 기간 계산은 이 시간을 기준으로 합니다.
    if (order.status === 'delivered' && !order.deliveredAt) {
      fail(errors, `${at}.deliveredAt`, '状态是已签收但没有签收时间',
        '退货时限判定拿不到天数，那条规则会走兜底行')
    }
  }
}

function checkAirline(db, errors) {
  const users = idSet(db.users, 'userId')

  checkUnique(db.users, 'userId', 'users', errors)
  checkUnique(db.reservations, 'reservationId', 'reservations', errors)

  // 항공편의 주키는 '항공편 번호 + 날짜'이며 항공편 번호만은 아닙니다. 같은 항공편 번호는 여러 날에 존재할 수 있습니다. 이는 get_flight_status
  // 에서도 처리된 사항입니다.
  const flightKeys = new Set()
  for (const [index, flight] of (db.flights || []).entries()) {
    const key = `${flight?.flightNo}@${flight?.date}`
    if (flightKeys.has(key)) {
      fail(errors, `flights[${index}]`, `航班号加日期重复：${key}`,
        '改签会随机命中其中一班')
    }
    flightKeys.add(key)
    for (const cabin of ['basic_economy', 'economy', 'business']) {
      if (flight?.prices?.[cabin] === undefined) {
        fail(errors, `flights[${index}].prices.${cabin}`, '缺少票价',
          '改签或改舱位算差价时会当成 0，客户少付钱')
      }
      if (flight?.seats?.[cabin] === undefined) {
        fail(errors, `flights[${index}].seats.${cabin}`, '缺少余量',
          '搜航班会把它当成满舱，从改签候选里消失')
      }
    }
  }

  for (const [index, reservation] of (db.reservations || []).entries()) {
    const at = `reservations[${index}]`
    if (!users.has(reservation.userId)) {
      fail(errors, `${at}.userId`, `指向不存在的用户 ${reservation.userId}`,
        'list_reservations 会漏掉这笔')
    }
    if (!(reservation.segments || []).length) {
      fail(errors, `${at}.segments`, '一个航段都没有',
        '预订详情会是空的，改签也无从下手')
    }
    for (const [seg, segment] of (reservation.segments || []).entries()) {
      const key = `${segment?.flightNo}@${segment?.date}`
      if (!flightKeys.has(key)) {
        fail(errors, `${at}.segments[${seg}]`,
          `指向不存在的航班 ${key}`,
          '预订详情会显示「查不到航班信息」，退票与改签的资格判定全部失灵')
      }
    }
    const owner = (db.users || []).find(user => user.userId === reservation.userId)
    const methods = idSet(owner?.paymentMethods, 'id')
    if (reservation.payment?.methodId && !methods.has(reservation.payment.methodId)) {
      fail(errors, `${at}.payment.methodId`,
        `指向的支付方式不在用户 ${reservation.userId} 名下`,
        '退款话术说不出到账渠道')
    }
  }
}

export function validateDatabase(domain, db) {
  const errors = []
  if (!db || typeof db !== 'object' || Array.isArray(db)) {
    return { ok: false, errors: [{ path: '', message: '不是一个 JSON 对象', hint: null }] }
  }
  const required = REQUIRED_COLLECTIONS[domain]
  if (!required) {
    return { ok: false, errors: [{ path: '', message: `未知的域：${domain}`, hint: null }] }
  }
  for (const name of required) {
    if (!Array.isArray(db[name])) {
      fail(errors, name, `缺少集合 ${name}，或者它不是数组`)
    }
  }
  // 집합이 부족하면 더 이상 조회하지 않습니다. 이후 모든 항목이 연쇄적으로 오류가 발생하여 실제 문제보다 노이즈가 가려집니다.
  if (errors.length) return { ok: false, errors }

  if (domain === 'retail') checkRetail(db, errors)
  else checkAirline(db, errors)

  return {
    ok: errors.length === 0,
    errors,
    summary: errors.length === 0
      ? '引用关系自洽，可以装载。'
      : `有 ${errors.length} 处引用问题，装载会让工具静默返回空值。`,
  }
}
