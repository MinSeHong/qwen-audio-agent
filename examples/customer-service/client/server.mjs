// 고객 상담 화면 서버. index.html을 제공하고 게이트웨이 및 service 요청을 프록시한다.
//
// 왜 프록시링이 필수인가 — 이 부분은 처음에 잘못 판단했다. 첫 번째 버전에서는 "어떤 요청도 프록시링하지 않고, 페이지가 게이트웨이와 서비스를 직접 호출하는
// 방식"을 제안했는데, 추가된 프록시 계층은 단지 고장 날 수 있는 링크 하나를 더 만들 뿐이라고 생각했었다. 실제 테스트 결과 브라우저에서 직접 오류가 발생했다:
//   WebSocket ws://127.0.0.1:18889/api/realtime → 403
//   fetch http://127.0.0.1:18889/api/... → {"error":"origin not allowed"}
//
// server/src/core/request-security.mjs에서 게이트웨이는 DNS 리바인딩을 막기 위해 origin의 host가 요청의 host와 일치하는지
// 검사한다. 포트가 다르면 이 조건을 만족하지 않으며 config.allowedOrigins에도 같은 검사가 적용된다.
//
// 이 제한은 의도한 보안 경계이며 설정으로 완화할 수 없다. 프레임워크의 웹 UI는 게이트웨이의 / 경로에서 서비스되므로 출처가 같다. 독립 프로세스인 작업 콘솔은
// 직접 프록시가 되어 단일 출처를 제공해야 한다.
//
// service(3110)에서 Access-Control-Allow-Origin: * 를 열어두었으므로 직접 연결도 가능했습니다. 하지만 두 가지 요청이 두 개의
// 주소로 갈 경우 '데스크톱 연결 실패 원인'을 판단하기 어렵기 때문에 모두 프록시합니다.

import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { serveBrowserLocale } from '../browser-locales.mjs'
import { pathToFileURL } from 'node:url'
import { connect } from 'node:net'
import { resetCustomer } from './customer-reset.mjs'

const PAGE = new URL('./index.html', import.meta.url)
// [명시적으로 나열해야 함] 아래 '나머지 경로는 모두 같은 페이지로 리디렉션'이라는 백업 규칙 때문에 /voice.mjs도 HTML로 되돌아가서 브라우저가
// "JavaScript 모듈을 기대했는데 text/html을 받음" 오류를 보고, 나머지 페이지는 정상 작동하지만 음성 버튼만 반응하지 않습니다.
const MODULES = Object.freeze({
  '/voice.mjs': new URL('./voice.mjs', import.meta.url),
})

const GATEWAY = process.env.CS_GATEWAY_ORIGIN || 'http://127.0.0.1:18889'
const SERVICE = process.env.CS_SERVICE_ORIGIN || 'http://127.0.0.1:3110'
const AGENT = process.env.CS_AGENT_ORIGIN
  || new URL(process.env.CS_AGENT_CARD_URL || 'http://127.0.0.1:3120/.well-known/agent-card.json').origin

// /api/service/* 는 service로, 나머지 /api/* 와 WebSocket은 게이트웨리로 라우팅합니다.
function upstreamFor(pathname, origins) {
  return pathname.startsWith('/api/service/') ? origins.serviceOrigin : origins.gatewayOrigin
}

function isProxied(pathname) {
  return pathname.startsWith('/api/')
}

async function proxyHttp(request, response, url, origins) {
  const target = new URL(url.pathname + url.search, upstreamFor(url.pathname, origins))
  // [Origin 헤더 프록시하지 않음] 프록시하면 게이트웨이로 크로스오리진 문제를 그대로 전달하는 꼴이 됩니다. 프록시의 역할은 상류에서 동일한 출처 요청을 보게
  // 하는 것입니다.
  const headers = {}
  for (const [key, value] of Object.entries(request.headers)) {
    if (['host', 'origin', 'referer', 'connection'].includes(key)) continue
    headers[key] = value
  }

  const body = request.method === 'GET' || request.method === 'HEAD'
    ? undefined
    : await new Promise(resolve => {
        const chunks = []
        request.on('data', chunk => chunks.push(chunk))
        request.on('end', () => resolve(Buffer.concat(chunks)))
      })

  let upstream
  try {
    upstream = await fetch(target, { method: request.method, headers, body })
  } catch (error) {
    response.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify({ error: `上游不可达：${target.origin} ${error.message}` }))
    return
  }

  const outHeaders = {}
  upstream.headers.forEach((value, key) => {
    // content-encoding은 fetch가 이미 디코딩했으므로, 프록시하면 브라우저가 두 번 압축 해제하려고 해서 실패합니다.
    if (['content-encoding', 'content-length', 'transfer-encoding'].includes(key)) return
    outHeaders[key] = value
  })
  response.writeHead(upstream.status, outHeaders)

  // SSE는 전체 body를 읽을 때까지 기다리지 않고 블록 단위로 순차적으로 프록시해야 합니다 — body가 끝날 시간이 없습니다.
  if (!upstream.body) {
    response.end()
    return
  }
  const reader = upstream.body.getReader()
  const pump = async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      response.write(value)
    }
    response.end()
  }
  pump().catch(() => response.destroy())
}

// WebSocket 업그레이드: TCP 레이어에서 직접 연결하고 프레임을 파싱하지 않습니다.
// [Origin 헤더 제거] HTTP와 같은 이유입니다.
function proxyUpgrade(request, socket, head, gatewayOrigin) {
  const upstream = new URL(gatewayOrigin)
  const target = connect(
    { host: upstream.hostname, port: Number(upstream.port || 80) },
    () => {
      const lines = [`GET ${request.url} HTTP/1.1`]
      for (const [key, value] of Object.entries(request.headers)) {
        if (key === 'origin') continue
        if (key === 'host') {
          lines.push(`host: ${upstream.host}`)
          continue
        }
        lines.push(`${key}: ${value}`)
      }
      target.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head?.length) target.write(head)
      target.pipe(socket)
      socket.pipe(target)
    },
  )
  target.on('error', () => socket.destroy())
  socket.on('error', () => target.destroy())
}

export function createClientServer({ gatewayOrigin = GATEWAY, serviceOrigin = SERVICE, agentOrigin = AGENT } = {}) {
  let resetting = false
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`)
    if (serveBrowserLocale(request, response, url, import.meta.url)) return

    if (url.pathname === '/api/customer-service/reset' && request.method === 'POST') {
      if (request.headers.origin && new URL(request.headers.origin).host !== request.headers.host) {
        response.writeHead(403).end(); return
      }
      if (resetting) { response.writeHead(409).end(); return }
      resetting = true
      try {
        const chunks = []
        let length = 0
        for await (const chunk of request) {
          length += chunk.length
          if (length > 4096) throw new Error('Reset request too large')
          chunks.push(chunk)
        }
        const body = JSON.parse(Buffer.concat(chunks).toString())
        const sessionId = process.env.CS_SESSION_ID || 'default'
        if (body.sessionId !== sessionId) throw new Error('Unknown business session')
        const result = await resetCustomer({
          gatewayOrigin, serviceOrigin, agentOrigin,
          headers: request.headers.cookie ? { cookie: request.headers.cookie } : {},
          sessionId, conversationId: body.conversationId, mode: body.mode,
        })
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        response.end(JSON.stringify(result))
      } catch (error) {
        response.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify({ error: error.message }))
      } finally { resetting = false }
      return
    }

    if (isProxied(url.pathname)) {
      await proxyHttp(request, response, url, { gatewayOrigin, serviceOrigin })
      return
    }
    if (request.method !== 'GET') {
      response.writeHead(405).end()
      return
    }
    const moduleUrl = MODULES[url.pathname]
    if (moduleUrl) {
      let source
      try {
        source = readFileSync(moduleUrl)
      } catch (error) {
        response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
        response.end(`读不到模块 ${url.pathname}：${error.message}`)
        return
      }
      response.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Length': source.length,
        'Cache-Control': 'no-store',
      })
      response.end(source)
      return
    }
    // 나머지 경로는 같은 페이지로 응답한다. 별도 라우팅이 없어 어떤 주소든 새로고침할 수 있다.
    let html
    try {
      html = readFileSync(PAGE)
    } catch (error) {
      response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end(`读不到 index.html：${error.message}`)
      return
    }
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': html.length,
      // 한 줄의 HTML을 수정하고 새로고침하면 즉시 반영됩니다. 데모 인터페이스 캐시는 방해가 됩니다.
      'Cache-Control': 'no-store',
    })
    response.end(html)
  })

  server.on('upgrade', (request, socket, head) => proxyUpgrade(request, socket, head, gatewayOrigin))
  return server
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const port = Number(process.env.CS_CLIENT_PORT || 4620)
  createClientServer().listen(port, () => {
    console.log(`客服工作台  http://127.0.0.1:${port}`)
    console.log(`  代理 → 网关 ${GATEWAY} / service ${SERVICE}`)
  })
}
