import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  addSkills,
  ensureBackendSkills,
  listSkills,
  presentInstallerAgents,
  readSkillLock,
  removeSkill,
  runSkillsCli,
  skillsCliInvocation,
  skillsCliPackage,
  updateSkills,
} from '../../shared/skill-library.mjs'
import {
  backendDefinitions,
  backendSkillsSpec,
  skillsInstallerAgents,
  validateBackendSkillsSpec,
} from '../../shared/backend/catalog.mjs'

function fakeSpawn({ status = 0, stdout = '', stderr = '', error } = {}) {
  const calls = []
  const spawn = args => {
    calls.push(args)
    return { status, stdout, stderr, error }
  }
  return { calls, spawn }
}

test('runs npx-cli.js with node instead of npx.cmd on Windows', () => {
  const args = ['-y', 'skills@1.5.22', 'add', 'https://example.test/a?b=1&c=2']
  const directory = 'C:\\Program Files\\nodejs'
  const cli = `${directory}\\node_modules\\npm\\bin\\npx-cli.js`
  const found = []
  const find = command => {
    found.push(command)
    return command === 'npx.cmd' ? `${directory}\\npx.cmd` : ''
  }
  assert.deepEqual(skillsCliInvocation(args, {
    platform: 'win32',
    find,
    exists: path => [cli, `${directory}\\node.exe`].includes(path),
  }), { command: `${directory}\\node.exe`, args: [cli, ...args] })
  // npm으로 생성된 확장자 없는 npx는 POSIX 스크립트이므로 Windows 에서는 반드시 npx.cmd를 찾아야 함.
  assert.equal(found[0], 'npx.cmd')

  assert.deepEqual(skillsCliInvocation(args, {
    platform: 'win32',
    find: command => ({
      'npx.cmd': 'C:\\npm-global\\npx.cmd',
      node: 'C:\\nodejs\\node.exe',
    })[command] || '',
    exists: path => path === 'C:\\npm-global\\node_modules\\npm\\bin\\npx-cli.js',
  }), {
    command: 'C:\\nodejs\\node.exe',
    args: ['C:\\npm-global\\node_modules\\npm\\bin\\npx-cli.js', ...args],
  })

  assert.deepEqual(
    skillsCliInvocation(args, { platform: 'linux', find: () => '/usr/bin/npx' }),
    { command: 'npx', args },
  )
})

test('does not resolve the node sibling npx-cli.js against the CWD', () => {
  const args = ['-y', 'skills@1.5.22', 'add', 'owner/repo']
  // npx.cmd와 node.exe를 모두 찾지 못했고 execPath가 node.exe가 아닐 경우, node는 맨 마지막 'node' 로 회귀: dirname이
  // '.' 을 반환하므로 상대 CWD의 후보라도 존재하더라도 무시됨.
  assert.deepEqual(skillsCliInvocation(args, {
    platform: 'win32',
    find: () => '',
    exists: path => path === 'node_modules\\npm\\bin\\npx-cli.js',
    execPath: 'C:\\app\\Qwen Audio.exe',
  }), { command: 'npx', args })

  // execPath가 node.exe 일 때에도 회귀 포인트는 유효함: 후보 경로는 절대 경로로 해석됨.
  const sibling = 'C:\\nodejs\\node_modules\\npm\\bin\\npx-cli.js'
  assert.deepEqual(skillsCliInvocation(args, {
    platform: 'win32',
    find: () => '',
    exists: path => path === sibling,
    execPath: 'C:\\nodejs\\node.exe',
  }), { command: 'C:\\nodejs\\node.exe', args: [sibling, ...args] })
})

test('uses npm prefix npx-cli.js the same way Windows npx.cmd does', () => {
  const args = ['-y', 'skills@1.5.22', 'add', 'https://example.test/a?b=1&c=2']
  const nodeDir = 'C:\\Program Files\\nodejs'
  const prefixDir = 'C:\\Users\\x\\AppData\\Roaming\\npm'
  const siblingCli = `${nodeDir}\\node_modules\\npm\\bin\\npx-cli.js`
  const prefixCli = `${prefixDir}\\node_modules\\npm\\bin\\npx-cli.js`
  const prefixScript = `${nodeDir}\\node_modules\\npm\\bin\\npm-prefix.js`
  const prefixes = []
  assert.deepEqual(skillsCliInvocation(args, {
    platform: 'win32',
    find: command => ({
      'npx.cmd': `${nodeDir}\\npx.cmd`,
      node: `${nodeDir}\\node.exe`,
    })[command] || '',
    exists: path => [
      `${nodeDir}\\node.exe`,
      siblingCli,
      prefixScript,
      prefixCli,
    ].includes(path),
    readPrefix: (node, script) => {
      prefixes.push([node, script])
      return prefixDir
    },
  }), { command: `${nodeDir}\\node.exe`, args: [prefixCli, ...args] })
  assert.deepEqual(prefixes, [[`${nodeDir}\\node.exe`, prefixScript]])
})

test('finds npx-cli.js next to node.exe when npx.cmd is a Windows shim', () => {
  const args = ['-y', 'skills@1.5.22', 'list', '-g']
  const shimDir = 'C:\\Users\\x\\AppData\\Local\\Volta\\bin'
  const nodeDir = 'C:\\Users\\x\\AppData\\Local\\Volta\\tools\\image\\node\\24.10.0'
  const cli = `${nodeDir}\\node_modules\\npm\\bin\\npx-cli.js`
  assert.deepEqual(skillsCliInvocation(args, {
    platform: 'win32',
    find: command => ({
      'npx.cmd': `${shimDir}\\npx.cmd`,
      node: `${shimDir}\\node.exe`,
    })[command] || '',
    exists: path => [
      `${shimDir}\\node.exe`,
      cli,
    ].includes(path),
    execPath: `${nodeDir}\\node.exe`,
    readPrefix: () => {
      throw new Error('shim directories do not ship npm-prefix.js')
    },
  }), { command: `${shimDir}\\node.exe`, args: [cli, ...args] })
})

test('reads npm prefix through npm-prefix.js on Windows', {
  skip: process.platform !== 'win32',
}, t => {
  const root = mkdtempSync(join(tmpdir(), 'qwa-npx-prefix-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const nodeDir = join(root, 'nodejs')
  const prefixDir = join(root, 'prefix')
  mkdirSync(join(nodeDir, 'node_modules', 'npm', 'bin'), { recursive: true })
  mkdirSync(join(prefixDir, 'node_modules', 'npm', 'bin'), { recursive: true })
  writeFileSync(
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-prefix.js'),
    `console.log(${JSON.stringify(prefixDir)})\n`,
  )
  writeFileSync(join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js'), '')
  writeFileSync(join(prefixDir, 'node_modules', 'npm', 'bin', 'npx-cli.js'), '')
  const args = ['-y', 'skills@1.5.22', 'list', '-g']
  assert.deepEqual(skillsCliInvocation(args, {
    platform: 'win32',
    find: command => command === 'npx.cmd'
      ? join(nodeDir, 'npx.cmd')
      : process.execPath,
    exists: path => existsSync(path) || path === join(nodeDir, 'npx.cmd'),
  }), { command: process.execPath, args: [
    join(prefixDir, 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    ...args,
  ] })
})

test('runs the pinned skills.sh package through npx argv', () => {
  const target = fakeSpawn({ stdout: 'ok\n' })
  const result = runSkillsCli(['list', '-g'], { spawn: target.spawn })
  assert.deepEqual(target.calls, [['-y', skillsCliPackage(), 'list', '-g']])
  assert.equal(result.stdout, 'ok\n')

  // 기존 *_PACKAGE 관례대로 환경 변수로 버전을 재정의할 수 있다.
  assert.equal(
    skillsCliPackage({ QWEN_AUDIO_AGENT_SKILLS_CLI_PACKAGE: 'skills@9.9.9' }),
    'skills@9.9.9',
  )
  assert.match(skillsCliPackage({}), /^skills@\d/)
})

test('surfaces skills.sh failures with stderr detail', () => {
  const failed = fakeSpawn({ status: 1, stderr: 'repository not found' })
  assert.throws(
    () => runSkillsCli(['add', 'missing/repo'], { spawn: failed.spawn }),
    /repository not found/,
  )
  const broken = fakeSpawn({ error: new Error('spawn npx ENOENT') })
  assert.throws(
    () => runSkillsCli(['list'], { spawn: broken.spawn }),
    /skills CLI 启动失败/,
  )
})

test('starts npx on Windows without a shell', {
  skip: process.platform !== 'win32',
}, () => {
  // 오프라인에서 없는 패키지를 요청한다. npx를 실행할 수 있으면 네트워크에 접근하지 않고 ENOTCACHED로 실패한다.
  const previous = process.env.npm_config_offline
  process.env.npm_config_offline = 'true'
  try {
    assert.throws(
      () => runSkillsCli(['--version'], {
        packageSpec: 'qwen-audio-agent-missing-package@0.0.0',
      }),
      error => {
        assert.doesNotMatch(error.message, /skills CLI 启动失败/)
        assert.match(error.message, /skills CLI 执行失败/)
        return true
      },
    )
  } finally {
    if (previous === undefined) delete process.env.npm_config_offline
    else process.env.npm_config_offline = previous
  }
})

test('installs to every backend installer agent explicitly', () => {
  const target = fakeSpawn({ stdout: 'installed\n' })
  addSkills('alirezarezvani/claude-skills', {
    skills: ['skill-security-auditor', 'playwright-pro'],
    spawn: target.spawn,
  })
  const args = target.calls[0]
  assert.equal(args[2], 'add')
  assert.equal(args[3], 'alirezarezvani/claude-skills')
  // 스킬 다중 선택 지원.
  assert.deepEqual(
    args.filter((value, index) => args[index - 1] === '--skill'),
    ['skill-security-auditor', 'playwright-pro'],
  )
  // 전역 설치 및 복사 모드 (symlink 호환성 문제 회피), 비대화형 실행.
  for (const flag of ['-g', '--copy', '-y']) {
    assert.ok(args.includes(flag), `missing ${flag}`)
  }
  // 기본값으로 catalog installer 전체 목록을 사용함.
  const agents = args.filter((value, index) => args[index - 1] === '-a')
  assert.deepEqual(agents.sort(), [...skillsInstallerAgents()].sort())
  assert.ok(agents.includes('hermes-agent'))
  assert.ok(agents.includes('openclaw'))
  assert.ok(agents.includes('pi'))
  // deepseek 에는 skills.sh 설치기가 없지만 ~/.agents/skills를 통해 간접적으로 혜택을 받음.
  assert.equal(agents.length, 10)

  // agents를 전달할 때는 지정된 백엔드만 설치 (‘로컬에 있는 것 ∪ 현재 백엔드’ 목록).
  const narrowed = fakeSpawn({ stdout: 'installed\n' })
  addSkills('owner/repo', {
    skills: ['review'],
    agents: ['claude-code'],
    spawn: narrowed.spawn,
  })
  assert.deepEqual(
    narrowed.calls[0].filter((value, index) => (
      narrowed.calls[0][index - 1] === '-a'
    )),
    ['claude-code'],
  )
})

test('lists remote skills without installing', () => {
  const target = fakeSpawn({ stdout: 'skill-a\nskill-b\n' })
  const result = addSkills('vercel-labs/skills', {
    list: true,
    spawn: target.spawn,
  })
  assert.deepEqual(
    target.calls,
    [['-y', skillsCliPackage(), 'add', 'vercel-labs/skills', '--list']],
  )
  assert.match(result.stdout, /skill-a/)
})

test('requires --skill for installs and a non-empty source', () => {
  const target = fakeSpawn()
  assert.throws(
    () => addSkills('owner/repo', { spawn: target.spawn }),
    /--skill/,
  )
  assert.throws(() => addSkills('', { spawn: target.spawn }), /来源/)
  assert.equal(target.calls.length, 0)
})

test('passes list, remove and update straight through in global scope', () => {
  const target = fakeSpawn({ stdout: 'done\n' })
  listSkills({ spawn: target.spawn })
  removeSkill('pdf-tools', { spawn: target.spawn })
  updateSkills({ spawn: target.spawn })
  assert.deepEqual(target.calls.map(args => args.slice(2)), [
    ['list', '-g'],
    ['remove', 'pdf-tools', '-g', '-y'],
    ['update', '-g'],
  ])
  assert.throws(() => removeSkill('', { spawn: target.spawn }), /名称/)
})

test('every backend definition declares its skills contract', () => {
  for (const definition of backendDefinitions()) {
    assert.doesNotThrow(() => validateBackendSkillsSpec(definition))
  }
  // acp은 일반적인 접근 방식으로 스킬 정의가 없으며, deepseek는 skills.sh 설치기가 아직 없음.
  assert.equal(backendSkillsSpec('acp'), null)
  assert.deepEqual(backendSkillsSpec('deepseek'), { installer: null })
  assert.deepEqual(backendSkillsSpec('claude'), { installer: 'claude-code' })
  assert.deepEqual(backendSkillsSpec('pi'), { installer: 'pi' })

  assert.throws(
    () => validateBackendSkillsSpec({ id: 'future' }),
    /缺少 skills 声明/,
  )
  for (const installer of ['', 'Bad Name', 'UPPER', 'has space', '-lead', 'a--b']) {
    assert.throws(
      () => validateBackendSkillsSpec({ id: 'future', skills: { installer } }),
      /installer 无效/,
    )
  }
  assert.doesNotThrow(() => validateBackendSkillsSpec({
    id: 'future',
    skills: { installer: 'new-agent-cli' },
  }))
})

function lockFixture(skills) {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'qwaudio-skill-home-'))
  if (skills) {
    mkdirSync(resolve(homeDirectory, '.agents'), { recursive: true })
    writeFileSync(
      resolve(homeDirectory, '.agents/.skill-lock.json'),
      JSON.stringify({ version: 3, skills }),
    )
  }
  return homeDirectory
}

function placeSkill(homeDirectory, directory, name) {
  const skillDirectory = resolve(homeDirectory, directory, name)
  mkdirSync(skillDirectory, { recursive: true })
  writeFileSync(resolve(skillDirectory, 'SKILL.md'), '---\nname: x\n---\n')
}

test('reads the skills.sh lockfile defensively', () => {
  const empty = lockFixture(null)
  assert.deepEqual(readSkillLock({ homeDirectory: empty }), {})
  const filled = lockFixture({ review: { source: 'owner/repo' } })
  assert.deepEqual(
    Object.keys(readSkillLock({ homeDirectory: filled })),
    ['review'],
  )
})

test('backfills missing skills for the active backend synchronously', () => {
  const homeDirectory = lockFixture({
    review: { source: 'owner/repo' },
    'pdf-tools': { source: 'owner/repo' },
    remote: { sourceUrl: 'https://github.com/o/r.git' },
  })
  // 현재 백엔드 (qwen → ~/.qwen/skills) 에는 review가 이미 존재하고 나머지 두 개는 누락됨.
  placeSkill(homeDirectory, '.qwen/skills', 'review')

  const target = fakeSpawn({ stdout: 'ok\n' })
  const result = ensureBackendSkills({
    protocol: 'qwen',
    homeDirectory,
    spawn: target.spawn,
  })
  assert.equal(result.refreshed, true)
  assert.equal(result.installer, 'qwen-code')
  assert.deepEqual(result.installed.sort(), ['pdf-tools', 'remote'])
  // Source별 그룹화: 각 소스마다 한 명령어씩, 모두 현재 백엔드만 대상으로 함.
  assert.equal(target.calls.length, 2)
  for (const args of target.calls) {
    assert.deepEqual(
      args.filter((value, index) => args[index - 1] === '-a'),
      ['qwen-code'],
    )
  }
  assert.deepEqual(
    target.calls[0].filter((value, index) => (
      target.calls[0][index - 1] === '--skill'
    )),
    ['pdf-tools'],
  )
})

test('isolates per-source backfill failures with cleanup guidance', () => {
  const homeDirectory = lockFixture({
    gone: { source: 'owner/stale-repo' },
    review: { source: 'owner/live-repo' },
  })
  const calls = []
  const spawn = args => {
    calls.push(args)
    // 상류에서 스킬을 제거한 기존 소스는 실패하고, 다른 소스는 정상 동작합니다.
    return args.includes('owner/stale-repo')
      ? { status: 1, stdout: '', stderr: 'No matching skills found' }
      : { status: 0, stdout: 'ok\n', stderr: '' }
  }
  const result = ensureBackendSkills({ protocol: 'claude', homeDirectory, spawn })
  assert.equal(result.refreshed, true)
  assert.deepEqual(result.installed, ['review'])
  assert.equal(result.failures.length, 1)
  assert.deepEqual(result.failures[0].names, ['gone'])
  assert.match(result.failures[0].hint, /skill remove/)
  assert.equal(calls.length, 2)
})

test('skips backfill when nothing is missing or unsupported', () => {
  const target = fakeSpawn()
  // 설치기가 없는 경우(deepseek/순수 프론트엔드).
  assert.equal(
    ensureBackendSkills({ protocol: 'deepseek', spawn: target.spawn }).reason,
    'no-installer',
  )
  assert.equal(
    ensureBackendSkills({ protocol: '', spawn: target.spawn }).reason,
    'no-installer',
  )
  // lock이 비어 있습니다.
  const empty = lockFixture(null)
  assert.equal(
    ensureBackendSkills({
      protocol: 'qwen',
      homeDirectory: empty,
      spawn: target.spawn,
    }).reason,
    'up-to-date',
  )
  // 스킬이 모두 갖춰졌습니다.
  const ready = lockFixture({ review: { source: 'owner/repo' } })
  placeSkill(ready, '.claude/skills', 'review')
  assert.equal(
    ensureBackendSkills({
      protocol: 'claude',
      homeDirectory: ready,
      spawn: target.spawn,
    }).reason,
    'up-to-date',
  )
  assert.equal(target.calls.length, 0)
})

test('uses Pi\'s global skill directory for backfill checks', () => {
  const homeDirectory = lockFixture({ review: { source: 'owner/repo' } })
  placeSkill(homeDirectory, '.pi/agent/skills', 'review')
  const target = fakeSpawn()
  assert.equal(
    ensureBackendSkills({ protocol: 'pi', homeDirectory, spawn: target.spawn }).reason,
    'up-to-date',
  )
  assert.equal(target.calls.length, 0)
})

test('builds the present-backend installer list with fallback', () => {
  // 검출된 백엔드 ∪ 현재 백엔드는 중복 제거하고 설치기 없는 백엔드를 제외합니다.
  assert.deepEqual(
    presentInstallerAgents({
      readyBackends: ['claude', 'opencode', 'deepseek', 'acp'],
      currentProtocol: 'opencode',
    }).sort(),
    ['claude-code', 'opencode'],
  )
  // 현재 백엔드에도 CLI가 설치되지 않았더라도 목록에 포함됩니다(openclaw npx 관리 시나리오).
  assert.deepEqual(
    presentInstallerAgents({ readyBackends: [], currentProtocol: 'openclaw' }),
    ['openclaw'],
  )
  // 하나도 없으면 전체 목록으로 돌아간다.
  assert.deepEqual(
    presentInstallerAgents({ readyBackends: [], currentProtocol: '' }).sort(),
    [...skillsInstallerAgents()].sort(),
  )
})
