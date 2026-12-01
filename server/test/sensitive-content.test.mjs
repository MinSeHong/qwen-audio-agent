import assert from 'node:assert/strict'
import test from 'node:test'
import {
  containsSensitiveContent,
  SENSITIVE_PATTERNS,
} from '../src/core/sensitive-content.mjs'

test('blocks credential keywords in both languages', () => {
  for (const text of [
    'API_KEY=sk-xxx',
    'my api-key is in the vault',
    'access-key: AKID',
    'client secret stored in env',
    'refresh_token=abc',
    'please set your password',
    'Passwd: 123',
    '把数据库密码记一下',
    '口令是四位数',
    '验证码是 492013',
    '这个接口要用令牌鉴权',
    '他的证件号我先记下',
  ]) {
    assert.equal(containsSensitiveContent(text), true, text)
  }
})

test('blocks secret-shaped strings without keywords', () => {
  // sk-로 시작하는 키.
  assert.equal(containsSensitiveContent('sk-a1b2c3d4e5f6g7h8'), true)
  // 11~19자리 연속 숫자에 해당하는 휴대전화 번호, 카드 번호, 신분증 번호.
  assert.equal(containsSensitiveContent('13812345678'), true)
  assert.equal(containsSensitiveContent('6222020200112233445'), true)
  // base64와 비슷한 형태의 긴 문자열.
  assert.equal(
    containsSensitiveContent('YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXowMTIzNDU2Nzg5'),
    true,
  )
})

test('keeps the digit-run boundaries of the 11-19 window', () => {
  assert.equal(containsSensitiveContent('1'.repeat(10)), false)
  assert.equal(containsSensitiveContent('1'.repeat(11)), true)
  assert.equal(containsSensitiveContent('1'.repeat(19)), true)
  // 20자리 숫자의 일부분은 일치시키지 않는다. {11,19} 다음에 단어 경계 \b가 필요하며 연속된 숫자 안에는 그 경계가 없다.
  assert.equal(containsSensitiveContent('1'.repeat(20)), false)
})

test('keeps the 40-character boundary of the base64-style pattern', () => {
  assert.equal(containsSensitiveContent('a'.repeat(39)), false)
  assert.equal(containsSensitiveContent('a'.repeat(40)), true)
})

test('lets ordinary conversation content through', () => {
  for (const text of [
    '',
    undefined,
    null,
    '今天天气不错，适合出去走走',
    '我明天上午十点开会，记得提醒我',
    '帮我把这段代码改成 async 函数',
    '1234567890',
    'short string',
  ]) {
    assert.equal(containsSensitiveContent(text), false, String(text))
  }
})

test('errs on the side of over-blocking, per the design stance', () => {
  // 이 필터는 누락 방지를 우선해 token에서 파생된 단어도 일치시킨다. 그로 인한 오탐은 호출하는 쪽에서 감수한다.
  assert.equal(containsSensitiveContent('we tokenize the input text'), true)
})

test('pins the known delimiter limitation of the digit-run pattern', () => {
  // 현재는 구분자로 나눈 번호의 각 부분이 11자리보다 짧으면 긴 연속 숫자 패턴에 걸리지 않는다. 패턴을 더 엄격하게 바꿀 때는 이 검증도 함께 갱신한다.
  assert.equal(containsSensitiveContent('138-1234-5678'), false)
})

test('exposes the shared pattern list as regular expressions', () => {
  assert.ok(Array.isArray(SENSITIVE_PATTERNS))
  assert.ok(SENSITIVE_PATTERNS.length > 0)
  assert.ok(SENSITIVE_PATTERNS.every(pattern => pattern instanceof RegExp))
})
