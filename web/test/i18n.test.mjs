import assert from 'node:assert/strict'
import test from 'node:test'
import { english } from '../src/i18n-en.js'
import { korean } from '../src/i18n-ko.js'
import { setWebLanguagePreference, setRuntimeLanguage, syncDocumentLanguage, t } from '../src/i18n.js'

function withLang(lang, run) {
  setRuntimeLanguage(lang)
  try {
    run()
  } finally {
    setRuntimeLanguage('')
  }
}

test('Chinese locales keep the original strings byte-identical', () => {
  for (const lang of ['zh', 'zh-CN', 'zh-Hans-CN', 'zh-TW']) {
    withLang(lang, () => {
      assert.equal(t('待命'), '待命')
      assert.equal(t('请求失败（{status}）', { status: 500 }), '请求失败（500）')
      assert.equal(
        t('等待{holder}释放语音', { holder: '桌面端' }),
        '等待桌面端释放语音',
      )
    })
  }
})

test('English and unsupported locales get English', () => {
  withLang('fr-CA', () => assert.equal(t('开启语音'), 'Enable voice'))
  withLang('en-US', () => {
    assert.equal(t('待命'), 'Standby')
    assert.equal(t('开启语音'), 'Enable voice')
    assert.equal(t('请求失败（{status}）', { status: 500 }), 'Request failed (500)')
    assert.equal(
      t('等待{holder}释放语音', { holder: 'Desktop' }),
      'Waiting for Desktop to release voice',
    )
    assert.equal(t('允许此任务'), 'Allow task')
    assert.equal(t('始终允许'), 'Always allow')
    assert.match(t('本会话后续权限请求自动允许'), /in this session$/)
  })
})

test('Korean catalog covers every message and preserves its placeholders', () => {
  assert.deepEqual(Object.keys(korean).sort(), Object.keys(english).sort())
  const placeholders = value => (value.match(/\{\w+\}/g) || []).sort()
  for (const [key, text] of Object.entries(korean)) {
    assert.ok(text.length > 0, key)
    assert.deepEqual(placeholders(text), placeholders(key), key)
  }
  for (const language of ['ko', 'ko-KR', 'ko_KR']) {
    withLang(language, () => {
      assert.equal(t('仅前台聊天'), '채팅 전용 모드')
      assert.equal(t('请求失败（{status}）', { status: 500 }), '요청 실패 (500)')
      assert.equal(t('Custom Agent'), 'Custom Agent')
    })
  }
})

test('unknown strings pass through unchanged', () => {
  withLang('en-US', () => {
    assert.equal(t('不在字典里的字符串'), '不在字典里的字符串')
    assert.equal(t('plain ascii'), 'plain ascii')
  })
})

test('browser language wins over legacy storage, URL and desktop overrides remain explicit', tctx => {
  const storage = new Map([['qwen-audio-agent.language', 'zh-CN']])
  const surface = new EventTarget()
  const changes = []
  surface.addEventListener('qwaudio:languagechange', () => changes.push(document.documentElement.lang))
  for (const [key, value] of Object.entries({
    navigator: { language: 'zh-CN', languages: ['en-US', 'zh-CN'] },
    localStorage: {
      getItem: key => storage.get(key),
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    location: new URL('https://example.test/'),
    history: { replaceState: (_state, _title, url) => { location.href = url.href } },
    document: { documentElement: {} },
    window: surface,
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    tctx.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else delete globalThis[key]
    })
  }
  assert.equal(t('开启麦克风'), 'Enable microphone')
  syncDocumentLanguage()
  assert.equal(document.documentElement.lang, 'en')
  navigator.languages = ['zh-CN']
  syncDocumentLanguage()
  assert.equal(t('开启麦克风'), '开启麦克风')
  assert.equal(document.documentElement.lang, 'zh-CN')
  navigator.languages = ['ko-KR', 'en-US']
  syncDocumentLanguage()
  assert.equal(document.documentElement.lang, 'ko')
  assert.equal(t('开启麦克风'), '마이크 켜기')
  location.search = '?lang=en'
  assert.equal(t('开启麦克风'), 'Enable microphone')
  withLang('zh-CN', () => assert.equal(t('开启麦克风'), '开启麦克风'))
  setWebLanguagePreference('ko')
  assert.equal(location.search, '?lang=ko')
  assert.equal(document.documentElement.lang, 'ko')
  location.search = '?lang=en'
  assert.equal(t('仅前台聊天'), 'Chat only')
  location.search = ''
  navigator.languages = ['en-GB']
  assert.equal(t('仅前台聊天'), '채팅 전용 모드')
  setWebLanguagePreference('')
  assert.equal(t('仅前台聊天'), 'Chat only')
  assert.equal(storage.size, 1)
  assert.deepEqual(changes, ['ko', 'en'])
})
