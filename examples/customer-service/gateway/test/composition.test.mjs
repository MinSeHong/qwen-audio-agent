import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { startCustomerServiceGateway } from '../server.mjs'
import { frontendToolNames, toolDefinitions } from '../../service/tools/registry.mjs'

// 게이트웨이 어셈블리의 테스트다. 실제 음성 세션을 시뮬레이션하지는 않는다 — API key와 세 개의 프로세스가 필요하기 때문이다. 여기서는 [어셈블리된 능력면이
// 맞는지]만 주장한다. 문제가 발생한 게 바로 이 계층이기 때문: 도구가 하나 더 불필요하게 추가되었고, 기능 자체는 정상이었지만 모델이 잘못된 길을 선택했다.

async function withGateway(probe) {
  const runtime = startCustomerServiceGateway({ port: 0 })
  await new Promise(resolve => runtime.server.once('listening', resolve))
  const { port } = runtime.server.address()
  try {
    await probe(`http://127.0.0.1:${port}`, runtime)
  } finally {
    await runtime.close()
  }
}

test('前台不暴露联网检索能力', async () => {
  // 반품 문의에서 모델이 web_search로 쿤밍 생활 정보, 법률 상담, 서예 경매 결과를 찾은 적이 있다. 밍위안을 다른 이름으로 검색한 뒤 고객에게 직접 세칙을
  // 찾아보라고 했지만, 필요한 세칙은 이미 domains/retail/policy.md에 있었다.
  //
  // 고객 정보의 경계는 폐쇄적이다: 말할 수 있는 것은 policy와 데이터베이스에서만 가져올 수 있어야 한다.
  await withGateway(async (base) => {
    const response = await fetch(`${base}/api/health`)
    const health = await response.json()
    const retrieval = health.frontendRetrieval || {}
    const capabilities = retrieval.capabilities || []
    assert.ok(
      !capabilities.includes('web-search'),
      `前台不该有 web-search，实际能力：${capabilities.join(', ')}`,
    )
    assert.ok(
      !capabilities.includes('url-fetch'),
      `前台不该有 url-fetch，实际能力：${capabilities.join(', ')}`,
    )
    assert.equal(retrieval.searchProvider, null, '不该装配任何搜索 provider')
  })
})

test('前台不装配用户画像', async () => {
  // 상담 전화마다 고객이 다르므로 한 세션의 정보가 다른 세션으로 넘어가면 안 된다.
  //
  // 프레임워크는 기본적으로 Markdown provider를 생성하여 .runtime/USER.md와 MEMORY.md를 읽고 쓰며, 이 내용은 모델 컨텍스트에
  // 포함됩니다 (realtime-session-runtime.mjs의 memories). 선호도 승격기는 기본적으로 꺼져 있으므로 자동으로 기록되지 않지만, 누군가
  // USER.md에 한 줄을 쓴다면 그것은 모든 전화 통화의 프롬프트에 포함됩니다. 그것이 고유 식별자입니다.
  //
  // 대시보드에서 이 기능을 유지하는 것은 맞습니다: 한 대의 차는 한 명의 소유자입니다. 판단 기준이 "기억해야 하는지"가 아니라 "대화 상대방이 같은 사람인지"입니다.
  await withGateway(async (base) => {
    const health = await (await fetch(`${base}/api/health`)).json()
    const memory = health.frontendMemory || {}
    assert.equal(memory.configured, false,
      `不该装配画像，实际：${JSON.stringify(memory)}`)
    assert.equal(memory.provider, null)
  })
})

test('policy 检索源装上了，且是当前域的', async () => {
  // 연결을 끄면 반드시 올바른 출처가 있어야 합니다. 그렇지 않으면 모델은 고객에게만 되묻거나 상식으로 두 가지 길을 만들어냅니다.
  await withGateway(async (base) => {
    const health = await (await fetch(`${base}/api/health`)).json()
    const knowledge = health.frontendKnowledge || {}
    assert.equal(knowledge.configured, true, 'policy 检索源没装上')
    assert.equal(knowledge.provider?.key, 'customer-service-policy')
    assert.match(knowledge.provider?.label, /客服细则/)
  })
})

test('前台白名单里没有需要客户批准的工具', async () => {
  // 【판단 기준에 따라 명제 짓기, 고정된 목록 쓰지 않기】originally deepEqual로 5개 이름의 배열을 비교했는데, transfer_to_human을
  // 프론트엔드로 옮기면 빨간색 오류가 뜨게 됩니다 — 여기서 지키는 것은 "금액 관련과 비가역 작업은 프론트엔드에 올 수 없다"고 하는 것이 아니라 "정확히 다섯
  // 가지여야 한다"는 것이 아닙니다.
  //
  // 판단은 registry의 라벨에서 나옵니다: monetaryHint 또는 destructiveHint가 true 인 것은 반드시 백엔드를 거쳐야 하며, 그렇게 해야
  // auth_required를 통해 작업을 중단하고 고객 승인을 기다릴 수 있습니다.
  const mcp = JSON.parse(readFileSync(
    new URL('../frontend-mcp.json', import.meta.url), 'utf8',
  ))
  const tools = Object.keys(mcp.servers['customer-service'].tools)
  const definitions = toolDefinitions('backend', 'retail')
  for (const name of tools) {
    const tool = definitions.find(item => item.name === name)
    assert.ok(tool, `${name} 在白名单里但 service 没实现`)
    assert.equal(tool.annotations.monetaryHint, false,
      `${name} 涉款，不该在前台 —— 它需要客户批准`)
    assert.equal(tool.annotations.destructiveHint, false,
      `${name} 不可逆，不该在前台`)
  }
  // 여기서는 백엔드로 반드시 가야 하는 것들입니다. 언제든지 프론트엔드에 나타나면 안 됩니다.
  for (const forbidden of ['cancel_order', 'return_items', 'modify_address']) {
    assert.ok(!tools.includes(forbidden), `${forbidden} 不该在前台白名单里`)
  }
})

test('每个前台工具的描述都写了选用规则', async () => {
  // manifest의 title이 너무 짧음 ("주문 목록")이라서 "모델이 언제 이를 호출해야 하는지"를 담을 수 없습니다. 설명은 모델이 도구를 선택하는 유일한
  // 근거이므로, 여기서는 충분히 길어야 합니다.
  const mcp = JSON.parse(readFileSync(
    new URL('../frontend-mcp.json', import.meta.url), 'utf8',
  ))
  for (const [name, tool] of Object.entries(mcp.servers['customer-service'].tools)) {
    assert.equal(tool.enabled, true, `${name} 没启用`)
    assert.ok(
      String(tool.description).length >= 40,
      `${name} 的描述只有 ${tool.description.length} 字，写不清什么时候该调它`,
    )
  }
})

test('spawn_thinking 按当前前台工具边界路由，且提交后不承诺结果', async () => {
  const { CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION } = await import('../spawn-thinking-tool.mjs')
  // 금액이 관련된 작업은 고객 승인을 기다리며 중단됩니다. 모델이 제출 후 "이미 처리 완료"라고 말하면, 고객이 다시 한 번 승인 여부를 묻게 되어 두 가지 설명이
  // 맞지 않게 됩니다.
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /不要向客户承诺结果|不要说「已经帮您办好了」/)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /当前可见的前台工具能完整完成/)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /只能查询、不能完成后续业务/)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /不要仅因前台没有对应的执行工具就声称系统不支持/)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /本轮必须调用 spawn_thinking/)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /不得让客户自行联系其他渠道/)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /缺少可查询的内部编号不是业务无法办理/)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /不负责判断后台能否完成后续组合操作/)
  assert.doesNotMatch(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /取消订单|退货|换货|修改收货地址|商品|订单号/)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /我来为您处理，请稍等/)
  assert.doesNotMatch(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /后台客服|我提交处理了/)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /spawn_thinking 不代表转人工/)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /尽早使用本工具/)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /\[目标\].*客户最终希望得到的结果/s)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /\[默认保持\]/)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /\[未决事项\]/)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /update_agent_task.*instruction.*同一 task_id/)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /客户原话.*instruction/)
  assert.match(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /由后台结合原上下文解释/)
  assert.doesNotMatch(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /decision|accept|decline/)
  assert.doesNotMatch(CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION, /respond_agent_input/)
})

test('两个域的语音人设都区分业务执行与转人工', () => {
  for (const domain of ['retail', 'airline']) {
    const prompt = readFileSync(new URL(`../assistant/${domain}.md`, import.meta.url), 'utf8')
    assert.match(prompt, /客户只面对你这一位客服/)
    assert.match(prompt, /spawn_thinking 不代表转人工/)
    assert.match(prompt, /只有调用 transfer_to_human 真的转人工时/)
    assert.match(prompt, /本轮必须调用 spawn_thinking/)
    assert.match(prompt, /不能只说没有工具、系统不支持或让客户自行联系其他渠道/)
    assert.match(prompt, /update_agent_task.*原样转达.*新要求/)
    assert.match(prompt, /由后台在同一任务内重新规划、生成预览/)
    assert.doesNotMatch(prompt, /decision|accept|decline|待原任务结束/)
    assert.doesNotMatch(prompt, /respond_agent_input/)
    assert.match(prompt, /不要取消整项任务/)
  }
})

test('前台 MCP 地址由环境变量注入，不写死端口', async () => {
  const raw = readFileSync(new URL('../frontend-mcp.json', import.meta.url), 'utf8')
  const mcp = JSON.parse(raw)
  const url = mcp.servers['customer-service'].url
  assert.match(url, /^\$\{[A-Z_]+\}$/, `url 应是占位符，实际是 ${url}`)
  assert.ok(!raw.includes('127.0.0.1'), '配置文件里不该出现本机地址')
})

// 각 도메인의 허용 목록을 service가 프런트엔드에 제공하는 도구와 하나씩 대조한다.

test('每个域的前台白名单与 service 实现完全一致', () => {
  // 【이 규칙은 테스트에서 발견된 심각한 누락을 막음】인물은 도메인에 따라 바뀌지만 frontend-mcp.json은 하나뿐이며 소매용이므로, 항공 세션에서는 모델이
  // 사용할 수 있는 프론트엔드 도구가 검증 두 개만 남습니다:
  //   허용 목록에는 있지만 항공 도메인에는 구현되지 않아 호출하면 오류가 나는 도구는 list_orders, get_order, check_variant다.
  //   항공에서 구현되었으나 프론트엔드에서 허용되지 않은 것: list_reservations / get_reservation / get_flight_status
  //
  // 즉 항공 고객 서비스는 예약과 비행 정보를 전혀 조회할 수 없습니다. 이 오류는 예외도 보고하지 않습니다 — 모델은 단순히 "그 도구가 없다"고 하고, 그다음에
  // 가짜거나 불가능한 답변을 시작합니다.
  //
  // 저는 "두 개의 도메인 설정이 실제로 격리된다"고 주장했는데, 정책 검색 소스와 서비스의 도구 면만 확인했고 게이트웨이 계층은 확인하지 않았습니다. 하나의 명제가
  // 이런 오류를 영구히 막을 수 있습니다.
  for (const [domain, file] of [
    ['retail', '../frontend-mcp.json'],
    ['airline', '../frontend-mcp.airline.json'],
  ]) {
    const config = JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'))
    const whitelist = Object.keys(config.servers['customer-service'].tools)
    const implemented = frontendToolNames(domain)
    assert.deepEqual(
      whitelist.slice().sort(),
      implemented.slice().sort(),
      `${domain} 的白名单与 service 前台面不一致：`
      + `白名单多出 ${whitelist.filter(n => !implemented.includes(n)).join('/') || '无'}，`
      + `少放行 ${implemented.filter(n => !whitelist.includes(n)).join('/') || '无'}`,
    )
  }
})

test('两个域的白名单确实不同 —— 否则上一条会因为共用一份而假绿', () => {
  const read = file => Object.keys(
    JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'))
      .servers['customer-service'].tools,
  )
  const retail = read('../frontend-mcp.json')
  const airline = read('../frontend-mcp.airline.json')
  assert.notDeepEqual(retail.slice().sort(), airline.slice().sort())
  // 공통 도구 세 개는 본인 확인용 두 개와 상담원 연결용 한 개다.
  // 고객이 상담원 연결을 요청할 때 지체하지 않도록 transfer_to_human을 프런트엔드로 옮겼다. 백엔드로 보내면 A2A 왕복이 한 번 더 필요하다. 고객이
  // 직접 요청했으므로 추가 승인은 필요 없다.
  const shared = retail.filter(name => airline.includes(name))
  assert.deepEqual(shared.slice().sort(),
    ['identity_status', 'transfer_to_human', 'verify_identity'])
})

test('航空白名单里的每个工具都带选用规则说明', () => {
  // description이 모델이 언제 이를 호출할지 결정합니다. 빈 설명은 모델을 추측하게 만듭니다.
  const config = JSON.parse(
    readFileSync(new URL('../frontend-mcp.airline.json', import.meta.url), 'utf8'),
  )
  for (const [name, tool] of Object.entries(config.servers['customer-service'].tools)) {
    assert.ok(tool.description && tool.description.length > 30,
      `${name} 的描述太短，撑不起「什么时候调它」这个作用`)
  }
})

test('航空网关会把白名单换成航空那份', async () => {
  // 설정 재정의가 작동하는지 확인한다. CS_DOMAIN=airline이면 환경 변수가 항공 도메인용 파일을 가리켜야 한다.
  // 여기서는 분기 조건만 검사한다. 게이트웨이를 실제로 시작하면 10초 정도 걸리고 외부 서비스가 필요하다. 항공 도메인의 도구 5개와 윈투항공 policy 검색
  // 소스가 로드되는 것은 브라우저에서 확인했다.
  const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8')
  assert.match(source, /QWEN_AUDIO_FRONTEND_MCP_CONFIG/,
    '没有按域覆盖前台 MCP 配置的代码')
  assert.match(source, /frontend-mcp\.airline\.json/)
  assert.match(source, /CS_DOMAIN === 'airline'/)
})
