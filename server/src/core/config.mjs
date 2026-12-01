import { dirname, resolve } from 'path'
import { fileURLToPath } from 'url'
import {
  loadRuntimeEnvironment,
} from '../../../shared/runtime-environment.mjs'
import { defaultBackendWorkspace } from '../../../shared/runtime-paths.mjs'
import {
  backendDefinition,
  backendNames,
  effectiveBackendPermissionMode,
  normalizeBackendProtocol,
  resolveBackendOwnership,
} from '../../../shared/backend/catalog.mjs'
import {
  resolveRealtimeFrontendConfiguration,
} from '../../../shared/realtime-provider-catalog.mjs'
import {
  normalizeMemoryProviderSelection,
} from '../../../shared/memory-provider-catalog.mjs'
import {
  loadFrontendProfile,
  resolveFrontendProfileConfiguration,
} from './frontend-profile.mjs'
import { resolveWebSearchConfiguration } from '../../../shared/web-search-configuration.mjs'
export { resolveWebSearchConfiguration } from '../../../shared/web-search-configuration.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const sourceRoot = resolve(here, '../../..')
const root = process.env.QWEN_AUDIO_AGENT_RUNTIME_ROOT || sourceRoot
const runtimeEnvironment = loadRuntimeEnvironment({ root })

export function numberSetting(value, fallback, {
  min = Number.NEGATIVE_INFINITY,
  max = Number.POSITIVE_INFINITY,
} = {}) {
  if (value === null || value === undefined) return fallback
  const source = typeof value === 'string' ? value.trim() : value
  if (source === '') return fallback
  const parsed = Number(source)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

function featureEnabled(value) {
  return !['0', 'false', 'no', 'off'].includes(
    String(value || '').trim().toLowerCase(),
  )
}

export function resolveDisabledFrontendTools(env = process.env) {
  return [
    ...(!featureEnabled(env.QWEN_AUDIO_SCHEDULE_TOOL_ENABLED)
      ? ['schedule_reminder'] : []),
    ...(!featureEnabled(env.QWEN_AUDIO_WEB_TOOLS_ENABLED)
      ? ['web_search', 'fetch_url'] : []),
    ...(!featureEnabled(env.QWEN_AUDIO_KNOWLEDGE_TOOL_ENABLED)
      ? ['knowledge'] : []),
    ...(!featureEnabled(env.QWEN_AUDIO_NOTES_TOOL_ENABLED)
      ? ['notes'] : []),
    ...(!featureEnabled(env.QWEN_AUDIO_RECALL_TOOL_ENABLED)
      ? ['recall'] : []),
  ]
}

// GPT-Live 1 timing overrides in milliseconds; a key left unset keeps the
// adapter's default. The floor keeps an idle timer from never ending a turn.
const GPT_LIVE_1_TIMING_SETTINGS = Object.freeze({
  outputIdleMs: 'GPT_LIVE_1_OUTPUT_IDLE_MS',
  wordGapMs: 'GPT_LIVE_1_WORD_GAP_MS',
  inputSegmentGapMs: 'GPT_LIVE_1_INPUT_SEGMENT_GAP_MS',
  inputIdleMs: 'GPT_LIVE_1_INPUT_IDLE_MS',
})

export function resolveGptLive1Timing(env = process.env) {
  return Object.fromEntries(Object.entries(GPT_LIVE_1_TIMING_SETTINGS)
    .map(([key, name]) => [key, numberSetting(env[name], undefined, { min: 100, max: 10_000 })])
    .filter(([, value]) => value !== undefined))
}

export function resolveBackendWorkspace(
  protocol,
  env = process.env,
  dataDirectory = runtimeEnvironment.dataDirectory,
) {
  const definition = backendDefinition(protocol)
  if (!definition?.workspaceEnvironment) {
    throw new Error(`后台 ${protocol} 没有 workspace 配置`)
  }
  const configured = env[definition.workspaceEnvironment]
  return configured
    ? resolve(root, configured)
    : defaultBackendWorkspace(dataDirectory, env, root)
}

export function resolveAcpArgs(value) {
  return resolveCommandArgs(value, 'ACP_ARGS')
}

export function resolveCommandArgs(value, label = 'ARGS') {
  const source = String(value || '').trim()
  if (!source) return []
  if (source.startsWith('[')) {
    let parsed
    try {
      parsed = JSON.parse(source)
    } catch {
      throw new Error(`${label} 不是有效的 JSON 数组`)
    }
    if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string')) {
      throw new Error(`${label} 必须是字符串组成的 JSON 数组`)
    }
    return parsed
  }
  return source.split(/\s+/)
}

function backendModelName(value) {
  const model = String(value || '').trim()
  const separator = model.indexOf('/')
  return separator >= 0 ? model.slice(separator + 1) : model
}

export function resolveBackendModels(env = process.env) {
  const configured = String(
    env.QWEN_AUDIO_AGENT_BACKEND_MODEL || '',
  ).trim()
  const common = configured.toLowerCase() === 'auto' ? '' : configured
  const name = backendModelName(common)
  return {
    common,
    openCode: common ? `alibaba-cn/${name}` : '',
    openClaw: common ? `bailian/${name}` : '',
    qoder: common,
    qwen: common,
    minimax: common,
    kimi: common,
    hermes: common,
    codeBuddy: common,
    codex: common,
    claude: common,
    deepSeekHarness: String(
      common || env.DEEPSEEK_HARNESS_MODEL || '',
    ).trim(),
    pi: common,
    muse: common,
    acp: common,
    llm: common,
  }
}

function defaultLlmBaseUrl(env = process.env) {
  if (String(env.OPENAI_API_KEY || '').trim()
    && !String(env.DASHSCOPE_API_KEY || '').trim()) {
    return 'https://api.openai.com/v1'
  }
  return 'https://dashscope.aliyuncs.com/compatible-mode/v1'
}

const configuredAgentProtocol = normalizeBackendProtocol(
  process.env.AGENT_PROTOCOL,
)
const configuredBackendDefinition = backendDefinition(configuredAgentProtocol)
if (configuredAgentProtocol && !configuredBackendDefinition) {
  throw new Error(
    `不支持的后台 Agent：${configuredAgentProtocol}`
    + `（可选 ${backendNames().join('、')}）`,
  )
}
const backendOwnership = configuredAgentProtocol
  ? resolveBackendOwnership(configuredAgentProtocol, {
      baseUrlConfigured: Boolean(
        configuredBackendDefinition.baseUrlEnvironment
        && String(
          process.env[configuredBackendDefinition.baseUrlEnvironment] || '',
        ).trim()
      ),
      requestedOwnership: process.env.QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP,
    })
  : 'owned'
const backendModels = resolveBackendModels()
const museArgs = resolveCommandArgs(process.env.MUSE_CODE_ARGS, 'MUSE_CODE_ARGS')
const museConfiguredWorkspace = String(
  process.env.MUSE_CODE_WORKSPACE || '',
).trim()
const museHostWorkspace = resolveBackendWorkspace('muse')
const museWorkspaceRoot = museConfiguredWorkspace
  ? process.platform === 'win32'
    ? museConfiguredWorkspace
    : resolve(root, museConfiguredWorkspace)
  : museHostWorkspace
const managedOpenClawBailian = (
  configuredAgentProtocol === 'openclaw'
  && Boolean(backendModels.common)
  && Boolean(process.env.DASHSCOPE_API_KEY)
  && !process.env.OPENCLAW_CONFIG_PATH
)
const requestedBackendPermissionMode = String(
  process.env.QWEN_AUDIO_AGENT_BACKEND_PERMISSION_MODE || 'native',
).toLowerCase()
if (
  configuredAgentProtocol
  && !['native', 'full'].includes(requestedBackendPermissionMode)
) {
  throw new Error(
    `不支持的后台权限模式：${requestedBackendPermissionMode}（可选 native、full）`,
  )
}
// 권한 승인 절차가 없는 백엔드(alwaysFullPermission, 예: Pi)는 설정과 관계없이 full로 실행된다. 실제 적용되는 모드로 정규화해 상태
// 검사에도 같은 값을 보고한다.
const backendPermissionMode = effectiveBackendPermissionMode(
  configuredAgentProtocol,
  requestedBackendPermissionMode,
)
const requestedAgentProtocol = configuredAgentProtocol
const sharedBackendAgent = String(
  process.env.QWEN_AUDIO_AGENT_BACKEND_AGENT || '',
).trim()
function legacyBackendAgent(value, legacyDefault) {
  const selected = String(value || '').trim()
  return selected === legacyDefault ? 'qwen-audio-agent-backend' : selected
}

export function resolveOpenCodeCoordinatorAgent(env = process.env) {
  const selected = String(
    env.QWEN_AUDIO_AGENT_BACKEND_AGENT
    || env.OPENCODE_COORDINATOR_AGENT
    || '',
  ).trim()
  return [
    'qwen-audio-agent-backend',
    'qwen-audio-agent-coordinator',
  ].includes(selected) ? '' : selected
}

const realtimeFrontend = resolveRealtimeFrontendConfiguration(process.env)
const webSearch = resolveWebSearchConfiguration(process.env)
const loadedFrontendProfile = loadFrontendProfile({
  filePath: process.env.QWEN_AUDIO_FRONTEND_PROFILE,
})
const frontendProfileConfiguration = resolveFrontendProfileConfiguration({
  profile: loadedFrontendProfile,
  env: process.env,
  defaultAssistantProfilePath: runtimeEnvironment.assistantProfilePath,
  baseDirectory: root,
})

export const config = {
  root,
  configDirectory: runtimeEnvironment.configDirectory,
  dataDirectory: runtimeEnvironment.dataDirectory,
  stateDirectory: runtimeEnvironment.stateDirectory,
  cacheDirectory: runtimeEnvironment.cacheDirectory,
  // Optional read-only hosting of assets owned by an embedding client.
  webSkinsDirectory: process.env.QWEN_AUDIO_WEB_SKINS_DIR
    ? resolve(process.env.QWEN_AUDIO_WEB_SKINS_DIR)
    : '',
  host: process.env.HOST || '127.0.0.1',
  // PORT=0 lets an embedded host (e.g. the desktop app) fall back to a
  // random loopback port and learn it from the child process report.
  port: String(process.env.PORT || '').trim() === '0'
    ? 0
    : numberSetting(process.env.PORT, 3101, { min: 1, max: 65535 }),
  audioProvider: realtimeFrontend.active.provider,
  realtimeModelCatalogs: realtimeFrontend.modelCatalogs,
  realtimeConfigSignature: realtimeFrontend.active.signature,
  realtimeCredential: realtimeFrontend.credential,
  realtimeEndpoint: realtimeFrontend.active.endpoint,
  realtimeModel: realtimeFrontend.active.model,
  realtimeVoice: realtimeFrontend.active.voice,
  // The Responses model GPT-Live 1 delegates reasoning and tool calls to.
  gptLive1DelegationModel: String(process.env.GPT_LIVE_1_DELEGATION_MODEL || '').trim(),
  gptLive1Timing: resolveGptLive1Timing(),
  webSearchProvider: webSearch.provider,
  webSearchMcpUrl: webSearch.mcpUrl,
  webSearchMcpToken: webSearch.mcpToken,
  webSearchMcpTool: webSearch.mcpTool,
  frontendDisabledTools: resolveDisabledFrontendTools(process.env),
  frontendProfile: frontendProfileConfiguration.frontendProfile,
  frontendMcpConfigPath: frontendProfileConfiguration.frontendMcpConfigPath,
  frontendOpenApiConfigPath: frontendProfileConfiguration.frontendOpenApiConfigPath,
  allowedOrigins: String(process.env.QWEN_AUDIO_AGENT_ALLOWED_ORIGINS || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean),
  tailnet: ['1', 'true', 'yes', 'on'].includes(
    String(process.env.QWEN_AUDIO_GATEWAY_TAILNET || '').trim().toLowerCase(),
  ),
  lan: ['1', 'true', 'yes', 'on'].includes(
    String(process.env.QWEN_AUDIO_GATEWAY_LAN || '').trim().toLowerCase(),
  ),
  gatewayLanHost: String(
    process.env.QWEN_AUDIO_GATEWAY_LAN_HOST || '',
  ).trim(),
  authSecret: process.env.QWEN_AUDIO_AGENT_AUTH_SECRET || '',
  identityMode: (
    process.env.QWEN_AUDIO_AGENT_IDENTITY_MODE || 'personal'
  ).toLowerCase() === 'browser' ? 'browser' : 'personal',
  personalOwnerId: process.env.QWEN_AUDIO_AGENT_PERSONAL_OWNER_ID || 'user_personal',
  memoryProvider: normalizeMemoryProviderSelection(
    process.env.QWEN_AUDIO_MEMORY_PROVIDER,
  ),
  voiceMemStateDirectory: process.env.VOICEMEM_STATE_DIR
    ? resolve(root, process.env.VOICEMEM_STATE_DIR)
    : resolve(runtimeEnvironment.dataDirectory, 'memory/voicemem'),
  voiceMemPython: String(process.env.VOICEMEM_PYTHON || '').trim(),
  voiceMemSidecarPath: process.env.VOICEMEM_SIDECAR
    ? resolve(root, process.env.VOICEMEM_SIDECAR)
    : '',
  gatewayAccessToken: String(
    process.env.QWEN_AUDIO_GATEWAY_ACCESS_TOKEN
    || process.env.QWEN_AUDIO_AGENT_ACCESS_TOKEN
    || '',
  ).trim(),
  gatewayAccessKeys: String(
    process.env.QWEN_AUDIO_AGENT_ACCESS_KEYS || '',
  ).trim(),
  gatewayDeviceStatePath: resolve(
    runtimeEnvironment.stateDirectory,
    'gateway-devices.json',
  ),
  agentProtocol: requestedAgentProtocol,
  backendOwnership,
  backendPermissionMode,
  agentTimeoutMs: numberSetting(process.env.AGENT_TIMEOUT_MS, 300000, { min: 10000 }),
  // Per-backend option namespaces keyed by driver id. AgentClient merges the
  // selected namespace with optional overrides, so adding a backend only
  // requires appending one entry here.
  backends: {
    opencode: {
      baseUrl: (
        process.env.OPENCODE_BASE_URL
        || 'http://127.0.0.1:4096'
      ).replace(/\/+$/, ''),
      model: backendModels.openCode,
      directory: resolveBackendWorkspace('opencode'),
      coordinatorAgent: resolveOpenCodeCoordinatorAgent(),
    },
    openclaw: {
      baseUrl: (
        process.env.OPENCLAW_BASE_URL
        || 'http://127.0.0.1:18789'
      ).replace(/\/+$/, ''),
      token: (
        process.env.OPENCLAW_GATEWAY_TOKEN
        || process.env.AGENT_API_KEY
        || ''
      ),
      tokenFile: (
        process.env.OPENCLAW_GATEWAY_TOKEN_FILE
        || resolve(runtimeEnvironment.openClawStateDirectory, 'gateway-token')
      ),
      model: backendOwnership === 'owned'
        ? backendModels.openClaw
        : backendModels.common,
      directory: resolveBackendWorkspace('openclaw'),
      cliPath: String(process.env.OPENCLAW_ACP_BIN || '').trim(),
      coordinatorAgent: (
        sharedBackendAgent
        || legacyBackendAgent(
          process.env.OPENCLAW_COORDINATOR_AGENT,
          'voice-coordinator',
        )
        || (managedOpenClawBailian ? 'qwen-audio-agent-backend' : '')
      ),
    },
    qoder: {
      model: String(backendModels.qoder).trim(),
      directory: resolveBackendWorkspace('qoder'),
      cliPath: String(
        process.env.QODERCLI_PATH || process.env.QODER_CLI_PATH || '',
      ).trim(),
      configDirectory: process.env.QODER_CONFIG_DIR
        ? resolve(process.env.QODER_CONFIG_DIR)
        : '',
    },
    qwen: {
      model: String(backendModels.qwen).trim(),
      directory: resolveBackendWorkspace('qwen'),
      cliPath: String(process.env.QWEN_CODE_BIN || '').trim(),
    },
    minimax: {
      model: String(backendModels.minimax).trim(),
      directory: resolveBackendWorkspace('minimax'),
      cliPath: String(process.env.MINIMAX_CODE_BIN || '').trim(),
    },
    kimi: {
      model: String(backendModels.kimi).trim(),
      directory: resolveBackendWorkspace('kimi'),
      cliPath: String(process.env.KIMI_CODE_BIN || '').trim(),
    },
    hermes: {
      model: String(backendModels.hermes).trim(),
      directory: resolveBackendWorkspace('hermes'),
      cliPath: String(process.env.HERMES_BIN || '').trim(),
    },
    codebuddy: {
      model: String(backendModels.codeBuddy).trim(),
      modelUrl: (
        process.env.CODEBUDDY_MODEL_URL || ''
      ),
      directory: resolveBackendWorkspace('codebuddy'),
      cliPath: String(process.env.CODEBUDDY_BIN || '').trim(),
    },
    codex: {
      model: String(backendModels.codex).trim(),
      modelUrl: (
        process.env.CODEX_BASE_URL || ''
      ).replace(/\/+$/, ''),
      directory: resolveBackendWorkspace('codex'),
      cliPath: String(process.env.CODEX_ACP_BIN || '').trim(),
    },
    claude: {
      model: String(backendModels.claude).trim(),
      directory: resolveBackendWorkspace('claude'),
      cliPath: String(process.env.CLAUDE_CODE_ACP_BIN || '').trim(),
      claudeExecutable: String(
        process.env.CLAUDE_CODE_EXECUTABLE || '',
      ).trim(),
      configDirectory: process.env.CLAUDE_CONFIG_DIR
        ? resolve(process.env.CLAUDE_CONFIG_DIR)
        : '',
    },
    deepseek: {
      model: backendModels.deepSeekHarness,
      directory: resolveBackendWorkspace('deepseek'),
      cliPath: String(process.env.DEEPSEEK_HARNESS_BIN || '').trim(),
    },
    pi: {
      model: String(backendModels.pi).trim(),
      directory: resolveBackendWorkspace('pi'),
      cliPath: String(process.env.PI_ACP_BIN || '').trim(),
    },
    muse: {
      model: String(backendModels.muse).trim(),
      directory: museHostWorkspace,
      workspaceRoot: museWorkspaceRoot,
      museBin: String(process.env.MUSE_CODE_BIN || 'muse').trim() || 'muse',
      ...(museArgs.length ? { args: museArgs } : {}),
    },
    acp: {
      model: String(backendModels.acp).trim(),
      directory: resolveBackendWorkspace('acp'),
      cliPath: String(process.env.ACP_COMMAND || '').trim(),
      args: resolveAcpArgs(process.env.ACP_ARGS),
      label: String(process.env.ACP_LABEL || 'ACP Agent').trim() || 'ACP Agent',
      coordinatorAgent: String(process.env.ACP_COORDINATOR_AGENT || '').trim(),
    },
    llm: {
      model: String(backendModels.llm).trim(),
      baseUrl: String(
        process.env.QWEN_AUDIO_AGENT_LLM_BASE_URL
        || process.env.OPENAI_BASE_URL
        || process.env.DASHSCOPE_BASE_URL
        || defaultLlmBaseUrl(),
      ).trim().replace(/\/+$/, ''),
      apiKey: String(
        process.env.QWEN_AUDIO_AGENT_LLM_API_KEY
        || process.env.DASHSCOPE_API_KEY
        || process.env.OPENAI_API_KEY
        || '',
      ).trim(),
      systemPrompt: String(
        process.env.QWEN_AUDIO_AGENT_LLM_SYSTEM_PROMPT || '',
      ).trim(),
    },
  },
  announceIntoContext: (
    String(process.env.QWEN_AUDIO_AGENT_ANNOUNCE_INTO_CONTEXT || 'true').toLowerCase()
    === 'true'
  ),
  resultContextMaxChars: numberSetting(
    process.env.QWEN_AUDIO_AGENT_RESULT_CONTEXT_MAX_CHARS,
    6000,
    { min: 256 },
  ),
  announcementBatchMs: numberSetting(
    process.env.QWEN_AUDIO_AGENT_ANNOUNCEMENT_BATCH_MS,
    120,
    { min: 0, max: 1000 },
  ),
  announcementMaxBatchItems: numberSetting(
    process.env.QWEN_AUDIO_AGENT_ANNOUNCEMENT_MAX_BATCH_ITEMS,
    8,
    { min: 1, max: 32 },
  ),
  announcementQuietMs: numberSetting(
    process.env.QWEN_AUDIO_AGENT_ANNOUNCEMENT_QUIET_MS,
    350,
    { min: 0, max: 2000 },
  ),
  announcementAcknowledgementTimeoutMs: numberSetting(
    process.env.QWEN_AUDIO_AGENT_ANNOUNCEMENT_ACK_TIMEOUT_MS,
    120_000,
    { min: 10_000 },
  ),
  announcementMaxRetryAttempts: numberSetting(
    process.env.QWEN_AUDIO_AGENT_ANNOUNCEMENT_MAX_RETRIES,
    8,
    { min: 1, max: 32 },
  ),
  frontendPromptDir: process.env.QWEN_AUDIO_AGENT_FRONTEND_PROMPT_DIR
    ? resolve(root, process.env.QWEN_AUDIO_AGENT_FRONTEND_PROMPT_DIR)
    : resolve(root, 'config/frontend-agent'),
  assistantProfilePath: frontendProfileConfiguration.assistantProfilePath,
  frontendMemoryPath: process.env.QWEN_AUDIO_AGENT_MEMORY_PATH
    ? resolve(root, process.env.QWEN_AUDIO_AGENT_MEMORY_PATH)
    : process.env.QWEN_AUDIO_AGENT_FRONTEND_MEMORY_PATH
      ? resolve(root, process.env.QWEN_AUDIO_AGENT_FRONTEND_MEMORY_PATH)
    : runtimeEnvironment.frontendMemoryPath,
  frontendNotesPath: process.env.QWEN_AUDIO_AGENT_FRONTEND_NOTES_PATH
    ? resolve(root, process.env.QWEN_AUDIO_AGENT_FRONTEND_NOTES_PATH)
    : runtimeEnvironment.frontendNotesPath,
  userModelPath: process.env.QWEN_AUDIO_AGENT_USER_MODEL_PATH
    ? resolve(root, process.env.QWEN_AUDIO_AGENT_USER_MODEL_PATH)
    : process.env.QWEN_AUDIO_AGENT_USER_PROFILE_PATH
      ? resolve(root, process.env.QWEN_AUDIO_AGENT_USER_PROFILE_PATH)
    : runtimeEnvironment.userModelPath,
  taskStatePath: process.env.QWEN_AUDIO_AGENT_TASK_STATE_PATH
    ? resolve(root, process.env.QWEN_AUDIO_AGENT_TASK_STATE_PATH)
    : runtimeEnvironment.taskStatePath,
  backendSessionStatePath: process.env.QWEN_AUDIO_AGENT_BACKEND_SESSION_STATE_PATH
    ? resolve(root, process.env.QWEN_AUDIO_AGENT_BACKEND_SESSION_STATE_PATH)
    : resolve(runtimeEnvironment.stateDirectory, 'acp-sessions.json'),
  taskTerminalTtlMs: numberSetting(
    process.env.QWEN_AUDIO_AGENT_TASK_TERMINAL_TTL_MS,
    86_400_000,
    { min: 60_000 },
  ),
  taskPendingNotificationTtlMs: numberSetting(
    process.env.QWEN_AUDIO_AGENT_TASK_NOTIFICATION_TTL_MS,
    604_800_000,
    { min: 60_000 },
  ),
  taskNotificationClaimTtlMs: numberSetting(
    process.env.QWEN_AUDIO_AGENT_TASK_NOTIFICATION_CLAIM_TTL_MS,
    60_000,
    { min: 5_000 },
  ),
  maxTerminalTasksPerOwner: numberSetting(
    process.env.QWEN_AUDIO_AGENT_MAX_TERMINAL_TASKS_PER_OWNER,
    100,
    { min: 10 },
  ),
  taskMaxConcurrent: numberSetting(
    process.env.QWEN_AUDIO_AGENT_TASK_MAX_CONCURRENT,
    1,
    { min: 1, max: 64 },
  ),
  taskMaxConcurrentPerOwner: numberSetting(
    process.env.QWEN_AUDIO_AGENT_TASK_MAX_CONCURRENT_PER_OWNER,
    1,
    { min: 1, max: 16 },
  ),
  conversationSessionTtlMs: numberSetting(
    process.env.QWEN_AUDIO_AGENT_SESSION_TTL_MS,
    21_600_000,
    { min: 60_000 },
  ),
  maxConversationSessions: numberSetting(
    process.env.QWEN_AUDIO_AGENT_MAX_SESSIONS,
    500,
    { min: 10 },
  ),
  // Zero keeps explicit personal memories until the user removes them.
  frontendMemoryOwnerTtlMs: numberSetting(
    process.env.QWEN_AUDIO_AGENT_MEMORY_OWNER_TTL_MS,
    0,
    { min: 0 },
  ),
  maxFrontendMemoryOwners: numberSetting(
    process.env.QWEN_AUDIO_AGENT_MAX_MEMORY_OWNERS,
    1000,
    { min: 10 },
  ),
  // Session-end automatic memory extraction (invisible memory, issue #92).
  // Runs one stateless request against a lightweight OpenAI-compatible text
  // model after a voice session closes; silently disabled without an API key
  // so local speech-to-speech setups degrade without a sound.
  memoryAutoEnabled: String(
    process.env.QWEN_AUDIO_MEMORY_AUTO || 'on',
  ).toLowerCase() !== 'off',
  memoryModel: String(process.env.QWEN_AUDIO_MEMORY_MODEL || '').trim()
    || 'qwen-flash',
  memoryBaseUrl: (
    process.env.QWEN_AUDIO_MEMORY_BASE_URL
    || 'https://dashscope.aliyuncs.com/compatible-mode/v1'
  ).replace(/\/+$/, ''),
  memoryApiKey: process.env.QWEN_AUDIO_MEMORY_API_KEY
    || process.env.DASHSCOPE_API_KEY
    || '',
  memoryAuditPath: resolve(
    runtimeEnvironment.stateDirectory,
    'memory-audit.jsonl',
  ),
  // 선호 자동 업데이트: 대화에서 반복적으로 나타나는 선호도를 관찰하여, 여러 세션에 걸쳐 확인된 후 USER.md의 관찰 추론 섹션에 기록합니다. 기본적으로는
  // 비활성화되어 있으며, 사용자의 프로필을 자동으로 수정하므로 이를 시도하려는 사용자가 명시적으로 활성화해야 합니다. memoryModel / memoryBaseUrl
  // / memoryApiKey를 재사용하며 별도의 인증 정보를 요구하지 않습니다.
  preferenceLearningEnabled: String(
    process.env.QWEN_AUDIO_PREFERENCE_LEARNING || 'off',
  ).toLowerCase() === 'on',
  preferenceCandidatePath: resolve(
    runtimeEnvironment.stateDirectory,
    'preference-candidates.json',
  ),
  // 세션 요약: 각 세션 종료 시 '어떤 주제를 다뤘는지 + 한 줄 핵심'을 기록하여 사용자가 나중에 '지난번에 우리가 논의한 것'을 물어볼 때 recall 도구를
  // 통해 조회할 수 있도록 함. 기본적으로는 비활성화됨 — 이는 대화 내용의 요약을 저장하므로 사용자의 명시적 동의가 필요한 항목임. 주제와 한 줄 요약만 저장하며,
  // 전사 내용은 저장하지 않음.
  sessionDigestEnabled: String(
    process.env.QWEN_AUDIO_SESSION_DIGEST || 'off',
  ).toLowerCase() === 'on',
  sessionDigestPath: resolve(
    runtimeEnvironment.stateDirectory,
    'session-digests.json',
  ),
  // 사용자가 가져온 자료는 공유 데이터로, 프로젝트 워크스페이스나 특정 게이트웨이의 상태에는 속하지 않습니다. 로컬 지식 제공자에서 관리하고 검색합니다. 기본값은
  // 비활성화되어 있으며, 사용자의 명시적 동의 없이 사용자 파일을 다른 위치로 복사하지 않습니다.
  domainLibraryEnabled: String(
    process.env.QWEN_AUDIO_DOMAIN_LIBRARY || 'off',
  ).toLowerCase() === 'on',
  domainDocumentDirectory: resolve(
    runtimeEnvironment.dataDirectory,
    'knowledge/documents',
  ),
  domainIndexPath: resolve(
    runtimeEnvironment.dataDirectory,
    'knowledge/index.json',
  ),
  reminderSchedulerEnabled: String(
    process.env.QWEN_AUDIO_AGENT_REMINDER_SCHEDULER || 'true'
  ).toLowerCase() === 'true',
  reminderMaxPerOwner: numberSetting(
    process.env.QWEN_AUDIO_AGENT_REMINDER_MAX_PER_OWNER,
    50,
    { min: 1, max: 500 },
  ),
  scheduledTaskTimeoutMs: numberSetting(
    process.env.QWEN_AUDIO_AGENT_SCHEDULED_TASK_TIMEOUT_MS,
    1_800_000,
    { min: 60_000 },
  ),
  offlineNotificationDelayMs: numberSetting(
    process.env.QWEN_AUDIO_AGENT_OFFLINE_NOTIFICATION_DELAY_MS,
    5_000,
    { min: 1_000, max: 120_000 },
  ),
  reminderStaggerMs: numberSetting(
    process.env.QWEN_AUDIO_AGENT_REMINDER_STAGGER_MS,
    30_000,
    { min: 0, max: 300_000 },
  ),
  // The sleep timeout mirrors the desktop auto-hide timeout: the orb hides
  // and the gateway enters sleep mode at the same threshold. The legacy
  // QWEN_AUDIO_SLEEP_TIMEOUT_SECONDS is ignored to avoid divergence.
  sleepTimeoutMs: numberSetting(
    process.env.QWEN_AUDIO_DESKTOP_AUTO_HIDE_SECONDS,
    0,
    { min: 0, max: 86_400 },
  ) * 1000,
}

export function realtimeUrl(baseUrl, model) {
  const separator = baseUrl.includes('?') ? '&' : '?'
  return `${baseUrl}${separator}model=${encodeURIComponent(model)}`
}
