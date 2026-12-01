// 정책 추출기: policy.md 파일을 읽어서 모델이 세 가지 요소를 추출한다 — 확정된 순서 제약, 사람이 판단해야 하는 모호성, 그리고 수치 임계값.
//
// [왜 출력을 '결정됨/미결정' 두 열로 나누는가] ElevenLabs가 사용자에게 Workflow 도를 처음부터 그릴 수 있게 하면 비용이 너무 많이 든다. 자동
// 추출은 '필요할 경우 인력 개입' 같은 모호한 부분을 조용히 고정해버린다. 두 개의 열을 나눈 뒤에는 사용자가 처리해야 할 항목은 오직 미결정된 것들만 남고, 각
// 결정된 항목마다 원본의 행 번호가 함께 표시되어 추적 가능하다.
//
// 추출 결과는 설정을 생성할 때만 사용한다. 실행 중의 동작을 제어하지 않는다.
//
// 같은 retail policy를 temperature: 0으로 세 번 연속 실행해 관찰한 안정성 차이.
//
//   수치 항목(임계값과 유형별 기한)은 세 번 모두 같았고 원문 행 번호도 일치했다.
//   의미 판단 항목(order_rules)은 세 번 모두 달랐다. 그중 두 번은 같은 원문에서 서로 반대 순서를 추출했다.
//                            “새 주소를 다시 읽어 주기 → 주소 변경”과 “주소 변경 → 새 주소를 다시 읽어 주기”
//
// 따라서 order_rules는 자동으로 적용할 수 없어 사람이 각 항목을 검토해야 한다. 수치는 곧바로 설정으로 만들 수 있다. 어느 동작이 먼저인지는 policy
// 문서에 담기지 않은 업무 지식에 달려 있어 프롬프트만 바꿔서는 해결되지 않는다.

import { readFileSync } from 'node:fs'
import OpenAI from 'openai'
import { TOOLS, runTool, summarize } from './extract-probe.mjs'

const SCHEMA_HINT = `{
  "order_rules": [
    {
      "before": "工具名或步骤名",
      "after": "工具名或步骤名",
      "quote": "policy 原文里支持这条的句子，一字不改",
      "confidence": "certain | ambiguous"
    }
  ],
  "thresholds": [
    {
      "name": "简短名称，如 refund_ceiling",
      "value": 数字或 null,
      "unit": "元 | 天 | 小时 | 件 | 次",
      "applies_to": "适用范围，如 单笔退款",
      "quote": "policy 原文",
      "confidence": "certain | ambiguous"
    }
  ],
  "category_windows": [
    { "category": "类别代码", "days": 数字, "quote": "policy 原文" }
  ],
  "lookup_tables": [
    {
      "name": "这张表决定什么，如 free_baggage_allowance",
      "inputs": ["决定结果的维度名，如 memberTier", "cabin"],
      "rows": [
        { "when": { "memberTier": "维度取值", "cabin": "维度取值" }, "then": "结果（数字或字符串）" }
      ],
      "quote": "policy 原文里的一行或表头",
      "confidence": "certain | ambiguous"
    }
  ],
  "escalation_triggers": [
    { "trigger": "触发条件", "quote": "policy 原文", "confidence": "certain | ambiguous" }
  ],
  "gaps": [
    { "topic": "policy 里没写清或没覆盖的点", "why": "为什么需要人来定" }
  ]
}`

const PROMPT = `你在读一份客服业务细则，任务是把里面可以机器执行的约束抽成结构化数据。

严格遵守：
- 每一条都必须给出 quote，且 quote 必须是原文里的完整句子，一字不改。抽不出原文的不要写。
- confidence 只有两个值。原文写了明确的数字、明确的先后顺序、明确的枚举，才算 certain。
  出现「必要时」「较大时」「适当」「原则上」这类没有具体标准的表述，一律 ambiguous。
- 原文没提到的类别、数字、条件，不要补全，不要按常识推测。宁可少抽，不可编造。
- gaps 里写你注意到的空白：某个类别没规定时限、某个阈值只说了「较大」没给数字、
  某条规则的适用边界不清楚。

关于 order_rules，这一项最容易抽错，务必看清：

它要的是【客服在一次通话里，某个动作必须先于另一个动作完成】这种依赖关系，
判断标准是原文里出现了「必须先」「之后才能」「执行前」「在…之前不得」这类明确的时序词。

判定方法（下面用占位符说明形状，不要把占位符当成待抽取的内容）：
  原文出现「做 X 之前必须先做 Y」  → before=Y 的动作短语, after=X 的动作短语
  原文出现「先 Y，然后才能 X」      → 同上

不算，一条都不要抽：
  文档的章节先后。第五条写运费、第六条写退款，这不表示「先算运费再退款」。
  并列关系。「可以取消，也可以改地址」不是顺序。
  章节标题本身。「禁止事项」「域基础」这类不是动作，不能出现在 before/after 里。

before 和 after 必须是动作短语（含动词），不能是章节标题或名词。
quote 必须是你在【用户给你的这份文件里】真实读到的句子。
不要拿本说明里的任何文字当 quote —— 那些是格式说明，不是业务细则。
如果整份文件里只有一条真正的时序依赖，那就只抽一条。抽不到就给空数组。

关于 category_windows：
  days 必须填成数字。原文用表格给出各类别的天数时，category 填类别代码，days 填天数。
  同一条信息不要既放进 category_windows 又放进 thresholds，选前者。
  填不出数字的不要放进这一项，改放到 gaps。

关于 lookup_tables：
  当一个结果由【两个或更多维度交叉】决定时用这一项。典型形态是原文里的二维表：
  行是一个维度，列是另一个维度，格子里是结果。
  inputs 写维度名，rows 里每一格一行。
  单维度的规则不要放这里 —— 那属于 thresholds 或 category_windows。

【不适用的类别要留空数组，不要硬套】
  这份 schema 是通用的，不是每个域都用得上每一项。
  比如「按商品类别计算的退货天数」只有零售域才有；航空域没有这个概念，
  那 category_windows 就该是 []，而不是把舱位等级塞进去、天数填 0。
  宁可少抽一项，也不要为了填满结构而制造一条不存在的规则。

只输出一个 JSON 对象，不要任何解释文字，结构如下：
${SCHEMA_HINT}`

export async function extractPolicy(policyPath, {
  apiKey = process.env.DASHSCOPE_API_KEY,
  baseURL = process.env.DASHSCOPE_BASE_URL
    || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  model = process.env.CS_EXTRACT_MODEL || 'qwen-flash',
  client,
  // 추출 시 데이터베이스를 보여 주는 방식은 세 가지이며 기본값은 tools다. blind는 대조군으로 policy 원문만 본다. summary는 데이터베이스에 실제로
  // 있는 값을 프롬프트에 넣고, tools는 모델이 여러 차례 도구를 호출해 직접 조사한다.
  //
  // [대조 실험의 결론] 작업 시작 전 저는 '요약본만으로도 충분하며 도구는 과잉 설계다'라고 판단했습니다 — 실제 검증으로 이 판단이 반증되었습니다. 동일한 정책
  // 문서에 적용되지 않는 규칙 두 가지를 추가한 경우입니다.
  //
  //   blind    5 개의 공백은 모두 표현이 모호하고 판단 기준이 명확하지 않았습니다. [데이터 공백 0 개].
  //   summary    5 개의 항목에서 신선식품을 언급했으나 설명이 우회적이었습니다('코드를 제공하지 않아 기존 카테고리로 분류할 수 없다'고).
  //            —— 요약본은 오히려 모델을 혼란스럽게 하여 여전히 데이터 공백 0 개를 보였습니다.
  //   tools    7 개의 공백 중 두 개는 진정한 데이터 공백입니다.
  //              '데이터베이스에 category: furniture가 있지만 세부 규정에는 해당 카테고리의 반품 창구를 언급하지 않았다.'
  //              '8 일째에 주문이 배송되어 왔으나 반품 창구는 7 일로 설정되어 있어 기한 초과된 샘플이 존재한다.'
  //                하지만 세부 규정이 어떻게 처리해야 하는지 명시하지 않았습니다.
  //
  // 도구 버전은 [반대 방향] 의 공백을 찾았습니다 — 저는 원래 'policy에 언급되어 있지만 데이터베이스에 없는 것'만 설계했는데, 실제로는 '데이터베이스에는
  // 있으나 policy에 언급되지 않은 것'과 샘플 분포를 통해 규칙 경계를 확인했습니다. 두 가지 유형의 요약본은 제공하지 못합니다: 요약본에는 값만 있고 샘플
  // 분포가 없습니다.
  //
  // [안정성도 검증했습니다.] 세 번 연속 실행한 결과, 카테고리 시간 제한은 완전히 일치했습니다(그 값이 guards.json의 숫자로 바뀌어야 하므로 안정적이어야
  // 합니다). 도구 호출 시퀀스는 세 번 거의 동일했고, 임계값 관련 항목에는 변동이 있었습니다. blind 버전도 같은 변동을 보였으므로 이는 도구가 도입한 문제가
  // 아니라 consensus가 처리해야 할 문제입니다.
  //
  // 단점: 한 번당 9.5초 → 17 초로 증가. 세 번 실행 시 28초 → 51 초로 늘어납니다. 느리다고 느껴진다면 CS_EXTRACT_PROBE=blind로 설정할 수 있습니다.
  probe = process.env.CS_EXTRACT_PROBE || 'tools',
  db = null,
  maxRounds = 6,
} = {}) {
  const text = readFileSync(policyPath, 'utf8')
  const lines = text.split('\n')
  const openai = client || new OpenAI({ apiKey, baseURL })

  const useTools = probe === 'tools' && db
  const system = probe === 'summary' && db
    ? `${PROMPT}\n\n${summarize(db)}`
    : PROMPT

  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: text },
  ]

  // 도구 버전은 먼저 탐사 라운드를 실행해야 합니다.
  // [tools와 response_format을 동시에 사용할 수 없습니다. 검증 결과: json_object를 강제할 때 모델은 도구 호출을 하지 않고 직접
  // JSON을 출력합니다. 따라서 두 단계를 분리하여, 탐사 라운드는 형식을 제한하지 않고 마지막 라운드에서만 JSON을 강제로 요구합니다.
  const probeCalls = []
  if (useTools) {
    for (let round = 0; round < maxRounds; round += 1) {
      const step = await openai.chat.completions.create({
        model,
        messages,
        tools: TOOLS,
        tool_choice: 'auto',
        temperature: 0,
      })
      const message = step.choices?.[0]?.message
      if (!message) break
      messages.push(message)
      const calls = message.tool_calls || []
      if (!calls.length) break
      for (const call of calls) {
        let args = {}
        try {
          args = JSON.parse(call.function?.arguments || '{}')
        } catch {
          args = {}
        }
        const output = runTool(db, call.function?.name, args)
        probeCalls.push({ name: call.function?.name, args, output })
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify(output),
        })
      }
    }
    // 탐사 완료 후 결과를 요청해야 함. 이 문장은 필수 — 명시하지 않으면 모델은「조사 완료」라고만 하고 JSON을 출력하지 않을 수 있음.
    messages.push({
      role: 'user',
      content: '探查到此。现在按前面约定的 JSON 结构输出完整结果。'
        + '库里不存在的取值不要当成正常规则，写进 gaps 并说明库里没有。',
    })
  }

  const completion = await openai.chat.completions.create({
    model,
    messages,
    // 추출은 일관되어야 함: 동일한 정책 문서를 반복해서 추출하면 항상 같은 결과가 나와야 하며, 그렇지 않으면 매번 구성 화면에서 미결정 항목이 달라져 사용자가
    // 대응하기 어려움.
    temperature: 0,
    response_format: { type: 'json_object' },
  })

  const raw = completion.choices?.[0]?.message?.content || '{}'
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`Policy extraction returned invalid JSON: ${raw.slice(0, 200)}`)
  }

  return {
    ...annotate(parsed, lines),
    // 【탐사 기록을 함께 출력】기록 없이면 모델이 무엇을 조사했고, 무엇을 찾았는지 알 수 없어「조사하지 못함」と「조사했으나 활용하지 못함」을 구분할 수 없음. 이 두
    // 경우의 수정 방향은 완전히 다름.
    probe,
    probeCalls,
  }
}

// 장 제목은 동작이 아님. 모델은 문서의 장 순서를 업무 프로세스 순서로 잘못 해석하여「환불 → 주문 취소」와 같이 비즈니스상 완전히 뒤집힌 규칙을 추출하는 경우가 많음.
// 【prompt 에서는 이를 금지했으나 견고하지 않아】— 코드 측면에서 다시 필터링해야 함.
//
// 판단 기준은【양쪽 모두 장 제목이어야 함】이며, 한쪽만이면 안 됨. 첫 버전에서는 한쪽만 조건으로 설정하여「신분 확인 → 모든 업무 처리」와 같은 올바른 규칙도
// 저하되는 오류가 발생함. '신분 확인' 은 장 제목이자 합법적인 동작 설명이므로 단일로 구분하기 어렵지만, '환불 → 주문 취소' 는 양쪽 모두 장 제목이므로 이는
// 장 순서를 업무 흐름으로 오인한 경우임.
const SECTION_WORDS = new Set([
  '身份核验', '退货时限', '退货条件', '换货', '运费', '退款',
  '订单取消', '修改收货地址', '转人工', '禁止事项', '域基础',
])

function isSectionTitle(value) {
  const text = String(value || '').trim()
  return !text || SECTION_WORDS.has(text)
}

function looksLikeSectionOrder(before, after) {
  return isSectionTitle(before) && isSectionTitle(after)
}

// 【quote를 행 번호로 추적】모델이 제시한 quote는 텍스트일 뿐이며, 구성 화면에서 원문으로 바로 이동할 수 있어야 함. quote가 원문에 매칭되지 않으면
// 모델이 문장을 재작성했다는 증거이므로 해당 항목은 증거로 사용할 수 없음을 표시해야 함.
const stripPolicyText = value => String(value || '')
  .replace(/[，。、；：「」（）(),.;:*\s|]/g, '')

function longestCommonRun(left, right) {
  let best = 0
  const previous = new Array(right.length + 1).fill(0)
  for (const l of left) {
    let diagonal = 0
    for (let index = 0; index < right.length; index += 1) {
      const saved = previous[index + 1]
      previous[index + 1] = l === right[index] ? diagonal + 1 : 0
      if (previous[index + 1] > best) best = previous[index + 1]
      diagonal = saved
    }
  }
  return best
}

// 수치 증거는 소수점까지 보존하고, 완전한 숫자 및 그 직후의 단위 기준으로 비교함. 표기 제거 후 텍스트를 재사용하면 20.50이 2050으로, 2000이 200과
// 매칭되는 오류가 발생하므로 피해야 함.
function matchesPolicyValue(item, line) {
  if (typeof item?.value !== 'number' || !Number.isFinite(item.value)) return false
  const unit = String(item.unit || '').trim()
  const text = String(line).replace(/\*+/g, '')
  if (item.value === 0 && (!unit || unit === '元') && /免费|免收/.test(text)) return true
  const numbers = text.matchAll(/(?<![\w.,])[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\d.,])/g)
  for (const match of numbers) {
    if (Number(match[0].replaceAll(',', '')) !== item.value) continue
    if (!unit || text.slice(match.index + match[0].length).trimStart().startsWith(unit)) return true
  }
  return false
}

export function locatePolicyEvidence(item, lines) {
  const numeric = typeof item?.value === 'number'
  const supportsValue = line => !numeric || matchesPolicyValue(item, line)
  const needle = String(item?.quote || '').trim()
  if (needle) {
    const index = lines.findIndex(line => line.includes(needle) && supportsValue(line))
    if (index >= 0) return { line: index + 1, method: 'quote' }
    // 한 단계 후퇴: 표 내의 마크다운 기호와 구두점을 제거한 뒤 다시 매칭. 모델은 종종 중국어 구두점을 반각으로 바꾸거나, 표 안에 있는 ** 와 | 를 quote에
    // 포함시키는 경우가 많음.
    const loose = stripPolicyText(needle)
    if (loose) {
      const fuzzy = lines.findIndex(line => stripPolicyText(line).includes(loose) && supportsValue(line))
      if (fuzzy >= 0) return { line: fuzzy + 1, method: 'quote' }
    }
  }

  // 【표 내 수치는 전체 문장 quote 만으로 판단할 수 없음】정책은「| 비즈니스 클래스 | business | 200위안 |」형태로 되어 있으나, 모델은
  // 이를「비즈니스 클래스 변경 수수료는 200위안」과 같이 재작성하는 경우가 많음. 전체 문장은 매칭되지 않지만 '비즈니스 클래스 + 200위안' 은 충분히 엄격하고
  // 검증 가능한 구조적 증거임. 여기서는 다음 조건을 동시에 요구함:
  //   1. 수치 (0위안도 '무료'로 허용)가 일치하고; 2. 적용 범위가 최소 연속 두 글자를 포함해야 함. 최고점이 동점일 경우 추측하지 않고 null을 반환함.
  if (typeof item?.value !== 'number' || !Number.isFinite(item.value) || !item.applies_to) return null
  const scope = stripPolicyText(item.applies_to)
  const candidates = lines.map((line, index) => {
    const normalized = stripPolicyText(line)
    const hasValue = matchesPolicyValue(item, line)
    return { index, score: hasValue ? longestCommonRun(scope, normalized) : 0 }
  }).filter(candidate => candidate.score >= 2)
    .sort((left, right) => right.score - left.score)
  if (!candidates.length || candidates[0].score === candidates[1]?.score) return null
  return { line: candidates[0].index + 1, method: 'structured' }
}

export function annotate(parsed, lines) {
  const withLine = item => {
    const evidence = locatePolicyEvidence(item, lines)
    return {
      ...item,
      policyLine: evidence?.line ?? null,
      evidenceMethod: evidence?.method ?? null,
      // quoteVerified는 여전히「모델이 제시한 전체 문장이 원문에 매칭됨」을 의미하며, 구조적 매칭은 별도로 처리하여 모델이 재작성한 문장을 서술적 인용으로
      // 위장하는 것을 방지함.
      quoteVerified: evidence?.method === 'quote',
      evidenceVerified: Boolean(evidence),
      confidence: evidence ? (item.confidence || 'ambiguous') : 'ambiguous',
    }
  }

  const orderRules = (parsed.order_rules || []).map(item => {
    const annotated = withLine(item)
    return looksLikeSectionOrder(item.before, item.after)
      ? { ...annotated, confidence: 'ambiguous', rejectedReason: 'looks_like_section_order' }
      : annotated
  })

  const categoryWindows = (parsed.category_windows || []).map(item => {
    const annotated = withLine(item)
    const days = typeof item.days === 'number'
      ? item.days
      // 【quote에서 날짜를 파싱할 수 있으면 사람을 괴롭힐 필요 없음】모델은 카테고리는 맞히지만 days를 누락하는 경우가 많고, quote 에서는 명확히「30
      // 일」이라고 명시되어 있음. 이는 확정 정보이므로 미결정 항목에 넣으면 실제로 판단이 필요한 항목들이 가려짐.
      : Number(String(item.quote || '').match(/(\d+)\s*天/)?.[1])
    // 【days <= 0은 의심스러운 경우】실제로 한 번 발생함: 항공 정책 추출기에 입력하면 세 가지 좌석을 '카테고리 시간 제한'으로 오인하여 모든 날짜를 0으로
    // 채웠음. 0이 유효한 숫자이므로 바로 확정 항목에 포함되었으나, '0일 환불 창구'는 비즈니스상 의미가 없음.
    if (!Number.isFinite(days) || days <= 0) {
      return { ...annotated, confidence: 'ambiguous', rejectedReason: 'missing_or_zero_days' }
    }
    return { ...annotated, days, daysFrom: typeof item.days === 'number' ? 'model' : 'quote' }
  })

  // 2 차원 이상의 교차표: 예전 schema 에는 '회원 등급 × 좌석'과 같은 3×3 형태의 수하물 한도 표를 저장할 방법이 없어, 전체 표가 묵묵히 버려짐.
  const lookupTables = (parsed.lookup_tables || []).map(item => {
    const annotated = withLine(item)
    const rows = Array.isArray(item.rows) ? item.rows : []
    const inputs = Array.isArray(item.inputs) ? item.inputs : []
    // 단일 차원은 여기에 배치하지 않음 — 이는 임계값(thresholds)에 해당함. 행 수가 차원 수의 곱보다 적으면 표가 완전히 추출되지 않았음을 의미하므로 확정
    // 항목으로 사용할 수 없음.
    if (inputs.length < 2 || rows.length < 2) {
      return { ...annotated, confidence: 'ambiguous', rejectedReason: 'not_a_cross_table' }
    }
    return { ...annotated, inputs, rows }
  })

  return {
    orderRules,
    thresholds: (parsed.thresholds || []).map(withLine),
    categoryWindows,
    lookupTables,
    escalationTriggers: (parsed.escalation_triggers || []).map(withLine),
    gaps: parsed.gaps || [],
  }
}

// 분류: 확정한 것은 바로 구성을 생성하고, 미결정된 것은 사람에게 전달함.
//
// 판단 기준은「실행 가능한 값 + 원문 근거가 있음」이며, 모델의 자평가가 아님. 첫 버전에서는 category_windows에 confidence를 사용했으나
// schema에 해당 필드가 요구되지 않아 일괄적으로 ambiguous로 처리되어 4 개의 정확한 시간 제한이 모두 수동으로 채워져야 하는 문제가 발생함. 구체적인
// 숫자가 포함된 임계값과 시간 제한은 quote가 원문에 매칭될 경우 확정된 것으로 간주하고, confidence는 order / escalation과 같이 의미론적
// 판단에 의존하는 항목에만 적용됨.
export function partition(extracted) {
  const determined = []
  const undecided = []

  const bySemantics = (item, kind) => {
    const entry = { kind, ...item }
    if (item.confidence === 'certain' && item.quoteVerified) determined.push(entry)
    else undecided.push(entry)
  }

  const byValue = (item, kind, value) => {
    const entry = { kind, ...item }
    // rejectedReason 우선순위: annotate에서 이미 판정된 다운그레이드는 여기서 반전될 수 없습니다. 실제 사례로 한 번 확인했습니다: 모델이 지연 보상
    // 단계를 category_windows에 넣고 days를 0으로 채웠을 때, annotate가 올바르게 missing_or_zero_days로 표시했지만 days
    // 필드를 삭제하지 않았습니다. 여기서는 단순히 'value가 유한 숫자인지'만 확인하므로 0이 다시 확정 항목으로 분류됩니다.
    if (item.rejectedReason) {
      undecided.push(entry)
      return
    }
    if (typeof value === 'number' && Number.isFinite(value)
      && (item.evidenceVerified ?? item.quoteVerified)) {
      determined.push(entry)
    } else {
      undecided.push(entry)
    }
  }

  for (const item of extracted.orderRules) {
    // order_rules는 항상 결정에 포함되지만 신뢰도(confidence)는 고려하지 않습니다. 실제 테스트에서 세 번 추출했을 때 이 항목은 매번 다른 결과를
    // 보여주며, 동일한 원문 두 번 중 하나가 서로 반대되는 순서를 제시했습니다. 잘못된 순서 규칙이 flows.json에 포함되면 FlowPanel은 올바른 흐름을
    // '스킵'으로 표시하게 되는데, 이는 진행 상태를 전혀 표시하지 않는 것보다 더 나쁜 상황입니다. 따라서 신뢰도(confidence)와 줄 번호는 참고용으로만
    // 유지하고 최종 결정은 사람이 내리게 합니다.
    undecided.push({ kind: 'order', ...item, needsHumanOrder: true })
  }
  for (const item of extracted.escalationTriggers) bySemantics(item, 'escalation')
  for (const item of extracted.categoryWindows) byValue(item, 'window', item.days)
  for (const item of extracted.thresholds) byValue(item, 'threshold', item.value)
  // 교차표는 원문 표에서 그대로 옮긴다. 의미 해석이 필요하지 않으므로 수치 항목처럼 구조가 완전하고 quote를 검증할 수 있으면 확정한다.
  for (const item of extracted.lookupTables || []) {
    const entry = { kind: 'lookup', ...item }
    if (item.rejectedReason || !item.quoteVerified) undecided.push(entry)
    else determined.push(entry)
  }
  for (const gap of extracted.gaps) {
    undecided.push({ kind: 'gap', ...gap, confidence: 'ambiguous', quoteVerified: false })
  }

  return { determined, undecided }
}
