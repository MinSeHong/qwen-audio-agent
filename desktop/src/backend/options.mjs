// 설정에 표시할 백엔드 에이전트의 행 상태를 계산한다.
// 렌더러와 Node 테스트가 주 프로세스의 수명 주기 정보를 포함한 같은 탐지 결과를 사용한다.

export const NONE_OPTION_ID = 'none'

export const NONE_OPTION_LABEL = '不使用后台 Agent'

// Product-level soft preference: keep frontend-only mode available and never
// auto-install anything, but lead first-time desktop setup and list ordering
// with the backend that has the most complete native ACP integration.
export const PREFERRED_BACKEND_ID = 'qwen'

export function initialBackendSelection({
  configuredBackend,
  firstRun = false,
} = {}) {
  const configured = String(configuredBackend || NONE_OPTION_ID).trim()
  return firstRun && configured === NONE_OPTION_ID
    ? PREFERRED_BACKEND_ID
    : configured
}

export function backendSelectionAvailable(report, id) {
  if (id === NONE_OPTION_ID) return true
  const state = backendOptionStates(report).find(option => option.id === id)
  return Boolean(state?.ready && !state.configurationRequired)
}

// 공간이 좁아 문제를 짧은 배지로 표시하고 전체 사유는 행의 title에 담는다.
function shortReason(issues) {
  const text = String(issues?.[0] || '').trim()
  if (!text) return '当前不可用'
  if (/未找到|PATH 中未找到/.test(text)) return '未安装'
  if (/低于最低版本|不兼容|无法确认.*版本/.test(text)) return '版本不兼容'
  if (/DASHSCOPE_API_KEY|QWEN_AUDIO_AGENT_BACKEND_MODEL/.test(text)) {
    return '缺少百炼配置'
  }
  if (/ACP Adapter|缺少 \S+，并且 npx 不可用/.test(text)) return '需要 ACP 适配器'
  if (/指定的命令不可用|指定的 ACP Adapter 不可用|请设置/.test(text)) {
    return '需要配置'
  }
  return '当前不可用'
}

// 행에는 id, label, ready, selectable, installable, requiresConfirmation, reason, title이 있다.
// installable이면 행 끝에 설치 버튼을 표시한다.
export function backendOptionStates(report) {
  const states = [{
    id: NONE_OPTION_ID,
    label: NONE_OPTION_LABEL,
    ready: true,
    selectable: true,
    installable: false,
    requiresConfirmation: false,
    configurationRequired: false,
    configurable: false,
    reason: '',
    title: '',
  }]
  for (const item of report?.backends || []) {
    // Generic ACP is configured outside this picker. Keep an existing selection,
    // including its unavailable state, without offering an unconfigured command.
    if (item.id === 'acp' && item.selected !== true) continue
    const ready = item.ready === true
    const install = item.install || {}
    const configuration = item.onboarding?.configuration || {}
    const configurationRequired = configuration.required === true
    const configurationReady = configuration.status === 'authenticated'
    states.push({
      id: item.id,
      label: item.label || item.id,
      ready,
      // 현재 설정값은 사용할 수 없는 상태여도 목록에 남겨 다른 항목으로 변경할 수 있게 한다.
      selectable: ready || item.selected === true,
      // 현재 사용할 수 없고 자동 설치가 가능한 항목에만 설치 버튼을 표시한다.
      // acp처럼 설치 사양이 없는 항목은 installSupport에서 supported를 false로 설정한다.
      installable: !ready && install.supported === true && install.steps?.length !== 0,
      installLabel: install.steps?.length && install.steps.every(step => step.component === 'adapter')
        ? '安装适配器'
        : '安装',
      requiresConfirmation: install.requiresConfirmation === true,
      configurationRequired,
      configurationReady,
      configurable: (
        ready
        && configuration.action != null
        && configuration.actionAvailable !== false
        && configuration.status !== 'authenticated'
      ),
      configurationLabel: configuration.action?.label || '配置',
      configurationHint: configuration.action?.hint || '',
      onboardingState: item.onboarding?.state || (
        configurationRequired ? 'configuration-required' : (
          ready ? 'installed' : 'not-installed'
        )
      ),
      statusLabel: configurationRequired
        ? '待配置'
        : ready
          ? configurationReady ? '已就绪' : '已安装'
          : shortReason(item.issues),
      reason: ready ? '' : shortReason(item.issues),
      title: ready
        ? ''
        : String(item.issues?.[0] || install.reason || '').trim(),
      ...(item.externalService?.supported
        ? { externalService: { ...item.externalService } }
        : {}),
    })
  }
  return states.sort((left, right) => {
    if (left.id === NONE_OPTION_ID) return -1
    if (right.id === NONE_OPTION_ID) return 1
    if (left.id === PREFERRED_BACKEND_ID) return -1
    if (right.id === PREFERRED_BACKEND_ID) return 1
    return 0
  })
}

export function backendRuntimeReady(state, {
  selectedBackend,
  runtimeBackend,
} = {}) {
  return Boolean(
    state?.ready === true
    && state.configurationRequired !== true
    && state.id === selectedBackend
    && runtimeBackend?.connected === true,
  )
}

// Installation/configuration comes from the onboarding contract, while the
// live connection comes from Gateway. Keep the precedence here so every UI
// surface describes an installed-but-unconfigured backend consistently
// instead of presenting the expected ACP startup failure as "unavailable".
export function backendRuntimePhase(state, runtimeBackend) {
  if (state?.ready === true && state.configurationRequired === true) {
    return 'configuration-required'
  }
  if (!runtimeBackend) return 'not-configured'
  if (runtimeBackend.connected === true) return 'connected'
  if (
    runtimeBackend.status === 'starting'
    || ['NOT_STARTED', 'STARTING', 'BACKEND_STARTING'].includes(
      runtimeBackend.code,
    )
  ) return 'starting'
  if (runtimeBackend.error) return 'connection-failed'
  return 'disconnected'
}
