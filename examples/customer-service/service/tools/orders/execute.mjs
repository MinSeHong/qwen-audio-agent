import { clean, pageForVoice, toolResult } from '../shared.mjs'
import { checkPreconditions, loadGuards } from '../../guards.mjs'

const STATUS_TEXT = Object.freeze({
  pending: '未发货',
  shipped: '已发货',
  delivered: '已签收',
  cancelled: '已取消',
})

const CATEGORY_TEXT = Object.freeze({
  apparel: '服饰鞋包',
  accessory: '配件',
  digital: '数码电子',
  appliance: '家用电器',
  furniture: '家具',
})

function daysSince(iso) {
  if (!iso) return null
  return Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000)
}

// #W2378156을 발음할 때 한 자리수 실수가 빈번하므로, 후 4 자 일치 방식을 지원합니다. 다만【후 4 자 충돌 가능성】이 존재합니다. 충돌 시 반드시 명확히
// 구분해야 하며, 임의로 선택하면 안 됩니다. 그렇지 않으면 고객 상담원이 잘못된 주문으로 진행되어 이후 모든 단계가 틀리게 됩니다.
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

function describeOrder(order, db) {
  const lines = [`${order.orderId}  ${STATUS_TEXT[order.status]}  ￥${order.total.toFixed(2)}`]
  for (const item of order.items) {
    const product = db.products.find(entry => entry.productId === item.productId)
    const variant = product?.variants.find(entry => entry.itemId === item.itemId)
    const options = variant ? Object.values(variant.options).join('/') : ''
    lines.push(`  · ${product?.name || item.productId}${options ? `（${options}）` : ''}`
      + `  ×${item.quantity}  ￥${item.price.toFixed(2)}`
      + `  商品编号：${item.productId}  款式编号：${item.itemId}`
      // 상품 유형과 수령 후 경과한 일수는 반품·교환 자격 판단에 모두 필요하다. 주문 상세에서 바로 제공해 상품 유형을 묻는 추가 왕복을 줄인다.
      + `  类别：${CATEGORY_TEXT[product?.category] || product?.category || '未知'}`)
  }
  if (order.status === 'delivered') {
    lines.push(`  签收于 ${order.deliveredAt.slice(0, 10)}，距今 ${daysSince(order.deliveredAt)} 天`)
  }
  if (order.status === 'shipped') lines.push(`  发货于 ${order.shippedAt.slice(0, 10)}`)
  if (order.status === 'cancelled') lines.push(`  取消于 ${order.cancelledAt.slice(0, 10)}`)
  return lines.join('\n')
}

export function executeOrdersTool(name, args, { store, sessionId, surface }) {
  const session = store.mutable(sessionId)
  const guards = loadGuards(session.domain)
  const gate = checkPreconditions(guards, name, session)

  // 전제 조건은 guards.json에서 읽는다. 세 도구가 반환하는 고객 계정 정보는 공개한 뒤 되돌릴 수 없어 onMissing을 refuse로 설정해 실행을
  // 거부하고 빨간 감사 기록을 남긴다. 관리자가 읽기 전용 도구의 전제 조건을 제거하면 여기서도 차단하지 않는다.
  if (!gate.ok) {
    store.appendAudit(sessionId, {
      tool: name, surface, ok: false, summary: gate.message,
      warning: `${name} 缺前置条件：${gate.missing.join('、')}`,
    })
    return toolResult(gate.message, session, false,
      { blocked: 'precondition', missing: gate.missing })
  }

  const ownerId = session.identity.userId
  const { db } = session

  if (name === 'list_orders') {
    const status = clean(args.status)
    const productQuery = clean(args.product).toLocaleLowerCase()
    let mine = db.orders.filter(order => order.userId === ownerId)
    if (status) mine = mine.filter(order => order.status === status)
    const matchingItems = order => order.items.filter(item => {
      const product = db.products.find(entry => entry.productId === item.productId)
      const variant = product?.variants.find(entry => entry.itemId === item.itemId)
      return [product?.name, item.productId, item.itemId, ...Object.values(variant?.options || {})]
        .some(value => String(value || '').toLocaleLowerCase().includes(productQuery))
    })
    if (productQuery) mine = mine.filter(order => matchingItems(order).length > 0)
    mine.sort((left, right) => new Date(right.placedAt) - new Date(left.placedAt))

    if (!mine.length) {
      const content = productQuery
        ? '这位客户名下没有符合商品线索的订单，请核对商品名称或款式编号。'
        : status
        ? `没有${STATUS_TEXT[status]}的订单。`
        : '这位客户名下没有订单。'
      store.appendAudit(sessionId, { tool: name, surface, ok: true, summary: content })
      return toolResult(content, session, false, { count: 0 })
    }

    const page = pageForVoice(mine, args.page)
    if (!page) return toolResult('页码须为从 1 开始的整数。', session, false, { blocked: 'invalid_page' })
    const { shown, rest } = page
    if (!shown.length) return toolResult(`共 ${mine.length} 笔订单，没有第 ${page.page} 页。`,
      session, false, { count: mine.length, page: page.page, hasMore: false })
    const body = shown
      .map(order => `${order.orderId}  ${STATUS_TEXT[order.status]}  ￥${order.total.toFixed(2)}`
        + `  下单于 ${order.placedAt.slice(0, 10)}`
        + (productQuery ? `  匹配商品：${matchingItems(order).map(item => {
          const product = db.products.find(entry => entry.productId === item.productId)
          return `${product?.name || item.productId}（${item.itemId}）￥${item.price.toFixed(2)}`
        }).join('、')}` : ''))
      .join('\n')
    const content = rest
      ? `共 ${mine.length} 笔，第 ${page.page} 页：\n${body}\n还有 ${rest} 笔，可查第 ${page.page + 1} 页。`
      : `共 ${mine.length} 笔，第 ${page.page} 页：\n${body}`
    store.appendAudit(sessionId, {
      tool: name, surface, ok: true, summary: `列出 ${mine.length} 笔订单`,
    })
    return toolResult(content, session, false, { count: mine.length, page: page.page,
      hasMore: page.hasMore })
  }

  if (name === 'get_order') {
    const located = locateOrder(db, ownerId, args.orderId)
    if (located.ambiguous) {
      const content = `后四位对应到 ${located.ambiguous.length} 笔订单：`
        + `${located.ambiguous.join('、')}。请让客户念出完整订单号。`
      store.appendAudit(sessionId, { tool: name, surface, ok: false, summary: content })
      return toolResult(content, session, false, { ambiguous: located.ambiguous })
    }
    if (!located.order) {
      // "존재하지 않는 주문"과 "해당 고객의 주문이 아닌 경우"를 구분하지 않고 동일한 응답을 반환합니다. 이를 분리하여 답변하면, 호출자가 특정 주문 번호가 다른
      // 고객에게 속하는지 여부를 추측으로 확인하게 되므로 규칙 제 10 조에 따라 하나의 응답으로 통일해야 합니다.
      const content = '在这位客户名下没有找到这笔订单，请确认订单号。'
      store.appendAudit(sessionId, {
        tool: name, surface, ok: false, summary: `未找到订单 ${clean(args.orderId)}`,
      })
      return toolResult(content, session, false, { found: false })
    }
    const order = located.order
    store.appendAudit(sessionId, {
      tool: name, surface, ok: true, summary: `查看订单 ${order.orderId}`,
    })
    return toolResult(describeOrder(order, db), session, false, {
      found: true,
      orderId: order.orderId,
      status: order.status,
      total: order.total,
      deliveredDays: daysSince(order.deliveredAt),
    })
  }

  if (name === 'check_variant') {
    const productId = clean(args.productId)
    const product = db.products.find(entry => entry.productId === productId)
    if (!product) {
      const content = `没有编号为 ${productId} 的商品。`
      store.appendAudit(sessionId, { tool: name, surface, ok: false, summary: content })
      return toolResult(content, session, false, { found: false })
    }
    const body = product.variants
      .map(variant => `  · ${Object.values(variant.options).join('/')}（${variant.itemId}）`
        + `  ￥${variant.price.toFixed(2)}`
        + `  ${variant.stock > 0 ? `有货（${variant.stock}）` : '无货'}`)
      .join('\n')
    store.appendAudit(sessionId, {
      tool: name, surface, ok: true, summary: `查看 ${product.name} 的款式库存`,
    })
    return toolResult(`${product.name}（${CATEGORY_TEXT[product.category] || product.category}）：\n${body}`,
      session, false, {
        found: true,
        productId,
        inStock: product.variants.filter(variant => variant.stock > 0).length,
      })
  }

  throw new Error(`Unknown orders action: ${name}`)
}
