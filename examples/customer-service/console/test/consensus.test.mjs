import assert from 'node:assert/strict'
import test from 'node:test'
import { consense, fingerprint, topic } from '../consensus.mjs'

function threshold(name, value, { certain = true } = {}) {
  return { kind: 'threshold', name, value, quoteVerified: true, confidence: certain ? 'certain' : 'ambiguous' }
}
function order(before, after) {
  return { kind: 'order', before, after, quoteVerified: true }
}
function run(determined = [], undecided = []) {
  return { determined, undecided }
}

test('指纹包含结论，不只是主题', () => {
  // "환불 윈도우 = 30 일"과 "= 7 일"은 동일한 주체의 두 가지 결론이므로 반드시 차이점으로 처리해야 합니다. 그렇지 않으면 모순된 숫자가 두 번 제시되더라도
  // 일관된 것으로 간주될 것입니다.
  assert.notEqual(
    fingerprint(threshold('refund_ceiling', 2000)),
    fingerprint(threshold('refund_ceiling', 500)),
  )
  // 주체 지문은 역으로 같아야 하며, 이를 통해 인터페이스에서 해당 항목들을 나란히 표시할 수 있습니다.
  assert.equal(
    topic(threshold('refund_ceiling', 2000)),
    topic(threshold('refund_ceiling', 500)),
  )
})

test('顺序规则的主题不分方向，指纹分方向', () => {
  // 실제 테스트 결과: 동일한 원문에서 두 번 추출된 결과가 순서가 반대였습니다. 지문은 이를 구분해야 하고(차이점), 주제는 하나로 묶어야 합니다(동일한 사건).
  const forward = order('复述新地址', '修改地址')
  const backward = order('修改地址', '复述新地址')
  assert.notEqual(fingerprint(forward), fingerprint(backward))
  assert.equal(topic(forward), topic(backward))
})

test('交叉表比对整张表，改一格就算分歧', () => {
  const table = rows => ({ kind: 'lookup', name: 'baggage', rows })
  const base = table([{ when: { tier: 'gold' }, then: 4 }])
  const same = table([{ when: { tier: 'gold' }, then: 4 }])
  const changed = table([{ when: { tier: 'gold' }, then: 3 }])
  assert.equal(fingerprint(base), fingerprint(same))
  assert.notEqual(fingerprint(base), fingerprint(changed))
})

test('交叉表的行顺序不影响指纹', () => {
  const table = rows => ({ kind: 'lookup', name: 'baggage', rows })
  const a = table([{ when: { t: 'a' }, then: 1 }, { when: { t: 'b' }, then: 2 }])
  const b = table([{ when: { t: 'b' }, then: 2 }, { when: { t: 'a' }, then: 1 }])
  // 모델 출력의 행 순서는 바뀔 수 있지만, 이는 비즈니스적 차이점이 아닙니다.
  assert.equal(fingerprint(a), fingerprint(b))
})

test('三次都一致且都是确定项 → agreed', () => {
  const item = threshold('refund_ceiling', 2000)
  const { agreed, disputed } = consense([run([item]), run([item]), run([item])])
  assert.equal(agreed.length, 1)
  assert.equal(disputed.length, 0)
  assert.equal(agreed[0].agreement, '3/3')
})

test('三次都一致但每次都是待决定 → 仍进 disputed', () => {
  // [안정적이라도 인간의 검토는 필요함] gaps는 매번 추출되지만, 안정적으로 인간 판단이 필요한 항목입니다.
  const gap = { kind: 'gap', topic: '明显穿着痕迹的判定标准' }
  const { agreed, disputed } = consense([run([], [gap]), run([], [gap]), run([], [gap])])
  assert.equal(agreed.length, 0)
  assert.equal(disputed.length, 1)
  assert.equal(disputed[0].disputeKind, 'stable_but_ambiguous')
  assert.equal(disputed[0].agreement, '3/3')
})

test('同一主题给出不同结论 → conflicting_values，并排显示', () => {
  const a = threshold('refund_ceiling', 2000)
  const b = threshold('refund_ceiling', 500)
  const { agreed, disputed } = consense([run([a]), run([a]), run([b])])
  assert.equal(agreed.length, 0)
  assert.equal(disputed.length, 1)
  assert.equal(disputed[0].disputeKind, 'conflicting_values')
  // 가장 빈번한 값을 기본 추천값으로 사용합니다.
  assert.equal(disputed[0].value, 2000)
  assert.equal(disputed[0].agreement, '2/3')
  // 다른 버전도 관찰 가능해야 사용자가 선택할 수 있습니다.
  assert.equal(disputed[0].variants.length, 1)
  assert.equal(disputed[0].variants[0].value, 500)
  assert.equal(disputed[0].variants[0].agreement, '1/3')
})

test('只有部分运行抽出来 → partial_agreement', () => {
  const item = threshold('insurance_fee', 60)
  const { disputed } = consense([run([item]), run([]), run([])])
  assert.equal(disputed.length, 1)
  assert.equal(disputed[0].disputeKind, 'partial_agreement')
  assert.equal(disputed[0].agreement, '1/3')
})

test('分歧最大的排最前面', () => {
  const stable = threshold('a', 1)
  const shaky = threshold('b', 2)
  const { disputed } = consense([
    run([stable, shaky]),
    run([stable]),
    run([stable]),
  ])
  // '안정적'인 항목이 세 번 모두 존재하고 확정된 값이라면 agreed로 처리되어 disputed로 넘어가지 않습니다.
  assert.equal(disputed.length, 1)
  assert.equal(disputed[0].name, 'b')
  assert.equal(disputed[0].agreement, '1/3')
})

test('多条分歧按出现次数升序', () => {
  const once = threshold('once', 1)
  const twice = threshold('twice', 2)
  const { disputed } = consense([
    run([once, twice]),
    run([twice]),
    run([]),
  ])
  assert.equal(disputed.length, 2)
  assert.equal(disputed[0].name, 'once', '只出现 1 次的排前面')
  assert.equal(disputed[1].name, 'twice')
})

test('跑一次时所有项都算一致（退化情形）', () => {
  const item = threshold('a', 1)
  const { agreed, runs } = consense([run([item])])
  assert.equal(runs, 1)
  assert.equal(agreed.length, 1)
  assert.equal(agreed[0].agreement, '1/1')
})

test('空输入不报错', () => {
  const out = consense([])
  assert.equal(out.agreed.length, 0)
  assert.equal(out.disputed.length, 0)
  assert.equal(out.runs, 0)
})

test('跨字段的同一条规则被归并，不算冲突', () => {
  // 모델은 때때로 '의류 반품 30 일' 을 category_windows에 넣기도 하고 thresholds(이름: return_window_apparel)에 넣기도
  // 합니다. 이는 동일한 규칙의 두 가지 배치 위치일 뿐이므로 지문은 동일해야 합니다.
  const win = { kind: 'window', category: 'apparel', days: 30, quoteVerified: true }
  const thr = {
    kind: 'threshold', name: 'return_window_apparel', value: 30, unit: '天', quoteVerified: true,
  }
  assert.equal(fingerprint(win), fingerprint(thr))
})

test('同一次运行里同一指纹出现两次，仍算 agreed', () => {
  // [회귀 테스트] fromDetermined는 원래 카운터였습니다. 필드 간 병합 후 한 번의 실행에서 두 객체가 동일한 지분을 공유하게 되자 카운터가 두 번
  // 증가하여 === total이 항상 성립하지 않게 되었습니다 — 네 개의 확정된 시간 제한이 모두 '안정적이지만 모호한' 것으로 판명되었습니다. 이를 실행 순서
  // 집합으로 변경했습니다.
  const win = { kind: 'window', category: 'apparel', days: 30, quoteVerified: true }
  const thr = {
    kind: 'threshold', name: 'return_window_apparel', value: 30, unit: '天', quoteVerified: true,
  }
  const runs = [1, 2, 3].map(() => ({ determined: [{ ...win }, { ...thr }], undecided: [] }))
  const { agreed, disputed } = consense(runs)
  assert.equal(agreed.length, 1, '应归并成一条 agreed')
  assert.equal(disputed.length, 0)
  assert.equal(agreed[0].agreement, '3/3')
})

test('剥前缀不能把名字剥空', () => {
  // refund_ceiling을 ceiling으로 분해하면 다른 xxx_ceiling과 충돌하므로 피해야 합니다.
  const a = { kind: 'threshold', name: 'refund_ceiling', value: 2000 }
  const b = { kind: 'threshold', name: 'compensation_ceiling', value: 2000 }
  assert.notEqual(topic(a), topic(b))
})

test('gap 的不同措辞被聚成一条', () => {
  // 실제 검증: 세 번의 추출에서 동일한 사건에 대해 '미수령 주문 처리 경계', '미수령 주문 처리 절차 상세화', '미수령 주문 처리 절차 세부사항' 이라는 세
  // 가지 표현을 사용했습니다. 지문 (fingerprint)이 다르면 세 개의 판결 항목으로 나뉘어, 의미적 차이를 언어적 노이즈가 가립니다.
  const gaps = [
    '未签收订单的处理边界',
    '未签收订单的处理流程细化',
    '未签收订单的处理流程细节',
  ].map(text => ({ kind: 'gap', topic: text }))
  const { disputed } = consense([
    { determined: [], undecided: [gaps[0]] },
    { determined: [], undecided: [gaps[1]] },
    { determined: [], undecided: [gaps[2]] },
  ])
  assert.equal(disputed.length, 1, `三种措辞应聚成一条，实际 ${disputed.length} 条`)
  assert.equal(disputed[0].variants.length, 2, '另两种措辞要能展开看到')
})

test('gap 的前缀噪声也要去掉', () => {
  const pair = [
    { kind: 'gap', topic: '未定义‘明显穿着痕迹’的标准' },
    { kind: 'gap', topic: '‘明显穿着痕迹’的判定标准' },
  ]
  const { disputed } = consense([
    { determined: [], undecided: [pair[0]] },
    { determined: [], undecided: [pair[1]] },
  ])
  assert.equal(disputed.length, 1, '「未定义X」和「X」是同一件事')
})

test('不相关的 gap 不会被误并', () => {
  const pair = [
    { kind: 'gap', topic: '换货差价的计算方式' },
    { kind: 'gap', topic: '混合支付退款到账时间' },
  ]
  const { disputed } = consense([
    { determined: [], undecided: [pair[0]] },
    { determined: [], undecided: [pair[1]] },
  ])
  assert.equal(disputed.length, 2, '两件不同的事不该被聚成一条')
})

test('交叉表的维度命名差异不算冲突', () => {
  // reason과 reason_for_return은 동일한 차원의 두 가지 표기법입니다.
  const a = {
    kind: 'lookup', name: 'shipping', inputs: ['reason', 'type'],
    rows: [{ when: { reason: 'quality', type: 'apparel' }, then: 'seller' }],
  }
  const b = {
    kind: 'lookup', name: 'shipping', inputs: ['reason_for_return', 'type'],
    rows: [{ when: { reason_for_return: 'quality', type: 'apparel' }, then: 'seller' }],
  }
  assert.equal(fingerprint(a), fingerprint(b))
})

test('转人工触发条件按文本归并，忽略空白差异', () => {
  const a = { kind: 'escalation', trigger: '退款金额超过 2000 元', quoteVerified: true }
  const b = { kind: 'escalation', trigger: '退款金额超过2000元', quoteVerified: true }
  // 모델이 출력하는 공백의 차이는 비즈니스적 차이가 아닙니다.
  assert.equal(fingerprint(a), fingerprint(b))
})

test('escalation 的量词差异被聚成一条', () => {
  // 실제 검증: 동일한 규칙을 한 번은 '환불 금액 2000위안 초과', 다른 한 번은 '단일 환불 금액 2000위안 초과' 로 작성했는데, 합쳐서 3/3이 맞음에도
  // 불구하고 두 개의 항목으로 표시됩니다.
  const a = { kind: 'escalation', trigger: '退款金额超过 2000 元', quoteVerified: true }
  const b = { kind: 'escalation', trigger: '单笔退款金额超过 2000 元', quoteVerified: true }
  const { disputed } = consense([
    { determined: [a], undecided: [] },
    { determined: [a], undecided: [] },
    { determined: [b], undecided: [] },
  ])
  assert.equal(disputed.length, 1, '两种措辞应聚成一条')
})

test('不同的 escalation 条件不会被误并', () => {
  const a = { kind: 'escalation', trigger: '退款金额超过 2000 元', quoteVerified: true }
  const b = { kind: 'escalation', trigger: '身份核验两种方式都无法通过', quoteVerified: true }
  const { agreed } = consense([
    { determined: [a, b], undecided: [] },
    { determined: [a, b], undecided: [] },
    { determined: [a, b], undecided: [] },
  ])
  assert.equal(agreed.length, 2, '两条不同的转人工条件要各占一行')
})

test('order 不做模糊聚类', () => {
  // '신분 확인 → 주문 취소' 와 '신분 확인 → 주소 수정' 은 텍스트가 매우 유사하지만 서로 다른 비즈니스 제약이므로 병합할 수 없습니다.
  const a = { kind: 'order', before: '核验身份', after: '取消订单', quoteVerified: true }
  const b = { kind: 'order', before: '核验身份', after: '修改地址', quoteVerified: true }
  const { agreed } = consense([
    { determined: [a, b], undecided: [] },
    { determined: [a, b], undecided: [] },
  ])
  assert.equal(agreed.length, 2, '两条顺序约束要各占一行')
})

test('gap 和 escalation 不会跨类别聚在一起', () => {
  const gap = { kind: 'gap', topic: '退款金额超过 2000 元的处理' }
  const esc = { kind: 'escalation', trigger: '退款金额超过 2000 元', quoteVerified: true }
  const { agreed, disputed } = consense([
    { determined: [esc], undecided: [gap] },
    { determined: [esc], undecided: [gap] },
  ])
  // 한 것은 결여이고 다른 것은 규칙 — 인터페이스상 두 가지 다른 개념입니다.
  assert.equal(agreed.length, 1)
  assert.equal(disputed.length, 1)
})
