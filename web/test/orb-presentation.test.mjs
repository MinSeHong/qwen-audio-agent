import assert from 'node:assert/strict'
import test from 'node:test'
import {
  desktopOrbClassName,
  resolveOrbVisualState,
} from '../src/desktop/orb-presentation.js'

test('keeps speaking animation active while microphone input is muted', () => {
  assert.equal(desktopOrbClassName({
    state: 'speaking',
    enabled: false,
  }), 'desktop-orb-stage speaking input-muted')
})

test('exposes semantic listening, error, and dragging states to the desktop orb', () => {
  assert.equal(desktopOrbClassName({
    state: 'listening',
    enabled: true,
    error: true,
    dragging: true,
  }), 'desktop-orb-stage listening enabled error dragging')
})

test('keeps the waking lifecycle distinct from an error', () => {
  const className = desktopOrbClassName({
    state: 'waking',
    enabled: true,
    lifecycle: 'waking',
  })
  assert.match(className, /\bwaking\b/)
  assert.doesNotMatch(className, /\berror\b/)
})

test('arbitrates visual states by layered priority', () => {
  // 모든 상태가 주어졌을 때도 우선순위가 높은 상태를 선택한다.
  const everything = {
    lifecycle: 'hidden',
    runtimeState: 'starting',
    connectionError: true,
    connecting: true,
    ownershipBusy: true,
    voiceState: 'listening',
    tasksWorking: true,
  }
  assert.equal(resolveOrbVisualState(everything), 'hidden')
  assert.equal(
    resolveOrbVisualState({ ...everything, lifecycle: 'waking' }),
    'waking',
  )
  assert.equal(
    resolveOrbVisualState({ ...everything, lifecycle: 'active' }),
    'starting',
  )
  assert.equal(
    resolveOrbVisualState({
      ...everything,
      lifecycle: 'active',
      runtimeState: 'failed',
    }),
    'error',
  )
  // 대화 상태는 모든 백그라운드 상태보다 우선한다.
  for (const voiceState of ['listening', 'processing', 'speaking']) {
    assert.equal(resolveOrbVisualState({
      ...everything,
      lifecycle: 'active',
      runtimeState: 'ready',
      connectionError: false,
      voiceState,
    }), voiceState)
  }
  // 백그라운드 상태는 working, occupied, connecting, idle 순으로 우선한다.
  const background = {
    lifecycle: 'active',
    runtimeState: 'ready',
    connectionError: false,
    connecting: true,
    ownershipBusy: true,
    voiceState: 'idle',
    tasksWorking: true,
  }
  assert.equal(resolveOrbVisualState(background), 'working')
  assert.equal(resolveOrbVisualState({
    ...background,
    tasksWorking: false,
  }), 'occupied')
  assert.equal(resolveOrbVisualState({
    ...background,
    tasksWorking: false,
    ownershipBusy: false,
  }), 'connecting')
  assert.equal(resolveOrbVisualState({
    ...background,
    tasksWorking: false,
    ownershipBusy: false,
    connecting: false,
  }), 'idle')
  // 입력이 없거나 제공자의 상태를 알 수 없으면 스킨은 대기 상태를 표시한다.
  assert.equal(resolveOrbVisualState(), 'idle')
  assert.equal(resolveOrbVisualState({ voiceState: 'custom' }), 'idle')
})
