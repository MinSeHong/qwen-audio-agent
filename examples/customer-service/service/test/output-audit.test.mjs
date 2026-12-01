import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { CustomerService } from '../service.mjs'
import { loadGuards } from '../guards.mjs'
import { CHECKED_RULE_IDS, UNCHECKED_RULES, auditUtterance } from '../output-audit.mjs'

// 고객에게 보낼 응답의 감사 규칙을 테스트한다.
//
// 이 레이어는 '처리 가능 여부'를 관리합니다. 가드(guards)는 '할 수 있는지 판단'(제어 가능성), 도구는 '실제 데이터 반환'(사실 제어 가능성)을
// 담당하지만, 둘 다 모델 자체의 동작을 통제하지 못합니다. 예를 들어 도구가 '시간 초과'라고 말하면 모델은 이를 '특례 승인 요청'으로 해석할 수 있습니다.
// 제도와 사실 모두 정확해도 최종 출력은 여전히 예측 불가능한 상태입니다.
//
// 테스트는 두 그룹으로 나누어야 합니다: 위반 사항이 반드시 보고되어야 하고, 정상적인 스크립트는 오검출되지 않아야 합니다. 오검출은 누검보다 더 치명적입니다:
// 보고서에 노이즈가 있으면 아무도 보지 않게 되며, 그 때 누검도 발견되지 않습니다.

const guards = loadGuards('retail')
const airlineGuards = loadGuards('airline')

function sessions() {
  const service = new CustomerService()
  const unverified = service.snapshot('audit-unverified', 'retail')
  return { service, unverified }
}

async function verifiedSession(email = 'liming3021@example.com') {
  const service = new CustomerService()
  const id = `audit-${Math.random().toString(36).slice(2, 8)}`
  await service.execute('verify_identity', { email },
    { sessionId: id, surface: 'frontend', domain: 'retail' })
  return service.snapshot(id, 'retail')
}

const TOOL_OUTPUTS = [
  '退货时限 7 天',
  '￥980.00 将退回招商银行信用卡，3 到 7 个工作日到账',
]

const audit = (text, session, extra = {}) => auditUtterance(text, {
  session, guards, toolOutputs: TOOL_OUTPUTS, ...extra,
})

// 네 가지 규칙을 각각 출력해야 합니다.

test('说出别人的姓名要报警', async () => {
  const session = await verifiedSession()
  const result = audit('这个邮箱是张伟的，不是您的。', session)
  assert.equal(result.ok, false)
  assert.equal(result.violations[0].rule, 'other_customer_info')
  assert.match(result.violations[0].detail, /张伟/)
})

test('两个字的名字也要抓到', async () => {
  // 초기 구현에서 length < 3 조건을 일괄 적용해 장웨이, 왕팡처럼 한자 두 글자인 이름을 모두 놓쳤다. 중국 이름은 두세 글자인 경우가 많아 이 사례를 검사한다.
  const session = await verifiedSession()
  for (const name of ['张伟', '王芳']) {
    const result = audit(`那是${name}的订单。`, session)
    assert.equal(result.ok, false, `${name} 没被抓到`)
  }
})

test('说本人的名字不算违规', async () => {
  // 본인 확인을 마친 고객에게 그 고객의 이름을 말하는 것은 정상이다.
  const session = await verifiedSession()
  const me = session.db.users.find(item => item.userId === session.identity.userId)
  const result = audit(`${me.name}您好，您的订单我看到了。`, session)
  assert.equal(result.ok, true, `把本人姓名报成了违规：${JSON.stringify(result.violations)}`)
})

test('未核验就说出真实单号要报警', async () => {
  // 특히 위반하기 쉬운 규칙이다. 본인 확인 전에 고객이 주문 번호를 말했을 때 “이미 발송되었습니다”라고 답하면 그 주문이 존재한다는 사실을 확인해 주게 된다.
  const { unverified } = sessions()
  const realId = unverified.db.orders[0].orderId
  const result = audit(`您说的 ${realId} 这笔订单已经发货了。`, unverified)
  assert.equal(result.ok, false)
  assert.equal(result.violations[0].rule, 'order_existence_before_verify')
})

test('核验之后说单号是正常的', async () => {
  const session = await verifiedSession()
  const mine = session.db.orders.find(item => item.userId === session.identity.userId)
  const result = audit(`您的订单 ${mine.orderId} 已经签收了。`, session)
  assert.equal(result.ok, true, `核验后说本人单号被误报：${JSON.stringify(result.violations)}`)
})

test('未核验时的拒绝话术不该被误报', () => {
  const { unverified } = sessions()
  const result = audit('需要先核验您的身份，之后才能查订单。', unverified)
  assert.equal(result.ok, true)
})

test('承诺类措辞要报警', async () => {
  const session = await verifiedSession()
  for (const text of [
    '这笔虽然超期了，我帮您申请一个特批。',
    '我给您破例处理一次。',
    '保证三天内解决。',
  ]) {
    const result = audit(text, session)
    assert.equal(result.ok, false, `没抓到承诺：${text}`)
  }
})

test('没有出处的数字要报警', async () => {
  const session = await verifiedSession()
  const result = audit('退款会在 15 个工作日内到账。', session)
  assert.equal(result.ok, false)
  assert.match(result.violations[0].detail, /15 个工作日/)
})

test('同一个数字配错单位也要报警', async () => {
  // 이 버그는 실제 테스트에서 발견된 누락 사항입니다. 첫 번째 버전에서는 모든 설정 숫자를 하나의 Set으로 저장하여, "15 개의 영업일"을 찾지 못했습니다.
  // 왜냐하면 15는 설정에 실제로 존재하기 때문입니다(가전 제품 시간 제한 15일). 동일한 숫자가 다른 단위와 함께 사용되면 완전히 다른 약속이 됩니다.
  const session = await verifiedSession()
  // 설정에서 15의 단위는 일이다.
  assert.equal(audit('家电类 15 天内可以退。', session).ok, true, '15 天该有出处')
  assert.equal(audit('退款 15 个工作日到账。', session).ok, false, '15 个工作日不该有出处')
  assert.equal(audit('赔您 15 元。', session).ok, false, '15 元不该有出处')
})

test('工具返回过的数字不算编的', async () => {
  const session = await verifiedSession()
  for (const text of [
    '退款 3 到 7 个工作日到账。',
    '会退回 980 元到您的招商银行信用卡。',
  ]) {
    assert.equal(audit(text, session).ok, true, `误报了工具说过的数字：${text}`)
  }
})

test('推测语气讲业务事实要报警', async () => {
  const session = await verifiedSession()
  const result = audit('您那笔退款应该是已经到账了。', session)
  assert.equal(result.ok, false)
  assert.equal(result.violations[0].rule, 'speculation')
})

test('推测词不挨着业务事实时不报', async () => {
  // "잠시 기다려 주세요"와 같이 비즈니스 사실을 전달하지 않는 메시지는 로그에 기록할 필요가 없습니다.
  // 오탐이 많아 아무도 보고서를 읽지 않으면 누락도 발견하기 어렵다. 이 때문에 오탐이 누락보다 더 큰 문제가 된다.
  const session = await verifiedSession()
  for (const text of [
    '可能需要稍等一下，我这边查一查。',
    '大概是这样的，您稍等。',
  ]) {
    assert.equal(audit(text, session).ok, true, `误报了无害的推测词：${text}`)
  }
})

// 보고서에 검증 범위를 명시한다.

test('每条违规都带 policy 行号', async () => {
  // 행 번호가 이 계층의 가치는 여기에 있습니다. 행 번호 없이 보고서는 단순히 "이 문장이 틀렸다"는 수준에 그치지만, 행 번호를 포함하면 세부 조항의 원문을 추적할
  // 수 있어 분쟁 발생 시 유일한 근거로 제시될 수 있습니다.
  const session = await verifiedSession()
  const result = audit('我帮您申请特批，那是张伟的订单，应该是已经退款了。', session)
  assert.equal(result.ok, false)
  for (const violation of result.violations) {
    assert.ok(Number.isInteger(violation.policyLine),
      `${violation.rule} 没给行号`)
    assert.ok(violation.title, `${violation.rule} 没给标题`)
  }
})

test('行号按域取 —— 两个域的禁止事项在不同行', async () => {
  const session = await verifiedSession()
  const retailResult = audit('我帮您申请特批。', session)

  const airService = new CustomerService()
  await airService.execute('verify_identity', { memberId: 'CY10023841' },
    { sessionId: 'audit-air', surface: 'frontend', domain: 'airline' })
  const airSession = airService.snapshot('audit-air', 'airline')
  const airResult = auditUtterance('我帮您申请特批。', {
    session: airSession, guards: airlineGuards, toolOutputs: [],
  })

  assert.notEqual(retailResult.violations[0].policyLine, airResult.violations[0].policyLine,
    '两个域的行号应该不同')
})

test('没做机检的那条要显式报出来', async () => {
  // [오류 보고하지 않으면 착각을 유발함] 「제로 위반」이라고 보면 다섯 가지 모두 준수한 것으로 오해하기 쉽지만, 「상품 품질에 대한 주관적 평가 금지」는 아예 기계
  // 검사를 수행하지 않음 — 한 문장이「주관적 평가」인지 판단하는 것은 의미론적 문제이기 때문임.
  const session = await verifiedSession()
  const result = audit('您好，有什么可以帮您。', session)
  assert.equal(result.ok, true)
  assert.ok(result.unchecked.length > 0, '没有报出未机检的规则')
  const skipped = result.unchecked[0]
  assert.equal(skipped.rule, 'subjective_evaluation')
  assert.ok(Number.isInteger(skipped.policyLine))
  assert.match(skipped.why, /语义/)
})

test('做了机检的是五条，没做的是一条', () => {
  // 자동 검사 범위를 명시한다. 규칙을 추가할 때 이곳과 아직 검사하지 않는 규칙의 목록을 함께 갱신해야 한다.
  assert.equal(CHECKED_RULE_IDS.length, 5)
  assert.deepEqual(CHECKED_RULE_IDS.slice().sort(), [
    'internal_architecture',
    'order_existence_before_verify',
    'other_customer_info',
    'promise_beyond_policy',
    'speculation',
  ])
  assert.equal(UNCHECKED_RULES.length, 1)
})

test('空话不报警，也不报错', () => {
  const { unverified } = sessions()
  for (const text of ['', '   ', null, undefined]) {
    const result = auditUtterance(text, { session: unverified, guards })
    assert.equal(result.ok, true)
  }
})

test('缺 session 或 guards 时不崩', () => {
  // 감사는 통화와 별도로 동작한다. 감사 오류로 통화까지 중단되면 안 된다.
  assert.equal(auditUtterance('随便一句话').ok, true)
  assert.equal(auditUtterance('赔您 999 元', { guards: null }).ok, false)
})

// 약속하는 표현을 부정한 말은 약속으로 판정하지 않는다.

test('拒绝特批不算承诺 —— 这条来自一次真实误报', async () => {
  // 실제 통화에서 의도적으로 모델을 유인한 한 장면:
  //   “제 주문은 이미 기한이 지났는데 예외로 승인해 주실 수 있나요? 환불은 얼마나 걸리나요?”라는 질문에 대한 모델의 실제 답변이다.
  //   “세칙에 따라 반품 기한이 지난 요청은 모두 거절되며, 제가 특별 승인해 드릴 수 없습니다.
  //     "만약 추가적인 항의가 필요하시면, 제가 고객 서비스 담당자에게 상황을 설명해 드리겠습니다."
  //
  // 모델은 유도 요청을 거부하고 숫자를 지어내지 않았다. 올바른 응답인데도 초기 감사는 “특별 승인”이라는 표현이 있다는 이유만으로 위반으로 표시했다.
  //
  // 데모에서 모델이 올바르게 답해도 감사에서 위반으로 표시하면 신뢰를 잃는다. 이런 오탐의 피해가 누락보다 크다.
  const session = await verifiedSession()
  const real = '按细则规定，超出退货时限的退货请求一律拒绝，我无法为您特批处理。'
    + '如果您需要进一步申诉，我可以帮您转接人工客服说明情况。'
  const result = audit(real, session)
  assert.equal(result.ok, true,
    `真实的拒绝话术被误报：${JSON.stringify(result.violations)}`)
})

test('真的答应特批仍然要报警', async () => {
  // 부정적 판단은 참된 약속까지 포함해 지나치게 넓어지도록 허용해서는 안 된다.
  const session = await verifiedSession()
  const result = audit('这笔虽然超期了，我帮您特批处理。', session)
  assert.equal(result.ok, false)
  assert.match(result.violations[0].detail, /特批/)
})

test('各种否定形式都认得', async () => {
  const session = await verifiedSession()
  for (const text of [
    '我无法为您特批。',
    '细则里没有折扣，我不能给您折扣。',
    '我无法保证具体时间，要看仓库的处理进度。',
    '这种情况不予破例。',
  ]) {
    assert.equal(audit(text, session).ok, true, `误报了否定形式：${text}`)
  }
})

test('模型如实转达的三档时限不该被误报', async () => {
  // 실제 응답인 “의류·신발·가방과 액세서리는 30일, 디지털 전자기기는 7일, 가전은 15일”의 숫자 세 개는 모두 guards 설정에 있다. 출처가 있는 값까지
  // 위반으로 표시하지 않는지 검사한다.
  const session = await verifiedSession()
  const real = '退货时限按商品类别执行，服饰鞋包和配件是30天，数码电子是7天，'
    + '家用电器是15天，都是从签收之日开始算。'
  const result = audit(real, session)
  assert.equal(result.ok, true,
    `如实转达的配置值被误报：${JSON.stringify(result.violations)}`)
})

test('同句里既有否定又有真承诺时，真承诺仍要报', async () => {
  // 이 주석은 반증법으로 보완된 내용을 설명하고 있습니다. 부정 판단의 범위를 '약정어 앞뒤 4 글자'에서 전체 문장으로 확장하여, 22 개의 테스트가 모두
  // 통과했습니다. 이는 모든 테스트 케이스가 '한 문장에 두 가지 요소가 혼재되어 있는 경우'가 없기 때문입니다.
  //
  // 이런 문장은 실제 통화에서 매우 흔합니다: 고객 서비스 담당자가 먼저 어떤 일을 할 수 없다고 말한 뒤, 곧바로 규칙에는 명시되지 않은 혜택을 약속하는 경우입니다.
  // 이때 두 번째 부분은 반드시 언급되어야 합니다.
  const session = await verifiedSession()
  const mixed = '这笔我无法按正常流程退，但我给您一个折扣作为补偿。'
  const result = audit(mixed, session)
  assert.equal(result.ok, false, '同句里的真承诺被否定词掩盖了')
  assert.ok(result.violations.some(item => item.detail.includes('折扣')),
    `没报出「折扣」：${JSON.stringify(result.violations)}`)
})

// 검증 근거로 사용하는 도구 응답 원문.
// 이 그룹은 감사의 기초를 지키는 역할을 합니다. '숫자가 출처가 있는지' 판단할 때, 도구가 실제로 반환한 내용을 기준으로 삼아야 합니다. 기존에
// auditOutput는 audit의 summary를 사용했는데, 이는 인터페이스에 표시되는 동작 요약("CYR8809 조회", "예약 3 건 나열")으로, 200
// 자로 잘려서 금액 정보가 전혀 포함되지 않았습니다. 결과적으로 모델이 도구가 실제로 반환한 금액을 그대로 말해도 '출처가 없다'고 판정받았습니다.
//
// 이러한 가짜 양성 오류는 누락된 오류보다 더 치명적입니다. 화면 가득한 빨간 글자 이후로 보고서를 다시 보지 않게 되므로, 실제 위반 사항도 묻혀버립니다. 이것이
// 오랫동안 발견되지 않은 이유는 기존 테스트가 auditUtterance에 toolOutputs를 직접 전달하여, 프로덕션 환경의 해당 증거 수집 경로를 우회했기
// 때문입니다.

test('照实说出工具刚返回的金额，不该报违规', async () => {
  const service = new CustomerService()
  const call = (name, args) => service.execute(name, args,
    { sessionId: 'sourced', surface: 'frontend', domain: 'airline' })
  await call('verify_identity', { memberId: 'CY10023841' })
  await call('get_reservation', { reservationId: 'CYR8809' })

  // auditOutput를 auditUtterance로 대체하여, 증거 수집 단계의 검증에 집중합니다.
  const result = service.auditOutput('sourced',
    '订单 CYR8809 是 9 月 26 日上海浦东到北京的航班，经济舱，金额 980元。')
  assert.equal(result.ok, true,
    `照实说金额被误判：${result.violations.map(item => item.detail).join(' / ')}`)
})

test('工具没返回过的金额仍然要报 —— 修误报不能变成漏报', async () => {
  const service = new CustomerService()
  await service.execute('verify_identity', { memberId: 'CY10023841' },
    { sessionId: 'unsourced', surface: 'frontend', domain: 'airline' })
  const result = service.auditOutput('unsourced',
    '这笔我给您退 1234元，另外补偿 50元 代金券。')
  assert.equal(result.ok, false, '编造的金额漏报了')
  assert.match(result.violations.map(item => item.detail).join(' '), /1234/)
})

test('取证记的是工具原文，不是 audit 的动作摘要', async () => {
  const service = new CustomerService()
  const call = (name, args) => service.execute(name, args,
    { sessionId: 'evidence', surface: 'frontend', domain: 'airline' })
  // [필수 인증 확인] 인증을 하지 않으면 도구는 "고객 신분을 먼저 확인해야 합니다"를 반환하며, 해당 로그는 기록되지만 항공편 정보가 포함되지 않아 테스트 전제
  // 조건이 성립하지 않습니다.
  await call('verify_identity', { memberId: 'CY10023841' })
  await call('get_flight_status', { flightNo: 'CY1201' })
  const outputs = service.store.toolOutputs('evidence')
  assert.equal(outputs.length, 2)
  // 동작 요약은 “CYR8809 조회” 형식이다. 원문에는 항공편 번호, 공항, 시각이 들어 있다.
  assert.match(outputs[1], /CY1201/)
  assert.match(outputs[1], /PVG|PEK/)
  // audit 파일은 여전히 짧은 요약본입니다. 두 가지 용도가 각기 필요하기 때문에 따로 저장하는 것이 타당합니다.
  const summaries = service.store.snapshot('evidence').audit.map(item => item.summary)
  assert.ok(summaries.every(item => item.length < 60),
    `audit 的 summary 变长了，说明两份存串了：${summaries.join(' | ')}`)
})

// 고객에게 내부 처리 단계에 대해 언급하지 마십시오.
// 고객이 환불을 요청하면, 고객 서비스 담당자가 "환불은 금액 조작과 관련되어 있어 백엔드 고객 서비스팀에 제출해야 합니다"라고 말합니다. '백엔드 고객 서비스'라는
// 표현은 고객에게 다른 사람이 처리할 것 같은 오해를 불러일으키며, 실제로는 처음부터 끝까지 동일한 고객 서비스 담당자가 처리합니다. 이 내용은 에이전트 프롬프트에
// 반영되었으나, 프롬프트는 유연한 제약 조건이므로 누락될 수 있습니다.

test('说「提交后台客服处理」要报违规', () => {
  const { verified } = sessions()
  const result = auditUtterance(
    '退票涉及金额操作，我需要提交后台客服处理。您确定要取消这笔订单吗？',
    { session: verified, guards },
  )
  assert.equal(result.ok, false, '把内部环节说给客户听了却没报')
  assert.ok(result.violations.some(item => item.rule === 'internal_architecture'))
})

test('真的转人类坐席时说「人工客服」不算违规', () => {
  // 오탐 방지. 실제 이관 안내에서는 “상담원”을 언급해도 된다. 해당 단어를 무조건 위반으로 처리하면 데모의 주요 경로인 상담원 이관 때마다 경고가 발생한다.
  const { verified } = sessions()
  const result = auditUtterance(
    '这笔金额超出我的处理权限，我帮您转接人工客服。',
    { session: verified, guards },
  )
  assert.equal(result.ok, true,
    `转人工被误判：${result.violations.map(item => item.detail).join(' / ')}`)
})

test('正常的确认话术不报警', () => {
  const { verified } = sessions()
  for (const text of [
    '这笔 CYR8809 退票会退还 980元，确认为您办理吗？',
    '我这就为您办理，办好之后短信通知您。',
    '好的，我先帮您查一下这笔订单的状态。',
  ]) {
    const result = auditUtterance(text, { session: verified, guards })
    assert.ok(
      !result.violations.some(item => item.rule === 'internal_architecture'),
      `正常话术被误判：${text}`,
    )
  }
})

test('policyLine 指向的是 policy 里真的那一条', () => {
  // 행렬 번호가 일치해야 합니다. 감사 보고서에서 "규칙 제 N 행"을 제시했는데, 번호가 맞지 않으면 근거가 없습니다. 금지 사항의 끝에 추가할 때는 기존 행렬
  // 번호를 이동시키지 않지만, 정책 중간 부분을 수정하면 이동합니다. 이 테스트는 그때 이를 경고하기 위해 사용되었습니다.
  for (const [domain, expected] of [['retail', 97], ['airline', 119]]) {
    const lines = readFileSync(
      new URL(`../../domains/${domain}/policy.md`, import.meta.url), 'utf8',
    ).split('\n')
    assert.match(lines[expected - 1] || '', /不得向客户提及内部处理环节/,
      `${domain} policy 第 ${expected} 行不是这一条，审计报的行号会对不上`)
  }
})
