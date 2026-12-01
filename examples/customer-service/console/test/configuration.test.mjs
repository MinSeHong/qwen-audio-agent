import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import {
  configurationDiff,
  formatJson,
  frontendConfigName,
  validateConfiguration,
  validateFlowsDocument,
  validateGuardsDocument,
} from '../configuration.mjs'
import { applyConfiguration, loadConfiguration, previewConfiguration } from '../server.mjs'
import { formatFlowPrompt, loadFlowsFrom } from '../../agent/flows.mjs'

const clone = value => JSON.parse(JSON.stringify(value))

test('两个域当前的完整配置都能通过应用前校验', () => {
  for (const domain of ['retail', 'airline']) {
    const configuration = loadConfiguration(domain)
    const result = validateConfiguration(domain, configuration)
    assert.equal(result.ok, true, `${domain}: ${JSON.stringify(result.errors)}`)
  }
})

test('航空工具面写入航空文件，不能再覆盖零售文件', () => {
  assert.equal(frontendConfigName('retail'), 'frontend-mcp.json')
  assert.equal(frontendConfigName('airline'), 'frontend-mcp.airline.json')
})

test('跨域工具不能进入前台白名单', () => {
  const configuration = loadConfiguration('airline')
  configuration.frontendMcp.servers['customer-service'].tools.return_items = {
    enabled: true,
    description: '这是零售工具，航空域不该接受',
  }
  const result = validateConfiguration('airline', configuration)
  assert.equal(result.ok, false)
  assert.ok(result.errors.some(error => error.path.includes('return_items')))
})

test('决策表没有兜底行时预览失败，不会留到通话中才炸', () => {
  const configuration = loadConfiguration('retail')
  const broken = clone(configuration.guards)
  broken.decisions.refund_authority.rules = [
    { when: { amount: '> 2000' }, then: 'escalate' },
  ]
  const result = validateGuardsDocument('retail', broken)
  assert.equal(result.ok, false)
  assert.match(result.errors[0].message, /catch-all/)
})

test('流程规则拒绝重复 id 和空步骤', () => {
  const result = validateFlowsDocument('retail', {
    version: 1,
    domain: 'retail',
    rules: [
      { id: 'same', before: '', after: '办理' },
      { id: 'same', before: '核验', after: '办理' },
    ],
  })
  assert.equal(result.ok, false)
  assert.ok(result.errors.some(error => /before/.test(error.path)))
  assert.ok(result.errors.some(error => /重复 id/.test(error.message)))
})

test('配置 diff 给出可审计的字段路径', () => {
  const before = loadConfiguration('airline')
  const after = clone(before)
  after.guards.decisions.change_fee.rules[1].then = 250
  after.flows.rules[0].after = '办理改签'
  const diff = configurationDiff(before, after)
  assert.ok(diff.guards.some(change => change.path === 'decisions.change_fee.rules'))
  assert.ok(diff.flows.some(change => change.path === 'rules'))
})

test('未修改的完整配置预览为零变化', () => {
  const configuration = loadConfiguration('retail')
  const result = previewConfiguration('retail', configuration)
  assert.equal(result.ok, true)
  assert.equal(result.changeCount, 0)
})

test('应用配置会原子写入 guards 与 flows，并留下备份和审计', t => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-service-config-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = name => pathToFileURL(join(dir, name))
  const targets = {
    guards: target('guards.json'),
    flows: target('flows.json'),
    review: target('review.json'),
    frontendMcp: target('frontend-mcp.json'),
  }
  const current = loadConfiguration('retail')
  for (const [name, url] of Object.entries(targets)) {
    writeFileSync(url, JSON.stringify(current[name]))
  }
  const proposed = clone(current)
  proposed.guards.decisions.refund_authority.rules[0].when.amount = '> 2500'
  proposed.flows.rules[0].after = '办理新的业务'
  const result = applyConfiguration('retail', proposed, {
    current,
    targets,
    runtime: pathToFileURL(`${join(dir, 'runtime')}/`),
    db: JSON.parse(readFileSync(new URL('../../domains/retail/db.json', import.meta.url))),
  })
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.deepEqual(result.written, [
    'domains/retail/guards.json',
    'domains/retail/flows.json',
  ])
  assert.equal(JSON.parse(readFileSync(targets.guards)).decisions
    .refund_authority.rules[0].when.amount, '> 2500')
  assert.equal(JSON.parse(readFileSync(targets.flows)).rules[0].after, '办理新的业务')
  assert.ok(result.backup)
  assert.match(readFileSync(target('runtime/audit.jsonl'), 'utf8'), /refund_authority/)
})

// formatJson은 긴 문자열을 손상시키지 않아야 한다. 이전에는 길이부터 확인해 제한을 넘은 문자열을 객체처럼 펼쳤고, Object.entries가
// {"0":"가","1":" ",…} 같은 문자 표로 나눴다. 소매 도메인의 131자 _note가 이 경우에 해당했다. 적용 성공으로 표시돼도 파일의 설명은 이미
// 손상돼 있었으므로 이 테스트로 확인한다.
test('长字符串不会被序列化器拆成字符对象', () => {
  // [길이 제한이 실제로 초과되어야 합니다] 첫 번째 버전에서는 이 부분이 72 자로만 되어 있어 전체 객체가 한 줄에 담겨서 버그가 발생할 수 있는 확장 분기를 전혀
  // 거치지 않았습니다. 백업 로직을 제거해도 여전히 통과했습니다. 반증을 통해야 이 항목이 허위임을 발견했습니다.
  const long = '这是一条长到必须超过行内预算的说明文字，'.repeat(8)
  assert.ok(long.length > 100, '用例本身要越过预算，否则测不到那个分支')
  const value = { _note: long, version: 1 }
  const written = formatJson(value)
  assert.deepEqual(JSON.parse(written), value)
  assert.equal(typeof JSON.parse(written)._note, 'string')
})

test('序列化器让短结构留在一行，长结构才展开', () => {
  assert.equal(formatJson({ when: { status: 'shipped' }, then: 'refuse' }).trim(),
    '{ "when": { "status": "shipped" }, "then": "refuse" }')
  assert.match(formatJson({ rules: Array.from({ length: 8 },
    (unused, index) => ({ when: { amount: `> ${index}00` }, then: 'escalate' })) }), /\n/)
})

// 반환 시 수기된 간결한 포맷이 깨지지 않아야 합니다. 실제 검증 결과: JSON.stringify(value, null, 2)를 사용할 때
// airline/guards.json에서 하나의 값만 변경해도 328 줄의 변경 사항이 발생했습니다. 이는 '설정 가독성'이라는 요구사항을 없애는 것과 같습니다.
test('写回真实 guards.json 不丢语义，也不让 diff 爆炸', () => {
  for (const domain of ['retail', 'airline']) {
    const path = new URL(`../../domains/${domain}/guards.json`, import.meta.url)
    const original = readFileSync(path, 'utf8')
    const parsed = JSON.parse(original)
    const written = formatJson(parsed)
    assert.deepEqual(JSON.parse(written), parsed, `${domain} 写回后语义变了`)
    const grew = written.split('\n').length - original.split('\n').length
    assert.ok(grew <= 4, `${domain} 写回后行数多了 ${grew} 行，排版被炸开了`)
  }
})

// [이 테스트는 사용자가 실제로 원하는 작업을 검증합니다] 관리자가 설정대에서 순서 후보를 판결하고 적용하면, 백엔드 에이전트의 프롬프트에 해당 제약이 추가되어야
// 합니다. 이는 누구도 파일을 수동으로 수정하지 않아도 됩니다. 이전 테스트는 '설정 파일이 실행기를 구동할 수 있음'만 증명했을 뿐입니다. 이는 별개의 문제이며,
// 파일은 제가 직접 작성했고 어떤 테스트도 '인터페이스상의 판결 → 디스크 저장 → 에이전트'라는 전체 흐름을 거치지 않았습니다.
test('裁决一条顺序候选并应用后，后台 Agent 的 prompt 里就多出这条约束', t => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-service-loop-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = name => pathToFileURL(join(dir, name))
  const targets = {
    guards: target('guards.json'),
    flows: target('flows.json'),
    review: target('review.json'),
    frontendMcp: target('frontend-mcp.json'),
  }
  const current = loadConfiguration('airline')
  for (const [name, url] of Object.entries(targets)) {
    writeFileSync(url, formatJson(current[name]))
  }
  const before = formatFlowPrompt(loadFlowsFrom(join(dir, 'flows.json'), 'airline'))
  assert.doesNotMatch(before, /确认候选航班有余位/)

  // 설정 콘솔에서 순서 후보 하나를 수락하면 업무 흐름 규칙 하나가 생성된다.
  const key = 'order:先确认候选航班有余位 → 再出票'
  const proposed = clone(current)
  proposed.review.items[key] = {
    status: 'accepted',
    item: { kind: 'order', before: '确认候选航班有余位', after: '出票' },
    updatedAt: new Date().toISOString(),
  }
  proposed.flows.rules.push({
    id: 'review-seat-first',
    enabled: true,
    before: '确认候选航班有余位',
    after: '出票',
    sourceKey: key,
  })

  const preview = previewConfiguration('airline', proposed, { current, db: null })
  assert.equal(preview.ok, true, JSON.stringify(preview.errors))
  assert.equal(preview.effect.flows, '后台 Agent 的下一个任务立即生效')

  const applied = applyConfiguration('airline', proposed, {
    current,
    targets,
    runtime: pathToFileURL(`${join(dir, 'runtime')}/`),
    db: null,
  })
  assert.equal(applied.ok, true, JSON.stringify(applied.errors))

  // 디스크에 저장된 후 다시 읽기 — 이 단계에서는 메모리 내 초안을 사용하지 말고 반드시 실제 파일에서 읽어야 합니다.
  const after = formatFlowPrompt(loadFlowsFrom(join(dir, 'flows.json'), 'airline'))
  assert.match(after, /先「确认候选航班有余位」，再「出票」/)
  assert.equal(JSON.parse(readFileSync(targets.review)).items[key].status, 'accepted')
})

// 반면: 판결을 취소한 후 해당 제약은 프롬프트에서 사라져야 합니다. 단순히 '추가 가능'만 확인하는 것은 부족합니다. 추가는 되지만 제거할 수 없다면 관리자가 한
// 번 실수하면 되돌릴 방법이 없습니다.
test('撤销裁决并应用后，这条约束从 Agent prompt 里消失', t => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-service-undo-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = name => pathToFileURL(join(dir, name))
  const targets = {
    guards: target('guards.json'),
    flows: target('flows.json'),
    review: target('review.json'),
    frontendMcp: target('frontend-mcp.json'),
  }
  const key = 'order:先确认候选航班有余位 → 再出票'
  const seeded = clone(loadConfiguration('airline'))
  seeded.review.items[key] = { status: 'accepted', item: { kind: 'order' }, updatedAt: null }
  seeded.flows.rules.push({
    id: 'review-seat-first', enabled: true,
    before: '确认候选航班有余位', after: '出票', sourceKey: key,
  })
  for (const [name, url] of Object.entries(targets)) {
    writeFileSync(url, formatJson(seeded[name]))
  }
  assert.match(formatFlowPrompt(loadFlowsFrom(join(dir, 'flows.json'), 'airline')), /确认候选航班有余位/)

  const undone = clone(seeded)
  delete undone.review.items[key]
  undone.flows.rules = undone.flows.rules.filter(rule => rule.sourceKey !== key)
  const applied = applyConfiguration('airline', undone, {
    current: seeded,
    targets,
    runtime: pathToFileURL(`${join(dir, 'runtime')}/`),
    db: null,
  })
  assert.equal(applied.ok, true, JSON.stringify(applied.errors))
  assert.doesNotMatch(formatFlowPrompt(loadFlowsFrom(join(dir, 'flows.json'), 'airline')),
    /确认候选航班有余位/)
})
