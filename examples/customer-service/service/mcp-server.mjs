import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { toolDefinitions } from './tools/registry.mjs'
import { DEFAULT_DOMAIN } from './state-store.mjs'

function errorResult(error) {
  return {
    content: [{ type: 'text', text: error?.message || String(error) }],
    isError: true,
  }
}

// 하나의 Surface와 하나의 MCP 서버 인스턴스를 사용합니다. 둘은 동일한 서비스를 공유하며, 차이점은 `tools/list`가 반환하는 목록과
// `execute` 호출 시 전달되는 Surface에 있습니다.
export function createCustomerServiceMcpServer({
  service,
  sessionId = 'default',
  surface = 'backend',
  // 도구 목록은 도메인별로 선택한다. 도메인을 생략하면 이 프로세스 그룹의 CS_DOMAIN을 따른다. retail을 고정하면 CS_DOMAIN=airline으로
  // 시작한 service가 항공 상담원에게 소매 도구를 제공하게 된다.
  domain = DEFAULT_DOMAIN,
} = {}) {
  if (!service?.execute) throw new TypeError('MCP server requires a customer service')
  if (surface !== 'frontend' && surface !== 'backend') {
    throw new TypeError(`Unknown tool surface: ${surface}`)
  }
  const definitions = () => service.scenarios?.owns(sessionId)
    ? service.scenarios.definitions(sessionId, surface) : toolDefinitions(surface, domain)
  const server = new Server({
    name: `qwen-audio-agent-customer-service-${surface}`,
    version: '1.0.0',
  }, { capabilities: { tools: {} } })

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: definitions() }))

  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      // 면내 검증은 `tools/list`에만 의존하면 안 됩니다. 클라이언트가 목록에 없는 이름도 직접 호출할 수 있기 때문입니다. 이 검사가 없으면 프론트엔드가 백엔드
      // 전용 쓰기 도구를 호출하게 되어 화이트리스트가 무의미해집니다.
      if (!definitions().some(tool => tool.name === request.params.name)) {
        throw new Error(`Tool is not available on this MCP surface: ${request.params.name}`)
      }
      const output = await service.execute(
        request.params.name,
        request.params.arguments || {},
        { sessionId, surface },
      )
      return {
        content: [{ type: 'text', text: output.content }],
        structuredContent: {
          stateVersion: output.stateVersion,
          changed: output.changed,
          ...output.data,
        },
      }
    } catch (error) {
      return errorResult(error)
    }
  })

  return server
}
