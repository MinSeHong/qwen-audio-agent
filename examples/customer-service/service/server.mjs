// 이 시나리오의 업무 인프라가 상담 상태를 UI에 전달하고 두 MCP 도구 인터페이스를 제공한다. 게이트웨이 구성 요소나 qwen-audio-agent의 공통 계층에
// 속하지 않는다.
import { createServer } from 'node:http'
import { pathToFileURL, fileURLToPath } from 'node:url'
import {
  StreamableHTTPServerTransport,
} from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CustomerService } from './service.mjs'
import { createCustomerServiceMcpServer } from './mcp-server.mjs'
import { loadServiceEnvironment } from '../bootstrap/environment.mjs'
import { TauScenarios } from '../benchmark/tau-scenarios.mjs'

const MAX_JSON_BYTES = 64 * 1024

function sessionOf(request, url, body = {}) {
  return String(
    request.headers['x-service-session']
    || url.searchParams.get('sessionId')
    || body.sessionId
    || 'default',
  )
}

function json(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
  })
  response.end(body)
}

async function readJson(request, maxBytes = MAX_JSON_BYTES) {
  let total = 0
  const chunks = []
  for await (const chunk of request) {
    total += chunk.length
    // 상한선이 병합 전에 적용됩니다: 먼저 concat를 수행한 후 판단하면, 하나의 매우 큰 요청이 이미 메모리에 들어갑니다.
    if (total > maxBytes) throw new Error('Request body is too large')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

class CustomerServiceServer {
  constructor({ host = '127.0.0.1', port = 3110, service,
    testMode = process.env.CS_TEST_MODE === '1', testToken = process.env.CS_TEST_TOKEN,
    tauRoot = process.env.CS_TAU2_ROOT, tauPython = process.env.CS_TAU2_PYTHON } = {}) {
    this.host = host
    this.port = port
    this.service = service || new CustomerService()
    if (testMode) {
      if (!['127.0.0.1', 'localhost', '::1'].includes(host) || !testToken) {
        throw new Error('Test mode requires loopback binding and CS_TEST_TOKEN')
      }
      this.service.scenarios ||= new TauScenarios({ root: tauRoot, python: tauPython })
      this.testToken = testToken
    }
    this.server = createServer((request, response) => {
      this.#route(request, response).catch(error => {
        if (!response.headersSent) json(response, 500, { error: error.message })
      })
    })
  }

  get origin() {
    return `http://${this.host}:${this.port}`
  }

  async start() {
    await new Promise(resolve => this.server.listen(this.port, this.host, resolve))
    const address = this.server.address()
    if (address && typeof address === 'object') this.port = address.port
    return this
  }

  async close() {
    await new Promise(resolve => this.server.close(resolve))
    this.service.scenarios?.close()
  }

  async #route(request, response) {
    const url = new URL(request.url, this.origin)

    if (url.pathname.startsWith('/api/test/')) {
      if (!this.testToken) { json(response, 404, { error: 'Test mode disabled' }); return }
      if (request.headers.authorization !== `Bearer ${this.testToken}` || request.headers.origin) {
        json(response, 403, { error: 'Test authorization required; browser origins are not allowed' }); return
      }
      try {
        let result
        if (url.pathname === '/api/test/scenarios/load' && request.method === 'POST') {
          result = await this.service.scenarios.load(await readJson(request, 16 * 1024 * 1024))
        } else if (url.pathname === '/api/test/scenarios/snapshot' && request.method === 'GET') {
          result = await this.service.scenarios.snapshot(url.searchParams.get('sessionId'))
        } else if (url.pathname === '/api/test/scenarios' && request.method === 'DELETE') {
          result = await this.service.scenarios.release(url.searchParams.get('sessionId'))
        } else { json(response, 404, { error: 'Unknown test endpoint' }); return }
        json(response, 200, result)
      } catch (error) { json(response, 400, { error: error.message }) }
      return
    }

    if (url.pathname === '/api/service/context' && request.method === 'GET') {
      const sessionId = sessionOf(request, url)
      const context = this.service.scenarios?.owns(sessionId) ? this.service.scenarios.context(sessionId) : null
      json(response, 200, context ? { domain: context.domain, policy: context.policy,
        toolset: context.toolset, version: context.version, conversationId: sessionId,
        verifiedIdentity: context.verifiedIdentity || null }
        : { conversationId: this.service.conversationId(sessionId) })
      return
    }

    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers':
          'content-type, x-service-session, mcp-protocol-version, mcp-session-id',
      })
      response.end()
      return
    }

    if (url.pathname === '/health' && request.method === 'GET') {
      json(response, 200, { ok: true })
      return
    }

    // UI에 업무 상태를 제공한다. 대화 상태는 별도 GCP 채널로 전달하므로 Gateway는 주문 구조를 받거나 해석하지 않는다.
    if (url.pathname === '/api/service/state' && request.method === 'GET') {
      json(response, 200, await this.service.snapshot(
        sessionOf(request, url), url.searchParams.get('domain') || undefined,
      ))
      return
    }

    if (url.pathname === '/api/service/events' && request.method === 'GET') {
      this.#events(request, response, sessionOf(request, url))
      return
    }

    if (url.pathname === '/api/service/approvals/revoke' && request.method === 'POST') {
      const body = await readJson(request)
      json(response, 200, { revoked: this.service.revokeApproval(sessionOf(request, url, body), body.token) })
      return
    }

    if (url.pathname === '/api/service/reset' && request.method === 'POST') {
      const body = await readJson(request)
      const session = sessionOf(request, url, body)
      json(response, 200, { version: this.service.reset(session, body.domain) })
      return
    }

    // 다른 고객으로 전환합니다. `reset` 과의 차이점은 오직 의미론적 차이에 있습니다:
    //   이 고객의 모든 작업을 되돌리거나, 동일한 고객인가요?
    //   new-customer는 다른 고객으로 바꾸고 이전 상호작용을 초기화한다. 두 엔드포인트 모두 데이터베이스를 재생성하지만 화면 안내가 다르다.
    // new-customer에서는 대화 기록은 지울 수 없다는 점도 알린다.
    if (url.pathname === '/api/service/new-customer' && request.method === 'POST') {
      const body = await readJson(request)
      const session = sessionOf(request, url, body)
      json(response, 200, this.service.newCustomer(session, body.domain))
      return
    }

    // 출구 감사: 고객 서비스 팀의 말한 내용을 규정된 금지 사항에 위반되는지 확인합니다.
    //
    // 왜 엔드포인트로 만들었는지, 왜 인터페이스가 직접 조회하지 않는지: 감사에는 세 가지 요소가 필요합니다. (1) 데이터베이스(타인의 정보와 유효한 송장 번호 존재
    // 여부 판정), (2) 검증 상태, (3) guards 설정값(숫자의 출처 판정). 이 세 가지는 모두 서비스 측에 있습니다. 브라우저로 옮기면 데이터베이스와 설정을
    // 모두 전달해야 하며, 규칙이 두 개로 나뉘게 되어 결국 분산 문제가 발생합니다.
    if (url.pathname === '/api/service/audit' && request.method === 'POST') {
      const body = await readJson(request)
      const session = sessionOf(request, url, body)
      json(response, 200, this.service.auditOutput(session, body.text))
      return
    }

    const surface = url.pathname === '/mcp/frontend'
      ? 'frontend'
      : url.pathname === '/mcp/backend'
        ? 'backend'
        : null
    if (surface && request.method === 'POST') {
      await this.#mcp(request, response, sessionOf(request, url), surface)
      return
    }
    if (surface) {
      json(response, 405, { error: 'MCP surface accepts POST only' })
      return
    }

    json(response, 404, { error: 'Not found' })
  }

  #events(request, response, sessionId) {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    })
    const send = snapshot => {
      response.write(`data: ${JSON.stringify(snapshot)}\n\n`)
    }
    // 현재 스냅샷을 먼저 푸시합니다: 새로 연결된 UI가 다음 상태 변경까지 기다리지 않고 즉시 콘텐츠를 표시해야 합니다.
    send(this.service.snapshot(sessionId))
    const unsubscribe = this.service.subscribe(sessionId, send)
    request.once('close', unsubscribe)
  }

  async #mcp(request, response, sessionId, surface) {
    const server = createCustomerServiceMcpServer({
      service: this.service,
      sessionId,
      surface,
    })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    })
    await server.connect(transport)
    const cleanup = () => {
      transport.close().catch(() => {})
      server.close().catch(() => {})
    }
    response.once('close', cleanup)
    try {
      await transport.handleRequest(request, response)
    } finally {
      if (response.writableEnded) cleanup()
    }
  }
}

export async function startCustomerServiceServer(options = {}) {
  return new CustomerServiceServer(options).start()
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : ''
if (entry === import.meta.url) {
  loadServiceEnvironment()
  // 도구 호출 로그는 서비스 프로세스로 실행할 때만 기록한다. 단위 테스트에서 import했을 때는 디스크에 쓰지 않는다. 두 도메인의 호출을 구분할 수 있도록 파일을
  // 나눈다.
  //
  // 결과는 .runtime-logs/에 저장한다. .gitignore의 .runtime-* 디렉터리 패턴에 포함되므로 커밋되지 않는다. 확인 방법은 다음과 같다.
  //   tail -f examples/customer-service/.runtime-logs/tools-airline.jsonl
  process.env.CS_TOOL_LOG ||= fileURLToPath(new URL(
    `../.runtime-logs/tools-${process.env.CS_DOMAIN || 'retail'}.jsonl`,
    import.meta.url,
  ))
  const server = await startCustomerServiceServer({
    host: process.env.CS_SERVICE_HOST || '127.0.0.1',
    port: Number(process.env.CS_SERVICE_PORT) || 3110,
  })
  console.log(`Customer service listening on ${server.origin}`)
  console.log(`  工具调用日志 → ${process.env.CS_TOOL_LOG}`)
  const close = async () => {
    await server.close()
    process.exit(0)
  }
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
}
