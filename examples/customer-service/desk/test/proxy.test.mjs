import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createServer as createRawServer } from 'node:net'
import { createDeskServer } from '../server.mjs'

// 상담원 데스크 테스트. 실제 세션을 시작하지는 않으며, 단지 '프록시와 페이지 조립이 올바른지'만 검증한다. 이 계층에서 문제가 발생하는 방식은 침묵적임: 페이지가
// 빈 화면으로 열리고 콘솔에 에러가 표시되지 않는다.

async function withServer(probe) {
  const server = createDeskServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    return await probe(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

const page = () => readFileSync(new URL('../index.html', import.meta.url), 'utf8')

test('根路径返回坐席台页面', async () => {
  await withServer(async (base) => {
    const response = await fetch(base)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /text\/html/)
    assert.match(await response.text(), /人工坐席台/)
  })
})

test('页面明说它不回复客户', () => {
  // 실제 상담원이 이 화면에서 답할 수 있는지 혼동하지 않도록 안내를 표시한다. 답하려면 상담원이 음성 채널을 넘겨받는 별도 기능이 필요하다.
  assert.match(page(), /不回复客户/)
})

test('未核验就转过来时页面警告坐席重新核验', () => {
  // '신분 인증 두 가지 방식 모두 실패한 경우'의 전환이 바로 이런 모습 — 상담원은 고객이 스스로 말한 주문 번호로 업무를 처리할 수 없다.
  const html = page()
  assert.match(html, /客户未核验/)
  assert.match(html, /重新核验/)
})

test('页面显示转接原因与审计，那是转接要交出去的东西', () => {
  // 네 가지 처리 경로 중 상담원 이관만 결과가 바로 보이지 않는다. 반품은 주문 상태가 바뀌고 항공권 환불은 잔액이 돌아오지만, 이관은 상담 화면에 안내 한 줄만
  // 남는다. 이 화면에서 맥락 전달을 확인하려면 세 항목이 모두 있어야 한다.
  const html = page()
  assert.match(html, /转接原因/)
  assert.match(html, /转接时间/)
  assert.match(html, /AI 客服已经做了什么/)
})

test('service 路径走代理，其余 404', async () => {
  // 상위 주소는 직접 지정해야 하며, "현재 로컬에 서비스가 실행되지 않은 경우"를 의존해서는 안 됩니다. 원래 이 테스트는 기본 상위 3110 포트를 아무도 경청하지
  // 않는 환경에서 동작하도록 설계되었습니다. 실제 데모가 실행 중일 때는 프록시 포워딩이 성공적으로 200 응답을 받아오지만, 어설션은 502를 기대하고 있어 테스트가
  // 실패합니다. 이 테스트는 특정 환경 조건에 의존하는데, 그 조건은 "개발자가 현재 이 데모를 사용 중일 때" 성립하지 않으므로, 가장 쓸모없는 시기에 가장 먼저
  // 깨집니다.
  //
  // 127.0.0.1:1로 포인터를 지정한다: 이를 바인딩하려면 root 권한이 필요하고 실제로 누가 들어올지 모르므로 반드시 연결 실패가 발생한다. 이는
  // client/test/proxy.test.mjs의 502 테스트 케이스와 동일한 방식이다.
  const saved = process.env.CS_SERVICE_ORIGIN
  process.env.CS_SERVICE_ORIGIN = 'http://127.0.0.1:1'
  try {
    await withServer(async (base) => {
      // [왜 프록시가 필요한가?] 브라우저가 service에 직접 연결하면 DNS rebinding 보호로 차단된다 (origin host가 요청 host와 일치해야
      // 하며, 다른 포트는 항상 통과하지 못함) — client/server.mjs에서 이 문제를 겪었다.
      //
      // 상위 서버에 연결할 수 없어 프록시가 502를 반환한다. 이 테스트에서는 전달을 시도했다는 502가 예상 결과이고, 경로가 설정되지 않은 경우에는 404가 나온다.
      const proxied = await fetch(`${base}/api/service/state?sessionId=t`)
      assert.equal(proxied.status, 502, '应该尝试转发到 service')
      assert.equal((await fetch(`${base}/nope`)).status, 404)
    })
  } finally {
    if (saved === undefined) delete process.env.CS_SERVICE_ORIGIN
    else process.env.CS_SERVICE_ORIGIN = saved
  }
})

test('代理不转发 Origin', () => {
  // 전송된 요청은 서비스에게 크로스소스 문제를 그대로 전달합니다.
  const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8')
  assert.match(source, /'origin'/)
  assert.match(source, /不转发 Origin|不转发 host/)
})

test('SSE 逐块转发，不等 body 读完', () => {
  // 상태 푸시는 장 연결로 동작하므로 종료될 때까지 첫 프레임을 기다리지 못한다.
  const source = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8')
  assert.match(source, /getReader\(\)/)
  assert.match(source, /逐块转发/)
})

test('接手只改本地标记，不写回 service', () => {
  // [상담원이 '보았다'는 것은 비즈니스 상태가 아님] 응답을 보내면 고객 변경 후 가짜의 접수 기록이 남게 되는데, 그 기록은 실제 통화와 매칭되지 않는다.
  const html = page()
  assert.match(html, /不写回 service/)
})

test('上游中途断开时代理不会把进程带走', async () => {
  // 이 재현 사례는 실제 충돌이며 가상의 것이 아님. 항공 좌석 예약 시스템에서 실제로 이렇게 죽는다: `headers`가 상류로 전달된 후 상류 연결이 끊기면,
  // `reader.read()`가 reject되어 예외가 바깥쪽 `catch` 블록으로 전파되고, 그곳에서 다시 `writeHead(502)`를 호출한다. 이미
  // `headers`가 전송되었으므로 `ERR_HTTP_HEADERS_SENT` 오류가 발생하며, 이번에는 `catch`로 잡히지 않아 프로세스가 code=1로
  // 종료된다.
  //
  // service가 재시작되거나 상담원이 탭을 닫으면 이 단계로 진입한다. 수정 전 이 테스트는 미처리 예외 때문에 빨간색으로 표시되며, 수정 후 프록시는 해당 연결만
  // 끊는다.
  const upstream = createRawServer(socket => {
    socket.on('data', () => {
      // 정상적인 응답 헤더와 한 프레임의 데이터를 반환한 뒤【갑작스럽게 떠나다】— end를 보내거나 종료 블록을 전송하지 않고 바로 프로세스를 소멸시킨다. 이것이
      // 프로세스가 kill 당했을 때 상대방이 보는 모습이다.
      socket.write('HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n'
        + 'transfer-encoding: chunked\r\n\r\n')
      socket.write('11\r\ndata: {"a":1}\n\n\r\n')
      setTimeout(() => socket.destroy(), 30)
    })
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const saved = process.env.CS_SERVICE_ORIGIN
  process.env.CS_SERVICE_ORIGIN = `http://127.0.0.1:${upstream.address().port}`
  try {
    await withServer(async (base) => {
      // 이 요청은 실패할 예정임 — 검증 대상은 결과가 아니라, 실패 후 프록시가 살아있는지 여부다.
      await fetch(`${base}/api/service/state?sessionId=t`)
        .then(response => response.text())
        .catch(() => 'aborted')
      // [진정한 단언] 프로세스가 죽지 않고 서버가 다음 요청을 계속 받을 수 있음. 충돌하면 여기에서 연결이 끊기거나 전체 테스트 파일이 미처리 예외에 의해 끌려갑니다.
      const after = await fetch(base)
      assert.equal(after.status, 200, '上游断开之后坐席台自己也挂了')
      assert.match(await after.text(), /人工坐席台/)
    })
  } finally {
    if (saved === undefined) delete process.env.CS_SERVICE_ORIGIN
    else process.env.CS_SERVICE_ORIGIN = saved
    await new Promise(resolve => upstream.close(resolve))
  }
})
