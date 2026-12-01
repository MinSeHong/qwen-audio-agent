// 이미지 관찰기: 슬롯 풀의 생성자.
//
// memory-extractor는 추측하지 않고 사용자가 명시한 말만 기록한다. 관찰기는 추론할 수 있지만 결과를 문서에 바로 쓰지 않고 슬롯에 저장해 확인을
// 누적한다. 입력과 세션 종료 훅은 공유하되, 추측을 금지하는 지시와 허용하는 지시가 한 프롬프트에서 충돌하지 않도록 모델을 따로 호출한다.
//
// 구조적 보호 (prompt 준수에 의존하지 않음):
//   증거 인용문은 반드시 [사용자] 발언에서 글자 그대로 나타나야 합니다. 이 규칙은 동시에 세 가지 사항을 차단합니다.
//     모델이 증거를 가짜로 만들어냄
//     · 어시스턴트의 발화를 사용자 선호로 취급하는 경우(OpenClaw의 untrusted/system 출처 후보 처리와 마찬가지로
//       구조적 제외 — 이는 감점이지 아님
//     자기강화 루프: USER.md에 주입된 프롬프트는 대화가 아닌 지시사항에 반영됩니다.
//       루이 안에 있으므로, 이 검증은 영원히 통과되지 않아 새로운 증거로 반복적으로 확인되지 않습니다.
//
// 실패 시 침묵: 추출기와 동일하게, 세션 종료 지연이나 중단이 없으며 절대 소리를 내지 않습니다.

import { PROFILE_FIELDS } from './preference-candidates.mjs'
import { containsSensitiveContent } from '../../core/sensitive-content.mjs'

const MAX_OBSERVATIONS_PER_RUN = 5
const MAX_VALUE_CHARS = 120
const MAX_QUOTE_CHARS = 50
// preference-candidates의 MAX_BASIS_CHARS와 동일한 값: 판단 기준은 이 문구에서 결론을 도출한 근거를 설명해야 하며, 원문보다 약간
// 길어지므로 저장 시 두 번의 절단 문제가 발생할 수 있음.
const MAX_BASIS_CHARS = 80
const RELATIONS = new Set(['same', 'refine', 'contradict'])

// "값은 반드시 증거에 앵커링되어야 함" — 이 모듈의 두 번째 구조적 보호 장치.
//
// "quote"는 [사용자가 실제로 이 말을 했는지]만 검증하며, [이 말로부터 그 결론을 도출할 수 있는지]는 보장하지 않습니다. 실제 테스트에서 4회 대화 중 3
// 회가 후자에 실패했고, 각 경우마다 합법적인 quote가 존재했습니다.
//   문제 설명이 너무 길면 학생이 읽기 힘들다 → response_length=brief(문제를 가리킴)
//   “이 async 코드에 문제가 있는지 봐 줘.” → response_length=detailed (원문에는 답변 길이에 대한 언급이 없다)
//   “소유권 부분은 잘 모르겠어.” → response_style=결론을 먼저 말한 뒤 설명 (근거 없는 추론)
//   response_style 옵션도 간결하게 설정합니다.
//
// 단순히 확인을 누적한다고 해서 이런 오류를 막을 수 없다: 사용자는 교사로서 매번 '문제 지문이 너무 길다'고 말하고, 모델은 매번 같은 방식으로 추론을 잘못
// 수행하여 confirm가 임계값에 도달해 승급한다. 카운팅은 오직 무작위 노이즈만 걸러낼 뿐, 체계적 편향은 막을 수 없으므로 샘플링을 반복해서 걸러내기를 기대하는
// 대신, 풀링 시점에 바로 추론 연쇄를 걸러내야 한다.
//
// 판단은 '개작'과 '점프'의 구별에 있다: 결론의 표면적 구성 요소가 증거에서 근거를 찾을 수 있어야 개작으로 간주한다. 중국어 분사는 외부 자원을 필요로 하지만
// 2-gram은 이미 충분하므로 2-gram을 사용한다.
//   "고등학교 중국어 선생님"에서 고등학교/중국어 → "저는 시일중에서 고등학교 중국어를 가르칩니다"로 매칭됨
//   "'결론 먼저 제시하고 상세 설명'의 결론 → '결론만 제시하라'에 해당하지만, '소유권 부분'에서는 하나도 없습니다"
function valueAnchoredInQuote(value, quote) {
  const bareValue = bareText(value)
  const bareQuote = bareText(quote)
  if (!bareValue || !bareQuote) return false
  if (bareValue.length <= 2) return bareQuote.includes(bareValue)
  for (let index = 0; index + 2 <= bareValue.length; index += 1) {
    if (bareQuote.includes(bareValue.slice(index, index + 2))) return true
  }
  return false
}

// 상호작용 선호도 필드: [어떻게 답변해야 하는지]에 대한 설명이므로, 반드시 어시스턴트에게 지시하는 문장에서 생성되어야 합니다.
//
// 열거형과 자유 텍스트라는 저장 형식 대신 필드의 의미에 따라 나눈다. 예전에는 자유 텍스트인 response_style이 검사를 건너뛰어 “문제가 길면 학생들이
// 읽기 힘들다”가 “문제와 선택지를 간결하게”라는 응답 선호로 잘못 기록됐다. 같은 종류의 선호를 나타내는 두 필드에는 같은 판정 기준을 적용한다.
const INTERACTION_FIELDS = new Set(['response_length', 'response_style'])

// brief와 detailed 같은 영어 열거값은 중국어 발화에 그대로 나오지 않으므로 사용자가 어시스턴트에게 지시했는지를 확인한다. 문제, 문서 또는 코드의 길이에
// 관한 말은 대화 방식에 대한 선호로 처리하지 않는다.
//
// 단어 단위 '말하다 / 이야기하다 / 답하다'를 수집하고, '말하기 / 대답하다' 같은 단어만 수집하지 않음: 실제 지시문에는 두 번째 인칭이 생략된 명령문이
// 대량으로 존재함 ('짧게 말해', '긴 이야기를 짧게', '회피하지 말고 핵심만 말해'). 긴 단어만 매치하면 이들을 모두 잘못 제거하게 됨. 17 개의 사례를
// 실측: 긴 단어만 수집하면 13/17, 단어를 추가하면 17/17. '문제 설명이 너무 길다', '이 섹션이 너무 장황하다' 같은 함정은 하나도 빠뜨리지 않음 —
// 이들은 표현 동사를 전혀 포함하지 않고 문제와 문서 자체에 대해 논하고 있기 때문.
const POINTS_AT_ASSISTANT = /(?:你|您|回复|回答|说|讲|答|表达|语气|措辞)/

// 두 가지 오해의 비용이 비대칭적이므로, 두 가지 판별 기준 모두【오진보다 누진】을 따릅니다: 잘못된 수용은 USER.md를 직접 오염시키지만 사용자는 이를 보지
// 못합니다(관리 인터페이스는 구현되지 않았기 때문). 반면, 누수에는 추출기의 명시적 경로가 뒷받침됩니다(hasExplicitUserDirective가 바로 이
// 경우를 관리함). 기준을 완화하기 전에 이 점을 먼저 명심하세요.

const FIELD_GUIDE = [
  '- occupation：用户的职业或身份。自由文本。给一个够用的范围即可，不要强行细分。',
  '- special_skills：用户熟悉的具体领域、技术或工具。自由文本，一次最多 3 项。',
  '- response_length：用户希望回复的详略。只能是 brief、normal、detailed 三者之一。',
  '- response_style：用户希望的表达风格或组织方式，例如「先说结论再展开」「语气轻松些」。自由文本。',
].join('\n')

// 출력 형태는 '자유롭게 여러 신호를 추출한다'가 아니라 '각 필드에 대한 질문과 답변'으로 의도적으로 설계되었다.
//
// 차이는 표현이 아니라 메커니즘에 있다: 자유 추출 시 '알지 못함'은 수동적인 탈출구로, 모델은 반드시 몇 가지 답변을 만들어내야 한다. 반면 필드별 질문에서
// unknown은 적극적으로 선택해야 하는 답으로, 알지 못함을 인정하는 것이 오히려 정상적인 옵션이 된다. A/B 테스트 각 2 라운드 (총 12회 대화, 동일한
// 코드 측 검증):
//   자유 추출: 해당 수확량 6/6, 함정 누락 0~1개, 스킬바 쓰레기 4~7개
//   각 필드별 질문과 답변: 이 경우 4~5/6 개의 트랩이 누락되어 0 개가 들어갑니다. 스킬바에 쓰레기가 0~1개 있습니다. unknown가 전체의 42~44% 를
// 차지합니다. 1~2 개를 회수하고 4~7 개를 교체하는 것이 합리적입니다: 누락을 다음 기회로 미룰 수 있지만, 오수를 USER.md에 추가하면 사용자는 보지
// 못하고 삭제할 수 없기 때문입니다.
//
// basis가 두 가지 역할을 수행합니다: 첫째, 모델이 스스로를 검증하게 하여 판단 기준을 작성하지 못하면 'unknown'으로 응답하고, 둘째, 저장된 후
// 사용자가 '어떻게 내가 선생인지 알았는지?'라고 질문했을 때 이에 답할 수 있도록 합니다.
const OBSERVER_SYSTEM_PROMPT = [
  '下面是用户在一场对话里说过的话（只有用户的话，没有助手的）。',
  '针对每个字段回答一个问题。答不出来就填 unknown —— 这是完全正当的答案，',
  '大多数对话里多数字段本来就该是 unknown。',
  '',
  '要回答的四个问题：',
  FIELD_GUIDE,
  '',
  '只输出一个 JSON 对象，不要输出任何其他文字：',
  '{"answers":[{"field":"字段名","value":"取值或 unknown","quote":"用户原话片段","basis":"一句话说明凭什么这么判断","vs_known":"first_time|same|refine|contradict"}]}',
  '',
  'vs_known 是本次判断与「当前已知画像」里那个值的关系：',
  '- first_time：画像里这个字段还是（未知）',
  '- same：和画像里记的是同一件事',
  '- refine：同一件事但更精确（老师 → 中学语文老师）',
  '- contradict：和画像里记的冲突（老师 → 程序员）',
  '',
  '规则：',
  '- 四个字段都要出现。答不出的填 value: "unknown"，此时 quote、basis、vs_known 都留空字符串。',
  '- quote 必须逐字照抄用户原话里的一段连续文字，不要改写、不要合并两句话。',
  '- basis 要说明推理依据。如果 basis 写起来很勉强、要绕好几步，说明这个字段该答 unknown。',
  '- response_length 与 response_style 讲的是【助手该怎么回话】。用户在说题目、文档、代码的长短详略，不算。',
  '- special_skills 只填用户【已经掌握】的，不填他正在问的、正在学的、说自己不懂的。多项用「、」分隔。',
  '- 绝不提取：密码、密钥、验证码、令牌、证件号码、详细住址、健康与医疗信息。',
].join('\n')

// quote 전용: 공백과 탭만 압축, 줄바꿈은 유지. 모델이 줄바꿈으로 문장 연결하는 경우가 많으므로, 여기서 \n을 공백으로 치환하면 quoteForValue가
// 문장 경계를 구분하지 못하고 단일 문장으로 분해되지 못함.
function cleanQuote(value, maxChars) {
  return [...String(value || '').replace(/[ \t]+/g, ' ').trim()]
    .slice(0, maxChars)
    .join('')
}

function clean(value, maxChars) {
  return [...String(value || '').replace(/\s+/g, ' ').trim()]
    .slice(0, maxChars)
    .join('')
}

// 사용자 발언에서 인용된 것이 진짜인지 확인하기 위해, 알파벳, 숫자, 문자만 남긴다. 엄격한 일치 방식은 너무 취약하다: ASR가 표기한 문장 부호는 원래
// 불안정하고, 모델이 인용할 때도 문장 부호를 임의로 수정하는 경우가 흔하기 때문이다.
function bareText(value) {
  return String(value || '').replace(/[^\p{L}\p{N}]+/gu, '')
}

// 사용자 턴만 추출합니다. 보조 턴은 예전에는 '너무 길다' 같은 표현의 참조 대상이 필요하다는 이유로 유지했지만, 이는 오염원입니다 — 모델이 보조가 무엇을
// 말했는지 역추적하여 사용자 선호도를 유추할 수 있기 때문입니다. 제거한 후 '너무 길다'와 같이 문맥 없이 이해하기 어려운 표현은 본래 unknown으로 판단해야
// 하므로 누락보다 오류를 피하는 방향과 일치합니다. userText는 여전히 별도로 남겨 quote의 문자 단위 검사를 위해 사용합니다.
function buildTranscript(messages, maxChars) {
  const lines = []
  const userParts = []
  let used = 0
  for (const message of messages.toReversed()) {
    const content = String(message.content || '').replace(/\s+/g, ' ').trim()
    if (!content) continue
    if (message.role !== 'user') continue
    const line = `用户: ${content}`
    if (lines.length && used + line.length > maxChars) break
    lines.unshift(line)
    used += line.length
    userParts.unshift(content)
  }
  return { lines, userText: userParts.join('\n') }
}

function firstJsonObject(value) {
  const start = value.indexOf('{')
  if (start < 0) return value
  let depth = 0
  let quoted = false
  let escaped = false
  for (let index = start; index < value.length; index += 1) {
    const character = value[index]
    if (quoted) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') quoted = false
      continue
    }
    if (character === '"') quoted = true
    else if (character === '{') depth += 1
    else if (character === '}' && --depth === 0) {
      return value.slice(start, index + 1)
    }
  }
  return value
}

// list 필드 (special_skills)의 슬롯 키는 `field::value` 형식이므로, 'Rust, Python'과 같은 병합된 값은 하나의 독립된
// 슬롯으로 처리됩니다. 이는 'Rust'와 동일한 슬롯이 아닙니다. 각 항목은 개별적으로 계산되며, 어느 쪽도 임계값을 충족하지 못합니다. 실제 테스트 결과 2번째
// 모델은 알려진 사용자 프로필을 그대로 value="Rust, async 코드, lifetime 주석" 형태로 복제하는 것을 확인했습니다.
//
// 따라서 파싱 단계에서 바로 구분자 기준으로 분할합니다. 각 항목마다 값에 대한 앵커링 검증을 수행하므로, 현재 문장에 언급되지 않은 항목들은
// value_not_anchored로 자연스럽게 걸러지고, 원문에서 실제로 존재하는 항목만 남게 됩니다. 이는 전체 문장을 거부하는 것보다 낫습니다: 사용자는 '저는
// 주로 Rust를 쓰고 Python은 조금 쓴다'라고 말할 수 있으며, 하나의 인용구로 두 값을 지지하는 것은 합리적입니다.
const LIST_VALUE_SEPARATORS = /[、,，;；/｜|]+/

function expandListValues(observation) {
  if (PROFILE_FIELDS[observation.field]?.kind !== 'list') return [observation]
  const parts = String(observation.value)
    .split(LIST_VALUE_SEPARATORS)
    .map(part => part.trim())
    .filter(Boolean)
  if (parts.length <= 1) return [observation]
  return parts.map(part => ({ ...observation, value: part }))
}

// 모델이 모른다고 응답한 필드는 여기서 버리고 이후 판정이나 skip 기록에 포함하지 않는다. 세션마다 네 필드 중 절반 가까이가 unknown이라 기록하면 감사
// 로그가 넘친다. 모델이 Unknown이나 중국어로 ‘알 수 없음’을 반환할 수 있으므로 표기를 맞추고 대소문자 및 앞뒤 공백도 정규화한다.
//
// 빈 문자열은 여기서 처리하지 않는다. value가 비어 있으면 불완전한 모델 출력이므로 rejectionReason의 empty_value로 기록해야 한다. 모델이
// 모른다고 응답한 경우와 합치면 이 오류가 가려진다.
const UNKNOWN_VALUES = new Set(['unknown', '未知', 'n/a', 'null', 'none'])

// vs_known은 '이번 판단과 프로필에 있는 값의 관계'를 의미하며, 슬롯 풀의 relation으로 매핑됩니다. first_time과 same은 슬롯 풀에서
// 동일한 개념입니다(둘 다 한 번 더 확인하는 것으로 간주). 프롬프트 에서 이를 의도적으로 분리하여 질문함으로써 모델이 '프로필에 원래 없던 경우'와 '프로필에
// 있고 일치하는 경우'를 명시적으로 구분하도록 유도합니다. 이는 추상적인 라벨을 예측하게 하는 것보다 정확도가 높습니다.
const VS_KNOWN_TO_RELATION = new Map([
  ['first_time', 'same'],
  ['same', 'same'],
  ['refine', 'refine'],
  ['contradict', 'contradict'],
])

function parseObservations(text) {
  const raw = String(text || '').trim()
  const unfenced = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
  const parsed = JSON.parse(firstJsonObject(unfenced))
  // 두 가지 키 이름을 지원함: answers는 현재 형식, observations는 이전 형식으로, 기존 테스트 및 아직 구형 형식을 사용하는 호출자가 강하게
  // 실패하지 않도록 유지함.
  const rows = Array.isArray(parsed?.answers)
    ? parsed.answers
    : (Array.isArray(parsed?.observations) ? parsed.observations : null)
  if (!rows) throw new Error('observer output has no answers array')
  return rows
    .slice(0, MAX_OBSERVATIONS_PER_RUN)
    .map(item => ({
      field: String(item?.field || '').trim(),
      value: clean(item?.value, MAX_VALUE_CHARS),
      // 구형 형식은 relation을 직접 전달하고, 신형 형식은 vs_known를 전달합니다.
      relation: RELATIONS.has(item?.relation)
        ? item.relation
        : (VS_KNOWN_TO_RELATION.get(String(item?.vs_known || '').trim()) || null),
      quote: cleanQuote(item?.quote, MAX_QUOTE_CHARS),
      basis: clean(item?.basis, MAX_BASIS_CHARS),
    }))
    .filter(item => !UNKNOWN_VALUES.has(item.value.toLowerCase()))
    .flatMap(expandListValues)
}

// 모델이 줄바꿈이나 열거용 쉼표로 여러 문장을 하나의 quote로 합치기도 한다. 문장별로 나눠 각 값을 실제로 뒷받침하는 구절을 선택한다.
//
// 여러 발화를 이어 붙인 quote를 그대로 허용하면 bareText가 줄바꿈을 없애고 사용자 발화도 이어서 비교하므로 quote_not_from_user 검사를
// 통과할 수 있다. 이때 value의 근거가 합쳐진 전체 문자열이 된다. 실제로 “이 async 코드를 봐 주세요”라는 도움 요청이 value="async
// 프로그래밍"의 근거로 인정됐지만, 이 발화만으로 사용자가 async를 다룰 줄 안다고 볼 수 없다.
//
// 첫 번째 섹션만 일괄적으로 가져올 수도 없다: 사용자가 'Rust를 할 줄 안다, Python도 할 줄 안다'라고 말했을 때, Python은 두 번째 섹션을
// 참조해야 한다. 따라서 먼저 사용자 턴에서 이 값을 참조할 수 있는 섹션을 찾는다; 찾을 수 없으면 임의의 사용자 턴 섹션으로 되돌아가고, 이후
// value_not_anchored가 이를 처리한다.
function quoteForValue(value, quote, bareUserText) {
  const segments = String(quote || '')
    .split(/[\n、；;]+/)
    .map(part => part.trim())
    .filter(Boolean)
  if (segments.length <= 1) return quote
  const fromUser = segments.filter(segment => {
    const bare = bareText(segment)
    return bare && bareUserText.includes(bare)
  })
  if (!fromUser.length) return quote
  return fromUser.find(segment => valueAnchoredInQuote(value, segment))
    || fromUser[0]
}

export class ProfileObserver {
  constructor({
    candidatePool,
    conversationSync,
    audit = null,
    llmCall = null,
    logger = console,
    minUserMessages = 4,
    maxTranscriptChars = 6000,
  } = {}) {
    this.candidatePool = candidatePool
    this.conversationSync = conversationSync
    this.audit = audit
    this.llmCall = llmCall
    this.logger = logger
    this.minUserMessages = minUserMessages
    this.maxTranscriptChars = maxTranscriptChars
  }

  enabled() {
    return typeof this.llmCall === 'function' && Boolean(this.candidatePool)
  }

  // 현재 알려진 프로필을 모델에 전달하여 관계 판단하도록 함. LangMem 과의 비교: 기존 프로필도 함께 입력해야 한다. 현재 값을 제공하지 않으면, 모델이
  // '정제'와 '모순'을 구분할 수 없다.
  knownProfile(ownerId) {
    const slots = this.candidatePool.list(ownerId) || []
    const lines = []
    for (const field of Object.keys(PROFILE_FIELDS)) {
      // 【active만 노출】tentative는 아직 확인을 모으는 후보이므로 프로필이 아님 — 이를 알려진 정보로 모델에 전달하면 모델은 동일한 값을 더 이상 예측하지
      // 않으며, confirm이 1에 멈춰서 모으기 어렵다(실제 테스트: 세 번 모두 'Rust 사용'이라고 했지만 네 번째 라운드에서만 모임). 후보를 모델에게 숨기고
      // 사용자가 다시 언급할 때마다 새로운 관찰로 처리해야 세션 간에 확인이 실제로 누적된다. 의미상으로도 맞음: 알려진 프로필 = USER.md로 승격된 것들.
      const values = slots
        .filter(slot => slot.field === field && slot.state === 'active')
        .map(slot => slot.value)
      lines.push(`${field}: ${values.length ? values.join('、') : '（未知）'}`)
    }
    return lines.join('\n')
  }

  // 세션 종료 후크. 의도적으로 debounce를 생략함: 최소 2개 세션을 넘어야 하는 조건을 만족해야 하는데, 데스크톱 사용자는 짧은 시간 내에 여러 세션을 연다.
  // 추출기 방식의 30분 debounce를 적용하면 이 세션 증거를 직접 없애버려서, '여러 세션'이라는 조건 충족이 더 어려워진다. minUserMessages 회차
  // 미달인 세션은 이미 아래 문턱에서 걸러지므로 실제 호출량은 크지 않다.
  maybeRun({ ownerId, sessionId }) {
    if (!this.enabled()) return null
    const safeOwnerId = String(ownerId || '')
    if (!safeOwnerId) return null
    if (typeof this.conversationSync?.pendingRecords !== 'function') return null
    const batch = this.conversationSync.pendingRecords({
      ownerId: safeOwnerId,
      sessionId,
    }, this)
    const userMessages = batch.messages.filter(message => message.role === 'user')
    if (userMessages.length < this.minUserMessages) return null
    // Claim fresh evidence before yielding so repeated close hooks cannot reuse it.
    batch.consume()
    return this.run({
      ownerId: safeOwnerId,
      sessionId,
      messages: batch.messages,
      isCurrent: batch.isCurrent,
    }).catch(error => {
      this.audit?.record({
        op: 'error',
        ownerId: safeOwnerId,
        error: String(error?.message || error),
      })
      this.logger?.warn?.('preference.observe_failed', {
        error: String(error?.message || error),
      })
    })
  }

  async run({ ownerId, sessionId, messages, isCurrent = () => true }) {
    const { lines, userText } = buildTranscript(messages, this.maxTranscriptChars)
    if (!lines.length) return []
    const user = [
      '## 当前已知画像',
      this.knownProfile(ownerId),
      '',
      '## 用户说过的话',
      lines.join('\n'),
    ].join('\n')

    const response = await this.llmCall({ system: OBSERVER_SYSTEM_PROMPT, user })
    if (!isCurrent()) {
      this.audit?.record({ op: 'skip', ownerId, reason: 'stale_observation' })
      return []
    }
    const observations = parseObservations(response)
    if (!observations.length) {
      this.audit?.record({ op: 'skip', ownerId, reason: 'no_observation' })
      return []
    }

    const bareUserText = bareText(userText)
    const accepted = []
    for (const raw of observations) {
      // 연결된 quote를 quoteForValue에서 해당 값을 지지할 수 있는 부분으로 다시 분리한 후, 검증 절차를 진행합니다.
      const observation = {
        ...raw,
        quote: quoteForValue(raw.value, raw.quote, bareUserText),
      }
      const reason = this.rejectionReason(observation, bareUserText)
      if (reason) {
        this.audit?.record({
          op: 'skip',
          ownerId,
          reason,
          detail: { field: observation.field },
        })
        continue
      }
      const slot = this.candidatePool.observe({
        ownerId,
        sessionId,
        field: observation.field,
        value: observation.value,
        relation: observation.relation,
        quote: observation.quote,
        basis: observation.basis,
      })
      // Slot pool도 거부합니다(열거형 외의 값, 이미 기각된 필드). 그것은 오류가 아니라 단순히 회수하는 것입니다.
      if (!slot) {
        this.audit?.record({
          op: 'skip',
          ownerId,
          reason: 'pool_rejected',
          detail: { field: observation.field },
        })
        continue
      }
      accepted.push({ ...observation, confirm: slot.confirm })
    }

    if (accepted.length) {
      this.audit?.record({
        op: 'observe',
        ownerId,
        scope: 'user',
        reason: 'observed',
        detail: accepted.map(item => ({
          field: item.field,
          value: item.value,
          relation: item.relation,
          confirm: item.confirm,
        })),
      })
    }
    this.logger?.debug?.('preference.observe_completed', {
      proposed: observations.length,
      accepted: accepted.length,
    })
    return accepted
  }

  // 반려 사유를 반환합니다. null 이면 통과입니다. 감사 로그에서 모델이 어느 단계에서 불순종했는지 바로 확인할 수 있습니다.
  rejectionReason(observation, bareUserText) {
    const definition = PROFILE_FIELDS[observation.field]
    if (!definition) return 'unknown_field'
    if (!observation.value) return 'empty_value'
    if (!observation.quote) return 'missing_quote'
    if (containsSensitiveContent(`${observation.value}\n${observation.quote}`)) {
      return 'sensitive'
    }
    // 첫 번째: 증거는 반드시 사용자 발언에서 직접 도출되어야 합니다.
    const bareQuote = bareText(observation.quote)
    if (!bareQuote || !bareUserText.includes(bareQuote)) return 'quote_not_from_user'
    // 두 번째: 이 증거로 그 결론을 도출할 수 있는가 (valueAnchoredInQuote 주석을 참조). 상호작용 선호도는 반드시 어시스턴트를 지칭하는 말에서
    // 비롯되어야 하며, 값이 열거형인지 자유 텍스트인지는 관계없다.
    if (INTERACTION_FIELDS.has(observation.field)
      && !POINTS_AT_ASSISTANT.test(observation.quote)) {
      return 'quote_not_about_interaction'
    }
    // 열거형의 영어 레이블은 중국어 원문에 나타나지 않으므로 원문 대조 검사를 적용할 수 없다. 모든 자유 텍스트 필드는 이 검사를 통과해야 한다.
    if (!definition.values) {
      if (!valueAnchoredInQuote(observation.value, observation.quote)) {
        return 'value_not_anchored'
      }
      // 값은 원래 문장 자체입니다 — 모델이 반복하고 있어 특징을 추출하지 못했습니다.
      if (bareText(observation.value) === bareQuote) return 'value_parrots_quote'
    }
    return null
  }
}

export const OBSERVER_MARKERS = {
  OBSERVER_SYSTEM_PROMPT,
  MAX_OBSERVATIONS_PER_RUN,
}
