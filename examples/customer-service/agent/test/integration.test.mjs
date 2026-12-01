import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { serviceAgentPrompt, ServiceAgentExecutor } from '../executor.mjs'
import {
  A2ABackendAdapter,
} from '../../../../server/src/backend/adapters/a2a/backend-adapter.mjs'
import { startCustomerServiceServer } from '../../service/server.mjs'
import { CustomerService } from '../../service/service.mjs'
import { startServiceAgentServer } from '../server.mjs'

// [이 테스트의 목적] realtime 쪽 코드에서는 auth_required 경로가 연결되어 있지만, 시뮬레이션 예제에서는 사용하지 않음(창문 열기에는 고객 승인
// 불필요). 따라서 실제로는 한 번도 실행되지 않았을 수 있음. 여기서는 실제 A2ABackendAdapter와 실제 A2A Agent를 연결하여 전체 경로를 한 번
// 통과시켜 보겠습니다.
//
//   도구에서 needsApproval 반환
//     → executor가 TASK_STATE_AUTH_REQUIRED + 미리보기 메시지 발송
//     → adapter를 kind='authorization'인 InputRequest로 변환하고 대기
//     → 프론트엔드 대신 respondInput 호출
//     백엔드에서 고객 응답을 포함하여 계속 진행합니다.
//
// 모델용 스택: 여기 검증하는 것은 프로토콜 링크이지 모델의 판단력이 아님. 실제 모델 동작은 런타임 프로브가 커버함.

function toolCall(name, args) {
  return {
    content: null,
    tool_calls: [{ id: `call-${name}`, function: { name, arguments: JSON.stringify(args) } }],
  }
}

// 의도적으로 텍스트 내 토큰을 활용하는 프록시 모델을 사용하며, 실행 시에는 실제 토큰을 전달하지 않아야 합니다.
function cancelModel() {
  return {
    async complete({ messages }) {
      const last = messages.at(-1)
      const token = last.content?.match?.(/approval_token="([^"]+)"/)?.[1]
      if (token) {
        return toolCall('cancel_order', {
          orderId: '#W1082334', reason: '不需要了', approval_token: token,
        })
      }
      if (last.role === 'tool') return { content: last.content }
      return toolCall('cancel_order', { orderId: '#W1082334', reason: '不需要了' })
    },
  }
}

test('纯文本确认但没有语义授权能力时，保留预览并澄清，不能默认同意', async t => {
  let modelCalls = 0
  const executor = new ServiceAgentExecutor({
    tools: { list: async () => [], call: async () => assert.fail('不应调用工具') },
    model: { complete: async () => { modelCalls += 1; assert.fail('不应调用模型') } },
  })
  t.after(() => executor.reset())
  executor.suspended.set('task', { contextId: 'context', objective: '取消订单', preview: '待确认', at: Date.now() })
  const events = []
  await executor.execute({
    taskId: 'task', contextId: 'context', task: { id: 'task' },
    userMessage: { parts: [{ content: { $case: 'text', value: '同意' } }] },
  }, { publish: event => events.push(event) })
  assert.equal(modelCalls, 0)
  assert.equal(executor.suspended.size, 1)
  assert.match(JSON.stringify(events.at(-1)), /尚未确认/)
  assert.ok(events.length > 0)
})

// 초기에는 `setTimeout`을 사용한 `seen` 배열에 대한 폴링 방식으로 작성했으나, 전체 테스트가 멈추는 문제가 발생했습니다. `submit`이
// `await` 되지 않고, 폴링이 이벤트 루프를 계속 점유하여 백그라운드 작업이 진행되지 않았기 때문입니다. 이를 해결하기 위해 `subscribe` 콜백 내부에서
// 직접 Promise를 이행하도록 변경했습니다.
function pendingInput(backend, seen, t) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('30 秒内没有收到 pending 的 InputRequest')), 30_000)
    const unsubscribe = backend.subscribe(event => {
      seen.push(event)
      if (event.input?.status === 'pending') {
        clearTimeout(timer)
        resolve(event.input)
      }
    })
    t.after(unsubscribe)
  })
}

async function harness(t, model, domain = 'retail') {
  const service = new CustomerService()
  // 먼저 본인 확인을 완료한다. 인증 전의 쓰기를 도구가 거부하는 동작은 별도 단위 테스트가 있으므로 여기서는 전제 조건을 갖춘 뒤 승인 절차를 검사한다.
  await service.execute('verify_identity', domain === 'airline'
    ? { memberId: 'CY10023841' } : { email: 'liming3021@example.com' },
    { sessionId: 'default', surface: 'frontend', domain })

  const http = await startCustomerServiceServer({ service, port: 0 })
  t.after(() => http.close())
  const agent = await startServiceAgentServer({
    port: 0, serviceOrigin: http.origin, model,
  })
  t.after(() => agent.close())
  const backend = new A2ABackendAdapter({
    agentCardUrl: agent.agentCardUrl,
    pollIntervalMs: 10,
  })
  t.after(() => backend.close())
  return { service, backend, agent }
}

if (process.env.CS_DOMAIN !== 'airline') {
  test('独立航空进程验证实际 MCP/A2A 部署的接受与拒绝链路', async () => {
    const env = { ...process.env, CS_DOMAIN: 'airline' }
    delete env.NODE_TEST_CONTEXT
    // This isolated runner selects TAP explicitly; inherited reporter options
    // would append a second reporter and fail before executing any tests.
    delete env.NODE_OPTIONS
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--test', '--test-reporter=tap', '--test-name-pattern=航空取消预订', fileURLToPath(import.meta.url)],
      { env, timeout: 45_000 })
    assert.match(stdout, /# pass 2/)
    assert.match(stdout, /# fail 0/)
  })
}

for (const action of process.env.CS_DOMAIN === 'airline' ? ['accept', 'decline'] : []) {
  test(`航空取消预订走真实 MCP/A2A 确认链路：${action}`, async t => {
    const { service, backend } = await harness(t, {
      complete: async ({ messages }) => messages.at(-1).role === 'tool'
        ? { content: messages.at(-1).content }
        : toolCall('cancel_reservation', { reservationId: 'CYR8801', reason: '不需要了' }),
    }, 'airline')
    const waiting = pendingInput(backend, [], t)
    const running = backend.submit({ id: `air-${action}`, ownerId: 'owner', objective: '取消预订 CYR8801' })
    const input = await waiting
    assert.equal(input.kind, 'authorization')
    assert.doesNotMatch(input.prompt, /approval_token/)
    const before = service.snapshot('default').db
    await backend.respondInput(`air-${action}`, input.id, { action, text: action === 'accept' ? '同意' : '拒绝' })
    await running
    const after = service.snapshot('default').db
    if (action === 'decline') assert.deepEqual(after, before)
    else assert.equal(after.reservations.find(r => r.reservationId === 'CYR8801').status, 'cancelled')
  })
}

test('后台 Agent 用完整工具面（含写库工具）', async t => {
  const { agent } = await harness(t, cancelModel())
  const names = (await agent.executor.tools.list()).map(tool => tool.name)
  for (const wanted of ['cancel_order', 'return_items', 'modify_address', 'transfer_to_human']) {
    assert.ok(names.includes(wanted), `后台面缺 ${wanted}`)
  }
})

test('需要批准时任务挂起为 auth_required，预览进 InputRequest', async t => {
  const { service, backend } = await harness(t, cancelModel())
  const seen = []
  const waitingForInput = pendingInput(backend, seen, t)

  // `submit`은 작업이 완료될 때까지 계속 대기하므로 (중단 기간 동안 반환하지 않으므로) 여기서는 `await`를 사용할 수 없습니다.
  const running = backend.submit({
    id: 'gateway-task-auth', ownerId: 'owner',
    objective: '帮客户取消订单 #W1082334，原因是不需要了',
  })
  const input = await waitingForInput

  // kind은 authorization 이어야 하며 일반적인 input이 아니어야 합니다.
  assert.equal(input.kind, 'authorization')
  assert.equal(input.status, 'pending')
  // Preview 원본은 InputRequest로 전달될 때까지 손실되지 않아야 합니다.
  assert.match(input.prompt, /将取消订单 #W1082334/)
  assert.match(input.prompt, /￥899\.00/)
  assert.doesNotMatch(input.prompt, /approval_token|以上内容需要|再调用/)

  // 데이터베이스는 서스펜드 기간 동안 변경이 없어야 합니다.
  assert.equal(
    service.snapshot('default').db.orders.find(o => o.orderId === '#W1082334').status,
    'pending',
    '挂起期间订单不该被改动',
  )

  // 대신하여 클라이언트의 '동의'를 서버로 전달합니다.
  await backend.respondInput('gateway-task-auth', input.id, { action: 'accept', text: '同意' })

  const output = await running
  assert.match(output.content, /已取消/)
  assert.equal(
    service.snapshot('default').db.orders.find(o => o.orderId === '#W1082334').status,
    'cancelled',
  )
})

test('客户拒绝时不执行，任务照常收尾', async t => {
  const model = cancelModel()
  let modelCalls = 0
  const { service, backend } = await harness(t, {
    async complete(request) {
      modelCalls += 1
      // 복원 후에도 모델 경로를 타면 이 테스트 대역은 거부 결정을 무시하고 토큰을 사용해 주문을 취소한다.
      return model.complete(request)
    },
  })
  const seen = []
  const waitingForInput = pendingInput(backend, seen, t)

  const running = backend.submit({
    id: 'gateway-task-decline', ownerId: 'owner',
    objective: '帮客户取消订单 #W1082334，原因是不需要了',
  })
  const input = await waitingForInput
  const callsBeforeDecline = modelCalls
  // 구조화된 액션은 텍스트보다 우선하며 "동의"라는 문자로 덮어지어서는 안 됩니다.
  await backend.respondInput('gateway-task-decline', input.id, { action: 'decline', text: '同意取消订单' })

  const output = await running
  assert.ok(output.content)
  assert.equal(modelCalls, callsBeforeDecline, '拒绝后不得再次调用模型')
  // 가장 중요한 사항: 거절 후 주문은 반드시 원상 유지되어야 합니다.
  assert.equal(
    service.snapshot('default').db.orders.find(o => o.orderId === '#W1082334').status,
    'pending',
    '客户拒绝后订单不该被取消',
  )
  const resolved = seen.find(event => event.input?.status === 'declined')
  assert.ok(resolved, '应发出 INPUT_RESOLVED(declined)')
})

test('不需要批准的操作直接完成，不会挂起', async t => {
  const { backend } = await harness(t, {
    async complete({ messages }) {
      const last = messages.at(-1)
      if (last.role === 'tool') return { content: last.content }
      return toolCall('transfer_to_human', { reason: '客户明确要求人工' })
    },
  })
  const seen = []
  const unsubscribe = backend.subscribe(event => seen.push(event))
  t.after(unsubscribe)
  const output = await backend.submit({
    id: 'gateway-task-plain', ownerId: 'owner', objective: '客户要求转人工',
  })
  assert.match(output.content, /转接/)
  assert.equal(
    seen.filter(event => event.input?.status === 'pending').length, 0,
    '转人工不该触发批准挂起',
  )
})

test('工具的业务拒绝直接返回，不走批准流程', async t => {
  const { service, backend } = await harness(t, {
    async complete({ messages }) {
      const last = messages.at(-1)
      if (last.role === 'tool') return { content: last.content }
      // #W2378156 에서의 온수기는 가전제품이며, 수령 후 22 일이 경과되어 15일 창구를 초과했습니다.
      return toolCall('return_items', { orderId: '#W2378156', itemIds: ['TH_HOMEKIT'] })
    },
  })
  const seen = []
  const unsubscribe = backend.subscribe(event => seen.push(event))
  t.after(unsubscribe)
  const output = await backend.submit({
    id: 'gateway-task-expired', ownerId: 'owner', objective: '客户要退恒温器',
  })
  assert.match(output.content, /超出退货时限/)
  assert.equal(
    seen.filter(event => event.input?.status === 'pending').length, 0,
    '被业务规则拒绝的操作不该请求批准',
  )
  assert.equal(
    service.snapshot('default').db.orders.find(o => o.orderId === '#W2378156').returnedItemIds,
    undefined,
  )
})

// 백엔드 에이전트의 프롬프트는 특정 도메인에 의존하지 않아야 한다.

test('prompt 里的业务名字跟着 CS_DOMAIN 走', () => {
  // 이 문제는 실제 테스트에서 발견된 누락 사항입니다. 첫 번째 버전의 프롬프트에는 "당신은 리테일 고객 서비스 백엔드 에이전트입니다"라고 고정되어 있었으나, 도구
  // 목록은 `/mcp/backend`에서 동적으로 로드되므로 서비스별 도메인을 따라 선택됩니다. 항공 관련 모듈이 추가된 이후부터는 도메인 불일치로 인해 도구와 말투가
  // 모두 잘못되었습니다. 이러한 오류는 예외 없이 발생하며, 시스템에서 어떤 경고도 출력하지 않습니다.
  assert.match(serviceAgentPrompt('retail'), /零售客服/)
  assert.match(serviceAgentPrompt('airline'), /航空客服/)
  // 알려지지 않은 도메인이 중성 표현으로 퇴화되도록 하여 예외를 발생시키지 않습니다 — 세 번째 도메인을 추가할 때 여기서 먼저 에러가 나면 안 됩니다.
  assert.match(serviceAgentPrompt('hotel'), /客服的后台 Agent/)
})

function basePrompt(domain) {
  return serviceAgentPrompt(domain).split('\n\n管理员配置的流程约束：')[0]
}

test('基础 prompt 不列举任何域特定的工具名', () => {
  // 영역별 순서는 이제 관리자가 `flows.json`에 직접 작성할 수 있습니다. 기본 규칙은 여전히 도구를 나열할 수 없으며, 그렇지 않으면 새 영역을 추가할
  // 때마다 다시 '도구 쌍이 맞고 프롬프트가 고정되어 오류가 발생한다'는 문제가 재발하게 됩니다.
  for (const domain of ['retail', 'airline']) {
    const prompt = basePrompt(domain)
    for (const name of [
      'cancel_order', '取消订单', '退货', '改地址', '款式库存',
      'cancel_reservation', '退票', '改签', '加行李',
    ]) {
      assert.ok(!prompt.includes(name),
        `${domain} 的基础 prompt 里出现了域特定的工具名「${name}」`)
    }
  }
})

test('基础 prompt 不抄工具的判定话术', () => {
  // `flows`는 순서만 관리하며 비즈니스 동작을 정의할 수 있습니다. 자격과 결과는 여전히 도구에서 반환되므로 기본 규칙은 그대로 복사하지 마세요.
  for (const domain of ['retail', 'airline']) {
    const prompt = basePrompt(domain)
    for (const phrase of [
      '超出退货时限', '未发货状态', '已有航段执飞', '特价经济舱不可改签',
    ]) {
      assert.ok(!prompt.includes(phrase),
        `基础 prompt 抄了工具的判定话术「${phrase}」—— 工具改了它就不一致`)
    }
  }
})

test('prompt 说明运行时负责两段式批准，而不是让模型填写令牌', () => {
  const prompt = serviceAgentPrompt('airline')
  assert.match(prompt, /approval_token/)
  // 승인 메커니즘은 런타임에 의해 구동되며, 새로운 도구를 추가할 때 프롬프트에 도구 이름을 직접 작성할 필요가 없습니다.
  assert.match(prompt, /明确批准后由运行时提交保存的操作/)
  assert.match(prompt, /不要自己填写 approval_token/)
})

test('两个域的基础 prompt 只差业务名字，流程由配置产生差异', () => {
  const normalize = text => text.replace(/零售客服|航空客服/g, '「域」')
  assert.equal(normalize(basePrompt('retail')), normalize(basePrompt('airline')))
  assert.match(serviceAgentPrompt('retail'), /复述新地址/)
  assert.match(serviceAgentPrompt('airline'), /愿意升舱/)
  assert.notEqual(serviceAgentPrompt('retail'), serviceAgentPrompt('airline'))
})

test('基础 prompt 明令不得向客户暴露内部结构', () => {
  // 고객이 환불을 요청할 때, 백엔드 에이전트 보고서에 "백엔드 고객 서비스 담당자에게 제출해야 합니다"라고 표시되어 이 문구가 고객에게 그대로 읽히게 됩니다.
  // '백엔드 고객 서비스'라는 표현은 고객에게는 다른 사람으로 오인될 수 있어, 실제 담당자가 동일인임에도 불구하고 인원을 변경하는 것으로 착각하게 만듭니다.
  //
  // 원인은 프롬프트의 첫 줄에서 "고객 서비스 백엔드 에이전트"라는 역할을 부여하면서도, 동시에 "고객에게 직접 읽을 수 있는 말투"로 작성하라고 지시한 데 있습니다.
  // 두 가지 지시가 함께 제시되면, 모델은 자연스럽게 내부 프로세스를 고객에게 설명하는 방향으로 응답하게 됩니다.
  for (const domain of ['retail', 'airline']) {
    const prompt = basePrompt(domain)
    assert.match(prompt, /客户只知道一个客服/, `${domain} 少了这条约束`)
    assert.match(prompt, /不要说"后台"/, `${domain} 没有列出禁用的内部词`)
    // 실제로 사람 상담원에게 연결할 때만 상담원을 언급하도록 예외를 명시한다. 그래야 모델이 transfer_to_human을 실행하면서 연결 안내까지 생략하지 않는다.
    assert.match(prompt, /transfer_to_human/)
    assert.match(prompt, /人工客服/)
  }
})
