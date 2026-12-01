import assert from 'node:assert/strict'
import test from 'node:test'
import { TaskManager } from '../src/task/task-manager.mjs'
import { ToolCallHandler } from '../src/frontend/tools/tool-call-handler.mjs'
import { SessionDigestPool } from '../src/conversation/session-digest.mjs'
import {
  FRONTEND_RECALL_CAPABILITY,
  RECALL_TOOL_NAME,
  frontendTools,
} from '../src/frontend/frontend-tools.mjs'
import { TurnTranscripts } from '../src/frontend/tools/turn-transcripts.mjs'

// recall 처리기는 실제 Date.now()를 사용하므로 현재 시각을 기준으로 날짜를 만든다. 기준일을 고정하면 시간이 지나 ‘3일 전’이 ‘4일 전’으로 바뀌어
// 테스트가 어긋난다.
const NOW = Date.now()
const DAY = 86_400_000

function harness({
  sessionDigests = null,
  clientContext = { timeZone: 'Asia/Shanghai' },
  manager = new TaskManager(),
} = {}) {
  const outputs = []
  const handler = new ToolCallHandler({
    taskManager: manager,
    ownerId: 'owner',
    sessionId: 'voice',
    transcripts: new TurnTranscripts({ waitMs: 5 }),
    getFrontend: () => ({
      sendFunctionOutput: async (...args) => outputs.push(args),
      ensureResponse: async () => {},
    }),
    getTurnId: () => 'turn-one',
    getTurnGeneration: () => 1,
    backendRuntime: { run: async () => ({ content: '完成', metadata: {} }) },
    getClientContext: () => clientContext,
    sessionDigests,
  })
  // sendFunctionOutput(callId, payload, ...)의 payload는 이미 객체 형태로 전달된다.
  const lastOutput = () => outputs.at(-1)[1]
  return { handler, outputs, lastOutput, manager }
}

// 테스트 데이터도 sanitise를 거쳐 실제로 저장되는 데이터와 같은 검증을 받는다. 직접 삽입하면 저장소가 거부할 구조로도 테스트가 통과할 수 있다.
function digestPool(entries = []) {
  const pool = new SessionDigestPool({ now: () => NOW })
  pool.loaded = true
  for (const entry of entries) {
    const digest = pool.sanitise(entry)
    if (!digest) throw new Error(`测试数据被池子拒收：${JSON.stringify(entry)}`)
    pool.owners.set('owner', [...(pool.owners.get('owner') || []), digest])
  }
  return pool
}

const call = args => ({
  name: RECALL_TOOL_NAME,
  call_id: 'call-1',
  arguments: JSON.stringify(args),
})

test('finds a past conversation by topic and describes when it happened', async () => {
  const { handler, lastOutput } = harness({
    sessionDigests: digestPool([
      {
        session: 's_a',
        at: NOW - 3 * DAY,
        turns: 42,
        topics: ['LOCOMO', '压缩评测'],
        gist: '对比五个方案，two_tier 最优',
      },
    ]),
  })
  await handler.handle(call({ query: 'LOCOMO' }))
  const output = lastOutput()
  assert.equal(output.status, 'found')
  assert.equal(output.sessions.length, 1)
  assert.equal(output.sessions[0].when, '3 天前')
  assert.equal(output.sessions[0].gist, '对比五个方案，two_tier 最优')
  assert.deepEqual(output.sessions[0].topics, ['LOCOMO', '压缩评测'])
  assert.match(output.sessions[0].date, /^\d{4}-\d{2}-\d{2}$/)
})

test('never returns raw transcript or session internals', async () => {
  const { handler, lastOutput } = harness({
    sessionDigests: digestPool([
      { session: 's_secret_id', at: NOW - DAY, turns: 9, topics: ['话题'], gist: '要点' },
    ]),
  })
  await handler.handle(call({}))
  const [session] = lastOutput().sessions
  // 프런트엔드는 어떤 대화를 했는지만 알려 준다. 세션 ID와 원문은 제공하지 않는다.
  assert.equal(session.session, undefined)
  assert.deepEqual(
    Object.keys(session).sort(),
    ['date', 'days_ago', 'gist', 'topics', 'turns', 'when'],
  )
})

test('reports not_found when the topic was never discussed', async () => {
  const { handler, lastOutput } = harness({
    sessionDigests: digestPool([
      { session: 's_a', at: NOW - DAY, turns: 5, topics: ['记忆架构'], gist: '要点' },
    ]),
  })
  await handler.handle(call({ query: '养猫' }))
  const output = lastOutput()
  assert.equal(output.status, 'not_found')
  assert.match(output.message, /养猫/)
})

test('separates an empty history from a missed topic', async () => {
  const { handler, lastOutput } = harness({ sessionDigests: digestPool() })
  await handler.handle(call({ query: '养猫' }))
  // 아직 기록이 없을 때는 사용자가 자신의 기억이 틀렸다고 오해하게 해서는 안 된다.
  assert.equal(lastOutput().status, 'empty')
})

test('lists the most recent conversations when no topic is given', async () => {
  const { handler, lastOutput } = harness({
    sessionDigests: digestPool([
      { session: 's_a', at: NOW - DAY, turns: 5, topics: ['甲'], gist: '要点甲' },
      { session: 's_b', at: NOW - 2 * DAY, turns: 6, topics: ['乙'], gist: '要点乙' },
    ]),
  })
  await handler.handle(call({}))
  const output = lastOutput()
  assert.equal(output.status, 'found')
  assert.equal(output.sessions.length, 2)
})

test('honours the requested limit', async () => {
  const { handler, lastOutput } = harness({
    sessionDigests: digestPool(
      Array.from({ length: 6 }, (_, index) => ({
        session: `s_${index}`,
        at: NOW - (index + 1) * DAY,
        turns: 5,
        topics: ['话题'],
        gist: '要点',
      })),
    ),
  })
  await handler.handle(call({ limit: 2 }))
  assert.equal(lastOutput().sessions.length, 2)
})

test('fails cleanly when session digests are not configured', async () => {
  const { handler, lastOutput } = harness()
  await handler.handle(call({ query: 'LOCOMO' }))
  const output = lastOutput()
  assert.equal(output.status, 'failed')
  // capability가 없으면 registry가 호출을 분배하기 전에 차단해 메서드 본문에 도달하지 않는다. 따라서 예상할 오류는 recall_unavailable이
  // 아니라 tool_unavailable이다. knowledge를 비롯한 다른 조건부 도구도 공개되지 않으면 같은 단계에서 차단된다.
  assert.equal(output.error_code, 'tool_unavailable')
})

test('survives a throwing digest pool', async () => {
  const { handler, lastOutput } = harness({
    sessionDigests: { search() { throw new Error('磁盘挂了') }, count: () => 0 },
  })
  await handler.handle(call({ query: 'LOCOMO' }))
  const output = lastOutput()
  assert.equal(output.status, 'failed')
  assert.equal(output.error_code, 'recall_failed')
  assert.equal(output.retryable, true)
})

test('the tool is only exposed when session digests are enabled', () => {
  // registry의 capability 정책이 도구 공개 여부를 결정한다. gateway가 도구 배열을 직접 구성하면 정책 필터를 건너뛴다.
  // realtime-session-runtime과 tool-call-handler는 모두 sessionDigests의 존재 여부로 capability를 판단해야 한다.
  const names = context => frontendTools(context).map(tool => tool.function.name)
  assert.ok(!names({}).includes(RECALL_TOOL_NAME))
  assert.ok(
    names({ frontend: { capabilities: [FRONTEND_RECALL_CAPABILITY] } })
      .includes(RECALL_TOOL_NAME),
  )
  // 기존 조건부 도구들의 동작과 서로 간섭하지 않아야 한다.
  const both = names({
    frontend: { capabilities: [FRONTEND_RECALL_CAPABILITY] },
    client: { actions: ['desktop.presence.enter_sleep'] },
  })
  assert.ok(both.includes(RECALL_TOOL_NAME))
  assert.ok(!both.includes('enter_sleep'), 'an action capability alone does not declare a tool')
})

test('the tool description separates summaries from task details and other sources', () => {
  const [tool] = frontendTools({
    frontend: { capabilities: [FRONTEND_RECALL_CAPABILITY] },
  })
    .filter(item => item.function.name === RECALL_TOOL_NAME)
  // 모델이 이 몇 줄을 전체 사실로 오인하지 않도록 description에 ‘최대 한 단계’라는 한계를 명시한다.
  assert.match(tool.function.description, /get_agent_task_status/)
  // 조회할 수 있는 데이터의 범위를 설명하되 다른 선택적 도구가 활성화됐다고 가정하지 않는다.
  assert.match(tool.function.description, /不检索资料文档/)
  assert.doesNotMatch(tool.function.description, /\bknowledge\b/)
  assert.match(tool.function.description, /不含原话和执行细节|不要编造/)
  assert.match(tool.function.description, /个人长期事实与偏好应查询已提供的长期记忆能力/)
  assert.doesNotMatch(tool.function.description, /\bmemory\b/)
})

// 사용자는 ‘나눈 대화’와 ‘맡긴 일’을 구분해서 묻지 않으므로 한 번의 호출에서 둘 다 반환해야 한다.
test('a recalled task can be queried across sessions by its returned reference', async () => {
  const manager = new TaskManager()
  const task = manager.create({
    objective: '把压缩评测跑一遍',
    ownerId: 'owner',
    sessionId: 'past-voice',
    runner: async () => ({ content: 'done', metadata: {} }),
  })
  const { handler, lastOutput } = harness({
    manager,
    sessionDigests: digestPool([{
      session: 's_a',
      at: NOW - 2 * DAY,
      turns: 8,
      topics: ['压缩评测'],
      gist: '让助手跑一轮',
      work: [{ id: task.id, objective: '把压缩评测跑一遍' }],
    }]),
  })
  await handler.handle(call({ query: '压缩评测' }))
  const [session] = lastOutput().sessions
  assert.equal(session.work.length, 1)
  assert.equal(session.work[0].objective, '把压缩评测跑一遍')
  assert.equal(session.work[0].task_id, task.id)
  // 상태는 작업 대장에서 실시간으로 읽는다. 백그라운드 작업은 queued에서 running 등으로 진행되므로 특정 상태 값을 단정하면 테스트가 스케줄러 타이밍에 좌우된다.
  assert.notEqual(session.work[0].status, 'unknown', '应当从台账读到了状态')
  assert.ok(
    ['queued', 'running', 'delegated', 'finalizing', 'completed'].includes(
      session.work[0].status,
    ),
    `台账状态不在预期集合内：${session.work[0].status}`,
  )
  manager.create({
    objective: '另一个新工作', ownerId: 'owner', sessionId: 'voice',
    runner: async () => ({ content: 'other', metadata: {} }),
  })
  await handler.handle({
    call_id: 'status-after-recall', name: 'get_agent_task_status',
    arguments: JSON.stringify({ task_id: session.work[0].task_id }),
  })
  assert.equal(lastOutput().task_id, task.id)
  assert.equal(lastOutput().objective, task.objective)
})

test('falls back to unknown status once the task ledger has pruned the work', async () => {
  const { handler, lastOutput } = harness({
    sessionDigests: digestPool([{
      session: 's_a',
      at: NOW - 60 * DAY,
      turns: 8,
      topics: ['老任务'],
      gist: '两个月前的事',
      // 작업 대장은 최종 상태를 30일간만 보관하므로 이 ID로는 이미 조회할 수 없다.
      work: [{ id: 'long-gone-task', objective: '很久以前那件事' }],
    }]),
  })
  await handler.handle(call({}))
  const [session] = lastOutput().sessions
  // 상태를 확인할 수 없어도 해당 작업을 맡긴 적이 있다는 사실은 답할 수 있어야 한다. 의도적으로 제공하는 축소된 결과다.
  assert.equal(session.work[0].objective, '很久以前那件事')
  assert.equal(session.work[0].status, 'unknown')
  assert.equal(session.work[0].task_id, undefined)
})

test('recall does not expose another owner\'s task reference', async () => {
  const manager = new TaskManager()
  const task = manager.create({
    objective: 'private', ownerId: 'other', sessionId: 'other',
    runner: async () => ({ content: 'private', metadata: {} }),
  })
  const { handler, lastOutput } = harness({
    manager,
    sessionDigests: digestPool([{
      session: 'past', at: NOW - DAY, turns: 1, topics: ['旧工作'], gist: '摘要',
      work: [{ id: task.id, objective: '旧工作' }],
    }]),
  })
  await handler.handle(call({}))
  assert.deepEqual(lastOutput().sessions[0].work, [{ objective: '旧工作', status: 'unknown' }])
})

test('finds a session by the objective of the work it dispatched', async () => {
  const { handler, lastOutput } = harness({
    sessionDigests: digestPool([{
      session: 's_a',
      at: NOW - DAY,
      turns: 5,
      topics: ['闲聊'],
      gist: '随便聊了聊',
      work: [{ id: 't1', objective: '整理季度报表' }],
    }]),
  })
  // ‘분기 보고서’는 작업 목표에만 있고 topics와 gist에는 없다.
  await handler.handle(call({ query: '季度报表' }))
  assert.equal(lastOutput().status, 'found')
})

test('omits the work field entirely when nothing was dispatched', async () => {
  const { handler, lastOutput } = harness({
    sessionDigests: digestPool([
      { session: 's_a', at: NOW - DAY, turns: 5, topics: ['纯聊天'], gist: '没派活' },
    ]),
  })
  await handler.handle(call({}))
  assert.equal('work' in lastOutput().sessions[0], false)
})
