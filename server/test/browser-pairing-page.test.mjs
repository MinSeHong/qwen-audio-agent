import assert from 'node:assert/strict'
import test from 'node:test'
import { gatewayBrowserPairingPage } from '../src/access/browser-pairing-page.mjs'

test('browser pairing shell keeps credentials in the URL fragment', () => {
  const html = gatewayBrowserPairingPage()
  assert.match(html, /location\.hash/)
  assert.match(html, /\/api\/access\/pair/)
  assert.match(html, /\/api\/access\/session/)
  assert.match(html, /startsWith\('d\.'\)/)
  assert.match(html, /location\.replace\('\/'\)/)
  assert.doesNotMatch(html, /access_token/)
  assert.doesNotMatch(html, /localStorage/)
})

test('browser pairing localizes both the page and connection feedback', () => {
  const html = gatewayBrowserPairingPage('ko')
  assert.match(html, /<html lang="ko">/)
  assert.match(html, /<h1>게이트웨이 연결<\/h1>/)
  assert.match(html, /유효하지 않은 연결 코드입니다/)
  assert.match(gatewayBrowserPairingPage('zh'), /<html lang="zh">/)
  assert.match(gatewayBrowserPairingPage(false), /<html lang="en">/)
})
