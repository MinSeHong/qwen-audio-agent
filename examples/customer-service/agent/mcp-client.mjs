import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js'

// 백엔드 에이전트는 /mcp/backend에서 전체 도구를 사용한다. 프런트엔드는 /mcp/frontend에서 허용 목록의 일부만 받는다. 두 경로 모두 같은
// executor를 사용한다.
export class ServiceMcpTools {
  constructor({
    origin = 'http://127.0.0.1:3110',
    sessionId = 'default',
  } = {}) {
    this.url = new URL('/mcp/backend', origin)
    this.url.searchParams.set('sessionId', sessionId)
    this.client = null
    this.connecting = null
    this.definitions = null
  }

  async list() {
    await this.start()
    if (!this.definitions) {
      const output = await this.client.listTools()
      this.definitions = Object.freeze((output.tools || []).map(tool => Object.freeze({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        // `annotations`를 포함해야 합니다: `executor` 내의 `monetaryHint`/`destructiveHint`가 이 액션이
        // `auth_required`를 거쳐야 하는지 여부를 결정합니다. 이를 잃어버리면 Agent는 「주문 조회」와「환불」을 구분할 수 없습니다.
        annotations: tool.annotations,
      })))
    }
    return this.definitions
  }

  async context({ signal } = {}) {
    const url = new URL('/api/service/context', this.url)
    url.search = this.url.search
    const response = await fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)].filter(Boolean)),
    })
    if (!response.ok) throw new Error(`Customer service context unavailable (${response.status})`)
    return response.json()
  }

  // Reset/new-customer replaces this ID. Do not carry a previous customer's
  // model history into the freshly initialized business session.
  async conversationId({ signal } = {}) {
    const context = await this.context({ signal })
    if (!context.conversationId) throw new Error('Customer service context is missing')
    return context.conversationId
  }

  async start() {
    if (this.client) return this
    if (this.connecting) return this.connecting
    this.connecting = (async () => {
      const client = new Client({
        name: 'qwen-audio-agent-customer-service-agent',
        version: '1.0.0',
      })
      await client.connect(new StreamableHTTPClientTransport(this.url))
      this.client = client
      return this
    })().finally(() => {
      this.connecting = null
    })
    return this.connecting
  }

  async call(name, args = {}, { signal } = {}) {
    await this.start()
    const output = await this.client.callTool({
      name,
      arguments: args,
    }, undefined, { signal })
    const content = (output.content || [])
      .filter(part => part.type === 'text')
      .map(part => part.text)
      .join('\n')
      .trim()
    // 도구 비즈니스 거부 (예: "환불 기한 초과", "주문이 pending 아님")는 예외가 아닙니다. `isError=false`와 텍스트 반환을 통해 에이전트가
    // 이를 이해하고 고객에게 전달할 수 있도록 합니다. 실제 실행 실패만 `isError=true`로 처리합니다.
    if (output.isError) throw new Error(content || `Customer service tool ${name} failed`)
    return {
      content: content || '操作已完成',
      data: output.structuredContent || {},
    }
  }

  async close() {
    const client = this.client
    this.client = null
    this.definitions = null
    await client?.close()
  }

  async revokeApproval(token) {
    const url = new URL('/api/service/approvals/revoke', this.url)
    url.search = this.url.search
    const response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }), signal: AbortSignal.timeout(5_000),
    })
    if (!response.ok) throw new Error('Failed to revoke customer service approval')
  }
}
