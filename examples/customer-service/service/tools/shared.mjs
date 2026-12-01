export function clean(value) {
  return String(value || '').trim()
}

export function toolResult(content, state, changed, data = {}) {
  return {
    content,
    stateVersion: state.version,
    changed,
    data,
  }
}

// 긴 목록을 음성으로 모두 읽기 어려워 limit을 넘으면 결과를 자르고 남은 개수를 본문에 넣는다. “5개가 더 있는데 들어 보시겠어요?”처럼 안내할 수 있다.
// 계획 §7.3에 따른 반환 시 3건 제한을 여기서 적용한다.
export function truncateForVoice(items, limit = 3) {
  if (items.length <= limit) return { shown: items, rest: 0 }
  return { shown: items.slice(0, limit), rest: items.length - limit }
}

// Keep spoken results short without hiding candidates from subsequent reads.
export function pageForVoice(items, rawPage, limit = 3) {
  const page = rawPage === undefined ? 1 : Number(rawPage)
  if (!Number.isSafeInteger(page) || page < 1) return null
  const start = (page - 1) * limit
  const shown = items.slice(start, start + limit)
  return { page, shown, rest: Math.max(0, items.length - start - shown.length),
    total: items.length, hasMore: start + shown.length < items.length }
}

// 이전에 이 파일의 guardVerified가 본인 확인을 항상 요구했다. 지금은 domains 아래 도메인별 guards.json에 전제 조건을 두고
// guards.mjs의 checkPreconditions에서 평가한다. 관리자가 설정으로 도구별 확인 요건을 바꿀 수 있으므로 이 파일에서는 권한을 중복 검사하지
// 않는다.
