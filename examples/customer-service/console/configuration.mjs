import { validateTable } from '../service/decision-table.mjs'
import { allToolNames } from '../service/tools/registry.mjs'

export const REVIEW_STATUS = Object.freeze([
  'accepted', 'rejected', 'policy_gap', 'data_gap',
])

export function frontendConfigName(domain) {
  return domain === 'airline' ? 'frontend-mcp.airline.json' : 'frontend-mcp.json'
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function issue(errors, path, message) {
  errors.push({ path, message })
}

function uncommentedEntries(value) {
  return Object.entries(value || {}).filter(([key]) => !key.startsWith('_'))
}

export function validateGuardsDocument(domain, guards) {
  const errors = []
  if (!isObject(guards)) return { ok: false, errors: [{ path: 'guards', message: '必须是对象' }] }
  if (guards.domain !== domain) issue(errors, 'guards.domain', `必须等于当前域 ${domain}`)
  if (!isObject(guards.decisions)) issue(errors, 'guards.decisions', '必须是对象')
  if (!isObject(guards.preconditions)) issue(errors, 'guards.preconditions', '必须是对象')
  if (!isObject(guards.enums)) issue(errors, 'guards.enums', '必须是对象')
  if (guards.thresholds !== undefined && !isObject(guards.thresholds)) {
    issue(errors, 'guards.thresholds', '必须是对象')
  }

  for (const [name, table] of uncommentedEntries(guards.decisions)) {
    try {
      validateTable(table, `${domain}.${name}`)
    } catch (error) {
      issue(errors, `guards.decisions.${name}`, error.message)
      continue
    }
    if (!Array.isArray(table.inputs) || table.inputs.some(input => typeof input !== 'string' || !input)) {
      issue(errors, `guards.decisions.${name}.inputs`, '必须是非空字段名数组')
    }
    for (const [index, rule] of (table.rules || []).entries()) {
      if (!isObject(rule.when)) {
        issue(errors, `guards.decisions.${name}.rules[${index}].when`, '必须是条件对象')
      }
    }
  }

  const knownTools = new Set(allToolNames(domain))
  for (const [tool, rule] of uncommentedEntries(guards.preconditions)) {
    if (!knownTools.has(tool)) {
      issue(errors, `guards.preconditions.${tool}`, `当前域没有工具 ${tool}`)
    }
    if (!isObject(rule) || !Array.isArray(rule.requires) || !rule.requires.length) {
      issue(errors, `guards.preconditions.${tool}.requires`, '至少声明一个会话事实')
    }
    if (rule?.onMissing && !['refuse', 'warn'].includes(rule.onMissing)) {
      issue(errors, `guards.preconditions.${tool}.onMissing`, '只支持 refuse 或 warn')
    }
  }

  for (const [name, values] of uncommentedEntries(guards.enums)) {
    if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) {
      issue(errors, `guards.enums.${name}`, '必须是字符串数组')
    } else if (new Set(values).size !== values.length) {
      issue(errors, `guards.enums.${name}`, '不能包含重复值')
    }
  }
  for (const [name, value] of uncommentedEntries(guards.thresholds)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      issue(errors, `guards.thresholds.${name}`, '必须是有限数字')
    }
  }
  return { ok: errors.length === 0, errors }
}

export function validateFlowsDocument(domain, flows) {
  const errors = []
  if (!isObject(flows)) return { ok: false, errors: [{ path: 'flows', message: '必须是对象' }] }
  if (flows.domain !== domain) issue(errors, 'flows.domain', `必须等于当前域 ${domain}`)
  if (!Array.isArray(flows.rules)) {
    issue(errors, 'flows.rules', '必须是数组')
    return { ok: false, errors }
  }
  const ids = new Set()
  for (const [index, rule] of flows.rules.entries()) {
    const path = `flows.rules[${index}]`
    if (!isObject(rule)) {
      issue(errors, path, '必须是对象')
      continue
    }
    if (typeof rule.id !== 'string' || !rule.id.trim()) issue(errors, `${path}.id`, '不能为空')
    else if (ids.has(rule.id)) issue(errors, `${path}.id`, `重复 id：${rule.id}`)
    else ids.add(rule.id)
    if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') {
      issue(errors, `${path}.enabled`, '必须是布尔值')
    }
    if (typeof rule.before !== 'string' || !rule.before.trim()) issue(errors, `${path}.before`, '不能为空')
    if (typeof rule.after !== 'string' || !rule.after.trim()) issue(errors, `${path}.after`, '不能为空')
    if (String(rule.before || '').trim() === String(rule.after || '').trim()) {
      issue(errors, path, '前置动作和后续动作不能相同')
    }
    if (rule.policyLine !== undefined
      && (!Number.isInteger(rule.policyLine) || rule.policyLine < 1)) {
      issue(errors, `${path}.policyLine`, '必须是正整数')
    }
  }
  return { ok: errors.length === 0, errors }
}

export function validateReviewDocument(domain, review) {
  const errors = []
  if (!isObject(review)) return { ok: false, errors: [{ path: 'review', message: '必须是对象' }] }
  if (review.domain !== domain) issue(errors, 'review.domain', `必须等于当前域 ${domain}`)
  if (!isObject(review.items)) {
    issue(errors, 'review.items', '必须是对象')
    return { ok: false, errors }
  }
  for (const [key, entry] of Object.entries(review.items)) {
    if (!isObject(entry)) {
      issue(errors, `review.items.${key}`, '必须是对象')
      continue
    }
    if (!REVIEW_STATUS.includes(entry.status)) {
      issue(errors, `review.items.${key}.status`, `只支持 ${REVIEW_STATUS.join(' / ')}`)
    }
    if (!isObject(entry.item)) issue(errors, `review.items.${key}.item`, '必须保留管理员裁决时看到的候选项')
  }
  return { ok: errors.length === 0, errors }
}

export function validateFrontendMcpDocument(domain, frontendMcp) {
  const errors = []
  if (!isObject(frontendMcp)) {
    return { ok: false, errors: [{ path: 'frontendMcp', message: '必须是对象' }] }
  }
  const server = frontendMcp.servers?.['customer-service']
  if (!isObject(server)) issue(errors, 'frontendMcp.servers.customer-service', '缺少客服 MCP server')
  const tools = server?.tools
  if (!isObject(tools)) issue(errors, 'frontendMcp.servers.customer-service.tools', '必须是对象')
  const known = new Set(allToolNames(domain))
  for (const [name, config] of Object.entries(tools || {})) {
    if (!known.has(name)) issue(errors, `frontendMcp.tools.${name}`, `当前域没有工具 ${name}`)
    if (!isObject(config) || config.enabled !== true) {
      issue(errors, `frontendMcp.tools.${name}`, '前台名单中的工具必须 enabled=true')
    }
  }
  return { ok: errors.length === 0, errors }
}

export function validateConfiguration(domain, configuration) {
  const parts = [
    validateGuardsDocument(domain, configuration?.guards),
    validateFlowsDocument(domain, configuration?.flows),
    validateReviewDocument(domain, configuration?.review),
    validateFrontendMcpDocument(domain, configuration?.frontendMcp),
  ]
  const errors = parts.flatMap(part => part.errors)
  return { ok: errors.length === 0, errors }
}

function scalar(value) {
  if (value === undefined) return '（不存在）'
  if (isObject(value) || Array.isArray(value)) return JSON.stringify(value)
  return String(value)
}

export function diffDocuments(before, after, prefix = '', output = []) {
  if (Object.is(before, after)) return output
  if (Array.isArray(before) || Array.isArray(after)) {
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      output.push({ path: prefix || 'root', before: scalar(before), after: scalar(after) })
    }
    return output
  }
  if (isObject(before) && isObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])
    for (const key of [...keys].sort()) {
      diffDocuments(before[key], after[key], prefix ? `${prefix}.${key}` : key, output)
    }
    return output
  }
  output.push({ path: prefix || 'root', before: scalar(before), after: scalar(after) })
  return output
}

export function configurationDiff(current, proposed) {
  return {
    guards: diffDocuments(current.guards, proposed.guards),
    flows: diffDocuments(current.flows, proposed.flows),
    review: diffDocuments(current.review, proposed.review),
    frontendMcp: diffDocuments(current.frontendMcp, proposed.frontendMcp),
  }
}

// 파일에 다시 저장할 때의 직렬화.
//
// [JSON.stringify(value, null, 2)를 사용할 수 없습니다.] 이는 각 배열과 각 객체를 여러 줄로 펼칩니다. 실제 테스트: 설정 대시보드에서
// 하나의 규칙의 한 값을 수정하면 guards.json에서 454 줄의 diff가 발생합니다 — 손으로 작성한 '한 줄에 한 규칙' 표가 한 개당 한 개의 중괄호로
// 폭발합니다.
//
// 이 파일은 사람이 읽고 검토하고 직접 고칠 수 있어야 하며 _note도 그런 목적으로 작성됐다. 작은 수정마다 수백 줄의 형식 차이가 생기면 코드 리뷰에서 실제
// 변경 사항을 알아보기 어렵다.
//
// 짧은 구조는 한 줄로 저장하고 길이 제한을 넘을 때만 펼친다. 중국어가 많은 파일의 정확한 표시 너비를 구하려면 문자 너비표가 필요하다. 여기서는 글자 수만으로도
// 읽기 좋은 줄 길이를 유지할 수 있다.
const INLINE_BUDGET = 100

function oneLine(value) {
  if (Array.isArray(value)) return `[${value.map(oneLine).join(', ')}]`
  if (isObject(value)) {
    const entries = Object.entries(value)
    if (!entries.length) return '{}'
    return `{ ${entries.map(([key, item]) => `${JSON.stringify(key)}: ${oneLine(item)}`).join(', ')} }`
  }
  return JSON.stringify(value)
}

function render(value, indent) {
  // 기본형은 길이 제한을 검사하기 전에 반환한다. 긴 문자열에 아래의 Object.entries를 적용하면 {"0":"가","1":"c",…}처럼 글자를 키별로 나눈
  // 객체가 되어 설정이 조용히 손상된다. 소매 도메인의 _note가 131자로 제한을 넘을 때 실제로 발생했다.
  if (!Array.isArray(value) && !isObject(value)) return oneLine(value)
  const compact = oneLine(value)
  if (indent.length + compact.length <= INLINE_BUDGET) return compact
  const inner = `${indent}  `
  if (Array.isArray(value)) {
    const items = value.map(item => `${inner}${render(item, inner)}`)
    return `[\n${items.join(',\n')}\n${indent}]`
  }
  const items = Object.entries(value)
    .map(([key, item]) => `${inner}${JSON.stringify(key)}: ${render(item, inner)}`)
  return `{\n${items.join(',\n')}\n${indent}}`
}

export function formatJson(value) {
  return `${render(value, '')}\n`
}
