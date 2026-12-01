import assert from 'node:assert/strict'
import test from 'node:test'
import { setRuntimeLanguage } from '../../web/src/i18n.js'
import { mobileText } from '../src/i18n.js'

test('mobile pairing follows the Web UI locale', t => {
  t.after(() => setRuntimeLanguage(''))
  setRuntimeLanguage('ko-KR')
  assert.equal(mobileText('扫描配对码'), '페어링 코드 스캔')
  assert.equal(mobileText('配对失败（{status}）', { status: 403 }), '페어링 실패 (403)')
  setRuntimeLanguage('zh-CN')
  assert.equal(mobileText('扫描配对码'), '扫描配对码')
  setRuntimeLanguage('en')
  assert.equal(mobileText('扫描配对码'), 'Scan pairing code')
})
