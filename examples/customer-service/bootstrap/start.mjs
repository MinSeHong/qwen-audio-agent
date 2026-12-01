// 한 명령으로 한 세트의 고객 서비스 프로세스를 시작합니다.
//
//   node bootstrap/start.mjs retail     소매  service 3110 / agent 3120 / gateway 18889 / client 4620
//   node bootstrap/start.mjs airline    항공  포트는 각각 +100으로 오프셋하여 두 그룹을 동시에 실행할 수 있습니다
//
// [왜 동시 실행이 필요한지] CS_DOMAIN은 게이트웨이 시작 시 세 가지 사항을 결정합니다: 사용할 페르소나, 정책 검색 소스 설치 도메인,
// state-store의 기본 도메인. 이 중 첫 두 가지는 프로세스에 하드코딩되어 있어 변경하려면 재시작이 필요합니다.
//
// 도메인 변경 후 재시작은 가능하지만, 관리자가 설정대에서 시스템을 선택한 후 명령줄에서 다시 재시작해야 하므로 데모에서 이 중단점을 설명하기 어렵습니다. 두 그룹의
// 프로세스가 각자 다른 포트 세트에서 동시에 실행되므로 '시스템 선택'은 단순히 '어떤 링크를 여는가'로 퇴화하며, 숨겨진 상태는 없습니다.
//
// 단점: 8개 프로세스를 실행해야 합니다. 시뮬레이션 쪽에서는 한 명령으로 4개 프로세스를 시작하지만, 여기서는 8 개를 시작하며 형태는 동일합니다.

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadServiceEnvironment } from './environment.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))

// 포트 오프셋: 항공 +100. 간격을 충분히 확보하여 향후 세 번째 도메인을 추가할 때 충돌이 발생하지 않도록 합니다.
const DOMAIN_OFFSET = Object.freeze({ retail: 0, airline: 100 })

const BASE = Object.freeze({
  service: 3110,
  agent: 3120,
  gateway: 18_889,
  client: 4620,
  // 상담원 화면. 상담원에게 넘기면 이 페이지가 활성화된다. 네 가지 처리 경로 중 이관만 결과가 곧바로 보이지 않아, 이 화면에서 대화 맥락이 실제로 전달됐는지 확인한다.
  desk: 4630,
})

// [각 프로세스가 필요한 환경 변수를 명시하세요] 상속만으로는 부족합니다. 동시에 두 그룹을 실행할 때 나중에 시작된 그룹이 먼저 시작한 그룹의
// CS_SERVICE_ORIGIN을 읽게 됩니다.
function environmentFor(domain) {
  const offset = DOMAIN_OFFSET[domain]
  if (offset === undefined) {
    throw new Error(`未知的域：${domain}（可选 ${Object.keys(DOMAIN_OFFSET).join(' / ')}）`)
  }
  const port = Object.fromEntries(
    Object.entries(BASE).map(([key, value]) => [key, value + offset]),
  )
  return {
    CS_DOMAIN: domain,
    CS_SERVICE_PORT: String(port.service),
    CS_SERVICE_ORIGIN: `http://127.0.0.1:${port.service}`,
    CS_AGENT_PORT: String(port.agent),
    CS_AGENT_CARD_URL: `http://127.0.0.1:${port.agent}/.well-known/agent-card.json`,
    CS_GATEWAY_PORT: String(port.gateway),
    CS_GATEWAY_ORIGIN: `http://127.0.0.1:${port.gateway}`,
    CS_CLIENT_PORT: String(port.client),
    CS_DESK_PORT: String(port.desk),
    // [런타임 디렉토리도 분리해야 함] 두 그룹이 동일한 .runtime을 공유하면 대화 이력이 뒤섞입니다. 게이트웨이는 sessionId로 디렉토리를 나누지만, 두
    // 그룹 모두 default를 사용하므로 충돌이 발생합니다.
    QWAUDIO_CONFIG_DIR: `${ROOT}.runtime-${domain}`,
    QWAUDIO_DATA_DIR: `${ROOT}.runtime-${domain}`,
    port,
  }
}

const PROCESSES = Object.freeze([
  { name: 'service', cwd: 'service', args: ['server.mjs'], color: '\u001B[33m' },
  { name: 'agent', cwd: 'agent', args: ['server.mjs'], color: '\u001B[36m' },
  { name: 'gateway', cwd: '.', args: ['gateway/server.mjs'], color: '\u001B[32m' },
  { name: 'client', cwd: 'client', args: ['server.mjs'], color: '\u001B[35m' },
  { name: 'desk', cwd: 'desk', args: ['server.mjs'], color: '\u001B[34m' },
])

const RESET = '\u001B[0m'

export function startDomain(domain, { onSpawn } = {}) {
  const env = environmentFor(domain)
  const { port } = env
  delete env.port

  const children = []
  for (const spec of PROCESSES) {
    const child = spawn(process.execPath, spec.args, {
      cwd: new URL(`../${spec.cwd}/`, import.meta.url),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const tag = `${spec.color}[${domain}/${spec.name}]${RESET}`
    // 각 줄 앞에 접두사를 붙여야 합니다. 그렇지 않으면 8개 프로세스의 출력이 섞여서 가독성이 떨어집니다.
    const prefix = stream => {
      let buffer = ''
      stream.on('data', chunk => {
        buffer += chunk.toString()
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''
        for (const line of lines) if (line.trim()) console.log(`${tag} ${line}`)
      })
    }
    prefix(child.stdout)
    prefix(child.stderr)
    child.on('exit', code => {
      // 서비스가 중단되었을 때 이를 명시적으로 알려야 합니다. 침묵으로 종료되면 서비스가 여전히 작동 중인 것으로 오인되어, "왜 도구가 실행되지 않는지"를 파악하기 위해
      // 시간을 낭비하게 됩니다.
      if (code !== 0) console.log(`${tag} 退出，code=${code}`)
    })
    children.push({ ...spec, child })
    onSpawn?.(spec.name, child)
  }

  return {
    domain,
    port,
    children,
    async close() {
      for (const { child } of children) {
        if (!child.killed) child.kill('SIGTERM')
      }
    },
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  loadServiceEnvironment()
  const domains = process.argv.slice(2).filter(Boolean)
  const wanted = domains.length ? domains : ['retail']

  const running = wanted.map(domain => startDomain(domain))

  console.log()
  for (const group of running) {
    console.log(`${group.domain}：`)
    console.log(`  客服工作台（用户）   http://127.0.0.1:${group.port.client}`)
    console.log(`  人工坐席台           http://127.0.0.1:${group.port.desk}`)
    console.log(`  语音网关自带界面     http://127.0.0.1:${group.port.gateway}`)
    console.log(`  service              http://127.0.0.1:${group.port.service}`)
  }
  console.log()
  console.log('Policy 配置台（管理员，域无关）  cd console && npm start')
  console.log()

  const stop = async () => {
    for (const group of running) await group.close()
    process.exit(0)
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}
