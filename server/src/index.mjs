import { dirname, resolve } from 'node:path'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { loadRuntimeEnvironment } from '../../shared/runtime-environment.mjs'
import { expandProcessPath } from '../../shared/process-path.mjs'
import { ensureBackendSkills } from '../../shared/skill-library.mjs'
import { createLogger } from '../../shared/logger.mjs'
import { acquireGatewayLease } from '../../shared/gateway/lease.mjs'
import { assertGatewaySetup } from '../../shared/gateway/setup.mjs'
import { startManagedBackend } from './process/managed-backend.mjs'

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const root = process.env.QWEN_AUDIO_AGENT_RUNTIME_ROOT || sourceRoot
const runtimeEnvironment = loadRuntimeEnvironment({ root })
// Foreground CLI, launchd/systemd and Electron all resolve user-installed
// backends and stdio MCP servers from the same persisted login-shell PATH.
expandProcessPath({ env: process.env, refreshCache: false })

const logger = createLogger({
  component: 'gateway',
  fileName: 'gateway.log',
})

let backendRuntime
let agentClient
let stopPromise
let exitTimer
let gatewayLease
let gatewayHeartbeat
let closeGatewayApplication

function stop(signal = 'SIGTERM') {
  if (stopPromise) return stopPromise
  clearInterval(gatewayHeartbeat)
  stopPromise = Promise.all([
    backendRuntime?.stop(signal),
    agentClient?.close(),
    closeGatewayApplication?.(),
  ]).catch(error => {
    logger.error('backend.stop_failed', { error })
  }).finally(() => logger.flush())
  return stopPromise
}

function stopAndExit(signal) {
  if (!exitTimer) {
    exitTimer = setTimeout(() => process.exit(0), 2000)
  }
  stop(signal).finally(() => process.exit(0))
}

try {
  // Setup gate: refuse an unconfigured start before touching the lease. A
  // Gateway that listens but cannot connect its voice is harder to diagnose
  // than a refusal the user can act on.
  assertGatewaySetup()
  gatewayLease = acquireGatewayLease(runtimeEnvironment.stateDirectory, {
    owner: process.env.QWEN_AUDIO_GATEWAY_OWNER
      || (process.env.QWEN_AUDIO_AGENT_DESKTOP === '1' ? 'desktop' : 'cli'),
  })
  process.env.QWEN_AUDIO_GATEWAY_INSTANCE_ID = gatewayLease.instanceId
  process.env.QWEN_AUDIO_GATEWAY_STARTED_AT = new Date().toISOString()
  logger.info('gateway.lease_acquired', {
    instanceId: gatewayLease.instanceId,
    owner: process.env.QWEN_AUDIO_GATEWAY_OWNER
      || (process.env.QWEN_AUDIO_AGENT_DESKTOP === '1' ? 'desktop' : 'cli'),
  })
  // 백그라운드 전환 또는 새로 설치 후 기존 스킬을 보충합니다. 일상적으로는 밀리초 단위 로컬 diff를 수행하며, 실제로 누락된 경우에만 한 번만 skills.sh를
  // 동기화 실행하여 백그라운드가 첫 번째 스캔 전에 스킬이 준비되도록 보장합니다.
  try {
    const backfill = ensureBackendSkills({ protocol: process.env.AGENT_PROTOCOL })
    if (backfill.refreshed) {
      logger.info('skills.backfilled', {
        backend: process.env.AGENT_PROTOCOL,
        installer: backfill.installer,
        installed: backfill.installed,
      })
    }
    for (const failure of backfill.failures || []) {
      logger.warn('skills.backfill_failed', failure)
    }
  } catch (error) {
    // 오프라인 대기 실패 시 음성 게이트웨이 시작을 차단하지 않음; 스킬은 다음 시작 시 보충 가능.
    logger.warn('skills.backfill_failed', { error })
  }
  backendRuntime = await startManagedBackend({ root, logger })
  const managedBackend = backendRuntime.child
  const onManagedBackendExit = (code, signal) => {
    if (stopPromise) return
    const reason = signal || code || 'unknown'
    logger.error('backend.exited', { code, signal, reason })
    stop('SIGTERM').finally(() => process.exit(1))
  }
  if (managedBackend?.exitCode != null || managedBackend?.signalCode != null) {
    onManagedBackendExit(
      managedBackend.exitCode,
      managedBackend.signalCode,
    )
  } else {
    managedBackend?.once('exit', onManagedBackendExit)
  }
  const agentModule = await import('./backend/adapters/agent-client.mjs')
  agentClient = agentModule.agent
  process.once('SIGINT', () => {
    stopAndExit('SIGINT')
  })
  process.once('SIGTERM', () => {
    stopAndExit('SIGTERM')
  })
  if (process.connected) {
    process.once('disconnect', () => {
      stopAndExit('SIGTERM')
    })
  }
  process.once('exit', () => {
    clearInterval(gatewayHeartbeat)
    backendRuntime?.close()
    agentClient?.close()
    gatewayLease?.release()
  })
  const gatewayApplication = await import('./app/bootstrap.mjs')
  const { server } = gatewayApplication
  closeGatewayApplication = gatewayApplication.close
  if (!server.listening) await once(server, 'listening')
  const address = server.address()
  const port = address && typeof address === 'object'
    ? address.port
    : Number(process.env.PORT || 3101)
  const configuredHost = process.env.HOST || '127.0.0.1'
  // The lease is a local control-plane address. A wildcard listener is not a
  // client destination, so keep local process discovery on loopback.
  const host = ['0.0.0.0', '::', '[::]'].includes(configuredHost)
    ? '127.0.0.1'
    : configuredHost
  gatewayLease.update({
    state: 'ready',
    origin: `http://${host}:${port}`,
  })
  gatewayHeartbeat = setInterval(() => gatewayLease?.update(), 15_000)
  gatewayHeartbeat.unref?.()
} catch (error) {
  clearInterval(gatewayHeartbeat)
  stop()
  gatewayLease?.release()
  logger.fatal('gateway.start_failed', { error })
  process.exitCode = 1
}
