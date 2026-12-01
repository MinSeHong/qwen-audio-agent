import { backendDefinition } from './catalog.mjs'
import {
  backendOnboardingAdapter,
  resolveBackendOnboarding,
} from './onboarding.mjs'

export function backendLifecycleSpec(id) {
  const definition = backendDefinition(id)
  const lifecycle = definition?.lifecycle
  if (!lifecycle) return null
  const action = backendOnboardingAdapter(id, { env: {} }).configuration.action
  return {
    ...lifecycle,
    // Compatibility for external consumers of the pre-onboarding shape.
    authentication: action
      ? { command: action.command, hint: action.hint }
      : null,
  }
}

export function backendConfigurationSupport(id, options) {
  return backendOnboardingAdapter(id, options).configuration
}

// 인증은 백엔드 에이전트가 처리한다. 여기서는 신뢰할 수 있는 공식 인증 경로의 유무만 기록한다. 프로젝트의 Bailian 자동 설정을 사용하는 OpenCode와
// OpenClaw에는 추가 로그인이 필요 없다.
export function backendAuthenticationSupport(id, {
  env = process.env,
  platform = process.platform,
} = {}) {
  const action = backendOnboardingAdapter(id, { env, platform })
    .configuration.action
  if (!action) {
    return { required: false, supported: false }
  }
  return {
    required: true,
    supported: true,
    command: action.command,
  }
}

export function resolveBackendLifecycle(item, {
  installation,
  configuration,
  authentication,
} = {}) {
  // Compatibility wrapper for callers still reading lifecycle/authentication.
  const onboarding = resolveBackendOnboarding(item, {
    installation,
    configuration: {
      ...configuration,
      required: authentication?.required === true,
      status: authentication?.status || 'unknown',
      actionAvailable: authentication?.actionAvailable === true,
      action: configuration?.action || null,
    },
  })
  return { ...onboarding, authentication }
}
