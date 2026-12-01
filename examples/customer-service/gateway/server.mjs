// 프론트엔드의 조립 진입점입니다. 시나리오 선택만 수행하며, 프레임워크 로직을 옮기거나 고객 서비스 비즈니스 상태를 Gateway에 포함하지 않습니다.
//
// 네 프로세스 중 가장 얇은 계층입니다. '어떤 역할 정의, 어떤 프론트엔드 도구, 백엔드 에이전트가 어디 있는지' 세 가지를 조립하고 나머지는 프레임워크가 처리합니다.
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadServiceEnvironment } from '../bootstrap/environment.mjs'
import { CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION } from './spawn-thinking-tool.mjs'
import { PolicyKnowledgeProvider } from './policy-knowledge.mjs'
import {
  createCustomerServiceTaskAnnouncementRuntime,
} from './customer-service-announcement-runtime.mjs'

loadServiceEnvironment()
process.env.QWAUDIO_CONFIG_DIR ||= fileURLToPath(new URL('../.runtime', import.meta.url))
process.env.QWAUDIO_DATA_DIR ||= process.env.QWAUDIO_CONFIG_DIR

// `frontend-mcp.json` 파일의 `url` 필드를 플레이스홀더로 설정하여 실제 주소는 여기에서 완성되도록 하세요. 이렇게 하면 환경에 따라 포트가 달라질
// 때 매번 설정 파일을 수정할 필요가 없으므로, 환경별 유연한 배포를 가능하게 합니다.
//
// [sessionId는 프로세스 시작 시 고정되는 알려진 제약사항] server/src/providers/mcp/frontend-mcp-client.mjs:132를
// 확인했습니다. MCP 클라이언트는 설정 내 정적 transport.headers를 사용하며, 프레임워크가 음성 세션별로 파라미터를 주입하지 [않습니다]. 따라서
// sessionId를 포함하지 않으면 모든 통화의 프론트엔드 도구가 service의 기본 세션으로 전달되며, 이는 은밀하게 발생하여 세션 격리는 지원된 것처럼
// 보이지만 실제로는 모두 연결됩니다.
//
// cockpitId가 '어떤 차량'을 나타내는 고정값인 것처럼, sessionId는 '어떤 통화'를 의미하므로 각 통화마다 고유해야 합니다. 이를 실제로 구현하려면
// 프레임워크가 MCP 요청 파라미터를 음성 세션별로 주입할 수 있어야 합니다 — 이는 프레임워크의 역할이며, 예제에서 가상의 격리 계층으로 덮어쓰는 것은 적절하지
// 않습니다.
//
// 현재 형태: 단일 통화 시연. 다중 통화가 동시에 발생하면 동일한 고객 서비스 세션 상태를 공유합니다.
if (!process.env.CS_FRONTEND_MCP_URL) {
  const url = new URL(
    '/mcp/frontend',
    process.env.CS_SERVICE_ORIGIN || 'http://127.0.0.1:3110',
  )
  url.searchParams.set('sessionId', process.env.CS_SESSION_ID || 'default')
  process.env.CS_FRONTEND_MCP_URL = url.toString()
}
process.env.QWEN_AUDIO_FRONTEND_PROFILE ||= fileURLToPath(
  new URL('./frontend-profile.json', import.meta.url),
)

// 역할 설정은 도메인별로 선택합니다. profile의 assistant 필드는 상대 경로이므로 도메인을 변경하려면 전체 profile을 교체해야 합니다 — 두 개의
// 도메인에 각각 별도의 profile을 작성하는 것보다 (두 파일 중 한 줄만 다르며 수정을 놓치기 쉽습니다), 여기서 도메인별 assistant 경로를 덮어쓰는
// 방식이 더 좋습니다. 변수명은 server/src/core/frontend-profile.mjs:164에서 확인했습니다.
process.env.QWEN_AUDIO_AGENT_ASSISTANT_PROFILE_PATH ||= fileURLToPath(
  new URL(`./assistant/${process.env.CS_DOMAIN || 'retail'}.md`, import.meta.url),
)

// 프론트엔드 도구 화이트리스트도 도메인별로 선택해야 합니다.
//
// [실제 테스트에서 발견한 심각한 누락] 도메인별 역할 설정은 적용되었으나 (위 참조), frontend-mcp.json은 리테일용 단일 파일로 고정되어 있어 항공
// 세션에서는 모델이 두 도메인의 프론트엔드 도구 교집합만 보게 됩니다.
//   사용 가능한 항목: verify_identity, identity_status (신원 확인만 가능)
//   화이트리스트에는 정의되어 있으나 구현이 누락된 항목: list_orders, get_order, check_variant (호출 시 오류 발생)
//   구현은 완료되었으나 허용되지 않은 항목: list_reservations, get_reservation, get_flight_status
//
// 즉 항공 고객 서비스는 예약과 비행 정보를 전혀 조회할 수 없습니다. 이전 라운드에서 '두 개의 도메인 구성이 실제로 격리된다'고 주장했을 때, policy 검색
// 소스와 service의 도구 계층만 검증했고 Gateway 계층의 화이트리스트는 확인하지 않았습니다 — 결론을 너무 서둘렀습니다.
//
// QWEN_AUDIO_FRONTEND_MCP_CONFIG는 profile.toolSources.mcp 보다 우선순위가 높으므로
// (frontend-profile.mjs:176) 이를 사용하여 덮어씁니다. 리테일에서는 여전히 frontend-mcp.json을 사용하며, 이는 profile에
// 정의된 내용과 일치합니다. 항공만 별도의 설정을 사용합니다.
if (!process.env.QWEN_AUDIO_FRONTEND_MCP_CONFIG && process.env.CS_DOMAIN === 'airline') {
  process.env.QWEN_AUDIO_FRONTEND_MCP_CONFIG = fileURLToPath(
    new URL('./frontend-mcp.airline.json', import.meta.url),
  )
}

const [
  { createGatewayApplication },
  { createBackendAgentHost },
  { createA2ABackendAdapter },
] = await Promise.all([
  import('qwen-audio-agent/gateway-application'),
  import('qwen-audio-agent/backend-adapter-sdk'),
  import('qwen-audio-agent/a2a-backend-adapter'),
])

function port(value, fallback) {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65_535
    ? parsed
    : fallback
}

// Gateway가 시작될 때 Service가 아직 준비되지 않았을 수 있습니다. 첫 번째 호출이 실패하지 않도록 기다리세요 — 모든 프론트엔드 도구는 Service에
// 의존하므로, Service가 시작되지 않으면 도구 자체가 없는 것과 같습니다.
export async function waitForCustomerService({
  origin = process.env.CS_SERVICE_ORIGIN || 'http://127.0.0.1:3110',
  timeoutMs = 8_000,
  intervalMs = 100,
  fetchImpl = fetch,
} = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const response = await fetchImpl(new URL('/health', origin))
      if (response.ok) return
      lastError = new Error(`Customer Service health returned ${response.status}`)
    } catch (error) {
      lastError = error
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Customer Service is not ready: ${lastError?.message || origin}`)
}

export function startCustomerServiceGateway({
  host = process.env.CS_GATEWAY_HOST || '127.0.0.1',
  port: listenPort = port(process.env.CS_GATEWAY_PORT, 18_889),
  // 한 프로세스 한 도메인: 역할 설정, 정책 검색 소스, 가드 모두 해당 프로세스에서 선택됩니다. 도메인 혼합은 리테일 고객 서비스 담당자가 항공 규정을 조회하게
  // 만들 수 있습니다 — 실제로 확인된 사항으로, policy-knowledge.mjs 파일의 설명을 참조하세요.
  domain = process.env.CS_DOMAIN || 'retail',
  agentCardUrl = process.env.CS_AGENT_CARD_URL
    || 'http://127.0.0.1:3120/.well-known/agent-card.json',
} = {}) {
  const backend = createA2ABackendAdapter({
    agentCardUrl,
    label: 'Customer Service Agent',
    reuseContext: true,
  })
  const agent = createBackendAgentHost(backend, {
    name: 'Customer Service A2A Agent',
  })
  const application = createGatewayApplication({
    agent,
    autoStart: false,
    // 고객 상담의 처리 결과는 이 시나리오 전용 프로토콜이다. 프레임워크가 제공하는 팩토리에서 음성 안내용 표현을 주입해 범용 Gateway/announcement
    // 계층으로 고객 상담의 artifact나 schema가 새지 않게 한다.
    taskAnnouncementFactory: createCustomerServiceTaskAnnouncementRuntime,
    spawnThinkingDescription: CUSTOMER_SERVICE_SPAWN_THINKING_DESCRIPTION,
    // 외부 검색을 끈다. 상담 답변은 domains 아래 해당 도메인의 policy.md와 데이터베이스에서만 가져오며, 각 문장을 세칙의 행 번호나 주문 필드로 추적할
    // 수 있어야 한다.
    //
    // 실제 반품 문의에서 모델이 web_search를 호출하자 쿤밍 생활 정보, 법률 상담, 서예 경매 결과가 나왔다. 밍위안을 다른 이름으로 잘못 검색한 뒤 고객에게
    // 소매 상담 세칙을 직접 보라고 안내했지만 해당 세칙은 이미 domains/retail/policy.md에 있었다.
    //
    // 모델은 범용이고 비용이 낮은 web_search를 먼저 사용하면 knowledge를 조회하지 않는다. policy 검색을 사용하게 하려면 web_search를 꺼야
    // 한다.
    //
    // 차량용 어시스턴트에는 날씨와 교통 상황을 확인하는 데 외부 정보가 필요하므로 두 도구를 유지한다. 고객 상담과의 차이는 시나리오의 규모가 아니라 필요한 정보를 내부
    // 자료로 모두 얻을 수 있는지에 있다.
    webSearchProvider: null,
    // urlFetcher의 기본값은 new SafeUrlFetcher()이므로 항상 참이고 fetch_url이 노출된다. web_search를 꺼도 외부 조회를 막으려면
    // urlFetcher도 함께 꺼야 한다.
    urlFetcher: null,
    // 외부 검색을 끌 때는 모델이 조회할 정확한 자료를 제공해야 한다. 그렇지 않으면 고객에게 되묻거나 상식으로 답을 지어낸다. 실제로 소매 고객 상담 세칙을 확인해야
    // 한다고 말한 뒤 자료를 찾지 못한 적이 있다.
    knowledgeRetrievalProvider: new PolicyKnowledgeProvider({ domain }),
    // 고객 프로필을 끈다. 상담 전화마다 고객이 다르다.
    //
    // 프레임워크의 기본 Markdown 공급자는 .runtime/USER.md와 MEMORY.md를 읽고 쓰며, 그 내용은
    // realtime-session-runtime.mjs의 memories를 통해 모델 컨텍스트에 들어간다.
    // conversation/preference-promoter.mjs가 기본적으로 꺼져 있어 자동 기록되지는 않지만 USER.md에 누군가 한 줄만 추가해도 모든 고객
    // 통화의 프롬프트에 포함되어 고객 정보가 섞인다.
    //
    // 차량에서는 차 한 대에 차주 한 사람이 대응하므로 “24도를 선호한다는 걸 기억해 줘”가 적절하다. 고객 상담은 통화마다 격리하고, 이번 통화의 본인 확인 결과와
    // 데이터베이스에서만 고객 정보를 가져온다.
    memoryProvider: null,
  })
  const server = application.start({ host, port: listenPort })
  let closePromise = null

  return {
    application,
    agent,
    server,
    close() {
      if (closePromise) return closePromise
      closePromise = (async () => {
        try {
          await application.close()
        } finally {
          await agent.close()
        }
      })()
      return closePromise
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await waitForCustomerService()
  const runtime = startCustomerServiceGateway()
  runtime.server.once('listening', () => {
    const address = runtime.server.address()
    console.log(`Customer Service Gateway listening on http://${address.address}:${address.port}`)
  })
  const close = async () => {
    await runtime.close()
    process.exit(0)
  }
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
}
