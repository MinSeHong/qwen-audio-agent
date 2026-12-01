import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { TOOLS, runTool, summarize } from '../extract-probe.mjs'
import { extractPolicy } from '../extract.mjs'

const retailDb = JSON.parse(
  readFileSync(new URL('../../domains/retail/db.json', import.meta.url), 'utf8'),
)
const airlineDb = JSON.parse(
  readFileSync(new URL('../../domains/airline/db.json', import.meta.url), 'utf8'),
)
const policyPath = new URL('../../domains/retail/policy.md', import.meta.url)

// ── 데이터 추출 로직 ──

test('list_data_values 只返回库里实际出现过的取值', () => {
  const result = runTool(retailDb, 'list_data_values', { field: 'category' })
  assert.deepEqual(result.values, ['accessory', 'apparel', 'appliance', 'digital', 'furniture'])
  // 저장소에 없는 항목은 나타나지 않아야 합니다.
  assert.ok(!result.values.includes('fresh_food'))
})

test('category 额外返回「有客户买过的」', () => {
  // '저장소에 가구 상품이 있는지'와 '고객이 가구를 구매했는지'는 다른 개념입니다. 후자가 시연 가능한 항목이며, 규칙이 통화에서 실제로 적용되려면 고객 명의 주문이
  // 존재해야 합니다.
  const result = runTool(retailDb, 'list_data_values', { field: 'category' })
  assert.ok(Array.isArray(result.purchased))
  for (const category of result.purchased) {
    assert.ok(result.values.includes(category), `买过的 ${category} 不在商品表里`)
  }
})

test('订单状态跨 orders 与 reservations 两个集合找', () => {
  assert.deepEqual(
    runTool(retailDb, 'list_data_values', { field: 'status' }).values,
    ['cancelled', 'delivered', 'pending', 'shipped'],
  )
  // 항공사의 status는 reservations 테이블에 있습니다.
  const airline = runTool(airlineDb, 'list_data_values', { field: 'status' })
  assert.ok(airline.values.length > 0, '航空域取不到 status')
})

test('航空域能查到舱位与会员等级', () => {
  assert.deepEqual(
    runTool(airlineDb, 'list_data_values', { field: 'cabin' }).values,
    ['basic_economy', 'business', 'economy'],
  )
  assert.deepEqual(
    runTool(airlineDb, 'list_data_values', { field: 'memberTier' }).values,
    ['gold', 'regular', 'silver'],
  )
})

test('不认识的字段给出可查清单，而不是空结果', () => {
  const result = runTool(retailDb, 'list_data_values', { field: 'nonsense' })
  assert.ok(result.error)
  assert.match(result.error, /category/)
})

test('count_samples 返回签收天数并带结论', () => {
  const result = runTool(retailDb, 'count_samples', { category: 'digital' })
  assert.ok(result.deliveredDays.length > 0)
  // 결론도 함께 제공해야 합니다. 단순히 일수 목록만 주면 모델이 스스로 비교해야 하므로 계산 실수를 발견하기 어렵습니다.
  assert.match(result.note, /笔已签收订单/)
  // 오름차순 정렬로 경계값을 쉽게 확인할 수 있습니다.
  const sorted = result.deliveredDays.slice().sort((a, b) => a - b)
  assert.deepEqual(result.deliveredDays, sorted)
})

test('count_samples 对没有样本的类别明说没有', () => {
  const result = runTool(retailDb, 'count_samples', { category: 'fresh_food' })
  assert.deepEqual(result.deliveredDays, [])
  assert.match(result.note, /库里没有/)
})

test('不认识的工具名不抛错，返回 error', () => {
  // 추출 과정에서 모델이 가상의 도구 이름을 만들 수 있습니다. 예외를 던지면 전체 추출 라운드가 중단되지만, 에러 메시지를 반환하면 스스로 수정할 수 있게 됩니다.
  const result = runTool(retailDb, 'drop_table', {})
  assert.ok(result.error)
})

// ── 요약 ──

test('摘要列出四类字段的取值', () => {
  const text = summarize(retailDb)
  assert.match(text, /category:/)
  assert.match(text, /status:/)
  assert.match(text, /有客户买过的 category:/)
})

test('摘要不包含库里没有的取值', () => {
  const text = summarize(retailDb)
  assert.ok(!text.includes('fresh_food'))
  assert.ok(!text.includes('refunding'))
})

test('空库的摘要是空串，不是一堆空标题', () => {
  assert.equal(summarize({}), '')
})

// ── 도구 정의 ──

test('每个工具的描述都说清了什么时候用它', () => {
  for (const tool of TOOLS) {
    const description = tool.function.description
    assert.ok(description.length > 40, `${tool.function.name} 的描述太短`)
    // 설명에는 '검색 후 무엇을 할지'를 명확히 해야 합니다. 단순히 '특정 필드 값을 검색한다'고만 하면 모델이 왜 검색해야 하는지 알 수 없습니다.
    assert.match(description, /gaps|演示不出来|确认/)
  }
})

test('field 参数用 enum 约束，不让模型自由填', () => {
  const listTool = TOOLS.find(tool => tool.function.name === 'list_data_values')
  const field = listTool.function.parameters.properties.field
  assert.ok(Array.isArray(field.enum))
  assert.ok(field.enum.includes('category'))
})

// ── 세 가지 모드의 조립 ──

// 가짜 클라이언트: 수신된 요청을 기록하고 스크립트에 따라 응답합니다. 실제 API를 호출하지 않습니다.
function fakeClient({ toolCalls = [], final = {} } = {}) {
  const seen = []
  let step = 0
  return {
    seen,
    chat: {
      completions: {
        create: async request => {
          seen.push(request)
          // 도구가 포함된 것은 탐색 라운드입니다.
          if (request.tools) {
            const batch = toolCalls[step]
            step += 1
            if (batch) {
              return {
                choices: [{
                  message: {
                    role: 'assistant',
                    content: '',
                    tool_calls: batch.map((call, index) => ({
                      id: `call_${step}_${index}`,
                      type: 'function',
                      function: { name: call.name, arguments: JSON.stringify(call.args) },
                    })),
                  },
                }],
              }
            }
            return { choices: [{ message: { role: 'assistant', content: '查完了' } }] }
          }
          return { choices: [{ message: { content: JSON.stringify(final) } }] }
        },
      },
    },
  }
}

const EMPTY_RESULT = {
  order_rules: [], category_windows: [], thresholds: [],
  enums: [], escalation_triggers: [], gaps: [], lookup_tables: [],
}

test('blind 模式不带工具，也不改 system prompt', async () => {
  const client = fakeClient({ final: EMPTY_RESULT })
  await extractPolicy(policyPath, { client, probe: 'blind', db: retailDb })
  assert.equal(client.seen.length, 1, 'blind 应该只调一次')
  assert.equal(client.seen[0].tools, undefined)
  assert.ok(!client.seen[0].messages[0].content.includes('数据库里实际存在的取值'))
})

test('summary 模式把摘要拼进 system prompt', async () => {
  const client = fakeClient({ final: EMPTY_RESULT })
  await extractPolicy(policyPath, { client, probe: 'summary', db: retailDb })
  assert.equal(client.seen.length, 1, 'summary 也只调一次')
  assert.match(client.seen[0].messages[0].content, /数据库里实际存在的取值/)
  assert.match(client.seen[0].messages[0].content, /furniture/)
})

test('tools 模式先探查再要结果', async () => {
  const client = fakeClient({
    toolCalls: [[{ name: 'list_data_values', args: { field: 'category' } }]],
    final: EMPTY_RESULT,
  })
  const result = await extractPolicy(policyPath, { client, probe: 'tools', db: retailDb })
  // 탐색 라운드 + '완료' 라운드 + 마무리 라운드
  assert.ok(client.seen.length >= 2, `实际只调了 ${client.seen.length} 次`)
  assert.deepEqual(client.seen[0].tools, TOOLS)
  // 마무리 라운드에는 도구를 포함할 수 없습니다. 실제 테스트 결과, json_object 강제 시 모델은 도구 호출을 하지 않으므로 두 가지를 동시에 적용할 수
  // 없습니다. 마무리 라운드는 JSON 형식을 강제로 지정해야 하므로 도구를 포함할 수 없습니다.
  const last = client.seen.at(-1)
  assert.equal(last.tools, undefined, '收尾轮带了 tools')
  assert.deepEqual(last.response_format, { type: 'json_object' })
  // 도구가 실제로 실행되어 결과가 대화에 반영되었습니다.
  assert.equal(result.probeCalls.length, 1)
  assert.equal(result.probeCalls[0].name, 'list_data_values')
  assert.ok(result.probeCalls[0].output.values.includes('furniture'))
})

test('探查记录带在返回值里', async () => {
  // 도구 없이 구분하기 어렵습니다. '도구를 호출하지 않았다'와 '도구를 호출했지만 효과가 없었다'는 수정 대상이 완전히 다릅니다: 전자는 도구 설명을, 후자는
  // 프롬프트를 수정해야 합니다.
  const client = fakeClient({
    toolCalls: [[
      { name: 'list_data_values', args: { field: 'category' } },
      { name: 'count_samples', args: { category: 'digital' } },
    ]],
    final: EMPTY_RESULT,
  })
  const result = await extractPolicy(policyPath, { client, probe: 'tools', db: retailDb })
  assert.equal(result.probe, 'tools')
  assert.equal(result.probeCalls.length, 2)
  assert.match(result.probeCalls[1].output.note, /已签收订单/)
})

test('没给 db 时 tools 模式退化成 blind，不报错', async () => {
  // 일부 호출자(구형 코드, 테스트)는 db를 전달하지 않습니다. 이때 시스템이 붕괴하거나 가상의 탐색 완료로 처리해서는 안 됩니다.
  const client = fakeClient({ final: EMPTY_RESULT })
  const result = await extractPolicy(policyPath, { client, probe: 'tools' })
  assert.equal(client.seen.length, 1)
  assert.equal(client.seen[0].tools, undefined)
  assert.equal(result.probeCalls.length, 0)
})

test('探查轮有上限，模型一直调工具也会停', async () => {
  // 한정 없이 두면 모델이 예산을 모두 소모할 수 있습니다.
  const forever = Array.from({ length: 50 }, () => [
    { name: 'list_data_values', args: { field: 'category' } },
  ])
  const client = fakeClient({ toolCalls: forever, final: EMPTY_RESULT })
  await extractPolicy(policyPath, { client, probe: 'tools', db: retailDb, maxRounds: 3 })
  // 탐색 3 라운드 + 정리 1 라운드
  assert.equal(client.seen.length, 4)
})

test('工具参数是坏 JSON 时不中断整轮抽取', async () => {
  const client = {
    seen: [],
    chat: {
      completions: {
        create: async request => {
          client.seen.push(request)
          if (request.tools) {
            return {
              choices: [{
                message: {
                  role: 'assistant',
                  tool_calls: [{
                    id: 'c1',
                    type: 'function',
                    function: { name: 'list_data_values', arguments: '{坏JSON' },
                  }],
                },
              }],
            }
          }
          return { choices: [{ message: { content: JSON.stringify(EMPTY_RESULT) } }] }
        },
      },
    },
  }
  const result = await extractPolicy(policyPath, {
    client, probe: 'tools', db: retailDb, maxRounds: 1,
  })
  // 파싱이 실패하면 빈 파라미터로 간주하고, 도구는 에러를 반환하며 추출은 계속 진행됩니다.
  assert.equal(result.probeCalls.length, 1)
  assert.ok(result.probeCalls[0].output.error)
})
