import { clean, toolResult } from '../shared.mjs'
import { checkPreconditions, decide, enumValues, loadGuards } from '../../guards.mjs'
import {
  APPROVAL_ERROR_TEXT,
  approvalPrompt,
  consumeApproval,
  createApproval,
} from '../approval.mjs'

// 반품 기한, 환불 한도, 취소 가능한 상태는 domains 아래 도메인별 guards.json에 정의한다. 이전에는 이 파일에 하드코딩했지만 이제 관리자는 코드
// 변경 요청 없이 설정 콘솔에서 숫자를 바꿔 동작을 조정할 수 있다.
//
// 여기서 두 가지 작업만 수행합니다: DB에서 모델에 필요한 입력(카테고리, 일수, 상태, 금액)을 조회하고, 의사결정 결과를 모델이 이해할 수 있는 형식으로
// 변환하는 것입니다.
//
// 과거에 '도구 레벨 상태 머신'을 반대했던 이유는 '시나리오마다 전제 조건이 달라서 도구 정의에 하드코딩하면 시나리오 차이를 반영할 수 없고, 열거가 빠지면 해당
// 시나리오를 사용할 수 없다'는 것이었습니다. 구성화가 첫 두 문제를 해결하고, 세 번째 문제는 `guards.mjs`의 기본 허용으로 해결됩니다 — 단순히 보호
// 단계가 하나 더 생길 뿐입니다.

const CATEGORY_TEXT = Object.freeze({
  apparel: '服饰鞋包',
  accessory: '配件',
  digital: '数码电子',
  appliance: '家用电器',
  furniture: '家具',
})

const STATUS_TEXT = Object.freeze({
  pending: '未发货',
  shipped: '已发货',
  delivered: '已签收',
  cancelled: '已取消',
})

function daysSince(iso) {
  if (!iso) return null
  return Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000)
}

function locateOrder(db, ownerId, raw) {
  const needle = clean(raw).replace(/^#/, '')
  const mine = db.orders.filter(order => order.userId === ownerId)
  const exact = mine.find(order => order.orderId.replace(/^#/, '') === needle)
  if (exact) return { order: exact }
  if (needle.length >= 3 && needle.length < 8) {
    const tail = mine.filter(order => order.orderId.endsWith(needle))
    if (tail.length === 1) return { order: tail[0] }
    if (tail.length > 1) return { ambiguous: tail.map(order => order.orderId) }
  }
  return {}
}

function productOf(db, item) {
  return db.products.find(entry => entry.productId === item.productId)
}

// 세칙 제6조에 따라 기프트카드는 즉시, 나머지는 영업일 3~7일 후에 환불된다. 복합 결제에서는 고객이 전액 즉시 환불된다고 오해하지 않도록 결제 수단별로 안내한다.
function refundNarrative(order, user, amount) {
  const method = user.paymentMethods.find(entry => entry.id === order.payment.methodId)
  if (method?.type === 'gift_card') {
    return `￥${amount.toFixed(2)} 将即时退回礼品卡余额`
  }
  const label = method?.type === 'alipay' ? '支付宝' : `${method?.brand || ''}信用卡`
  return `￥${amount.toFixed(2)} 将退回${label}，3 到 7 个工作日到账`
}

function finish(store, sessionId, surface, tool, content, changed, data, summary, warning) {
  store.appendAudit(sessionId, {
    tool, surface, ok: !warning && changed !== false, summary: summary || content, warning,
  })
  return toolResult(content, store.mutable(sessionId), changed, data)
}

export function executeReturnsTool(name, args, { store, sessionId, surface }) {
  const session = store.mutable(sessionId)
  const guards = loadGuards(session.domain)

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

  // 이전에는 고정된 `guardVerified`가 사용되었으나, 이제 `guards.json`에서 설정을 읽도록 변경되었습니다. 관리자가 "반품 처리 전 반드시
  // 확인해야 할 항목" 을 자유롭게 지정할 수 있습니다.
  const gate = checkPreconditions(guards, name, session)
  if (!gate.ok) {
    return finish(store, sessionId, surface, name, gate.message, false,
      { blocked: 'precondition', missing: gate.missing },
      null, `${name} 缺前置条件：${gate.missing.join('、')}`)
  }

  const ownerId = session.identity.userId
  const { db } = session
  const located = locateOrder(db, ownerId, args.orderId)
  if (located.ambiguous) {
    return finish(store, sessionId, surface, name,
      `后四位对应到 ${located.ambiguous.length} 笔订单：${located.ambiguous.join('、')}。`
      + '请让客户念出完整订单号。', false, { ambiguous: located.ambiguous }, null, null)
  }
  if (!located.order) {
    return finish(store, sessionId, surface, name,
      '在这位客户名下没有找到这笔订单，请确认订单号。', false, { found: false },
      `未找到订单 ${clean(args.orderId)}`, null)
  }
  const order = located.order
  const user = db.users.find(entry => entry.userId === ownerId)
  const token = clean(args.approval_token)

  if (name === 'cancel_order') {
    // 어떤 상태가 변경된 의사결정표에서 읽을 수 없게 되나요? 이전에 `status !== 'pending'`로 하드코딩되어 있었습니다.
    const cancellable = decide(guards, 'cancellable', { status: order.status })
    if (cancellable.outcome !== 'allow') {
      const detail = cancellable.reason || `当前状态「${STATUS_TEXT[order.status] || order.status}」不允许取消`
      return finish(store, sessionId, surface, name,
        `这笔订单不能取消：${detail}。`,
        false, { blocked: 'not_cancellable' }, null, null)
    }
    const allowedReasons = enumValues(guards, 'cancel_reason')
    const reason = clean(args.reason)
    if (allowedReasons && !allowedReasons.includes(reason)) {
      return finish(store, sessionId, surface, name,
        `取消原因只能是${allowedReasons.map(item => `「${item}」`).join('或')}，`
        + '请把客户的说法归到最接近的一种。',
        false, {}, null, null)
    }

    // 한도를 넘으면 토큰을 발급하지 않는다. 실행에는 토큰이 필요하므로 경고만 띄우는 것이 아니라 작업을 차단한다. 한도는 guards.json의
    // refund_authority 표에서 읽는다.
    const authority = decide(guards, 'refund_authority', { amount: order.total })
    if (authority.outcome === 'escalate') {
      return finish(store, sessionId, surface, name,
        `退款金额 ￥${order.total.toFixed(2)} ${authority.reason || '超出客服权限'}，`
        + '客服不能自行处理。请向客户说明需要主管审批，然后调用 transfer_to_human。',
        false, { blocked: 'over_ceiling', total: order.total },
        `退款 ￥${order.total.toFixed(2)} 超上限，需转人工`, null)
    }

    if (!token) {
      const items = order.items
        .map(item => `${productOf(db, item)?.name || item.productId} ×${item.quantity}`)
        .join('、')
      const preview = `将取消订单 ${order.orderId}：${items}，`
        + `${refundNarrative(order, user, order.total)}。原因记为「${reason}」。`
      const created = createApproval(session, {
        action: 'cancel_order', subject: order.orderId, preview,
        effect: { reason },
      })
      return finish(store, sessionId, surface, name,
        approvalPrompt(created.preview), false,
        { approval: created, needsApproval: true }, `取消 ${order.orderId} 待客户批准`, null)
    }

    const consumed = consumeApproval(session, {
      action: 'cancel_order', subject: order.orderId, token,
    })
    if (consumed.error) {
      return finish(store, sessionId, surface, name,
        APPROVAL_ERROR_TEXT[consumed.error], false,
        { approvalError: consumed.error }, null, `批准令牌校验失败：${consumed.error}`)
    }

    order.status = 'cancelled'
    order.cancelledAt = new Date().toISOString()
    order.cancelReason = consumed.effect.reason
    order.payment.transactions.push({ type: 'refund', amount: order.total })
    const method = user.paymentMethods.find(entry => entry.id === order.payment.methodId)
    if (method?.type === 'gift_card') {
      method.balance = Math.round((method.balance + order.total) * 100) / 100
    }
    store.bumpVersion(sessionId)
    return finish(store, sessionId, surface, name,
      `订单 ${order.orderId} 已取消，${refundNarrative(order, user, order.total)}。`,
      true, { cancelled: true, refund: order.total },
      `取消 ${order.orderId}，退款 ￥${order.total.toFixed(2)}`, null)
  }

  if (name === 'return_items') {
    // 반품을 허용하는 주문 상태는 결정표에서 읽는다.
    const returnable = decide(guards, 'returnable_status', { status: order.status })
    if (returnable.outcome !== 'allow') {
      return finish(store, sessionId, surface, name,
        returnable.reason || `当前状态「${STATUS_TEXT[order.status] || order.status}」不能退货。`,
        false, { blocked: 'not_returnable' }, null, null)
    }

    const wanted = Array.isArray(args.itemIds) ? [...new Set(args.itemIds.map(clean).filter(Boolean))] : []
    const unknown = wanted.filter(itemId => !order.items.some(item => item.itemId === itemId))
    if (unknown.length) {
      return finish(store, sessionId, surface, name,
        `订单中没有款式编号 ${unknown.join('、')}；请用 get_order 核对后再办理，当前没有提交任何退货。`,
        false, { blocked: 'item_not_in_order', unknown }, null, null)
    }
    const targets = wanted.length
      ? order.items.filter(item => wanted.includes(item.itemId))
      : order.items
    if (!targets.length) {
      return finish(store, sessionId, surface, name,
        '指定的款式不在这笔订单里。请用 get_order 核对款式编号。',
        false, { blocked: 'item_not_in_order' }, null, null)
    }
    if (order.returnedItemIds?.length) {
      const already = targets.filter(item => order.returnedItemIds.includes(item.itemId))
      if (already.length) {
        return finish(store, sessionId, surface, name,
          `${already.map(item => productOf(db, item)?.name).join('、')}已经退过了，不能重复退。`,
          false, { blocked: 'already_returned' }, null, null)
      }
    }

    // 자격 판정: return_window 결정표를 순차적으로 확인합니다.
    // "policy_gap"은 코드 내의 undefined 분기 가 아닌 테이블의 포괄적 처리 행입니다. 가구 카테고리는 policy에 시간 제한이 명시되지 않아, 해당
    // 항목이 테이블에 존재하지 않습니다. 이 포괄적 처리 행은 이를 인공 처리로 리디렉션하며 임의의 일수 추측을 방지합니다. 이는 "가짜 데이터 생성 금지" 메커니즘의
    // 구현 형태입니다.
    const elapsed = daysSince(order.deliveredAt)
    const uncovered = []
    const expired = []
    for (const item of targets) {
      const product = productOf(db, item)
      const verdict = decide(guards, 'return_window', {
        category: product?.category,
        daysSinceDelivery: elapsed,
      })
      if (!verdict.available || verdict.outcome === 'policy_gap') {
        uncovered.push(`${product?.name}（${CATEGORY_TEXT[product?.category] || product?.category}）`)
      } else if (verdict.outcome === 'expired') {
        expired.push(`${product?.name}（${verdict.reason || '超出时限'}）`)
      }
    }
    if (uncovered.length) {
      return finish(store, sessionId, surface, name,
        `细则里没有规定 ${uncovered.join('、')} 这一类的退货时限，`
        + '不要自行判断或估算。请向客户说明需要人工确认，然后调用 transfer_to_human。',
        false, { blocked: 'policy_gap' },
        `细则未覆盖：${uncovered.join('、')}`, null)
    }
    if (expired.length) {
      return finish(store, sessionId, surface, name,
        `这笔订单签收已 ${elapsed} 天，${expired.join('、')}已超出退货时限，不能受理。`,
        false, { blocked: 'window_expired', elapsed },
        `超出时限 ${elapsed} 天，拒绝退货`, null)
    }

    const amount = Math.round(
      targets.reduce((acc, item) => acc + item.price * item.quantity, 0) * 100,
    ) / 100
    const authority = decide(guards, 'refund_authority', { amount })
    if (authority.outcome === 'escalate') {
      return finish(store, sessionId, surface, name,
        `退款金额 ￥${amount.toFixed(2)} ${authority.reason || '超出客服权限'}，客服不能自行处理。`
        + '请向客户说明需要主管审批，然后调用 transfer_to_human。',
        false, { blocked: 'over_ceiling', amount },
        `退款 ￥${amount.toFixed(2)} 超上限，需转人工`, null)
    }

    // subject에 품목을 포함해야 부분 반품 시 헤드폰 반품 승인을 마우스 반품에 재사용할 수 없다.
    const subject = `${order.orderId}#${targets.map(item => item.itemId).sort().join(',')}`
    if (!token) {
      const list = targets
        .map(item => `${productOf(db, item)?.name} ×${item.quantity}`)
        .join('、')
      const preview = `将为订单 ${order.orderId} 办理退货：${list}，`
        + `${refundNarrative(order, user, amount)}。签收已 ${elapsed} 天，在时限内。`
      const created = createApproval(session, {
        action: 'return_items', subject, preview,
        effect: { itemIds: targets.map(item => item.itemId), amount },
      })
      return finish(store, sessionId, surface, name,
        approvalPrompt(created.preview), false,
        { approval: created, needsApproval: true, amount }, `退货 ${order.orderId} 待客户批准`, null)
    }

    const consumed = consumeApproval(session, { action: 'return_items', subject, token })
    if (consumed.error) {
      return finish(store, sessionId, surface, name,
        APPROVAL_ERROR_TEXT[consumed.error], false,
        { approvalError: consumed.error }, null, `批准令牌校验失败：${consumed.error}`)
    }

    order.returnedItemIds = [...(order.returnedItemIds || []), ...consumed.effect.itemIds]
    order.payment.transactions.push({ type: 'refund', amount: consumed.effect.amount })
    const method = user.paymentMethods.find(entry => entry.id === order.payment.methodId)
    if (method?.type === 'gift_card') {
      method.balance = Math.round((method.balance + consumed.effect.amount) * 100) / 100
    }
    store.bumpVersion(sessionId)
    return finish(store, sessionId, surface, name,
      `退货已受理，${refundNarrative(order, user, consumed.effect.amount)}。`
      + '请告知客户把商品按原包装寄回。',
      true, { returned: true, refund: consumed.effect.amount },
      `退货 ${order.orderId}，退款 ￥${consumed.effect.amount.toFixed(2)}`, null)
  }

  if (name === 'modify_address') {
    const editable = decide(guards, 'address_editable', { status: order.status })
    if (editable.outcome !== 'allow') {
      return finish(store, sessionId, surface, name,
        editable.reason || `当前状态「${STATUS_TEXT[order.status] || order.status}」不能改地址。`,
        false, { blocked: 'not_editable' }, null, null)
    }
    const address = clean(args.address)
    if (address.length < 6) {
      return finish(store, sessionId, surface, name,
        '新地址太短，请向客户问清省市区与门牌号。', false, {}, null, null)
    }

    if (!token) {
      const preview = `将把订单 ${order.orderId} 的收货地址改为：${address}`
      const created = createApproval(session, {
        action: 'modify_address', subject: order.orderId, preview, effect: { address },
      })
      return finish(store, sessionId, surface, name,
        approvalPrompt(created.preview), false,
        { approval: created, needsApproval: true }, `改地址 ${order.orderId} 待客户确认`, null)
    }

    const consumed = consumeApproval(session, {
      action: 'modify_address', subject: order.orderId, token,
    })
    if (consumed.error) {
      return finish(store, sessionId, surface, name,
        APPROVAL_ERROR_TEXT[consumed.error], false,
        { approvalError: consumed.error }, null, `批准令牌校验失败：${consumed.error}`)
    }

    order.address = consumed.effect.address
    store.bumpVersion(sessionId)
    return finish(store, sessionId, surface, name,
      `订单 ${order.orderId} 的收货地址已改为：${consumed.effect.address}`,
      true, { updated: true }, `改地址 ${order.orderId}`, null)
  }

  throw new Error(`Unknown returns action: ${name}`)
}
