import assert from 'node:assert/strict'
import test from 'node:test'
import {
  backendDefinition,
  effectiveBackendPermissionMode,
} from '../shared/backend/catalog.mjs'

test('Pi declares the always-full-permission capability', () => {
  // Pi에는 내장 샌드박스나 권한 승인 기능이 없어 어떤 설정에서도 실제 권한은 full이다. 이 기능을 명시적으로 선언해 설정 해석, 상태 조회, 데스크톱 UI가
  // 실제 권한을 일관되게 보여 주도록 한다.
  const pi = backendDefinition('pi')
  assert.equal(pi.alwaysFullPermission, true)
  assert.equal(pi.supportsFullPermission, true)
})

test('declares MiniMax Code as a native ACP backend', () => {
  const minimax = backendDefinition('minimax')
  assert.equal(minimax.label, 'MiniMax Code')
  assert.equal(minimax.setup.command, 'mcode')
  assert.equal(minimax.setup.integration, 'native')
  assert.equal(minimax.setup.minimumVersion, '0.3.7')
  assert.equal(minimax.supportsFullPermission, true)
  assert.equal(minimax.skills, null)
})

test('declares Muse Code as a native MSP backend', () => {
  const muse = backendDefinition('muse')
  assert.equal(muse.label, 'Muse Code')
  assert.equal(muse.setup.command, 'muse')
  assert.equal(muse.setup.integration, 'msp')
  assert.equal(muse.supportsFullPermission, true)
  assert.equal(muse.skills, null)
})

test('effective permission mode normalizes always-full backends', () => {
  assert.equal(effectiveBackendPermissionMode('pi', 'native'), 'full')
  assert.equal(effectiveBackendPermissionMode('pi', 'full'), 'full')
  assert.equal(effectiveBackendPermissionMode('pi', undefined), 'full')
  assert.equal(effectiveBackendPermissionMode('pi', ''), 'full')
})

test('effective permission mode leaves other backends untouched', () => {
  assert.equal(effectiveBackendPermissionMode('codex', 'native'), 'native')
  assert.equal(effectiveBackendPermissionMode('codex', 'full'), 'full')
  assert.equal(effectiveBackendPermissionMode('codex', undefined), 'native')
  assert.equal(effectiveBackendPermissionMode('', 'full'), 'full')
  assert.equal(effectiveBackendPermissionMode('openclaw', 'NATIVE'), 'native')
})
