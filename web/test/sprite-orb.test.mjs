import assert from 'node:assert/strict'
import test from 'node:test'
import { t } from '../src/i18n.js'
import {
  defaultAnimations,
  frameAtElapsed,
  frameRect,
  resolveAnimations,
  spriteAnimationEventForGatewayEvent,
  spriteAnimationForEvent,
  spriteAnimationForOrbState,
  spritePlaybackSelection,
  spriteGeometry,
} from '../src/desktop/sprite-orb.js'

test('maps every orb visual state to a pet animation track', () => {
  const cases = {
    idle: 'idle',
    listening: 'waiting',
    connecting: 'idle',
    processing: 'review',
    occupied: 'idle',
    working: 'running',
    starting: 'running',
    speaking: 'waving',
    waking: 'jumping',
    error: 'failed',
    hidden: 'idle',
    unknown: 'idle',
  }
  const animations = defaultAnimations()
  for (const [state, expected] of Object.entries(cases)) {
    assert.equal(spriteAnimationForOrbState({ state }), expected)
    assert.ok(animations[expected], `track ${expected} must exist`)
  }
})

test('loops sustained voice, startup, and work states', () => {
  assert.deepEqual(spritePlaybackSelection({ state: 'working' }), {
    name: 'running',
    key: 'state:working:running',
    loop: true,
    completion: 'none',
    completionId: null,
    fallback: 'running',
  })
  assert.deepEqual(spritePlaybackSelection({ state: 'idle' }), {
    name: 'idle',
    key: 'state:idle:idle',
    loop: true,
    completion: 'none',
    completionId: null,
    fallback: 'idle',
  })
  assert.deepEqual(spritePlaybackSelection({
    state: 'speaking',
    dragDirection: 'left',
  }), {
    name: 'running-left',
    key: 'drag:left',
    loop: true,
    completion: 'none',
    fallback: 'idle',
  })
  assert.deepEqual(spritePlaybackSelection({ state: 'speaking' }), {
    name: 'waving',
    key: 'state:speaking:waving',
    loop: true,
    completion: 'none',
    completionId: null,
    fallback: 'idle',
  })
  assert.equal(spritePlaybackSelection({ state: 'listening' }).loop, true)
  assert.equal(spritePlaybackSelection({ state: 'starting' }).loop, true)
})

test('plays processing and queued events once, then restores the live base', () => {
  assert.deepEqual(spritePlaybackSelection({
    state: 'working',
    baseWorking: true,
    cue: { id: 7, name: 'failed' },
  }), {
    name: 'failed',
    key: 'cue:7',
    loop: false,
    completion: 'cue',
    completionId: 7,
    fallback: 'running',
  })
  assert.deepEqual(spritePlaybackSelection({
    state: 'processing',
    baseWorking: true,
  }), {
    name: 'review',
    key: 'state:processing:review',
    loop: false,
    completion: 'none',
    completionId: null,
    fallback: 'running',
  })
  assert.deepEqual(spritePlaybackSelection({ state: 'waking' }), {
    name: 'jumping',
    key: 'state:waking:jumping',
    loop: false,
    completion: 'none',
    completionId: null,
    fallback: 'idle',
  })
  assert.equal(spritePlaybackSelection({ state: 'error' }).name, 'failed')
})

test('maps every semantic edge and every task kind without special cases', () => {
  const events = {
    ready: 'jumping',
    wake: 'jumping',
    'task.completed': 'jumping',
    'task.failed': 'failed',
    hover: 'jumping',
    'runtime.failed': 'failed',
  }
  for (const [event, animation] of Object.entries(events)) {
    assert.equal(spriteAnimationForEvent(event), animation)
  }
  for (const kind of ['work', 'control', 'scheduled', 'delegated', 'custom']) {
    assert.equal(spriteAnimationEventForGatewayEvent({
      type: 'task.completed',
      task: { kind },
    }), 'task.completed')
    assert.equal(spriteAnimationEventForGatewayEvent({
      type: 'task.failed',
      task: { kind },
    }), 'task.failed')
  }
  assert.equal(spriteAnimationForEvent('query'), null)
  assert.equal(spriteAnimationEventForGatewayEvent({
    type: 'agent.activity',
    activity: 'query',
  }), null)
  assert.equal(spriteAnimationEventForGatewayEvent({
    type: 'task.running',
    task: { kind: 'work' },
  }), null)
})

test('protected live states are not overwritten by stale one-shot cues', () => {
  for (const [state, name] of [
    ['waking', 'jumping'],
    ['speaking', 'waving'],
    ['listening', 'waiting'],
    ['processing', 'review'],
    ['starting', 'running'],
  ]) {
    const playback = spritePlaybackSelection({
      state,
      cue: { id: 9, name: 'failed' },
    })
    assert.equal(playback.name, name)
    assert.equal(playback.key, `state:${state}:${name}`)
  }
  assert.equal(spritePlaybackSelection({
    state: 'waking',
    cue: { id: 10, name: 'jumping' },
  }).key, 'cue:10')
})

test('only idle loops by default and every action is one-shot', () => {
  const animations = defaultAnimations()
  const idle = animations.idle
  assert.equal(idle.frames.length, 6)
  assert.deepEqual(
    idle.frames.map(frame => frame.durationMs),
    [1680, 660, 660, 840, 840, 1920],
  )
  assert.equal(idle.loopStart, 0)

  const waving = animations.waving
  assert.equal(waving.frames.length, 4)
  assert.equal(waving.loopStart, null)
  assert.equal(waving.fallback, 'idle')
  // 3번 행의 시작 spriteIndex는 24이고 마지막 프레임을 더 오래 표시한다.
  assert.equal(waving.frames[0].spriteIndex, 24)
  assert.equal(waving.frames[3].durationMs, 280)

  for (const name of [
    'idle',
    'running-right',
    'running-left',
    'waving',
    'jumping',
    'failed',
    'waiting',
    'running',
    'review',
  ]) {
    assert.ok(animations[name], `default track ${name} must exist`)
    assert.ok(animations[animations[name].fallback])
    assert.equal(
      animations[name].loopStart,
      name === 'idle' ? 0 : null,
      `${name} lifecycle`,
    )
  }
})

test('resolves elapsed time to frames across intro, loop, and one-shot tracks', () => {
  const looping = {
    frames: [
      { spriteIndex: 10, durationMs: 100 },
      { spriteIndex: 11, durationMs: 100 },
      { spriteIndex: 12, durationMs: 200 },
    ],
    loopStart: 1,
    fallback: 'idle',
  }
  assert.deepEqual(frameAtElapsed(looping, 0), {
    spriteIndex: 10,
    remainingMs: 100,
  })
  assert.deepEqual(frameAtElapsed(looping, 150), {
    spriteIndex: 11,
    remainingMs: 50,
  })
  // 전체 400ms를 재생한 후 loopStart부터 300ms 구간을 반복한다.
  assert.deepEqual(frameAtElapsed(looping, 400), {
    spriteIndex: 11,
    remainingMs: 100,
  })
  // 850ms의 반복 구간 위치는 100 + (450 % 300) = 250이므로 세 번째 프레임이다.
  assert.deepEqual(frameAtElapsed(looping, 850), {
    spriteIndex: 12,
    remainingMs: 150,
  })

  const oneShot = {
    frames: [{ spriteIndex: 0, durationMs: 100 }],
    loopStart: null,
    fallback: 'idle',
  }
  assert.deepEqual(frameAtElapsed(oneShot, 50), {
    spriteIndex: 0,
    remainingMs: 50,
  })
  // 한 번 재생하는 애니메이션이 끝나면 null을 반환하고 호출자가 대체 트랙으로 전환한다.
  assert.equal(frameAtElapsed(oneShot, 100), null)
})

test('merges frame/fps overrides and ignores skin-owned lifecycle fields', () => {
  const merged = resolveAnimations({
    animations: {
      'waving': { frames: [1, 2], fps: 10, loop: false, fallback: 'waiting' },
    },
  }, 72)
  assert.deepEqual(merged.waving.frames, [
    { spriteIndex: 1, durationMs: 100 },
    { spriteIndex: 2, durationMs: 100 },
  ])
  assert.equal(merged.waving.loopStart, null)
  assert.equal(merged.waving.fallback, 'idle')
  // 재정의하지 않은 트랙은 기본값을 유지한다.
  assert.equal(merged.idle.frames.length, 6)

  assert.throws(() => resolveAnimations({
    animations: { 'spin': { frames: [] } },
  }, 72), { message: t('皮肤动画 {name} 至少要包含一帧', { name: 'spin' }) })
  assert.throws(() => resolveAnimations({
    animations: { 'spin': { frames: [0], fps: 0 } },
  }, 72), { message: t('皮肤动画 {name} 的 fps 非法', { name: 'spin' }) })
  // 기본 트랙이 작은 격자의 프레임 범위를 벗어나면 Codex와 동일하게 실패한다.
  assert.throws(() => resolveAnimations({}, 8), {
    message: t('皮肤动画 {name} 引用了越界的帧索引', { name: 'running-right' }),
  })
})

test('derives sprite geometry from the frame spec with v1/v2 defaults', () => {
  assert.deepEqual(spriteGeometry({}), {
    width: 192,
    height: 208,
    columns: 8,
    rows: 9,
    frameCount: 72,
  })
  assert.equal(spriteGeometry({ spriteVersionNumber: 2 }).rows, 11)
  assert.deepEqual(spriteGeometry({
    frame: { width: 64, height: 64, columns: 4, rows: 2 },
  }), {
    width: 64,
    height: 64,
    columns: 4,
    rows: 2,
    frameCount: 8,
  })
  assert.equal(spriteGeometry({ frame: { width: 0 } }), null)

  const geometry = spriteGeometry({})
  assert.deepEqual(frameRect(geometry, 0), {
    x: 0,
    y: 0,
    width: 192,
    height: 208,
  })
  // 3번 행(waving)의 첫 프레임은 spriteIndex 24이다.
  assert.deepEqual(frameRect(geometry, 24), {
    x: 0,
    y: 3 * 208,
    width: 192,
    height: 208,
  })
  assert.deepEqual(frameRect(geometry, 26).x, 2 * 192)
})
