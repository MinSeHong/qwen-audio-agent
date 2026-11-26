import assert from 'node:assert/strict'
import test from 'node:test'
import { InputAssetRegistry } from '../src/voice/input-asset-registry.mjs'
import { inputImagePreview } from '../src/voice/input-image-preview.mjs'

const scope = { ownerId: 'owner', sessionId: 'conversation' }
const image = { type: 'file', mime: 'image/png', url: 'data:image/png;base64,aGVsbG8=' }

function register(part) {
  const registry = new InputAssetRegistry()
  registry.registerParts({ ...scope, parts: [part] })
  return registry
}

test('returns image bytes only within their owning conversation', () => {
  const registry = register(image)
  const request = { ...scope, ref: 'input_1' }
  assert.deepEqual(inputImagePreview(registry, request), {
    mime: 'image/png', bytes: Buffer.from('hello'),
  })
  assert.throws(() => inputImagePreview(registry, { ...request, ownerId: 'other-owner' }))
  assert.throws(() => inputImagePreview(registry, { ...request, sessionId: 'other-conversation' }))
  assert.throws(() => inputImagePreview(registry, { ...request, ref: 'input_2' }))
})

test('does not serve remote images, active documents, or mismatched MIME types', () => {
  for (const part of [
    { ...image, url: 'https://example.com/image.png' },
    { ...image, mime: 'image/svg+xml', url: 'data:image/svg+xml;base64,PHN2Zy8+' },
    { ...image, url: 'data:text/html;base64,PGgxPkhlbGxvPC9oMT4=' },
    { ...image, mime: 'image/jpeg' },
  ]) {
    assert.equal(inputImagePreview(register(part), { ...scope, ref: 'input_1' }), null)
  }
})

test('expired attachments are unavailable', () => {
  const registry = register(image)
  registry.peek(scope.ownerId, scope.sessionId).lastAccessedAt = 0
  assert.throws(() => inputImagePreview(registry, { ...scope, ref: 'input_1' }))
})
