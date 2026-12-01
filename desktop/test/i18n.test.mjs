import assert from 'node:assert/strict'
import test from 'node:test'
import {
  desktopTranslator,
  effectiveDesktopLanguage,
  localizeDesktopDocument,
  localizeDesktopError,
  normalizeDesktopLanguage,
} from '../src/i18n.mjs'
import { updaterStatusText } from '../src/update-status.mjs'

test('normalizes desktop language settings and follows the system locale', () => {
  assert.equal(normalizeDesktopLanguage('en-US'), 'en')
  assert.equal(normalizeDesktopLanguage('zh-TW'), 'zh-CN')
  assert.equal(normalizeDesktopLanguage('ko-KR'), 'ko')
  assert.equal(normalizeDesktopLanguage('unknown'), 'auto')
  assert.equal(effectiveDesktopLanguage('auto', 'zh-CN'), 'zh-CN')
  assert.equal(effectiveDesktopLanguage('auto', 'en-US'), 'en')
  assert.equal(effectiveDesktopLanguage('en', 'zh-CN'), 'en')
  assert.equal(effectiveDesktopLanguage('auto', 'ko-KR'), 'ko')
  assert.equal(effectiveDesktopLanguage('ko', 'en-US'), 'ko')
})

test('renders Korean source labels, runtime status and diagnostics with their original details', () => {
  const korean = desktopTranslator('ko')
  assert.equal(korean('仅前台聊天'), '채팅 전용')
  assert.equal(korean('Qwen Audio'), 'Qwen Audio')
  assert.equal(korean('자체 스킨'), '자체 스킨')
  assert.equal(localizeDesktopError('目录不存在：C:\\node', korean), '폴더가 존재하지 않습니다. C:\\node')
  assert.equal(localizeDesktopError('PATH 中未找到 OpenCode', korean), 'PATH에서 OpenCode 명령을 찾을 수 없습니다.')
  assert.equal(updaterStatusText({ phase: 'downloading', updateVersion: '2.3', percent: 42 }, korean), '새 버전 2.3 다운로드 중 42%…')
})

test('switches desktop text, accessibility labels and document language in place', () => {
  const textNode = { nodeValue: '  设置 ' }
  const attributes = new Map([['aria-label', '设置分类']])
  const element = {
    hasAttribute: name => attributes.has(name),
    getAttribute: name => attributes.get(name),
    setAttribute: (name, value) => attributes.set(name, value),
  }
  const doc = {
    documentElement: {},
    createTreeWalker() {
      const nodes = [textNode]
      return { nextNode: () => nodes.shift() }
    },
    querySelectorAll: () => [element],
  }
  for (const [language, title, label] of [
    ['ko', '설정', '설정 분류'], ['en', 'Settings', 'Settings categories'], ['zh-CN', '设置', '设置分类'],
  ]) {
    localizeDesktopDocument(doc, desktopTranslator(language), language)
    assert.equal(doc.documentElement.lang, language)
    assert.equal(textNode.nodeValue, `  ${title} `)
    assert.equal(attributes.get('aria-label'), label)
  }
})

test('localizes common main-process errors for the English settings UI', () => {
  const english = desktopTranslator('en')
  assert.equal(
    localizeDesktopError('目录不存在：C:\\node', english),
    'Directory does not exist: C:\\node',
  )
  assert.equal(
    localizeDesktopError('请先填写 DashScope API Key', english),
    'Enter a DashScope API Key first',
  )
})

test('translates desktop settings text while preserving product names', () => {
  const english = desktopTranslator('en')
  assert.equal(english('设置'), 'Settings')
  assert.equal(english('后台 Agent'), 'Backend Agent')
  assert.equal(english('面壁智能'), 'ModelBest')
  assert.equal(english('应用程序'), 'Application')
  assert.equal(english('应用'), 'Apply')
  assert.equal(english('Qwen Audio'), 'Qwen Audio')
  assert.equal(desktopTranslator('zh-CN')('设置'), '设置')
})
