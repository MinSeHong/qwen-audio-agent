// 잠시 표시되는 실시간 대화 상태는 백그라운드 상태보다 우선한다.
const CONVERSATION_STATES = new Set(['listening', 'processing', 'speaking'])

// 플로팅 버튼은 여러 이벤트로부터 하나의 표시 상태를 선택한다. 우선순위는 수명 주기(hidden/waking), 오류(error), 대화, working, occupied, connecting, idle 순이다. 권한 요청은 별도로 표시한다.
export function resolveOrbVisualState({
  lifecycle = 'active',
  runtimeState = null,
  connectionError = false,
  connecting = false,
  ownershipBusy = false,
  voiceState = 'idle',
  tasksWorking = false,
} = {}) {
  if (lifecycle === 'hidden') return 'hidden'
  if (lifecycle === 'waking') return 'waking'
  if (runtimeState === 'failed') return 'error'
  if (runtimeState === 'starting') return 'starting'
  if (connectionError) return 'error'
  if (CONVERSATION_STATES.has(voiceState)) return voiceState
  if (tasksWorking) return 'working'
  if (ownershipBusy) return 'occupied'
  if (connecting) return 'connecting'
  // Voice providers may add private states, but presentation is a closed
  // protocol. Unknown values must not leak into CSS classes or pet tracks.
  return 'idle'
}

export function desktopOrbClassName({
  state,
  enabled,
  error = false,
  dragging = false,
  lifecycle = 'active',
}) {
  return [
    'desktop-orb-stage',
    state,
    enabled ? 'enabled' : 'input-muted',
    error ? 'error' : '',
    dragging ? 'dragging' : '',
    lifecycle !== 'active' ? lifecycle : '',
  ].filter(Boolean).join(' ')
}
