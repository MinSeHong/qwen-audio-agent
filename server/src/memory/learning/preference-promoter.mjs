// 선호 승진기: 후보 풀에서 세 번째 문까지 통과한 관찰 결과를 USER.md에 기록합니다.
//
// 두 가지 규율이 그 형태를 결정합니다:
//
// 1) 물리 파티션으로, 절대 오버레이가 발생하지 않습니다.
//    USER.md를 명시적으로 두 부분으로 나누어:
//      ## 사용자가 명시적으로 요청함 ← 사용자의 명시적 언급만 작성 가능, 승진 메커니즘 [읽기 전용/쓰기 불가]
//      ## 관찰 추론 ← 승급된 유일한 쓰기 대상
//    ChatGPT의 내부 동작 분석에서 드러난 계층 간 혼입 문제를 방지한다. 시스템이 추론한 내용을
//    명시적 요청 영역에 넣으면 사용자가 직접 말한 사항과 시스템의 추측을 구분할 수 없다.
//
// 2) 사용자가 명시한 요청을 항상 우선하고 원문은 수정하지 않는다.
//    충돌 시 덮어쓰지 않고 명시된 항목을 삭제하지 않음. OpenAI 커뮤니티가 ChatGPT 에게 한 원문 항의는
//    「Saved Memories should remain available, editable, and prioritized over
//    "any automatically generated summary" — 추론이 명시적 설명을 덮어쓰는 것은 제품 사고입니다.
//
// 적용 시점: 현재 세션을 새로고침하지 않고 작성하면 (updateSession 호출 안 함), 다음 새 세션에 자동으로 포함됩니다. 이는 사용자 경험 선택(사용자가
// 방금 한 말은 이미 컨텍스트에 있으므로)이자 프론트엔드 캐싱의 필수 요구사항입니다. occupation과 같이 엔드투엔드 오디오 모델의 전사 경향에 영향을 미치는
// 필드의 경우 이 점은 강제적입니다: instructions는 오디오가 들어오기 전에 설정되어야 하며, 세션 중간에 변경해도 이미 전사된 오디오에는 효과가 없습니다.

import { isSameFieldLabel, renderLabel } from './preference-candidates.mjs'

const EXPLICIT_HEADING = '## 用户明确要求'
const OBSERVED_HEADING = '## 观察推断'

// 모델이 두 문장 간의 관계를 스스로 추론하도록 의존하지 않고, 우선순위를 프롬프트에서 명시적으로 보이게 하는 관찰 영역에 주입되는 한 줄의 선언입니다.
const OBSERVED_NOTICE = '<!-- 以下为系统观察推断，权威低于上方用户明确要求；如与其冲突，以上方为准 -->'

const MAX_OBSERVED_ITEMS = 12
const MAX_PROMOTIONS_PER_RUN = 3

function bulletOf(trait) {
  return `- ${String(trait || '').trim()}`
}

// 문서의 관찰 영역을 찾아 { before, items, after }를 반환한다. 관찰 영역이 없으면 items는 비어 있고 after는 빈 문자열이다.
export function splitObservedSection(content) {
  const text = String(content || '')
  const index = text.indexOf(OBSERVED_HEADING)
  if (index < 0) return { before: text.trimEnd(), items: [], after: '' }
  const before = text.slice(0, index).trimEnd()
  const rest = text.slice(index + OBSERVED_HEADING.length)
  // 관찰 영역은 다음 2 차 제목까지 연장됩니다.
  const nextHeading = rest.search(/\n## /)
  const body = nextHeading < 0 ? rest : rest.slice(0, nextHeading)
  const after = nextHeading < 0 ? '' : rest.slice(nextHeading).trimEnd()
  const items = body
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('- '))
    .map(line => line.slice(2).trim())
    .filter(Boolean)
  return { before, items, after }
}

export function renderObservedSection(items) {
  if (!items.length) return ''
  return [
    OBSERVED_HEADING,
    OBSERVED_NOTICE,
    ...items.map(bulletOf),
  ].join('\n')
}

export class PreferencePromoter {
  constructor({
    memoryService,
    candidatePool,
    withOwnerWrite = (_ownerId, write) => write(),
    audit = null,
    logger = console,
    now = () => Date.now(),
    maxObservedItems = MAX_OBSERVED_ITEMS,
    maxPerRun = MAX_PROMOTIONS_PER_RUN,
  } = {}) {
    this.memoryService = memoryService
    this.candidatePool = candidatePool
    this.withOwnerWrite = withOwnerWrite
    this.audit = audit
    this.logger = logger
    this.now = now
    this.maxObservedItems = maxObservedItems
    this.maxPerRun = maxPerRun
  }

  enabled() {
    return Boolean(this.memoryService && this.candidatePool)
  }

  currentUserDocument(ownerId) {
    const documents = this.memoryService.list(ownerId, { scope: 'user' })
    return documents[0] || null
  }

  // 오프라인 스캔 진입점. 이번 승급 항목을 반환하여 감사 및 테스트를 용이하게 함.
  //
  // async 이다: MemoryProvider 프로토콜은 apply()가 Promise를 반환할 수 있게 하므로(원격 provider는 비동기이므로), 후보 차감은
  // 실제 성공할 때까지 기다려야 한다. 그렇지 않으면 작성 실패 시 후보가 이미 소비되어, 최소 두 회의 세션에 대한 증거는 영구적으로 손실되고 재시도도 불가능해진다.
  //
  // 오류를 외부로 던지지 않는다는 계약을 지킨다. 세션 종료 훅은 이 호출을 동기식 try/catch로 감싸므로, async 함수에서 reject하면 이 catch가
  // 처리하지 못한다. 로그에 남던 실패가 처리되지 않은 rejection이 된다.
  async run({ ownerId }) {
    if (!this.enabled()) return []
    const safeOwnerId = String(ownerId || '')
    if (!safeOwnerId) return []
    try {
      const promotable = this.candidatePool.promotable(safeOwnerId)
      if (!promotable.length) return []
      return await this.withOwnerWrite(safeOwnerId, () => this.promote(safeOwnerId, promotable))
    } catch (error) {
      this.audit?.record({
        op: 'error',
        ownerId: safeOwnerId,
        error: String(error?.message || error),
      })
      this.logger?.warn?.('memory.promote_failed', {
        error: String(error?.message || error),
      })
      return []
    }
  }

  async promote(ownerId, candidates = this.candidatePool.promotable(ownerId)) {
    // An explicit edit or fresh observation may replace a candidate while this
    // run waits behind another write. Never submit a superseded snapshot.
    const promotable = candidates.filter(slot => this.candidatePool.isCurrent(ownerId, slot))
    if (!promotable.length) return []

    const document = this.currentUserDocument(ownerId)
    const content = document?.content || ''
    const { before, items, after } = splitObservedSection(content)

    // 입력 전 재검증: 블랙리스트는 스캔 후 업데이트될 수 있으며, 명시된 영역에는 이미 동등한 표현이 존재할 수 있습니다. OpenClaw Deep 단계의 '입력 전
    // 프래그먼트를 다시 로드하여 오래되거나 삭제된 항목을 건너뛰기'와 대조합니다.
    const explicitText = before.toLocaleLowerCase()
    let kept = [...items]
    const accepted = []
    for (const slot of promotable) {
      if (accepted.length >= this.maxPerRun) break
      const label = slot.label.trim()
      const key = label.toLocaleLowerCase()
      if (kept.some(item => item.trim().toLocaleLowerCase() === key)) {
        this.candidatePool.markPromoted(ownerId, slot)
        continue
      }
      // 명시 영역에서 이미 동일한 내용을 표현했으므로, 관찰 영역에 중복 기록하지 않고 완료 상태로만 표시합니다.
      if (explicitText.includes(key)) {
        this.candidatePool.markPromoted(ownerId, slot)
        this.audit?.record({
          op: 'skip',
          ownerId,
          reason: 'already_explicit',
          scope: 'user',
        })
        continue
      }
      if (this.candidatePool.blocked(ownerId, slot.field, slot.value)) continue
      // 단일 슬롯 필드 상호 배제: '답변 간결'을 승급하는 동시에 기존 '답변 상세'를 제거해야 합니다. 그렇지 않으면 관찰 영역에 서로 다른 두 가지 선호도가 병존하여
      // 모델은 무작정 추측하게 됩니다.
      kept = kept.filter(item => !isSameFieldLabel(slot.field, item))
      accepted.push(slot)
    }
    if (!accepted.length) return []

    // 신규 승급 항목은 앞에 배치되며, 상한을 초과하면 뒤쪽(가장 오래된)에서 제거됩니다.
    const nextItems = [
      ...accepted.map(slot => slot.label.trim()),
      ...kept,
    ].slice(0, this.maxObservedItems)

    const sections = [before, renderObservedSection(nextItems), after]
      .filter(Boolean)
    const nextContent = `${sections.join('\n\n')}\n`

    // await 필수: apply()가 Promise를 반환할 수 있으므로, 작성 실패 시 markPromoted는 한 번도 실행되지 않고 후보가 풀에 남아 다음 세션
    // 종료 시 다시 시도합니다. 이는 '승급을 늦게 하더라도 증거는 잃지 말자'라는 원칙입니다. 발생한 오류는 run()에서 일괄로 감사 로그에 기록됩니다.
    await this.memoryService.apply(ownerId, [{
      document: 'user',
      edits: content
        ? [{ old_text: content.trimEnd(), new_text: nextContent.trimEnd() }]
        : [],
      append: content ? '' : nextContent.trimEnd(),
      expectedRevision: document?.revision || '',
    }])

    // 성공적으로 기록된 경우에만 회계 처리를 취소합니다. 순서를 반대로 하면 검토자가 지적한 데이터 손실 경로가 됩니다.
    for (const slot of accepted) {
      this.candidatePool.markPromoted(ownerId, slot)
      this.audit?.record({
        op: 'append',
        ownerId,
        scope: 'user',
        reason: 'promoted',
        // 기록을 확인하여 '왜 이 항목을 기억하는가'라는 질문에 답하기 위해
        detail: {
          field: slot.field,
          value: slot.value,
          label: slot.label,
          confirm: slot.confirm,
          sessions: slot.sessions.length,
        },
      })
    }
    return accepted
  }

  // 사용자가 관리 인터페이스나 음성에서 특정 관찰을 거부합니다: 관찰 영역에서 제거하고 블랙리스트로 추가합니다.
  //
  // 키를 우선으로 찾고, 그다음 필드와 값을 찾습니다. 인터페이스의 한 줄 텍스트만 가져올 때는 레이블을 통해 슬롯을 역참조합니다.
  //
  // async 이므로 run()과 같은 이유: apply()가 Promise를 반환할 수 있기 때문입니다. 여기서는 문서 먼저 삭제하고 그 다음에 블랙리스트에 추가하는
  // 순서를 의도적으로 선택했습니다. 반대로 하면 작성 실패 시 '후보로 블랙리스트에 추가되었으나 문서의 해당 줄은 여전히 존재'하는 상태가 남게 되는데, 사용자는
  // 삭제가 제대로 되지 않은 것으로 보아 다시 한 번 삭제할 것이고, 이때 재승급 경로가 스스로 막혀버리게 됩니다.
  async reject({ ownerId, key = '', field = '', value = '', label = '' }) {
    if (!this.enabled()) return false
    const safeOwnerId = String(ownerId || '')
    if (!safeOwnerId) return false

    let target = { key, field, value }
    let text = String(label || '').trim()
    if (!target.key && !(target.field && target.value)) {
      if (!text) return false
      const found = this.candidatePool
        .list(safeOwnerId)
        .find(slot => slot.label.trim().toLocaleLowerCase() === text.toLocaleLowerCase())
      if (found) target = { key: found.key, field: found.field, value: found.value }
    }
    if (!text && target.field && target.value) {
      text = renderLabel(target.field, target.value).trim()
    }
    if (!text) return false

    // 블랙리스트를 먼저 처리하고, 아래 '문서에 이 줄이 있는지' 체크의 영향을 받지 않도록 명시적으로 처리합니다: 사용자가 아직 승진되지 않은 후보(관찰 영역에 아예
    // 없는 경우)를 거부할 수 있으므로, 이때도 '앞으로 이 항목은 승진하지 않음'을 기억해야 합니다. 한때 이를 apply 이후로 옮기려 했으나, 이는
    // kept.length === items.length에서 조기 반환되어 블랙리스트 처리가 누락되는 기능 회귀를 유발합니다.
    this.candidatePool.reject({ ownerId: safeOwnerId, ...target })

    const document = this.currentUserDocument(safeOwnerId)
    const content = document?.content || ''
    const { before, items, after } = splitObservedSection(content)
    const needle = text.toLocaleLowerCase()
    const kept = items.filter(item => item.trim().toLocaleLowerCase() !== needle)
    if (kept.length === items.length) return false

    const sections = [before, renderObservedSection(kept), after].filter(Boolean)
    const nextContent = `${sections.join('\n\n')}\n`
    // await: apply()가 Promise를 반환할 수 있게 함. 작성 실패 시 여기에서 예외를 던져 호출자가 true를 받지 못하게 하고, 차단이 이미
    // 적용되었으며 멱등성이 보장되므로 — 사용자가 다시 클릭하면 apply가 재실행되어 이 경로를 통해 자동 복구됨.
    await this.memoryService.apply(safeOwnerId, [{
      document: 'user',
      edits: [{ old_text: content.trimEnd(), new_text: nextContent.trimEnd() }],
      expectedRevision: document?.revision || '',
    }])
    this.audit?.record({
      op: 'replace',
      ownerId: safeOwnerId,
      scope: 'user',
      reason: 'user_rejected',
    })
    return true
  }

  // 기억 관리 인터페이스에 사용: 관찰 영역은 항목을 한 줄씩 나열하고, 확인 세부 정보와 거부할 수 있는 위치 정보를 제공합니다. ChatGPT의 추론 계층이
  // 가시적이지 않고 삭제 불가능하다는 점은 가장 큰 비판 대상이며, 여기서는 반드시 가시적이고 삭제 가능해야 합니다.
  listObserved(ownerId) {
    if (!this.enabled()) return []
    const content = this.currentUserDocument(ownerId)?.content || ''
    const { items } = splitObservedSection(content)
    const bySlot = new Map(
      this.candidatePool.list(ownerId).map(slot => [
        slot.label.trim().toLocaleLowerCase(),
        slot,
      ]),
    )
    return items.map(label => {
      const slot = bySlot.get(label.trim().toLocaleLowerCase())
      return {
        label,
        field: slot?.field ?? null,
        value: slot?.value ?? null,
        // 인터페이스는 키를 통해 결과를 반환하여 텍스트 매칭에 의존하지 않도록 함.
        key: slot?.key ?? null,
        confirm: slot?.confirm ?? null,
        sessions: slot?.sessions?.length ?? null,
        promotedAt: slot?.resolvedAt ?? null,
      }
    })
  }
}

export const PROMOTER_MARKERS = {
  EXPLICIT_HEADING,
  OBSERVED_HEADING,
  OBSERVED_NOTICE,
}
