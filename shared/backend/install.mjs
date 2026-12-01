// 백엔드 에이전트 자동 설치에 필요한 설치 사양(INSTALL_SPECS), 지원 여부 조회(installSupport), 실행기(installBackend)를
// 한곳에서 관리한다. CLI의 qwenaudio install과 데스크톱 설정 창의 설치 버튼이 같은 로직을 사용한다.
//  데이터만으로 테스트할 수 있도록 spawn, 확인, 진행 상황 콜백을 모두 주입한다.
//
// 누락된 구성 요소에는 기본적으로 공식 latest 버전을 설치한다. 기존 구성 요소는 재설치하거나 다운그레이드하지 않는다. 각 packageEnv로 버전을 지정할
// 수 있다. npm의 kimi-code, codebuddy, hermes-agent 같은 동명 패키지는 제3자 패키지 또는 자리표시자이므로 설치 사양에 넣지 않는다.

import { spawn, spawnSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { resolve, win32 } from 'node:path'
import { homedir } from 'node:os'
import {
  commandDirectory,
  mergeSearchPath,
  pathDelimiter,
} from '../path-environment.mjs'
import { inspectBackendAuthentication } from './auth-status.mjs'
import { backendDefinition } from './catalog.mjs'
import {
  backendConfigurationAction,
  backendOnboardingAdapter,
  resolveBackendOnboarding,
} from './onboarding.mjs'
import {
  backendAuthenticationSupport,
  backendConfigurationSupport,
  backendLifecycleSpec,
  resolveBackendLifecycle,
} from './lifecycle.mjs'
import { findExecutable, inspectBackendSetups } from './setup.mjs'
import { backendRuntimeDirectory } from './runtime-package.mjs'

const DEFAULT_STEP_TIMEOUT_MS = 10 * 60 * 1000
const MAX_INSTALL_OUTPUT_CHARS = 64 * 1024

function clean(value) {
  return String(value || '').trim()
}

function environmentPath(env) {
  const key = Object.keys(env).find(name => name.toLowerCase() === 'path')
  return key ? String(env[key] || '') : ''
}

// Windows에서 npm.cmd는 cmd.exe로 실행해야 한다. C:\Program Files\nodejs\npm.cmd처럼 공백이 있는 경로에 따옴표가 없으면
// cmd.exe가 첫 공백에서 경로를 자른다.
function windowsShellCommand(command, platform) {
  const value = String(command || '')
  return platform === 'win32' && /\s/.test(value) && !/^".*"$/.test(value)
    ? `"${value}"`
    : value
}

function specSteps(id, platform) {
  const onboarding = backendOnboardingAdapter(id, { platform })
  const spec = onboarding.installation
  if (!spec) return { lifecycle: backendLifecycleSpec(id), spec: null, steps: [] }
  return {
    lifecycle: backendLifecycleSpec(id),
    spec,
    steps: spec.steps.filter(step => (
      !step.platforms || step.platforms.includes(platform)
    )),
  }
}

function stepPackage(step, env) {
  return clean(env[step.packageEnv]) || step.package
}

function stepDisplay(step, env, id) {
  if (step.kind === 'script') return step.command
  if (step.scope === 'backend') {
    return `npm ${npmStepArgs(step, env, id).map(value => JSON.stringify(value)).join(' ')}`
  }
  const registry = clean(step.registry)
  return `npm install -g${registry ? ` --registry=${registry}` : ''} ${
    stepPackage(step, env)
  }`
}

function npmStepArgs(step, env, id) {
  const registry = clean(step.registry)
  return [
    'install',
    ...(step.scope === 'backend'
      ? ['--prefix', backendRuntimeDirectory(id, env), '--no-save', '--package-lock=false', '--ignore-scripts', '--no-audit', '--no-fund']
      : ['-g']),
    ...(registry ? [`--registry=${registry}`] : []),
    stepPackage(step, env),
  ]
}

function stepTitle(step, index) {
  return step.label ? `步骤 ${index + 1}（${step.label}）` : `步骤 ${index + 1}`
}

// 기존 호출부와의 호환성을 유지한다. 새 코드에서는 lifecycle.mjs의 수명 주기 기능을 사용한다.
export const authenticationSupport = backendAuthenticationSupport

function resolvedAuthentication(id, observed, options) {
  const action = backendAuthenticationSupport(id, options)
  const status = observed?.status || 'unknown'
  return {
    ...action,
    status,
    required: action.required && status === 'unauthenticated',
    actionAvailable: action.supported && status !== 'authenticated',
  }
}

async function observedAuthentication(item, id, {
  env,
  platform,
  inspectAuthentication,
}) {
  if (item?.authentication?.status) return item.authentication
  return inspectAuthentication(id, {
    command: item?.backend?.path,
    env,
    platform,
  })
}

// 현재 플랫폼에서 해당 백엔드의 자동 설치를 지원하는지 판정하는 순수 함수다. 데스크톱 목록과 CLI 사전 검사에서 함께 사용한다.
export function installSupport(id, {
  env = process.env,
  platform = process.platform,
  item,
} = {}) {
  const definition = backendDefinition(id)
  if (!definition) {
    return { supported: false, reason: `不支持的后台：${clean(id)}` }
  }
  const { spec, steps } = specSteps(definition.id, platform)
  if (!spec) {
    return {
      supported: false,
      reason: definition.setup?.integration === 'llm'
        ? '裸 LLM 后台为内置适配器，无需安装；请配置 API Key、Base URL 与模型'
        : '通用 ACP 接入的 Agent 需自行安装，并通过 ACP_COMMAND 配置',
    }
  }
  if (!steps.length) {
    return {
      supported: false,
      reason: spec.manualHints?.[platform] || '当前平台暂不支持一键安装',
    }
  }
  const pending = steps.filter(step => !stepComponentInstalled(step, item))
  return {
    supported: true,
    requiresConfirmation: pending.some(step => step.kind === 'script'),
    authentication: backendAuthenticationSupport(definition.id, {
      env,
      platform,
    }),
    steps: pending.map((step, index) => ({
      kind: step.kind,
      component: step.component || 'backend',
      title: stepTitle(step, index),
      display: stepDisplay(step, env, definition.id),
    })),
  }
}

// 데스크톱 렌더러가 사용할 수 있도록 탐지 보고서에 백엔드별 설치 지원 정보를 추가한다. 렌더러에서는 Node 모듈을 직접 불러올 수 없다.
export function withBackendLifecycle(report, {
  env = process.env,
  platform = process.platform,
} = {}) {
  return {
    ...report,
    backends: (report?.backends || []).map(item => {
      const definition = backendDefinition(item.id)
      const authentication = resolvedAuthentication(
        item.id,
        item.authentication,
        { env, platform },
      )
      const install = installSupport(item.id, { env, platform, item })
      const configuration = {
        ...backendConfigurationSupport(item.id, { env, platform }),
        required: authentication.required === true,
        status: authentication.status,
        actionAvailable: authentication.actionAvailable === true,
        action: backendConfigurationAction(item.id, { env, platform }),
      }
      return {
        ...item,
        install,
        authentication,
        onboarding: resolveBackendOnboarding(item, {
          installation: install,
          configuration,
        }),
        ...(definition?.supportsExternalService
          ? {
              externalService: {
                supported: true,
                defaultBaseUrl: definition.defaultBaseUrl || '',
                credential: Boolean(
                  definition.externalService?.credentialEnvironment,
                ),
              },
            }
          : {}),
        lifecycle: resolveBackendLifecycle(item, {
          installation: install,
          configuration,
          authentication,
        }),
      }
    }),
  }
}

// 이전 이름도 제공해 외부 모듈의 기존 import가 업그레이드 후에도 동작하도록 한다.
export const withInstallSupport = withBackendLifecycle

// npm 자식 프로세스의 실행 환경을 만든다. npmCommand에서 디렉터리를 추출해 PATH에 추가하면 postinstall 같은 훅에서도 node.exe를
// 실행할 수 있다.
function npmRunEnv(baseEnv, npmCommand, platform = process.platform) {
  const env = { ...baseEnv, npm_config_yes: 'true' }
  if (!npmCommand) return env

  const npmDir = commandDirectory(npmCommand, platform)
  const currentPath = env.PATH || ''
  const delimiter = pathDelimiter(platform)

  // C:\tools\nodejs\npm.cmd처럼 실행 파일까지 들어 있는 PATH 항목을 올바른 디렉터리로 바꾼다.
  const cleaned = currentPath.split(delimiter).map(entry => {
    const trimmed = entry.trim()
    if (!trimmed) return ''
    // .cmd 또는 .exe로 끝나는 파일 경로 항목은 npm이 있는 디렉터리로 바꾼다.
    const lower = trimmed.toLowerCase()
    if (lower.endsWith('.cmd') || lower.endsWith('.exe') || lower.endsWith('.bat')) {
      return ''
    }
    return trimmed
  }).filter(Boolean)

  // npm이 있는 디렉터리를 맨 앞에 둔다.
  env.PATH = mergeSearchPath(cleaned.join(delimiter), npmDir, { platform })
  return env
}

function runStep(command, args, {
  env,
  platform,
  spawnImpl,
  onOutput,
  signal,
  timeoutMs,
  killImpl,
  treeSpawnImpl,
}) {
  return new Promise(resolvePromise => {
    if (signal?.aborted) {
      resolvePromise({ code: -1, aborted: true, output: '' })
      return
    }
    let child
    let output = ''
    try {
      child = spawnImpl(windowsShellCommand(command, platform), args, {
        env: { ...env },
        windowsHide: true,
        shell: platform === 'win32',
        detached: platform !== 'win32',
      })
    } catch (error) {
      resolvePromise({ code: -1, error })
      return
    }
    let settled = false
    let timer
    const stop = () => {
      if (platform === 'win32' && Number.isInteger(child?.pid)) {
        try {
          const killer = treeSpawnImpl('taskkill', [
            '/pid', String(child.pid), '/t', '/f',
          ], {
            windowsHide: true,
            stdio: 'ignore',
          })
          killer.once?.('error', () => child?.kill?.('SIGTERM'))
          killer.unref?.()
          return
        } catch {
          // Fall back to terminating the direct child.
        }
      }
      if (platform !== 'win32' && Number.isInteger(child?.pid)) {
        try {
          killImpl(-child.pid, 'SIGTERM')
          return
        } catch {
          // The process may have exited or may not be a group leader.
        }
      }
      child?.kill?.('SIGTERM')
    }
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      result.output = output
      resolvePromise(result)
    }
    const appendOutput = (stream, chunk) => {
      output = `${output}[${stream}] ${String(chunk)}`
        .slice(-MAX_INSTALL_OUTPUT_CHARS)
      onOutput(stream, chunk)
    }
    const abort = () => {
      stop()
      finish({ code: -1, aborted: true })
    }
    child.stdout?.on('data', chunk => {
      appendOutput('stdout', chunk)
    })
    child.stderr?.on('data', chunk => {
      appendOutput('stderr', chunk)
    })
    child.once('error', error => finish({ code: -1, error }))
    child.once('close', code => finish({ code: code ?? -1 }))
    signal?.addEventListener('abort', abort, { once: true })
    timer = setTimeout(() => {
      stop()
      finish({ code: -1, timeout: true })
    }, timeoutMs)
  })
}

// 데스크톱 전체 재검사처럼 모든 백엔드의 보고서를 받을 수도 있으므로 id로 대상 백엔드를 찾는다.
function reportItem(report, id) {
  return report?.backends?.find(entry => entry.id === id)
    || report?.backends?.[0]
    || null
}

// 설치 여부와 사용 가능 여부를 따로 판정해 호환성이나 설정 문제 때문에 사용자의 기존 설치를 덮어쓰지 않도록 한다. 보고서에 구성 요소별 정보가 없으면 설치 단계를
// 유지한다.
function stepComponentInstalled(step, item) {
  if (!item || typeof item !== 'object') return false
  const component = step.component === 'adapter' ? item.adapter : item.backend
  if (!component || typeof component !== 'object') return false
  return (component.installed ?? component.ready) === true
}

// PowerShell의 Get-Command로 npm.cmd를 찾는다. PowerShell 프로세스의 PATH에 searchPath를 전달해
// powershell.exe 자체도 찾을 수 있게 한다.
function findNpmWithPowerShell(searchPath, env) {
  try {
    const psEnv = { ...env, PATH: searchPath || env.PATH || '' }
    const result = spawnSync('powershell.exe', [
      '-Command',
      'Get-Command npm -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source',
    ], { env: psEnv, encoding: 'utf8', windowsHide: true, timeout: 8000 })
    if (result.status === 0 && result.stdout) {
      const path = result.stdout.trim().split(/\r?\n/)[0]
      if (path) return path
    }
  } catch {
    return ''
  }
}

// findExecutable을 거치지 않고 PATH에서 npm.cmd를 찾는다. C:\tools\nodejs\npm.cmd처럼 항목이 실행 파일 자체를 가리키는
// 경우도 처리한다.
function findNpmDirectly(searchPath) {
  if (!searchPath) return ''
  const targets = ['npm.cmd', 'npm']
  for (const entry of searchPath.split(';')) {
    const trimmed = entry.trim()
    if (!trimmed) continue

    // PATH 항목이 대상 파일명으로 끝나면 그대로 사용한다.
    for (const target of targets) {
      if (trimmed.toLowerCase().endsWith(`\\${target}`)) {
        try {
          accessSync(trimmed, constants.F_OK)
          return trimmed
        } catch { /* skip */ }
      }
    }

    // 일반적인 경우 디렉터리에 npm.cmd를 붙인다.
    for (const target of targets) {
      const candidate = win32.join(trimmed, target)
      try {
        accessSync(candidate, constants.F_OK)
        return candidate
      } catch { /* skip */ }
    }
  }
  return ''
}

// 마지막으로 알려진 설치 디렉터리와 모든 PATH 디렉터리에서 npm.cmd를 직접 찾는다.
function findNpmByScanningDirectories(searchPath, env) {
  const hardcoded = [
    'C:\\Program Files\\nodejs\\npm.cmd',
    'C:\\Program Files (x86)\\nodejs\\npm.cmd',
    `${env.LOCALAPPDATA || ''}\\Programs\\nodejs\\npm.cmd`,
    `${env.LOCALAPPDATA || ''}\\Volta\\npm.cmd`,
    `${env.APPDATA || ''}\\npm\\npm.cmd`,
    `${env.APPDATA || ''}\\nvm\\npm.cmd`,
    `${env.USERPROFILE || env.HOME || ''}\\AppData\\Roaming\\npm\\npm.cmd`,
    `${env.NVM_SYMLINK || ''}\\npm.cmd`,
  ].filter(Boolean)

  const candidates = [...hardcoded]
  // PATH에 있는 각 디렉터리도 검색한다.
  if (searchPath) {
    for (const entry of searchPath.split(';')) {
      const trimmed = entry.trim()
      if (!trimmed) continue
      // PATH 항목 자체가 대상 파일일 수도 있다.
      if (trimmed.toLowerCase().endsWith('\\npm.cmd')) {
        candidates.push(trimmed)
      }
      // 일반적인 경로는 디렉터리에 npm.cmd를 붙여 구한다.
      candidates.push(win32.join(trimmed, 'npm.cmd'))
    }
  }
  for (const candidate of [...new Set(candidates)]) {
    try {
      accessSync(candidate, constants.F_OK)
      return candidate
    } catch { /* skip */ }
  }
  return ''
}

// 백엔드를 한 번 탐지한 뒤 누락된 구성 요소만 설치한다. 예를 들어 Codex가 있고 ACP 어댑터만 없으면 Codex 설치를 건너뛴다. 설치 명령을 차례로
// 실행하며 script 단계는 먼저 confirmStep으로 확인한다. 성공하면 상태를 다시 탐지한다. 반환 형식은 { ok, report?, loginHint?,
// alreadyInstalled?, error? }이며 error.code는 UNSUPPORTED / NPM_MISSING / DECLINED / CANCELLED
// /
// STEP_TIMEOUT / STEP_FAILED / VERIFY_FAILED。
export async function installBackend(id, {
  env = process.env,
  platform = process.platform,
  spawnImpl = spawn,
  find = command => findExecutable(command, { env, platform }),
  confirmStep = async () => false,
  onProgress = () => {},
  inspect = async options => inspectBackendSetups(options),
  inspectAuthentication = inspectBackendAuthentication,
  signal,
  stepTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  killImpl = process.kill,
  treeSpawnImpl = spawn,
} = {}) {
  const support = installSupport(id, { env, platform })
  if (!support.supported) {
    return {
      ok: false,
      error: { code: 'UNSUPPORTED', message: support.reason },
    }
  }
  const definition = backendDefinition(id)
  const { steps } = specSteps(definition.id, platform)

  // Windows에서 process.env가 PATH 대신 Path를 사용할 수 있으므로 키 이름을 정규화한다.
  const resolvedEnv = env.PATH
    ? env
    : { ...env, PATH: environmentPath(env) }

  const before = await inspect({ env: resolvedEnv, platform, backend: definition.id })
  const beforeItem = reportItem(before, definition.id)
  const pending = steps.filter(step => (
    !stepComponentInstalled(step, beforeItem)
  ))
  if (!pending.length && beforeItem?.ready === true) {
    const observed = await observedAuthentication(beforeItem, definition.id, {
      env: resolvedEnv,
      platform,
      inspectAuthentication,
    })
    const authentication = resolvedAuthentication(
      definition.id,
      observed,
      { env: resolvedEnv, platform },
    )
    const configurationHint = backendOnboardingAdapter(definition.id, {
      env: resolvedEnv,
      platform,
    }).configuration.action?.hint
    return {
      ok: true,
      report: before,
      configurationHint,
      loginHint: configurationHint,
      authentication,
      alreadyInstalled: true,
    }
  }

  // 주입한 find로 npm을 찾는다. 기본값은 findExecutable이며 테스트에서 교체할 수 있다. Windows의 비정상적인 PATH 항목도 처리하도록 대체
  // 탐색을 제공한다.
  let npmCommand = ''
  if (pending.some(step => step.kind === 'npm')) {
    npmCommand = find(platform === 'win32' ? 'npm.cmd' : 'npm') || find('npm')

    if (!npmCommand && platform === 'win32') {
      const searchPath = resolvedEnv.PATH || ''
      npmCommand = findNpmDirectly(searchPath)
        || findNpmWithPowerShell(searchPath, resolvedEnv)
        || findNpmByScanningDirectories(searchPath, resolvedEnv)
    }

    if (!npmCommand) {
      return {
        ok: false,
        error: {
          code: 'NPM_MISSING',
          message: '未找到 npm，请先安装 Node.js（自带 npm）后重试',
        },
      }
    }
  }

  for (const [index, step] of steps.entries()) {
    const display = stepDisplay(step, env, definition.id)
    if (!pending.includes(step)) {
      onProgress({
        step: index,
        phase: 'skip',
        title: stepTitle(step, index),
        display,
      })
      continue
    }
    onProgress({
      step: index,
      phase: 'start',
      title: stepTitle(step, index),
      display,
    })
    if (step.kind === 'script') {
      const confirmed = await confirmStep({
        index,
        display,
        command: step.command,
      })
      if (!confirmed) {
        return {
          ok: false,
          error: { code: 'DECLINED', message: '已取消安装' },
        }
      }
    }
    const result = step.kind === 'npm'
      ? await runStep(npmCommand, npmStepArgs(step, env, definition.id), {
        env: npmRunEnv(resolvedEnv, npmCommand, platform),
        platform,
        spawnImpl,
        signal,
        timeoutMs: stepTimeoutMs,
        killImpl,
        treeSpawnImpl,
        onOutput: (stream, chunk) => onProgress({
          step: index,
          phase: 'output',
          stream,
          chunk: String(chunk),
        }),
      })
      : platform === 'win32'
        ? await runStep('powershell.exe', ['-ExecutionPolicy', 'Bypass', '-Command', step.command], {
          env: resolvedEnv,
          platform,
          spawnImpl,
          signal,
          timeoutMs: stepTimeoutMs,
          killImpl,
          treeSpawnImpl,
          onOutput: (stream, chunk) => onProgress({
            step: index,
            phase: 'output',
            stream,
            chunk: String(chunk),
          }),
        })
        : await runStep('/bin/sh', ['-c', step.command], {
          env: resolvedEnv,
          platform,
          spawnImpl,
          signal,
          timeoutMs: stepTimeoutMs,
          killImpl,
          treeSpawnImpl,
          onOutput: (stream, chunk) => onProgress({
            step: index,
            phase: 'output',
            stream,
            chunk: String(chunk),
          }),
        })
    if (result.aborted) {
      return {
        ok: false,
        error: { code: 'CANCELLED', message: '安装已取消' },
      }
    }
    if (result.timeout) {
      return {
        ok: false,
        error: {
          code: 'STEP_TIMEOUT',
          message: `安装命令执行超时：${display}`,
        },
      }
    }
    if (result.code !== 0) {
      const outputTail = (result.output || '').trimEnd()
      return {
        ok: false,
        error: {
          code: 'STEP_FAILED',
          message: `安装命令执行失败（退出码 ${result.code}）：${display}`,
          exitCode: result.code,
          cause: result.error?.message || outputTail || '',
        },
      }
    }
    if (step.kind === 'npm' && step.scope !== 'backend' && npmCommand) {
      // npm install -g가 성공하면 resolvedEnv.PATH에 전역 bin 디렉터리를 추가해야 다음 검증 단계에서 새 실행 파일을 찾을 수 있다.
      const prefixResult = spawnSync(
        windowsShellCommand(npmCommand, platform),
        ['config', 'get', 'prefix'],
        {
          env: npmRunEnv(resolvedEnv, npmCommand, platform),
          encoding: 'utf8',
          // 설치 단계와 마찬가지로 Node는 셸을 거치지 않고 .cmd를 실행하면 EINVAL을 반환한다.
          shell: platform === 'win32',
          windowsHide: true,
        },
      )
      const rawPrefix = (prefixResult.stdout || '').trim()
      const npmGlobalBin = rawPrefix
        ? platform === 'win32'
          ? resolve(rawPrefix, '')
          : resolve(rawPrefix, 'bin')
        : platform === 'win32'
          ? resolve(homedir(), 'AppData', 'Roaming', 'npm')
          : '/usr/local/bin'
      resolvedEnv.PATH = mergeSearchPath(
        resolvedEnv.PATH,
        npmGlobalBin,
        { platform },
      )
    }
    onProgress({ step: index, phase: 'done', title: stepTitle(step, index) })
  }

  const report = await inspect({ env: resolvedEnv, platform, backend: definition.id })
  const item = reportItem(report, definition.id)
  if (!item || item.ready !== true) {
    return {
      ok: false,
      report,
      error: {
        code: 'VERIFY_FAILED',
        message: item?.issues?.[0]
          || '安装已完成，但检测仍不可用；请新开终端确认命令可用后重试',
      },
    }
  }
  const observed = await observedAuthentication(item, definition.id, {
    env,
    platform,
    inspectAuthentication,
  })
  const authentication = resolvedAuthentication(
    definition.id,
    observed,
    { env, platform },
  )
  const configurationHint = backendOnboardingAdapter(definition.id, {
    env: resolvedEnv,
    platform,
  }).configuration.action?.hint
  return {
    ok: true,
    report,
    configurationHint,
    loginHint: configurationHint,
    authentication,
  }
}
