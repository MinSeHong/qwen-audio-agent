import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PreferenceCandidateStore } from '../src/memory/learning/preference-candidate-store.mjs'
import { PreferenceCandidatePool } from '../src/memory/learning/preference-candidates.mjs'

const DAY = 24 * 60 * 60_000

// managed-backend.test.mjs와 동일한 판정 기준: Windows는 ACL로 권한을 관리하므로 POSIX 모드 비트를 노출하지 않으며,
// chmod(0o600) 후 mode & 0o777이 여전히 0o666가 되므로 하드코딩된 어설션은 반드시 실패한다.
function assertPrivateMode(filePath) {
  if (process.platform !== 'win32') {
    assert.equal(statSync(filePath).mode & 0o777, 0o600)
  }
}

function scratch() {
  const directory = mkdtempSync(join(tmpdir(), 'qwaudio-candidates-'))
  return join(directory, 'candidates.json')
}

function build(filePath, { startAt = Date.parse('2026-08-01T09:00:00Z') } = {}) {
  let clock = startAt
  const warnings = []
  const store = new PreferenceCandidateStore({
    filePath,
    now: () => clock,
    onWarning: warning => warnings.push(warning),
  })
  const pool = new PreferenceCandidatePool({ store, now: () => clock })
  return {
    pool,
    store,
    warnings,
    advance(ms) { clock += ms },
    at() { return clock },
  }
}

// 적용 조건 충족: 2회 확인 및 2 개의 세션 간격
function qualify(pool, { field = 'response_length', value = 'brief' } = {}) {
  pool.observe({ ownerId: 'u1', sessionId: 's0', field, value, quote: '简短点' })
  pool.observe({ ownerId: 'u1', sessionId: 's1', field, value, quote: '别啰嗦' })
}

test('basis 一并穿越重启，否则重启后就答不出这条画像的来历', () => {
  // 과 로우판 누락 필드는 같은 종류의 오류입니다: 직렬화에는 포함되지 않지만 메커니즘은 정상적으로 작동하며, 판단 기준이 조용히 사라집니다. 사용자가 '너가 어떻게
  // 내가 선생인지 알았는지'라고 묻는 질문에 답할 수 없습니다.
  const filePath = scratch()
  const first = build(filePath)
  first.pool.observe({
    ownerId: 'u1',
    sessionId: 's0',
    field: 'occupation',
    value: '高中语文老师',
    quote: '我在市一中教高中语文',
    basis: '用户自述在中学教语文，属于职业陈述',
  })

  const second = build(filePath, { startAt: first.at() })
  const [restored] = second.pool.list('u1')
  assert.equal(restored.evidence[0].quote, '我在市一中教高中语文')
  assert.match(restored.evidence[0].basis, /职业陈述/)
})

test('早先落盘的证据没有 basis 时给空串，不作废已攒的确认', () => {
  // basis는 후방 추가된 필드입니다. 이 필드가 없는 기존 레코드를 무효로 하면 사용자가 몇 주 동안 쌓아온 확인 정보가 모두 초기화됩니다.
  const filePath = scratch()
  writeFileSync(filePath, JSON.stringify({
    version: 2,
    updatedAt: Date.parse('2026-08-01T09:00:00Z'),
    owners: {
      u1: [{
        key: 'occupation',
        field: 'occupation',
        value: '老师',
        confirm: 2,
        sessions: ['s0', 's1'],
        firstAt: Date.parse('2026-08-01T09:00:00Z'),
        lastAt: Date.parse('2026-08-01T09:00:00Z'),
        // 구형 형식: sessionId와 quote만 있음
        evidence: [{ sessionId: 's0', quote: '我教语文' }],
        state: 'tentative',
      }],
    },
  }))

  const { pool } = build(filePath)
  const [slot] = pool.list('u1')
  assert.ok(slot, '缺 basis 的旧记录必须照常读回来')
  assert.equal(slot.confirm, 2, '已攒的确认不得被作废')
  assert.equal(slot.evidence[0].basis, '')
  assert.equal(pool.promotable('u1').length, 1, '旧记录该晋升还是要晋升')
})

test('survives a restart so cross-session evidence keeps accumulating', () => {
  const filePath = scratch()

  // 첫 번째 프로세스: 세션이 하나뿐이며, 세션 간 항목이 아직 누락됨
  const first = build(filePath)
  first.pool.observe({
    ownerId: 'u1',
    sessionId: 's0',
    field: 'response_length',
    value: 'brief',
  })
  assert.equal(first.pool.promotable('u1').length, 0)

  // 프로세스 재시작: 동일한 파일을 읽으며 새로운 store와 pool을 생성합니다.
  const second = build(filePath, { startAt: first.at() })
  const [restored] = second.pool.list('u1')
  assert.ok(restored, '重启后槽位必须还在')
  assert.equal(restored.field, 'response_length')
  assert.equal(restored.value, 'brief')
  assert.equal(restored.confirm, 1)
  assert.deepEqual(restored.sessions, ['s0'])

  // 다음으로 2번째 세션에서 확인 — 이것이 바로 순수 메모리 구현이 결코 달성할 수 없는 부분입니다.
  second.pool.observe({
    ownerId: 'u1',
    sessionId: 's1',
    field: 'response_length',
    value: 'brief',
  })
  assert.equal(second.pool.promotable('u1').length, 1)
})

test('persists active state so a restart does not re-promote', () => {
  const filePath = scratch()
  const first = build(filePath)
  qualify(first.pool)
  const [slot] = first.pool.promotable('u1')
  first.pool.markPromoted('u1', slot.key)
  assert.equal(first.pool.promotable('u1').length, 0)

  const second = build(filePath, { startAt: first.at() })
  assert.equal(second.pool.promotable('u1').length, 0)
  assert.equal(second.pool.list('u1', { state: 'active' }).length, 1)
})

test('persists the blocklist so a rejected slot stays rejected', () => {
  const filePath = scratch()
  const first = build(filePath)
  qualify(first.pool)
  first.pool.reject({ ownerId: 'u1', field: 'response_length', value: 'brief' })

  const second = build(filePath, { startAt: first.at() })
  assert.equal(second.pool.blocked('u1', 'response_length', 'brief'), true)
  // 재시작 후에도 동일한 값이 여전히 무시됨
  assert.equal(
    second.pool.observe({
      ownerId: 'u1',
      sessionId: 's9',
      field: 'response_length',
      value: 'brief',
    }),
    null,
  )
  assert.equal(second.pool.promotable('u1').length, 0)
})

test('keeps owners separate on disk', () => {
  const filePath = scratch()
  const first = build(filePath)
  first.pool.observe({
    ownerId: 'u1',
    sessionId: 's1',
    field: 'occupation',
    value: '中学语文老师',
  })
  first.pool.observe({
    ownerId: 'u2',
    sessionId: 's1',
    field: 'occupation',
    value: '算法工程师',
  })

  const second = build(filePath, { startAt: first.at() })
  assert.equal(second.pool.list('u1')[0].value, '中学语文老师')
  assert.equal(second.pool.list('u2')[0].value, '算法工程师')
  assert.equal(second.pool.list('u3').length, 0)
})

test('writes the file with owner-only permissions', () => {
  const filePath = scratch()
  const { pool } = build(filePath)
  pool.observe({
    ownerId: 'u1',
    sessionId: 's1',
    field: 'response_length',
    value: 'brief',
  })
  assertPrivateMode(filePath)
})

test('does not leak evidence beyond the cap onto disk', () => {
  const filePath = scratch()
  const { pool } = build(filePath)
  for (let index = 0; index < 10; index += 1) {
    pool.observe({
      ownerId: 'u1',
      sessionId: `s${index}`,
      field: 'response_length',
      value: 'brief',
      quote: `很长的一句原话${index}`.repeat(20),
    })
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  const [slot] = parsed.owners.u1
  assert.equal(slot.evidence.length, 3)
  for (const item of slot.evidence) {
    assert.equal([...item.quote].length <= 50, true)
  }
})

test('quarantines a corrupt file and keeps running on an empty pool', () => {
  const filePath = scratch()
  writeFileSync(filePath, '{ this is not json', 'utf8')
  const { pool, store, warnings } = build(filePath)

  assert.equal(pool.list('u1').length, 0)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0].message, /不是有效的 JSON/)
  assert.ok(warnings[0].quarantinePath)
  assert.equal(readFileSync(warnings[0].quarantinePath, 'utf8'), '{ this is not json')
  // 격리 후에도 정상적으로 쓰기 가능
  pool.observe({
    ownerId: 'u1',
    sessionId: 's1',
    field: 'response_length',
    value: 'brief',
  })
  assert.equal(pool.list('u1').length, 1)
  assert.equal(store.enabled(), true)
})

test('quarantines a file with an unexpected shape', () => {
  const filePath = scratch()
  writeFileSync(filePath, JSON.stringify({ version: 99, owners: {} }), 'utf8')
  const { warnings } = build(filePath)
  assert.match(warnings[0].message, /格式无效/)
})

// v1은 자유 텍스트 trait + 카운팅 모델을 사용하며, v2의 슬롯 모델과 호환되지 않습니다. 버전 번호가 상승하지 않은 경우 v1 파일은 v2 로서 각
// 항목별로 검증되어 모두 버려지고 침묵적으로 빈 풀이 됩니다. 반드시 격리를 수행하고 경고를 발생시켜야 합니다.
test('quarantines a v1 candidate file instead of silently emptying the pool', () => {
  const filePath = scratch()
  writeFileSync(filePath, JSON.stringify({
    version: 1,
    owners: {
      u1: [{
        trait: '回答简短一点',
        count: 4,
        sessions: ['s1', 's2', 's3'],
        uniqueDays: ['2026-07-01'],
        lastAt: Date.parse('2026-07-01T09:00:00Z'),
        state: 'pending',
      }],
    },
  }), 'utf8')

  const { pool, warnings } = build(filePath)
  assert.match(warnings[0].message, /格式无效/)
  assert.ok(warnings[0].quarantinePath, 'v1 文件必须被隔离而不是丢弃')
  assert.equal(pool.list('u1').length, 0)
})

test('drops individual malformed slots without losing the rest', () => {
  const filePath = scratch()
  writeFileSync(filePath, JSON.stringify({
    version: 2,
    owners: {
      u1: [
        { field: 'response_length', value: '' }, // 값이 없으면 전체를 버림
        { field: 'not_a_field', value: 'x' }, // 알려지지 않은 필드, 버림
        { field: 'response_length', value: 'somehow_invalid' }, // 외부 열거값을 가져와서 버림
        null, // 객체가 아님, 버림
        {
          field: 'occupation',
          value: '中学语文老师',
          confirm: 3,
          sessions: ['s1', 's1', 's2'], // 중복된 세션은 중복 제거해야 합니다.
          lastAt: Date.parse('2026-08-01T09:00:00Z'),
          state: 'weird', // 불법 상태 복귀 (임시)
          evidence: [{ quote: 'x'.repeat(200) }], // 길게 된 원문을 잘라내야 합니다.
        },
      ],
    },
  }), 'utf8')

  const { pool } = build(filePath)
  const items = pool.list('u1')
  assert.equal(items.length, 1)
  assert.equal(items[0].value, '中学语文老师')
  assert.deepEqual(items[0].sessions, ['s1', 's2'])
  assert.equal(items[0].state, 'tentative')
  assert.equal([...items[0].evidence[0].quote].length <= 50, true)
})

test('recomputes the key from field and value so hand edits cannot desync it', () => {
  const filePath = scratch()
  writeFileSync(filePath, JSON.stringify({
    version: 2,
    owners: {
      u1: [{
        key: 'bogus-key',
        field: 'special_skills',
        value: 'AEC 回声消除',
        confirm: 2,
        sessions: ['s1', 's2'],
        lastAt: Date.parse('2026-08-01T09:00:00Z'),
        state: 'tentative',
      }],
    },
  }), 'utf8')

  const { pool } = build(filePath)
  const [slot] = pool.list('u1')
  assert.notEqual(slot.key, 'bogus-key')
  // key를 재계산한 후, markPromoted가 재계산된 key 로만 매칭될 수 있다.
  assert.ok(pool.markPromoted('u1', slot.key))
})

test('keeps serving from memory when the disk write fails', () => {
  // 일반 파일로 부모 디렉토리의 위치를 점유하여, Windows/macOS/Linux 모두에서 안정적으로 쓰기 실패를 유발합니다. /proc 또는 POSIX 권한
  // 비트에 의존하지 마세요: Windows에서는 이 경로와 권한의 의미가 다릅니다.
  const directory = mkdtempSync(join(tmpdir(), 'qwaudio-candidates-write-failure-'))
  const parentFile = join(directory, 'not-a-directory')
  writeFileSync(parentFile, 'blocks directory creation', 'utf8')
  const filePath = join(parentFile, 'candidates.json')
  const warnings = []
  const store = new PreferenceCandidateStore({
    filePath,
    now: () => Date.now(),
    onWarning: warning => warnings.push(warning),
  })
  const pool = new PreferenceCandidatePool({ store })

  pool.observe({
    ownerId: 'u1',
    sessionId: 's1',
    field: 'response_length',
    value: 'brief',
  })
  // 메모리에서 정상적으로 작동합니다.
  assert.equal(pool.list('u1').length, 1)
  // 지속화가 꺼졌고 경고가 발생했지만, 서비스가 다운되지 않았습니다.
  assert.equal(store.enabled(), false)
  assert.equal(warnings.length >= 1, true)
  assert.equal(pool.health().persistenceEnabled, false)
  assert.equal(pool.health().ok, false)
})

test('runs purely in memory when no store is injected', () => {
  const pool = new PreferenceCandidatePool({})
  pool.observe({
    ownerId: 'u1',
    sessionId: 's1',
    field: 'response_length',
    value: 'brief',
  })
  assert.equal(pool.list('u1').length, 1)
  const health = pool.health()
  assert.equal(health.ok, true)
  assert.equal(health.persistenceConfigured, false)
  assert.equal(health.persistenceEnabled, false)
})

// 직업 자체는 안정적이지만, '6개월 전에 한 번만 관찰했다'라는 잔류 증거를 계속 채우기만 기다려서는 안 되며, 그렇지 않으면 사용자가 직장을 옮기고 우연히 다시
// 매칭되면 구식 값이 바로 적용된다.
test('stale evidence resets the confirm count across a restart', () => {
  const filePath = scratch()
  const first = build(filePath)
  first.pool.observe({
    ownerId: 'u1',
    sessionId: 's1',
    field: 'occupation',
    value: '中学语文老师',
    quote: '我在学校教语文',
  })

  // 91일 후 다시 관찰: 횟수는 처음부터 세어야 하며, 단순히 2 회가 되어야만 유효해진다.
  const second = build(filePath, { startAt: first.at() + 91 * DAY })
  second.pool.observe({
    ownerId: 'u1',
    sessionId: 's2',
    field: 'occupation',
    value: '中学语文老师',
  })
  const [slot] = second.pool.list('u1')
  assert.equal(slot.confirm, 1)
  assert.deepEqual(slot.sessions, ['s2'])
  assert.equal(second.pool.promotable('u1').length, 0)
})

test('detects an external write through mtime and content hash', () => {
  const filePath = scratch()
  const { pool, store, at } = build(filePath)
  pool.observe({
    ownerId: 'u1',
    sessionId: 's1',
    field: 'occupation',
    value: '本进程写的职业',
  })
  assert.equal(store.hasChanged(), false)

  // 다른 게이트웨이가 같은 파일을 수정했습니다.
  writeFileSync(filePath, JSON.stringify({
    version: 2,
    owners: {
      u1: [{
        field: 'occupation',
        value: '别的进程写的职业',
        confirm: 2,
        sessions: ['sx'],
        lastAt: at(),
        state: 'tentative',
      }],
    },
  }), 'utf8')
  assert.equal(store.hasChanged(), true)

  pool.reload()
  assert.equal(pool.list('u1')[0].value, '别的进程写的职业')
})
