import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CustomerService } from '../service.mjs'

// 도구 호출 로그를 테스트한다.
//
// 업무 처리보다 진단에 필요한 기록을 검사한다. audit에는 도구가 반환한 문장만 남아 “모델이 회원 번호를 말했는데 왜 본인 확인을 다시 요구했나”를 추적할 때
// 실제 호출 인수를 알 수 없다. 이 로그의 핵심 요건은 모델이 전달한 인수를 빠짐없이 보존하는 것이다.

// [async + await 필수] 첫 번째 버전은 동기식 return probe(path)로 작성되어 finally가 probe의 promise가 완료되기 전에
// 환경변수를 삭제하는 문제가 발생했습니다. 따라서 첫 번째 호출만 기록되고 이후의 호출이 침묵으로 사라졌습니다. 이로 인해 테스트에서 "로그가 덮어쓰였다"는 오류가
// 나왔지만, 실제 구현에는 문제가 없었습니다.
async function withLog(probe) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-toollog-'))
  const path = join(dir, 'nested', 'tools.jsonl')
  const saved = process.env.CS_TOOL_LOG
  process.env.CS_TOOL_LOG = path
  try {
    return await probe(path)
  } finally {
    if (saved === undefined) delete process.env.CS_TOOL_LOG
    else process.env.CS_TOOL_LOG = saved
  }
}

const lines = path => readFileSync(path, 'utf8')
  .split('\n')
  .filter(Boolean)
  .map(line => JSON.parse(line))

test('默认不写日志 —— 单测跑上千次工具调用不该在磁盘上留东西', async () => {
  const saved = process.env.CS_TOOL_LOG
  delete process.env.CS_TOOL_LOG
  try {
    const service = new CustomerService()
    // 환경 변수가 없으면 아무것도 하지 않고, 에러를 던지지 않으며 파일을 생성하지만 않으면 됩니다.
    const result = await service.execute('verify_identity', { memberId: 'CY10023841' },
      { sessionId: 'off', surface: 'frontend', domain: 'airline' })
    assert.equal(result.data.verified, true)
  } finally {
    if (saved !== undefined) process.env.CS_TOOL_LOG = saved
  }
})

test('记下模型传进来的完整参数', async () => {
  await withLog(async (path) => {
    const service = new CustomerService()
    await service.execute('verify_identity', { memberId: 'CY10023841' },
      { sessionId: 'sess-1', surface: 'frontend', domain: 'airline' })
    const [entry] = lines(path)
    // 파라미터가 이 로그의 전체 의미를 구성합니다. 도구 이름과 결과만 기록하면, "도구가 호출되었으나 파라미터가 부족하다"는 문제를 파악할 수 없습니다.
    assert.deepEqual(entry.args, { memberId: 'CY10023841' })
    assert.equal(entry.tool, 'verify_identity')
    assert.equal(entry.domain, 'airline')
    // 프론트엔드는 모델이 직접 호출하는 방식이고, 백엔드는 A2A 에이전트가 호출하는 방식입니다. 두 가지 방식을 혼용하면 문제가 발생했을 때 어느 쪽의 문제인지 구분하기 어렵습니다.
    assert.equal(entry.surface, 'frontend')
    assert.equal(entry.session, 'sess-1')
    // 성공적으로 검증된 실제 신호는 `data`에 있습니다. 로그에는 'ok'를 기록하지 않습니다 — 도구 반환값에 해당 필드가 없으므로 추론해낸다면 가짜 신호가 됩니다.
    assert.equal(entry.data.verified, true)
    assert.equal(entry.ok, undefined, '不该伪造 ok 字段')
  })
})

test('参数为空的调用也要记下来 —— 那正是最需要看见的一种', async () => {
  await withLog(async (path) => {
    const service = new CustomerService()
    // 모델이 회원 번호를 파라미터에 입력하지 않았을 때의 상황입니다: 도구가 호출되지만 빈손으로 돌아옵니다. 실제로 경험한 사례이며, audit 로그에서는 "고객의 회원
    // 번호가 필요합니다"라는 응답만 확인되고, 모델이 번호를 전달하지 않았는지 아니면 잘못된 필드 이름을 사용했는지는 파악하기 어렵습니다.
    await service.execute('verify_identity', {},
      { sessionId: 'sess-2', surface: 'frontend', domain: 'airline' })
    const [entry] = lines(path)
    assert.deepEqual(entry.args, {})
    assert.match(entry.content, /会员号/)
    // 실패한 실제 신호: verified가 false 입니다.
    assert.equal(entry.data.verified, false)
  })
})

test('目录不存在时自己建出来', async () => {
  await withLog(async (path) => {
    assert.equal(existsSync(path), false)
    const service = new CustomerService()
    await service.execute('verify_identity', { memberId: 'CY10023841' },
      { sessionId: 'sess-3', surface: 'frontend', domain: 'airline' })
    assert.equal(existsSync(path), true, '嵌套目录没建出来，日志就静默丢了')
  })
})

test('多次调用是追加，不是覆盖', async () => {
  await withLog(async (path) => {
    const service = new CustomerService()
    const call = (name, args) => service.execute(name, args,
      { sessionId: 'sess-4', surface: 'frontend', domain: 'airline' })
    await call('verify_identity', { memberId: 'CY10023841' })
    await call('list_reservations', {})
    await call('get_reservation', { reservationId: 'CYR8801' })
    const entries = lines(path)
    assert.equal(entries.length, 3, '日志被覆盖了，只剩最后一条')
    assert.deepEqual(entries.map(entry => entry.tool),
      ['verify_identity', 'list_reservations', 'get_reservation'])
  })
})

test('调了本域不该有的工具，也要在日志里留下痕迹', async () => {
  await withLog(async (path) => {
    const service = new CustomerService()
    await assert.rejects(
      // 항공 도메인에는 리테일 도구가 존재하지 않습니다 — registry가 예외를 던집니다.
      () => service.execute('return_items', {},
        { sessionId: 'sess-5', surface: 'frontend', domain: 'airline' }),
      /airline 域没有这个工具/,
    )
    // 이 테이블 조회 단계에서 에러가 발생한다면, 첫 번째 구현에서는 로그에 기록되지 않아서 호출 흔적이 완전히 사라집니다. 이는 도구 설정이 잘못되었거나 모델이 임의로
    // 추측한 도구 이름일 가능성을 시사합니다.
    const [entry] = lines(path)
    assert.equal(entry.failed, true)
    assert.equal(entry.tool, 'return_items')
    assert.match(entry.error, /airline 域没有这个工具/)
  })
})

test('长返回被截断，但标出原长度', async () => {
  await withLog(async (path) => {
    const service = new CustomerService()
    const call = (name, args) => service.execute(name, args,
      { sessionId: 'sess-6', surface: 'frontend', domain: 'airline' })
    await call('verify_identity', { memberId: 'CY10091455' })
    // 40 번 항공편에서 CAN → CTU 노선이 길게 나열됩니다.
    await call('search_flights', { from: 'CAN', to: 'CTU' })
    const entry = lines(path).at(-1)
    // 로그가 무한히 길어지지 않아야 합니다. 전체 내용을 확인하려면 audit를 사용해야 하지만, 여기서는 어떤 호출인지 식별할 수 있으면 충분합니다.
    if (entry.content.includes('截断')) {
      assert.match(entry.content, /共 \d+ 字/)
    }
    assert.ok(entry.content.length < 600, `content 太长了：${entry.content.length}`)
  })
})
