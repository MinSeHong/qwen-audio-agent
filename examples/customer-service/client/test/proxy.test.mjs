import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { createExampleTranslator } from '../../../browser-i18n.mjs'
import { createClientServer } from '../server.mjs'
import { createMicrophoneStream, createPlaybackQueue, VOICE_DEFAULTS } from '../voice.mjs'

// 데스크톱 프록시 계층 테스트. 페이지 자체는 정적 HTML 이라 크게 검증할 것이 없지만, 프록시는 논리가 있고 그 존재 이유는 보안 경계 (게이트웨이의 DNS
// rebinding 보호) 이므로 이 몇 가지 명제가 작성될 가치가 있다.

async function listen(server) {
  await new Promise(resolve => server.listen(0, resolve))
  return `http://127.0.0.1:${server.address().port}`
}

// 가상의 상류: 받은 요청을 기록하여 프록시의 포워딩 결과를 검증한다.
function fakeUpstream() {
  const seen = []
  const server = createServer((request, response) => {
    seen.push({
      method: request.method,
      url: request.url,
      headers: { ...request.headers },
    })
    if (request.url.startsWith('/api/service/events')) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write('data: {"tick":1}\n\n')
      // end를 보내지 않음 — SSE는 장기 연결이므로 프록시가 블록 단위로 순차적으로 포워딩할 수 있어야 함.
      return
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ ok: true, saw: request.url }))
  })
  return { server, seen }
}

async function withProxy(probe) {
  const gateway = fakeUpstream()
  const service = fakeUpstream()
  const gatewayOrigin = await listen(gateway.server)
  const serviceOrigin = await listen(service.server)
  const saved = [process.env.CS_GATEWAY_ORIGIN, process.env.CS_SERVICE_ORIGIN]
  process.env.CS_GATEWAY_ORIGIN = gatewayOrigin
  process.env.CS_SERVICE_ORIGIN = serviceOrigin

  // server.mjs가 모듈 최상단에서 환경 변수를 읽으므로, 변경 사항이 반영되려면 다시 모듈을 불러와야 한다.
  const fresh = await import(`../server.mjs?t=${Date.now()}`)
  const client = fresh.createClientServer()
  const clientOrigin = await listen(client)
  try {
    await probe({ clientOrigin, gateway, service })
  } finally {
    // [연결을 먼저 끊어야 close가 작동함] server.close()는 새 연결만 차단하고, 이미 수립된 연결은 계속 대기한다. SSE 테스트에서 가상의 상류가
    // 의도적으로 end를 보내지 않으면, 프록시의 포워딩 루프가 끝이 나지 않아 close 콜백이 영원히 호출되지 않고 전체 테스트 파일이 7번째 항목에서 멈춘다 (실제
    // 측정: 120초 동안 아무 출력도 없음).
    for (const server of [client, gateway.server, service.server]) {
      server.closeAllConnections?.()
    }
    await new Promise(resolve => client.close(resolve))
    await new Promise(resolve => gateway.server.close(resolve))
    await new Promise(resolve => service.server.close(resolve))
    process.env.CS_GATEWAY_ORIGIN = saved[0]
    process.env.CS_SERVICE_ORIGIN = saved[1]
    if (saved[0] === undefined) delete process.env.CS_GATEWAY_ORIGIN
    if (saved[1] === undefined) delete process.env.CS_SERVICE_ORIGIN
  }
}

test('首页返回 HTML，且不缓存', async () => {
  const server = createClientServer()
  const origin = await listen(server)
  try {
    const response = await fetch(origin)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /text\/html/)
    // `no-store` 헤더는 필수입니다. 브라우저가 이전 버전의 `index.html`을 캐시하지 않고 강제로 새로고침해도 교체되지 않아, 해당 파일이 여전히
    // 18889 포트에 직접 연결된 상태로 남아있어 403 에러가 발생합니다.
    assert.match(response.headers.get('cache-control'), /no-store/)
    assert.match(await response.text(), /客服工作台/)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('任意路径都发同一页，刷新不 404', async () => {
  const server = createClientServer()
  const origin = await listen(server)
  try {
    const response = await fetch(`${origin}/whatever/deep/path`)
    assert.equal(response.status, 200)
    assert.match(await response.text(), /客服工作台/)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('/api/service/* 走 service，其余 /api/* 走网关', async () => {
  await withProxy(async ({ clientOrigin, gateway, service }) => {
    await fetch(`${clientOrigin}/api/service/state?sessionId=default`)
    await fetch(`${clientOrigin}/api/conversations/default/messages`)

    assert.equal(service.seen.length, 1, 'service 应收到 1 个请求')
    assert.match(service.seen[0].url, /^\/api\/service\/state/)
    assert.equal(gateway.seen.length, 1, '网关应收到 1 个请求')
    assert.match(gateway.seen[0].url, /^\/api\/conversations/)
  })
})

test('查询串被完整带过去', async () => {
  await withProxy(async ({ clientOrigin, service }) => {
    await fetch(`${clientOrigin}/api/service/state?sessionId=abc&domain=retail`)
    // sessionId가 빠지면 패널이 다른 세션의 상태를 표시할 수 있다. 화면만 봐서는 알아채기 어려운 오류다.
    assert.match(service.seen[0].url, /sessionId=abc/)
    assert.match(service.seen[0].url, /domain=retail/)
  })
})

test('Origin 头不转发给上游', async () => {
  // 게이트웨이는 DNS 리바인딩을 막기 위해 Origin의 호스트와 요청의 호스트가 일치하는지 검사한다(core/request-security.mjs). 브라우저의
  // Origin을 그대로 전달하면 업스트림에서 계속 거부되므로 프록시가 제 역할을 못 한다.
  await withProxy(async ({ clientOrigin, gateway }) => {
    await fetch(`${clientOrigin}/api/health`, {
      headers: { Origin: 'http://127.0.0.1:4620' },
    })
    assert.equal(gateway.seen[0].headers.origin, undefined,
      `Origin 被转发了：${gateway.seen[0].headers.origin}`)
  })
})

test('POST 的 body 被转发', async () => {
  await withProxy(async ({ clientOrigin, service }) => {
    const response = await fetch(`${clientOrigin}/api/service/reset?sessionId=x`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'retail' }),
    })
    assert.equal(response.status, 200)
    assert.equal(service.seen[0].method, 'POST')
  })
})

test('SSE 逐块转发，不等 body 结束', async () => {
  // 일반 요청 처리 시 `await`가 전체 바디를 기다리지만, SSE는 끝이 없으므로 페이지가 계속 대기하고 패널이 비어있게 됩니다.
  await withProxy(async ({ clientOrigin }) => {
    const response = await fetch(`${clientOrigin}/api/service/events?sessionId=default`)
    assert.match(response.headers.get('content-type'), /text\/event-stream/)
    const reader = response.body.getReader()
    const { value } = await Promise.race([
      reader.read(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('SSE 首块超时')), 3_000)),
    ])
    assert.match(new TextDecoder().decode(value), /data: \{"tick":1\}/)
    await reader.cancel()
  })
})

test('上游挂掉时返回 502 并说明是哪个上游', async () => {
  const saved = process.env.CS_GATEWAY_ORIGIN
  process.env.CS_GATEWAY_ORIGIN = 'http://127.0.0.1:1'
  try {
    const fresh = await import(`../server.mjs?down=${Date.now()}`)
    const server = fresh.createClientServer()
    const origin = await listen(server)
    try {
      const response = await fetch(`${origin}/api/health`)
      assert.equal(response.status, 502)
      const body = await response.json()
      // 만약 "대리 실패"라고만 하면, 문제의 원인을 파악하기 위해 처음부터 다시 확인해야 합니다.
      assert.match(body.error, /127\.0\.0\.1:1/)
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  } finally {
    if (saved === undefined) delete process.env.CS_GATEWAY_ORIGIN
    else process.env.CS_GATEWAY_ORIGIN = saved
  }
})

test('/voice.mjs 返回 JS 模块，不被兜底路由吃成 HTML', async () => {
  // 모든 경로에 같은 페이지를 반환하면 /voice.mjs 요청에도 HTML이 온다. 브라우저는 “Expected a JavaScript module but got
  // text/html” 오류를 내지만 페이지의 나머지는 작동해 음성 버튼만 먹통처럼 보인다.
  const server = createClientServer()
  const origin = await listen(server)
  try {
    const response = await fetch(`${origin}/voice.mjs`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /javascript/)
    assert.match(await response.text(), /export function pcmBase64/)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('页面用同源相对路径，不写死上游端口', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  // 18889번 포트에 직접 연결하면 게이트웨이의 동일 출처 검사에서 거부된다. 실제 증상은 상태 표시가 녹색이고 메시지 전송도 되는 듯하지만 답이 오지 않는 것이었다.
  assert.ok(!html.includes('127.0.0.1:18889/api'), '页面里不该出现直连网关的地址')
  assert.ok(!html.includes('127.0.0.1:3110/api'), '页面里不该出现直连 service 的地址')
  assert.match(html, /const API = ''/)
})

test('页面声明了语音能力，且客户选择器有自己的样式', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  // 음성 형태는 `connect` 이벤트에서만 선언되므로 버튼은 재연결 경로를 따라야 합니다.
  assert.match(html, /id="talk"/)
  assert.match(html, /voiceEnabled: voiceWanted/)
  assert.match(html, /audio: voiceWanted/)
  assert.match(html, /type: 'audio\.append'/)
  // 기존 class="surface-toggle"의 스타일은 console/index.html에만 있었다. 고객 선택 화면에서는 네 이름이 간격 없이 이어져 사용자가
  // 한 사람의 이름으로 오해했다.
  assert.ok(!html.includes("el('div', 'surface-toggle')"),
    '客户选择器不能再用 client 里没有定义的 surface-toggle 类')
  assert.match(html, /\.picker span \{/)
  // 고객 페이지에 수출 감사 정보를 표시하지 않습니다. PR QwenAudio#301에서 유지자가 명시한 대로 고객 페이지에는 도구 호출, 승인 토큰, 내부 감사와
  // 같은 정보가 표시되지 않아야 합니다. 기존에 각 라운드별 고객 대화가 '위반' 빨간 태그(.turn.violation / .audit-flag)로 표시되고 실제
  // 금액을 잘못 표시하는 오류가 발생했으나, 이는 고객이 이해하기 어렵고 보여줄 필요가 없으므로 제거합니다. 감사 기능은 백엔드에서 유지하며
  // (/api/service/audit 엔드포인트는 그대로 두고 테스트 커버리지는 유지), 다만 고객 페이지에는 더 이상 렌더링하지 않습니다.
  assert.ok(!html.includes('auditTurn'), '客户页仍在逐轮调出口审计')
  assert.ok(!html.includes("'/api/service/audit'") && !html.includes('/api/service/audit?'),
    '客户页仍在请求 /api/service/audit')
  assert.ok(!html.includes('audit-flag') && !html.includes('turn.violation'),
    '客户页仍残留违规红标的样式或类')
  // 고객 페이지에는 텍스트 입력 필드를 포함하지 않아야 합니다. 유지보수자가 PR QwenAudio#301에서 명시한 바와 같이, 고객이 전화로 문의할 때 타이핑이
  // 불가능하므로 입력 필드를 남겨두면 데모가 "타이핑으로 처리 가능"이라는 잘못된 방향으로 흐를 수 있습니다.
  assert.ok(!html.includes('id="say"'), '客户页仍然有文字输入框')
  assert.ok(!html.includes("type: 'text.message'"), '客户页仍然能发文字消息')
})

test('页面处理了「网关已被占用」这个错误', () => {
  // 게이트웨이는 한 번에 하나의 클라이언트만 연결합니다 (gateway-client-transport.mjs의 연결 임대 계약). 명시적으로 처리하지 않으면 페이지는
  // 정상처럼 보입니다 — 상태등이 녹색이고 메시지가 전송되지만, 응답은 영원히 기다려야 합니다. 첫 번째 실제 테스트에서 바로 이 지점에서 멈췄습니다.
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  assert.match(html, /client_occupied/)
  assert.match(html, /只接一个客户端/)
})

// 페이지의 통화 제어 섹션을 직접 실행하여 권한 팝업과 버튼 사이의 비동기 경쟁 조건을 해결합니다.
function voicePage() {
  const elements = new Map()
  const contexts = []
  const timers = new Map()
  let nextTimer = 0
  let grant
  let deny
  let requests = 0
  let stopped = 0
  const sandbox = {
    ui: createExampleTranslator({}),
    $: id => {
      if (!elements.has(id)) elements.set(id, {})
      return elements.get(id)
    },
    navigator: { mediaDevices: { getUserMedia: () => {
      requests += 1
      return new Promise((resolve, reject) => { grant = resolve; deny = reject })
    } } },
    AudioContext: class {
      constructor() { this.state = 'running'; contexts.push(this) }
      close() { this.closed = true }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createScriptProcessor() { return { connect() {}, disconnect() {} } }
    },
    createMicrophoneStream, createPlaybackQueue, VOICE_DEFAULTS,
    setTimeout: callback => { const id = ++nextTimer; timers.set(id, callback); return id },
    clearTimeout: id => timers.delete(id),
  }
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  const script = html.slice(html.indexOf('let socket = null'), html.indexOf("$('reset').onclick"))
  runInNewContext(`${script}\nglobalThis.controls = { wanted: () => voiceWanted };`, sandbox)
  return {
    click: () => sandbox.$('talk').onclick(),
    grant: () => grant({ getTracks: () => [{ stop() { stopped += 1 } }] }),
    deny: () => deny(new Error('旧通话授权被拒绝')),
    elements, contexts, timers,
    wanted: sandbox.controls.wanted,
    stats: () => ({ requests, stopped }),
  }
}

test('页面授权未返回时可挂断，迟到授权不能重新接通或恢复按钮', async () => {
  const page = voicePage()
  const pending = page.click()
  assert.equal(page.contexts.length, 1, '播放上下文必须在点击路径同步创建')
  assert.equal(page.wanted(), true)
  await page.click()
  assert.equal(page.wanted(), false)
  assert.equal(page.contexts[0].closed, true)
  page.grant()
  await pending
  assert.deepEqual(page.stats(), { requests: 1, stopped: 1 })
  assert.equal(page.contexts.length, 1, '挂断后不能再创建采集上下文')
  assert.equal(page.elements.get('talk').innerHTML, '开始语音通话')
  assert.equal(page.timers.size, 1, '只能留下退出语音模式的重连')
  assert.equal(page.wanted(), false)
})

test('页面旧通话授权失败不干扰已挂断状态', async () => {
  const page = voicePage()
  const pending = page.click()
  await page.click()
  const before = page.elements.get('status').textContent
  page.deny()
  await pending
  assert.equal(page.elements.get('status').textContent, before)
  assert.equal(page.wanted(), false)
  assert.equal(page.timers.size, 1)
})
