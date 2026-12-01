// 대화 요약 — '당신은 며칠 전 우리가 논의한 xxx를 기억하시나요?'라는 질문의 유일한 데이터 출처입니다.
//
// 현재 상태는 이 문제를 한 글자도 설명할 수 없다: ConversationSync는 순수 메모리 기반이며, 세션이 종료되면 사라지고,
// ConversationSync의 본장 미러가 세션 종료 시 손실된다. 여기 그 계층을 추가한다.
//
// ★ 1 번만 저장하고 2 번은 저장하지 않음. 각 회차마다 topics + 한 줄 요약 (최대 MAX_GIST_CHARS)만 남기고, 전체 요약은 의도적으로
// 저장하지 않음. 세션 종료 후에도 이 원칙을 따름: 전체 요약을 저장하는 것은 '각 회차의 영구 보관'과 같으므로 사용자의 명시적 동의가 필요함. 따라서 본
// 모듈에서는 전체 요약을 gist로 받아들이지 않음 — 그 텍스트 길이는 여기서 제어되지 않기 때문.
//
// ★ 인스트럭션을 주입하지 않고, 필요에 따라 도구로 조회합니다. 이 데이터는 각 세션마다 다르므로, 인스트럭션에 주입하면 프롬프트 접두어가 매번 변하게 되어 접두어
// 캐싱이 대면적으로 무효화됩니다 — 접두어의 안정성이 주입량보다 우선시됩니다. USER.md / MEMORY.md는 상대적으로 안정적이기 때문에 정적 주입이
// 가능하지만, 세션 요약은 그렇지 않습니다.
//
// 검색을 의도적으로 얕게 구현함: 구두점 제거 후 서브스트링 매칭만 수행. 분사, BM25, 벡터는 모두 생략. 프론트엔드에서 기록해야 할 세션 양은 본질적으로
// 상한이 존재함(각 owner 당 MAX_SESSIONS_PER_OWNER). 기억량 ÷ 반환 가능 개수 ≈ 1 이므로 정렬 기반 재현은 불필요함. 더 깊은 검색이
// 필요하면 백엔드 Agent에 위임한다.

import { containsSensitiveContent } from '../core/sensitive-content.mjs'
import { JsonSnapshotStore } from '../core/json-snapshot-store.mjs'

const FILE_VERSION = 1
const MAX_SESSIONS_PER_OWNER = 60
const MAX_OWNERS = 200
const MAX_TOPICS = 5
const MAX_TOPIC_CHARS = 16
const MAX_GIST_CHARS = 50
const MAX_WORK_ITEMS = 5
const MAX_WORK_OBJECTIVE_CHARS = 40
const RETENTION_MS = 90 * 24 * 60 * 60_000
const DEFAULT_LIMIT = 5
const MAX_LIMIT = 10

function text(value, maxChars) {
  return [...String(value || '').replace(/\s+/g, ' ').trim()]
    .slice(0, maxChars)
    .join('')
}

// 문자열 매칭 전에 문자와 공백 제거: ASR 전사된 표점은 임의적이므로, 사용자가 'LOCOMO'라고 말한데 기록에는 'LOCOMO、압축평가'로 되어 있어 문맥에
// 따라 표점이 달라집니다. 이를 그대로 포함하여 부분 문자열로 매칭하면 누수가 발생할 수 있습니다.
function bare(value) {
  return String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

// 사용자 로컬 시간대의 캘린더 날짜를 가져옵니다: 서버 시간대로 '오늘/어제'를 계산하면 시차로 하루가 틀립니다.
function calendarParts(timestamp, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(timestamp))
  const lookup = Object.fromEntries(parts.map(part => [part.type, part.value]))
  return {
    date: `${lookup.year}-${lookup.month}-${lookup.day}`,
    day: Date.UTC(Number(lookup.year), Number(lookup.month) - 1, Number(lookup.day)),
  }
}

// 상대적 표현은 모델에게 읽게 하고, 절대 날짜는 '구체적인 날'에 대해 답변하도록 남겨둡니다. 상대적 표현이 주가 되어야 합니다: 절대 날짜를 사용하면 모델 스스로
// 상대 관계를 계산하게 되는데, 음성 상황에서는 이 단계에서 오류가 발생하기 쉽습니다.
export function describeWhen(at, { now = Date.now(), timeZone = 'UTC' } = {}) {
  let current
  let past
  try {
    current = calendarParts(now, timeZone)
    past = calendarParts(at, timeZone)
  } catch {
    current = calendarParts(now, 'UTC')
    past = calendarParts(at, 'UTC')
  }
  const days = Math.round((current.day - past.day) / 86_400_000)
  let when
  if (days <= 0) when = '今天'
  else if (days === 1) when = '昨天'
  else if (days < 7) when = `${days} 天前`
  else if (days < 14) when = '上周'
  else if (days < 30) when = `${Math.floor(days / 7)} 周前`
  else when = `${Math.floor(days / 30)} 个月前`
  return { when, date: past.date, days_ago: Math.max(days, 0) }
}

// 이 세션에서 위임한 작업의 id와 objective만 저장한다. 요약은 생성 시점의 기록이지만 작업 상태는 바뀌므로 status를 저장하면 완료된 작업도 계속 진행
// 중으로 보일 수 있다. 조회 시 작업 대장에서 최신 상태를 읽고, 완료 후 30일이 지나 대장에서 만료되면 위임했다는 사실만 답한다.
export function normaliseWork(work) {
  if (!Array.isArray(work)) return []
  const items = []
  for (const item of work) {
    const objective = text(item?.objective, MAX_WORK_OBJECTIVE_CHARS)
    if (!objective) continue
    if (containsSensitiveContent(objective)) continue
    const id = text(item?.id, 120)
    if (id && items.some(existing => existing.id === id)) continue
    items.push(id ? { id, objective } : { objective })
    if (items.length >= MAX_WORK_ITEMS) break
  }
  return items
}

export function normaliseTopics(topics) {
  if (!Array.isArray(topics)) return []
  const seen = []
  for (const item of topics) {
    const topic = text(item, MAX_TOPIC_CHARS)
    if (!topic) continue
    if (containsSensitiveContent(topic)) continue
    if (seen.some(existing => bare(existing) === bare(topic))) continue
    seen.push(topic)
    if (seen.length >= MAX_TOPICS) break
  }
  return seen
}

export class SessionDigestPool {
  constructor({
    filePath = null,
    store = null,
    now = () => Date.now(),
    onWarning = warning => console.warn(warning.message),
    retentionMs = RETENTION_MS,
    maxPerOwner = MAX_SESSIONS_PER_OWNER,
  } = {}) {
    this.store = store || (filePath
      ? new JsonSnapshotStore({
          filePath,
          fileVersion: FILE_VERSION,
          label: '会话摘要',
          requiredKeys: ['owners'],
          now,
          onWarning,
        })
      : null)
    this.now = now
    this.retentionMs = retentionMs
    this.maxPerOwner = maxPerOwner
    this.owners = new Map()
    this.loaded = false
  }

  load() {
    if (this.loaded) {
      // 다른 게이트웨이 프로세스도 같은 파일을 쓰게 될 수 있습니다.
      if (!this.store?.hasChanged()) return
    }
    this.loaded = true
    this.owners = new Map()
    const snapshot = this.store?.load()
    if (!snapshot) return
    for (const [ownerId, digests] of Object.entries(snapshot.owners || {})) {
      if (!Array.isArray(digests)) continue
      const restored = digests
        .map(digest => this.sanitise(digest))
        .filter(Boolean)
      if (restored.length) this.owners.set(String(ownerId), restored)
    }
  }

  // 각 항목을 개별적으로 검증하고 전체를 신뢰하지 않음: 수동으로 수정하거나 버전 간에 잔류한 항목은 버려져야 하며, 반쪽짜리 필드가 도구 반환값으로 흘러가게 해서는
  // 안 됨. work가 없을 때는 유효하지 않은 것으로 판정하는 대신 빈 배열을 제공해야 함 — 이는 후방 호환성을 위해 추가된 필드이므로, 이전에 작성한 요약에는 이
  // 필드가 없으므로 이를 FILE_VERSION을 상승시키면 이미 축적된 모든 요약을 격리하게 됨.
  sanitise(digest) {
    const session = text(digest?.session, 120)
    const at = Number(digest?.at)
    if (!session || !Number.isFinite(at) || at <= 0) return null
    const gist = text(digest?.gist, MAX_GIST_CHARS)
    const topics = normaliseTopics(digest?.topics)
    const work = normaliseWork(digest?.work)
    if (!gist && !topics.length && !work.length) return null
    const turns = Number(digest?.turns)
    return {
      session,
      at,
      turns: Number.isFinite(turns) && turns > 0 ? Math.floor(turns) : 0,
      topics,
      gist,
      work,
    }
  }

  save() {
    if (!this.store?.enabled()) return false
    const owners = {}
    for (const [ownerId, digests] of this.owners) {
      if (digests.length) owners[ownerId] = digests
    }
    return this.store.save({ owners })
  }

  // 세션 기록: 동일한 sessionId가 중복될 경우 추가가 아닌 덮어쓰기를 수행합니다. 한 세션에는 하나의 요약만 있어야 하므로, 재연결로 인한 두 번째 호출이
  // 목록을 채우지 않도록 합니다.
  record({ ownerId, sessionId, topics, gist, turns, work } = {}) {
    this.load()
    const safeOwnerId = String(ownerId || '')
    const digest = this.sanitise({
      session: sessionId,
      at: this.now(),
      topics,
      gist,
      turns,
      work,
    })
    if (!safeOwnerId || !digest) return null
    if (containsSensitiveContent(digest.gist)) return null

    const digests = this.owners.get(safeOwnerId) || []
    const existing = digests.findIndex(item => item.session === digest.session)
    if (existing >= 0) digests[existing] = digest
    else digests.push(digest)

    digests.sort((left, right) => right.at - left.at)
    this.owners.set(safeOwnerId, digests.slice(0, this.maxPerOwner))
    this.prune()
    this.save()
    return digest
  }

  prune() {
    const cutoff = this.now() - this.retentionMs
    for (const [ownerId, digests] of this.owners) {
      const fresh = digests.filter(digest => digest.at >= cutoff)
      if (fresh.length) this.owners.set(ownerId, fresh)
      else this.owners.delete(ownerId)
    }
    if (this.owners.size <= MAX_OWNERS) return
    // owner가 설정된 최대 수를 초과할 경우, 가장 오랫동안 새 세션이 없었던 항목들을 제거합니다.
    const ranked = [...this.owners.entries()]
      .sort((left, right) => (right[1][0]?.at || 0) - (left[1][0]?.at || 0))
    this.owners = new Map(ranked.slice(0, MAX_OWNERS))
  }

  has({ ownerId, sessionId } = {}) {
    this.load()
    const digests = this.owners.get(String(ownerId || '')) || []
    return digests.some(digest => digest.session === String(sessionId || ''))
  }

  // keyword가 비어 있으면 최근 몇 개의 결과를 반환하고, 그렇지 않으면 topics, gist 및 위임된 작업을 부분 문자열로 매칭합니다. topics를 매치한
  // 항목이 우선순위가 높습니다 — 사용자가 말한 단어가 더 가능성이 높은 주제 이름이기 때문입니다. work 내의 objective 또한 매칭에 참여해야 합니다:
  // 사용자가 "지난번 실행해달라고 한 압축 평가"라고 묻는 경우, 해당 단어는 topic에 추출되지 않았을 수 있지만 작업 목표에는 포함되어 있을 수 있습니다.
  search({ ownerId, keyword = '', limit = DEFAULT_LIMIT } = {}) {
    this.load()
    this.prune()
    const digests = this.owners.get(String(ownerId || '')) || []
    const size = Math.min(Math.max(Number(limit) || DEFAULT_LIMIT, 1), MAX_LIMIT)
    const needle = bare(keyword)
    if (!needle) return digests.slice(0, size)
    const scored = []
    for (const digest of digests) {
      const inTopics = digest.topics.some(topic => bare(topic).includes(needle))
      const inWork = digest.work.some(item => bare(item.objective).includes(needle))
      const inGist = bare(digest.gist).includes(needle)
      if (!inTopics && !inWork && !inGist) continue
      scored.push({ digest, rank: inTopics ? 0 : (inWork ? 1 : 2) })
    }
    return scored
      .sort((left, right) => (left.rank - right.rank) || (right.digest.at - left.digest.at))
      .slice(0, size)
      .map(item => item.digest)
  }

  count(ownerId) {
    this.load()
    return (this.owners.get(String(ownerId || '')) || []).length
  }

  health() {
    return {
      ...(this.store?.health() || { ok: true, persistenceEnabled: false, warning: null }),
      owners: this.owners.size,
    }
  }
}

export const SESSION_DIGEST_LIMITS = Object.freeze({
  MAX_TOPICS,
  MAX_TOPIC_CHARS,
  MAX_GIST_CHARS,
  MAX_WORK_ITEMS,
  MAX_WORK_OBJECTIVE_CHARS,
  MAX_SESSIONS_PER_OWNER,
  RETENTION_MS,
  DEFAULT_LIMIT,
  MAX_LIMIT,
})
