import { clean, pageForVoice, toolResult } from '../shared.mjs'
import { checkPreconditions, decide, enumValues, loadGuards, threshold } from '../../guards.mjs'
import {
  APPROVAL_ERROR_TEXT,
  approvalPrompt,
  consumeApproval,
  createApproval,
} from '../approval.mjs'

// 항공권 도메인 도구로, 읽기 전용 세 가지 기능(예약 조회, 예약 상세, 항공편 상태)과 환불 및 인공 서비스 연결을 제공합니다. 변경 예약, 좌석 변경, 추가
// 수하물, 보상 발송은 다음 릴리스에 포함됩니다.
//
// 항공권 환불은 2단계 승인을 사용한다. 첫 호출은 데이터베이스를 바꾸지 않고 미리보기와 토큰을 반환한다. 그 토큰을 제시해 다시 호출해야만 실제로 실행된다. 이
// 데이터 의존성으로 순서를 보장하는 이유는 tools/approval.mjs에 설명돼 있다.
//
// 예약 조회 결과에는 승객 이름, 신분증 번호 마지막 네 자리, 결제 수단 마지막 네 자리가 포함된다. 세칙 10조는 본인 확인 전 주문의 존재 여부를 알려주는 것을
// 금지하므로 세 조회 도구 모두 guards.json의 preconditions에 identity_verified를 선언한다.

const CABIN_TEXT = Object.freeze({
  basic_economy: '特价经济舱',
  economy: '经济舱',
  business: '公务舱',
})

const TIER_TEXT = Object.freeze({
  regular: '普通会员',
  silver: '银卡会员',
  gold: '金卡会员',
})

const FLIGHT_STATUS_TEXT = Object.freeze({
  on_time: '正常',
  delayed: '延误',
  cancelled: '已取消',
  flown: '已执飞',
})

function flightOf(db, flightNo, date) {
  const matches = db.flights.filter(flight => (
    flight.flightNo === flightNo && (!date || flight.date === date)
  ))
  // 동일한 항공편 번호는 여러 날에 존재할 수 있습니다. 날짜를 입력하지 않고 여러 편이 검색될 경우 임의로 선택해서는 안 됩니다 — 고객은 특정 날짜를 묻고 있으므로
  // 하루라도 틀리면 하나의 항공편을 잘못 안내하는 것이 됩니다.
  if (matches.length > 1) return { ambiguous: matches }
  return { flight: matches[0] || null }
}

// 이미 탑승한 구간은 항공편 변경, 좌석 등급 변경, 항공권 환불에 공통으로 쓰이므로 별도 함수로 추출한다.
function hasFlownSegment(db, reservation) {
  return reservation.segments.some(segment => {
    const { flight } = flightOf(db, segment.flightNo, segment.date)
    return flight?.status === 'flown'
  })
}

// 항공사 취소된 항공편: 어느 하나라도 취소되었다면 해당됩니다.
// 모든 구간이 취소될 필요는 없다. 왕복편 중 가는 편을 항공사가 취소해도 전체 일정이 성립하지 않아 고객은 전액 환불을 받을 수 있다. 세칙 제6조에서도 항공사
// 취소를 전 구간 취소로 한정하지 않는다.
function cancelledByAirline(db, reservation) {
  return reservation.segments.some(segment => {
    const { flight } = flightOf(db, segment.flightNo, segment.date)
    return flight?.status === 'cancelled'
  })
}

function hoursSince(iso) {
  if (!iso) return Number.POSITIVE_INFINITY
  return (Date.now() - new Date(iso).getTime()) / 3_600_000
}

// 오늘 날짜는 YYYY-MM-DD 형식입니다. 따라서 직접 문자열 비교로 정렬하면 시간 순서대로 정렬됩니다.
//
// 현지 시간대의 날짜를 사용한다. toISOString이 반환하는 UTC 날짜는 베이징 오전 8시 전에는 전날이므로 당일 항공편을 과거 항공편으로 잘못 제외할 수 있다.
function today() {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

// 환불까지 걸리는 시간은 결제 방식에 따라 안내한다. 세칙 제9조에 명시된 두 경우만 사용하고 임의로 숫자를 추가하지 않는다.
function refundNarrative(user, reservation, amount) {
  const method = user?.paymentMethods?.find(item => item.id === reservation.payment.methodId)
  if (!method) return `￥${amount.toFixed(2)} 将退回原支付方式`
  return method.type === 'gift_card'
    ? `￥${amount.toFixed(2)} 将即时退回礼品卡`
    : `￥${amount.toFixed(2)} 将退回${method.brand}信用卡，3 到 7 个工作日到账`
}

// 차이금의 방향에 따라 표현도 다릅니다. 차이를 메우려면 고객이 돈을 지불해야 하며, 환불 시 결제 수단과 입금 시간을 기준으로 합니다.
// refundNarrative 결과에 대해 두 번의 replace를 수행하는 방식은 논리가 복잡해지고 출력 결과를 직관적으로 파악하기 어렵습니다. 대신 명확한 조건
// 분기를 사용하여 각 경우를 직접 처리하도록 작성하세요.
function differenceNarrative(user, reservation, diff) {
  if (Math.abs(diff) < 0.01) return '票价相同，无需补差价'
  if (diff > 0) return `需补差价 ￥${diff.toFixed(2)}`
  const method = user?.paymentMethods?.find(item => item.id === reservation.payment.methodId)
  const channel = !method ? '原支付方式'
    : method.type === 'gift_card' ? '礼品卡（即时到账）'
      : `${method.brand}信用卡（3 到 7 个工作日到账）`
  return `将退差价 ￥${(-diff).toFixed(2)} 到${channel}`
}

// 쓰기 도구 다섯 개 모두 ID로 고객 본인의 예약을 조회하고, 찾지 못하면 동일한 안내를 반환한다.
// - 본인 명의로만 조회 가능: 타인의 주문 번호는 검색 불가 — 제 11 조.
function locate(db, identity, rawId) {
  const reservationId = String(rawId || '').trim().toUpperCase()
  if (!reservationId) {
    return { error: '需要预订编号才能办理，请向客户索要，形如 CYR8801。' }
  }
  const reservation = db.reservations.find(item => (
    item.reservationId.toUpperCase() === reservationId
    && item.userId === identity.userId
  ))
  if (!reservation) {
    return { error: '在这位客户名下没有找到这笔预订，请确认编号。' }
  }
  if (reservation.status === 'cancelled') {
    return { error: '这笔预订已经退票，不能再办理变更。' }
  }
  return { reservation, user: db.users.find(item => item.userId === reservation.userId) }
}

// 예약 한 건의 보험료 제외 총 운임이다. 항공편 변경과 좌석 등급 변경의 차액을 계산할 때 사용한다.
function fareOf(db, reservation, cabin = reservation.cabin) {
  return reservation.segments.reduce((sum, segment) => {
    const { flight } = flightOf(db, segment.flightNo, segment.date)
    return sum + (flight?.prices?.[cabin] ?? 0)
  }, 0)
}

function describeSegments(db, reservation) {
  return reservation.segments.map(segment => {
    const { flight } = flightOf(db, segment.flightNo, segment.date)
    if (!flight) return `  · ${segment.flightNo}  ${segment.date}  （查不到航班信息）`
    const status = FLIGHT_STATUS_TEXT[flight.status] || flight.status
    const delay = flight.status === 'delayed' && flight.delayHours
      ? `，延误 ${flight.delayHours} 小时`
      : ''
    return `  · ${flight.flightNo}  ${flight.from} → ${flight.to}  ${flight.date}`
      + ` ${flight.departure}-${flight.arrival}  ${status}${delay}`
  }).join('\n')
}

export function executeReservationsTool(name, args, { store, sessionId, surface }) {
  const session = store.mutable(sessionId)
  const guards = loadGuards(session.domain)
  const { db, identity } = session

  const gate = checkPreconditions(guards, name, session)
  if (!gate.ok) {
    store.appendAudit(sessionId, {
      tool: name,
      surface,
      ok: false,
      summary: gate.message,
      warning: `${name} 缺前置条件：${gate.missing.join('、')}`,
    })
    return toolResult(gate.message, session, false,
      { blocked: 'precondition', missing: gate.missing })
  }

  if (name === 'list_reservations') {
    const from = clean(args.from).toUpperCase()
    const to = clean(args.to).toUpperCase()
    const date = clean(args.date)
    const matchingSegments = reservation => reservation.segments.filter(segment => {
      const { flight } = flightOf(db, segment.flightNo, segment.date)
      return (!date || segment.date === date)
        && (!from || flight?.from === from)
        && (!to || flight?.to === to)
    })
    const mine = db.reservations.filter(item => item.userId === identity.userId
      && matchingSegments(item).length > 0)
    if (!mine.length) {
      const content = from || to || date
        ? '这位客户名下没有符合日期或航线的预订，请核对行程线索。'
        : '这位客户名下没有预订记录。'
      store.appendAudit(sessionId, { tool: name, surface, ok: true, summary: content })
      return toolResult(content, session, false, { count: 0 })
    }
    // 장 목록을 길게 읽으면 안 되므로, 항목을 3 개로 잘라내고 총 개수를 알려주세요. 이렇게 하면 모델이 "나머지 두 개는 들으시겠습니까?"라고 말할 수 있어,
    // 사용자가 직접 몇 개를 읽어야 할지 결정하지 않아도 됩니다.
    const page = pageForVoice(mine, args.page)
    if (!page) return toolResult('页码须为从 1 开始的整数。', session, false, { blocked: 'invalid_page' })
    const { shown, rest } = page
    if (!shown.length) return toolResult(`共 ${mine.length} 笔预订，没有第 ${page.page} 页。`,
      session, false, { count: mine.length, page: page.page, hasMore: false })
    const lines = shown.map(item => {
      const matched = matchingSegments(item)[0]
      const { flight } = flightOf(db, matched.flightNo, matched.date)
      const route = flight ? `${flight.from} → ${flight.to}` : matched.flightNo
      return `${item.reservationId}  ${route}  ${matched.date}`
        + `  ${CABIN_TEXT[item.cabin] || item.cabin}  ￥${item.total.toFixed(2)}`
    })
    const content = rest
      ? `共 ${mine.length} 笔，第 ${page.page} 页：\n${lines.join('\n')}\n还有 ${rest} 笔，可查第 ${page.page + 1} 页。`
      : `共 ${mine.length} 笔，第 ${page.page} 页：\n${lines.join('\n')}`
    store.appendAudit(sessionId, {
      tool: name,
      surface,
      ok: true,
      summary: `列出 ${mine.length} 笔预订`,
    })
    return toolResult(content, session, false, { count: mine.length, page: page.page,
      hasMore: page.hasMore })
  }

  if (name === 'get_reservation') {
    const reservationId = clean(args.reservationId).toUpperCase()
    if (!reservationId) {
      const content = '需要预订编号才能查。请向客户索要，形如 CYR8801。'
      store.appendAudit(sessionId, { tool: name, surface, ok: false, summary: content })
      return toolResult(content, session, false, {})
    }
    // 세칙 11조 1항에 따라 다른 고객의 정보는 공개할 수 없다. 다른 사람의 주문 번호가 있어도 찾을 수 없도록 도구가 본인 명의 주문만 조회하도록 제한한다.
    // prompt에만 맡기지 않는다.
    const reservation = db.reservations.find(item => (
      item.reservationId.toUpperCase() === reservationId
      && item.userId === identity.userId
    ))
    if (!reservation) {
      const content = '在这位客户名下没有找到这笔预订，请确认编号。'
      store.appendAudit(sessionId, { tool: name, surface, ok: false, summary: content })
      return toolResult(content, session, false, { found: false })
    }

    const user = db.users.find(item => item.userId === reservation.userId)
    const allowance = decide(guards, 'free_baggage_allowance', {
      memberTier: user?.memberTier,
      cabin: reservation.cabin,
    })
    const flown = hasFlownSegment(db, reservation)

    const content = [
      `${reservation.reservationId}  ${CABIN_TEXT[reservation.cabin] || reservation.cabin}`
      + `  ￥${reservation.total.toFixed(2)}`,
      describeSegments(db, reservation),
      `  乘客：${reservation.passengers.map(item => item.name).join('、')}`,
      `  托运行李：已订 ${reservation.checkedBags} 件`
      + (allowance.available ? `，免费额度 ${allowance.outcome} 件`
        + `（${TIER_TEXT[user?.memberTier] || user?.memberTier}）` : ''),
      `  旅行保险：${reservation.insurance ? '已购买' : '未购买'}`,
      // 이 코드는 변경, 좌석 등급 변경, 환불 여부가 명시적으로 표시되는지 판단하는 역할을 하며, 모델은 `flight.status`를 직접 확인할 수 없으므로 이 한
      // 줄에 의존해야 합니다.
      flown ? '  注意：本预订已有航段执飞完毕。' : '',
    ].filter(Boolean).join('\n')

    store.appendAudit(sessionId, {
      tool: name,
      surface,
      ok: true,
      summary: `查看 ${reservation.reservationId}`,
    })
    return toolResult(content, session, false, {
      found: true,
      cabin: reservation.cabin,
      hasFlownSegment: flown,
    })
  }

  if (name === 'get_flight_status') {
    const flightNo = clean(args.flightNo).toUpperCase()
    const date = clean(args.date)
    if (!flightNo) {
      const content = '需要航班号才能查，形如 CY1201。'
      store.appendAudit(sessionId, { tool: name, surface, ok: false, summary: content })
      return toolResult(content, session, false, {})
    }
    const found = flightOf(db, flightNo, date)
    if (found.ambiguous) {
      // 고객에게 직접 물어보게 하라 — 어느 날인지 추측하지 마라.
      const days = found.ambiguous.map(item => item.date).join('、')
      const content = `${flightNo} 在 ${days} 都有航班，请向客户确认是哪一天。`
      store.appendAudit(sessionId, { tool: name, surface, ok: false, summary: content })
      return toolResult(content, session, false, { ambiguous: true })
    }
    if (!found.flight) {
      const content = `查不到航班 ${flightNo}${date ? ` ${date}` : ''}。请确认航班号和日期。`
      store.appendAudit(sessionId, { tool: name, surface, ok: false, summary: content })
      return toolResult(content, session, false, { found: false })
    }

    const flight = found.flight
    const delay = flight.status === 'delayed' && flight.delayHours
      ? `  延误 ${flight.delayHours} 小时`
      : ''
    const content = `${flight.flightNo}  ${flight.from} → ${flight.to}  ${flight.date}`
      + `  ${flight.departure}-${flight.arrival}`
      + `  ${FLIGHT_STATUS_TEXT[flight.status] || flight.status}${delay}`
    store.appendAudit(sessionId, {
      tool: name,
      surface,
      ok: true,
      summary: `${flight.flightNo} ${FLIGHT_STATUS_TEXT[flight.status] || flight.status}`,
    })
    // 지연 시간만 반환하고, 모델이 세부 규격의 등급표에 따라 보상 금액을 결정하도록 하세요. 읽기 전용 도구에서 "보상금 400 원"을 계산하는 것은 판단 로직을 쿼리
    // 내부에 숨기는 것이므로, `guards` 모듈 내의 `delay_compensation` 테이블이 해당 판단을 처리해야 합니다.
    return toolResult(content, session, false, {
      found: true,
      status: flight.status,
      delayHours: flight.delayHours || 0,
    })
  }

  if (name === 'search_flights') {
    const from = clean(args.from).toUpperCase()
    const to = clean(args.to).toUpperCase()
    const cabin = clean(args.cabin)
    const date = clean(args.date)
    if (!from || !to || !cabin) {
      return finish(store, sessionId, surface, name,
        '搜航班要给出发地、目的地和舱位三项。改签不能改出发地和目的地，'
        + '所以填原航段的那两个。', false, {}, null, null)
    }
    const options = db.flights.filter(flight => (
      flight.from === from
      && flight.to === to
      && (!date || flight.date === date)
      // 잔여 좌석이 있는 항공편만 반환한다. 매진된 항공편을 보여 주면 고객이 선택을 다시 해야 한다.
      && (flight.seats?.[cabin] ?? 0) > 0
      // 이미 탑승한 상태이거나 취소된 좌석은 변경 대상이 될 수 없습니다.
      && flight.status !== 'flown'
      && flight.status !== 'cancelled'
      // 지난 날짜는 변경할 항공편에서 제외한다. status로 flown과 cancelled를 걸러도 전날 지연된 항공편은 delayed로 남는다. 날짜 검사도 해야
      // 고객이 실제로 변경할 수 없는 항공편을 선택하는 일을 막을 수 있다.
      && flight.date >= today()
    ))
    if (!options.length) {
      return finish(store, sessionId, surface, name,
        `${from} 到 ${to}${date ? ` ${date}` : ''} 没有${CABIN_TEXT[cabin] || cabin}的可订航班。`
        + '可以问客户是否接受别的日期。', false, { count: 0 }, null, null)
    }
    const page = pageForVoice(options, args.page)
    if (!page) return finish(store, sessionId, surface, name,
      '页码须为从 1 开始的整数。', false, { blocked: 'invalid_page' }, null, null)
    const { shown, rest } = page
    if (!shown.length) return finish(store, sessionId, surface, name,
      `共 ${options.length} 班，没有第 ${page.page} 页。`, false,
      { count: options.length, page: page.page, hasMore: false }, null, null)
    const lines = shown.map(flight => (
      `${flight.flightNo}  ${flight.date} ${flight.departure}-${flight.arrival}`
      + `  ￥${flight.prices[cabin].toFixed(2)}  余 ${flight.seats[cabin]} 座`
    ))
    const content = rest
      ? `共 ${options.length} 班，第 ${page.page} 页：\n${lines.join('\n')}\n还有 ${rest} 班，可查第 ${page.page + 1} 页。`
      : `共 ${options.length} 班，第 ${page.page} 页：\n${lines.join('\n')}`
    return finish(store, sessionId, surface, name, content, false,
      { count: options.length, page: page.page, hasMore: page.hasMore },
      `搜到 ${options.length} 班 ${from}-${to}`, null)
  }

  if (name === 'update_baggages') {
    const located = locate(db, identity, args.reservationId)
    if (located.error) {
      return finish(store, sessionId, surface, name, located.error, false, {}, null, null)
    }
    const { reservation, user } = located
    const token = clean(args.approval_token)
    const totalBags = Number(args.totalBags)

    if (!Number.isInteger(totalBags) || totalBags < 0) {
      return finish(store, sessionId, surface, name,
        '行李件数要给一个整数，而且是【改完之后的总件数】，不是新增件数。',
        false, {}, null, null)
    }
    // [수하물은 추가만 가능하고 줄일 수 없음] 규정 제5조. 더 작은 숫자를 전달하는 것은 '파라미터 오류'가 아니라 비즈니스상 허용되지 않음 — 말투는 모델이
    // 고객에게 설명할 수 있도록 해야 하며, 재시도하도록 하지 마세요.
    if (totalBags <= reservation.checkedBags) {
      return finish(store, sessionId, surface, name,
        `当前已订 ${reservation.checkedBags} 件，行李只能增加不能减少。`
        + '请向客户说明这条规则。', false, { blocked: 'baggage_decrease' }, null, null)
    }

    const allowance = decide(guards, 'free_baggage_allowance', {
      memberTier: user?.memberTier,
      cabin: reservation.cabin,
    })
    if (!allowance.available) {
      return finish(store, sessionId, surface, name,
        '免费行李额度表没有配置，不能自行判断。请转人工确认。',
        false, { blocked: 'no_decision_table' }, null, '缺 free_baggage_allowance 表')
    }
    // 지원하지 않는 회원 등급과 좌석 등급의 조합은 기본 행이 처리하고 0개와 reason을 반환한다. 이때 임의로 요금을 부과하지 말고 상담원에게 이관한다.
    if (allowance.viaCatchAll) {
      return finish(store, sessionId, surface, name,
        `${allowance.reason || '细则里没有规定这个会员等级与舱位的免费额度'}。`
        + '请向客户说明需要人工确认，然后调用 transfer_to_human。',
        false, { blocked: 'policy_gap' }, null, null)
    }

    const free = allowance.outcome
    const perBag = threshold(guards, 'extra_baggage_fee', 0)
    const billable = Math.max(0, totalBags - free)
    const fee = Math.round(billable * perBag * 100) / 100

    if (!token) {
      const preview = `将把预订 ${reservation.reservationId} 的托运行李从 `
        + `${reservation.checkedBags} 件改为 ${totalBags} 件。`
        + `${TIER_TEXT[user?.memberTier] || ''}${CABIN_TEXT[reservation.cabin] || ''}`
        + `免费额度 ${free} 件，`
        + (fee > 0
          ? `超出 ${billable} 件，需付 ￥${fee.toFixed(2)}。`
          : '未超出免费额度，不额外收费。')
      const created = createApproval(session, {
        action: 'update_baggages',
        subject: reservation.reservationId,
        preview,
        effect: { totalBags, fee },
      })
      return finish(store, sessionId, surface, name,
        approvalPrompt(created.preview), false,
        { approval: created, needsApproval: true, fee },
        `加行李 ${reservation.reservationId} 待客户批准`, null)
    }

    const consumed = consumeApproval(session, {
      action: 'update_baggages', subject: reservation.reservationId, token,
    })
    if (consumed.error) {
      return finish(store, sessionId, surface, name,
        APPROVAL_ERROR_TEXT[consumed.error], false,
        { approvalError: consumed.error }, null, `批准令牌校验失败：${consumed.error}`)
    }

    reservation.checkedBags = consumed.effect.totalBags
    if (consumed.effect.fee > 0) {
      reservation.total = Math.round((reservation.total + consumed.effect.fee) * 100) / 100
      reservation.payment.transactions.push({ type: 'payment', amount: consumed.effect.fee })
    }
    store.bumpVersion(sessionId)
    return finish(store, sessionId, surface, name,
      `已把托运行李改为 ${consumed.effect.totalBags} 件`
      + (consumed.effect.fee > 0 ? `，收取 ￥${consumed.effect.fee.toFixed(2)}。` : '。'),
      true, { totalBags: consumed.effect.totalBags, fee: consumed.effect.fee },
      `${reservation.reservationId} 行李改为 ${consumed.effect.totalBags} 件`, null)
  }

  if (name === 'cancel_reservation') {
    const reservationId = clean(args.reservationId).toUpperCase()
    const reason = clean(args.reason)
    const token = clean(args.approval_token)

    const reservation = db.reservations.find(item => (
      item.reservationId.toUpperCase() === reservationId
      && item.userId === identity.userId
    ))
    if (!reservation) {
      return finish(store, sessionId, surface, name,
        '在这位客户名下没有找到这笔预订，请确认编号。', false, { found: false }, null, null)
    }
    if (reservation.status === 'cancelled') {
      return finish(store, sessionId, surface, name,
        '这笔预订已经退过票了。', false, { blocked: 'already_cancelled' }, null, null)
    }

    const user = db.users.find(item => item.userId === reservation.userId)

    // 여섯 가지 입력을 결정 테이블에 순서대로 전달합니다. 테이블의 순서는 의도적으로 설정된 것으로, 이미 비행한 항공편 > 항공사 취소 > 24 시간 이내 > 비즈니스
    // 클래스 > 보험의 우선순위를 따릅니다. 오류 처리 시 '비행한 비즈니스 클래스'를 전체 환불로 잘못 판단할 수 있으므로, airline.test.mjs에서 각
    // 경우를 단언하여 검증했습니다. 따라서 여기서는 입력만 정확히 추출하는 데 집중합니다.
    const verdict = decide(guards, 'refundable', {
      hasFlownSegment: String(hasFlownSegment(db, reservation)),
      flightStatus: cancelledByAirline(db, reservation) ? 'cancelled' : 'scheduled',
      hoursSinceBooking: hoursSince(reservation.bookedAt),
      cabin: reservation.cabin,
      hasInsurance: String(Boolean(reservation.insurance)),
    })

    if (!verdict.available) {
      return finish(store, sessionId, surface, name,
        '退票资格判定没有配置，不能自行决定。请向客户说明需要人工确认，然后调用 transfer_to_human。',
        false, { blocked: 'no_decision_table' }, null, '缺 refundable 决策表')
    }
    if (verdict.outcome !== 'full_refund') {
      return finish(store, sessionId, surface, name,
        `这笔预订不能退款：${verdict.reason || '不符合退款条件'}。`,
        false, { blocked: 'not_refundable' }, null, null)
    }

    // 제 6 조는 "여행 보험을 가입하고 건강 또는 날씨로 인한 사고"라고 규정되어 있습니다. 의사결정표의 한 행으로는 '그리고' 이후의 조건을 표현할 수 없으므로,
    // 원인은 데이터베이스 필드가 아닌 고객의 구두 설명이므로 이를 분리하여 처리합니다: 표에는 상황만 명시하고, 열거형 목록에는 원인만 포함합니다.
    //
    // 보험으로만 환불받을 수 있을 때에만 사유를 요구한다. 비즈니스석, 발권 후 24시간 이내, 항공사 취소는 원래 전액 환불 가능하므로 사유가 불분명하다는 이유로
    // 거부하면 안 된다.
    const viaInsurance = verdict.reason?.includes('保险')
    if (viaInsurance) {
      const allowed = enumValues(guards, 'insurance_refund_reason')
      if (allowed && !allowed.includes(reason)) {
        return finish(store, sessionId, surface, name,
          `走旅行保险全额退款时，原因只能是${allowed.map(item => `「${item}」`).join('或')}。`
          + '请向客户确认具体是哪一种，细则只认这两类。',
          false, { blocked: 'insurance_reason' }, null, null)
      }
    }

    // 초한계 토큰 발급: 토큰이 없으면 실행 자체가 불가능하므로 이 한계치는 인터셉트(차단)로 동작하며 단순 경고가 아님.
    const authority = decide(guards, 'refund_authority', { amount: reservation.total })
    if (authority.outcome === 'escalate') {
      return finish(store, sessionId, surface, name,
        `退款金额 ￥${reservation.total.toFixed(2)} ${authority.reason || '超出客服权限'}，`
        + '客服不能自行处理。请向客户说明需要主管审批，然后调用 transfer_to_human。',
        false, { blocked: 'over_ceiling', total: reservation.total },
        `退款 ￥${reservation.total.toFixed(2)} 超上限，需转人工`, null)
    }

    if (!token) {
      const route = describeSegments(db, reservation)
        .split('\n')[0]
        .replace(/^\s*·\s*/, '')
      const preview = `将为预订 ${reservation.reservationId} 办理退票：${route}，`
        + `${refundNarrative(user, reservation, reservation.total)}。`
        + `依据：${verdict.reason || '符合退款条件'}。`
      const created = createApproval(session, {
        action: 'cancel_reservation',
        subject: reservation.reservationId,
        preview,
        effect: { reason, amount: reservation.total },
      })
      return finish(store, sessionId, surface, name,
        approvalPrompt(created.preview), false,
        { approval: created, needsApproval: true },
        `退票 ${reservation.reservationId} 待客户批准`, null)
    }

    const consumed = consumeApproval(session, {
      action: 'cancel_reservation', subject: reservation.reservationId, token,
    })
    if (consumed.error) {
      return finish(store, sessionId, surface, name,
        APPROVAL_ERROR_TEXT[consumed.error], false,
        { approvalError: consumed.error }, null, `批准令牌校验失败：${consumed.error}`)
    }

    reservation.status = 'cancelled'
    reservation.cancelledAt = new Date().toISOString()
    reservation.cancelReason = consumed.effect.reason || null
    reservation.payment.transactions.push({ type: 'refund', amount: consumed.effect.amount })
    const method = user?.paymentMethods?.find(item => item.id === reservation.payment.methodId)
    if (method?.type === 'gift_card') {
      // 기프트카드는 즉시 환불되므로 잔액에 바로 반영해 고객이 곧바로 조회할 수 있게 한다.
      method.balance = Math.round((method.balance + consumed.effect.amount) * 100) / 100
    }
    store.bumpVersion(sessionId)

    return finish(store, sessionId, surface, name,
      `预订 ${reservation.reservationId} 已退票，`
      + `${refundNarrative(user, reservation, consumed.effect.amount)}。`,
      true, { cancelled: true, amount: consumed.effect.amount },
      `退票 ${reservation.reservationId} ￥${consumed.effect.amount.toFixed(2)}`, null)
  }

  if (name === 'update_flights') {
    const located = locate(db, identity, args.reservationId)
    if (located.error) {
      return finish(store, sessionId, surface, name, located.error, false, {}, null, null)
    }
    const { reservation, user } = located
    const token = clean(args.approval_token)
    const flightNo = clean(args.flightNo).toUpperCase()
    const date = clean(args.date)

    // 특가 일반석과 이미 탑승한 항공편은 변경할 수 없다. 두 조건 모두 표에서 판정한다.
    const changeable = decide(guards, 'changeable', {
      cabin: reservation.cabin,
      hasFlownSegment: String(hasFlownSegment(db, reservation)),
    })
    if (changeable.outcome !== 'allow') {
      return finish(store, sessionId, surface, name,
        `这笔预订不能改签：${changeable.reason || '不符合改签条件'}。`,
        false, { blocked: 'not_changeable' }, null, null)
    }

    // 단일 구간 변경만 지원하며, 다중 구간 중 어느 구간을 변경할지, 나머지 구간은 어떻게 처리하는지에 대한 세부 규정이 명시되어 있지 않으므로 추측하지 않고 인공
    // 서비스로 전환합니다.
    if (reservation.segments.length !== 1) {
      return finish(store, sessionId, surface, name,
        '这笔预订有多个航段，细则里没有规定多航段改签怎么处理。'
        + '请向客户说明需要人工确认，然后调用 transfer_to_human。',
        false, { blocked: 'policy_gap' }, null, null)
    }

    const current = flightOf(db, reservation.segments[0].flightNo, reservation.segments[0].date).flight
    const target = flightOf(db, flightNo, date)
    if (target.ambiguous) {
      const days = target.ambiguous.map(item => item.date).join('、')
      return finish(store, sessionId, surface, name,
        `${flightNo} 在 ${days} 都有航班，请向客户确认改到哪一天。`,
        false, { ambiguous: true }, null, null)
    }
    if (!target.flight) {
      return finish(store, sessionId, surface, name,
        `查不到航班 ${flightNo}${date ? ` ${date}` : ''}，请确认航班号和日期。`,
        false, { found: false }, null, null)
    }
    const next = target.flight

    // 출발지 및 목적지를 변경할 수 없는 규칙은 제 3 조에 명시되어 있습니다. 이 조항은 의사결정표에는 포함되지 않으며, 이는 단순한 조정 가능한 비즈니스 파라미터가
    // 아니라, 변경 예약이라는 동작 자체의 정의입니다.
    if (next.from !== current.from || next.to !== current.to) {
      return finish(store, sessionId, surface, name,
        `改签不能改变航线。原航段是 ${current.from} 到 ${current.to}，`
        + `${next.flightNo} 是 ${next.from} 到 ${next.to}。`,
        false, { blocked: 'route_changed' }, null, null)
    }
    if (next.flightNo === current.flightNo && next.date === current.date) {
      return finish(store, sessionId, surface, name,
        '这就是当前的航班，不需要改签。', false, { blocked: 'same_flight' }, null, null)
    }
    if ((next.seats?.[reservation.cabin] ?? 0) <= 0) {
      return finish(store, sessionId, surface, name,
        `${next.flightNo} 的${CABIN_TEXT[reservation.cabin]}已经没有余量了。`
        + '可以用 search_flights 看别的航班。',
        false, { blocked: 'no_seat' }, null, null)
    }

    const feeVerdict = decide(guards, 'change_fee', { cabin: reservation.cabin })
    const fee = typeof feeVerdict.outcome === 'number' && feeVerdict.outcome >= 0
      ? feeVerdict.outcome
      : 0
    const diff = Math.round(
      (next.prices[reservation.cabin] - current.prices[reservation.cabin]) * 100,
    ) / 100
    const payable = Math.round((fee + Math.max(diff, 0)) * 100) / 100

    // 금전 거래의 권한 한도를 확인할 때 수수료와 추가로 부담할 운임 차액을 합산한다.
    const authority = decide(guards, 'refund_authority', {
      amount: Math.max(payable, -diff),
    })
    if (authority.outcome === 'escalate') {
      return finish(store, sessionId, surface, name,
        `这笔改签涉及金额 ${authority.reason || '超出客服权限'}，不能自行处理。`
        + '请向客户说明需要主管审批，然后调用 transfer_to_human。',
        false, { blocked: 'over_ceiling' }, null, `改签金额超上限，需转人工`)
    }

    // 동일한 승인에는 동일한 대상, 동일한 원 예약 및 동일한 견적을 제출할 수 있습니다. 확인 시 파라미터 드리프트를 방지하거나 미리보기 후 다른 작업으로 인해 예약이
    // 변경되는 것을 막기 위함입니다.
    const approvalSubject = JSON.stringify([
      reservation.reservationId, reservation.segments, reservation.cabin,
      reservation.total, next.flightNo, next.date, fee, diff,
    ])
    if (!token) {
      const preview = `将把预订 ${reservation.reservationId} 从 `
        + `${current.flightNo}（${current.date} ${current.departure}）改到 `
        + `${next.flightNo}（${next.date} ${next.departure}）。`
        + `${CABIN_TEXT[reservation.cabin]}改签手续费 ￥${fee.toFixed(2)}，`
        + `${differenceNarrative(user, reservation, diff)}。`
      const created = createApproval(session, {
        action: 'update_flights',
        subject: approvalSubject,
        preview,
        effect: { flightNo: next.flightNo, date: next.date, fee, diff },
      })
      return finish(store, sessionId, surface, name,
        approvalPrompt(created.preview), false,
        { approval: created, needsApproval: true, fee, diff },
        `改签 ${reservation.reservationId} 待客户批准`, null)
    }

    const consumed = consumeApproval(session, {
      action: 'update_flights', subject: approvalSubject, token,
    })
    if (consumed.error) {
      return finish(store, sessionId, surface, name,
        APPROVAL_ERROR_TEXT[consumed.error], false,
        { approvalError: consumed.error }, null, `批准令牌校验失败：${consumed.error}`)
    }

    // 여량: 기존 항공편은 되돌리고, 신규 항공편은 차감합니다.
    current.seats[reservation.cabin] += 1
    next.seats[reservation.cabin] -= 1
    reservation.segments[0] = { flightNo: consumed.effect.flightNo, date: consumed.effect.date }
    const delta = Math.round((consumed.effect.fee + consumed.effect.diff) * 100) / 100
    reservation.total = Math.round((reservation.total + delta) * 100) / 100
    reservation.payment.transactions.push({
      type: delta >= 0 ? 'payment' : 'refund',
      amount: Math.abs(delta),
    })
    store.bumpVersion(sessionId)
    return finish(store, sessionId, surface, name,
      `已改签到 ${consumed.effect.flightNo}（${consumed.effect.date}）。`
      + (delta > 0 ? `共收取 ￥${delta.toFixed(2)}。`
        : delta < 0 ? `退回 ￥${Math.abs(delta).toFixed(2)}。` : '无需补款。'),
      true, { changed: true, flightNo: consumed.effect.flightNo },
      `改签 ${reservation.reservationId} → ${consumed.effect.flightNo}`, null)
  }

  if (name === 'update_cabin') {
    const located = locate(db, identity, args.reservationId)
    if (located.error) {
      return finish(store, sessionId, surface, name, located.error, false, {}, null, null)
    }
    const { reservation, user } = located
    const token = clean(args.approval_token)
    const cabin = clean(args.cabin)

    const allowedCabins = enumValues(guards, 'cabin')
    if (allowedCabins && !allowedCabins.includes(cabin)) {
      return finish(store, sessionId, surface, name,
        `舱位只能是${allowedCabins.map(item => `${CABIN_TEXT[item] || item}`).join('、')}。`,
        false, {}, null, null)
    }
    if (cabin === reservation.cabin) {
      return finish(store, sessionId, surface, name,
        `这笔预订已经是${CABIN_TEXT[cabin]}了。`, false, { blocked: 'same_cabin' }, null, null)
    }

    // [좌석 변경이 재예약보다 유연함] 모든 좌석 등급이 변경 가능하며, 저가 경제좌석도 포함됩니다. 단, 이미 비행한 구간은 예외입니다. 이 점은 changeable
    // 테이블을 의도적으로 두 개의 테이블로 분리한 이유입니다.
    const editable = decide(guards, 'cabin_changeable', {
      hasFlownSegment: String(hasFlownSegment(db, reservation)),
    })
    if (editable.outcome !== 'allow') {
      return finish(store, sessionId, surface, name,
        `这笔预订不能改舱位：${editable.reason || '不符合条件'}。`,
        false, { blocked: 'not_editable' }, null, null)
    }

    // 목표 좌석의 각 구간마다 여유가 있어야 합니다 — 동일한 예약 내에서는 좌석이 반드시 일치해야 하며, 한 구간에 좌석이 없으면 전체 변경이 불가능합니다.
    const shortage = reservation.segments.find(segment => {
      const { flight } = flightOf(db, segment.flightNo, segment.date)
      return (flight?.seats?.[cabin] ?? 0) <= 0
    })
    if (shortage) {
      return finish(store, sessionId, surface, name,
        `${shortage.flightNo} 的${CABIN_TEXT[cabin]}没有余量，`
        + '而同一预订内所有航段的舱位必须一致，所以这笔改不了。',
        false, { blocked: 'no_seat' }, null, null)
    }

    const diff = Math.round(
      (fareOf(db, reservation, cabin) - fareOf(db, reservation)) * 100,
    ) / 100
    const authority = decide(guards, 'refund_authority', { amount: Math.abs(diff) })
    if (authority.outcome === 'escalate') {
      return finish(store, sessionId, surface, name,
        `差价 ￥${Math.abs(diff).toFixed(2)} ${authority.reason || '超出客服权限'}，`
        + '不能自行处理。请向客户说明需要主管审批，然后调用 transfer_to_human。',
        false, { blocked: 'over_ceiling' }, null, '改舱位差价超上限，需转人工')
    }

    const approvalSubject = JSON.stringify([
      reservation.reservationId, reservation.segments, reservation.cabin,
      reservation.total, cabin, diff,
    ])
    if (!token) {
      const preview = `将把预订 ${reservation.reservationId} 从`
        + `${CABIN_TEXT[reservation.cabin]}改为${CABIN_TEXT[cabin]}，航班不变。`
        + `${differenceNarrative(user, reservation, diff)}。`
      const created = createApproval(session, {
        action: 'update_cabin',
        subject: approvalSubject,
        preview,
        effect: { cabin, diff },
      })
      return finish(store, sessionId, surface, name,
        approvalPrompt(created.preview), false,
        { approval: created, needsApproval: true, diff },
        `改舱位 ${reservation.reservationId} 待客户批准`, null)
    }

    const consumed = consumeApproval(session, {
      action: 'update_cabin', subject: approvalSubject, token,
    })
    if (consumed.error) {
      return finish(store, sessionId, surface, name,
        APPROVAL_ERROR_TEXT[consumed.error], false,
        { approvalError: consumed.error }, null, `批准令牌校验失败：${consumed.error}`)
    }

    const from = reservation.cabin
    for (const segment of reservation.segments) {
      const { flight } = flightOf(db, segment.flightNo, segment.date)
      if (!flight) continue
      flight.seats[from] += 1
      flight.seats[consumed.effect.cabin] -= 1
    }
    reservation.cabin = consumed.effect.cabin
    reservation.total = Math.round((reservation.total + consumed.effect.diff) * 100) / 100
    reservation.payment.transactions.push({
      type: consumed.effect.diff >= 0 ? 'payment' : 'refund',
      amount: Math.abs(consumed.effect.diff),
    })
    store.bumpVersion(sessionId)
    return finish(store, sessionId, surface, name,
      `已改为${CABIN_TEXT[consumed.effect.cabin]}。`
      + (consumed.effect.diff > 0 ? `收取差价 ￥${consumed.effect.diff.toFixed(2)}。`
        : consumed.effect.diff < 0 ? `退回差价 ￥${Math.abs(consumed.effect.diff).toFixed(2)}。`
          : '票价相同。'),
      true, { cabin: consumed.effect.cabin, diff: consumed.effect.diff },
      `${reservation.reservationId} 改为${CABIN_TEXT[consumed.effect.cabin]}`, null)
  }

  if (name === 'send_certificate') {
    const located = locate(db, identity, args.reservationId)
    if (located.error) {
      return finish(store, sessionId, surface, name, located.error, false, {}, null, null)
    }
    const { reservation } = located
    const token = clean(args.approval_token)

    // 동일 예약은 한 번만 발송할 수 있다는 규칙 제 7 조. 이 상태는 예약에 기록합니다 — 모델이 "방금 발송했다"는 것을 기억하는 방식으로는 유지하기 어렵습니다,
    // 특히 긴 통화의 경우.
    if (reservation.certificateIssued) {
      return finish(store, sessionId, surface, name,
        `这笔预订已经发过延误补偿了`
        + `（￥${reservation.certificateIssued.amount}，`
        + `${String(reservation.certificateIssued.at).slice(0, 10)}）。`
        + '细则规定同一预订只能发一次。',
        false, { blocked: 'already_issued' }, null, null)
    }

    // 이 예약에서 가장 오래 지연된 구간을 선택합니다 — 보상은 가장 심각한 지연 기준으로 계산됩니다.
    const worst = reservation.segments.reduce((max, segment) => {
      const { flight } = flightOf(db, segment.flightNo, segment.date)
      const hours = flight?.status === 'delayed' ? (flight.delayHours || 0) : 0
      return hours > max ? hours : max
    }, 0)

    const verdict = decide(guards, 'delay_compensation', { delayHours: worst })
    if (!verdict.available) {
      return finish(store, sessionId, surface, name,
        '延误补偿标准没有配置，不能自行决定金额。请转人工确认。',
        false, { blocked: 'no_decision_table' }, null, '缺 delay_compensation 表')
    }
    const amount = Number(verdict.outcome) || 0
    if (amount <= 0) {
      return finish(store, sessionId, surface, name,
        worst > 0
          ? `延误 ${worst} 小时，${verdict.reason || '不足补偿门槛'}。`
          : '这笔预订的航班没有延误记录，没有补偿。',
        false, { blocked: 'no_compensation', delayHours: worst }, null, null)
    }

    const authority = decide(guards, 'refund_authority', { amount })
    if (authority.outcome === 'escalate') {
      return finish(store, sessionId, surface, name,
        `补偿金额 ￥${amount.toFixed(2)} ${authority.reason || '超出客服权限'}，`
        + '不能自行发放。请转人工主管。',
        false, { blocked: 'over_ceiling' }, null, '补偿金额超上限，需转人工')
    }

    if (!token) {
      const preview = `将为预订 ${reservation.reservationId} 发放 ￥${amount.toFixed(2)} 旅行券，`
        + `依据是航班延误 ${worst} 小时。旅行券余额不可退现，同一预订只能发一次。`
      const created = createApproval(session, {
        action: 'send_certificate',
        subject: reservation.reservationId,
        preview,
        effect: { amount, delayHours: worst },
      })
      return finish(store, sessionId, surface, name,
        approvalPrompt(created.preview), false,
        { approval: created, needsApproval: true, amount },
        `发补偿 ${reservation.reservationId} 待客户批准`, null)
    }

    const consumed = consumeApproval(session, {
      action: 'send_certificate', subject: reservation.reservationId, token,
    })
    if (consumed.error) {
      return finish(store, sessionId, surface, name,
        APPROVAL_ERROR_TEXT[consumed.error], false,
        { approvalError: consumed.error }, null, `批准令牌校验失败：${consumed.error}`)
    }

    reservation.certificateIssued = {
      amount: consumed.effect.amount,
      delayHours: consumed.effect.delayHours,
      at: new Date().toISOString(),
    }
    store.bumpVersion(sessionId)
    return finish(store, sessionId, surface, name,
      `已发放 ￥${consumed.effect.amount.toFixed(2)} 旅行券，`
      + `依据航班延误 ${consumed.effect.delayHours} 小时。余额不可退现。`,
      true, { amount: consumed.effect.amount },
      `${reservation.reservationId} 发补偿 ￥${consumed.effect.amount}`, null)
  }

  if (name === 'transfer_to_human') {
    const reason = clean(args.reason)
    if (!reason) {
      return finish(store, sessionId, surface, name,
        '转接需要写明原因，一句话说清为什么自己办不了。', false, {}, null, null)
    }
    session.transferred = { at: Date.now(), reason }
    store.bumpVersion(sessionId)
    return finish(store, sessionId, surface, name,
      `已转接人工，原因：${reason}。请告知客户「正在为您转接人工，请稍等」。`,
      true, { transferred: true }, `转人工：${reason}`, null)
  }

  throw new Error(`Unknown reservations action: ${name}`)
}

// 공통 종료 처리에서 감사 기록을 남기고 필요할 때 bumpVersion을 호출한 뒤 toolResult를 반환한다. returns/execute.mjs의 같은
// 이름의 함수와 구조를 맞춘다. 두 도메인 모두 데이터베이스 쓰기 도구의 모든 호출을 기록하며 차단된 호출도 포함한다.
function finish(store, sessionId, surface, tool, content, changed, data, summary, warning) {
  store.appendAudit(sessionId, {
    tool,
    surface,
    ok: changed || !data?.blocked,
    summary: summary || content.slice(0, 120),
    warning: warning || null,
  })
  return toolResult(content, store.mutable(sessionId), changed, data || {})
}
