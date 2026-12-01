import { randomUUID } from 'node:crypto'

// 모델이 확인 질문을 기억하는 데 의존하지 않고 미리보기와 토큰을 두 단계로 주고받는 이유.
//
// 원래는 라이브러리 작성 도구에 `user_confirmed` 매개변수를 추가하여 프롬프트를 통해 모델이 "고객에게 확인한 후만 true를 입력하게 하겠다"고
// 계획했다. 하지만 이를 지키기 어렵다 — 모델을 질문하지 않고도 true를 입력할 수 있기 때문이다. 우리는 이후 감사 과정에서야 이를 발견할 수 있을 뿐, 이미
// 환불 처리가 완료된 상태다.
//
// 두 단계로 나눈다. 첫 호출은 데이터베이스를 변경하지 않고 미리보기와 토큰만 반환한다. 그 토큰으로 다시 호출해야 실행된다. 모델이 토큰 없이 진행할 수 없으므로
// 승인 순서가 데이터 의존성으로 보장된다.
//
// 예시에서 금액은 executor가 계산하며 모델이 관여하지 않습니다. 모델이 환불 금액을 잘못 계산하는 것은 모델을 사용하지 않는 것보다 더 나쁜 일이 됩니다.

const TTL_MS = 5 * 60 * 1000

// 토큰 바인딩은 "어떤 동작 + 어떤 객체"를 의미하며, 이는 범용 접근권한이 아닙니다. 토큰 자체만 검증할 경우, 모델은 "A 주문 취소" 승인 권한을 이용해 "B
// 주문 취소"를 수행할 수 있습니다.
function fingerprint(action, subject) {
  return `${action}::${subject}`
}

export function createApproval(session, { action, subject, preview, effect }) {
  const token = randomUUID()
  session.pendingApprovals ||= new Map()
  session.pendingApprovals.set(token, {
    fingerprint: fingerprint(action, subject),
    preview,
    effect,
    at: Date.now(),
  })
  prune(session)
  return { token, preview }
}

// 토큰 일회성: 추출 시 즉시 삭제. 그렇지 않으면 한 번 승인된 토큰이 여러 번 재사용될 수 있습니다 — 고객이 한 번의 환불을 동의했는데, 실제로 세 번 환불
// 처리되었습니다.
export function consumeApproval(session, { action, subject, token }) {
  prune(session)
  const pending = session.pendingApprovals?.get(token)
  if (!pending) return { error: 'unknown_or_expired' }
  session.pendingApprovals.delete(token)
  if (pending.fingerprint !== fingerprint(action, subject)) {
    return { error: 'mismatched_subject' }
  }
  return { effect: pending.effect, preview: pending.preview }
}

function prune(session) {
  if (!session.pendingApprovals) return
  const now = Date.now()
  for (const [token, pending] of session.pendingApprovals) {
    if (now - pending.at > TTL_MS) session.pendingApprovals.delete(token)
  }
}

// 모델에게 "다음 단계는 무엇인가"라고 지시해야 하며, 단순히 "파라미터가 누락됨"이라고만 하면 모델이 동일한 함수 호출을 반복 실행하게 됩니다. 반면에 "고객에게
// 읽어주자"라고 안내하면 모델은 해당 내용을 고객에게 낭독하는 방식으로 진행합니다.
export function approvalPrompt(preview) {
  return `${preview}\n确认为您办理吗？`
}

export const APPROVAL_ERROR_TEXT = Object.freeze({
  unknown_or_expired: '这个批准令牌无效或已过期（有效期五分钟）。'
    + '请重新调用一次本工具取得新的预览，向客户复述后再执行。',
  mismatched_subject: '这个批准令牌是为另一笔操作签发的，不能用在这里。'
    + '请针对当前这笔重新取得预览。',
})
