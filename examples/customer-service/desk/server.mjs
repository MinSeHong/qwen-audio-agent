// 상담원 인터페이스 — '응답이 있는' 최소 구현.
//
// 이관 즉시 화면을 표시해 상담원이 고객, 이관 사유, 앞선 처리 내역을 확인할 수 있게 한다. 실제 상담 채널은 아니므로 여기서 고객에게 답하지 않는다. 응답하려면
// 음성 세션에 다시 연결해야 한다.
//      그리고 이를 위해서는 '사람이 음성 채널을 인수받음' 메커니즘이 필요하지만, 이는 이 데모의 범위를 벗어납니다.
//
// 네 가지 처리 경로 중 상담원 연결만 상담 화면에서 결과가 보이지 않는다. 반품 시에는 주문 상태가 바뀌고 항공권 환불 시에는 잔액이 돌아오지만 이관하면 “연결됨”
// 안내만 남는다. 별도 화면에서 다음 상담원에게 맥락이 실제로 전달됐는지 확인한다.
//
// 데이터는 service의 SSE에서 오며, 고객 서비스 데스크와 같은 소스이므로 새로운 백엔드가 필요 없습니다.

import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { serveBrowserLocale } from '../browser-locales.mjs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadServiceEnvironment } from '../bootstrap/environment.mjs'

const PAGE = fileURLToPath(new URL('./index.html', import.meta.url))

// client/server.mjs과 같은 이유: 브라우저가 service에 직접 연결되면 안 됨 — 다른 포트는 DNS rebinding 보호에 걸립니다(origin
// host가 요청 host와 일치해야 함). 따라서 여기에서도 동원 프록시를 한 층 더 둡니다.
function proxyTarget(url) {
  if (url.pathname.startsWith('/api/service/')) {
    return process.env.CS_SERVICE_ORIGIN || 'http://127.0.0.1:3110'
  }
  return null
}

async function forward(request, response, url, origin) {
  const target = new URL(url.pathname + url.search, origin)
  const headers = {}
  for (const [key, value] of Object.entries(request.headers)) {
    // host / origin을 전달하지 않음 — 전달하면 서비스로 원형으로 크로스소스 문제를 가져오게 됩니다.
    if (['host', 'origin', 'referer', 'connection'].includes(key)) continue
    headers[key] = value
  }
  const upstream = await fetch(target, {
    method: request.method,
    headers,
    body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request,
    duplex: 'half',
  })
  response.writeHead(upstream.status, {
    'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
    ...(upstream.headers.get('cache-control')
      ? { 'cache-control': upstream.headers.get('cache-control') }
      : {}),
  })
  if (!upstream.body) {
    response.end()
    return
  }
  // SSE는 전체 body를 읽을 때까지 기다리지 않고 블록 단위로 순차적으로 프록시해야 합니다 — body가 끝날 시간이 없습니다.
  //
  // [전송 루프 오류는 여기서 바로 처리해야 함] headers는 이미 보냈고, 상담원이 탭을 닫으면 write가 끊긴 소켓에 쓰이고 reader.read()가 예외를
  // 던집니다. 이를 바깥 catch로 전파하면 다시 writeHead(502)를 호출하는데 headers가 이미 보내졌으므로 ERR_HTTP_HEADERS_SENT가
  // 발생하고 이번에는 아무도 처리하지 않아 프로세스가 종료됩니다. 실제 동작이 바로 이것입니다: 항공 상담 데스크를 열고 닫으면 4730이
  // 사라집니다(cs-both.log의 '[airline/desk] exit, code=1'). 데모 중 상담 데스크가 갑자기 열리지 않습니다.
  const reader = upstream.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      response.write(value)
    }
    response.end()
  } catch {
    // 클라이언트가 떠나버렸으므로 에러를 보고할 객체가 없으므로 연결을 끊는 것이 할 일의 전부입니다.
    response.destroy()
  }
}

export function createDeskServer() {
  return createServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`)
    try {
      if (serveBrowserLocale(request, response, url, import.meta.url)) return
      const origin = proxyTarget(url)
      if (origin) {
        await forward(request, response, url, origin)
        return
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end(readFileSync(PAGE))
        return
      }
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('not found')
    } catch (error) {
      // [headersSent를 먼저 확인해야 함] 502는 아직 아무것도 응답하지 않았을 때만 보낼 수 있습니다. 위 forward가 중도 오류를 바로 삼키지만, 프록시
      // 밖에는 다른 경로가 존재하므로 이 계층에서 누락된 예외가 프로세스를 쓰러뜨리지 않도록 보장합니다.
      if (response.headersSent) {
        response.destroy()
        return
      }
      response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      response.end(`upstream error: ${error.message}`)
    }
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  loadServiceEnvironment()
  const port = Number(process.env.CS_DESK_PORT || 4630)
  createDeskServer().listen(port, () => {
    console.log(`人工坐席台  http://127.0.0.1:${port}`)
    console.log(`  service → ${process.env.CS_SERVICE_ORIGIN || 'http://127.0.0.1:3110'}`)
  })
}
