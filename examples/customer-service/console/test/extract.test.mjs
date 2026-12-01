import assert from 'node:assert/strict'
import test from 'node:test'
import { annotate, locatePolicyEvidence, partition } from '../extract.mjs'

// 이 테스트는 모델을 호출하지 않습니다. 고정된 '모델 출력'을 입력하여 annotate와 partition의 판단 기준을 고정합니다. 추출 품질 자체는 런타임
// 프로브로 관찰하며, 그 결과는 매번 달라서 단언에 적합하지 않습니다.

const LINES = [
  '# 明远优选零售客服细则',                                    // 1
  '',                                                          // 2
  '两种方式都试过仍无法匹配的，不得继续办理任何业务，转人工核实。',  // 3
  '',                                                          // 4
  '| 服饰鞋包 | apparel | 30 天 |',                             // 5
  '',                                                          // 6
  '**单笔退款金额超过 2000 元的，客服不得自行处理，须转人工主管审批。**', // 7
  '',                                                          // 8
  '## 十、禁止事项',                                            // 9
]

test('quote 能落回原文时给出行号', () => {
  const out = annotate({
    escalation_triggers: [{
      trigger: '无法核验身份',
      quote: '两种方式都试过仍无法匹配的，不得继续办理任何业务，转人工核实。',
      confidence: 'certain',
    }],
  }, LINES)
  assert.equal(out.escalationTriggers[0].policyLine, 3)
  assert.equal(out.escalationTriggers[0].quoteVerified, true)
})

test('quote 落不回原文时降级为 ambiguous', () => {
  const out = annotate({
    escalation_triggers: [{
      trigger: '编造的规则',
      quote: '这句话在原文里根本不存在，是模型自己写的。',
      confidence: 'certain',
    }],
  }, LINES)
  assert.equal(out.escalationTriggers[0].policyLine, null)
  assert.equal(out.escalationTriggers[0].quoteVerified, false)
  // 모델이 프롬프트의 예시를 규정 원문으로 오인한 적이 있다. 바꾸어 쓰거나 지어낸 규칙이 확정 항목으로 설정에 반영되지 않도록 검증에 실패하면 미확정으로 돌린다.
  assert.equal(out.escalationTriggers[0].confidence, 'ambiguous')
})

test('markdown 表格里的 quote 带 ** 与 | 也能落回', () => {
  const out = annotate({
    thresholds: [{
      name: 'refund_ceiling',
      value: 2000,
      unit: '元',
      // 모델은 종종 중국어 구두점을 반각으로 바꾸고 **를 가져옵니다.
      quote: '单笔退款金额超过2000元的,客服不得自行处理,须转人工主管审批',
      confidence: 'certain',
    }],
  }, LINES)
  assert.equal(out.thresholds[0].policyLine, 7)
})

test('模型把表格行改写成句子时，按适用范围和数值落回表体行', () => {
  const lines = [
    '改签手续费按舱位收取：',
    '| 舱位 | 代码 | 改签手续费 |',
    '|---|---|---|',
    '| 特价经济舱 | basic_economy | 不可改签 |',
    '| 经济舱 | economy | 200 元 |',
    '| 公务舱 | business | 免费 |',
  ]
  assert.deepEqual(locatePolicyEvidence({
    value: 200,
    unit: '元',
    applies_to: '经济舱改签手续费',
    quote: '经济舱改签手续费为 200 元。',
  }, lines), { line: 5, method: 'structured' })
  assert.deepEqual(locatePolicyEvidence({
    value: 0,
    unit: '元',
    applies_to: '公务舱改签手续费',
    quote: '公务舱改签手续费为免费。',
  }, lines), { line: 6, method: 'structured' })
})

test('结构化证据能支撑数值候选，但不伪装成逐字 quote', () => {
  const lines = ['| 经济舱 | economy | 200 元 |']
  const out = annotate({
    thresholds: [{
      name: 'change_fee_economy', value: 200, unit: '元',
      applies_to: '经济舱改签手续费', quote: '经济舱改签手续费为 200 元。',
      confidence: 'certain',
    }],
  }, lines)
  assert.equal(out.thresholds[0].policyLine, 1)
  assert.equal(out.thresholds[0].evidenceMethod, 'structured')
  assert.equal(out.thresholds[0].evidenceVerified, true)
  assert.equal(out.thresholds[0].quoteVerified, false)
  assert.equal(partition(out).determined.length, 1)
})

test('数值相同但适用范围对不上时不猜行号', () => {
  const lines = ['| 延误 2 至 4 小时 | 200 元 |']
  assert.equal(locatePolicyEvidence({
    value: 200,
    unit: '元',
    applies_to: '经济舱改签手续费',
    quote: '经济舱改签手续费为 200 元。',
  }, lines), null)
})

test('数字必须完整且单位一致，不能把子串或小数拼接当证据', () => {
  for (const [line, value, unit] of [
    ['| 单笔退款 | 2000 元 |', 200, '元'],
    ['| 单笔退款 | 2000 元 |', 0, '元'],
    ['| 单笔退款 | 20.50 元 |', 2050, '元'],
    ['| 单笔退款 | 2000 天 |', 2000, '元'],
    ['| 单笔退款 | 2000 美元 |', 2000, '元'],
  ]) {
    const out = annotate({ thresholds: [{
      name: 'refund_ceiling', value, unit, applies_to: '单笔退款',
      quote: `单笔退款：上限为${value}${unit}。`, confidence: 'certain',
    }] }, [line])
    assert.equal(out.thresholds[0].evidenceVerified, false, line)
    assert.equal(partition(out).determined.length, 0, line)
  }
})

test('引用原句也不能替不同数值背书', () => {
  const quote = '**单笔退款金额超过 2000 元的，客服不得自行处理，须转人工主管审批。**'
  const out = annotate({ thresholds: [{
    name: 'refund_ceiling', value: 20, unit: '元', quote, confidence: 'certain',
  }] }, LINES)
  assert.equal(out.thresholds[0].evidenceVerified, false)
  assert.equal(partition(out).determined.length, 0)
})

test('完整小数、千位分隔与免费金额仍可定位', () => {
  for (const [line, value] of [
    ['| 单笔退款 | 20.50 元 |', 20.5],
    ['| 单笔退款 | 2,000 元 |', 2000],
    ['| 单笔退款 | 免费 |', 0],
  ]) {
    assert.deepEqual(locatePolicyEvidence({
      value, unit: '元', applies_to: '单笔退款上限', quote: '',
    }, [line]), { line: 1, method: 'structured' })
  }
})

test('两端都是章节名的顺序规则被标记出来', () => {
  const out = annotate({
    order_rules: [
      { before: '退款', after: '订单取消', quote: '## 十、禁止事项', confidence: 'certain' },
    ],
  }, LINES)
  assert.equal(out.orderRules[0].rejectedReason, 'looks_like_section_order')
})

test('只有一端是章节名时不误伤', () => {
  const out = annotate({
    order_rules: [{
      before: '身份核验',
      after: '办理任何业务',
      quote: '两种方式都试过仍无法匹配的，不得继续办理任何业务，转人工核实。',
      confidence: 'certain',
    }],
  }, LINES)
  // '신분 확인'은 챕터 이름이자 유효한 동작입니다. 첫 번째 버전에서는 '어느 한쪽이 챕터 이름이면'이라는 기준으로 이 올바른 규칙도 낮추었습니다. 판단 기준은 양쪽
  // 모두 해당되어야 합니다.
  assert.equal(out.orderRules[0].rejectedReason, undefined)
})

test('days 缺失时从 quote 里解析出来', () => {
  const out = annotate({
    category_windows: [{ category: 'apparel', quote: '| 服饰鞋包 | apparel | 30 天 |' }],
  }, LINES)
  assert.equal(out.categoryWindows[0].days, 30)
  assert.equal(out.categoryWindows[0].daysFrom, 'quote')
  assert.equal(out.categoryWindows[0].rejectedReason, undefined)
})

test('quote 里也没有天数时才降级', () => {
  const out = annotate({
    category_windows: [{ category: 'furniture', quote: '## 十、禁止事项' }],
  }, LINES)
  assert.equal(out.categoryWindows[0].rejectedReason, 'missing_or_zero_days')
})

test('days 为 0 也算降级', () => {
  // [테스트 근거] 항공사 정책을 추출기에 전달하면 세 좌석을 '카테고리 제한'으로 처리하고 모든 일수를 0으로 채웁니다. 0은 유효한 숫자이므로 결정 항목에 바로
  // 들어갑니다. 그러나 '0 일의 반품 창구'는 비즈니스적으로 의미가 없습니다.
  const out = annotate({
    category_windows: [{ category: '经济舱', days: 0, quote: '| 服饰鞋包 | apparel | 30 天 |' }],
  }, LINES)
  assert.equal(out.categoryWindows[0].rejectedReason, 'missing_or_zero_days')
})

test('降级过的项不会在 partition 里被翻盘', () => {
  // [회귀 테스트] annotate는 rejectedReason를 추가했지만 days 필드를 제거하지 않아, partition의 byValue가 'value가 유한
  // 숫자인지'만 확인하므로 days=0이 결정 항목으로 다시 포함됩니다. 두 판단 기준이 일치해야 합니다.
  const { determined, undecided } = partition(annotate({
    category_windows: [{ category: '经济舱', days: 0, quote: '| 服饰鞋包 | apparel | 30 天 |' }],
  }, LINES))
  assert.equal(determined.length, 0)
  assert.equal(undecided[0].rejectedReason, 'missing_or_zero_days')
})

test('二维交叉表被抽成 lookup', () => {
  // [테스트 근거] 기존 스키마에는 '회원 등급 × 좌석'의 3×3 표를 저장할 수 없었기 때문에, lookup_tables가 이를 위해 추가되었습니다.
  const { determined } = partition(annotate({
    lookup_tables: [{
      name: 'free_baggage_allowance',
      inputs: ['memberTier', 'cabin'],
      rows: [
        { when: { memberTier: 'regular', cabin: 'economy' }, then: 1 },
        { when: { memberTier: 'gold', cabin: 'business' }, then: 4 },
      ],
      quote: '| 服饰鞋包 | apparel | 30 天 |',
      confidence: 'certain',
    }],
  }, LINES))
  assert.equal(determined.length, 1)
  assert.equal(determined[0].kind, 'lookup')
  assert.equal(determined[0].rows.length, 2)
})

test('单维度的表不算交叉表', () => {
  const out = annotate({
    lookup_tables: [{
      name: 'change_fee',
      inputs: ['cabin'],
      rows: [{ when: { cabin: 'economy' }, then: 200 }],
      quote: '| 服饰鞋包 | apparel | 30 天 |',
    }],
  }, LINES)
  assert.equal(out.lookupTables[0].rejectedReason, 'not_a_cross_table')
})

test('有数值且 quote 可核的阈值进确定栏', () => {
  const { determined, undecided } = partition(annotate({
    thresholds: [{
      name: 'refund_ceiling', value: 2000, unit: '元',
      quote: '**单笔退款金额超过 2000 元的，客服不得自行处理，须转人工主管审批。**',
      confidence: 'certain',
    }],
  }, LINES))
  assert.equal(determined.length, 1)
  assert.equal(undecided.length, 0)
  assert.equal(determined[0].kind, 'threshold')
})

test('没有具体数值的阈值进待决定，哪怕原文语气确定', () => {
  const { determined, undecided } = partition(annotate({
    thresholds: [{
      name: 'refund_ceiling', value: null, applies_to: '单笔退款',
      quote: '两种方式都试过仍无法匹配的，不得继续办理任何业务，转人工核实。',
      confidence: 'certain',
    }],
  }, LINES))
  assert.equal(determined.length, 0)
  assert.equal(undecided[0].kind, 'threshold')
})

test('类别时限不看 confidence，只看有没有天数', () => {
  // [회귀 테스트] 첫 번째 버전에서는 window에 confidence를 기준으로 판단했지만, 스키마에 해당 필드가 정의되지 않아 모델이 항상 ambiguous로
  // 기본값을 설정했습니다. 따라서 네 가지 올바르게 추출된 시간 제한 모두 사람이 수동으로 채워야 했습니다.
  const { determined } = partition(annotate({
    category_windows: [{ category: 'apparel', days: 30, quote: '| 服饰鞋包 | apparel | 30 天 |' }],
  }, LINES))
  assert.equal(determined.length, 1)
  assert.equal(determined[0].days, 30)
})

test('顺序规则一律进待决定，不管 confidence 多高', () => {
  // [실제 테스트 근거] 동일한 정책 문서를 세 번 연속 추출하면 order_rules가 매번 다릅니다. 두 번은 같은 원문에도 서로 다른 순서를 부여했습니다. 이
  // 항목은 자동화할 수 없습니다.
  const { determined, undecided } = partition(annotate({
    order_rules: [{
      before: '复述新地址全文确认',
      after: '修改收货地址',
      quote: '两种方式都试过仍无法匹配的，不得继续办理任何业务，转人工核实。',
      confidence: 'certain',
    }],
  }, LINES))
  assert.equal(determined.length, 0, 'order 规则不该进确定栏')
  assert.equal(undecided[0].kind, 'order')
  assert.equal(undecided[0].needsHumanOrder, true)
  // 행 번호도 유지해야 합니다: 사용자가 원문을 클릭하여 확인할 수 있어야 합니다.
  assert.equal(undecided[0].policyLine, 3)
})

test('gaps 全部进待决定', () => {
  const { determined, undecided } = partition(annotate({
    gaps: [{ topic: '明显穿着痕迹的判定标准', why: '缺乏客观标准' }],
  }, LINES))
  assert.equal(determined.length, 0)
  assert.equal(undecided[0].kind, 'gap')
})

test('空输入不报错', () => {
  const { determined, undecided } = partition(annotate({}, LINES))
  assert.equal(determined.length, 0)
  assert.equal(undecided.length, 0)
})
