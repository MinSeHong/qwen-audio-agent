import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve, win32 } from 'node:path'
import {
  backendSkillsSpec,
  skillsInstallerAgents,
} from './backend/catalog.mjs'
import { findExecutable } from './backend/setup.mjs'

// qwenaudio skill은 skills.sh(npm 패키지 skills)와 1:1 대응하는 진입점이다. 다운로드, 파일 저장, lockfile 일관성은
// skills.sh가 관리하고 여기서는 인자와 출력만 전달한다. 스킬은 ~/.claude/skills 같은 백엔드 CLI의 사용자 전역 디렉터리에 설치되어 제품
// 안팎과 데스크톱·CLI에서 공유된다.
const DEFAULT_SKILLS_CLI_PACKAGE = 'skills@1.5.22'

function clean(value) {
  return String(value || '').trim()
}

function npmBinFile(directory, name) {
  return directory
    ? win32.join(directory, 'node_modules', 'npm', 'bin', name)
    : ''
}

function defaultReadNpmPrefix(node, script) {
  if (!node || !script) return ''
  try {
    const result = spawnSync(node, [script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    })
    if (result.status !== 0) return ''
    return clean(result.stdout).split(/\r?\n/)[0]
  } catch {
    return ''
  }
}

function windowsNodeExecutable(directory, find, exists, execPath) {
  const bundled = directory ? win32.join(directory, 'node.exe') : ''
  if (bundled && exists(bundled)) return bundled
  const found = find('node')
  if (found) return found
  return /\bnode\.exe$/i.test(execPath) ? execPath : 'node'
}

export function skillsCliPackage(env = process.env) {
  return clean(env.QWEN_AUDIO_AGENT_SKILLS_CLI_PACKAGE)
    || DEFAULT_SKILLS_CLI_PACKAGE
}

// Windows의 npx는 npx.cmd 배치 파일이므로 셸 없이 실행하면 ENOENT가 발생하고, cmd.exe로 실행하면 소스 URL의 &나 % 등이 다시
// 해석된다. 공식 npx.cmd처럼 node로 npx-cli.js를 실행하고 npm prefix를 읽는다. Volta 같은 shim을 쓰는 경우 node.exe 옆의
// 사본도 찾는다.
export function skillsCliInvocation(args, {
  env = process.env,
  platform = process.platform,
  find = findExecutable,
  exists = existsSync,
  execPath = process.execPath,
  readPrefix = defaultReadNpmPrefix,
} = {}) {
  if (platform !== 'win32') return { command: 'npx', args }
  const locate = command => find(command, { env, platform })
  const npx = locate('npx.cmd')
  const directory = npx ? win32.dirname(npx) : ''
  const node = windowsNodeExecutable(directory, locate, exists, execPath)
  const prefixScript = npmBinFile(directory, 'npm-prefix.js')
  const prefix = prefixScript && exists(prefixScript)
    ? readPrefix(node, prefixScript)
    : ''
  const cli = [
    prefix ? npmBinFile(prefix, 'npx-cli.js') : '',
    npmBinFile(directory, 'npx-cli.js'),
    // windowsNodeExecutable이 PATH에서 찾는 'node'만 반환하면 dirname 결과는 '.'이다. 현재 작업 디렉터리 기준의 잘못된 후보를 만들지
    // 않도록 절대 경로인 node만 허용한다.
    node && win32.isAbsolute(node) ? npmBinFile(win32.dirname(node), 'npx-cli.js') : '',
    /\bnode\.exe$/i.test(execPath) ? npmBinFile(win32.dirname(execPath), 'npx-cli.js') : '',
  ].find(path => path && exists(path))
  if (!cli) return { command: 'npx', args }
  return { command: node, args: [cli, ...args] }
}

function defaultSpawn(args) {
  const invocation = skillsCliInvocation(args)
  return spawnSync(invocation.command, invocation.args, {
    encoding: 'utf8',
    windowsHide: true,
    // skills.sh는 저장소를 복제하고 필요에 따라 파일을 다운로드하므로 느린 네트워크에서도 완료할 시간을 충분히 준다.
    timeout: 600_000,
  })
}

export function runSkillsCli(args, {
  spawn = defaultSpawn,
  packageSpec = skillsCliPackage(),
} = {}) {
  const result = spawn(['-y', packageSpec, ...args])
  if (result.error) {
    throw new Error(`skills CLI 启动失败：${result.error.message}`)
  }
  if (result.status !== 0) {
    const detail = clean(result.stderr) || clean(result.stdout)
    throw new Error(`skills CLI 执行失败${detail ? `：\n${detail}` : ''}`)
  }
  return { stdout: String(result.stdout || ''), stderr: String(result.stderr || '') }
}

// 원격 소스의 스킬을 설치하거나 --list로 열거한다. skills.sh와 같은 형식(owner/repo, GitHub·GitLab 등 git URL, tree
// URL, 스킬 페이지 URL, 로컬 디렉터리)을 받는다. 호출부가 agents에 보통 탐지된 백엔드와 현재 설정된 백엔드의 합집합을 전달하며, 생략하면 전체 목록을
// 사용한다.
export function addSkills(source, {
  skills = [],
  list = false,
  agents = skillsInstallerAgents(),
  spawn,
  packageSpec,
} = {}) {
  const target = clean(source)
  if (!target) throw new Error('请提供技能来源（owner/repo、git URL 或 hub 页面 URL）')
  if (list) {
    return runSkillsCli(['add', target, '--list'], { spawn, packageSpec })
  }
  if (!skills.length) {
    throw new Error(
      '请用 --skill 指定要安装的技能（可多次）；'
      + '先运行 --list 查看该来源提供的技能清单',
    )
  }
  return runSkillsCli([
    'add',
    target,
    ...skills.flatMap(name => ['--skill', clean(name)]),
    '-g',
    '--copy',
    '-y',
    ...agents.flatMap(agent => ['-a', agent]),
  ], { spawn, packageSpec })
}

export function listSkills({ spawn, packageSpec } = {}) {
  // 설치에 -g(전역)를 사용하므로 관리 명령도 같은 범위에서 실행한다.
  return runSkillsCli(['list', '-g'], { spawn, packageSpec })
}

export function removeSkill(name, { spawn, packageSpec } = {}) {
  const skill = clean(name)
  if (!skill) throw new Error('请提供要移除的技能名称')
  return runSkillsCli(['remove', skill, '-g', '-y'], { spawn, packageSpec })
}

export function updateSkills({ spawn, packageSpec } = {}) {
  return runSkillsCli(['update', '-g'], { spawn, packageSpec })
}

// skills.sh의 전역 lockfile이 설치된 스킬과 해당 소스 저장소의 기준이다.
const SKILL_LOCK_PATH = '.agents/.skill-lock.json'

// installer를 사용자 홈 기준 전역 스킬 디렉터리로 매핑한다. codex, opencode, kimi는 skills.sh의 universal 그룹에 속해 개별
// 설치 여부와 관계없이 ~/.agents/skills를 함께 사용한다. 세 도구 모두 이 디렉터리를 읽는다. 이 매핑은 catalog 규약의 일부가 아니다.
const INSTALLER_SKILLS_DIRECTORIES = {
  'claude-code': '.claude/skills',
  codex: '.agents/skills',
  opencode: '.agents/skills',
  openclaw: '.openclaw/skills',
  qoder: '.qoder/skills',
  'qwen-code': '.qwen/skills',
  'kimi-code-cli': '.agents/skills',
  'hermes-agent': '.hermes/skills',
  codebuddy: '.codebuddy/skills',
  pi: '.pi/agent/skills',
}

export function readSkillLock({ homeDirectory = homedir() } = {}) {
  try {
    const parsed = JSON.parse(
      readFileSync(resolve(homeDirectory, SKILL_LOCK_PATH), 'utf8'),
    )
    return parsed?.skills && typeof parsed.skills === 'object'
      ? parsed.skills
      : {}
  } catch {
    return {}
  }
}

// 게이트웨이 시작 시 lock에 기록된 스킬 중 현재 백엔드에 빠진 항목을 동기적으로 설치한다. 평소에는 로컬 차이만 비교하고, 처음 누락을 발견했을 때만
// skills.sh를 실행한다. 백엔드의 최초 탐색 전에 설치가 끝난다.
export function ensureBackendSkills({
  protocol,
  homeDirectory = homedir(),
  spawn,
  packageSpec,
} = {}) {
  const installer = backendSkillsSpec(protocol)?.installer
  if (!installer) return { refreshed: false, reason: 'no-installer' }
  const directory = INSTALLER_SKILLS_DIRECTORIES[installer]
  if (!directory) return { refreshed: false, reason: 'no-directory' }
  const locked = readSkillLock({ homeDirectory })
  const missing = Object.entries(locked).filter(([name]) => (
    !existsSync(resolve(homeDirectory, directory, name, 'SKILL.md'))
  ))
  if (!missing.length) return { refreshed: false, reason: 'up-to-date' }
  // 소스 저장소별로 묶어 저장소당 명령 하나를 실행한다.
  const bySource = new Map()
  for (const [name, entry] of missing) {
    const source = clean(entry?.source || entry?.sourceUrl)
    if (!source) continue
    if (!bySource.has(source)) bySource.set(source, [])
    bySource.get(source).push(name)
  }
  const installed = []
  const failures = []
  for (const [source, names] of bySource) {
    // 소스별로 실패를 격리한다. 오래된 lock 때문에 스킬의 이름이 바뀌었거나 삭제된 경우와 네트워크 오류가 있어도 다른 소스는 계속 설치한다. 실패한 항목에는
    // remove로 정리하는 방법을 안내한다.
    try {
      runSkillsCli([
        'add',
        source,
        ...names.flatMap(name => ['--skill', name]),
        '-g',
        '--copy',
        '-y',
        '-a',
        installer,
      ], { spawn, packageSpec })
      installed.push(...names)
    } catch (error) {
      failures.push({
        source,
        names,
        hint: '若技能已从来源移除，可执行 qwenaudio skill remove <名称> 清理，'
          + '避免每次启动重试',
        message: String(error?.message || error),
      })
    }
  }
  return {
    refreshed: installed.length > 0,
    installer,
    installed,
    failures,
  }
}

// launcher가 로컬에서 탐지된 백엔드와 현재 설정된 백엔드를 합칠 수 있도록 한다. 사용하지 않는 백엔드 디렉터리를 미리 만들지 않고, 새 백엔드는 시작 시
// 누락된 스킬을 설치한다.
export function presentInstallerAgents({
  readyBackends = [],
  currentProtocol = '',
} = {}) {
  const installers = new Set()
  for (const id of [...readyBackends, currentProtocol]) {
    const installer = id ? backendSkillsSpec(id)?.installer : null
    if (installer) installers.add(installer)
  }
  // 설치된 CLI와 구성된 백엔드가 모두 없는 대화 전용 모드에서도 명령을 쓸 수 있도록 전체 목록을 사용한다.
  return installers.size ? [...installers] : skillsInstallerAgents()
}
