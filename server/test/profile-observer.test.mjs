import assert from 'node:assert/strict'
import test from 'node:test'
import { PreferenceCandidatePool } from '../src/memory/learning/preference-candidates.mjs'
import { ProfileObserver } from '../src/memory/learning/profile-observer.mjs'
import { ConversationSync } from '../src/conversation/conversation-sync.mjs'

function conversationStub(messages) {
  const sync = new ConversationSync()
  const list = sync.list.bind(sync)
  sync.list = (scope = { ownerId: 'u1', sessionId: 's1' }) => list(scope)
  for (const [index, message] of messages.entries()) {
    sync.record({
      ownerId: 'u1', sessionId: 's1', id: `initial-${index}`,
      source: message.role === 'user' ? 'voice-user' : 'realtime-direct',
      ...message,
    })
  }
  return sync
}

// 사용자 발화 네 번이면 minUserMessages 기준을 정확히 충족한다.
function transcript(userLines, assistantLines = []) {
  const messages = []
  userLines.forEach((content, index) => {
    messages.push({ role: 'user', content })
    if (assistantLines[index]) {
      messages.push({ role: 'assistant', content: assistantLines[index] })
    }
  })
  return messages
}

function harness({
  messages = transcript(['一', '二', '三', '四']),
  reply = '{"observations":[]}',
  auditRecords = [],
} = {}) {
  const clock = Date.parse('2026-08-01T09:00:00Z')
  const pool = new PreferenceCandidatePool({ now: () => clock })
  const calls = []
  const observer = new ProfileObserver({
    candidatePool: pool,
    conversationSync: conversationStub(messages),
    audit: { record(entry) { auditRecords.push(entry) } },
    llmCall: async payload => {
      calls.push(payload)
      return typeof reply === 'function' ? reply(payload) : reply
    },
    logger: { warn() {}, debug() {} },
  })
  return { pool, observer, calls, auditRecords }
}

const reasons = records => records.filter(item => item.op === 'skip').map(item => item.reason)

test('writes an observation into the candidate pool', async () => {
  const { pool, observer } = harness({
    messages: transcript([
      '我在学校教语文',
      '帮我出一份阅读理解练习',
      '这个班的基础比较弱',
      '下周要用',
    ]),
    reply: JSON.stringify({
      observations: [{
        field: 'occupation',
        value: '中学语文老师',
        relation: 'same',
        quote: '我在学校教语文',
      }],
    }),
  })

  const accepted = await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  assert.equal(accepted.length, 1)
  const [slot] = pool.list('u1')
  assert.equal(slot.field, 'occupation')
  assert.equal(slot.value, '中学语文老师')
  assert.equal(slot.confirm, 1)
  assert.equal(slot.evidence[0].quote, '我在学校教语文')
})

// 프롬프트 지시에만 의존하지 않고 모델이 만들어 낸 근거를 검사 단계에서 차단해야 한다.
test('rejects an observation whose quote is not in the user turns', async () => {
  const { pool, observer, auditRecords } = harness({
    messages: transcript(['一', '二', '三', '四']),
    reply: JSON.stringify({
      observations: [{
        field: 'occupation',
        value: '算法工程师',
        relation: 'same',
        quote: '我是做算法的',
      }],
    }),
  })

  const accepted = await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  assert.deepEqual(accepted, [])
  assert.equal(pool.list('u1').length, 0)
  assert.deepEqual(reasons(auditRecords), ['quote_not_from_user'])
})

// 같은 검사로 어시스턴트의 발화를 사용자 선호도로 기록하는 일도 막는다. OpenClaw가 untrusted/system 출처의 후보를 구조적으로 제외하는 방식과 같다.
test('rejects a quote taken from the assistant turns', async () => {
  const { pool, observer, auditRecords } = harness({
    messages: transcript(
      ['帮我看看', '继续', '好的', '就这样'],
      ['我建议你先说结论再展开细节', '好', '好', '好'],
    ),
    reply: JSON.stringify({
      observations: [{
        field: 'response_style',
        value: '先说结论再展开',
        relation: 'same',
        quote: '我建议你先说结论再展开细节',
      }],
    }),
  })

  await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  assert.equal(pool.list('u1').length, 0)
  assert.deepEqual(reasons(auditRecords), ['quote_not_from_user'])
})

// USER.md에 반영된 프로필은 대화 발화가 아닌 instructions에 들어간다. 따라서 quote 검사를 통과할 수 없고, 같은 근거를 새 관찰로 되풀이해
// 확인하는 일을 막는다.
test('cannot re-confirm an already injected profile without fresh user evidence', async () => {
  const { pool, observer, auditRecords } = harness({
    messages: transcript(['今天天气不错', '嗯', '好', '知道了']),
    reply: JSON.stringify({
      observations: [{
        field: 'occupation',
        value: '中学语文老师',
        relation: 'same',
        // 모델이 ‘현재 알려진 프로필’에서 복사한 내용이다. 사용자는 이번 세션에서 이 말을 하지 않았다.
        quote: '职业：中学语文老师',
      }],
    }),
  })
  pool.observe({ ownerId: 'u1', sessionId: 's0', field: 'occupation', value: '中学语文老师' })

  await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  const [slot] = pool.list('u1')
  assert.equal(slot.confirm, 1, '确认次数不能因为它已在画像里就再涨一次')
  assert.deepEqual(reasons(auditRecords), ['quote_not_from_user'])
})

test('tolerates punctuation drift between the quote and the transcript', async () => {
  const { pool, observer } = harness({
    messages: transcript(['你回答简短点，别啰嗦', '二', '三', '四']),
    reply: JSON.stringify({
      observations: [{
        field: 'response_length',
        value: 'brief',
        relation: 'same',
        quote: '回答简短点 别啰嗦',
      }],
    }),
  })

  await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  assert.equal(pool.list('u1')[0].value, 'brief')
})

test('drops unknown fields, empty values and missing quotes', async () => {
  const { pool, observer, auditRecords } = harness({
    messages: transcript(['我在学校教语文', '二', '三', '四']),
    reply: JSON.stringify({
      observations: [
        { field: 'nickname', value: '老张', relation: 'same', quote: '我在学校教语文' },
        { field: 'occupation', value: '', relation: 'same', quote: '我在学校教语文' },
        { field: 'occupation', value: '老师', relation: 'same', quote: '' },
      ],
    }),
  })

  await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  assert.equal(pool.list('u1').length, 0)
  assert.deepEqual(reasons(auditRecords), ['unknown_field', 'empty_value', 'missing_quote'])
})

test('records pool_rejected when the pool refuses the value', async () => {
  const { pool, observer, auditRecords } = harness({
    messages: transcript(['说短点', '二', '三', '四']),
    reply: JSON.stringify({
      observations: [{
        // 열거형에 없는 값은 모델의 분류 실패이므로 후보 슬롯에서 거절한다.
        field: 'response_length',
        value: '短一些',
        relation: 'same',
        quote: '说短点',
      }],
    }),
  })

  await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  assert.equal(pool.list('u1').length, 0)
  assert.deepEqual(reasons(auditRecords), ['pool_rejected'])
})

test('never stores sensitive content', async () => {
  const { pool, observer, auditRecords } = harness({
    messages: transcript(['我的密码是 hunter2333', '二', '三', '四']),
    reply: JSON.stringify({
      observations: [{
        field: 'special_skills',
        value: '密码 hunter2333',
        relation: 'same',
        quote: '我的密码是 hunter2333',
      }],
    }),
  })

  await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  assert.equal(pool.list('u1').length, 0)
  assert.deepEqual(reasons(auditRecords), ['sensitive'])
})

test('passes the relation through to the pool', async () => {
  const { pool, observer } = harness({
    messages: transcript(['我教的是高中语文', '二', '三', '四']),
    reply: JSON.stringify({
      observations: [{
        field: 'occupation',
        value: '高中语文老师',
        relation: 'refine',
        quote: '我教的是高中语文',
      }],
    }),
  })
  pool.observe({ ownerId: 'u1', sessionId: 's0', field: 'occupation', value: '老师' })

  await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  const slots = pool.list('u1')
  assert.equal(slots.length, 1, 'refine 必须就地更新，不能产生第二个槽位')
  assert.equal(slots[0].value, '高中语文老师')
  assert.equal(slots[0].confirm, 2, 'refine 要保留已攒的确认次数')
})

// 모델이 기존 값을 구체화한 것인지 기존 값과 모순되는지 구분하도록 현재 값도 전달한다. LangMem이 existing을 함께 전달하는 방식과 같다.
test('includes the known profile but never the assistant turns', async () => {
  const { pool, observer, calls } = harness({
    messages: transcript(['我教语文', '二', '三', '四'], ['要不要我列个提纲']),
  })
  pool.observe({ ownerId: 'u1', sessionId: 's0', field: 'occupation', value: '老师' })
  // 정식 반영된 값만 알려진 프로필에 포함되므로 먼저 active 상태로 바꾼다.
  pool.markPromoted('u1', 'occupation')

  await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  const [{ system, user }] = calls
  assert.match(user, /## 当前已知画像/)
  assert.match(user, /occupation: 老师/)
  assert.match(user, /response_length: （未知）/)
  assert.match(user, /用户: 我教语文/)
  // 어시스턴트의 말을 보고 사용자 선호도를 역추론하지 않도록 어시스턴트 발화는 전달하지 않는다. 문맥 없이 ‘너무 길어’라고만 한 경우에는 unknown으로 답하는
  // 것이 맞다.
  assert.doesNotMatch(user, /助手:/, '助手轮不得进入观察器的输入')
  assert.doesNotMatch(user, /要不要我列个提纲/)
  assert.match(system, /答不出来就填 unknown/)
})

test('hides tentative slots from the prompt so confirmations can accumulate', async () => {
  // 아직 확인 중인 후보를 ‘알려진 프로필’로 모델에 보여 주면 모델이 같은 값을 다시 보고하지 않아 confirm이 1에 머문다. 기준 2를 채울 수 없어 오류 없이
  // 반영이 멈춘다. 실제로 세 세션 모두에서 ‘Rust를 쓴다’고 해도 네 차례 실험 중 한 번만 조건을 충족했고, 후보를 숨긴 뒤에는 세 번 충족했다.
  const { pool, observer, calls } = harness({
    messages: transcript(['我平时写 Rust', '二', '三', '四']),
  })
  pool.observe({ ownerId: 'u1', sessionId: 's0', field: 'special_skills', value: 'Rust' })
  assert.equal(pool.list('u1')[0].state, 'tentative')

  await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  const [{ user }] = calls
  // 대화록에도 이미 ‘나는 평소 Rust를 쓴다’라는 문장이 있으므로 프로필 구간만 검사해야 기록 여부를 구분할 수 있다.
  const snapshot = user.split('##').find(part => part.startsWith(' 当前已知画像'))
  assert.doesNotMatch(snapshot, /Rust/, 'tentative 候选不得出现在已知画像里')
  assert.match(user, /special_skills: （未知）/)
})

test('rejects a conclusion that cannot be anchored in its own quote', async () => {
  // quote를 글자 단위로 대조해도 사용자가 실제로 한 말이라는 점만 보장한다. 유효한 quote가 있어도 결론을 뒷받침하지 못한 경우가 실제 네 세션 중 세
  // 번이었다. 결론을 구성하는 표현을 원문에서 찾을 수 있는지 검사한다. 이 검사에 도달하도록 occupation을 사용한다. response_*를 쓰면 어시스턴트에게
  // 한 말인지 검사하는 단계에서 quote_not_about_interaction으로 먼저 끝난다.
  const { pool, observer, auditRecords } = harness({
    messages: transcript(['所有权那块我不太确定', '二', '三', '四']),
    reply: JSON.stringify({
      observations: [{
        field: 'occupation',
        value: '程序员',
        relation: 'same',
        quote: '所有权那块我不太确定',
      }],
    }),
  })

  await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  assert.equal(pool.list('u1').length, 0)
  assert.deepEqual(reasons(auditRecords), ['value_not_anchored'])
})

test('accepts a conclusion whose wording is anchored in the quote', async () => {
  const { pool, observer } = harness({
    messages: transcript(['我在市一中教高中语文', '二', '三', '四']),
    reply: JSON.stringify({
      observations: [{
        field: 'occupation',
        // 원문에 ‘고등학교 국어’가 있으므로 근거가 있는 바꾸어쓰기다.
        value: '高中语文老师',
        relation: 'same',
        quote: '我在市一中教高中语文',
      }],
    }),
  })

  await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  assert.deepEqual(pool.list('u1').map(slot => slot.value), ['高中语文老师'])
})

test('rejects a value that merely parrots the quote', async () => {
  // 여기서도 occupation을 사용해 어시스턴트에게 한 말인지 확인하는 선행 검사를 건너뛴다.
  const { pool, observer, auditRecords } = harness({
    messages: transcript(['我在市一中教高中语文', '二', '三', '四']),
    reply: JSON.stringify({
      observations: [{
        field: 'occupation',
        // 값은 원래 문장 자체입니다 — 모델이 반복하고 있어 특징을 추출하지 못했습니다.
        value: '我在市一中教高中语文',
        relation: 'same',
        quote: '我在市一中教高中语文',
      }],
    }),
  })

  await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  assert.equal(pool.list('u1').length, 0)
  assert.deepEqual(reasons(auditRecords), ['value_parrots_quote'])
})

test('rejects an interaction preference inferred from talk about content', async () => {
  // ‘지문이 너무 길지 않게’는 문제의 길이에 관한 말이다. 열거형의 값은 영어 레이블이어서 원문과 직접 대조하기 어려우므로, 해당 발화가 어시스턴트의 응답 방식을
  // 가리키는지 검사한다.
  const { pool, observer, auditRecords } = harness({
    messages: transcript(['题干别太长，学生读着累', '二', '三', '四']),
    reply: JSON.stringify({
      observations: [{
        field: 'response_length',
        value: 'brief',
        relation: 'same',
        quote: '题干别太长，学生读着累',
      }],
    }),
  })

  await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  assert.equal(pool.list('u1').length, 0)
  assert.deepEqual(reasons(auditRecords), ['quote_not_about_interaction'])
})

test('accepts an imperative interaction directive without a second person', async () => {
  // 실제 지시에는 주어 ‘너’를 생략한 명령문이 많다. ‘말하기’, ‘답하기’처럼 긴 단어만 일치시켰을 때는 이들을 놓쳐 실제 17개 사례 중 13개만 맞혔다.
  const { pool, observer } = harness({
    messages: transcript(['长话短说，别绕弯子', '二', '三', '四']),
    reply: JSON.stringify({
      observations: [{
        field: 'response_length',
        value: 'brief',
        relation: 'same',
        quote: '长话短说，别绕弯子',
      }],
    }),
  })

  await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  assert.deepEqual(pool.list('u1').map(slot => slot.value), ['brief'])
})

test('splits a merged list value so each item is anchored on its own', async () => {
  // 목록 필드의 슬롯 키는 field::value다. ‘Rust, Python’을 합친 채로 저장하면 ‘Rust’와 별도 슬롯이 되어 어느 쪽도 충분한 confirm을
  // 쌓지 못한다. 항목을 나눠 각각 원문과 대조하면 현재 세션에서 언급하지 않은 값도 걸러진다.
  const { pool, observer } = harness({
    messages: transcript(['我平时主要写 Rust 和一点 Python', '二', '三', '四']),
    reply: JSON.stringify({
      observations: [{
        field: 'special_skills',
        value: 'Rust、Python、Haskell',
        relation: 'same',
        quote: '我平时主要写 Rust 和一点 Python',
      }],
    }),
  })

  await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  // 원문에 Haskell이 없으므로 앞의 두 항목만 반영한다.
  assert.deepEqual(pool.list('u1').map(slot => slot.value), ['Rust', 'Python'])
})

// 질문과 답변 형식에서 unknown, basis, vs_known을 확인한다.

test('answers 形态：unknown 字段被静默丢弃，不记 skip', async () => {
  // 세션마다 네 필드 중 절반 가까이가 unknown이다. 이들을 모두 skip으로 감사 로그에 남기면 empty_value나 quote 불일치 같은 실제 이상을 찾기
  // 어렵다.
  const { pool, observer, auditRecords } = harness({
    messages: transcript(['我在市一中教高中语文', '二', '三', '四']),
    reply: JSON.stringify({
      answers: [
        { field: 'occupation', value: '高中语文老师', quote: '我在市一中教高中语文', basis: '用户自述在中学教语文', vs_known: 'first_time' },
        { field: 'special_skills', value: 'unknown', quote: '', basis: '', vs_known: '' },
        { field: 'response_length', value: 'unknown', quote: '', basis: '', vs_known: '' },
        { field: 'response_style', value: 'Unknown', quote: '', basis: '', vs_known: '' },
      ],
    }),
  })

  await observer.run({ ownerId: 'u1', sessionId: 's1', messages: observer.conversationSync.list() })
  assert.deepEqual(pool.list('u1').map(slot => slot.value), ['高中语文老师'])
  // observed 한 건만 기록하고 unknown 세 건은 기록하지 않는다.
  assert.deepEqual(auditRecords.map(event => event.op), ['observe'])
})

test('answers 形态：空 value 仍然记 empty_value，不当作 unknown', async () => {
  // 빈 문자열은 모델의 출력이 불완전한 오류다. 모델이 모른다고 명시한 응답과 합치면 오류를 놓친다.
  const { pool, observer, auditRecords } = harness({
    messages: transcript(['我在市一中教高中语文', '二', '三', '四']),
    reply: JSON.stringify({
      answers: [{ field: 'occupation', value: '', quote: '我在市一中教高中语文', basis: 'x', vs_known: 'first_time' }],
    }),
  })

  await observer.run({ ownerId: 'u1', sessionId: 's1', messages: observer.conversationSync.list() })
  assert.equal(pool.list('u1').length, 0)
  assert.deepEqual(reasons(auditRecords), ['empty_value'])
})

test('basis 落进证据，供日后解释这条画像的来历', async () => {
  const { pool, observer } = harness({
    messages: transcript(['我平时主要写 Rust', '二', '三', '四']),
    reply: JSON.stringify({
      answers: [{
        field: 'special_skills',
        value: 'Rust',
        quote: '我平时主要写 Rust',
        basis: '用户说自己平时主要用它，属于已掌握而非正在学',
        vs_known: 'first_time',
      }],
    }),
  })

  await observer.run({ ownerId: 'u1', sessionId: 's1', messages: observer.conversationSync.list() })
  const [slot] = pool.list('u1')
  assert.equal(slot.evidence.length, 1)
  assert.equal(slot.evidence[0].quote, '我平时主要写 Rust')
  assert.match(slot.evidence[0].basis, /已掌握/)
})

test('basis 超长被截断而不是整条丢弃', async () => {
  const { pool, observer } = harness({
    messages: transcript(['我平时主要写 Rust', '二', '三', '四']),
    reply: JSON.stringify({
      answers: [{
        field: 'special_skills',
        value: 'Rust',
        quote: '我平时主要写 Rust',
        basis: '啊'.repeat(300),
        vs_known: 'first_time',
      }],
    }),
  })

  await observer.run({ ownerId: 'u1', sessionId: 's1', messages: observer.conversationSync.list() })
  const [slot] = pool.list('u1')
  assert.equal([...slot.evidence[0].basis].length, 80)
})

test('缺 basis 也照样收下 —— 判据是加分项不是准入条件', async () => {
  const { pool, observer } = harness({
    messages: transcript(['我平时主要写 Rust', '二', '三', '四']),
    reply: JSON.stringify({
      answers: [{ field: 'special_skills', value: 'Rust', quote: '我平时主要写 Rust', vs_known: 'first_time' }],
    }),
  })

  await observer.run({ ownerId: 'u1', sessionId: 's1', messages: observer.conversationSync.list() })
  assert.deepEqual(pool.list('u1').map(slot => slot.value), ['Rust'])
  assert.equal(pool.list('u1')[0].evidence[0].basis, '')
})

test('vs_known 映射到槽位关系：first_time 与 same 都算又一次确认', async () => {
  const { pool, observer } = harness({
    messages: transcript(['我平时主要写 Rust', '二', '三', '四']),
    reply: JSON.stringify({
      answers: [{ field: 'special_skills', value: 'Rust', quote: '我平时主要写 Rust', basis: 'x', vs_known: 'same' }],
    }),
  })
  pool.observe({ ownerId: 'u1', sessionId: 's0', field: 'special_skills', value: 'Rust' })

  await observer.run({ ownerId: 'u1', sessionId: 's1', messages: observer.conversationSync.list() })
  const [slot] = pool.list('u1')
  assert.equal(slot.confirm, 2, 'same 应当把确认次数推到 2')
  assert.equal(new Set(slot.sessions).size, 2)
})

test('vs_known=refine 换值但保住确认次数', async () => {
  const { pool, observer } = harness({
    messages: transcript(['我在市一中教高中语文', '二', '三', '四']),
    reply: JSON.stringify({
      answers: [{ field: 'occupation', value: '高中语文老师', quote: '我在市一中教高中语文', basis: 'x', vs_known: 'refine' }],
    }),
  })
  pool.observe({ ownerId: 'u1', sessionId: 's0', field: 'occupation', value: '老师' })

  await observer.run({ ownerId: 'u1', sessionId: 's1', messages: observer.conversationSync.list() })
  const [slot] = pool.list('u1')
  assert.equal(slot.value, '高中语文老师')
  assert.equal(slot.confirm, 2)
})

test('vs_known=contradict 换值并把确认次数打回 1', async () => {
  const { pool, observer } = harness({
    messages: transcript(['我现在转行做程序员了', '二', '三', '四']),
    reply: JSON.stringify({
      answers: [{ field: 'occupation', value: '程序员', quote: '我现在转行做程序员了', basis: 'x', vs_known: 'contradict' }],
    }),
  })
  pool.observe({ ownerId: 'u1', sessionId: 's0', field: 'occupation', value: '老师' })
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'occupation', value: '老师' })
  pool.markPromoted('u1', 'occupation')

  await observer.run({ ownerId: 'u1', sessionId: 's2', messages: observer.conversationSync.list() })
  const [slot] = pool.list('u1')
  assert.equal(slot.value, '程序员')
  assert.equal(slot.confirm, 1, '矛盾等于重新开始')
  assert.equal(slot.state, 'tentative', '已生效的值遇到矛盾要退回待确认')
})

test('vs_known 写了不认识的词时按值本身推断关系', async () => {
  const { pool, observer } = harness({
    messages: transcript(['我现在做程序员', '二', '三', '四']),
    reply: JSON.stringify({
      answers: [{ field: 'occupation', value: '程序员', quote: '我现在做程序员', basis: 'x', vs_known: '换工作了' }],
    }),
  })
  pool.observe({ ownerId: 'u1', sessionId: 's0', field: 'occupation', value: '老师' })

  await observer.run({ ownerId: 'u1', sessionId: 's1', messages: observer.conversationSync.list() })
  const [slot] = pool.list('u1')
  // relation을 해석하지 못하면 슬롯에서 값의 변경을 기존 값과의 모순으로 처리한다.
  assert.equal(slot.value, '程序员')
  assert.equal(slot.confirm, 1)
})

test('answers 与 observations 两种键名都能解析', async () => {
  // 예전 형식을 사용하는 호출자가 오류 없이 계속 동작하도록 이전 키 이름도 지원한다.
  const { pool, observer } = harness({
    messages: transcript(['我平时主要写 Rust', '二', '三', '四']),
    reply: JSON.stringify({
      observations: [{ field: 'special_skills', value: 'Rust', relation: 'same', quote: '我平时主要写 Rust' }],
    }),
  })

  await observer.run({ ownerId: 'u1', sessionId: 's1', messages: observer.conversationSync.list() })
  assert.deepEqual(pool.list('u1').map(slot => slot.value), ['Rust'])
})

test('两种键名都没有时报错，且不会打断会话关闭', async () => {
  const { pool, observer, auditRecords } = harness({
    messages: transcript(['我平时主要写 Rust', '二', '三', '四']),
    reply: JSON.stringify({ result: 'ok' }),
  })

  await observer.maybeRun({ ownerId: 'u1', sessionId: 's1' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pool.list('u1').length, 0)
  assert.equal(auditRecords.at(-1).op, 'error')
})

test('response_style 也要过「指向助手」这道门，尽管它是自由文本', async () => {
  // 처음에는 값의 형태가 열거형인지 자유 입력인지에 따라 분기해 response_style이 이 검사를 건너뛰었다. 실제로 ‘학생이 읽기 힘드니 지문이 너무 길지 않게
  // 해 줘’라는 문제 작성 요청이 response_style의 ‘지문과 선택지를 간결하게’로 기록됐다. 두 response_* 필드는 같은 종류의 선호도이므로 동일하게
  // 검사한다.
  const { pool, observer, auditRecords } = harness({
    messages: transcript(['题干别太长，学生读着累', '选项也精简一些', '三', '四']),
    reply: JSON.stringify({
      answers: [{
        field: 'response_style',
        // 원문에 ‘문제 지문’, ‘선택지’, ‘간결하게’가 모두 있어 근거 검사를 통과하도록 했다. 사용자의 말을 그대로 반복한 사례도 아니다.
        value: '题干和选项精简，避免冗长',
        quote: '题干别太长，学生读着累',
        basis: '用户要求精简',
        vs_known: 'first_time',
      }],
    }),
  })

  await observer.run({ ownerId: 'u1', sessionId: 's1', messages: observer.conversationSync.list() })
  assert.equal(pool.list('u1').length, 0)
  assert.deepEqual(reasons(auditRecords), ['quote_not_about_interaction'])
})

test('response_style 由指向助手的话产生时照常收下', async () => {
  const { pool, observer } = harness({
    messages: transcript(['你回答的时候先说结论', '再展开细节', '三', '四']),
    reply: JSON.stringify({
      answers: [{
        field: 'response_style',
        value: '先说结论再展开',
        quote: '你回答的时候先说结论',
        basis: '用户直接要求助手先给结论',
        vs_known: 'first_time',
      }],
    }),
  })

  await observer.run({ ownerId: 'u1', sessionId: 's1', messages: observer.conversationSync.list() })
  assert.deepEqual(pool.list('u1').map(slot => slot.value), ['先说结论再展开'])
})

test('事实类字段不受「指向助手」约束', async () => {
  // occupation과 special_skills는 사용자가 자신에 대해 설명하는 필드이므로 어시스턴트를 향한 요청일 필요가 없다.
  const { pool, observer } = harness({
    messages: transcript(['我在市一中教高中语文', '二', '三', '四']),
    reply: JSON.stringify({
      answers: [{
        field: 'occupation',
        value: '高中语文老师',
        quote: '我在市一中教高中语文',
        basis: '用户自述任教科目',
        vs_known: 'first_time',
      }],
    }),
  })

  await observer.run({ ownerId: 'u1', sessionId: 's1', messages: observer.conversationSync.list() })
  assert.deepEqual(pool.list('u1').map(slot => slot.value), ['高中语文老师'])
})

test('splits a quote the model stitched from several turns', async () => {
  // 모델이 여러 발화를 하나의 quote로 이어 붙이면 원문 대조에 실패해 관찰 전체를 잃을 수 있다. 실제 세 세션 중 첫 세션에서 이런 이유로 관찰이 한 건도 남지
  // 않아 여러 세션에 걸친 확인이 불가능했다. 인용문을 나눠 값마다 대응하는 근거 구절을 찾는다.
  const { pool, observer } = harness({
    messages: transcript([
      '我平时主要写 Rust',
      '帮我看看这段 async 代码',
      '所有权那块我不太确定',
      '四',
    ]),
    reply: JSON.stringify({
      answers: [{
        field: 'special_skills',
        value: 'Rust、async 编程、所有权机制',
        quote: '我平时主要写 Rust\n帮我看看这段 async 代码\n所有权那块我不太确定',
        basis: 'x',
        vs_known: 'first_time',
      }],
    }),
  })

  await observer.run({ ownerId: 'u1', sessionId: 's1', messages: observer.conversationSync.list() })
  const slots = pool.list('u1')
  // 이제 여러 발화를 이어 붙인 quote 때문에 관찰 전체가 무효가 되지 않는다. Rust에는 사용자가 직접 설명한 구절이 근거로 연결된다.
  const rust = slots.find(slot => slot.value === 'Rust')
  assert.ok(rust, '拼接的 quote 不该让整条观察作废')
  assert.equal(rust.evidence[0].quote, '我平时主要写 Rust', '应当拆回自述那一段')

  // 근거 검사는 원문에 같은 표현이 있는지만 확인하므로 ‘이 async 코드를 봐 줘’라는 요청도 ‘async 프로그래밍’ 능력의 근거로 통과한다. 이를 구분하려고
  // basis의 추론 표현 검사(3/4), quote의 자기 서술 문형 검사(4/6), 도움 요청 제외(5/6)를 시도했지만 모두 기존 방식보다 성적이 낮았다.
  // special_skills는 다소 부정확한 능력 하나를 추가하는 것보다 실제 능력을 놓치는 비용을 더 크게 본다.
  const asyncSlot = slots.find(slot => slot.value === 'async 编程')
  if (asyncSlot) {
    assert.equal(asyncSlot.evidence[0].quote, '帮我看看这段 async 代码')
  }
})

test('leaves a single-sentence quote untouched', async () => {
  const { pool, observer } = harness({
    messages: transcript(['我平时主要写 Rust', '二', '三', '四']),
    reply: JSON.stringify({
      answers: [{
        field: 'special_skills',
        value: 'Rust',
        quote: '我平时主要写 Rust',
        basis: 'x',
        vs_known: 'first_time',
      }],
    }),
  })

  await observer.run({ ownerId: 'u1', sessionId: 's1', messages: observer.conversationSync.list() })
  const [slot] = pool.list('u1')
  assert.equal(slot.evidence[0].quote, '我平时主要写 Rust', '单句 quote 不该被改动')
})

test('skips a session with too few user turns', () => {
  const { observer, calls } = harness({ messages: transcript(['一', '二', '三']) })
  assert.equal(observer.maybeRun({ ownerId: 'u1', sessionId: 's1' }), null)
  assert.equal(calls.length, 0)
})

test('restored conversation history never starts a new profile observation', () => {
  const { observer, calls, pool } = harness({ messages: [] })
  observer.conversationSync.restore({
    ownerId: 'u1', sessionId: 's1',
    messages: transcript(['我平时写 Rust', '历史二', '历史三', '历史四'])
      .map((message, index) => ({ ...message, id: `restored-${index}`, source: 'voice-user' })),
  })

  assert.equal(observer.conversationSync.list().length, 4)
  assert.equal(observer.maybeRun({ ownerId: 'u1', sessionId: 's1' }), null)
  assert.equal(calls.length, 0)
  assert.deepEqual(pool.list('u1'), [])
})

test('repeated session close consumes a fresh batch once without increasing confirmations', async () => {
  const { observer, calls, pool } = harness({
    messages: transcript(['我平时写 Rust', '二', '三', '四']),
    reply: JSON.stringify({ observations: [{
      field: 'special_skills', value: 'Rust', relation: 'same', quote: '我平时写 Rust',
    }] }),
  })

  const pending = observer.maybeRun({ ownerId: 'u1', sessionId: 's1' })
  assert.equal(observer.maybeRun({ ownerId: 'u1', sessionId: 's1' }), null,
    'the batch must be consumed before the asynchronous observation completes')
  await pending
  assert.equal(observer.maybeRun({ ownerId: 'u1', sessionId: 's1' }), null)

  assert.equal(calls.length, 1)
  assert.equal(pool.list('u1')[0].confirm, 1)
})

test('new observations exclude both restored history and previously consumed records', async () => {
  const { observer, calls } = harness({
    messages: transcript(['旧记录一', '旧记录二', '旧记录三', '旧记录四']),
  })
  observer.conversationSync.restore({
    ownerId: 'u1', sessionId: 's1',
    messages: [{ id: 'restored', source: 'voice-user', role: 'user', content: '恢复的旧对话' }],
  })
  await observer.maybeRun({ ownerId: 'u1', sessionId: 's1' })
  for (let index = 1; index <= 4; index += 1) {
    observer.conversationSync.record({
      ownerId: 'u1', sessionId: 's1', id: `new-${index}`,
      source: 'voice-user', role: 'user', content: `新记录${index}`,
    })
  }

  await observer.maybeRun({ ownerId: 'u1', sessionId: 's1' })

  assert.equal(calls.length, 2)
  assert.doesNotMatch(calls[0].user, /恢复的旧对话/)
  assert.doesNotMatch(calls[1].user, /旧记录|恢复的旧对话/)
  for (let index = 1; index <= 4; index += 1) assert.match(calls[1].user, new RegExp(`新记录${index}`))
})

test('discarding recorded evidence invalidates an in-flight observation before it writes candidates', async () => {
  let finish
  const { observer, calls, pool, auditRecords } = harness({
    messages: transcript(['我平时写 Rust', '二', '三', '四']),
    reply: () => new Promise(resolve => { finish = resolve }),
  })
  const pending = observer.maybeRun({ ownerId: 'u1', sessionId: 's1' })
  assert.equal(calls.length, 1)

  observer.conversationSync.discardRecorded('u1')
  finish(JSON.stringify({ observations: [{
    field: 'special_skills', value: 'Rust', relation: 'same', quote: '我平时写 Rust',
  }] }))

  assert.deepEqual(await pending, [])
  assert.deepEqual(pool.list('u1'), [])
  assert.deepEqual(reasons(auditRecords), ['stale_observation'])
  assert.equal(observer.maybeRun({ ownerId: 'u1', sessionId: 's1' }), null)
  assert.equal(observer.conversationSync.list().length, 4, 'invalidation must leave visible history intact')
})

test('fresh user turns accumulate below the threshold without consuming or reusing older batches', async () => {
  const { observer, calls } = harness({ messages: transcript(['新一', '新二', '新三']) })
  const scope = { ownerId: 'u1', sessionId: 's1' }
  assert.equal(observer.maybeRun(scope), null)
  observer.conversationSync.record({
    ...scope, id: 'assistant', role: 'assistant', source: 'realtime-direct', content: '助手不能凑用户轮数',
  })
  assert.equal(observer.maybeRun(scope), null)
  observer.conversationSync.record({
    ...scope, id: 'fourth', role: 'user', source: 'voice-user', content: '新四',
  })
  await observer.maybeRun(scope)
  assert.equal(calls.length, 1)
  for (const content of ['新一', '新二', '新三', '新四']) assert.match(calls[0].user, new RegExp(content))
  for (let index = 1; index <= 3; index += 1) {
    observer.conversationSync.record({
      ...scope, id: `next-${index}`, role: 'user', source: 'voice-user', content: `下一批${index}`,
    })
  }
  assert.equal(observer.maybeRun(scope), null, 'already consumed user turns must not satisfy the next threshold')
  assert.equal(calls.length, 1)
  observer.conversationSync.record({
    ...scope, id: 'next-4', role: 'user', source: 'voice-user', content: '下一批4',
  })
  await observer.maybeRun(scope)
  assert.equal(calls.length, 2)
  assert.doesNotMatch(calls[1].user, /新一|新二|新三|新四/)
})

test('fails closed when a conversation adapter cannot distinguish fresh evidence from history', () => {
  const { observer, calls } = harness()
  observer.conversationSync = { list() { assert.fail('must not fall back to all historical messages') } }

  assert.equal(observer.maybeRun({ ownerId: 'u1', sessionId: 's1' }), null)
  assert.equal(calls.length, 0)
})

test('stays disabled without an llm call or a pool', () => {
  const bare = new ProfileObserver({})
  assert.equal(bare.enabled(), false)
  assert.equal(bare.maybeRun({ ownerId: 'u1', sessionId: 's1' }), null)
})

test('swallows a malformed model reply and records the error', async () => {
  const auditRecords = []
  const { pool, observer } = harness({
    reply: '这不是 JSON',
    auditRecords,
  })
  await observer.maybeRun({ ownerId: 'u1', sessionId: 's1' })
  assert.equal(pool.list('u1').length, 0)
  assert.equal(auditRecords.some(entry => entry.op === 'error'), true)
})

test('tolerates a fenced json reply', async () => {
  const { pool, observer } = harness({
    messages: transcript(['我在学校教语文', '二', '三', '四']),
    reply: '```json\n{"observations":[{"field":"occupation","value":"语文老师","relation":"same","quote":"我在学校教语文"}]}\n```',
  })
  await observer.maybeRun({ ownerId: 'u1', sessionId: 's1' })
  assert.equal(pool.list('u1')[0].value, '语文老师')
})

test('caps how many observations one run can accept', async () => {
  const { observer } = harness({
    messages: transcript(['我懂一二三四五六七', '二', '三', '四']),
    reply: JSON.stringify({
      observations: ['一', '二', '三', '四', '五', '六', '七'].map(value => ({
        field: 'special_skills',
        value,
        relation: 'same',
        quote: '我懂一二三四五六七',
      })),
    }),
  })
  const accepted = await observer.run({
    ownerId: 'u1',
    sessionId: 's1',
    messages: observer.conversationSync.list(),
  })
  assert.equal(accepted.length, 5)
})

test('records an observe audit entry with the accepted detail', async () => {
  const auditRecords = []
  const { observer } = harness({
    messages: transcript(['我在学校教语文', '二', '三', '四']),
    reply: JSON.stringify({
      observations: [{
        field: 'occupation',
        value: '语文老师',
        relation: 'same',
        quote: '我在学校教语文',
      }],
    }),
    auditRecords,
  })
  await observer.maybeRun({ ownerId: 'u1', sessionId: 's1' })

  const entry = auditRecords.find(item => item.op === 'observe')
  assert.ok(entry)
  assert.equal(entry.scope, 'user')
  assert.deepEqual(entry.detail, [{
    field: 'occupation',
    value: '语文老师',
    relation: 'same',
    confirm: 1,
  }])
})

test('records a skip when the model finds nothing', async () => {
  const auditRecords = []
  const { observer } = harness({ auditRecords })
  await observer.maybeRun({ ownerId: 'u1', sessionId: 's1' })
  assert.equal(
    auditRecords.some(entry => entry.op === 'skip' && entry.reason === 'no_observation'),
    true,
  )
})
