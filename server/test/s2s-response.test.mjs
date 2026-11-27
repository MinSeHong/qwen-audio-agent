import assert from 'node:assert/strict'
import test from 'node:test'
import { buildS2sResponseInstructions } from '../src/voice/providers/s2s-response.mjs'
import { s2sProvider } from '../src/voice/providers/s2s.mjs'

const agentContext = { client: { locale: 'ko-KR', timeZone: 'Asia/Seoul' } }

test('response clock uses the client date across a UTC midnight boundary', () => {
  const instructions = buildS2sResponseInstructions({ agentContext, now: new Date('2026-11-26T15:05:00Z') })
  assert.match(instructions, /CURRENT_LOCAL_DATE=2026-11-27; CURRENT_YEAR=2026; TIME_ZONE=Asia\/Seoul/)
  assert.match(instructions, /CURRENT_TIME_UTC=2026-11-26T15:05:00.000Z/)
})

test('clock refresh retains base policy and operation-specific instructions', () => {
  const first = buildS2sResponseInstructions({ agentContext, instructions: 'Read this result without calling tools.', now: new Date('2026-12-31T14:59:00Z') })
  const next = buildS2sResponseInstructions({ agentContext, now: new Date('2026-12-31T15:01:00Z') })
  assert.match(first, /# Instruction hierarchy/)
  assert.match(first, /Read this result without calling tools\./)
  assert.match(first, /CURRENT_LOCAL_DATE=2026-12-31/)
  assert.match(next, /CURRENT_LOCAL_DATE=2027-01-01; CURRENT_YEAR=2027/)
})

test('S2S response wire keeps modalities, tool policy and metadata while adding a fresh clock', () => {
  const event = s2sProvider.protocol.responseCreate({
    modalities: ['audio'], tool_choice: 'none', metadata: { request: 'one' }, instructions: 'Read the provided text.',
  }, { agentContext })
  assert.equal(event.type, 'response.create')
  assert.deepEqual(event.response.output_modalities, ['audio'])
  assert.equal(event.response.tool_choice, 'none')
  assert.deepEqual(event.response.metadata, { request: 'one' })
  assert.match(event.response.instructions, /Read the provided text\./)
  assert.match(event.response.instructions, /CURRENT_LOCAL_DATE=/)
})
