import assert from 'node:assert/strict'
import test from 'node:test'
import { createConsoleServer, refreshCachedEvidence } from '../server.mjs'

// 설정 콘솔의 라우팅을 검사한다. 모델 호출에 1분 정도 걸리는 추출은 단위 테스트에서 수행하지 않으며, 추출 로직은 consensus.test.mjs의 고정
// 데이터로 확인한다. 브라우저에서 발견한 두 버그가 모두 필드 이름 불일치였으므로 여기서는 화면이 받는 데이터 구조를 검증한다.

async function withServer(probe) {
  const server = createConsoleServer()
  await new Promise(resolve => server.listen(0, resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    await probe(base)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

const get = async (base, path) => {
  const response = await fetch(`${base}${path}`)
  return { status: response.status, body: await response.json() }
}

test('旧缓存的错误金额证据被撤销并降级，抽取次数不变', () => {
  const item = {
    kind: 'threshold', name: 'refund_ceiling', value: 20, unit: '元',
    applies_to: '单笔退款', quote: '单笔退款上限2000元',
    policyLine: 1, evidenceVerified: true, quoteVerified: true, agreement: '3/3',
  }
  const cached = { agreed: [item], disputed: [] }
  const updated = refreshCachedEvidence(cached, ['单笔退款上限2000元'])
  assert.equal(updated.agreed.length, 0)
  assert.equal(updated.disputed[0].evidenceVerified, false)
  assert.equal(updated.disputed[0].policyLine, null)
  assert.equal(updated.disputed[0].agreement, '3/3')
  assert.equal(cached.agreed[0].evidenceVerified, true, '不能修改原始缓存对象')
})

test('缓存补证据不提升部分共识，其他数值版本也重新核对', () => {
  const item = {
    kind: 'threshold', name: 'change_fee_economy', value: 200, unit: '元',
    applies_to: '经济舱改签手续费', quote: '经济舱改签手续费为200元。',
    agreement: '1/3', evidenceVerified: false,
  }
  const cached = { agreed: [], disputed: [{ ...item, variants: [{
    ...item, value: 20, evidenceVerified: true, policyLine: 1,
  }] }] }
  const updated = refreshCachedEvidence(cached, ['| 经济舱 | economy | 200 元 |'])
  assert.equal(updated.agreed.length, 0)
  assert.equal(updated.disputed[0].evidenceVerified, true)
  assert.equal(updated.disputed[0].agreement, '1/3')
  assert.equal(updated.disputed[0].variants[0].evidenceVerified, false)
  assert.equal(updated.disputed[0].variants[0].policyLine, null)
})

test('首页返回 HTML', async () => {
  await withServer(async base => {
    const response = await fetch(`${base}/`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /text\/html/)
    const html = await response.text()
    assert.match(html, /Policy 配置台/)
  })
})

test('首页解释候选后果，并提供数据库快捷入口和独立滚动容器', async () => {
  await withServer(async base => {
    const response = await fetch(`${base}/`)
    const html = await response.text()
    assert.match(html, /id="workspace"/)
    assert.match(html, /id="jump-database"/)
    assert.match(html, /不处理不会改变当前 Agent/)
    assert.match(html, /不处理会怎样/)
    assert.match(html, /次抽取/)
    // policy 소스 클릭 시 오른쪽 열만 스크롤되어야 하며, scrollIntoView를 통해 왼쪽 열도 함께 이동해서는 안 됩니다.
    assert.match(html, /scrollPanelTo\(\$\('policy'\), target/)
  })
})

test('两个配置区块开头都说明上移下移调整的是什么', async () => {
  // [왜 이 테스트가 필요한가?] 상단/하단 이동은 두 블록에서 다른 의미입니다. 의사결정표에서는 고정 우선순위이므로 패치라인을 위로 옮기면 전체 표가 단락됩니다.
  // 프로세스 규칙은 프롬프트 내 순서일 뿐입니다. 인터페이스에 설명하지 않으면 관리자가 양쪽이 같다고 착각합니다.
  await withServer(async base => {
    const html = await (await fetch(`${base}/`)).text()
    assert.match(html, /行序 = 优先级/)
    assert.match(html, /必须留在最后一行/)
    assert.match(html, /写进 prompt 的先后顺序/)
  })
})

test('域列表两个都在', async () => {
  await withServer(async base => {
    const { body } = await get(base, '/api/domains')
    assert.deepEqual(body.domains.map(item => item.id), ['retail', 'airline'])
  })
})

test('policy 原文按行返回，行号从 1 开始', async () => {
  await withServer(async base => {
    const { body } = await get(base, '/api/policy?domain=retail')
    assert.ok(body.lines.length > 50)
    assert.equal(body.lines[0].line, 1)
    // 인터페이스는 line 필드를 통해 이동하므로, 줄 번호는 연속되어야 합니다.
    assert.equal(body.lines[17].line, 18)
  })
})

test('未知域不返回文件内容', async () => {
  await withServer(async base => {
    const { body } = await get(base, '/api/policy?domain=../../../etc/passwd')
    assert.ok(body.error, '未知域必须被拒绝')
    assert.equal(body.lines, undefined)
  })
})

test('决策表摊平后带兜底行标记', async () => {
  await withServer(async base => {
    const { body } = await get(base, '/api/guards?domain=airline')
    assert.equal(body.tables.length, 7)
    const baggage = body.tables.find(table => table.name === 'free_baggage_allowance')
    assert.deepEqual(baggage.inputs, ['memberTier', 'cabin'])
    assert.equal(baggage.rules.length, 10)
    // 화면에서 기본 행을 구분할 수 있어야 한다. 어떤 규칙도 맞지 않는 입력을 어떻게 처리할지 결정하므로 관리자가 우선 확인해야 하는 행이다.
    const catchAll = baggage.rules.filter(rule => rule.isCatchAll)
    assert.equal(catchAll.length, 1)
    assert.equal(catchAll[0].index, 10, '兜底行应是最后一行')
  })
})

test('注释键不会被当成决策表送到界面', async () => {
  await withServer(async base => {
    const { body } = await get(base, '/api/guards?domain=airline')
    for (const table of body.tables) {
      assert.ok(!table.name.startsWith('_'), `${table.name} 是注释键`)
    }
  })
})

test('前置条件带 policy 行号，界面才能跳转', async () => {
  await withServer(async base => {
    const { body } = await get(base, '/api/guards?domain=retail')
    assert.ok(body.preconditions.length >= 5)
    for (const rule of body.preconditions) {
      assert.equal(typeof rule.policyLine, 'number', `${rule.tool} 缺行号`)
      assert.ok(rule.requires.length)
    }
  })
})

test('工具面建议带 suggested 与 ifOverridden 两个字段', async () => {
  await withServer(async base => {
    const { body } = await get(base, '/api/surfaces')
    assert.equal(body.suggestions.length, 9)
    for (const tool of body.suggestions) {
      // [이 두 필드명은 브라우저 테스트에서 발견한 함정입니다.] UI에서 surface / message로 기억해 작성했는데, 인터페이스에서는 undefined가
      // 가득했습니다.
      assert.ok(['frontend', 'backend'].includes(tool.suggested), `${tool.name} 缺 suggested`)
      assert.equal(typeof tool.why, 'string')
      assert.equal(typeof tool.ifOverridden, 'string', `${tool.name} 缺 ifOverridden`)
    }
  })
})

test('把写库工具挪到前台会给出 risk 级警告', async () => {
  await withServer(async base => {
    const overrides = encodeURIComponent(JSON.stringify({ cancel_order: 'frontend' }))
    const { body } = await get(base, `/api/surfaces?overrides=${overrides}`)
    assert.equal(body.warnings.length, 1)
    const warning = body.warnings[0]
    assert.equal(warning.name, 'cancel_order')
    assert.equal(warning.severity, 'risk')
    // 인터페이스는 detail을 읽으며 message를 읽지 않습니다.
    assert.equal(typeof warning.detail, 'string')
    assert.match(warning.detail, /auth_required|批准|确认/)
  })
})

test('把只读工具挪到后台只是 slowdown，不是 risk', async () => {
  await withServer(async base => {
    const overrides = encodeURIComponent(JSON.stringify({ identity_status: 'backend' }))
    const { body } = await get(base, `/api/surfaces?overrides=${overrides}`)
    assert.equal(body.warnings[0].severity, 'slowdown')
    assert.match(body.warnings[0].detail, /延迟|静默|拖慢/)
  })
})

test('掩盖会反映到导出的白名单里', async () => {
  await withServer(async base => {
    const plain = (await get(base, '/api/surfaces')).body
    const overrides = encodeURIComponent(JSON.stringify({ cancel_order: 'frontend' }))
    const moved = (await get(base, `/api/surfaces?overrides=${overrides}`)).body
    // frontend-mcp.json의 구조는 servers['customer-service'].tools 입니다. 화이트리스트가 최상단에 있지 않은 이유는 상류
    // 게이트웨이가 결정하기 때문에 우리가 선택할 수 없습니다.
    const listOf = mcp => Object.keys(mcp.servers['customer-service'].tools)
    assert.ok(!listOf(plain.frontendMcp).includes('cancel_order'))
    assert.ok(listOf(moved.frontendMcp).includes('cancel_order'),
      '挪到前台后必须出现在白名单里，否则开关是假的')
  })
})

test('导出的白名单结构与 gateway 期望的一致', async () => {
  await withServer(async base => {
    const { body } = await get(base, '/api/surfaces')
    const mcp = body.frontendMcp
    assert.equal(mcp.version, 1)
    const server = mcp.servers['customer-service']
    assert.equal(server.enabled, true)
    // url은 .env에서 주입되는 플레이스홀더로 남겨둡니다. 내보낸 설정 파일에는 로컬 포트를 하드코딩하지 않아야 합니다.
    assert.match(server.url, /\$\{[A-Z_]+\}/)
    for (const [name, entry] of Object.entries(server.tools)) {
      assert.equal(entry.enabled, true, `${name} 没启用`)
      assert.ok(entry.description, `${name} 缺描述`)
    }
  })
})

test('坏掉的 overrides 参数不会让服务崩', async () => {
  await withServer(async base => {
    const { status, body } = await get(base, '/api/surfaces?overrides=not-json')
    assert.equal(status, 200)
    assert.equal(body.suggestions.length, 9)
  })
})

test('完整配置端点返回 canonical guards、flows 与人工裁决', async () => {
  await withServer(async base => {
    const { body } = await get(base, '/api/configuration?domain=airline')
    assert.ok(body.configuration.guards.decisions.refundable)
    assert.ok(Array.isArray(body.configuration.flows.rules))
    assert.equal(body.configuration.review.domain, 'airline')
    assert.ok(body.configuration.frontendMcp.servers['customer-service'])
    // 이곳에는 표 표시용 tables[] 대신 decisions{}를 사용해야 한다.
    assert.equal(body.configuration.guards.tables, undefined)
  })
})

test('工具面建议按域生成，航空不再拿到零售工具', async () => {
  await withServer(async base => {
    const retail = (await get(base, '/api/surfaces?domain=retail')).body
    const airline = (await get(base, '/api/surfaces?domain=airline')).body
    const names = value => value.suggestions.map(item => item.name)
    assert.ok(names(retail).includes('return_items'))
    assert.ok(!names(retail).includes('update_flights'))
    assert.ok(names(airline).includes('update_flights'))
    assert.ok(!names(airline).includes('return_items'))
  })
})

test('完整配置预览会拒绝没有兜底行的表', async () => {
  await withServer(async base => {
    const configuration = (await get(base, '/api/configuration?domain=retail')).body.configuration
    configuration.guards.decisions.refund_authority.rules = [
      { when: { amount: '> 2000' }, then: 'escalate' },
    ]
    const response = await fetch(`${base}/api/configuration/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'retail', configuration }),
    })
    assert.equal(response.status, 422)
    const result = await response.json()
    assert.equal(result.ok, false)
    assert.ok(result.errors.some(error => /catch-all/.test(error.message)))
  })
})

test('没有变化时应用是 no-op，不创建无意义备份', async () => {
  await withServer(async base => {
    const configuration = (await get(base, '/api/configuration?domain=retail')).body.configuration
    const response = await fetch(`${base}/api/configuration/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'retail', configuration }),
    })
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.deepEqual(result.written, [])
    assert.match(result.note, /没有变化/)
  })
})

test('未知路由返回 404', async () => {
  await withServer(async base => {
    const { status } = await get(base, '/api/nope')
    assert.equal(status, 404)
  })
})

test('导出拒绝未知域，不写任何文件', async () => {
  await withServer(async base => {
    const response = await fetch(`${base}/api/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'nope', guards: { hacked: true } }),
    })
    assert.equal(response.status, 400)
  })
})
