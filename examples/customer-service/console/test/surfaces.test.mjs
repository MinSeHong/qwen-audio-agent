import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildFrontendMcp,
  overrideWarnings,
  suggestSurfaces,
} from '../surfaces.mjs'
import { FRONTEND_TOOL_NAMES, toolDefinitions } from '../../service/tools/registry.mjs'

function fakeTool(name, { annotations = {}, required = [], properties = {} } = {}) {
  return {
    name,
    title: name,
    description: name,
    inputSchema: { type: 'object', properties, required },
    annotations,
  }
}

test('两段式工具建议后台，理由指向 auth_required', () => {
  const [item] = suggestSurfaces([
    fakeTool('cancel_order', {
      annotations: { destructiveHint: true, monetaryHint: true },
      properties: { orderId: {}, reason: {}, approval_token: {} },
      required: ['orderId', 'reason'],
    }),
  ])
  assert.equal(item.suggested, 'backend')
  assert.equal(item.ruleId, 'needs_approval')
  assert.match(item.why, /auth_required/)
  assert.equal(item.facts.twoPhase, true)
})

test('只读工具建议前台，理由指向延迟', () => {
  const [item] = suggestSurfaces([
    fakeTool('get_order', { annotations: { readOnlyHint: true }, required: ['orderId'] }),
  ])
  assert.equal(item.suggested, 'frontend')
  assert.equal(item.ruleId, 'read_only')
  assert.match(item.why, /延迟|往返/)
})

test('判据顺序：涉款优先于单步写，不能被顺序错乱放到前台', () => {
  // [순서 민감] 한 개의 필수 매개변수만 있는 금액 관련 도구를 먼저 single_step_write로 판단하면 프론트엔드로 보내집니다. RULES의 순서를 보장하여
  // monetary가 먼저 매칭되도록 합니다.
  const [item] = suggestSurfaces([
    fakeTool('process_refund', {
      annotations: { monetaryHint: true },
      required: ['orderId'],
    }),
  ])
  assert.equal(item.suggested, 'backend')
  assert.equal(item.ruleId, 'monetary')
})

test('性质不明的工具兜底走后台', () => {
  // 여러 매개변수가 있고 주석이 하나도 없는 경우 — manifest이 무엇을 설명하는지 모호합니다. 백그라운드에서 처리하면 느려지고, 프론트엔드에서 처리하면 아직
  // 식별되지 않은 보호를 우회할 수 있습니다.
  const [item] = suggestSurfaces([
    fakeTool('mystery_tool', { required: ['a', 'b', 'c', 'd'] }),
  ])
  assert.equal(item.suggested, 'backend')
  assert.equal(item.ruleId, 'unknown')
})

test('自动建议与手写的前台白名单一致', () => {
  // [교차 검증] surfaces.mjs는 FRONTEND_TOOL_NAMES를 읽지 않고 manifest의 annotations와 schema만 확인합니다. 두
  // 독립적인 경로가 동일한 명단을 산출하면, 수동으로 작성한 화이트리스트와 도구 자체의 선언적 속성이 모순되지 않음을 의미합니다. 이 테스트가 빨간색으로 표시되면,
  // 새로 추가된 도구의 주석이 누락되었거나 화이트리스트가 수동으로 수정되어 어긋났을 것입니다.
  const auto = suggestSurfaces()
    .filter(item => item.suggested === 'frontend')
    .map(item => item.name)
    .sort()
  assert.deepEqual(auto, [...FRONTEND_TOOL_NAMES].sort())
})

test('生成的 frontend-mcp.json 只含建议前台的工具', () => {
  const config = buildFrontendMcp(suggestSurfaces())
  const names = Object.keys(config.servers['customer-service'].tools)
  assert.deepEqual(names.sort(), [...FRONTEND_TOOL_NAMES].sort())
  assert.equal(config.version, 1)
  // url은 .env.local에서 주입되는 플레이스홀더로 남겨둡니다. 설정 파일에는 포트를 하드코딩하지 않아야 합니다.
  assert.match(config.servers['customer-service'].url, /^\$\{/)
})

test('overrides 能把工具挪到前台，并生成到配置里', () => {
  const suggestions = suggestSurfaces()
  const config = buildFrontendMcp(suggestions, { overrides: { cancel_order: 'frontend' } })
  assert.ok(Object.keys(config.servers['customer-service'].tools).includes('cancel_order'))
})

test('把后台工具挪到前台标为 risk，反方向只是 slowdown', () => {
  const suggestions = suggestSurfaces()
  const risky = overrideWarnings(suggestions, { cancel_order: 'frontend' })
  assert.equal(risky.length, 1)
  assert.equal(risky[0].severity, 'risk')
  assert.match(risky[0].detail, /auth_required/)

  const slow = overrideWarnings(suggestions, { get_order: 'backend' })
  assert.equal(slow.length, 1)
  assert.equal(slow[0].severity, 'slowdown')
})

test('没有推翻时不产生警告', () => {
  const suggestions = suggestSurfaces()
  assert.equal(overrideWarnings(suggestions).length, 0)
  // 명시적으로 제안된 값과 동일한 값을 작성해도 반박으로 간주되지 않습니다.
  assert.equal(overrideWarnings(suggestions, { get_order: 'frontend' }).length, 0)
})

test('每条建议都带得出理由与推翻后果', () => {
  for (const item of suggestSurfaces()) {
    assert.ok(item.why, `${item.name} 缺理由`)
    assert.ok(item.ifOverridden, `${item.name} 缺推翻后果`)
  }
})

test('后台面的每个工具都能拿到建议', () => {
  const suggestions = suggestSurfaces()
  assert.equal(suggestions.length, toolDefinitions('backend').length)
})
