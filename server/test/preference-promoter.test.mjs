import assert from 'node:assert/strict'
import test from 'node:test'
import {
  PreferenceCandidatePool,
  renderLabel,
} from '../src/memory/learning/preference-candidates.mjs'
import {
  PROMOTER_MARKERS,
  PreferencePromoter,
  splitObservedSection,
} from '../src/memory/learning/preference-promoter.mjs'

// memoryService 대역은 후보를 정식 반영하는 데 필요한 list와 apply만 구현한다.
function memoryStub(initial = '') {
  return {
    content: initial,
    applied: [],
    list(_ownerId, { scope } = {}) {
      if (scope && scope !== 'user') return []
      if (!this.content) return []
      return [{ scope: 'user', content: this.content, revision: 'rev1' }]
    },
    apply(_ownerId, changes) {
      this.applied.push(changes)
      const change = changes[0]
      if (change.edits?.length) this.content = change.edits[0].new_text
      else if (change.append) this.content = change.append
      return { changed: 1 }
    },
  }
}

function harness({ initial = '', auditRecords = [] } = {}) {
  let clock = Date.parse('2026-08-01T09:00:00Z')
  const pool = new PreferenceCandidatePool({ now: () => clock })
  const memory = memoryStub(initial)
  const promoter = new PreferencePromoter({
    memoryService: memory,
    candidatePool: pool,
    audit: { record(entry) { auditRecords.push(entry) } },
    logger: { warn() {} },
    now: () => clock,
  })
  return {
    pool,
    memory,
    promoter,
    auditRecords,
    advance(ms) { clock += ms },
  }
}

// s0와 s1 세션을 번갈아 가며 confirm회 확인해 반영 조건을 충족시킨다. 후보가 여러 개일 때는 confirm을 조절해 확인 횟수 내림차순으로 처리되는
// 순서를 고정한다.
function qualify(pool, { field, value, confirm = 2 } = {}) {
  for (let index = 0; index < confirm; index += 1) {
    pool.observe({
      ownerId: 'u1',
      sessionId: `s${index % 2}`,
      field,
      value,
      quote: `第${index}次`,
    })
  }
}

const skill = value => renderLabel('special_skills', value)

test('parses an empty document as having no observed section', () => {
  const parsed = splitObservedSection('')
  assert.deepEqual(parsed, { before: '', items: [], after: '' })
})

test('round-trips the observed section', () => {
  const content = [
    '# USER',
    '',
    '## 用户明确要求',
    '- 回答用中文',
    '',
    PROMOTER_MARKERS.OBSERVED_HEADING,
    PROMOTER_MARKERS.OBSERVED_NOTICE,
    '- 职业：中学语文老师',
    '- 回答简短，直接说要点',
  ].join('\n')
  const { before, items, after } = splitObservedSection(content)
  assert.match(before, /用户明确要求/)
  assert.match(before, /回答用中文/)
  assert.deepEqual(items, ['职业：中学语文老师', '回答简短，直接说要点'])
  assert.equal(after, '')
})

test('writes a qualified slot into the observed section only', async () => {
  const { pool, memory, promoter } = harness({
    initial: '# USER\n\n## 用户明确要求\n- 回答用中文\n',
  })
  qualify(pool, { field: 'occupation', value: '中学语文老师' })

  const promoted = await promoter.run({ ownerId: 'u1' })
  assert.equal(promoted.length, 1)
  // 사용자가 명시한 선호도 영역은 한 글자도 바뀌지 않아야 한다.
  assert.match(memory.content, /## 用户明确要求\n- 回答用中文/)
  // 새 내용은 관찰 영역에만 추가하며 어떤 선호도를 우선하는지 명시한다.
  assert.match(memory.content, /## 观察推断/)
  assert.match(memory.content, /权威低于上方用户明确要求/)
  assert.match(memory.content, /- 职业：中学语文老师/)
  // 관찰 영역은 명시적 선호도 영역 다음에 와야 한다.
  assert.equal(
    memory.content.indexOf('## 用户明确要求') < memory.content.indexOf('## 观察推断'),
    true,
  )
})

test('never rewrites the explicit section even when it contradicts the observation', async () => {
  const explicit = '# USER\n\n## 用户明确要求\n- 回答要详细一点\n'
  const { pool, memory, promoter } = harness({ initial: explicit })
  qualify(pool, { field: 'response_length', value: 'brief' })

  await promoter.run({ ownerId: 'u1' })
  // 사용자가 직접 밝힌 ‘자세히’라는 선호도가 원문 그대로 유지되는지를 검증한다.
  assert.match(memory.content, /- 回答要详细一点/)
  // 관찰 결과는 기존 내용 아래에 별도로 기록한다.
  assert.match(memory.content, /- 回答简短，直接说要点/)
})

// 값 하나만 허용하는 필드에 ‘짧게’와 ‘자세히’가 함께 있으면 모델이 어느 쪽을 따를지 알 수 없다. 새 값을 반영할 때 관찰 영역에서 같은 필드의 기존 행도 제거한다.
test('replaces the previous row of the same slot field', async () => {
  const { pool, memory, promoter } = harness({ initial: '# USER\n' })
  qualify(pool, { field: 'response_length', value: 'detailed' })
  await promoter.run({ ownerId: 'u1' })
  assert.match(memory.content, /- 回答详细，展开说明/)

  // 사용자가 마음을 바꿔 같은 필드에 다른 값을 제시하면, 새 값을 뒷받침할 근거를 다시 쌓는다.
  pool.observe({
    ownerId: 'u1',
    sessionId: 's5',
    field: 'response_length',
    value: 'brief',
    relation: 'contradict',
  })
  pool.observe({
    ownerId: 'u1',
    sessionId: 's6',
    field: 'response_length',
    value: 'brief',
  })
  await promoter.run({ ownerId: 'u1' })

  const { items } = splitObservedSection(memory.content)
  assert.deepEqual(items, ['回答简短，直接说要点'], '旧取值必须被替换而不是并存')
})

// 여러 값을 허용하는 필드는 값들이 공존할 수 있으므로 기존 값을 교체하지 않는다.
test('keeps multiple skills side by side in the observed section', async () => {
  const { pool, memory, promoter } = harness({ initial: '# USER\n' })
  qualify(pool, { field: 'special_skills', value: 'AEC 回声消除', confirm: 3 })
  qualify(pool, { field: 'special_skills', value: 'SDK 接入', confirm: 2 })
  await promoter.run({ ownerId: 'u1' })

  const { items } = splitObservedSection(memory.content)
  assert.equal(items.length, 2)
  assert.equal(items.includes(skill('AEC 回声消除')), true)
  assert.equal(items.includes(skill('SDK 接入')), true)
})

test('does nothing when no slot has enough confirmation', async () => {
  const { pool, memory, promoter } = harness({ initial: '# USER\n' })
  pool.observe({ ownerId: 'u1', sessionId: 's1', field: 'occupation', value: '偶尔提过' })
  assert.deepEqual(await promoter.run({ ownerId: 'u1' }), [])
  assert.equal(memory.applied.length, 0)
})

test('marks slots promoted so a second run is a no-op', async () => {
  const { pool, memory, promoter } = harness({ initial: '# USER\n' })
  qualify(pool, { field: 'occupation', value: '算法工程师' })

  assert.equal((await promoter.run({ ownerId: 'u1' })).length, 1)
  const writes = memory.applied.length
  assert.deepEqual(await promoter.run({ ownerId: 'u1' }), [])
  assert.equal(memory.applied.length, writes)
})

test('skips a slot the explicit section already covers', async () => {
  const auditRecords = []
  const { pool, memory, promoter } = harness({
    initial: '# USER\n\n## 用户明确要求\n- 回答简短，直接说要点\n',
    auditRecords,
  })
  qualify(pool, { field: 'response_length', value: 'brief' })

  assert.deepEqual(await promoter.run({ ownerId: 'u1' }), [])
  assert.equal(memory.applied.length, 0)
  assert.equal(
    auditRecords.some(entry => entry.reason === 'already_explicit'),
    true,
  )
  // 사용자가 명시한 선호도가 이미 적용된 후보도 처리 완료로 표시해, 검사할 때마다 같은 판단을 반복하지 않도록 한다.
  assert.equal(pool.promotable('u1').length, 0)
})

test('does not duplicate a row already present in the observed section', async () => {
  const { pool, memory, promoter } = harness({
    initial: [
      '# USER',
      '',
      PROMOTER_MARKERS.OBSERVED_HEADING,
      PROMOTER_MARKERS.OBSERVED_NOTICE,
      '- 回答简短，直接说要点',
    ].join('\n'),
  })
  qualify(pool, { field: 'response_length', value: 'brief' })

  assert.deepEqual(await promoter.run({ ownerId: 'u1' }), [])
  assert.equal(memory.applied.length, 0)
  const { items } = splitObservedSection(memory.content)
  assert.deepEqual(items, ['回答简短，直接说要点'])
})

test('caps how many slots are promoted in a single run', async () => {
  const { pool, promoter } = harness({ initial: '# USER\n' })
  for (const [index, value] of ['一', '二', '三', '四', '五'].entries()) {
    qualify(pool, { field: 'special_skills', value, confirm: 6 - index })
  }
  const promoted = await promoter.run({ ownerId: 'u1' })
  assert.equal(promoted.length, 3) // maxPerRun
  assert.equal(pool.promotable('u1').length, 2)
})

test('bounds the observed section, dropping the oldest entries', async () => {
  const { pool, memory } = harness({ initial: '# USER\n' })
  const promoter = new PreferencePromoter({
    memoryService: memory,
    candidatePool: pool,
    logger: { warn() {} },
    maxObservedItems: 4,
    maxPerRun: 2,
  })
  // confirm을 A > B > C > D > E > F 순으로 설정해 대기열에서 꺼내는 순서를 일정하게 유지한다.
  for (const [index, value] of ['A', 'B', 'C', 'D', 'E', 'F'].entries()) {
    qualify(pool, { field: 'special_skills', value, confirm: 7 - index })
  }
  for (let round = 0; round < 3; round += 1) await promoter.run({ ownerId: 'u1' })

  const { items } = splitObservedSection(memory.content)
  assert.equal(items.length, 4)
  // 한 번에 두 항목씩 반영하며 새 항목은 맨 앞에 넣는다. 세 번 실행하면 마지막에 반영한 E와 F가 앞에 오고, 가장 먼저 반영한 A와 B는 보관 한도를 넘어 제외된다.
  assert.deepEqual(items, [skill('E'), skill('F'), skill('C'), skill('D')])
  assert.equal(items.includes(skill('A')), false)
})

test('records the confirmation detail so a promotion can be explained', async () => {
  const auditRecords = []
  const { pool, promoter } = harness({ initial: '# USER\n', auditRecords })
  qualify(pool, { field: 'occupation', value: '中学语文老师', confirm: 3 })
  await promoter.run({ ownerId: 'u1' })

  const entry = auditRecords.find(item => item.reason === 'promoted')
  assert.ok(entry)
  assert.equal(entry.scope, 'user')
  assert.equal(entry.detail.field, 'occupation')
  assert.equal(entry.detail.value, '中学语文老师')
  assert.equal(entry.detail.label, '职业：中学语文老师')
  assert.equal(entry.detail.confirm, 3)
  assert.equal(entry.detail.sessions, 2)
})

test('rejecting removes the row from the document and blocklists it', async () => {
  const { pool, memory, promoter } = harness({ initial: '# USER\n' })
  qualify(pool, { field: 'response_length', value: 'brief' })
  await promoter.run({ ownerId: 'u1' })
  assert.match(memory.content, /- 回答简短，直接说要点/)

  assert.equal(
    await promoter.reject({ ownerId: 'u1', field: 'response_length', value: 'brief' }),
    true,
  )
  assert.doesNotMatch(memory.content, /- 回答简短，直接说要点/)
  assert.equal(pool.blocked('u1', 'response_length', 'brief'), true)

  // 근거가 더 쌓이더라도 다시 나타나지 않아야 한다.
  qualify(pool, { field: 'response_length', value: 'brief' })
  assert.deepEqual(await promoter.run({ ownerId: 'u1' }), [])
})

// 관리 화면에서 사용자가 보는 것은 한 줄의 텍스트이므로 요청에 field와 value가 함께 전달된다는 보장은 없다.
test('rejecting by the displayed label resolves back to the slot', async () => {
  const { pool, memory, promoter } = harness({ initial: '# USER\n' })
  qualify(pool, { field: 'occupation', value: '算法工程师' })
  await promoter.run({ ownerId: 'u1' })

  assert.equal(
    await promoter.reject({ ownerId: 'u1', label: '职业：算法工程师' }),
    true,
  )
  assert.doesNotMatch(memory.content, /职业：算法工程师/)
  assert.equal(pool.blocked('u1', 'occupation', '算法工程师'), true)
})

test('rejecting an unknown row is a no-op on the document', async () => {
  const { memory, promoter } = harness({ initial: '# USER\n' })
  assert.equal(await promoter.reject({ ownerId: 'u1', label: '不存在的偏好' }), false)
  assert.equal(memory.applied.length, 0)
})

test('lists observed rows with confirmation detail and a reject key', async () => {
  const { pool, promoter } = harness({ initial: '# USER\n' })
  qualify(pool, { field: 'occupation', value: '中学语文老师', confirm: 3 })
  await promoter.run({ ownerId: 'u1' })

  const listed = promoter.listObserved('u1')
  assert.equal(listed.length, 1)
  assert.equal(listed[0].label, '职业：中学语文老师')
  assert.equal(listed[0].field, 'occupation')
  assert.equal(listed[0].value, '中学语文老师')
  assert.equal(listed[0].confirm, 3)
  assert.equal(listed[0].sessions, 2)
  assert.ok(listed[0].key, '界面需要 key 才能稳定地回传否决')
})

test('stays disabled and silent without its dependencies', async () => {
  const promoter = new PreferencePromoter({})
  assert.equal(promoter.enabled(), false)
  assert.deepEqual(await promoter.run({ ownerId: 'u1' }), [])
  assert.equal(await promoter.reject({ ownerId: 'u1', label: 'x' }), false)
  assert.deepEqual(promoter.listObserved('u1'), [])
})

test('never throws when the memory service fails', async () => {
  const auditRecords = []
  const clock = Date.parse('2026-08-01T09:00:00Z')
  const pool = new PreferenceCandidatePool({ now: () => clock })
  const promoter = new PreferencePromoter({
    memoryService: {
      list() { return [{ scope: 'user', content: '# USER', revision: 'r' }] },
      apply() { throw new Error('document changed') },
    },
    candidatePool: pool,
    audit: { record(entry) { auditRecords.push(entry) } },
    logger: { warn() {} },
    now: () => clock,
  })
  qualify(pool, { field: 'occupation', value: '中学语文老师' })

  assert.deepEqual(await promoter.run({ ownerId: 'u1' }), [])
  assert.equal(auditRecords.some(entry => entry.op === 'error'), true)
  // 실패한 후보는 남겨 두어 다음에 다시 시도할 수 있어야 한다.
  assert.equal(pool.promotable('u1').length, 1)
})

// MemoryProvider의 apply()는 Promise를 반환할 수 있으며 원격 제공자는 비동기로 동작한다. 위의 memoryStub은 동기식이라, 결과를
// 기다리지 않고 후보를 처리 완료로 표시해도 문제가 드러나지 않았다. 기존 테스트 1,555개가 모두 통과해도 놓쳤던 이유다.
function asyncMemoryStub({ initial = '', fail = false } = {}) {
  const base = memoryStub(initial)
  return {
    ...base,
    list: base.list,
    async apply(ownerId, changes) {
      // 원격 호출처럼 쓰기가 실제로 다음 마이크로태스크에서 완료되도록 한다.
      await Promise.resolve()
      if (fail) throw new Error('remote provider unavailable')
      return base.apply.call(this, ownerId, changes)
    },
  }
}

function asyncHarness({ initial = '', fail = false, auditRecords = [] } = {}) {
  let clock = Date.parse('2026-08-01T09:00:00Z')
  const pool = new PreferenceCandidatePool({ now: () => clock })
  const memory = asyncMemoryStub({ initial, fail })
  const promoter = new PreferencePromoter({
    memoryService: memory,
    candidatePool: pool,
    audit: { record(entry) { auditRecords.push(entry) } },
    logger: { warn() {} },
    now: () => clock,
  })
  return { pool, memory, promoter, auditRecords }
}

test('promotes through an async provider and only then consumes the candidate', async () => {
  const { pool, memory, promoter } = asyncHarness({ initial: '# USER\n' })
  qualify(pool, { field: 'occupation', value: '算法工程师' })

  const promoted = await promoter.run({ ownerId: 'u1' })
  assert.equal(promoted.length, 1)
  assert.match(memory.content, /算法工程师/, '异步 provider 的写入必须落地')
  // 이미 처리한 후보이므로 다시 실행해도 중복으로 기록하지 않는다.
  const writes = memory.applied.length
  assert.deepEqual(await promoter.run({ ownerId: 'u1' }), [])
  assert.equal(memory.applied.length, writes)
})

test('keeps the candidate for retry when an async provider write fails', async () => {
  // 리뷰에서 발견한 데이터 유실 경로다. apply()를 기다리지 않으면 Promise가 실패하기 전에 markPromoted가 후보를 처리 완료로 표시한다. 그러면
  // 적어도 두 세션에 걸쳐 쌓은 근거를 잃고 재시도도 할 수 없다.
  const auditRecords = []
  const { pool, promoter } = asyncHarness({ initial: '# USER\n', fail: true, auditRecords })
  qualify(pool, { field: 'occupation', value: '算法工程师' })
  const before = pool.promotable('u1').length
  assert.equal(before, 1)

  // run()은 예외를 외부로 내보내지 않는다. 이 함수를 호출하는 세션 종료 훅은 비동기 예외를 잡을 수 없다.
  const promoted = await promoter.run({ ownerId: 'u1' })
  assert.deepEqual(promoted, [], '写入失败不该报告成功')

  // 후보는 그대로 남아 있어야 다음 세션이 끝날 때 다시 시도할 수 있다.
  assert.equal(
    pool.promotable('u1').length,
    before,
    '写入失败必须保留候选供重试，否则证据永久丢失',
  )
  const failure = auditRecords.find(entry => entry.op === 'error')
  assert.ok(failure, '失败要留审计')
  assert.match(failure.error, /remote provider unavailable/)
})
