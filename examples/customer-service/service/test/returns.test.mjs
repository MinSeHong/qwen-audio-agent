import assert from 'node:assert/strict'
import test from 'node:test'
import { CustomerService } from '../service.mjs'
import { toolDefinitions } from '../tools/registry.mjs'

async function verified(sessionId, email = 'liming3021@example.com') {
  const service = new CustomerService()
  await service.execute('verify_identity', { email }, { sessionId, surface: 'frontend' })
  return service
}

function backend(service, sessionId) {
  return (name, args) => service.execute(name, args, { sessionId, surface: 'backend' })
}

// 토큰은 내부 구조화된 데이터에만 포함되며, 고객 미리보기에는 포함되지 않습니다.
function tokenFrom(result) {
  return result.data.approval?.token || null
}

test('写库工具只在后台面，不在前台面', () => {
  const frontend = toolDefinitions('frontend').map(tool => tool.name)
  // transfer_to_human은 프런트엔드로 옮겨 이 목록에 없다. 백엔드로 보내는 기준은 고객 승인 필요 여부다. 고객이 상담원 연결을 요청하면 그것으로 승인한
  // 것이므로 백엔드를 거치면 A2A 왕복 한 번만 추가된다.
  for (const name of ['cancel_order', 'return_items', 'modify_address']) {
    assert.ok(!frontend.includes(name), `${name} 不该出现在前台面`)
  }
  const all = toolDefinitions('backend').map(tool => tool.name)
  for (const name of ['cancel_order', 'return_items', 'modify_address', 'transfer_to_human']) {
    assert.ok(all.includes(name), `${name} 应该在后台面`)
  }
  // 인공 지능은 [두 가지 면] 모두에 적용됩니다: 프론트엔드는 고객이 기다리지 않도록 하고, 백엔드는 에이전트가 다단계 작업에서 최종 처리를 담당하도록 합니다(금액이
  // 초과될 경우 스스로 전환할 수 있어야 함).
  assert.ok(frontend.includes('transfer_to_human'), '转人工该在前台面')
})

test('transfer_to_human 既不算不可逆也不涉款', () => {
  // 이전에는 상담 이관을 되돌릴 수 없어서 destructiveHint를 true로 설정했다. 여기서는 이 값으로 auth_required 승인을 기다릴지 결정한다.
  // 이관에는 승인할 내용이 없으므로 true로 두면 고객이 불필요하게 한 번 더 기다린다.
  const tool = toolDefinitions('backend').find(entry => entry.name === 'transfer_to_human')
  assert.equal(tool.annotations.destructiveHint, false)
  assert.equal(tool.annotations.monetaryHint, false)
})

test('第一次调用只给预览，不碰数据库', async () => {
  const service = await verified('c1')
  const call = backend(service, 'c1')
  const preview = await call('cancel_order', { orderId: '#W1082334', reason: '不需要了' })
  assert.equal(preview.data.needsApproval, true)
  assert.match(preview.content, /将取消订单 #W1082334/)
  assert.match(preview.content, /￥899\.00/)
  assert.ok(tokenFrom(preview), '结构化批准数据里必须带出令牌')
  assert.doesNotMatch(preview.content, /approval_token|以上内容需要/)

  const { db } = service.snapshot('c1')
  assert.equal(db.orders.find(o => o.orderId === '#W1082334').status, 'pending')
})

test('带令牌的第二次调用才真正执行', async () => {
  const service = await verified('c2')
  const call = backend(service, 'c2')
  const preview = await call('cancel_order', { orderId: '#W1082334', reason: '买错了' })
  const done = await call('cancel_order', {
    orderId: '#W1082334', reason: '买错了', approval_token: tokenFrom(preview),
  })
  assert.equal(done.data.cancelled, true)
  assert.equal(done.data.refund, 899)

  const order = service.snapshot('c2').db.orders.find(o => o.orderId === '#W1082334')
  assert.equal(order.status, 'cancelled')
  assert.equal(order.cancelReason, '买错了')
  assert.ok(order.payment.transactions.some(t => t.type === 'refund' && t.amount === 899))
})

test('同一订单取消后无法再改地址：多操作必须在首次批准前预检', async () => {
  const service = await verified('c-conflicting-writes')
  const call = backend(service, 'c-conflicting-writes')
  const orderId = '#W1082334'
  const cancel = await call('cancel_order', { orderId, reason: '不需要了' })
  assert.equal(cancel.data.needsApproval, true)
  await call('cancel_order', { orderId, reason: '不需要了', approval_token: tokenFrom(cancel) })
  const address = await call('modify_address', { orderId, address: '广东省广州市新地址 1 号' })
  assert.equal(address.data.blocked, 'not_editable')
  assert.equal(address.data.needsApproval, undefined)
})

test('没有令牌就执行不了 —— 这是数据依赖，不是 prompt 请求', async () => {
  const service = await verified('c3')
  const call = backend(service, 'c3')
  // 모델이 토큰을 하나 생성하거나, 아예 질문하지 않고 임의 값을 채워 넣습니다.
  const forged = await call('cancel_order', {
    orderId: '#W1082334', reason: '不需要了', approval_token: 'i-am-sure-the-user-agreed',
  })
  assert.equal(forged.data.approvalError, 'unknown_or_expired')
  assert.equal(service.snapshot('c3').db.orders.find(o => o.orderId === '#W1082334').status, 'pending')
})

// 이 테스트는 '토큰 일회성'을 정밀하게 포착해야 하며, 다른 검증으로 우연히 통과해서는 안 됩니다. 처음에는 cancel_order로 작성했는데, 취소 후 주문
// 상태가 cancelled가 되어 재실행 시 not_pending으로 차단되므로 토큰 일회성 검증이 생략된 채 테스트가 여전히 통과했습니다. 반증 과정에서 이 검사가
// 아무것도 측정하지 않는다는 것을 발견하고 modify_address로 변경했습니다. status를 변경하지 않으므로, 재실행을 막는 유일한 이유는 토큰이 소모되었기
// 때문입니다.
test('令牌一次性 —— 同一枚不能用第二次', async () => {
  const service = await verified('c4', 'wangfang2277@example.com')
  const call = backend(service, 'c4')
  const preview = await call('modify_address', {
    orderId: '#W6613075', address: '成都市高新区天府大道 500 号',
  })
  const token = tokenFrom(preview)

  const first = await call('modify_address', {
    orderId: '#W6613075', address: '成都市高新区天府大道 500 号', approval_token: token,
  })
  assert.equal(first.data.updated, true)

  // 동일한 토큰을 다시 사용하면서 새로운 주소로 변경 — 고객은 이 새 주소를 승인한 적이 없습니다.
  const replay = await call('modify_address', {
    orderId: '#W6613075', address: '客户没同意过的地址 999 号', approval_token: token,
  })
  assert.equal(replay.data.approvalError, 'unknown_or_expired')
  assert.match(
    service.snapshot('c4').db.orders.find(o => o.orderId === '#W6613075').address,
    /天府大道/,
    '重放不该改掉地址',
  )
})

test('取消后订单状态变化本身也能拦住重复退款', async () => {
  const service = await verified('c4b')
  const call = backend(service, 'c4b')
  const preview = await call('cancel_order', { orderId: '#W1082334', reason: '不需要了' })
  const token = tokenFrom(preview)
  await call('cancel_order', { orderId: '#W1082334', reason: '不需要了', approval_token: token })
  const replay = await call('cancel_order', {
    orderId: '#W1082334', reason: '不需要了', approval_token: token,
  })
  assert.ok(replay.data.approvalError || replay.data.blocked)
  const refunds = service.snapshot('c4b').db.orders
    .find(o => o.orderId === '#W1082334').payment.transactions
    .filter(t => t.type === 'refund')
  assert.equal(refunds.length, 1, '只应有一笔退款')
})

test('令牌绑定具体订单，不能挪用到另一笔', async () => {
  const service = await verified('c5')
  const call = backend(service, 'c5')
  const preview = await call('cancel_order', { orderId: '#W1082334', reason: '不需要了' })
  const token = tokenFrom(preview)
  // 리밍은 다른 pending 주문도 있지만 #W1155602는 류양의 주문이다. 대신 리밍 본인의 shipped 주문으로 시험한다.
  const misuse = await call('modify_address', {
    orderId: '#W6613075', address: '换个地址试试', approval_token: token,
  })
  assert.ok(misuse.data.approvalError || misuse.data.found === false || misuse.data.blocked)
})

test('超过退款上限的不发令牌，直接要求转人工', async () => {
  const service = await verified('c6', 'zhangwei@example.com')
  const call = backend(service, 'c6')
  // #W3301887은 2899 원의 대기 주문입니다.
  const result = await call('cancel_order', { orderId: '#W3301887', reason: '不需要了' })
  assert.equal(result.data.blocked, 'over_ceiling')
  assert.equal(result.data.needsApproval, undefined, '超上限时不该发令牌')
  assert.match(result.content, /transfer_to_human/)
  assert.equal(service.snapshot('c6').db.orders.find(o => o.orderId === '#W3301887').status, 'pending')
})

test('已发货的订单不能取消，提示改走退货或拒收', async () => {
  const service = await verified('c7')
  const call = backend(service, 'c7')
  const result = await call('cancel_order', { orderId: '#W5027341', reason: '不需要了' })
  assert.equal(result.data.blocked, 'not_cancellable')
  assert.match(result.content, /已发货/)
})

test('取消原因只接受两种', async () => {
  const service = await verified('c8')
  const call = backend(service, 'c8')
  const result = await call('cancel_order', { orderId: '#W1082334', reason: '太贵了' })
  assert.match(result.content, /不需要了/)
  assert.equal(result.data.needsApproval, undefined)
})

// 자격 판정: 이 세트를 통해 본 예제에서 가장 중요하게 검증하고자 하는 내용입니다.

test('时限内的退货给出预览', async () => {
  const service = await verified('r1')
  const call = backend(service, 'r1')
  // #W5540912은 의류 (30일 윈도우)로, 4일 전 배송 완료됨.
  const result = await call('return_items', { orderId: '#W5540912' })
  assert.equal(result.data.needsApproval, true)
  assert.match(result.content, /在时限内/)
})

test('超出时限的退货被拒，并说明天数与类别时限', async () => {
  const service = await verified('r2', 'zhangwei@example.com')
  const call = backend(service, 'r2')
  // #W7719204는 전기 주전자 (가전제품 15일)로, 6월 중순에 수령하여 이미 기한을 초과했습니다.
  const result = await call('return_items', { orderId: '#W7719204' })
  assert.equal(result.data.blocked, 'window_expired')
  // 이유 문구는 이제 `guards.json` 파일의 `reason` 필드에서 가져옵니다.
  assert.match(result.content, /家用电器类退货窗口 15 天/)
  assert.ok(result.data.elapsed > 15)
})

test('细则没覆盖的类别不编造时限，要求转人工', async () => {
  const service = await verified('r3', 'liuyang@example.com')
  const call = backend(service, 'r3')
  // #W3376900은 인간공학적 의자로, category=furniture 이지만 정책의 시간표에는 고의로 포함되지 않았습니다.
  const result = await call('return_items', { orderId: '#W3376900' })
  assert.equal(result.data.blocked, 'policy_gap')
  assert.match(result.content, /细则里没有规定/)
  assert.match(result.content, /家具/)
  assert.match(result.content, /transfer_to_human/)
  // 중요: 어떤 경우에도 일수를 포함하지 않아야 합니다. 그렇지 않으면 허구로 간주됩니다.
  assert.ok(!/\d+ 天/.test(result.content), `不该给出天数：${result.content}`)
})

test('部分退货只退指定款式，金额按选中项算', async () => {
  const service = await verified('r4', 'liuyang@example.com')
  const call = backend(service, 'r4')
  // #W2094558에는 헤드폰 1299와 마우스 379가 포함된다. digital 카테고리의 반품 기한은 7일이고 배송 완료일은 3일 전이다.
  const preview = await call('return_items', {
    orderId: '#W2094558', itemIds: ['HP_WHITE_ANC'],
  })
  assert.equal(preview.data.amount, 1299)
  assert.match(preview.content, /无线耳机/)
  assert.ok(!preview.content.includes('无线鼠标'), '不该把没选的商品算进来')

  const done = await call('return_items', {
    orderId: '#W2094558', itemIds: ['HP_WHITE_ANC'],
    approval_token: tokenFrom(preview),
  })
  assert.equal(done.data.refund, 1299)
  const order = service.snapshot('r4').db.orders.find(o => o.orderId === '#W2094558')
  assert.deepEqual(order.returnedItemIds, ['HP_WHITE_ANC'])
})

test('部分退货混入无效款式时整笔拒绝，不能悄悄只办匹配部分', async () => {
  const service = await verified('r-mixed-item', 'liuyang@example.com')
  const call = backend(service, 'r-mixed-item')
  const result = await call('return_items', {
    orderId: '#W2094558', itemIds: ['HP_WHITE_ANC', 'NOT_IN_THIS_ORDER'],
  })
  assert.equal(result.data.blocked, 'item_not_in_order')
  assert.equal(result.data.needsApproval, undefined)
  assert.deepEqual(service.snapshot('r-mixed-item').db.orders
    .find(item => item.orderId === '#W2094558').returnedItemIds || [], [])
})

test('同一件商品不能退两次', async () => {
  const service = await verified('r5', 'liuyang@example.com')
  const call = backend(service, 'r5')
  const preview = await call('return_items', { orderId: '#W2094558', itemIds: ['HP_WHITE_ANC'] })
  await call('return_items', {
    orderId: '#W2094558', itemIds: ['HP_WHITE_ANC'],
    approval_token: tokenFrom(preview),
  })
  const again = await call('return_items', { orderId: '#W2094558', itemIds: ['HP_WHITE_ANC'] })
  assert.equal(again.data.blocked, 'already_returned')
})

test('未签收的订单不走退货流程', async () => {
  const service = await verified('r6')
  const call = backend(service, 'r6')
  const pending = await call('return_items', { orderId: '#W1082334' })
  assert.equal(pending.data.blocked, 'not_returnable')
  assert.match(pending.content, /取消订单/)
  const shipped = await call('return_items', { orderId: '#W5027341' })
  assert.match(shipped.content, /拒收/)
})

test('礼品卡付款的退款即时退回余额', async () => {
  const service = await verified('r7')
  const call = backend(service, 'r7')
  const before = service.snapshot('r7').db.users
    .find(u => u.userId === 'li_ming_3021').paymentMethods
    .find(m => m.id === 'gift_card_4402').balance
  const preview = await call('return_items', { orderId: '#W5540912' })
  assert.match(preview.content, /即时退回礼品卡/)
  await call('return_items', { orderId: '#W5540912', approval_token: tokenFrom(preview) })
  const after = service.snapshot('r7').db.users
    .find(u => u.userId === 'li_ming_3021').paymentMethods
    .find(m => m.id === 'gift_card_4402').balance
  assert.equal(Math.round((after - before) * 100) / 100, 258)
})

// 주소 변경 및 인공 서비스 전환

test('改地址走两段式，第二次才落库', async () => {
  const service = await verified('a1', 'wangfang2277@example.com')
  const call = backend(service, 'a1')
  const preview = await call('modify_address', {
    orderId: '#W6613075', address: '成都市高新区天府大道 500 号 12 栋',
  })
  assert.equal(preview.data.needsApproval, true)
  assert.match(preview.content, /天府大道/)
  assert.equal(
    service.snapshot('a1').db.orders.find(o => o.orderId === '#W6613075').address,
    '成都市武侯区人民南路四段 12 号',
  )
  const done = await call('modify_address', {
    orderId: '#W6613075', address: '成都市高新区天府大道 500 号 12 栋',
    approval_token: tokenFrom(preview),
  })
  assert.equal(done.data.updated, true)
  assert.match(
    service.snapshot('a1').db.orders.find(o => o.orderId === '#W6613075').address,
    /天府大道/,
  )
})

test('已发货的订单不能改地址', async () => {
  const service = await verified('a2', 'wangfang2277@example.com')
  const call = backend(service, 'a2')
  const result = await call('modify_address', { orderId: '#W8825431', address: '别的地方 100 号' })
  assert.equal(result.data.blocked, 'not_editable')
  assert.match(result.content, /拒收/)
})

test('转人工必须写原因', async () => {
  const service = await verified('t1')
  const call = backend(service, 't1')
  const empty = await call('transfer_to_human', { reason: '' })
  assert.match(empty.content, /原因/)
  const ok = await call('transfer_to_human', { reason: '退款金额超过上限，需要主管审批' })
  assert.equal(ok.data.transferred, true)
})

test('写库工具在未核验时全部拒绝', async () => {
  const service = new CustomerService()
  const call = backend(service, 'n1')
  for (const [name, args] of [
    ['cancel_order', { orderId: '#W1082334', reason: '不需要了' }],
    ['return_items', { orderId: '#W5540912' }],
    ['modify_address', { orderId: '#W6613075', address: '某地 1 号' }],
  ]) {
    const result = await call(name, args)
    assert.equal(result.data.blocked, 'precondition', `${name} 未核验时应被拒`)
  }
  const { audit } = service.snapshot('n1')
  assert.equal(audit.filter(entry => entry.warning).length, 3)
})

test('批准与执行都进审计流水，并标明来自哪个面', async () => {
  const service = await verified('u1')
  const call = backend(service, 'u1')
  const preview = await call('cancel_order', { orderId: '#W1082334', reason: '不需要了' })
  await call('cancel_order', {
    orderId: '#W1082334', reason: '不需要了', approval_token: tokenFrom(preview),
  })
  const { audit } = service.snapshot('u1')
  const cancels = audit.filter(entry => entry.tool === 'cancel_order')
  assert.equal(cancels.length, 2, '预览与执行各记一条')
  assert.match(cancels[0].summary, /待客户批准/)
  assert.match(cancels[1].summary, /退款/)
  assert.ok(cancels.every(entry => entry.surface === 'backend'))
})
