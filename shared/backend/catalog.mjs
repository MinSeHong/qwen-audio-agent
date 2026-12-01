const HERMES_INSTALL_COMMAND = 'curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash'
const MUSE_INSTALL_COMMAND = 'curl -fsSL https://dev.meta.ai/install.sh | bash'

// Static backend metadata lives here so CLI, desktop, runtime setup and the
// Gateway do not maintain parallel lists. Executable behavior stays in backend
// drivers; this catalog describes identity, storage and onboarding only.
const definitions = new Map([
  ['opencode', {
    id: 'opencode',
    label: 'OpenCode',
    workspaceEnvironment: 'OPENCODE_WORKSPACE',
    skills: { installer: 'opencode' },
    setup: {
      command: 'opencode',
      executableEnvironment: 'OPENCODE_BIN',
      integration: 'native',
      minimumVersion: '1.18.0',
    },
    lifecycle: {
      installation: { steps: [{ kind: 'npm', package: 'opencode-ai@latest', packageEnv: 'OPENCODE_PACKAGE' }] },
      configuration: { mode: 'bailian-or-backend-owned' },
    },
    onboarding: {
      command: 'opencode auth login',
      hint: '首次使用请完成 OpenCode 官方认证；配置百炼 API Key 与后台模型时可直接使用自动配置。',
      probe: { kind: 'command', args: ['auth', 'list'], parser: 'credential-count' },
    },
    baseUrlEnvironment: 'OPENCODE_BASE_URL',
    defaultBaseUrl: 'http://127.0.0.1:4096',
    supportsFullPermission: true,
    environment: {
      names: [
        'DASHSCOPE_API_KEY',
        'QWEN_AUDIO_AGENT_OPENCODE_ISOLATE_USER_CONFIG',
        'QWEN_AUDIO_AGENT_OPENCODE_XDG_CONFIG_HOME',
      ],
      prefixes: ['OPENCODE_'],
    },
  }],
  ['openclaw', {
    id: 'openclaw',
    label: 'OpenClaw',
    workspaceEnvironment: 'QWEN_AUDIO_AGENT_OPENCLAW_WORKSPACE',
    skills: { installer: 'openclaw' },
    setup: {
      command: 'openclaw',
      executableEnvironment: 'OPENCLAW_BIN',
      integration: 'bridge',
    },
    lifecycle: {
      installation: { steps: [{ kind: 'npm', package: 'openclaw@latest', packageEnv: 'OPENCLAW_PACKAGE' }] },
      configuration: { mode: 'bailian-or-backend-owned' },
    },
    onboarding: {
      command: 'openclaw onboard',
      hint: '首次使用请完成 OpenClaw 官方初始化与认证。',
      probe: { kind: 'openclaw-state' },
    },
    baseUrlEnvironment: 'OPENCLAW_BASE_URL',
    defaultBaseUrl: 'http://127.0.0.1:18789',
    supportsExternalService: true,
    externalService: {
      credentialEnvironment: 'OPENCLAW_GATEWAY_TOKEN',
    },
    supportsFullPermission: false,
    environment: {
      names: [
        'DASHSCOPE_API_KEY',
        'AGENT_API_KEY',
        'QWAUDIO_CONFIG_DIR',
        'QWAUDIO_DATA_DIR',
        'QWAUDIO_STATE_DIR',
        'QWAUDIO_CACHE_DIR',
        'QWAUDIO_WORKSPACE',
        'QWEN_AUDIO_AGENT_OPENCLAW_MODEL',
        'QWEN_AUDIO_AGENT_OPENCLAW_MODEL_ID',
        'QWEN_AUDIO_AGENT_OPENCLAW_STATE_DIR',
        'QWEN_AUDIO_AGENT_OPENCLAW_WORKSPACE',
      ],
      prefixes: ['OPENCLAW_'],
    },
  }],
  ['qoder', {
    id: 'qoder',
    label: 'Qoder',
    workspaceEnvironment: 'QODER_WORKSPACE',
    skills: { installer: 'qoder' },
    setup: {
      command: 'qodercli',
      executableEnvironment: ['QODERCLI_PATH', 'QODER_CLI_PATH'],
      integration: 'native',
    },
    lifecycle: {
      installation: { steps: [{ kind: 'npm', package: '@qoder-ai/qodercli@latest', packageEnv: 'QODERCLI_PACKAGE' }] },
      configuration: { mode: 'backend-owned' },
    },
    onboarding: {
      command: 'qodercli login',
      hint: '首次使用请完成 Qoder 官方认证。',
      probe: { kind: 'command', args: ['status'], parser: 'qoder-status' },
    },
    supportsFullPermission: true,
    environment: { prefixes: ['QODER_', 'QODERCLI_'] },
  }],
  ['qwen', {
    id: 'qwen',
    label: 'Qwen Code',
    workspaceEnvironment: 'QWEN_CODE_WORKSPACE',
    skills: { installer: 'qwen-code' },
    setup: {
      command: 'qwen',
      executableEnvironment: 'QWEN_CODE_BIN',
      integration: 'native',
      minimumVersion: '0.21.6',
    },
    lifecycle: {
      installation: { steps: [{ kind: 'npm', package: '@qwen-code/qwen-code@latest', packageEnv: 'QWEN_CODE_PACKAGE' }] },
      configuration: { mode: 'backend-owned' },
    },
    onboarding: {
      command: 'qwen',
      hint: '首次使用请启动 Qwen Code，并通过 /auth 完成认证。',
      probe: { kind: 'qwen-settings' },
    },
    supportsFullPermission: true,
    environment: {
      names: ['DASHSCOPE_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'],
      prefixes: ['QWEN_CODE_'],
    },
  }],
  ['minimax', {
    id: 'minimax',
    label: 'MiniMax Code',
    workspaceEnvironment: 'MINIMAX_CODE_WORKSPACE',
    // MiniMax Code manages its own Skills and Plugins; no public skills.sh
    // compatible installation directory is declared here.
    skills: null,
    setup: {
      command: 'mcode',
      executableEnvironment: 'MINIMAX_CODE_BIN',
      integration: 'native',
      minimumVersion: '0.3.7',
    },
    lifecycle: {
      installation: {
        steps: [{
          kind: 'npm',
          package: '@minimax-ai/code@latest',
          packageEnv: 'MINIMAX_CODE_PACKAGE',
        }],
      },
      configuration: { mode: 'backend-owned' },
    },
    onboarding: {
      command: 'mcode login',
      hint: '首次使用请运行 mcode login 完成 MiniMax Code 官方认证；如使用自定义 Provider，请运行 mcode provider。',
    },
    supportsFullPermission: true,
    environment: { prefixes: ['MINIMAX_'] },
  }],
  ['kimi', {
    id: 'kimi',
    label: 'Kimi Code',
    workspaceEnvironment: 'KIMI_WORKSPACE',
    // kimi는 skills.sh에서 같은 이름으로 매핑하는 표준 공용 디렉터리 ~/.agents/skills를 읽는다.
    skills: { installer: 'kimi-code-cli' },
    setup: {
      command: 'kimi',
      executableEnvironment: 'KIMI_CODE_BIN',
      integration: 'native',
      minimumVersion: '0.31.0',
    },
    lifecycle: {
      installation: { steps: [{ kind: 'npm', package: '@moonshot-ai/kimi-code@latest', packageEnv: 'KIMI_CODE_PACKAGE' }] },
      configuration: { mode: 'backend-owned' },
    },
    onboarding: {
      command: 'kimi login',
      hint: '首次使用请完成 Kimi Code 官方认证，或配置官方 KIMI_MODEL_* 模型变量。',
    },
    supportsFullPermission: true,
    environment: { prefixes: ['KIMI_'] },
  }],
  ['hermes', {
    id: 'hermes',
    label: 'Hermes',
    workspaceEnvironment: 'HERMES_WORKSPACE',
    // Hermes가 공식적으로 사용하는 스킬 디렉터리는 사용자 홈에만 있다. 프로젝트별 디렉터리 규약은 없다.
    skills: { installer: 'hermes-agent' },
    setup: {
      command: 'hermes',
      executableEnvironment: 'HERMES_BIN',
      integration: 'native',
    },
    lifecycle: {
      installation: {
        steps: [
          { kind: 'script', command: HERMES_INSTALL_COMMAND, platforms: ['darwin', 'linux'] },
          { kind: 'script', command: 'iex (irm https://hermes-agent.nousresearch.com/install.ps1)', platforms: ['win32'] },
        ],
      },
      configuration: { mode: 'backend-owned' },
    },
    onboarding: {
      command: 'hermes setup --portal',
      hint: '首次使用请完成 Hermes 官方认证。',
    },
    supportsFullPermission: true,
    environment: { prefixes: ['HERMES_'] },
  }],
  ['codebuddy', {
    id: 'codebuddy',
    label: 'CodeBuddy',
    workspaceEnvironment: 'CODEBUDDY_WORKSPACE',
    skills: { installer: 'codebuddy' },
    setup: {
      command: 'codebuddy',
      executableEnvironment: 'CODEBUDDY_BIN',
      integration: 'native',
    },
    lifecycle: {
      installation: { steps: [{ kind: 'npm', package: '@tencent-ai/codebuddy-code@latest', packageEnv: 'CODEBUDDY_PACKAGE' }] },
      configuration: { mode: 'backend-owned' },
    },
    onboarding: {
      command: 'codebuddy',
      hint: '首次使用请启动 CodeBuddy，并通过 /login 完成登录。',
      probe: { kind: 'codebuddy-credentials' },
    },
    supportsFullPermission: true,
    environment: { prefixes: ['CODEBUDDY_'] },
  }],
  ['codex', {
    id: 'codex',
    label: 'Codex',
    workspaceEnvironment: 'CODEX_WORKSPACE',
    skills: { installer: 'codex' },
    setup: {
      command: 'codex',
      executableEnvironment: 'CODEX_PATH',
      integration: 'adapter',
      adapterCommand: 'codex-acp',
      adapterEnvironment: 'CODEX_ACP_BIN',
      adapterRuntimeEnvironment: 'CODEX_ACP_RUNTIME',
    },
    lifecycle: {
      installation: {
        steps: [
          { kind: 'npm', package: '@openai/codex@latest', packageEnv: 'CODEX_PACKAGE' },
          { kind: 'npm', label: 'ACP 适配器', component: 'adapter', package: '@agentclientprotocol/codex-acp@latest', packageEnv: 'CODEX_ACP_PACKAGE' },
        ],
      },
      configuration: { mode: 'backend-owned' },
    },
    onboarding: {
      command: 'codex login',
      hint: '首次使用请完成 Codex 官方认证。',
      probe: { kind: 'command', args: ['login', 'status'], parser: 'codex-status' },
    },
    supportsFullPermission: true,
    environment: {
      names: ['DASHSCOPE_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'],
      prefixes: ['CODEX_'],
    },
  }],
  ['claude', {
    id: 'claude',
    label: 'Claude Code',
    workspaceEnvironment: 'CLAUDE_WORKSPACE',
    skills: { installer: 'claude-code' },
    setup: {
      command: 'claude',
      executableEnvironment: 'CLAUDE_CODE_EXECUTABLE',
      integration: 'adapter',
      adapterCommand: 'claude-agent-acp',
      adapterEnvironment: 'CLAUDE_CODE_ACP_BIN',
      adapterRuntimeEnvironment: 'CLAUDE_CODE_ACP_RUNTIME',
    },
    lifecycle: {
      installation: {
        steps: [
          { kind: 'npm', package: '@anthropic-ai/claude-code@latest', packageEnv: 'CLAUDE_CODE_PACKAGE' },
          { kind: 'npm', label: 'ACP 适配器', component: 'adapter', package: '@agentclientprotocol/claude-agent-acp@latest', packageEnv: 'CLAUDE_CODE_ACP_PACKAGE' },
        ],
      },
      configuration: { mode: 'backend-owned' },
    },
    onboarding: {
      command: 'claude',
      hint: '首次使用请完成 Claude Code 官方认证。',
    },
    supportsFullPermission: true,
    environment: {
      names: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_API_KEY'],
      prefixes: ['CLAUDE_'],
    },
  }],
  ['deepseek', {
    id: 'deepseek',
    label: 'DeepSeek',
    workspaceEnvironment: 'DEEPSEEK_HARNESS_WORKSPACE',
    // skills.sh가 dsh 전용 설치기를 지원하면 installer를 지정한다. 지금도 dsh는 표준 디렉터리 ~/.agents/skills에 설치된 스킬을 읽는다.
    skills: { installer: null },
    setup: {
      command: 'dsh',
      executableEnvironment: 'DEEPSEEK_HARNESS_BIN',
      integration: 'native',
      minimumVersion: '0.1.5',
    },
    lifecycle: {
      installation: {
        // The current CLI includes the native ACP profile and its dependencies.
        steps: [
          {
            kind: 'npm',
            label: 'DeepSeek CLI',
            component: 'backend',
            package: '@deepseek-ai/dsh@latest',
            packageEnv: 'DEEPSEEK_HARNESS_PACKAGE',
            registry: 'https://registry.npmjs.org/',
          },
        ],
      },
      configuration: { mode: 'backend-owned' },
    },
    onboarding: {
      command: 'dsh web',
      hint: '请在 DeepSeek Web 的“设置 → Models”中为 deepseek-official 填写并保存 DEEPSEEK_API_KEY；仅打开 Web 不代表配置完成。',
      probe: { kind: 'deepseek-credentials' },
    },
    supportsFullPermission: true,
    environment: {
      names: ['DEEPSEEK_API_KEY'],
      prefixes: ['DEEPSEEK_', 'DSH_'],
    },
  }],
  ['pi', {
    id: 'pi',
    label: 'Pi',
    workspaceEnvironment: 'PI_WORKSPACE',
    skills: { installer: 'pi' },
    setup: {
      command: 'pi',
      executableEnvironment: 'PI_BIN',
      integration: 'adapter',
      adapterCommand: 'pi-acp',
      adapterEnvironment: 'PI_ACP_BIN',
      adapterRuntimeEnvironment: 'PI_ACP_RUNTIME',
      minimumVersion: '0.80.4',
    },
    lifecycle: {
      installation: {
        steps: [
          { kind: 'npm', package: '@earendil-works/pi-coding-agent@latest', packageEnv: 'PI_PACKAGE' },
          { kind: 'npm', label: 'ACP 适配器', component: 'adapter', package: 'pi-acp@latest', packageEnv: 'PI_ACP_PACKAGE' },
        ],
      },
      configuration: { mode: 'backend-owned' },
    },
    onboarding: {
      command: 'pi',
      hint: '首次使用请启动 Pi 并通过 /login 完成认证，或配置 ANTHROPIC_API_KEY 等官方模型变量。',
      probe: { kind: 'pi-auth-check' },
    },
    // pi에는 권한 승인 기능이 없어 어떤 모드에서도 실제 권한은 full이다.
    supportsFullPermission: true,
    alwaysFullPermission: true,
    environment: {
      names: [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_BASE_URL',
        'OPENAI_API_KEY',
        'OPENAI_BASE_URL',
        'GEMINI_API_KEY',
        'GOOGLE_API_KEY',
      ],
      prefixes: ['PI_'],
    },
  }],
  ['muse', {
    id: 'muse',
    label: 'Muse Code',
    // Keep the Windows host cwd separate from the Linux path sent over MSP;
    // MUSE_CODE_WORKSPACE is intentionally left as a protocol-native value.
    workspaceEnvironment: 'MUSE_CODE_HOST_WORKSPACE',
    // Muse Code owns its extensions and does not currently declare a
    // skills.sh-compatible installer target.
    skills: null,
    setup: {
      command: 'muse',
      executableEnvironment: 'MUSE_CODE_BIN',
      integration: 'msp',
      runtimePackage: { name: '@muse-code/sdk' },
    },
    lifecycle: {
      installation: {
        steps: [{
          kind: 'script',
          command: MUSE_INSTALL_COMMAND,
          platforms: ['darwin', 'linux'],
        }, {
          kind: 'npm',
          label: 'MSP SDK',
          component: 'adapter',
          scope: 'backend',
          package: '@muse-code/sdk@latest',
        }],
      },
      configuration: { mode: 'backend-owned' },
    },
    onboarding: {
      command: 'muse',
      hint: '首次使用请启动 Muse Code，并完成 Meta Developer 账号登录或 API Key 配置。',
    },
    supportsFullPermission: true,
    environment: { names: ['META_API_KEY'], prefixes: ['MUSE_'] },
  }],
  ['acp', {
    id: 'acp',
    label: 'ACP Agent',
    workspaceEnvironment: 'ACP_WORKSPACE',
    // 범용 ACP 에이전트는 사용자가 제공하므로 스킬 디렉터리 규약이 없음을 명시한다.
    skills: null,
    setup: {
      commandEnvironment: 'ACP_COMMAND',
      integration: 'generic',
    },
    lifecycle: {
      installation: null,
      configuration: { mode: 'user-managed' },
    },
    supportsFullPermission: false,
    environment: {
      prefixes: ['ACP_'],
      explicitListEnvironment: 'QWEN_AUDIO_AGENT_ACP_FORWARD_ENV',
    },
  }],
  ['llm', {
    id: 'llm',
    label: 'LLM',
    skills: null,
    setup: {
      integration: 'llm',
    },
    lifecycle: {
      installation: null,
      configuration: { mode: 'api' },
    },
    supportsFullPermission: false,
    environment: {
      names: [
        'QWEN_AUDIO_AGENT_LLM_API_KEY',
        'QWEN_AUDIO_AGENT_LLM_BASE_URL',
        'QWEN_AUDIO_AGENT_LLM_SYSTEM_PROMPT',
        'DASHSCOPE_API_KEY',
        'DASHSCOPE_BASE_URL',
        'OPENAI_API_KEY',
        'OPENAI_BASE_URL',
      ],
    },
  }],
])

export function backendDefinition(protocol) {
  return definitions.get(normalizeBackendProtocol(protocol)) || null
}

// skills.sh(npx skills)의 에이전트 ID는 kebab-case다. installer에 허용하는 문자를 제한해 명령 인자에 다른 플래그가 끼어들지
// 않도록 한다.
const SKILLS_INSTALLER_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

// 백엔드를 등록하려면 skills를 명시해야 한다. skills.sh 설치기의 에이전트 ID를 선언하거나, 공용 디렉터리를 읽는 경우 installer: null을
// 사용한다. 스킬 규약 자체가 없으면 skills: null을 명시한다. 누락 시 등록과 테스트를 실패시킨다. 새 백엔드의 설치기를 추가하려면 skills.sh의
// src/agents.ts에 PR을 보낸다.
export function validateBackendSkillsSpec(definition) {
  if (definition?.skills === undefined) {
    throw new Error(`后台 ${definition?.id} 缺少 skills 声明（声明 skills.sh 安装器，无约定时显式 null）`)
  }
  const spec = definition.skills
  if (spec === null) return null
  if (spec?.installer === null) return spec
  if (
    typeof spec?.installer !== 'string'
    || !SKILLS_INSTALLER_PATTERN.test(spec.installer)
  ) {
    throw new Error(`后台 ${definition.id} 的 skills.installer 无效：${spec?.installer}`)
  }
  return spec
}

export function backendSkillsSpec(protocol) {
  const definition = backendDefinition(protocol)
  if (!definition) return null
  return validateBackendSkillsSpec(definition)
}

// skill install에 전달할 명시적 -a 목록을 만든다. skills.sh의 로컬 탐지는 디렉터리 유무로 판정하므로 CLI가 없는 hermes나 제품 전용
//경로에 있는 openclaw를 놓칠 수 있다.
export function skillsInstallerAgents() {
  return [...new Set(backendDefinitions()
    .map(definition => validateBackendSkillsSpec(definition)?.installer)
    .filter(Boolean))]
}

export function backendNames() {
  return [...definitions.keys()]
}

export function backendDefinitions() {
  return [...definitions.values()]
}

export function resolveBackendOwnership(protocol, {
  baseUrlConfigured = false,
  requestedOwnership = '',
} = {}) {
  const definition = backendDefinition(protocol)
  if (!definition) throw new Error(`不支持的后台 Agent：${protocol}`)
  const requested = String(requestedOwnership || '').trim().toLowerCase()
  if (requested && !['owned', 'external'].includes(requested)) {
    throw new Error(`不支持的后台进程归属：${requested}`)
  }
  if (requested === 'external' && !definition.supportsExternalService) {
    throw new Error(`${definition.label} 不支持连接外部后台服务`)
  }
  if (requested) return requested
  return definition.supportsExternalService && baseUrlConfigured
    ? 'external'
    : 'owned'
}

export function normalizeBackendProtocol(value) {
  const protocol = String(value || '').trim().toLowerCase()
  return protocol === 'none' ? '' : protocol
}

// Pi처럼 권한 승인 기능이 없는 백엔드는 설정에 관계없이 항상 전체 권한으로 실행된다. 해당 백엔드는 alwaysFullPermission을 선언하고 설정 해석,
// 상태 조회, 데스크톱 UI는 이 함수로 실제 권한을 구한다. 잘못된 값은 각 호출부에서 문맥에 맞게 처리한다.
export function effectiveBackendPermissionMode(protocol, mode) {
  const normalized = String(mode || '').trim().toLowerCase() || 'native'
  return backendDefinition(protocol)?.alwaysFullPermission
    ? 'full'
    : normalized
}
