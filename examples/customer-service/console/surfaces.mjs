import { toolDefinitions } from '../service/tools/registry.mjs'

// 프론트엔드/백엔드 목록 자동 제안.
//
// [왜 이 항목에는 모델을 호출하지 않는가] 모든 판단 기준은 이미 manifest에 있는 사실에서 유래합니다: readOnlyHint /
// destructiveHint / monetaryHint, 매개변수 개수, approval_token 존재 여부. 이러한 것은 확정된 것이므로 규칙으로 추론하는 것이
// 모델에 맡기는 것보다 훨씬 안정적입니다 — order_rules 에서의 실제 테스트는 규칙으로 처리할 수 있는 부분은 모델을 사용하지 않아야 함을 보여줍니다.
//
// 관리자가 보는 것은「제안 + 이유 + 변경 결과」이며 확정된 사실이 아닙니다. 각 항목은 뒤집을 수 있으며 뒤집을 때 그 비용을 표시합니다.

const FRONTEND = 'frontend'
const BACKEND = 'backend'

// 판단 기준은 우선순위로 정렬되며 첫 번째에 맞는 대로 결정합니다. 순서를 임의로 바꾸지 않아야 합니다: 「금전적 결과」가 반드시 「단일 단계 읽기 전용」보다 먼저
// 판단되어야 하며, 그렇지 않으면 금전을 다루면서도 읽기 전용인 도구(만약 있다면)가 프론트엔드로 잘못 분류될 수 있습니다.
const RULES = Object.freeze([
  {
    id: 'needs_approval',
    surface: BACKEND,
    match: tool => hasApprovalToken(tool),
    why: '两段式批准工具。它要通过 auth_required 挂起等客户批准，'
      + '而前台工具没有挂起机制。',
    ifOverridden: '前台直出会绕过 auth_required —— 客户的同意就只能靠 prompt 约束，'
      + '而那守不住（实测身份核验曾 0%）。',
  },
  {
    id: 'monetary',
    surface: BACKEND,
    match: tool => tool.annotations?.monetaryHint,
    why: '涉及金钱。退错款收不回来。',
    ifOverridden: '前台直出意味着没有批准挂起，退款可能在客户没同意时就发生。',
  },
  {
    id: 'destructive',
    surface: BACKEND,
    match: tool => tool.annotations?.destructiveHint,
    why: '不可逆动作。',
    ifOverridden: '前台直出后这个动作一旦执行就无法撤销，而确认只能靠模型自觉。',
  },
  {
    id: 'read_only',
    surface: FRONTEND,
    match: tool => tool.annotations?.readOnlyHint,
    why: '只读查询。放前台省掉一次后台往返，语音里这段延迟客户能感知。',
    ifOverridden: '走后台会有 1~3 秒静默。只读查询在客服通话里很高频，'
      + '每次都等后台会明显拖慢节奏。',
  },
  {
    id: 'single_step_write',
    surface: FRONTEND,
    match: tool => countRequired(tool) <= 2,
    why: '一次调用设完一件事，且不涉及金钱或不可逆后果。',
    ifOverridden: '走后台会有可感知的延迟，但不影响正确性。',
  },
])

function hasApprovalToken(tool) {
  return Boolean(tool.inputSchema?.properties?.approval_token)
}

function countRequired(tool) {
  const required = tool.inputSchema?.required
  return Array.isArray(required) ? required.length : 0
}

export function suggestSurfaces(tools = toolDefinitions(BACKEND)) {
  return tools.map(tool => {
    const rule = RULES.find(entry => entry.match(tool))
    // 백엔드로 fallback: 어떤 판단 기준도 맞지 않으면 이 도구의 성격이 명확하지 않다는 뜻이며, 「명확하지 않을 때」백엔드로 보내는 것은 느리지만 프론트엔드로
    // 보내면 보호를 우회할 수 있습니다.
    const chosen = rule || {
      id: 'unknown',
      surface: BACKEND,
      why: '无法从 manifest 判断性质，保守放后台。',
      ifOverridden: '性质不明的工具放前台可能绕过尚未识别的保护。',
    }
    return Object.freeze({
      name: tool.name,
      title: tool.title,
      // 내보낼 때는 manifest의 전체 description을 반드시 유지해야 합니다. 첫 버전에서는 title만 작성했는데, 관리자가 스위치를 건드리면 「언제
      // 호출하는지, 결과를 어떻게 읽는지」와 같은 설명이 모두 지워집니다.
      description: tool.description || tool.title || tool.name,
      suggested: chosen.surface,
      ruleId: chosen.id,
      why: chosen.why,
      ifOverridden: chosen.ifOverridden,
      facts: Object.freeze({
        readOnly: Boolean(tool.annotations?.readOnlyHint),
        destructive: Boolean(tool.annotations?.destructiveHint),
        monetary: Boolean(tool.annotations?.monetaryHint),
        requiredParams: countRequired(tool),
        twoPhase: hasApprovalToken(tool),
      }),
    })
  })
}

// 제안(관리자의 뒤집기를 포함)을 gateway/frontend-mcp.json의 내용으로 렌더링합니다. overrides는 { cancel_order:
// 'frontend' }와 같은 형식을 따릅니다.
export function buildFrontendMcp(suggestions, {
  overrides = {},
  serverUrl = '${CS_FRONTEND_MCP_URL}',
} = {}) {
  const tools = {}
  for (const item of suggestions) {
    const surface = overrides[item.name] || item.suggested
    if (surface !== FRONTEND) continue
    tools[item.name] = {
      enabled: true,
      description: item.description || item.title || item.name,
    }
  }
  return {
    version: 1,
    servers: {
      'customer-service': {
        enabled: true,
        url: serverUrl,
        tools,
      },
    },
  }
}

// 추천 설정을 변경할 때의 영향을 정리한다. 설정을 내보내기 전에 관리자에게 보여 주어 어떤 변화가 생길지 미리 확인하게 한다.
export function overrideWarnings(suggestions, overrides = {}) {
  const warnings = []
  for (const item of suggestions) {
    const chosen = overrides[item.name]
    if (!chosen || chosen === item.suggested) continue
    warnings.push({
      name: item.name,
      from: item.suggested,
      to: chosen,
      // 백엔드에서 실행하도록 권장한 도구를 프런트엔드로 옮길 때 보안 문제가 생긴다. 반대로 프런트엔드용 도구를 백엔드로 옮기는 것은 성능에만 영향을 준다.
      severity: item.suggested === BACKEND && chosen === FRONTEND ? 'risk' : 'slowdown',
      detail: item.ifOverridden,
    })
  }
  return warnings
}
