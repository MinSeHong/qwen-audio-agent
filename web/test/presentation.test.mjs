import assert from 'node:assert/strict'
import test from 'node:test'

import { setRuntimeLanguage } from '../src/i18n.js'
setRuntimeLanguage('zh-CN')
import { activityLabel, gatewayErrorLabel, resultLabel } from '../src/presentation.js'

test('uses the backend presentation title for a result card', () => {
  assert.equal(resultLabel({ title: '杭州天气' }), '杭州天气')
})

test('uses a clear fallback instead of implying screen capture', () => {
  assert.equal(resultLabel({ title: '  ' }), '执行结果')
  assert.equal(resultLabel({}), '执行结果')
})

test('existing activity and Gateway errors follow the selected language', tctx => {
  tctx.after(() => setRuntimeLanguage('zh-CN'))
  const activity = { key: '{holder}正在使用语音', params: { holder: '移动端' } }
  assert.equal(activityLabel(activity), '移动端正在使用语音')
  setRuntimeLanguage('ko')
  assert.equal(activityLabel(activity), '모바일에서 음성 사용 중')
  assert.equal(gatewayErrorLabel('Gateway 已由另一个 Client 使用'), '다른 기기에서 게이트웨이를 사용하고 있습니다')
  assert.equal(gatewayErrorLabel('实时语音连接恢复失败：socket closed'),
    '실시간 음성 연결을 복구하지 못했습니다. socket closed')
  assert.equal(gatewayErrorLabel('External provider detail'), 'External provider detail')
})
