import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

// 도구 호출 로그입니다.
//
// `/api/service/state`의 audit 로그는 요약만 제공하여 모델이 실제로 전달한 파라미터를 확인하기 어렵습니다. 예를 들어, 도구가 호출되었고 "회원
// 번호가 필요함"이라는 응답을 반환했지만 `memberId`가 전달되지 않았는지 파악할 수 없습니다. 이 로그가 없으면 추측에 의존하거나 반복적으로 재현해야 합니다.
//
// 테스트에서 `executeTool`이 수천 번 호출되므로 디스크에 파일을 직접 쓰는 것은 테스트 디렉토리에 불필요한 파일을 생성하고 테스트 속도를 저하시키기 때문에
// 기본으로 비활성화됩니다. 서비스 프로세스가 실제로 시작될 때 `service/server.mjs`에서 `CS_TOOL_LOG`를 설정하며, 라이브러리가 직접
// import될 때는 조용히 동작합니다.
//
// 인수에는 회원 번호와 신분증 번호 끝 네 자리가 들어 있다. 데이터베이스에도 전체 신분증 번호는 보관하지 않는다. 로그는 .runtime-logs/ 아래 저장하며
// .gitignore의 .runtime-* 디렉터리 패턴에 포함되어 커밋되지 않는다.

let warned = false

function target() {
  return String(process.env.CS_TOOL_LOG || '').trim()
}

export function toolLogPath() {
  return target()
}

// 결과에서 `content`가 매우 길 수 있습니다 (여러 항공편 나열). 로그에서는 절단되므로 전체 내용을 확인하려면 감사(audit)를 진행해야 합니다.
function brief(value, limit = 400) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (!text) return ''
  return text.length > limit ? `${text.slice(0, limit)}…（截断，共 ${text.length} 字）` : text
}

export function logToolCall({ name, args, context, result, error, startedAt }) {
  const path = target()
  if (!path) return
  const line = {
    at: new Date().toISOString(),
    ms: startedAt ? Date.now() - startedAt : null,
    domain: context?.domain || null,
    // 프론트엔드는 모델이 직접 호출하는 방식이고, 백엔드는 A2A 에이전트가 호출하는 방식입니다. 이 둘을 구분하지 못하면 문제가 모델 자체인지 백엔드 프로세스의
    // 문제인지 파악할 수 없습니다.
    surface: context?.surface || null,
    session: context?.sessionId || null,
    tool: name,
    // 이 로그가 존재하는 이유입니다.
    args: args ?? {},
    ...(error
      ? { failed: true, error: String(error?.message || error) }
      : {
          content: brief(result?.content),
          // 도구 반환값에는 `ok` 필드가 없으며, 감사 로그에 표시된 `ok`는 각 도구가 `store.appendAudit`를 호출할 때 별도로 추가한 것입니다
          // (identity/execute.mjs의 93 행 및 108 행 두 가지 분기 참조). 여기서 `ok`를 직접 추려내면 가짜 신호가 됩니다: 검증 실패 시에도
          // `true`로 표시됩니다. 실제 상태는 `data` 필드에 있습니다 (`verified: false`, `blocked: 'over_ceiling'`,
          // `needsApproval: true` 등).
          ...(result?.data ? { data: result.data } : {}),
        }),
  }
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${JSON.stringify(line)}\n`)
  } catch (writeError) {
    // 로그 기록에 실패해도 업무 처리는 계속한다. 디스크가 가득 찼거나 쓰기 권한이 없으면 한 번만 알린다. 호출마다 같은 오류를 기록하면 실제 오류를 찾기 어렵다.
    if (!warned) {
      warned = true
      console.warn(`工具日志写不进 ${path}：${writeError.message}`)
    }
  }
}
