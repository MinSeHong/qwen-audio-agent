import { ServiceStateStore } from './state-store.mjs'
import { executeTool } from './tools/registry.mjs'
import { auditUtterance } from './output-audit.mjs'
import { loadGuards } from './guards.mjs'

// 두 MCP 인터페이스가 공유하는 단일 실행 진입점이다. 같은 도메인을 두 도구 인터페이스에서 이용하면서 executor와 상태 저장소는 하나만 유지한다.
export class CustomerService {
  constructor({ store = new ServiceStateStore(), scenarios } = {}) {
    this.store = store
    this.scenarios = scenarios
  }

  snapshot(sessionId, domain) {
    if (this.scenarios?.owns(sessionId)) return this.scenarios.snapshot(sessionId)
    return this.store.snapshot(sessionId, domain)
  }

  conversationId(sessionId) {
    return this.store.mutable(sessionId).conversationId
  }

  subscribe(sessionId, listener) {
    if (this.scenarios?.owns(sessionId)) throw new Error('Tau snapshots use the test API, not demo SSE')
    return this.store.subscribe(sessionId, listener)
  }

  reset(sessionId, domain) {
    if (this.scenarios?.owns(sessionId)) throw new Error('Load a fresh tau scenario instead of resetting a demo session')
    return this.store.reset(sessionId, domain)
  }

  revokeApproval(sessionId, token) {
    if (this.scenarios?.owns(sessionId)) return this.scenarios.revoke(sessionId, token)
    return this.store.mutable(sessionId).pendingApprovals?.delete(token) || false
  }

  // 다른 고객으로 전환: 동일한 sessionId 뒤에 완전히 새로운 라이브러리를 연결합니다. 왜 재바인딩인지 sessionId를 바꾸는 것이 아니라,
  // state-store.mjs에 있는 설명을 참조하세요.
  newCustomer(sessionId, domain) {
    if (this.scenarios?.owns(sessionId)) throw new Error('Load a fresh tau scenario instead of switching a demo customer')
    return this.store.newCustomer(sessionId, domain)
  }

  // 고객 상담원이 실제로 말한 내용을 감사한다.
  //
  // toolOutputs는 호출자에게 받지 않고 감사 기록에서 읽는다. 도구가 실제로 반환한 숫자는 근거가 있는 수치이지만, UI가 임의로 넘길 수 있다면 모델이
  // 지어낸 수치를 도구 결과로 다시 제출해 검사를 통과시킬 수 있다.
  //
  // 감사의 근거는 store.toolOutputs에서 가져온다. 이전 코드는 (session.audit || []).map(entry => entry.summary)를
  // 사용했지만 summary는 도구의 실제 반환값이 아니다. “CYR8809 조회”, “예약 3건 표시”와 같은 UI용 작업 요약이며 appendAudit가 200자로
  // 자른다.
  //
  // toolOutputs 에는 금액이 없으므로, 모델이 출력한 【어떤】금액이라도 "출처가 없다"고 판정받는다. 실제 테스트 결과: get_reservation가
  // ￥980.00을 반환했는데, 상담원이 그대로 "980 원"이라고 말해도 여전히 위반으로 잡힌다. 허위 양성 오류가 누락 오류보다 더 나쁘다 — 화면에 빨간 글자가
  // 가득 차면 아무도 진지하게 듣지 않게 되고, 진짜 위반 사항이 묻히게 된다.
  auditOutput(sessionId, text) {
    if (this.scenarios?.owns(sessionId)) throw new Error('Demo output audit is not configured for tau scenarios')
    const session = this.store.snapshot(sessionId)
    const guards = loadGuards(session.domain)
    return auditUtterance(text, {
      session,
      guards,
      toolOutputs: this.store.toolOutputs(sessionId),
    })
  }

  // surface는 호출자가 허용된 두 값 중 하나로 지정해야 한다. 되돌릴 수 없는 작업을 어떤 도구 인터페이스에서 요청했는지 나중에 로그만으로 추론할 수 없으므로
  // 호출 시점에 audit 기록에 남긴다.
  //
  // registry는 domain에 따라 도구를 고른다. domain은 통화 시작 시 세션에 정해진다. 호출자가 지정하게 하면 같은 저장소를 읽으면서 frontend는
  // retail, backend는 airline 도구를 볼 수 있으므로 세션에서 가져온다.
  async execute(name, args, { sessionId = 'default', surface = 'backend', domain } = {}) {
    if (surface !== 'frontend' && surface !== 'backend') {
      throw new TypeError(`Unknown tool surface: ${surface}`)
    }
    if (this.scenarios?.owns(sessionId)) return this.scenarios.execute(sessionId, name, args, surface)
    const session = this.store.mutable(sessionId, domain)
    return executeTool(name, args, {
      store: this.store,
      sessionId,
      surface,
      domain: session.domain,
    })
  }
}
