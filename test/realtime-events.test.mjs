import assert from 'node:assert/strict'
import test from 'node:test'
import {
  GATEWAY_CLIENT_EVENT_TYPES,
  GATEWAY_SERVER_EVENT_TYPES,
  GatewayClientEvent,
  GatewayServerEvent,
  GatewayTaskEvent,
  isGatewayClientEvent,
  isGatewayServerEvent,
} from '../shared/protocol/realtime-events.mjs'

test('keeps Gateway realtime event names unique within each direction', () => {
  assert.equal(
    GATEWAY_CLIENT_EVENT_TYPES.size,
    Object.keys(GatewayClientEvent).length,
  )
  assert.equal(
    GATEWAY_SERVER_EVENT_TYPES.size,
    Object.keys(GatewayServerEvent).length
      + Object.keys(GatewayTaskEvent).length,
  )
})

test('defines the shared playback acknowledgement lifecycle', () => {
  assert.deepEqual([
    GatewayServerEvent.AUDIO_DELTA,
    GatewayServerEvent.AUDIO_DONE,
    GatewayClientEvent.PLAYBACK_STARTED,
    GatewayClientEvent.PLAYBACK_ENDED,
    GatewayClientEvent.PLAYBACK_CANCELLED,
  ], [
    'audio.delta',
    'audio.done',
    'playback.started',
    'playback.ended',
    'playback.cancelled',
  ])
})

// 데스크톱 창을 숨길 때 sleep으로 호출어만 듣는 상태로 전환한다. 단축키나 트레이로 열면 wake로 프런트엔드 연결을 복구하고, 서버는 voice.sleep으로
// 깨우기 진행 상황을 알린다.
test('defines the shared sleep wake lifecycle', () => {
  assert.deepEqual([
    GatewayClientEvent.SLEEP,
    GatewayClientEvent.WAKE,
    GatewayServerEvent.VOICE_SLEEP,
  ], [
    'sleep',
    'wake',
    'voice.sleep',
  ])
})

test('defines every task event consumed by Gateway clients', () => {
  assert.deepEqual([
    GatewayTaskEvent.SNAPSHOT,
    GatewayTaskEvent.ACCEPTED,
    GatewayTaskEvent.NOTIFICATION_PENDING,
    GatewayTaskEvent.NOTIFICATION_DELIVERED,
  ], [
    'task.snapshot',
    'task.accepted',
    'task.notification.pending',
    'task.notification.delivered',
  ])
  for (const event of Object.values(GatewayTaskEvent)) {
    assert.equal(GATEWAY_SERVER_EVENT_TYPES.has(event), true)
  }
})

test('recognizes event direction without throwing on malformed input', () => {
  assert.equal(isGatewayClientEvent({ type: 'connect' }), true)
  assert.equal(isGatewayClientEvent({ type: 'voice.ready' }), false)
  assert.equal(isGatewayClientEvent(null), false)
  assert.equal(isGatewayServerEvent({ type: 'voice.ready' }), true)
  assert.equal(isGatewayServerEvent({ type: 'task.accepted' }), true)
  assert.equal(isGatewayServerEvent('voice.ready'), false)
})
