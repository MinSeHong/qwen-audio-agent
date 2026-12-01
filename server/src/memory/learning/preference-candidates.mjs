// 사용자 프로필 슬롯 풀: 자동 업데이트 메커니즘의 격리대.
//
// 왜 필요한가: 기존 추출기는 '추측 금지'라는 의도적인 하드 제약이 있다. 즉, 사용자가 명시적으로 말한 것만 기록한다. 이는 USER.md의 순수성을 보호하지만,
// 시스템이 스스로 학습할 수 없음을 의미한다. 사용자가 연속 10회 '짧게 해줘'를 요청해도, 11 번째가 여전히 길다면, 그가 '앞으로 모두 짧게 해줘'라고
// 명시하지 않는 한 해결되지 않는다.
//
// 스롯 풀의 역할은 [제약 조건을 완화하지 않는] 전제로 추론 능력을 확장하는 것입니다.
//   관찰 결과 슬롯에 기록됨 → 주입되지 않음, 효과가 없음 → 충분한 수량 축적 후 USER.md로 승급
//
// 왜 '슬롯'이 아니라 '후보 개수 + 세 개의 문'인가:
//   이전 버전은 OpenClaw Dreaming의 6개 신호 가중치와 3 개의 문 (threshold)을 기반으로 구현되었으나, OpenClaw의 후보
//   강도는 '검색된 횟수' (recall store)에서 유래하며, 프론트엔드 기억은 전량 주입됩니다.
//   검색을 하지 않는 경우, 이 신호는 구조상 존재하지 않습니다. 검색 관련 신호를 제거한 나머지 네 항목 중,
//   recency는 '세션 종료 후 즉시 스캔'이 항상 1 이므로 실제로는 세 가지 항목만 유효하며, 여기에 더하여
//   자유 텍스트 trait의 해시 병합은 동의어 표현을 전혀 병합하지 못함 ("간결하게"와 "중요한 점만 말해").
//   각각 count=1로 설정된 세 개의 문은 하나도 통과할 수 없으며, 이는 OpenClaw #64068의 침묵하는 제로 승진과 관련이 있습니다.
//   동형이다.
//   LangMem의 프로파일 형식으로 변경: 필드 고정, 단일 슬롯 인플레이스, 매번 현재 값을 함께 처리
//   모델에게 일관성 판단을 맡깁니다. 단일 슬롯은 교차 표현 병합이 필요하지 않으므로, 자유 텍스트가 다시 사용 가능해집니다.
//   평가와 기준도 존재할 필요가 없게 됩니다.
//
// 정확성은 문턱에서 비롯되지 않는다. 음성 제품은 UI 확인이 없으므로, 정확성은 '보존적 기록 + 음성으로 쉽게 수정 가능 + 감사 흔적 남기기'에서 온다. 이는
// 추출기 시작부터 명시한 입장이다. 본 모듈은 '사용자가 볼 수 있고, 취소할 수 있는' 부분만 유지한다: 증거 흔적 남기기, 블랙리스트, 목록화 가능.
//
// 개인정보 보호 제약: evidence는 사용자의 원문 단편을 저장하므로, 제한을 두지 않으면 간접적인 전사 보관으로 축적되어 '전체 전사를 영구 저장하지 않는'
// 원칙과 모순이 됩니다. 따라서 evidence는 최대 3 개로 제한하며, 각 항목은 50 자 이하여야 합니다. 확인 횟수는 계속 누적되지만 원문은 더 이상 저장되지
// 않으며, 증거의 강도에는 영향을 미치지 않습니다.

const MAX_EVIDENCE_ITEMS = 3
const MAX_EVIDENCE_CHARS = 50
// 판단 기준이 원래 말보다 길다: 이 기준은 '왜 이 결론을 내렸는지'를 설명해야 하며, 사용자가 나중에 '당신이 왜 선생님이라고 확신하는지' 물을 때 유일하게
// 대답할 수 있는 근거가 된다.
const MAX_BASIS_CHARS = 80
const MAX_VALUE_CHARS = 120
const MAX_LIST_ITEMS = 6

// 적용 조건: ≥2회 이상, ≥2 개의 세션 간격 확인. 알려진 제한 사항: 데스크톱 환경에서 사용자가 하루에 최대 5 회의 세션을 열 수 있으므로, '≥2개
// 세션'이 반드시 '시간적으로 안정적'을 의미하지는 않음. 두 필드 모두 오류가 발생하면 취소 가능하므로 추가적인 최소 시간 간격 제약은 적용하지 않음.
const CONFIRM_TARGET = 2
const SESSION_TARGET = 2

// 증거 유효기간: 직업 자체는 안정적이지만, '6개월 전 한 번만 관찰됨'과 같은 잔류 증거는 계속 유효하게 기다려서 채워지는 방식으로는 안 됩니다. 그렇지 않으면
// 사용자가 직장을 옮긴 뒤 우연히 다시 매칭되면 구식 값이 적용될 수 있습니다. 기한 초과 시에는 확인 횟수만 0으로 초기화하고, 값 자체는 diagnose를 위해
// 그대로 유지합니다.
const STALE_MS = 90 * 24 * 60 * 60_000

const STATES = new Set(['tentative', 'active', 'rejected'])

// 필드 정의. kind=slot이면 서로 배타적인 단일 값을 제자리에서 갱신하고, kind=list이면 여러 값을 함께 보관하며 각각 횟수를 센다. values가
// 비어 있지 않으면 열거형이다. 가능한 값이 정해져 있고 이를 뒷받침하는 데이터가 있을 때만 열거형으로 정의하여 문자열 일치로 판정한다. 다른 필드는 자유 텍스트로
// 두고 단일 슬롯을 갱신해 별도 정규화를 피한다.
export const PROFILE_FIELDS = Object.freeze({
  occupation: Object.freeze({ kind: 'slot', values: null }),
  response_style: Object.freeze({ kind: 'slot', values: null }),
  response_length: Object.freeze({
    kind: 'slot',
    values: Object.freeze(['brief', 'normal', 'detailed']),
  }),
  special_skills: Object.freeze({
    kind: 'list',
    values: null,
    max: MAX_LIST_ITEMS,
  }),
})

// USER.md에 나열된 열거형 필드 설명은 모델이 생성하지 않고 사전 정의된 표에서 가져옵니다. 모델이 생성하면 같은 값이라도 매번 다른 문장으로 표현되어 사용자가
// 시스템이 여러 가지 규칙을 학습한 것으로 오해할 수 있기 때문입니다.
const ENUM_LABELS = Object.freeze({
  response_length: Object.freeze({
    brief: '回答简短，直接说要点',
    normal: '回答长度适中',
    detailed: '回答详细，展开说明',
  }),
})

// 자유 텍스트 필드의 값은 그 자체로 가독성이 있으며, 단지 어떤 것인지 설명하는 접두사만 있으면 됩니다.
const FIELD_PREFIX = Object.freeze({
  occupation: '职业',
  response_style: '表达风格',
  special_skills: '熟悉的领域或技术',
})

export function renderLabel(field, value) {
  const enumerated = ENUM_LABELS[field]?.[value]
  if (enumerated) return enumerated
  const prefix = FIELD_PREFIX[field]
  return prefix ? `${prefix}：${value}` : String(value || '')
}

// 관찰 영역 내 특정 행이 동일한 단일 슬롯 필드에 속하는지 판단합니다.
//
// 단일 슬롯 필드는 상호 배타적입니다: '답변 간결'을 승진하려면 기존 '답변 상세'를 반드시 삭제해야 합니다. 그렇지 않으면 관찰 영역에 서로 다른 선호도가 두
// 개나 존재하게 되어 모델이 무작정 추측할 수밖에 없습니다. 관찰 영역은 사람이 읽는 순수 텍스트 목록으로 필드 마커가 없으므로, label의 고정된 형태를
// 역추적합니다: 열거형 필드의 label 값은 유한하므로 전체 비교가 가능하며, 자유 텍스트 필드의 label은 고정 접두사를 갖기 때문에 접두사만 비교하면 됩니다.
// 다중 값 필드(list)는 본래 공존이 허용되므로 대체 대상에서 제외됩니다.
export function isSameFieldLabel(field, line) {
  const definition = PROFILE_FIELDS[field]
  if (!definition || definition.kind === 'list') return false
  const text = String(line || '').trim()
  if (!text) return false
  const enumerated = ENUM_LABELS[field]
  if (enumerated) return Object.values(enumerated).includes(text)
  const prefix = FIELD_PREFIX[field]
  return Boolean(prefix) && text.startsWith(`${prefix}：`)
}

function clean(value, maxChars) {
  return [...String(value || '').replace(/\s+/g, ' ').trim()]
    .slice(0, maxChars)
    .join('')
}

// 열거형 필드는 사전에 정의된 값만 허용합니다. 관찰자가 사전에 정의되지 않은 값을 제공하면 분류가 실패한 것으로 간주하며, 오염된 값이 슬롯에 들어가는 것보다 이번
// 관찰을 포기하는 것이 좋습니다.
function normaliseValue(field, value) {
  const definition = PROFILE_FIELDS[field]
  if (!definition) return null
  const safe = clean(value, MAX_VALUE_CHARS)
  if (!safe) return null
  if (!definition.values) return safe
  const lowered = safe.toLocaleLowerCase()
  return definition.values.includes(lowered) ? lowered : null
}

function slotKey(field, value) {
  return PROFILE_FIELDS[field]?.kind === 'list' ? `${field}::${value}` : field
}

// 승진 자격 여부 판단. 누락된 항목을 반환하며, diagnose와 승진기는 동일한 판정 로직을 공유합니다. sessionCount는 sessions 라고 하지 않은
// 이유: 판정 결과가 슬롯 스냅샷에 전개·병합되는데, 해당 슬롯의 sessions 배열과 같은 이름이 되면 숫자로 조용히 덮어써지므로.
export function evaluateSlot(slot) {
  const confirm = slot?.confirm || 0
  const sessionCount = slot?.sessions?.length || 0
  const missing = []
  if (confirm < CONFIRM_TARGET) missing.push('confirm')
  if (sessionCount < SESSION_TARGET) missing.push('sessions')
  return {
    confirm,
    confirmTarget: CONFIRM_TARGET,
    sessionCount,
    sessionTarget: SESSION_TARGET,
    missing,
    ready: missing.length === 0,
  }
}

// 단일 슬롯 역직렬화. 파일이 수동으로 편집되었을 수 있으므로 각 필드를 검증하고 일관성을 확보해야 합니다. 유효하지 않은 데이터는 전체를 버리고, 오염된 데이터를
// 판단 과정에 포함시키지 않습니다.
function restoreSlot(raw) {
  if (!raw || typeof raw !== 'object') return null
  const field = String(raw.field || '')
  if (!PROFILE_FIELDS[field]) return null
  const value = normaliseValue(field, raw.value)
  if (!value) return null
  const state = STATES.has(raw.state) ? raw.state : 'tentative'
  const sessions = Array.isArray(raw.sessions)
    ? [...new Set(raw.sessions.map(String).filter(Boolean))]
    : []
  const evidence = (Array.isArray(raw.evidence) ? raw.evidence : [])
    .map(item => ({
      sessionId: String(item?.sessionId || ''),
      quote: clean(item?.quote, MAX_EVIDENCE_CHARS),
      // "basis" 필드는 나중에 추가된 것으로, 초기에 디스크에 기록된 증거에는 이 필드가 없습니다. 빈 문자열을 제공하여 유효하지 않다고 판단하는 대신, 이미 누적된
      // 확인 정보를 모두 무효화하지 않도록 합니다.
      basis: clean(item?.basis, MAX_BASIS_CHARS),
    }))
    .filter(item => item.quote)
    .slice(-MAX_EVIDENCE_ITEMS)
  const lastAt = Number(raw.lastAt) || 0
  return {
    key: slotKey(field, value),
    field,
    value,
    confirm: Math.max(1, Math.trunc(Number(raw.confirm) || 1)),
    sessions,
    firstAt: Number(raw.firstAt) || lastAt,
    lastAt,
    evidence,
    state,
    ...(raw.resolvedAt ? { resolvedAt: Number(raw.resolvedAt) } : {}),
  }
}

export class PreferenceCandidatePool {
  constructor({
    now = () => Date.now(),
    confirmTarget = CONFIRM_TARGET,
    sessionTarget = SESSION_TARGET,
    staleMs = STALE_MS,
    // 선택적 주입: 프로세스 재시작 후에도 증거를 계속 축적할 수 있습니다. 전달하지 않으면 순수 메모리 모드에서 실행됩니다(테스트 및 데스크톱 디버깅에 편리함).
    store = null,
  } = {}) {
    this.now = now
    this.targets = { confirmTarget, sessionTarget }
    this.staleMs = staleMs
    this.store = store
    // ownerId → Map<slotKey, slot>
    this.owners = new Map()
    // ownerId → Set<slotKey>: 사용자가 거부한 항목은 더 이상 승진되지 않음
    this.blocklist = new Map()
    // Runtime-only versions: do not change the persisted candidate format.
    this.slotVersions = new WeakMap()
    this.snapshots = new WeakMap()
    if (store) this.reload()
  }

  // 디스크에서 메모리 풀을 덮어씁니다. 상위 계층은 다른 게이트웨이에 의해 파일이 변경된 후 이를 적극적으로 호출할 수 있습니다.
  reload() {
    if (!this.store) return
    const snapshot = this.store.load()
    this.owners = new Map()
    this.blocklist = new Map()
    if (!snapshot) return
    for (const [ownerId, slots] of Object.entries(snapshot.owners || {})) {
      if (!Array.isArray(slots)) continue
      const bucket = new Map()
      for (const raw of slots) {
        const restored = restoreSlot(raw)
        if (restored) bucket.set(restored.key, restored)
      }
      if (bucket.size) this.owners.set(String(ownerId), bucket)
    }
    for (const [ownerId, keys] of Object.entries(snapshot.blocklist || {})) {
      if (!Array.isArray(keys) || !keys.length) continue
      this.blocklist.set(String(ownerId), new Set(keys.map(String)))
    }
  }

  serialise() {
    const owners = {}
    for (const [ownerId, bucket] of this.owners) {
      if (!bucket.size) continue
      owners[ownerId] = [...bucket.values()].map(slot => ({
        field: slot.field,
        value: slot.value,
        confirm: slot.confirm,
        sessions: [...slot.sessions],
        firstAt: slot.firstAt,
        lastAt: slot.lastAt,
        evidence: slot.evidence.map(item => ({ ...item })),
        state: slot.state,
        resolvedAt: slot.resolvedAt || null,
      }))
    }
    const blocklist = {}
    for (const [ownerId, keys] of this.blocklist) {
      if (!keys.size) continue
      blocklist[ownerId] = [...keys]
    }
    return { owners, blocklist }
  }

  persist() {
    if (!this.store) return
    this.store.save(this.serialise())
  }

  bucket(ownerId) {
    const key = String(ownerId || '')
    if (!this.owners.has(key)) this.owners.set(key, new Map())
    return this.owners.get(key)
  }

  // 해당 슬롯이 사용자에게 거부되었는지 여부입니다.
  //
  // 두 종류의 필드에서 거부가 적용되는 범위가 달라서 기록의 세분도도 다르다.
  //   단일 필드 → 필드 레벨. 사용자가 '답변이 짧게'를 삭제한 것은 '내 답변 길이를 추측하지 마라'라는 의미입니다.
  //              대신 '상세 수정'을 쓰지 마세요; 며칠 뒤 반대 항목을 추가하면 더 귀찮아질 테니까요.
  //   다중 값 필드 → 취값 레벨. 'AEC'가 다른 스킬을 함께 차단하지 않도록 삭제합니다. 이 차이는 slotKey가 자연스럽게 제공합니다: 단일 슬롯의 키는 필드
  // 이름이며, 다중 값의 키에는 취값이 포함됩니다.
  blocked(ownerId, field, value) {
    const normalised = normaliseValue(field, value)
    if (!normalised) return false
    return Boolean(
      this.blocklist.get(String(ownerId || ''))?.has(slotKey(field, normalised)),
    )
  }

  // 하나의 이미지 신호를 관찰합니다.
  //
  // relation이 관찰과 슬롯 현재값 간의 관계를 설명하며, 이는 관찰자 (LLM)가 제공합니다.
  //   same       동일한 값을 가져옴 → 확인 횟수 +1
  //   refine은 같은 사실을 더 구체화하는 경우다. 예를 들어 교사를 국어 교사로 바꿀 때 기존 값을 제자리에서 교체하고 확인 횟수는 유지한다.
  //   현재 값과 충돌하는 경우, 해당 값을 직접 대체하고 확인 횟수를 0으로 초기화하여 다시 누적합니다. 매개변수가 전달되지 않으면 '값이 같으면 동일, 다르면
  // 충돌'이라는 보수적인 처리 방식을 따릅니다.
  observe({
    ownerId,
    sessionId,
    field,
    value,
    quote = '',
    basis = '',
    relation = null,
  }) {
    const definition = PROFILE_FIELDS[field]
    if (!definition || !String(ownerId || '')) return null
    const safeValue = normaliseValue(field, value)
    if (!safeValue) return null
    if (this.blocked(ownerId, field, safeValue)) return null

    const bucket = this.bucket(ownerId)
    const at = this.now()
    // 단일 필드는 필드명으로 현재 값을 찾으며, 다중 값 필드는 해당 값으로 자신의 레코드를 찾습니다.
    const existing = definition.kind === 'list'
      ? bucket.get(slotKey(field, safeValue))
      : bucket.get(field)

    if (!existing) {
      if (definition.kind === 'list') this.enforceListCap(bucket, field)
      const created = {
        key: slotKey(field, safeValue),
        field,
        value: safeValue,
        confirm: 1,
        sessions: sessionId ? [String(sessionId)] : [],
        firstAt: at,
        lastAt: at,
        evidence: quote
          ? [{
              sessionId: String(sessionId || ''),
              quote: clean(quote, MAX_EVIDENCE_CHARS),
              basis: clean(basis, MAX_BASIS_CHARS),
            }]
          : [],
        state: 'tentative',
      }
      bucket.set(created.key, created)
      this.persist()
      return created
    }

    // 사용자가 반박한 슬롯은 새로운 증거를 더 이상 수락하지 않습니다.
    if (existing.state === 'rejected') return null

    // 증거 초과: 확인 횟수가 0으로 되돌아갈 때 다시 시작하여, 오래된 관측이 이후의 우연한 신호로 채워지는 것을 방지합니다.
    if (at - existing.lastAt > this.staleMs) {
      existing.confirm = 0
      existing.sessions = []
      existing.evidence = []
    }

    const link = relation || (existing.value === safeValue ? 'same' : 'contradict')
    if (link === 'contradict') {
      existing.value = safeValue
      existing.key = slotKey(field, safeValue)
      existing.confirm = 1
      existing.sessions = sessionId ? [String(sessionId)] : []
      existing.evidence = []
      existing.firstAt = at
      // 모순은 재시작과 같으며, 이미 적용된 값은 다시 확인 상태로 되돌아갑니다.
      existing.state = 'tentative'
    } else {
      // same와 refine는 모두 같은 일을 다시 확인하는 것이며, refine는 값을 더 정확하게 작성합니다.
      if (link === 'refine') {
        existing.value = safeValue
        existing.key = slotKey(field, safeValue)
      }
      existing.confirm += 1
      if (sessionId && !existing.sessions.includes(String(sessionId))) {
        existing.sessions.push(String(sessionId))
      }
    }
    existing.lastAt = at
    this.slotVersions.set(existing, (this.slotVersions.get(existing) || 0) + 1)
    if (quote) {
      existing.evidence.push({
        sessionId: String(sessionId || ''),
        quote: clean(quote, MAX_EVIDENCE_CHARS),
        basis: clean(basis, MAX_BASIS_CHARS),
      })
      // 최근 N 개의 원문만 유지하며, 확인 횟수와 증거 강도는 그대로 유지합니다.
      if (existing.evidence.length > MAX_EVIDENCE_ITEMS) {
        existing.evidence = existing.evidence.slice(-MAX_EVIDENCE_ITEMS)
      }
    }
    // 단일 필드의 키가 refine/contradict로 변경될 수 있으므로, 다시 위치를 매핑합니다.
    if (!bucket.has(existing.key)) {
      for (const [key, slot] of bucket) {
        if (slot === existing) bucket.delete(key)
      }
      bucket.set(existing.key, existing)
    }
    this.persist()
    return existing
  }

  // 다중 값 필드가 한도를 초과할 때 가장 약한 항목을 제거합니다: 먼저 확인 횟수를 보고, 그다음 마지막 활성 시간을 봅니다. FIFO를 사용하지 않습니다 — 그렇게
  // 하면 반복적으로 확인된 핵심 항목이 제거되고, 우연히 한 번만 언급된 항목이 남게 됩니다.
  enforceListCap(bucket, field) {
    const definition = PROFILE_FIELDS[field]
    const cap = definition?.max || MAX_LIST_ITEMS
    const items = [...bucket.values()].filter(slot => slot.field === field)
    if (items.length < cap) return
    items.sort((left, right) => (
      (left.confirm - right.confirm) || (left.lastAt - right.lastAt)
    ))
    const drop = items.length - cap + 1
    for (const slot of items.slice(0, drop)) bucket.delete(slot.key)
  }

  list(ownerId, { state = null, field = null } = {}) {
    return [...this.bucket(ownerId).values()]
      .filter(slot => (!state || slot.state === state))
      .filter(slot => (!field || slot.field === field))
      .map(slot => {
        const snapshot = {
          ...slot,
          sessions: [...slot.sessions],
          evidence: slot.evidence.map(item => ({ ...item })),
          label: renderLabel(slot.field, slot.value),
          ...evaluateSlot(slot),
        }
        this.snapshots.set(snapshot, { slot, version: this.slotVersions.get(slot) })
        return snapshot
      })
      .sort((left, right) => (
        (right.confirm - left.confirm) || (right.lastAt - left.lastAt)
      ))
  }

  // 확인을 위한 충분한 슬롯을 모은다. 승급 스캔의 입력이다.
  promotable(ownerId) {
    return this.list(ownerId, { state: 'tentative' })
      .filter(slot => slot.ready && !this.blocked(ownerId, slot.field, slot.value))
  }

  isCurrent(ownerId, snapshot) {
    const expected = this.snapshots.get(snapshot)
    return Boolean(expected
      && this.owners.get(String(ownerId || ''))?.get(snapshot.key) === expected.slot
      && this.slotVersions.get(expected.slot) === expected.version)
  }

  markPromoted(ownerId, candidate) {
    const key = typeof candidate === 'string' ? candidate : candidate?.key
    if (typeof candidate !== 'string' && !this.isCurrent(ownerId, candidate)) return null
    const slot = this.bucket(ownerId).get(key)
    if (!slot) return null
    slot.state = 'active'
    slot.resolvedAt = this.now()
    this.slotVersions.set(slot, (this.slotVersions.get(slot) || 0) + 1)
    this.persist()
    return slot
  }

  // 수동으로 메모리를 수정한 후, 수정 전 아직 유효하지 않은 증거를 버립니다. 이는 부결이 아니며, 이후의 새로운 대화에서는 다시 학습할 수 있습니다.
  discardPending(ownerId) {
    const ownerKey = String(ownerId || '')
    const bucket = this.owners.get(ownerKey)
    if (!bucket) return 0
    let discarded = 0
    for (const [key, slot] of bucket) {
      if (slot.state !== 'tentative') continue
      bucket.delete(key)
      discarded += 1
    }
    if (discarded) {
      if (!bucket.size) this.owners.delete(ownerKey)
      this.persist()
    }
    return discarded
  }

  // 사용자가 거부: 상태를 rejected로 설정하고 블랙리스트에 추가하여 이후 자동 승급이 더 이상 수행되지 않도록 합니다.
  reject({ ownerId, field = '', value = '', key = '' }) {
    const bucket = this.bucket(ownerId)
    const normalised = normaliseValue(field, value)
    const target = key || (normalised ? slotKey(field, normalised) : '')
    if (!target) return null
    const slot = bucket.get(target)
    const ownerKey = String(ownerId || '')
    if (!this.blocklist.has(ownerKey)) this.blocklist.set(ownerKey, new Set())
    this.blocklist.get(ownerKey).add(target)
    if (slot) {
      slot.state = 'rejected'
      slot.resolvedAt = this.now()
      this.slotVersions.set(slot, (this.slotVersions.get(slot) || 0) + 1)
      // 거절하면 원래 문구를 유지할 필요가 없다.
      slot.evidence = []
    }
    this.persist()
    return slot
  }

  stats(ownerId) {
    const counts = { tentative: 0, active: 0, rejected: 0 }
    for (const slot of this.bucket(ownerId).values()) {
      counts[slot.state] = (counts[slot.state] || 0) + 1
    }
    return {
      ...counts,
      blocked: this.blocklist.get(String(ownerId || ''))?.size || 0,
    }
  }

  // 가시성 엔트리를 위한 단계별 보고: 현재 어느 단계까지 진행되었는지, 아직 부족한 것이 무엇인지.
  //
  // OpenClaw #64068에서 얻은 교훈: 제로 승급이 수주 동안 침묵하며 발견되지할 수 있다. cron은 정상 실행되고, 소요 시간은 몇 밀리초이며, 로그에는
  // 이상 징후가 없다. 다만 후보 강도가 영원히 부족할 뿐이다. 이 엔트리가 없으면 '사용자가 실제로 안정적인 선호도를 갖지 못함'과 '관찰 링크가 고장남'을 구분할
  // 수 없다.
  diagnose(ownerId) {
    const fields = {}
    for (const field of Object.keys(PROFILE_FIELDS)) {
      const slots = this.list(ownerId, { field })
      fields[field] = slots.length
        ? slots.map(slot => ({
            value: slot.value,
            label: slot.label,
            state: slot.state,
            confirm: slot.confirm,
            confirmTarget: slot.confirmTarget,
            sessions: slot.sessionCount,
            sessionTarget: slot.sessionTarget,
            missing: slot.missing,
            ready: slot.ready,
            lastAt: slot.lastAt,
          }))
        : null
    }
    const observed = this.list(ownerId)
    return {
      fields,
      // 관찰되지 않은 필드: 전체가 null 이라면 프로듀서가 아예 연결되지 않았을 가능성이 있습니다.
      neverObserved: Object.keys(PROFILE_FIELDS)
        .filter(field => fields[field] === null),
      ready: observed.filter(slot => slot.ready && slot.state === 'tentative').length,
      ...this.stats(ownerId),
    }
  }

  health() {
    return {
      ok: this.store ? this.store.health().ok : true,
      persistenceConfigured: Boolean(this.store?.configured()),
      persistenceEnabled: Boolean(this.store?.enabled()),
      warning: this.store?.health().warning || null,
      owners: this.owners.size,
    }
  }
}

export const CANDIDATE_DEFAULTS = {
  CONFIRM_TARGET,
  SESSION_TARGET,
  STALE_MS,
  MAX_EVIDENCE_ITEMS,
  MAX_EVIDENCE_CHARS,
  MAX_LIST_ITEMS,
  PROFILE_FIELDS,
}
