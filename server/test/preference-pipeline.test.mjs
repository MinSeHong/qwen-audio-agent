// 사용자 선호도를 자동으로 갱신하는 전체 과정을 검증하는 통합 테스트다.
//
// 각 모듈 내부의 분기는 단위 테스트에서 다룬다. 여기서는 실제 파일을 이용해 관찰기의 출력 필드가 후보 슬롯의 입력과 맞는지, 다음 프로세스가 저장된 데이터를
// 복원하는지, 확정된 항목을 USER.md에 기록하는지 확인한다.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PreferenceCandidateStore } from '../src/memory/learning/preference-candidate-store.mjs'
import { PreferenceCandidatePool } from '../src/memory/learning/preference-candidates.mjs'
import { PreferencePromoter } from '../src/memory/learning/preference-promoter.mjs'
import { ProfileObserver } from '../src/memory/learning/profile-observer.mjs'
import { MarkdownContextStore } from '../src/memory/providers/markdown/context-store.mjs'
import { MarkdownMemoryProvider } from '../src/memory/providers/markdown/provider.mjs'
import { ConversationSync } from '../src/conversation/conversation-sync.mjs'

const OWNER = 'user_personal'

// minUserMessages를 충족하는 세션에 어시스턴트 발화도 포함한다. 관찰기는 전체 맥락을 읽되, quote는 사용자 발화에서만 검증한다.
function transcript(userLines) {
  return userLines.flatMap(content => [
    { role: 'user', content },
    { role: 'assistant', content: '好的，我记住了。' },
  ])
}

function recordedConversation(messages, sessionId) {
  const sync = new ConversationSync()
  for (const [index, message] of messages.entries()) {
    sync.record({
      ownerId: OWNER, sessionId, id: `${sessionId}-${index}`,
      source: message.role === 'user' ? 'voice-user' : 'realtime-direct',
      ...message,
    })
  }
  return sync
}

// 호출할 때마다 모든 모듈을 다시 구성해 프로세스 재시작을 재현한다. 호출 간에 공유되는 것은 디스크에 저장된 파일뿐이다. messages에는 재시작 후 현재
// 세션에서 새로 나눈 대화가 들어간다.
function boot(directory, { messages, reply, sessionId = 's_a' }) {
  const userStore = new MarkdownContextStore({
    filePath: join(directory, 'USER.md'),
    scope: 'user',
    personalOwnerId: OWNER,
    maxChars: 6000,
    template: '# USER',
    onWarning: () => {},
  })
  const memoryService = new MarkdownMemoryProvider({
    userStore,
    memoryStore: new MarkdownContextStore({
      filePath: join(directory, 'MEMORY.md'),
      scope: 'memory',
      personalOwnerId: OWNER,
      maxChars: 8000,
      template: '# MEMORY',
      onWarning: () => {},
    }),
  })
  const pool = new PreferenceCandidatePool({
    store: new PreferenceCandidateStore({
      filePath: join(directory, 'candidates.json'),
      onWarning: () => {},
    }),
  })
  const audit = []
  const observer = new ProfileObserver({
    candidatePool: pool,
    conversationSync: recordedConversation(messages, sessionId),
    audit: { record: entry => audit.push(entry) },
    llmCall: async () => reply,
    logger: { warn() {}, debug() {} },
  })
  const promoter = new PreferencePromoter({
    memoryService,
    candidatePool: pool,
    audit: { record: entry => audit.push(entry) },
    logger: { warn() {} },
  })
  return { memoryService, pool, observer, promoter, audit }
}

const OCCUPATION_REPLY = JSON.stringify({
  observations: [
    {
      field: 'occupation',
      value: '中学语文老师',
      relation: 'same',
      quote: '我在学校教语文',
    },
  ],
})

test('observation accumulates across a restart and only then reaches USER.md', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qwaudio-pipeline-'))
  try {
    const messages = transcript([
      '我在学校教语文，最近在备课',
      '帮我想几个作文题目',
      '再具体一点',
      '这个方向可以',
    ])

    // 첫 번째 세션에서는 confirm=1이므로 아직 정식 프로필에 반영할 수 없다.
    const first = boot(directory, { messages, reply: OCCUPATION_REPLY })
    const accepted = await first.observer.maybeRun({ ownerId: OWNER, sessionId: 's_a' })
    assert.equal(accepted.length, 1, '观察器应当收下这条画像信号')
    assert.equal(accepted[0].confirm, 1)
    assert.deepEqual(first.pool.promotable(OWNER), [], '单场证据不得晋升')
    assert.deepEqual(await first.promoter.run({ ownerId: OWNER }), [])

    // 재시작한 뒤 새 객체가 이전 근거를 복원할 수 있는 곳은 candidates.json뿐이다.
    const second = boot(directory, { messages, reply: OCCUPATION_REPLY, sessionId: 's_b' })
    const restored = second.pool.list(OWNER)
    assert.equal(restored.length, 1, '槽位必须穿越重启存活')
    assert.equal(restored[0].confirm, 1)
    assert.equal(restored[0].value, '中学语文老师')

    // 두 번째 세션에서 여러 세션에 걸친 확인 요건을 충족하므로 USER.md에 기록해야 한다.
    const again = await second.observer.maybeRun({ ownerId: OWNER, sessionId: 's_b' })
    assert.equal(again[0].confirm, 2)
    assert.equal(second.pool.promotable(OWNER).length, 1)

    const promoted = await second.promoter.run({ ownerId: OWNER })
    assert.deepEqual(promoted.map(item => item.label), ['职业：中学语文老师'])

    // 서비스 반환값과 함께 실제 파일에 기록된 내용도 검증한다.
    const onDisk = readFileSync(join(directory, 'USER.md'), 'utf8')
    assert.match(onDisk, /## 观察推断/)
    assert.match(onDisk, /- 职业：中学语文老师/)

    // 같은 항목을 두 번 기록해도 한 번만 저장되어야 한다.
    assert.deepEqual(await second.promoter.run({ ownerId: OWNER }), [])
    const afterRerun = readFileSync(join(directory, 'USER.md'), 'utf8')
    assert.equal(
      afterRerun.match(/职业：中学语文老师/g).length,
      1,
      '重复扫描不得追加重复行',
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a fabricated quote is dropped before it can reach the pool', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qwaudio-pipeline-fake-'))
  try {
    const { observer, pool, audit } = boot(directory, {
      messages: transcript(['帮我看看这段代码', '再改改', '可以了', '谢谢']),
      // 사용자는 이렇게 말한 적이 없다. 모델이 기억에 의존해 지어낸 인용문이다.
      reply: JSON.stringify({
        observations: [{
          field: 'occupation',
          value: '程序员',
          relation: 'same',
          quote: '我是个程序员',
        }],
      }),
    })
    const accepted = await observer.maybeRun({ ownerId: OWNER, sessionId: 's_a' })
    assert.deepEqual(accepted, [], '编造的证据不得进池')
    assert.deepEqual(pool.list(OWNER), [])
    assert.ok(
      audit.some(entry => entry.reason === 'quote_not_from_user'),
      '审计里要能看出模型在哪一步不听话',
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a value already promoted cannot be re-confirmed from the injected profile', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qwaudio-pipeline-loop-'))
  try {
    // 이 세션에서 사용자는 직업을 언급하지 않았다. ‘중학교 국어 교사’는 instructions에만 주입됐다. 관찰기가 이를 새 근거로 삼으면 기존 추론을 스스로
    // 강화하게 된다.
    const { observer, pool } = boot(directory, {
      messages: transcript(['今天天气不错', '嗯', '那就这样', '再见']),
      reply: OCCUPATION_REPLY,
      sessionId: 's_c',
    })
    const accepted = await observer.maybeRun({ ownerId: OWNER, sessionId: 's_c' })
    assert.deepEqual(accepted, [], '没有本场用户证据就不得再确认一次')
    assert.deepEqual(pool.list(OWNER), [])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a short session never reaches the model', () => {
  let calls = 0
  const observer = new ProfileObserver({
    candidatePool: new PreferenceCandidatePool(),
    conversationSync: recordedConversation(transcript(['一', '二']), 's_a'),
    llmCall: async () => { calls += 1; return OCCUPATION_REPLY },
    logger: { warn() {}, debug() {} },
  })
  assert.equal(observer.maybeRun({ ownerId: OWNER, sessionId: 's_a' }), null)
  assert.equal(calls, 0, '短会话不该白花一次模型调用')
})
