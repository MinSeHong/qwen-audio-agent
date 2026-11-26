import assert from 'node:assert/strict'
import test from 'node:test'
import { projectS2sInput } from '../src/voice/providers/s2s-input.mjs'

const image = { type: 'file', mime: 'image/png', filename: 'scene.png', url: 'data:image/png;base64,aW1hZ2U=' }
const parts = [{ type: 'text', text: 'Describe the picture.' }, image]

test('S2S vision forwards uploaded image bytes and preserves attachment metadata', () => {
  const { conversationItem } = projectS2sInput(parts, {}, { visionEnabled: true })
  assert.equal(conversationItem.role, 'user')
  assert.match(conversationItem.content[0].text, /Describe the picture/)
  assert.match(conversationItem.content[0].text, /scene\.png/)
  assert.deepEqual(conversationItem.content[1], { type: 'input_image', image_url: image.url })
})

test('S2S keeps its existing projection unless vision is explicitly enabled', () => {
  assert.equal(projectS2sInput(parts), null)
})

test('S2S does not forward remote URLs, non-image files, or mismatched image MIME types', () => {
  for (const file of [
    { ...image, url: 'http://127.0.0.1/private.png' },
    { ...image, mime: 'text/plain', url: 'data:text/plain;base64,aW1hZ2U=' },
    { ...image, mime: 'image/jpeg' },
  ]) {
    assert.equal(projectS2sInput([file], {}, { visionEnabled: true }), null)
  }
})
