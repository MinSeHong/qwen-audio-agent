import assert from 'node:assert/strict'
import test from 'node:test'
import { createExampleTranslator } from '../../browser-i18n.mjs'

test('example messages honor the page language and preserve interpolated values', t => {
  t.mock.method(URLSearchParams.prototype, 'get', (key) => key === 'lang' ? 'ko-KR' : null)
  const previous = globalThis.document
  globalThis.document = { documentElement: {} }
  t.after(() => {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  })
  const tr = createExampleTranslator({ '第 {0} 行': '{0}행', '转接给{0}的{1}': '{1} → {0}' })
  assert.equal(tr`第 ${18} 行`, '18행')
  assert.equal(tr`转接给${'用户{1}'}的${'$&'}`, '$& → 用户{1}')
  assert.equal(tr('constructor'), 'constructor')
})
