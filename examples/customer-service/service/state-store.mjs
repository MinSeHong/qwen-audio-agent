import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

// 업무 상태는 여기에만 저장한다. /mcp/frontend와 /mcp/backend 모두 service.execute()를 통해 접근해 한 도메인의 executor와
// 상태 저장소를 공유한다. 프런트엔드에서 쓴 값을 백엔드에서 곧바로 읽을 수 있음을 확인했다.
//
// 반복 시연을 위해 reset()은 즉시 전체 초기 상태를 복원해야 한다. 데이터베이스를 메모리에 두면 structuredClone 한 번으로 가능하며 SQLite에
// 저장한다면 초기화 절차를 따로 관리해야 한다.

const DOMAIN_FILES = Object.freeze({
  retail: new URL('../domains/retail/db.json', import.meta.url),
  airline: new URL('../domains/airline/db.json', import.meta.url),
})

// 기본 도메인은 환경 변수에 의해 결정됩니다. 하나의 서비스 프로세스는 세션별로 두 개의 도메인을 동시에 지원할 수 있지만, 도메인이 지정되지 않았을 때 어느
// 도메인을 사용할지는 해당 프로세스 그룹의 용도에 따라 결정되어야 합니다. 예를 들어 CS_DOMAIN=airline로 시작된 프로세스 그룹은 기본적으로 항공
// 도메인을 사용해야 합니다.
export const DEFAULT_DOMAIN = DOMAIN_FILES[process.env.CS_DOMAIN] ? process.env.CS_DOMAIN : 'retail'

// 파일의 절대 날짜 대신 실행 시점의 현재 날짜를 기준으로 삼는다. db.json에 고정한 deliveredAt 때문에 #W2094558은 작성 당시 수령 후 3일로
// digital 유형의 7일 기한 안에 있었지만 이후 8일이 되어 코드 변경 없이 반품 테스트가 실패했다.
//
// 대조군: 실제 측정 시 데이터베이스에 저장된 10 건의 이미 수거 완료된 주문의 오늘까지 남은 일수는
//   5 / 6 / 8 / 9 / 12 / 14 / 27 / 32 / 54 / 82
// 작성 당시의 경과 일수는 3, 4, 6, 7, 10, 12, 25, 30, 52, 80일이었다. 고정 날짜를 쓰면 하루가 지날 때마다 모두 하루씩 늘어 결국 7일,
// 30일 등의 경계를 넘는다.
//
// 해결 방법: 데이터를 로드할 때 각 날짜 필드를 기준일로부터의 일수만큼 오늘로 평행 이동시킵니다. 기준일은 db.json의 _anchorDate에 기록되어 있으며,
// 이는 해당 데이터를 생성했을 당시의 '오늘'입니다. 따라서 언제든 실행하더라도 상대적 관계(어떤 항목이 기한 내인지, 어떤 항목이 기한을 초과했는지)는 항상
// 동일하게 유지됩니다.
const DATE_FIELDS = Object.freeze(['placedAt', 'deliveredAt', 'shippedAt', 'bookedAt', 'date'])

function shiftDates(value, offsetMs) {
  if (Array.isArray(value)) return value.map(item => shiftDates(item, offsetMs))
  if (!value || typeof value !== 'object') return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (DATE_FIELDS.includes(key) && typeof item === 'string' && item) {
      const parsed = new Date(item)
      if (Number.isNaN(parsed.getTime())) {
        out[key] = item
      } else {
        const shifted = new Date(parsed.getTime() + offsetMs)
        // 항공편 date처럼 날짜만 담는 필드는 YYYY-MM-DD 형식을 유지해야 구간에서 항공편을 참조하는 키가 일치한다.
        out[key] = /^\d{4}-\d{2}-\d{2}$/.test(item)
          ? shifted.toISOString().slice(0, 10)
          : shifted.toISOString()
      }
    } else {
      out[key] = shiftDates(item, offsetMs)
    }
  }
  return out
}

function anchorToToday(db) {
  const anchor = db._anchorDate
  if (!anchor) return db
  const base = new Date(anchor)
  if (Number.isNaN(base.getTime())) return db
  // 날짜 단위로 반올림하지 않는다. bookedAt이 9-02 18:00이고 기준이 9-02 자정이면 5일 이동한 발권 시각은 9-07 18:00이다. 현재가
  // 9-06이라면 발권 시각이 미래가 되어 24시간 무료 환불 판정이 틀어진다. 가장 늦은 과거 시각을 기준으로 반올림 없이 옮겨 해당 발권을 방금 일어난 일로
  // 맞춘다.
  const offset = Date.now() - base.getTime()
  if (Math.abs(offset) < 60_000) return db
  return shiftDates(db, offset)
}

function loadDomain(domain) {
  const url = DOMAIN_FILES[domain]
  if (!url) throw new Error(`Unknown domain: ${domain}`)
  try {
    return anchorToToday(JSON.parse(readFileSync(url, 'utf8')))
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`Domain database is missing: ${domain}`)
    }
    throw error
  }
}

export class ServiceStateStore {
  #sessions = new Map()

  #listeners = new Map()

  // 각 sessionId는 별도의 라이브러리를 갖습니다. 데모에서 두 개의 브라우저 탭을 동시에 열어서 다른 시나리오를 보여줄 때, 각 탭은 서로가 변경한 주문을 보지
  // 않아야 합니다.
  //
  // domain을 생략하면 기존 세션의 도메인을 유지한다. 이전의 #session(sessionId, domain = 'retail')은 executor의
  // store.mutable(sessionId) 호출까지 retail 요청으로 처리했다. 그 결과 session.domain !== domain 분기가 항공 세션을
  // 소매 세션으로 재생성해 인증, 주문 변경 내역, 감사 기록을 모두 잃었다.
  //
  // 영역(domain)을 명시적으로 전달해야만 도메인 변경이 가능하고, 전달하지 않으면 "현재 세션"을 의미합니다.
  #session(sessionId, domain) {
    const id = String(sessionId || '').trim() || 'default'
    let session = this.#sessions.get(id)
    const wanted = domain || session?.domain || DEFAULT_DOMAIN
    if (!session || session.domain !== wanted) {
      session = {
        id,
        conversationId: randomUUID(),
        domain: wanted,
        version: 0,
        // 본인 확인 결과는 작업 인수가 아니라 세션 상태다. 프런트엔드에서 한 번 인증하면 백엔드가 업무를 맡을 때 그대로 읽어 고객에게 다시 묻지 않는다.
        identity: { verified: false, userId: null, method: null, at: null },
        db: loadDomain(wanted),
        // 각 도구 호출마다 한 줄씩 기록하여 ActionLog 패널에 사용합니다. 이는 감사 증거이므로 실패한 호출도 모두 기록해야 합니다. 예를 들어, "인증 없이 주문
        // 조회"와 같은 문제는 이 로그를 통해 발견됩니다.
        audit: [],
        // 도구에서 모델에게 반환된 [전체 원문]은 수출 감사 시 "이 숫자가 근거가 있는가"를 판단할 때 사용한다.
        //
        // audit 요약는 인터페이스에 표시되는 동작의 간략한 설명("CYR8809 조회", "3 건 예약 목록")으로, 최대 200 자로 잘립니다. 반면 audit는 이를
        // '그 시점에 도구가 반환한 내용'으로 오인합니다. 결과적으로 toolOutputs에 금액 정보가 포함되지 않았고, 모델이 '어떤' 금액을든 언급하면 '근거
        // 없음'으로 판정됩니다. 실제 재현: get_reservation가 ￥980.00를 반환했는데도, 상담원이 "980 원"이라고 말해도 위반으로 처리됩니다.
        //
        // 이 위약은 누락을 더 나쁘다: 빨간 글자가 가득 차면 아무도 진지하게 받아들이지 않아, 실제 위반 사항이 묻히게 된다.
        toolOutputs: [],
      }
      this.#sessions.set(id, session)
    }
    return session
  }

  snapshot(sessionId, domain) {
    const session = this.#session(sessionId, domain)
    return Object.freeze(structuredClone({
      sessionId: session.id,
      conversationId: session.conversationId,
      domain: session.domain,
      version: session.version,
      identity: session.identity,
      // transferred도 snapshot에 포함한다. 이전에는 executor가 session.transferred를 기록해도 UI와 테스트에서 볼 수 없었다.
      // 상담원에게 이관한 세션은 종료 상태이므로 자동 상담은 더 진행하지 않고 화면에 이관 결과를 표시한다.
      transferred: session.transferred || null,
      db: session.db,
      audit: session.audit,
    }))
  }

  // Executor가 직접 수정할 수 있도록 제공함. 복사본이 아닌 활성 참조를 반환하므로 Executor는 해당 객체를 원위치에서 수정해야 함.
  mutable(sessionId, domain) {
    return this.#session(sessionId, domain)
  }

  bumpVersion(sessionId) {
    const session = this.#session(sessionId)
    session.version += 1
    this.#publish(session)
    return session.version
  }

  markVerified(sessionId, { userId, method }) {
    const session = this.#session(sessionId)
    session.identity = {
      verified: true,
      userId: String(userId || '') || null,
      method: String(method || '') || null,
      at: Date.now(),
    }
    return this.bumpVersion(sessionId)
  }

  // audit 기록에서 의도적으로 surface(프론트엔드/백엔드)를 보존합니다: "이 비가역 동작은 어느 면에서 호출되었는가"는 §9 설정 대시보드에서 답변해야 할
  // 질문이며, 로그에서 추론할 수 없으므로 호출 시점에 기록해야 합니다.

  // 모델이 도구에서 반환한 전체 원문을 기록하여 수출 감사 및 증거 확보를 위해 보관합니다.
  //
  // appendAudit와 별도로 저장한다. audit의 summary는 화면에 표시할 작업 요약이며 길이도 제한된다.
  // 200자. 반면 감사에는 모델이 실제로 읽은 본문이 필요하다. 길이와 내용에 대한 요구가 서로 달라 한 필드로 합치면 감사의 정확도가 떨어져 반복적으로 오탐이 발생한다.
  recordToolOutput(sessionId, content) {
    const text = String(content || '').trim()
    if (!text) return
    const session = this.#session(sessionId)
    // 단일 항목의 최대 길이를 제한하여 한 번에 너무 긴 응답이 메모리를 소모하는 것을 방지합니다. 4,000 자는 실제 도구들이 반환하는 데이터보다 훨씬 더 큰 값입니다.
    // 200 자의 제한은 감사 증거 수집 실패의 주요 원인 중 하나입니다. 이 점을 반드시 피해야 합니다.
    session.toolOutputs.push(text.slice(0, 4000))
    // - 최근 호출 기록만 유지합니다. - 감사 대상은 "이 통화에서 어떤 도구가 사용되었는지"입니다. - 한 통의 전화에는 수백 회에 달하는 도구 호출이 발생하지 않습니다.
    while (session.toolOutputs.length > 80) session.toolOutputs.shift()
  }

  toolOutputs(sessionId) {
    return [...(this.#session(sessionId).toolOutputs || [])]
  }

  appendAudit(sessionId, entry) {
    const session = this.#session(sessionId)
    session.audit.push(Object.freeze({
      at: Date.now(),
      tool: String(entry.tool || ''),
      surface: entry.surface === 'frontend' ? 'frontend' : 'backend',
      ok: entry.ok !== false,
      summary: String(entry.summary || '').slice(0, 200),
      // 위반 플래그 설정: 실행을 막지 않고 기록만 남깁니다 — 계획 §8.4 참조: 2 차 편차를 가시화하는 것이 제거하는 것보다 중요합니다.
      warning: entry.warning ? String(entry.warning).slice(0, 200) : null,
    }))
    if (session.audit.length > 200) session.audit.shift()
    this.#publish(session)
    return session.audit.length
  }

  // 한 번의 조작으로 초기 상태를 복원해 같은 데모를 반복할 수 있게 한다.
  reset(sessionId, domain) {
    const id = String(sessionId || '').trim() || 'default'
    const previous = this.#sessions.get(id)
    this.#sessions.delete(id)
    const session = this.#session(id, domain || previous?.domain || DEFAULT_DOMAIN)
    this.#publish(session)
    return session.version
  }

  // 다른 고객으로 전환합니다.
  //
  // sessionId를 재할당하는 대신 다시 바인딩하는 이유는, gateway가 시작될 때 sessionId가 CS_FRONTEND_MCP_URL 환경변수에 고정되어
  // 있기 때문입니다. gateway/server.mjs에서 설명하듯 MCP 클라이언트는 정적 transport.headers를 사용하므로 프레임워크가 세션에 주입된
  // 파라미터를 따르지 않습니다. 따라서 sessionId만 변경하면 WebSocket 쪽만 바뀔 뿐, 모델의 프론트엔드 도구는 여전히 원래 세션을 유지합니다. 그 결과
  // 고객은 이미 인증을 완료한 상태임에도 불구하고 '인증되지 않음'으로 표시됩니다.
  //
  // 동일한 sessionId 뒤에 완전히 새로운 데이터베이스를 연결하는 것을 의미하며, 모델과 MCP 에는 이 과정이 완전히 투명하게 적용됩니다.
  //
  // 대화 기록은 게이트웨이의 .runtime/sessions/<sessionId>/에 남는다. GET 엔드포인트 세 개만 있고 삭제 API는 없다. 반환값에
  // conversationRetained를 담아 고객을 바꾸더라도 모델이 앞선 대화는 기억한다는 점을 화면에 표시한다.
  newCustomer(sessionId, domain) {
    const id = String(sessionId || '').trim() || 'default'
    const previous = this.#sessions.get(id)
    const wanted = domain || previous?.domain || DEFAULT_DOMAIN
    this.#sessions.delete(id)
    const session = this.#session(id, wanted)
    // 번호는 이전 목록에서 계속 이어가도록 하여, 인터페이스의 SSE가 변경 사항을 감지할 수 있도록 합니다. 만약 번호를 0으로 초기화하면 구독자가 버전이 줄어든
    // 것으로 인식하여 순서가 뒤섞인 데이터로 간주하고 이를 버릴 수 있습니다.
    session.version = (previous?.version || 0) + 1
    this.#publish(session)
    return {
      version: session.version,
      domain: session.domain,
      conversationRetained: true,
    }
  }

  subscribe(sessionId, listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function')
    const id = String(sessionId || '').trim() || 'default'
    const listeners = this.#listeners.get(id) || new Set()
    listeners.add(listener)
    this.#listeners.set(id, listeners)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) this.#listeners.delete(id)
    }
  }

  #publish(session) {
    const listeners = this.#listeners.get(session.id)
    if (!listeners?.size) return
    const payload = this.snapshot(session.id)
    for (const listener of listeners) {
      try {
        listener(payload)
      } catch {
        // 한 구독자가 예외를 던지면 다른 구독자들에게 영향을 미치지 않아야 하며, 도메인 호출도 실패하지 않아야 합니다.
      }
    }
  }
}
