// Policy 설정 서비스의 서버 측입니다.
//
// [그것은 오직 구성만 생성하며 실행에는 참여하지 않음] 설정 대시보드에서 policy.md를 guards.json / frontend-mcp.json으로 추출하고
// 관리자가 수정한 후 내보낸 다음 executor가 다음 실행 시 새 구성을 읽습니다. 설정 대시보드는 호출의 핵심 경로에 있지 않으므로 설정 대시보드가 다운되더라도
// 호출은 정상적으로 이루어지며 오직 구성만 변경할 수 없습니다.
//
// 이는 단순한 단일 프로세스 HTTP 서비스로 충분함을 결정합니다: 고가용성은 필요하지 않으며, service와 상태 공유도 불필요합니다.

import { createServer } from 'node:http'
import { serveBrowserLocale } from '../browser-locales.mjs'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { pathToFileURL } from 'node:url'
import { extractPolicy, locatePolicyEvidence, partition } from './extract.mjs'
import { consense } from './consensus.mjs'
import { checkCoverage } from './coverage.mjs'
import { validateDatabase } from './db-validate.mjs'
import { buildFrontendMcp, overrideWarnings, suggestSurfaces } from './surfaces.mjs'
import {
  configurationDiff,
  formatJson,
  frontendConfigName,
  validateConfiguration,
} from './configuration.mjs'
import { loadGuards } from '../service/guards.mjs'
import { toolDefinitions } from '../service/tools/registry.mjs'
import { loadServiceEnvironment } from '../bootstrap/environment.mjs'

const DOMAINS = Object.freeze(['retail', 'airline'])
const DOMAIN_LABELS = Object.freeze({ retail: '零售客服', airline: '航空客服' })
const CACHE_DIR = new URL('./.cache/', import.meta.url)
const DEFAULT_RUNS = 3

function domainUrl(domain, file) {
  if (!DOMAINS.includes(domain)) return null
  return new URL(`../domains/${domain}/${file}`, import.meta.url)
}

const CONSOLE_RUNTIME = new URL('../.runtime-console/', import.meta.url)

function frontendMcpUrl(domain) {
  return new URL(`../gateway/${frontendConfigName(domain)}`, import.meta.url)
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return structuredClone(fallback)
    throw error
  }
}

function emptyFlows(domain) {
  return { version: 1, domain, rules: [] }
}

function emptyReview(domain) {
  return { version: 1, domain, updatedAt: null, items: {} }
}

// [디스크에 있는 canonical 형식 반환] /api/guards가 표시를 위해 평탄화된 tables[] 를 반환하는 것이 아닙니다. 편집기가 tables[] 를
// 직접 다시 작성하면 service가 decisions를 찾을 수 없게 됩니다 — 이는 두 가지 다른 스키마이므로 경계에서 명확히 구분해야 합니다.
export function loadConfiguration(domain, { targets = configurationTargets(domain) } = {}) {
  if (!DOMAINS.includes(domain)) throw new Error(`unknown domain: ${domain}`)
  return {
    guards: readJson(targets.guards, {}),
    flows: readJson(targets.flows, emptyFlows(domain)),
    review: readJson(targets.review, emptyReview(domain)),
    frontendMcp: readJson(targets.frontendMcp, {}),
  }
}

function frontendNames(frontendMcp) {
  return new Set(Object.keys(frontendMcp?.servers?.['customer-service']?.tools || {}))
}

function overridesFromFrontend(domain, frontendMcp) {
  const enabled = frontendNames(frontendMcp)
  const suggestions = suggestSurfaces(toolDefinitions('backend', domain))
  const overrides = {}
  for (const tool of suggestions) {
    const current = enabled.has(tool.name) ? 'frontend' : 'backend'
    if (current !== tool.suggested) overrides[tool.name] = current
  }
  return { suggestions, overrides }
}

function json(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  })
  response.end(body)
}

function text(response, status, body, type = 'text/plain; charset=utf-8') {
  response.writeHead(status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    // [캐싱 금지] 각 페이지는 매번 디스크에서 읽지만 브라우저는 이를 캐시합니다. 실제 비용: index.html을 수정한 후 새로고침하면 이전 페이지를 얻게 되어
    // 「수정한 버그가 고쳐지지 않은 것처럼 보임」으로 인해 두 번째 라운드까지 불필요하게 디버깅을 반복했습니다. 이는 개발 도구이므로 네트워크 왕복 시간을 줄이는 것이
    // 큰 이득이 되지 않습니다.
    'Cache-Control': 'no-store',
  })
  response.end(body)
}

// 추출은 한 번에 세 번의 모델 실행이 필요하며 약 1분 소요됩니다. 캐시를 파일로 저장하면 페이지를 새로고침해도 재추출이 불필요합니다 — 관리자가 인터페이스에서
// 도메인을 오가기는 일반적인 일이기 때문입니다.
function cachePath(domain, runs) {
  return new URL(`./${domain}-${runs}.json`, CACHE_DIR)
}

function readCache(domain, runs) {
  const path = cachePath(domain, runs)
  if (!existsSync(path)) return null
  try {
    const cached = JSON.parse(readFileSync(path, 'utf8'))
    // policy가 변경되면 캐시도 무효화됩니다. 그렇지 않으면 관리자가 policy를 수정한 후에도 이전 결론을 보게 됩니다.
    const current = readFileSync(domainUrl(domain, 'policy.md'), 'utf8')
    if (cached.policyLength !== current.length) return null

    // 행 번호 위치 알고리즘은 모델 결과를 독립적으로 개선할 수 있습니다. 이전 캐시에서 항공 변경 수수료의 quote는 모델이 문장을 개정한 것으로, 한때 「원문에
    // 다시 반영되지 않음」으로 표시되었습니다. 그러나 policy 테이블의 35/36 행에는 명확히 「좌석 + 금액」이 존재합니다. 매번 캐시를 읽을 때 증거를 다시
    // 보충하고 위치를 수정하면 사용자에게 모델을 다시 실행하라고 강요할 필요도 없으며 agreement도 변경하지 않습니다(1/3은 여전히 1/3 입니다).
    return refreshCachedEvidence(cached, current.split('\n'))
  } catch {
    return null
  }
}

// 재증거 또한 이전 성공 마커를 취소할 수 있어야 합니다. 그렇지 않으면 수치 매칭을 수정한 후에도 이전 캐시가 가짜 녹색으로 남아있게 됩니다.
export function refreshCachedEvidence(cached, lines) {
  const enrich = item => {
    const evidence = locatePolicyEvidence(item.kind === 'window'
      ? { ...item, value: item.days, unit: '天' } : item, lines)
    return {
      ...item,
      policyLine: evidence?.line ?? null,
      evidenceMethod: evidence?.method ?? null,
      evidenceVerified: Boolean(evidence),
      quoteVerified: evidence?.method === 'quote',
      variants: (item.variants || []).map(enrich),
    }
  }
  const agreed = []
  const disputed = (cached.disputed || []).map(enrich)
  for (const item of (cached.agreed || []).map(enrich)) {
    if (item.evidenceVerified) agreed.push(item)
    else disputed.push({ ...item, confidence: 'ambiguous', disputeKind: 'stable_but_ambiguous' })
  }
  return { ...cached, agreed, disputed }
}

function writeCache(domain, runs, payload) {
  mkdirSync(CACHE_DIR, { recursive: true })
  writeFileSync(cachePath(domain, runs), JSON.stringify(payload, null, 2))
}

async function runExtraction(domain, runs, onProgress) {
  const policyPath = domainUrl(domain, 'policy.md')
  // 데이터베이스를 모델에 전달하여 추출을 수행합니다. 그렇지 않으면 추출이 맹목적이 되어 데이터베이스 내의 두 가지 유형의 공백을 발견할 수 없습니다: 첫째,
  // 데이터베이스에는 furniture가 있지만 세부 규칙에서는 이 카테고리를 언급하지 않은 경우이며, 둘째, 주문은 8 일째에 배송되었으나 반품 창구는 7 일이므로
  // 초과된 샘플이 존재하지만 세부 규칙에서 이를 처리하는 방법을 명시하지 않은 경우입니다. 과거에는 coverage.mjs를 통해 사후 검사를 수행했으나 이는 별도의
  // 목록으로 관리되어 관리자가 직접 매핑해야 했습니다.
  const db = JSON.parse(readFileSync(domainUrl(domain, 'db.json'), 'utf8'))
  const results = []
  for (let index = 0; index < runs; index += 1) {
    onProgress?.({ done: index, total: runs })
    const extracted = await extractPolicy(policyPath, { db })
    results.push(partition(extracted))
  }
  onProgress?.({ done: runs, total: runs })
  const consensus = consense(results)
  return {
    domain,
    runs,
    policyLength: readFileSync(policyPath, 'utf8').length,
    extractedAt: new Date().toISOString(),
    ...consensus,
  }
}

// guards.json 파일의 의사결정표를 UI에서 바로 렌더링할 수 있는 행으로 펼치세요.
// 밑줄로 시작하는 키는 설명용 주석이므로 결정표 검사에서 제외한다.
function flattenGuards(domain) {
  const guards = loadGuards(domain)
  const tables = Object.entries(guards.decisions).map(([name, table]) => ({
    name,
    hitPolicy: table.hitPolicy || 'first',
    inputs: table.inputs || [],
    policyLine: table.policyLine ?? null,
    rules: (table.rules || []).map((rule, index) => ({
      index: index + 1,
      when: rule.when || {},
      then: rule.then,
      reason: rule.reason || null,
      // 어느 조건에도 일치하지 않을 때 적용할 기본 행을 화면에서 쉽게 구별하게 한다. 관리자가 이 표에서 우선 확인해야 하는 행이다.
      isCatchAll: !Object.keys(rule.when || {}).length
        || Object.values(rule.when || {}).every(value => {
          const cleaned = String(value ?? '').trim()
          return !cleaned || cleaned === '-' || cleaned === '*'
        }),
    })),
  }))
  const preconditions = Object.entries(guards.preconditions).map(([tool, rule]) => ({
    tool,
    requires: rule.requires || [],
    onMissing: rule.onMissing || 'refuse',
    message: rule.message || '',
    policyLine: rule.policyLine ?? null,
  }))
  return {
    version: guards.version,
    tables,
    preconditions,
    enums: guards.enums,
    thresholds: guards.thresholds,
  }
}

const routes = {
  'GET /api/domains': () => ({
    domains: DOMAINS.map(id => ({ id, label: DOMAIN_LABELS[id] })),
  }),

  // 정책 원본에 줄번호를 포함하여 반환합니다. 항목의 `line` 필드는 이 위치를 가리킵니다 — 규칙을 클릭하면 해당 근거로 이동해야 하므로, 그렇지 않으면 '줄번호
  // 검증' 메커니즘이 보이지 않게 됩니다.
  'GET /api/policy': (url) => {
    const domain = url.searchParams.get('domain')
    const path = domainUrl(domain, 'policy.md')
    if (!path) return { error: 'unknown domain' }
    const lines = readFileSync(path, 'utf8').split(/\r?\n/)
    return { domain, lines: lines.map((content, index) => ({ line: index + 1, content })) }
  },

  'GET /api/guards': (url) => {
    const domain = url.searchParams.get('domain')
    if (!DOMAINS.includes(domain)) return { error: 'unknown domain' }
    return { domain, ...flattenGuards(domain) }
  },

  // 새로 올린 policy의 규칙을 현재 데이터로 시연할 수 있는지 검사한다. 예를 들어 규정에 가구는 30일 이내 반품 가능하다고 써 있어도 데이터베이스에 가구가
  // 없으면 설정 변경 효과를 확인할 수 없다.
  'GET /api/coverage': (url) => {
    const domain = url.searchParams.get('domain')
    if (!DOMAINS.includes(domain)) return { error: 'unknown domain' }
    const guards = loadGuards(domain)
    const db = JSON.parse(readFileSync(domainUrl(domain, 'db.json'), 'utf8'))
    return { domain, ...checkCoverage(guards, db) }
  },

  // 현재 데이터베이스의 원본을 편집기에 미리 입력합니다.
  'GET /api/database': (url) => {
    const domain = url.searchParams.get('domain')
    if (!DOMAINS.includes(domain)) return { error: 'unknown domain' }
    return { domain, text: readFileSync(domainUrl(domain, 'db.json'), 'utf8') }
  },

  'GET /api/surfaces': (url) => {
    const domain = url.searchParams.get('domain') || 'retail'
    if (!DOMAINS.includes(domain)) return { error: 'unknown domain' }
    const currentMcp = readJson(frontendMcpUrl(domain), {})
    const current = overridesFromFrontend(domain, currentMcp)
    const overridesRaw = url.searchParams.get('overrides')
    let overrides = current.overrides
    try {
      if (overridesRaw) overrides = JSON.parse(overridesRaw)
    } catch {
      overrides = current.overrides
    }
    const suggestions = suggestSurfaces(toolDefinitions('backend', domain))
    const frontendMcp = buildFrontendMcp(suggestions, { overrides })
    if (currentMcp._note) frontendMcp._note = currentMcp._note
    // 배치를 옮기지 않은 도구는 기존의 상세 호출 설명을 유지한다. manifest의 description은 더 짧아 토글을 누를 때마다 교체하면 모델이 도구를 호출할
    // 시점을 판단하는 능력이 떨어진다.
    const currentTools = currentMcp.servers?.['customer-service']?.tools || {}
    const nextTools = frontendMcp.servers['customer-service'].tools
    for (const [name, config] of Object.entries(nextTools)) {
      if (currentTools[name]?.description) config.description = currentTools[name].description
    }
    return {
      domain,
      suggestions,
      overrides,
      // 관리자가 특정 도구를 프론트엔드로 이동시키면 어떤 결과가 발생하는지 반드시 표시해야 합니다. 그렇지 않으면 단순히 스위치를 켜는 것만 보이고 비용이나 영향은 보이지
      // 않게 됩니다.
      warnings: overrideWarnings(suggestions, overrides),
      frontendMcp,
    }
  },

  'GET /api/configuration': (url) => {
    const domain = url.searchParams.get('domain')
    if (!DOMAINS.includes(domain)) return { error: 'unknown domain' }
    return { domain, configuration: loadConfiguration(domain) }
  },

  'GET /api/extract': (url) => {
    const domain = url.searchParams.get('domain')
    const runs = Number(url.searchParams.get('runs')) || DEFAULT_RUNS
    if (!DOMAINS.includes(domain)) return { error: 'unknown domain' }
    const cached = readCache(domain, runs)
    return cached ? { cached: true, ...cached } : { cached: false, pending: true }
  },
}

// 추출 진행 상황은 SSE로 보낸다. 세 번의 모델 호출에 약 1분이 걸리므로 몇 번째 호출을 마쳤는지 화면에 표시해야 실행 중인지 멈췄는지 알 수 있다.
async function handleExtractStream(request, response, url) {
  const domain = url.searchParams.get('domain')
  const runs = Math.min(Math.max(Number(url.searchParams.get('runs')) || DEFAULT_RUNS, 1), 5)
  if (!DOMAINS.includes(domain)) {
    json(response, 400, { error: 'unknown domain' })
    return
  }
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  const send = (event, data) => {
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  const force = url.searchParams.get('force') === '1'
  if (!force) {
    const cached = readCache(domain, runs)
    if (cached) {
      send('done', { cached: true, ...cached })
      response.end()
      return
    }
  }

  try {
    const payload = await runExtraction(domain, runs, progress => send('progress', progress))
    writeCache(domain, runs, payload)
    send('done', { cached: false, ...payload })
  } catch (error) {
    // 추출 실패의 가장 흔한 원인은 API 키를 설정하지 않았기 때문입니다. 원래 메시지를 그대로 전달하면 인터페이스에는 단순히 "추출 실패"만 표시되어 원인을 알 수
    // 없으므로 사용자가 해결 방법을 찾기 어렵습니다.
    send('failed', { message: error.message })
  }
  response.end()
}

export function configurationTargets(domain) {
  return {
    guards: domainUrl(domain, 'guards.json'),
    flows: domainUrl(domain, 'flows.json'),
    review: domainUrl(domain, 'review.json'),
    frontendMcp: frontendMcpUrl(domain),
  }
}

function serialize(value) {
  return formatJson(value)
}

function atomicWrite(target, content) {
  const filename = target.pathname.split('/').pop()
  const temporary = new URL(`./.${filename}.${process.pid}.${Date.now()}.tmp`, target)
  writeFileSync(temporary, content, 'utf8')
  renameSync(temporary, target)
}

// 미리보기와 실제 적용은 같은 검증 경로를 사용한다. 브라우저에서 별도로 판정하면 미리보기에서는 저장할 수 있다고 했는데 실제 파일을 쓸 때 다른 기준으로 거부될 수
// 있다.
export function previewConfiguration(domain, proposed, options = {}) {
  if (!DOMAINS.includes(domain)) {
    return { ok: false, errors: [{ path: 'domain', message: `未知的域：${domain}` }] }
  }
  const verdict = validateConfiguration(domain, proposed)
  if (!verdict.ok) return verdict
  const current = options.current || loadConfiguration(domain, options)
  const diff = configurationDiff(current, proposed)
  const changed = Object.entries(diff)
    .filter(([, changes]) => changes.length)
    .map(([name, changes]) => ({ name, changes }))
  const { suggestions, overrides } = overridesFromFrontend(domain, proposed.frontendMcp)
  const warnings = overrideWarnings(suggestions, overrides)
  const db = options.db || JSON.parse(readFileSync(domainUrl(domain, 'db.json'), 'utf8'))
  const coverage = checkCoverage(proposed.guards, db)
  return {
    ok: true,
    changed,
    coverage,
    changeCount: changed.reduce((total, entry) => total + entry.changes.length, 0),
    warnings,
    requiresRestart: diff.frontendMcp.length ? ['gateway'] : [],
    effect: {
      guards: diff.guards.length ? '下一次工具调用立即生效' : '未修改',
      flows: diff.flows.length ? '后台 Agent 的下一个任务立即生效' : '未修改',
      frontendMcp: diff.frontendMcp.length ? '重启对应域 gateway 后生效' : '未修改',
    },
  }
}

export function applyConfiguration(domain, proposed, options = {}) {
  const { acknowledgeRisks = false } = options
  const preview = previewConfiguration(domain, proposed, options)
  if (!preview.ok) return preview
  if (preview.warnings.some(item => item.severity === 'risk') && !acknowledgeRisks) {
    return {
      ...preview,
      ok: false,
      needsRiskAcknowledgement: true,
      errors: [{ path: 'frontendMcp', message: '包含绕过批准链的高风险工具面改动，必须明确确认' }],
    }
  }
  if (!preview.changed.length) return { ...preview, ok: true, written: [], note: '配置没有变化' }

  const targets = options.targets || configurationTargets(domain)
  const runtime = options.runtime || CONSOLE_RUNTIME
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupDir = new URL(`./backups/${stamp}-${domain}/`, runtime)
  mkdirSync(backupDir, { recursive: true })
  const originals = new Map()
  const written = []
  try {
    for (const { name } of preview.changed) {
      const target = targets[name]
      const old = existsSync(target) ? readFileSync(target, 'utf8') : null
      originals.set(name, old)
      if (old !== null) writeFileSync(new URL(`./${name}.json`, backupDir), old, 'utf8')
      atomicWrite(target, serialize(proposed[name]))
      written.push(name === 'frontendMcp'
        ? `gateway/${frontendConfigName(domain)}`
        : `domains/${domain}/${name === 'review' ? 'review.json' : `${name}.json`}`)
    }
  } catch (error) {
    // 여러 파일을 동시에 제출할 때 중간에 실패하면 이미 작성된 파일들을 복원하여, guards와 flows가 반신반의 상태가 되는 것을 방지합니다.
    for (const name of [...originals.keys()].reverse()) {
      const old = originals.get(name)
      if (old !== null) atomicWrite(targets[name], old)
    }
    return { ok: false, errors: [{ path: 'write', message: error.message }] }
  }

  mkdirSync(runtime, { recursive: true })
  appendFileSync(new URL('./audit.jsonl', runtime), `${JSON.stringify({
    at: new Date().toISOString(),
    domain,
    written,
    changedPaths: Object.fromEntries(preview.changed.map(entry => [
      entry.name, entry.changes.map(change => change.path),
    ])),
  })}\n`, 'utf8')
  return {
    ...preview,
    ok: true,
    written,
    backup: `.runtime-console/backups/${stamp}-${domain}`,
    note: preview.requiresRestart.length
      ? '业务规则与流程已生效；工具面变化需重启对应域 gateway。'
      : '已应用；下一次工具调用或后台任务立即使用新配置。',
  }
}

function handleConfigurationRequest(response, body, apply) {
  const { domain, configuration, acknowledgeRisks } = body || {}
  const result = apply
    ? applyConfiguration(domain, configuration, { acknowledgeRisks })
    : previewConfiguration(domain, configuration)
  const status = result.ok ? 200 : result.needsRiskAcknowledgement ? 409 : 422
  json(response, status, result)
}

// 기존 엔트리를 호환합니다. 기존 인터페이스는 frontendMcp만 전달하며, 완전한 설정으로 병합된 후에도 동일한 검증 및 디스크 쓰기 로직을 사용합니다.
function handleExport(response, body) {
  if (!DOMAINS.includes(body?.domain)) {
    json(response, 400, { error: 'unknown domain' })
    return
  }
  const configuration = { ...loadConfiguration(body.domain), ...body }
  delete configuration.domain
  handleConfigurationRequest(response, {
    domain: body.domain,
    configuration,
    acknowledgeRisks: true,
  }, true)
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 512 * 1024) throw new Error('body too large')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

// 파싱 및 유효성 검사 수행, 디스크 쓰지 않음. 두 엔드포인트 공유 — 디스크 쓰는 쪽은 이 단계를 반드시 거쳐야 함, 그렇지 않으면 유효성 검사는 권장사항일 뿐입니다.
function validateOnly({ domain, text } = {}) {
  if (!DOMAINS.includes(domain)) return { ok: false, errors: [{ path: '', message: `未知的域：${domain}` }] }
  let parsed
  try {
    parsed = JSON.parse(text || '')
  } catch (error) {
    // JSON 문법 오류는 별도로 보고해야 합니다. 참조 끊김과 다른 문제이므로, 함께 처리하면 데이터 관계 오류로 오인될 수 있습니다.
    return { ok: false, errors: [{ path: '', message: `JSON 解析失败：${error.message}` }] }
  }
  return { domain, ...validateDatabase(domain, parsed) }
}

// 디스크를 쓰기 전에 반드시 백업해야 합니다. 관리자가 저장소를 망가뜨렸다가 되돌리려 할 때, 백업이 없으면 `git checkout`을 사용해야 하는데, 이는 설정
// 화면에서 한 나머지 모든 변경 사항도 함께 잃어버리게 됩니다.
function handleDatabaseWrite(response, body) {
  const verdict = validateOnly(body)
  if (!verdict.ok) {
    // 요청 형식은 올바르고 내용이 업무 규칙 검증에 실패했으므로 400 대신 422를 반환한다.
    json(response, 422, verdict)
    return
  }
  const target = domainUrl(body.domain, 'db.json')
  const backup = new URL(`db.backup.json`, target)
  writeFileSync(backup, readFileSync(target, 'utf8'), 'utf8')
  // 네 개의 공백으로 들여쓰기하여 창고 내 나머지 JSON 파일과 일관되게 유지합니다. 그렇지 않으면 매번 변경할 때마다 diff 결과에 포맷팅 노이즈가 가득 차게 됩니다.
  writeFileSync(target, `${JSON.stringify(JSON.parse(body.text), null, 2)}\n`, 'utf8')
  json(response, 200, {
    ok: true,
    domain: body.domain,
    // 재시작이 필요하다고 알려야 한다. 실행 중인 service는 loadDomain에서 한 번 읽은 db.json을 메모리에 저장하므로 재시작해야 새 데이터를 볼 수
    // 있다. 안내가 없으면 관리자가 저장에 실패했다고 오해할 수 있다.
    note: '已写入。跑着的 service 进程要重启才会读到新数据（会话里的库是启动时装载的）。',
    backup: 'db.backup.json',
  })
}

export function createConsoleServer() {
  return createServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`)
    const key = `${request.method} ${url.pathname}`

    try {
      if (serveBrowserLocale(request, response, url, import.meta.url)) return
      if (key === 'GET /' || key === 'GET /index.html') {
        const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8')
        text(response, 200, html, 'text/html; charset=utf-8')
        return
      }
      if (key === 'GET /api/extract/stream') {
        await handleExtractStream(request, response, url)
        return
      }
      if (key === 'POST /api/configuration/preview') {
        handleConfigurationRequest(response, await readBody(request), false)
        return
      }
      if (key === 'POST /api/configuration/apply') {
        handleConfigurationRequest(response, await readBody(request), true)
        return
      }
      if (key === 'POST /api/export') {
        handleExport(response, await readBody(request))
        return
      }
      // 검증만 하고 저장하지 않는다. 편집이 끝날 때마다 호출해 관리자가 적용을 누르기 전에 어느 제약을 위반했는지 확인할 수 있게 한다.
      if (key === 'POST /api/database/validate') {
        const body = await readBody(request)
        json(response, 200, validateOnly(body))
        return
      }
      if (key === 'POST /api/database') {
        const body = await readBody(request)
        handleDatabaseWrite(response, body)
        return
      }
      const handler = routes[key]
      if (handler) {
        json(response, 200, handler(url))
        return
      }
      json(response, 404, { error: 'not found' })
    } catch (error) {
      json(response, 500, { error: error.message })
    }
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  loadServiceEnvironment()
  const port = Number(process.env.CONSOLE_PORT || 4610)
  createConsoleServer().listen(port, () => {
    console.log(`Policy 配置台  http://127.0.0.1:${port}`)
  })
}
