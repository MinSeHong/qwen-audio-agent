import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve, win32 } from 'node:path'

import { resolveRuntimePaths } from './runtime-paths.mjs'

const PATH_MARK = 'QWEN_AUDIO_AGENT_PATH'

export function loginShellPath({
  shell,
  spawnImpl = spawnSync,
  timeoutMs = 3000,
} = {}) {
  if (!shell) return ''
  try {
    // -l은 로그인 셸 설정(예: homebrew)을, -i는 대화형 셸 설정(보통 nvm 같은 버전 관리자를 초기화하는 곳)을 읽는다. 셸 초기화 스크립트의 다른
    // 출력과 구분하도록 표시한 구간만 추출한다.
    const result = spawnImpl(
      shell,
      ['-l', '-i', '-c', `echo "${PATH_MARK}<<<$PATH>>>"`],
      { encoding: 'utf8', timeout: timeoutMs, windowsHide: true },
    )
    const match = String(result?.stdout || '').match(
      new RegExp(`${PATH_MARK}<<<([\\s\\S]*?)>>>`),
    )
    return match ? match[1].trim() : ''
  } catch {
    return ''
  }
}

export function fallbackPathDirectories(home) {
  return [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(home ? [`${home}/.local/bin`] : []),
  ]
}

export function pathCacheFile(env = process.env) {
  return resolve(resolveRuntimePaths({ env }).cacheDirectory, 'login-shell-path.json')
}

export function readPathCache(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof data?.path === 'string' && data.path) return data.path
  } catch {
    // 손상된 캐시는 없는 것으로 취급하고 다음 시작에 다시 만든다.
  }
  return ''
}

function writePathCache(file, pathValue) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ path: pathValue }), 'utf8')
  } catch {
    // 캐시 쓰기 실패는 다음 시작 속도에만 영향을 준다. 이번 실행에서 PATH를 확장하는 동작은 계속한다.
  }
}

function applyMissingPath(
  env,
  pathValue,
  existsImpl,
  { delimiter = ':', normalize = value => value } = {},
) {
  const current = (env.PATH || '').split(delimiter).filter(Boolean)
  const known = new Set(current.map(normalize))
  const missing = []
  for (const dir of pathValue.split(delimiter).filter(Boolean)) {
    const normalized = normalize(dir)
    if (known.has(normalized) || !existsImpl(dir)) continue
    known.add(normalized)
    missing.push(dir)
  }
  if (missing.length === 0) return false
  env.PATH = [...current, ...missing].join(delimiter)
  return true
}

export function windowsPathDirectories(env = process.env) {
  const home = env.USERPROFILE || env.HOME
  const directories = [
    env.QWEN_AUDIO_AGENT_NODE_PATH,
    win32.join(env.ProgramFiles || 'C:\\Program Files', 'nodejs'),
    win32.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs'),
    ...(env.LOCALAPPDATA
      ? [
          win32.join(env.LOCALAPPDATA, 'Programs', 'nodejs'),
          win32.join(env.LOCALAPPDATA, 'nvm'),
        ]
      : []),
    ...(env.APPDATA
      ? [
          win32.join(env.APPDATA, 'npm'),
          win32.join(env.APPDATA, 'nvm'),
        ]
      : []),
    ...(home
      ? [
          win32.join(home, 'AppData', 'Roaming', 'npm'),
          win32.join(home, 'AppData', 'Roaming', 'nvm'),
          win32.join(home, '.nvm'),
        ]
      : []),
    env.NVM_HOME,
    env.NVM_SYMLINK,
  ].filter(Boolean)
  return [...new Map(
    directories.map(dir => [win32.normalize(dir).toLowerCase(), dir]),
  ).values()]
}

// 일반적인 버전 관리자의 하위 디렉터리에서 실제 node.exe를 찾는다. fnm이나 Volta가 시스템 PATH를 수정하지 않아 where로 node 또는 npm을
// 찾지 못할 때 사용한다.
function discoverNodeInstallations(env, existsImpl) {
  const found = []

  // fnm은 %APPDATA%\fnm\node-versions 아래의 버전별 디렉터리를 검사한다.
  if (env.APPDATA) {
    const fnmVersions = win32.join(env.APPDATA, 'fnm', 'node-versions')
    if (existsImpl(fnmVersions)) {
      try {
        const versions = readdirSync(fnmVersions)
        for (const ver of versions) {
          const nodePath = win32.join(fnmVersions, ver, 'installation', 'node.exe')
          if (existsImpl(nodePath)) {
            found.push(win32.dirname(nodePath))
          }
        }
      } catch {
        // 읽을 수 없는 디렉터리는 건너뛴다.
      }
    }
  }

  // Volta는 %LOCALAPPDATA%\Volta\tools\image\node 아래의 버전별 디렉터리를 검사한다.
  if (env.LOCALAPPDATA) {
    const voltaNode = win32.join(env.LOCALAPPDATA, 'Volta', 'tools', 'image', 'node')
    if (existsImpl(voltaNode)) {
      try {
        const versions = readdirSync(voltaNode)
        for (const ver of versions) {
          const nodePath = win32.join(voltaNode, ver, 'node.exe')
          if (existsImpl(nodePath)) {
            found.push(win32.dirname(nodePath))
          }
        }
      } catch {
        // 읽을 수 없는 디렉터리는 건너뛴다.
      }
    }
  }

  return [...new Set(found)]
}

// Electron이 불완전한 PATH를 상속하는 경우를 위해 Windows 레지스트리에서 시스템 및 사용자 PATH를 모두 읽는다. 환경 변수를 확장한 디렉터리
// 목록을 반환한다.
function getWindowsRegistryPath(spawnImpl, env = process.env) {
  const paths = []
  const expand = value => value.replace(/%([^%]+)%/g, (_, name) => (
    env[name] || process.env[name] || `%${name}%`
  ))
  const regQuery = (key) => {
    try {
      const result = spawnImpl('reg', [
        'query', key, '/v', 'Path',
      ], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
      const match = (result.stdout || '').match(
        /Path\s+REG(?:_EXPAND)?_SZ\s+(.+)/,
      )
      return match ? match[1].trim() : ''
    } catch {
      return ''
    }
  }
  const machinePath = regQuery(
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  )
  if (machinePath) {
    paths.push(...machinePath.split(';').map(expand).filter(Boolean))
  }
  const userPath = regQuery('HKCU\\Environment')
  if (userPath) {
    paths.push(...userPath.split(';').map(expand).filter(Boolean))
  }
  return paths
}

// 지정한 PATH에서 명령을 검색해 처음 일치한 전체 경로를 반환한다. shell: true 대신 cmd.exe /c where를 사용해 Node.js 22의
// DEP0190 경고와 셸 인자 해석 문제를 피한다.
function resolveWindowsCommand(command, pathDirs, spawnImpl) {
  const pathEnv = pathDirs.join(win32.delimiter)
  try {
    const result = spawnImpl('cmd.exe', ['/c', 'where', command], {
      env: { ...process.env, PATH: pathEnv },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    })
    if (result.status === 0 && result.stdout) {
      return result.stdout.trim().split(/\r?\n/)[0]
    }
  } catch {
    // ignore
  }
  return ''
}

function applyWindowsPath(env, existsImpl, spawnImpl) {
  // 1. 레지스트리에서 시스템 및 사용자의 전체 PATH를 읽는다.
  const registryPaths = getWindowsRegistryPath(spawnImpl, env)

  // 2. 상속한 PATH, 레지스트리 PATH, 기본 디렉터리를 합친다.
  //    PATH 항목 자체가 C:\tools\nodejs\npm.cmd 같은 실행 파일 경로라면,
  //    파일 경로 대신 상위 디렉터리를 사용해야 where와 node 자식 프로세스가 그 디렉터리를 검색할 수 있다.
  const sourceDirs = (env.PATH || '').split(win32.delimiter).map(entry => {
    const trimmed = entry.trim()
    if (!trimmed) return ''
    const lower = trimmed.toLowerCase()
    if (lower.endsWith('.cmd') || lower.endsWith('.exe') || lower.endsWith('.bat')) {
      return win32.dirname(trimmed)
    }
    return trimmed
  }).filter(Boolean)
  const merged = [
    ...sourceDirs,
    ...registryPaths,
    ...windowsPathDirectories(env),
  ]
  const unique = [...new Set(merged)]

  // 3. where로 node와 npm의 실제 위치를 찾는다.
  const nodeExe = resolveWindowsCommand('node', unique, spawnImpl)
  const npmExe = resolveWindowsCommand('npm', unique, spawnImpl)

  // 4. 실행 파일이 있는 디렉터리를 추출한다.
  const extra = []
  if (nodeExe) {
    const dir = win32.dirname(nodeExe)
    if (existsImpl(dir)) extra.push(dir)
  }
  if (npmExe) {
    const dir = win32.dirname(npmExe)
    if (dir && !extra.some(d => (
      win32.normalize(d).toLowerCase() === win32.normalize(dir).toLowerCase()
    ))) {
      if (existsImpl(dir)) extra.push(dir)
    }
  }

  // 5. where가 실패하면 버전 관리자 디렉터리를 먼저 검사하고 기본 디렉터리를 찾는다.
  let effective = ''
  if (extra.length > 0) {
    effective = extra.join(win32.delimiter)
  } else {
    const discovered = discoverNodeInstallations(env, existsImpl)
    effective = discovered.length > 0
      ? discovered.join(win32.delimiter)
      : windowsPathDirectories(env).join(win32.delimiter)
  }

  return applyMissingPath(env, effective, existsImpl, {
    delimiter: win32.delimiter,
    normalize: value => win32.normalize(value).toLowerCase(),
  })
}

// 캐시가 있으면 로그인 셸을 백그라운드에서 다시 실행해 다음 시작에 사용할 값을 저장한다. 캐시는 속도를 위한 수단이므로 갱신 오류는 무시한다.
function refreshPathCacheAsync({ shell, cacheFile, spawnImpl = spawn }) {
  if (!shell || !cacheFile) return
  try {
    const child = spawnImpl(
      shell,
      ['-l', '-i', '-c', `echo "${PATH_MARK}<<<$PATH>>>"`],
      { windowsHide: true },
    )
    let output = ''
    child.stdout?.on('data', chunk => {
      output += chunk
    })
    child.on('error', () => {})
    child.on('close', () => {
      const match = output.match(
        new RegExp(`${PATH_MARK}<<<([\\s\\S]*?)>>>`),
      )
      if (match?.[1]?.trim()) writePathCache(cacheFile, match[1].trim())
    })
  } catch {
    // ignore
  }
}

// 시작 시 디스크 캐시를 먼저 읽고 백그라운드에서 갱신한다. 첫 실행처럼 캐시가 없을 때만 로그인 셸을 동기적으로 실행한다. 모든 로그인 셸이 실패하면 일반적인 설치
// 디렉터리를 탐색한다.
export function expandProcessPath({
  env = process.env,
  platform = process.platform,
  spawnImpl = spawnSync,
  existsImpl = existsSync,
  cacheFile,
  refreshCache = true,
} = {}) {
  if (platform === 'win32') return applyWindowsPath(env, existsImpl, spawnImpl)
  const cache = cacheFile === undefined ? pathCacheFile(env) : cacheFile
  const cached = cache ? readPathCache(cache) : ''
  if (cached) {
    if (refreshCache) {
      refreshPathCacheAsync({ shell: env.SHELL, cacheFile: cache })
    }
    return applyMissingPath(env, cached, existsImpl)
  }
  const shellPath = loginShellPath({ shell: env.SHELL, spawnImpl })
  const effective = shellPath || fallbackPathDirectories(env.HOME).join(':')
  const expanded = applyMissingPath(env, effective, existsImpl)
  if (cache) writePathCache(cache, shellPath || env.PATH || effective)
  return expanded
}

// 설정 창에서 새로 고침을 누르면 탐지 전에 로그인 셸을 동기적으로 다시 읽어 새 명령을 바로 반영한다. 실패하면 기존 캐시를 유지한다.
export function refreshProcessPath({
  env = process.env,
  platform = process.platform,
  spawnImpl = spawnSync,
  existsImpl = existsSync,
  cacheFile,
} = {}) {
  if (platform === 'win32') return applyWindowsPath(env, existsImpl, spawnImpl)
  const cache = cacheFile === undefined ? pathCacheFile(env) : cacheFile
  const shellPath = loginShellPath({ shell: env.SHELL, spawnImpl })
  const effective = shellPath
    || (cache ? readPathCache(cache) : '')
    || fallbackPathDirectories(env.HOME).join(':')
  const expanded = applyMissingPath(env, effective, existsImpl)
  if (cache) writePathCache(cache, shellPath || env.PATH || effective)
  return expanded
}
