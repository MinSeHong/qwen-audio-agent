import { posix } from 'node:path'
import {
  backendDefinition,
  effectiveBackendPermissionMode,
  normalizeBackendProtocol,
  resolveBackendOwnership,
} from '../../shared/backend/catalog.mjs'
import {
  resolveRealtimeFrontendConfiguration,
} from '../../shared/realtime-provider-catalog.mjs'

import { mergeRealtimeEnvironment } from '../../shared/realtime-provider-definitions.mjs'

// 게이트웨이 자식 프로세스 관리자는 패키지로 배포해 호스트와 데스크톱 앱이 함께 사용한다.
// 여기서는 데스크톱 환경 구성과 호환성 검사만 처리한다.
export {
  DEFAULT_GATEWAY_ENTRY,
  GATEWAY_READY_MESSAGE,
  GatewayProcess,
  GatewayProcess as EmbeddedGateway,
  createGatewayProcess,
  portInUse,
  validateGatewayOrigin,
} from '../../shared/gateway/process.mjs'

function uniquePath(entries, separator = ':') {
  return [...new Set(entries.filter(Boolean))].join(separator)
}

// 자식 프로세스는 주 프로세스에서 PATH를 상속한다.
// expandProcessPath가 로그인 셸의 PATH를 디스크 캐시에서 읽어 process.env에 합치므로 여기서는 일반 설치 경로만 추가한다.
// 로그인 셸을 동기로 호출하면 주 프로세스가 수 초간 멈춘다.
export function desktopExecutablePath({
  env = process.env,
  platform = process.platform,
} = {}) {
  const separator = platform === 'win32' ? ';' : ':'
  const configured = String(env.PATH || '').split(separator)
  if (platform !== 'darwin') return uniquePath(configured, separator)
  return uniquePath([
    ...configured,
    env.HOME ? posix.join(env.HOME, '.local/bin') : '',
    env.HOME ? posix.join(env.HOME, '.npm-global/bin') : '',
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ], separator)
}

export function desktopGatewayEnvironment({
  env = process.env,
  configured = {},
  runtimeRoot = '',
  sourceRoot = '',
  platform = process.platform,
} = {}) {
  const merged = mergeRealtimeEnvironment(env, configured)
  // Wake-word capture and inference belong to the Desktop Client. Do not leak
  // that client preference or its model path into the Gateway child process.
  delete merged.QWEN_AUDIO_WAKE_WORD_ENABLED
  delete merged.QWEN_AUDIO_WAKE_WORD_MODEL_DIR
  return {
    ...merged,
    PATH: desktopExecutablePath({
      env: merged,
      platform,
    }),
    QWEN_AUDIO_AGENT_DESKTOP: '1',
    QWEN_AUDIO_AGENT_DESKTOP_INSTALLED_ONLY: '1',
    ...(runtimeRoot
      ? { QWEN_AUDIO_AGENT_RUNTIME_ROOT: runtimeRoot }
      : {}),
    ...(sourceRoot
      ? { QWEN_AUDIO_AGENT_SOURCE_ROOT: sourceRoot }
      : {}),
  }
}

export function desktopGatewayCompatibility(health, env = process.env) {
  const expectedRealtime = resolveRealtimeFrontendConfiguration(env)
  if (health?.realtimeModel || health?.realtimeModelProfile?.id) {
    const actualModel = String(
      health.realtimeModelProfile?.id || health.realtimeModel,
    ).trim()
    const expectedModel = expectedRealtime.active.model
    if (expectedModel && actualModel !== expectedModel) {
      return {
        compatible: false,
        code: 'realtime-model',
        reason: '已有 Gateway 的 Realtime 模型与桌面设置不一致',
      }
    }
  }
  if (
    health?.realtimeProvider !== expectedRealtime.active.provider
    || health?.realtimeConfigurationSignature !== expectedRealtime.active.signature
  ) {
    return {
      compatible: false,
      code: 'realtime',
      reason: '已有 Gateway 的语音前台配置与桌面设置不一致',
    }
  }
  const expectedProtocol = normalizeBackendProtocol(env.AGENT_PROTOCOL)
  const actualEnabled = health?.backend?.enabled !== false
  const actualProtocol = normalizeBackendProtocol(
    health?.backend?.kind || health?.backend?.protocol,
  )
  if (
    actualEnabled !== Boolean(expectedProtocol)
    || actualProtocol !== expectedProtocol
  ) {
    return {
      compatible: false,
      code: 'backend',
      reason: '已有 Gateway 的后台 Agent 与桌面设置不一致',
    }
  }
  if (expectedProtocol) {
    const definition = backendDefinition(expectedProtocol)
    const configuredBaseUrl = String(
      definition?.baseUrlEnvironment
        ? env[definition.baseUrlEnvironment] || ''
        : '',
    ).trim()
    const expectedOwnership = resolveBackendOwnership(expectedProtocol, {
      baseUrlConfigured: Boolean(configuredBaseUrl),
      requestedOwnership: env.QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP,
    })
    const actualOwnership = String(
      health?.backend?.ownership
      || (health?.backend?.mode === 'compatible' ? 'external' : 'owned'),
    ).toLowerCase()
    if (expectedOwnership !== actualOwnership) {
      return {
        compatible: false,
        code: 'ownership',
        reason: '已有 Gateway 的后台进程归属与桌面设置不一致',
      }
    }
    if (expectedOwnership === 'external' && definition?.baseUrlEnvironment) {
      const actualBaseUrl = String(health?.backend?.baseUrl || '').trim()
      let sameOrigin = false
      try {
        sameOrigin = Boolean(actualBaseUrl)
          && new URL(actualBaseUrl).origin === new URL(configuredBaseUrl).origin
      } catch {
        sameOrigin = false
      }
      if (!sameOrigin) {
        return {
          compatible: false,
          code: 'backend-url',
          reason: '已有 Gateway 的外部后台地址与桌面设置不一致',
        }
      }
    }
    const expectedPermission = effectiveBackendPermissionMode(
      expectedProtocol,
      env.QWEN_AUDIO_AGENT_BACKEND_PERMISSION_MODE,
    )
    const actualPermission = String(
      health?.backend?.permissionMode || 'native',
    ).toLowerCase()
    if (expectedPermission !== actualPermission) {
      return {
        compatible: false,
        code: 'permission',
        reason: '已有 Gateway 的后台权限模式与桌面设置不一致',
      }
    }
    const expectedModel = String(
      env.QWEN_AUDIO_AGENT_BACKEND_MODEL || '',
    ).trim().toLowerCase()
    const actualModel = String(health?.backend?.model || '').trim().toLowerCase()
    if (expectedModel && expectedModel !== actualModel) {
      return {
        compatible: false,
        code: 'model',
        reason: '已有 Gateway 的后台模型与桌面设置不一致',
      }
    }
  }
  return { compatible: true, code: '', reason: '' }
}

export function assertDesktopGatewayCompatibility(health, env = process.env) {
  const result = desktopGatewayCompatibility(health, env)
  if (!result.compatible) {
    throw new Error(`${result.reason}，请先关闭现有 Gateway`)
  }
}

export function resolveBorrowedGatewayAttachment(active, env = process.env) {
  const compatibility = desktopGatewayCompatibility(active?.health, env)
  if (!compatibility.compatible && compatibility.code === 'realtime-model') {
    throw new Error(`${compatibility.reason}，请先关闭现有 Gateway`)
  }
  return {
    origin: active.origin,
    compatibility,
  }
}
