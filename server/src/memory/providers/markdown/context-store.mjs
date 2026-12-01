import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  replaceFileSync,
  withFileTransaction,
} from '../../../../../shared/file-transaction-lock.mjs'

const MAX_EDIT_ITEMS = 20

function text(value) {
  return String(value || '').replaceAll('\0', '').replace(/\r\n?/g, '\n')
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function publicDocument(scope, content, revisionSource = content) {
  return {
    id: `${scope}_document`,
    scope,
    content,
    format: 'markdown',
    revision: digest(revisionSource),
    editable: true,
  }
}

function exactEditMatches(content, needle) {
  const comments = [...content.matchAll(/<!--[\s\S]*?(?:-->|$)/g)].map(match => ({
    start: match.index,
    end: match.index + match[0].length,
  }))
  const matches = []
  let offset = 0
  while ((offset = content.indexOf(needle, offset)) >= 0) {
    const end = offset + needle.length
    // Template comments are not saved facts. Match visible exact fragments,
    // while still allowing an explicitly selected whole comment to be edited.
    const partialComment = comments.some(comment => (
      offset < comment.end && end > comment.start
      && !(offset <= comment.start && end >= comment.end)
    ))
    if (!partialComment) matches.push(offset)
    // Step by one, not by the needle: "- a\n- a" also starts on the second
    // line of "- a\n- a\n- a", and that overlap makes the edit ambiguous.
    offset += 1
  }
  return matches
}

function normalizeMarkdown(content) {
  const lines = text(content).split('\n')
  const seenBullets = new Set()
  return lines
    .filter(line => !/^\s*[-*+]\s*$/.test(line))
    .filter(line => {
      const match = line.match(/^\s*[-*+]\s+(.+?)\s*$/)
      if (!match) return true
      const item = match[1].replace(/\s+/g, ' ').trim()
      if (seenBullets.has(item)) return false
      seenBullets.add(item)
      return true
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()
}

export class MarkdownContextStore {
  constructor({
    filePath,
    scope,
    personalOwnerId = 'user_personal',
    maxChars = 8000,
    // maxChars는 '주입 예산'이 아니라 저장 한도입니다. 이를 초과해도 디스크에 전체 데이터를 그대로 기록하며, read()/list() 시에만 절단하고 경고만
    // 표시합니다(읽기/쓰기 양쪽에서 일관된 동작). hardMaxChars는 제어 실패를 막는 절대적 상한선으로, 오직 이 값만이 쓰기 요청을 거부합니다.
    hardMaxChars = null,
    template = '',
    onWarning = warning => console.warn(warning.message),
  } = {}) {
    this.filePath = filePath
    this.scope = scope
    this.personalOwnerId = String(personalOwnerId)
    this.maxChars = maxChars
    this.hardMaxChars = Number(hardMaxChars) > 0
      ? Number(hardMaxChars)
      : maxChars * 4
    this.template = text(template).trimEnd()
    this.onWarning = onWarning
    this.warning = null
  }

  pathFor(ownerId) {
    if (!this.filePath) return null
    const owner = String(ownerId || this.personalOwnerId)
    if (owner === this.personalOwnerId) return this.filePath
    return join(dirname(this.filePath), 'users', digest(owner), basename(this.filePath))
  }

  read(ownerId) {
    const content = this.readRaw(ownerId)
    if ([...content].length <= this.maxChars) return content
    return `${[...content].slice(0, this.maxChars).join('')}\n\n<!-- 内容过长，已截断；精确编辑前请缩小文档 -->`
  }

  readRaw(ownerId) {
    const path = this.pathFor(ownerId)
    if (!path) return ''
    try {
      const content = text(readFileSync(path, 'utf8')).trim()
      if ([...content].length > this.maxChars) {
        // 문서 상태가 예산을 초과함 (이전 쓰기 또는 외부 편집으로 인해 발생 가능) — 주입이 잘려나갈 수 있으므로, 이 상태를 상위 계층에 노출해야 하며 '성공 읽기'로
        // 지워져서는 안 됨.
        this.warn(
          `${basename(path)} 已超过注入预算 ${this.maxChars} 个字符`
          + `（当前 ${[...content].length}）：注入时会被截断。`,
          { overBudget: true },
        )
      } else {
        this.warning = null
      }
      return content
    } catch (error) {
      if (error.code === 'ENOENT') return ''
      this.warn(`无法读取 ${basename(path)}：${error.message}`)
      return ''
    }
  }

  list(ownerId) {
    const raw = this.readRaw(ownerId)
    if (!raw) return []
    const content = [...raw].length <= this.maxChars
      ? raw
      : `${[...raw].slice(0, this.maxChars).join('')}\n\n<!-- 内容过长，已截断；精确编辑前请缩小文档 -->`
    return [publicDocument(this.scope, content, raw)]
  }

  edit(ownerId, {
    edits = [],
    append = '',
    expectedRevision = '',
  } = {}) {
    const path = this.pathFor(ownerId)
    return withFileTransaction(path, () => {
      const prepared = this.prepareEdit(ownerId, { edits, append, expectedRevision })
      if (!prepared.changed) {
        return { changed: 0, document: prepared.document }
      }
      this.persist(ownerId, `${prepared.content}\n`)
      return { changed: prepared.changed, document: prepared.document }
    })
  }

  prepareEdit(ownerId, {
    edits = [],
    append = '',
    expectedRevision = '',
  } = {}) {
    const current = this.readRaw(ownerId) || this.template
    if (expectedRevision && expectedRevision !== digest(current)) {
      const error = new Error('memory document changed; read it again before editing')
      error.code = 'stale_document'
      throw error
    }
    const operations = Array.isArray(edits) ? edits.slice(0, MAX_EDIT_ITEMS) : []
    let next = current
    let changed = 0
    for (const operation of operations) {
      const oldText = text(operation?.old_text)
      const newText = text(operation?.new_text)
      if (!oldText) {
        const error = new Error('old_text is required for an exact edit')
        error.code = 'invalid_edit'
        throw error
      }
      const matches = exactEditMatches(next, oldText)
      if (matches.length !== 1) {
        const error = new Error(
          matches.length ? 'old_text must match exactly once' : 'old_text was not found',
        )
        error.code = matches.length ? 'ambiguous_edit' : 'edit_not_found'
        throw error
      }
      const offset = matches[0]
      next = next.slice(0, offset) + newText + next.slice(offset + oldText.length)
      changed += 1
    }
    const addition = text(append).trim()
    if (addition) {
      next = `${next.trimEnd()}\n\n${addition}\n`
      changed += 1
    }
    // Exact edits must not rewrite unrelated rows, comments, or placeholders.
    // Keep append-only cleanup for compatibility and the existing trailing
    // whitespace convention so returned revisions still match persisted reads.
    next = operations.length ? next.trimEnd() : normalizeMarkdown(next)
    if (!changed || next === current.trimEnd()) {
      return {
        changed: 0,
        content: current.trimEnd(),
        document: publicDocument(this.scope, current),
      }
    }
    // 절대 상한을 초과할 때만 거부: 주입 예산(maxChars)이 초과되어도 디스크에 전체 데이터를 기록하고, read()/list()에서 이를 잘라내고 경고를
    // 발생시켜 사용자가 "너무 길다"라고 기억하는 것을 방지합니다.
    if ([...next].length > this.hardMaxChars) {
      const error = new Error(
        `${basename(this.filePath)} 已超出绝对上限 ${this.hardMaxChars} 个字符，请先精简`,
      )
      error.code = 'document_too_large'
      throw error
    }
    if ([...next].length > this.maxChars) {
      this.warn(
        `${basename(this.filePath)} 已超过注入预算 ${this.maxChars} 个字符`
        + `（当前 ${[...next].length}）：内容已完整写盘，但注入时会被截断。`,
        { overBudget: true },
      )
    }
    return {
      changed,
      content: next,
      document: publicDocument(this.scope, next),
    }
  }

  persist(ownerId, content) {
    const path = this.pathFor(ownerId)
    if (!path) throw new Error('memory document is unavailable')
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const temporary = `${path}.${process.pid}.tmp`
    writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 })
    replaceFileSync(temporary, path)
    chmodSync(path, 0o600)
    // 디스크 쓰기 성공 시 I/O 관련 경고는 제거되지만, '주입 예산 초과'와 같은 여전히 유효한 상태 경고는 유지됩니다: 이는 문서의 현재 상태를 설명하며(주입이
    // 절단됨), 디스크 쓰기가 성공하더라도 사라지지 않습니다.
    if (!this.warning?.overBudget) {
      this.warning = null
    }
  }

  warn(message, { overBudget = false } = {}) {
    this.warning = { message, at: Date.now(), overBudget }
    try {
      this.onWarning?.(this.warning)
    } catch {
      // Diagnostics must not break the voice service.
    }
  }

  health() {
    return {
      ok: !this.warning,
      configured: Boolean(this.filePath),
      warning: this.warning,
    }
  }
}
