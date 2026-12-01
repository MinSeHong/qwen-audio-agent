import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PreferenceCandidateStore } from '../src/memory/learning/preference-candidate-store.mjs'
import {
  CANDIDATE_DEFAULTS,
  PROFILE_FIELDS,
  PreferenceCandidatePool,
  evaluateSlot,
  isSameFieldLabel,
  renderLabel,
} from '../src/memory/learning/preference-candidates.mjs'

const DAY = 24 * 60 * 60_000

function build({ startAt = Date.parse('2026-08-01T09:00:00Z') } = {}) {
  let clock = startAt
  const pool = new PreferenceCandidatePool({ now: () => clock })
  return {
    pool,
    advance(ms) { clock += ms },
    at() { return clock },
  }
}

test('records a first observation as tentative and not yet promotable', () => {
  const { pool } = build()
  const slot = pool.observe({
    ownerId: 'u1',
    sessionId: 's1',
    field: 'response_length',
    value: 'brief',
    quote: '你说简短点',
  })
  assert.equal(slot.field, 'response_length')
  assert.equal(slot.value, 'brief')
  assert.equal(slot.confirm, 1)
  assert.equal(slot.state, 'tentative')
  assert.equal(pool.promotable('u1').length, 0)
})

test('confirms across sessions until the slot is promotable', () => {
  const { pool } = build()
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'response_length', value: 'brief' })
  // 같은 세션에서 한 번 더 말하면 확인 횟수만 늘고 세션 수는 그대로다.
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'response_length', value: 'brief' })
  let [slot] = pool.list('u1')
  assert.equal(slot.confirm, 2)
  assert.deepEqual(slot.sessions, ['s1'])
  assert.deepEqual(slot.missing, ['sessions'])
  assert.equal(pool.promotable('u1').length, 0)

  // 다른 세션에서 한 번 더 확인해야 조건을 충족한다.
  pool.observe({ ownerId: 'u1', sessionId: 's2', field: 'response_length', value: 'brief' })
  ;[slot] = pool.list('u1')
  assert.equal(slot.confirm, 3)
  assert.deepEqual(slot.sessions, ['s1', 's2'])
  assert.deepEqual(slot.missing, [])
  assert.equal(pool.promotable('u1').length, 1)
})

// 열거형 필드는 정해진 값만 허용한다. 관찰기가 목록 밖의 값을 내놓으면 분류에 실패한 것이므로 해당 관찰을 버린다.
test('rejects an out-of-vocabulary value for an enumerated field', () => {
  const { pool } = build()
  assert.equal(
    pool.observe({
      ownerId: 'u1',
      sessionId: 's1',
      field: 'response_length',
      value: '短一点吧',
    }),
    null,
  )
  assert.equal(pool.list('u1').length, 0)
})

test('normalises enumerated values case-insensitively', () => {
  const { pool } = build()
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'response_length', value: 'BRIEF' })
  pool.observe({ ownerId: 'u1', sessionId: 's2', field: 'response_length', value: ' brief ' })
  const [slot] = pool.list('u1')
  assert.equal(slot.value, 'brief')
  assert.equal(slot.confirm, 2)
})

// 자유 입력 필드는 하나의 슬롯에서 바로 갱신하므로, 다른 표현을 병합하기 위한 정규화가 필요 없다.
test('accepts free-text values for open-ended fields', () => {
  const { pool } = build()
  const slot = pool.observe({
    ownerId: 'u1',
    sessionId: 's1',
    field: 'occupation',
    value: '中学语文老师',
  })
  assert.equal(slot.value, '中学语文老师')
})

// ‘교사’에서 ‘국어 교사’로 구체화해도 같은 직업이다. 설명이 자세해질 때마다 처음부터 확인 횟수를 쌓으면 영영 반영되지 않으므로 기존 횟수를 유지한다.
test('refine replaces the value in place and keeps the confirm count', () => {
  const { pool } = build()
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'occupation', value: '老师' })
  pool.observe({
    ownerId: 'u1',
    sessionId: 's2',
    field: 'occupation',
    value: '中学语文老师',
    relation: 'refine',
  })
  const slots = pool.list('u1')
  assert.equal(slots.length, 1, '精化不能产生第二个槽位')
  assert.equal(slots[0].value, '中学语文老师')
  assert.equal(slots[0].confirm, 2)
  assert.deepEqual(slots[0].sessions, ['s1', 's2'])
  assert.equal(pool.promotable('u1').length, 1)
})

test('contradiction replaces the value and restarts the confirm count', () => {
  const { pool } = build()
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'occupation', value: '老师' })
  pool.observe({ ownerId: 'u1', sessionId: 's2', field: 'occupation', value: '老师' })
  assert.equal(pool.promotable('u1').length, 1)

  pool.observe({
    ownerId: 'u1',
    sessionId: 's3',
    field: 'occupation',
    value: '算法工程师',
    relation: 'contradict',
  })
  const slots = pool.list('u1')
  assert.equal(slots.length, 1)
  assert.equal(slots[0].value, '算法工程师')
  assert.equal(slots[0].confirm, 1)
  assert.deepEqual(slots[0].sessions, ['s3'])
  assert.equal(pool.promotable('u1').length, 0)
})

// 관찰기가 relation을 생략하면 보수적으로 처리한다. 값이 같으면 확인으로, 다르면 모순으로 본다.
test('infers the relation from the value when none is supplied', () => {
  const { pool } = build()
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'occupation', value: '老师' })
  pool.observe({ ownerId: 'u1', sessionId: 's2', field: 'occupation', value: '医生' })
  const [slot] = pool.list('u1')
  assert.equal(slot.value, '医生')
  assert.equal(slot.confirm, 1, '未声明关系的不同取值按矛盾处理')
})

test('an already active slot returns to tentative after a contradiction', () => {
  const { pool } = build()
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'occupation', value: '老师' })
  pool.observe({ ownerId: 'u1', sessionId: 's2', field: 'occupation', value: '老师' })
  const [ready] = pool.promotable('u1')
  pool.markPromoted('u1', ready.key)
  assert.equal(pool.list('u1', { state: 'active' }).length, 1)

  pool.observe({ ownerId: 'u1', sessionId: 's3', field: 'occupation', value: '医生' })
  assert.equal(pool.list('u1', { state: 'active' }).length, 0)
  assert.equal(pool.list('u1', { state: 'tentative' }).length, 1)
})

test('list fields keep multiple values side by side', () => {
  const { pool } = build()
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'special_skills', value: 'AEC 回声消除' })
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'special_skills', value: 'SDK 接入' })
  const skills = pool.list('u1', { field: 'special_skills' })
  assert.equal(skills.length, 2)
  assert.deepEqual(
    skills.map(slot => slot.value).sort(),
    ['AEC 回声消除', 'SDK 接入'],
  )
})

// FIFO는 반복 확인된 핵심 항목을 제외하고 우연히 한 번 언급된 항목만 남기므로, 강도 기준으로 제거합니다.
test('evicts the weakest skill rather than the oldest one', () => {
  const { pool, advance } = build()
  // 가장 먼저 진입한 AEC가 두 번 확인됨
  pool.observe({ ownerId: 'u1', sessionId: 's0', field: 'special_skills', value: 'AEC' })
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'special_skills', value: 'AEC' })
  advance(DAY)
  for (const value of ['SDK', '前端', '运维', '测试', '算法']) {
    pool.observe({ ownerId: 'u1', sessionId: 's2', field: 'special_skills', value })
  }
  assert.equal(pool.list('u1', { field: 'special_skills' }).length, CANDIDATE_DEFAULTS.MAX_LIST_ITEMS)

  advance(DAY)
  pool.observe({ ownerId: 'u1', sessionId: 's3', field: 'special_skills', value: '新技能' })
  const values = pool.list('u1', { field: 'special_skills' }).map(slot => slot.value)
  assert.equal(values.length, CANDIDATE_DEFAULTS.MAX_LIST_ITEMS)
  assert.equal(values.includes('AEC'), true, '确认两次的技能不能因为最早就被淘汰')
  assert.equal(values.includes('新技能'), true)
  assert.equal(values.includes('SDK'), false, '最弱且最旧的那条才该被淘汰')
})

test('a rejected slot goes on the blocklist and stops accepting evidence', () => {
  const { pool } = build()
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'response_length', value: 'brief' })
  pool.reject({ ownerId: 'u1', field: 'response_length', value: 'brief' })

  assert.equal(pool.blocked('u1', 'response_length', 'brief'), true)
  assert.equal(
    pool.observe({ ownerId: 'u1', sessionId: 's2', field: 'response_length', value: 'brief' }),
    null,
  )
  assert.equal(pool.promotable('u1').length, 0)
  // 단일 필드의 부정 (negation)은 필드 레벨의 것입니다: 사용자가 '답변이 간결하다'를 지운다는 것은 '내 답변 길이를 추측하지 마라'라는 뜻이지, '상세하게
  // 추측하라'는 뜻이 아닙니다. 다중 값 필드는 취사선택 레벨입니다. 다음 예제를 참조하세요.
  assert.equal(
    pool.observe({
      ownerId: 'u1',
      sessionId: 's2',
      field: 'response_length',
      value: 'detailed',
    }),
    null,
  )
})

test('rejecting one skill leaves the other skills alone', () => {
  const { pool } = build()
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'special_skills', value: 'AEC' })
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'special_skills', value: 'SDK' })
  pool.reject({ ownerId: 'u1', field: 'special_skills', value: 'AEC' })

  assert.equal(pool.blocked('u1', 'special_skills', 'AEC'), true)
  assert.equal(pool.blocked('u1', 'special_skills', 'SDK'), false)
  assert.equal(pool.list('u1', { state: 'tentative' }).length, 1)
})

test('discardPending persists only pending evidence removal and preserves other owners and resolved slots', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'qwaudio-discard-pending-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const filePath = join(directory, 'candidates.json')
  const pool = new PreferenceCandidatePool({ store: new PreferenceCandidateStore({ filePath }) })
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'occupation', value: '老师' })
  pool.markPromoted('u1', 'occupation')
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'special_skills', value: 'AEC' })
  pool.reject({ ownerId: 'u1', field: 'special_skills', value: 'AEC' })
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'response_length', value: 'brief', quote: '简短点' })
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'special_skills', value: 'SDK' })
  pool.observe({ ownerId: 'u2', sessionId: 's1', field: 'response_length', value: 'brief' })
  const active = pool.list('u1', { state: 'active' })
  const rejected = pool.list('u1', { state: 'rejected' })
  const otherOwner = pool.list('u2')
  const blocklist = pool.serialise().blocklist

  assert.equal(pool.discardPending('u1'), 2)
  pool.reload()
  const restarted = new PreferenceCandidatePool({ store: new PreferenceCandidateStore({ filePath }) })
  for (const restored of [pool, restarted]) {
    assert.deepEqual(restored.list('u1', { state: 'tentative' }), [])
    assert.deepEqual(restored.list('u1', { state: 'active' }), active)
    assert.deepEqual(restored.list('u1', { state: 'rejected' }), rejected)
    assert.deepEqual(restored.list('u2'), otherOwner)
    assert.deepEqual(restored.serialise().blocklist, blocklist)
    assert.equal(restored.blocked('u1', 'response_length', 'brief'), false)
  }

  const fresh = restarted.observe({ ownerId: 'u1', sessionId: 's2', field: 'response_length', value: 'brief', quote: '说重点' })
  assert.equal(fresh.confirm, 1)
  assert.deepEqual(fresh.sessions, ['s2'])
  assert.deepEqual(fresh.evidence.map(item => item.quote), ['说重点'])
  assert.equal(restarted.promotable('u1').length, 0)
  restarted.observe({ ownerId: 'u1', sessionId: 's3', field: 'response_length', value: 'brief' })
  assert.equal(restarted.promotable('u1').length, 1, 'new evidence can qualify again without pre-edit confirmations')
})

test('discardPending persists only when it removes evidence and does not create missing owners', (t) => {
  const { pool } = build()
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'occupation', value: '老师' })
  const persist = t.mock.method(pool, 'persist')
  assert.equal(pool.discardPending('missing'), 0)
  assert.equal(pool.owners.has('missing'), false)
  assert.equal(persist.mock.callCount(), 0)
  assert.equal(pool.discardPending('u1'), 1)
  assert.equal(persist.mock.callCount(), 1)
  assert.equal(pool.owners.has('u1'), false)
  assert.equal(pool.discardPending('u1'), 0)
  assert.equal(persist.mock.callCount(), 1)

  pool.observe({ ownerId: 'u1', sessionId: 's2', field: 'occupation', value: '老师' })
  pool.markPromoted('u1', 'occupation')
  const callsBeforeNoop = persist.mock.callCount()
  assert.equal(pool.discardPending('u1'), 0)
  assert.equal(persist.mock.callCount(), callsBeforeNoop)
})

test('caps evidence at three quotes of fifty characters', () => {
  const { pool } = build()
  for (let index = 0; index < 5; index += 1) {
    pool.observe({
      ownerId: 'u1',
      sessionId: `s${index}`,
      field: 'response_length',
      value: 'brief',
      quote: `第${index}次原话`.repeat(30),
    })
  }
  const [slot] = pool.list('u1')
  assert.equal(slot.evidence.length, CANDIDATE_DEFAULTS.MAX_EVIDENCE_ITEMS)
  for (const item of slot.evidence) {
    assert.equal([...item.quote].length <= CANDIDATE_DEFAULTS.MAX_EVIDENCE_CHARS, true)
  }
})

test('stale evidence resets the confirm count instead of promoting an outdated value', () => {
  const { pool, advance } = build()
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'occupation', value: '老师' })
  advance(CANDIDATE_DEFAULTS.STALE_MS + DAY)
  pool.observe({ ownerId: 'u1', sessionId: 's2', field: 'occupation', value: '老师' })

  const [slot] = pool.list('u1')
  assert.equal(slot.confirm, 1)
  assert.deepEqual(slot.sessions, ['s2'])
  assert.equal(pool.promotable('u1').length, 0)
})

test('ignores unknown fields, blank values and blank owners', () => {
  const { pool } = build()
  assert.equal(pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'nope', value: 'x' }), null)
  assert.equal(pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'occupation', value: '  ' }), null)
  assert.equal(pool.observe({ ownerId: '', sessionId: 's1', field: 'occupation', value: '老师' }), null)
  assert.equal(pool.list('u1').length, 0)
})

// OpenClaw #64068의 제로 승급이 침묵하며 수 주 동안 지속될 수 있습니다: cron은 정상적으로 실행되고 로그에는 이상 징후가 없으나, 후보 강도는
// 영원히 부족합니다. diagnose가 '사용자가 실제로 안정적인 선호도가 없다'와 '링크가 고장났다'를 구분할 수 있어야 합니다.
test('diagnose reports per-field progress and never-observed fields', () => {
  const { pool } = build()
  const empty = pool.diagnose('u1')
  assert.deepEqual(
    empty.neverObserved.sort(),
    Object.keys(PROFILE_FIELDS).sort(),
    '生产者没接上时所有字段都应报告为从未观察',
  )
  assert.equal(empty.ready, 0)

  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'occupation', value: '老师' })
  const partial = pool.diagnose('u1')
  assert.equal(partial.fields.occupation.length, 1)
  assert.equal(partial.fields.occupation[0].confirm, 1)
  assert.equal(partial.fields.occupation[0].confirmTarget, CANDIDATE_DEFAULTS.CONFIRM_TARGET)
  assert.equal(partial.fields.occupation[0].sessions, 1)
  assert.deepEqual(partial.fields.occupation[0].missing, ['confirm', 'sessions'])
  assert.equal(partial.fields.occupation[0].ready, false)
  assert.equal(partial.fields.response_length, null)
  assert.equal(partial.neverObserved.includes('occupation'), false)

  pool.observe({ ownerId: 'u1', sessionId: 's2', field: 'occupation', value: '老师' })
  const done = pool.diagnose('u1')
  assert.deepEqual(done.fields.occupation[0].missing, [])
  assert.equal(done.fields.occupation[0].ready, true)
  assert.equal(done.ready, 1)
  assert.equal(done.tentative, 1)
})

test('stats counts slots by state', () => {
  const { pool } = build()
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'occupation', value: '老师' })
  pool.observe({ ownerId: 'u1', sessionId: 's2', field: 'occupation', value: '老师' })
  const [ready] = pool.promotable('u1')
  pool.markPromoted('u1', ready.key)
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'special_skills', value: 'AEC' })
  pool.reject({ ownerId: 'u1', field: 'special_skills', value: 'AEC' })

  const stats = pool.stats('u1')
  assert.equal(stats.active, 1)
  assert.equal(stats.rejected, 1)
  assert.equal(stats.blocked, 1)
})

// 열거형 필드의 문구는 대응표에서 가져온다. 모델이 같은 값을 매번 다르게 표현해 사용자가 여러 항목을 학습한 것으로 오해하는 일을 막는다.
test('renderLabel looks up enumerated wording and prefixes free text', () => {
  assert.equal(renderLabel('response_length', 'brief'), '回答简短，直接说要点')
  assert.equal(renderLabel('response_length', 'detailed'), '回答详细，展开说明')
  assert.equal(renderLabel('occupation', '中学语文老师'), '职业：中学语文老师')
  assert.equal(renderLabel('special_skills', 'AEC'), '熟悉的领域或技术：AEC')
})

test('isSameFieldLabel identifies the mutually exclusive rows of one slot field', () => {
  // 열거형 필드: 모든 취사의 표현이 동일한 필드로 간주됩니다.
  assert.equal(isSameFieldLabel('response_length', '回答简短，直接说要点'), true)
  assert.equal(isSameFieldLabel('response_length', '回答详细，展开说明'), true)
  assert.equal(isSameFieldLabel('response_length', '职业：老师'), false)
  // 자유 텍스트 단일 슬롯: 접두어보다
  assert.equal(isSameFieldLabel('occupation', '职业：中学语文老师'), true)
  assert.equal(isSameFieldLabel('occupation', '职业：算法工程师'), true)
  assert.equal(isSameFieldLabel('occupation', '回答简短，直接说要点'), false)
  // 다중값 필드는 본래 공존이 허용되므로 치환에는 참여하지 않습니다.
  assert.equal(isSameFieldLabel('special_skills', '熟悉的领域或技术：AEC'), false)
})

test('evaluateSlot exposes which gate is missing', () => {
  assert.deepEqual(
    evaluateSlot({ confirm: 1, sessions: ['s1'] }).missing,
    ['confirm', 'sessions'],
  )
  assert.deepEqual(evaluateSlot({ confirm: 2, sessions: ['s1'] }).missing, ['sessions'])
  assert.deepEqual(evaluateSlot({ confirm: 2, sessions: ['s1', 's2'] }).missing, [])
  assert.equal(evaluateSlot({ confirm: 2, sessions: ['s1', 's2'] }).ready, true)
  assert.equal(evaluateSlot({ confirm: 2, sessions: ['s1', 's2'] }).sessionCount, 2)
})
