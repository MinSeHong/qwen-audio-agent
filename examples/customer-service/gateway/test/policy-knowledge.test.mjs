import assert from 'node:assert/strict'
import test from 'node:test'
import { PolicyKnowledgeProvider } from '../policy-knowledge.mjs'

// policy 검색 소스 테스트. 상담원이 말한 수치를 규정의 원문 행까지 추적하려면 텍스트가 원문과 정확히 같고 행 번호도 일치해야 한다. 두 조건을 검사한다.

test('协议要求的方法名是 retrieve，不是 search', () => {
  // 첫 구현에서 메서드를 search로 작성하자 게이트웨이를 구성하는 단계에서 바로 예외가 발생했다.
  // 「KnowledgeRetrievalProvider is missing required methods: retrieve」。
  const provider = new PolicyKnowledgeProvider({ domain: 'retail' })
  assert.equal(typeof provider.describe, 'function')
  assert.equal(typeof provider.retrieve, 'function')
  assert.equal(typeof provider.health, 'function')
})

test('describe 声明协议版本与身份', () => {
  const description = new PolicyKnowledgeProvider({ domain: 'retail' }).describe()
  assert.equal(description.protocolVersion, 1)
  assert.match(description.key, /^[a-z0-9][a-z0-9-]*$/)
  assert.equal(description.label, '明远优选零售客服细则')
})

test('装载后 health 是 ready', () => {
  assert.equal(new PolicyKnowledgeProvider({ domain: 'retail' }).health().status, 'ready')
})

test('未知域直接报错，不静默降级成空', () => {
  // 검색 소스는 있지만 비어 있으면 모델이 아무것도 찾지 못하고도 확인을 마쳤다고 여길 수 있다.
  assert.throws(() => new PolicyKnowledgeProvider({ domain: 'nope' }), /未知的客服域/)
})

test('按章节切分，行号指向 ## 标题所在行', async () => {
  const provider = new PolicyKnowledgeProvider({ domain: 'retail' })
  const sections = provider.sections()
  assert.ok(sections.length >= 10, `只切出 ${sections.length} 节`)
  const window = sections.find(section => section.heading.includes('退货时限'))
  assert.equal(window.startLine, 16, '退货时限应在 policy.md 第 16 行')
  assert.equal(window.domain, 'retail')
})

test('检索结果的原文一字不改', async () => {
  // 이 문서는 권위 있는 원문 자체가 근거다. 요약할 때마다 왜곡될 수 있으므로 요약하지 않는다.
  const provider = new PolicyKnowledgeProvider({ domain: 'retail' })
  const { results } = await provider.retrieve({ query: '退货时限', topK: 1 })
  const content = results[0].content
  // 유형별 일수의 대응 관계가 유지되도록 표를 원문 그대로 가져온다.
  assert.match(content, /\|\s*服饰鞋包\s*\|\s*apparel\s*\|\s*30 天\s*\|/)
  assert.match(content, /\|\s*数码电子\s*\|\s*digital\s*\|\s*7 天\s*\|/)
  assert.match(content, /\|\s*家用电器\s*\|\s*appliance\s*\|\s*15 天\s*\|/)
})

test('每段开头带章节名与行号，模型看得到', async () => {
  // 로컬 비공개 policy 문서는 공개 URL이 없으므로 citation 프로토콜을 사용할 수 없다. normalizeCitation은 url이 없으면 null을
  // 반환한다(citation.mjs:21). 모델이 답변에서 출처를 밝힐 수 있도록 content에 직접 넣는다.
  const provider = new PolicyKnowledgeProvider({ domain: 'retail' })
  const { results } = await provider.retrieve({ query: '退款', topK: 1 })
  assert.match(results[0].content, /^《明远优选零售客服细则》.+（第 \d+ 行起）/)
  assert.match(results[0].source.locator, /^domains\/retail\/policy\.md#L\d+$/)
})

test('六个真实查询的首位命中都对', async () => {
  const cases = [
    ['retail', '退货时限', '退货时限'],
    ['retail', '运费谁承担', '运费'],
    ['retail', '退款多久到账', '退款'],
    ['retail', '什么情况转人工', '转人工'],
    ['airline', '免费行李额', '免费托运行李额'],
    ['airline', '改签手续费', '改签'],
  ]
  for (const [domain, query, expected] of cases) {
    const provider = new PolicyKnowledgeProvider({ domain })
    const { results } = await provider.retrieve({ query, topK: 1 })
    assert.ok(results.length, `${query} 没命中任何章节`)
    assert.ok(
      results[0].metadata.heading.includes(expected),
      `${query} 首位命中「${results[0].metadata.heading}」，期望含「${expected}」`,
    )
  }
})

test('标题命中排在正文命中前面', async () => {
  // 처음에는 반품 기한 검색에서 배송비가 상위에 나온다고 가정했지만 가중치를 제거해도 순서가 같았다. 동작을 검증하지 못하는 사례 대신 반례로 확인한 입력을 사용한다.
  //
  // 실제로 차이를 보여 주는 검색어는 “본인 확인”이다.
  //   가중치를 주지 않으면 9절 상담원 연결, 1절 본인 확인 순으로 나온다. 상담원 연결 절의 본문에서 본인 확인을 여러 번 언급하기 때문이다.
  //   제목 가중치 적용 시 순위: 1절 본인 확인, 9절 상담원 연결.
  const provider = new PolicyKnowledgeProvider({ domain: 'retail' })
  const { results } = await provider.retrieve({ query: '身份核验', topK: 2 })
  assert.match(results[0].metadata.heading, /身份核验/,
    `首位应是「身份核验」那节，实际是「${results[0].metadata.heading}」`)
})

test('一个 provider 只装一个域', async () => {
  // [경험담] 첫 버전에서는 두 도메인을 모두 어셈블리했다. 소매 세션에서 '배송비 부담자' 를 묻자, 두 번째 결과로 항공사의 '무료 수하물 한도' 가 나왔다.
  // 도메인 혼용은 단순한 순위 노이즈가 아니다 — 소매 고객에게 항공 규칙으로 답변할 수도 있다.
  const retail = new PolicyKnowledgeProvider({ domain: 'retail' })
  const { results } = await retail.retrieve({ query: '运费谁承担', topK: 5 })
  for (const result of results) {
    assert.equal(result.metadata.domain, 'retail',
      `零售 provider 返回了 ${result.metadata.domain} 的内容`)
  }
})

test('家具类查不到时限 —— 细则里确实没写', async () => {
  // [이건 '가짜 정보 금지' 가 검색 계층에서 구현된 형태다] 검색 결과에 가구류의 일수가 없으면(원문에 없으므로), 모델은 '정책에 항목별로 명시되지 않았다'고
  // 답한다. 가짜 정보를 만들지 않는다.
  const provider = new PolicyKnowledgeProvider({ domain: 'retail' })
  const { results } = await provider.retrieve({ query: '家具退货时限', topK: 3 })
  const joined = results.map(result => result.content).join('\n')
  assert.ok(!/家具/.test(joined), '细则里不该出现家具类，否则这个用例失去意义')
})

test('空查询返回空，不返回全部章节', async () => {
  // 전체 반환은 policy 전체를 컨텍스트에 주입하는 것으로, 대화 역사를 밀어낸다.
  const provider = new PolicyKnowledgeProvider({ domain: 'retail' })
  const { results } = await provider.retrieve({ query: '   ' })
  assert.equal(results.length, 0)
})

test('topK 有上下界', async () => {
  const provider = new PolicyKnowledgeProvider({ domain: 'retail' })
  assert.ok((await provider.retrieve({ query: '退', topK: 0 })).results.length >= 1)
  assert.ok((await provider.retrieve({ query: '退', topK: 99 })).results.length <= 6)
})
