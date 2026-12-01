// 내장 자료 저장소 — 사용자가 제공한 정책/수칙/교재를 디스크에 저장하고, 요약이 포함된 목록을 함께 관리합니다.
//
// 로컬 파일과 인덱스만 담당하며, Realtime, KnowledgeProvider 또는 백그라운드 세션은 모릅니다. LocalKnowledgeProvider는
// 애플리케이션 레이어에서 이를 조합하여 Markdown 단편을 직접 읽어서 기본 검색을 수행합니다. 자료와 인덱스는 공유 사용자 데이터이며, 디렉토리는 호스트가
// 주입하므로 백그라운드 워크스페이스 레이아웃에 의존하지 않습니다.
//
// ★ 자료는 MEMORY.md에 포함되지 않습니다. 이는 '지식 ≠ 기억'이라는 경계입니다: 매뉴얼은 외부의, 정적인, 다수 사용자가 공유하는 지식이며,
// memory는 이 사용자의 진화하는 개인 사실입니다. 이를 혼동시키면 두 가지 결과가 발생합니다 — MEMORY.md의
// 8000 자의 예산이 한 권의 매뉴얼로 다 소진되었다. 통합 작업은 매뉴얼 내용을 '정리'하는 것이지만, 이는 재작성과 삭제를 수반하므로 규칙에 적용하면 재앙이다.
//
// ★ 민감 정보 게이트 통과. 기억 측면의 게이트는 '비밀번호', '인증 코드'를 민감 정보로 판정하지만, 매뉴얼에 이러한 단어가 등장하는 것은 정상적인 현상입니다
// ('비밀번호 재설정 프로세스', '인증 코드 유효 기간'). 자료는 사용자가 능동적으로 도입한 문서이므로 대화에서 추론된 결과가 아니며, 기억 측면의 기준을
// 적용하면 광범위한 오검출이 발생합니다. 요약 (LLM 생성)은 여전히 게이트 통과가 필요합니다.

import { createHash, randomUUID } from 'node:crypto'
import {
  constants,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { basename, dirname, extname, join, parse, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withFileTransaction } from '../../../../../shared/file-transaction-lock.mjs'
import { JsonSnapshotStore } from '../../../core/json-snapshot-store.mjs'

const FILE_VERSION = 1
const MAX_ENTRIES_PER_OWNER = 40
const MAX_FILE_BYTES = 10 * 1024 * 1024
const MAX_TITLE_CHARS = 60
const MAX_GIST_CHARS = 80
const MAX_SECTIONS = 12
const MAX_SECTION_CHARS = 24

// 로컬 스토리는 텍스트만 직접 받습니다. PDF/Word 같은 파일은 먼저 상위 계층에서 Markdown으로 변환해야 합니다.
const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.txt', '.text',
  '.json', '.yaml', '.yml', '.csv', '.tsv',
  '.html', '.htm', '.xml', '.rst', '.org',
])

// 기본 제공자는 복잡한 문서 형식에서 텍스트를 추출할 수 있습니다. 이미지와 오디오/비디오는 의도적으로 포함하지 않습니다: 이는 별도의 다중 모달 이해 작업으로,
// 충실한 텍스트 추출로 오인해서는 안 됩니다.
const CONVERTIBLE_EXTENSIONS = new Set([
  '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.odt', '.rtf', '.epub',
])

// WebUI 자료실 진입은 로컬 경로 붙여넣기입니다. 파일 탐색기의 '파일 주소 복사'는 따옴표가 포함되며, 브라우저는 file:// URL을 생성합니다.
// resolve / extname 이전에 복원해야 하므로, 그렇지 않으면 따옴표가 상대경로의 일부로 변하고 확장자 매칭이 안 됩니다.
export function normalizeSourcePath(value) {
  let raw = String(value || '').trim()
  const quoted = raw.match(/^(?:"([\s\S]*)"|'([\s\S]*)')$/)
  if (quoted) raw = String(quoted[1] ?? quoted[2]).trim()
  if (/^file:/i.test(raw)) {
    try {
      raw = fileURLToPath(raw)
    } catch {
      throw new KnowledgeImportError('invalid_path', '文件 URL 无法转换为本机路径。')
    }
  }
  return raw
}

// text → 직접 변환 가능한 형식을 받음 → 상층부에서 먼저 텍스트로 변환한 후 변환 결과를 받음 unsupported → 명시적으로 거부
export function classifySource(sourcePath) {
  const extension = extname(normalizeSourcePath(sourcePath)).toLowerCase()
  if (TEXT_EXTENSIONS.has(extension)) return 'text'
  if (CONVERTIBLE_EXTENSIONS.has(extension)) return 'convertible'
  return 'unsupported'
}

export class KnowledgeImportError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function text(value, maxChars) {
  return [...String(value || '').replace(/\s+/g, ' ').trim()]
    .slice(0, maxChars)
    .join('')
}

// 중국어와 알파벳 숫자는 유지하고, 경로 구분자 및 제어 문자는 제거합니다. 음역이나 해시화는 의도적으로 하지 않습니다 — 이 이름은 백엔드 경로에 직접 사용되므로
// 가독성이 objective가 자연스러운지 결정합니다.
function safeFilename(name) {
  const cleaned = String(name || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/\\]/g, '-')
    .replace(/^\.+/, '')
    .trim()
  const fallback = `document-${Date.now()}`
  return [...(cleaned || fallback)].slice(0, 120).join('')
}

// Keep managed filenames portable across case-insensitive filesystems and
// Unicode normalization on macOS, regardless of the host doing the import.
function filenameKey(name) {
  return String(name).normalize('NFC').toLowerCase()
}

function sourceKey(value) {
  const absolute = resolve(normalizeSourcePath(value))
  const normalized = absolute.normalize('NFC')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export class KnowledgeLibrary {
  constructor({
    // 자료 본체가 여기에 위치해야 하며, 백엔드가 읽을 수 있는 디렉토리여야 합니다.
    documentDirectory,
    indexPath = null,
    store = null,
    now = () => Date.now(),
    onWarning = warning => console.warn(warning.message),
    maxFileBytes = MAX_FILE_BYTES,
    maxPerOwner = MAX_ENTRIES_PER_OWNER,
  } = {}) {
    this.documentDirectory = documentDirectory
    this.store = store || (indexPath
      ? new JsonSnapshotStore({
          filePath: indexPath,
          fileVersion: FILE_VERSION,
          label: '资料清单',
          requiredKeys: ['owners'],
          now,
          onWarning,
        })
      : null)
    this.now = now
    this.maxFileBytes = maxFileBytes
    this.maxPerOwner = maxPerOwner
    this.owners = new Map()
    this.loaded = false
  }

  configured() {
    return Boolean(this.documentDirectory)
  }

  load() {
    if (this.loaded && !this.store?.hasChanged()) return
    this.loaded = true
    this.owners = new Map()
    const snapshot = this.store?.load()
    if (!snapshot) return
    for (const [ownerId, entries] of Object.entries(snapshot.owners || {})) {
      if (!Array.isArray(entries)) continue
      const restored = entries.map(entry => this.sanitise(entry)).filter(Boolean)
      if (restored.length) this.owners.set(String(ownerId), restored)
    }
  }

  sanitise(entry) {
    const id = text(entry?.id, 64)
    const path = String(entry?.path || '').trim()
    const filename = text(entry?.filename, 160)
    if (!id || !path || !filename) return null
    const importedAt = Number(entry?.importedAt)
    return {
      id,
      title: text(entry?.title, MAX_TITLE_CHARS) || filename,
      gist: text(entry?.gist, MAX_GIST_CHARS),
      sections: Array.isArray(entry?.sections)
        ? entry.sections
          .map(section => text(section, MAX_SECTION_CHARS))
          .filter(Boolean)
          .slice(0, MAX_SECTIONS)
        : [],
      path,
      filename,
      bytes: Number(entry?.bytes) > 0 ? Math.floor(Number(entry.bytes)) : 0,
      importedAt: Number.isFinite(importedAt) && importedAt > 0 ? importedAt : this.now(),
      source: String(entry?.source || '').trim(),
      // 지문은 반드시 함께 저장해야 합니다: 중복 가져오기 검출에 의존하므로, 누락되면 재시작 후 동일한 매뉴얼을 다시 수집하게 됩니다.
      fingerprint: text(entry?.fingerprint, 64),
      summarised: Boolean(entry?.summarised),
    }
  }

  save() {
    if (!this.store?.enabled()) return false
    const owners = {}
    for (const [ownerId, entries] of this.owners) {
      if (entries.length) owners[ownerId] = entries
    }
    return this.store.save({ owners })
  }

  // 로컬 텍스트를 지식 베이스에 추가합니다. 동기 방식으로 실행되며 모델 호출은 하지 않습니다.
  import(options = {}) {
    return withFileTransaction(this.store?.filePath, () => this.#import(options))
  }

  #import({ ownerId, sourcePath, originalSource } = {}) {
    if (!this.configured()) {
      throw new KnowledgeImportError('library_unavailable', '资料库未配置存放目录。')
    }
    const safeOwnerId = String(ownerId || '')
    if (!safeOwnerId) {
      throw new KnowledgeImportError('missing_owner', '缺少归属用户。')
    }
    // 빈 입력은 resolve 전에 걸러내야 합니다: resolve('')는 프로세스의 cwd를 반환하는데, 이는 존재하는 디렉토리이므로 statSync에서 '파일이
    // 아님'으로 거절되어 not_a_file 오류가 발생하고, 사용자에게 보여지는 메시지가 실제 실수와 맞지 않게 됩니다.
    const raw = normalizeSourcePath(sourcePath)
    if (!raw) {
      throw new KnowledgeImportError('invalid_path', '需要一个具体的文件路径。')
    }
    const absolute = resolve(raw)
    // parse().root을 사용하여 판단하는 것이 '/' 와 비교하는 것보다 낫습니다: Windows에서 루트는 'C:\\' 이므로, 그쪽에 슬래시를 하드코딩하면
    // 절대 작동하지 않습니다.
    if (absolute === parse(absolute).root) {
      throw new KnowledgeImportError('invalid_path', '需要一个具体的文件路径。')
    }
    const originRaw = originalSource == null || originalSource === ''
      ? ''
      : normalizeSourcePath(originalSource)
    const origin = originRaw ? resolve(originRaw) : absolute

    let stats
    try {
      stats = statSync(absolute)
    } catch {
      throw new KnowledgeImportError('not_found', `找不到这个文件：${absolute}`)
    }
    if (!stats.isFile()) {
      throw new KnowledgeImportError('not_a_file', '这个路径不是一个文件。')
    }
    if (stats.size <= 0) {
      throw new KnowledgeImportError('empty_file', '这个文件是空的。')
    }
    if (stats.size > this.maxFileBytes) {
      throw new KnowledgeImportError(
        'too_large',
        `文件超过 ${Math.floor(this.maxFileBytes / 1024 / 1024)} MB 上限。`,
      )
    }
    const extension = extname(absolute).toLowerCase()
    if (!TEXT_EXTENSIONS.has(extension)) {
      throw new KnowledgeImportError(
        classifySource(absolute) === 'convertible' ? 'needs_conversion' : 'unsupported_type',
        classifySource(absolute) === 'convertible'
          ? `${extension} 需要先提取文字，再导入资料库。`
          : `不支持 ${extension} 这类文件。`,
      )
    }

    this.load()
    const entries = this.owners.get(safeOwnerId) || []
    const fingerprint = createHash('sha1')
      .update(readFileSync(absolute))
      .digest('hex')
    const originKey = sourceKey(origin)
    const absoluteKey = sourceKey(absolute)
    // 동일한 파일을 중복으로 가져오면 덮어쓰고 추가하지 않습니다. 사용자가 매뉴얼을 업데이트하고 다시 가져오는 것은 일반적인 작업입니다. 복잡한 문서 변환 후 디스크에
    // 저장되는 것은 Markdown 이며, identity는 여전히 사용자의 원래 PDF/Word 경로를 따릅니다.
    const existing = entries.find(entry => entry.fingerprint === fingerprint)
      || entries.find(entry => sourceKey(entry.source) === originKey)
      || (absoluteKey !== originKey
        ? entries.find(entry => sourceKey(entry.source) === absoluteKey)
        : undefined)
    this.assertCapacity(safeOwnerId, existing)

    const filename = this.uniqueFilename(safeOwnerId, absolute, existing)
    const destination = join(this.documentDirectory, filename)
    try {
      mkdirSync(this.documentDirectory, { recursive: true, mode: 0o700 })
      // Agent conversion may already have written directly to the allocated
      // library target. In that case the source is the destination and there
      // is nothing left to copy.
      if (sourceKey(absolute) !== sourceKey(destination)) {
        // The shared index lock serializes Gateway imports. Also protect a new
        // destination from files created outside that lock after name allocation.
        copyFileSync(absolute, destination, existing ? 0 : constants.COPYFILE_EXCL)
      }
    } catch (error) {
      throw new KnowledgeImportError('copy_failed', `无法复制到资料库：${error.message}`)
    }

    const entry = {
      id: existing?.id || randomUUID().slice(0, 12),
      title: existing?.title || basename(absolute, extension),
      gist: existing?.gist || '',
      sections: existing?.sections || [],
      path: destination,
      filename,
      bytes: stats.size,
      importedAt: this.now(),
      source: origin,
      fingerprint,
      // 내용이 변경되면 다시 요약해야 합니다.
      summarised: Boolean(existing?.summarised && existing.fingerprint === fingerprint),
    }
    const next = entries.filter(item => item.id !== entry.id)
    next.unshift(entry)
    this.owners.set(safeOwnerId, next)
    this.save()
    return entry
  }

  assertCapacity(ownerId, existing = null) {
    if (!ownerId) {
      throw new KnowledgeImportError('missing_owner', '缺少归属用户。')
    }
    if (!existing && (this.owners.get(ownerId)?.length || 0) >= this.maxPerOwner) {
      throw new KnowledgeImportError(
        'library_full',
        `资料库已达到 ${this.maxPerOwner} 份上限，请先移除不需要的资料再导入。`,
      )
    }
  }

  uniqueFilename(ownerId, sourcePath, existing, extension = extname(sourcePath).toLowerCase()) {
    if (existing) return existing.filename
    const stem = safeFilename(basename(sourcePath, extname(sourcePath)))
    const taken = new Set()
    for (const entries of this.owners.values()) {
      for (const entry of entries) taken.add(filenameKey(entry.filename))
    }
    let diskNames
    try {
      diskNames = readdirSync(this.documentDirectory)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      diskNames = []
    }
    const sourceInLibrary = dirname(resolve(sourcePath)) === resolve(this.documentDirectory)
    for (const name of diskNames) {
      // A completed conversion may already be at its final path. Adopt that
      // exact source without making a second copy; never exclude indexed names.
      if (sourceInLibrary && filenameKey(name) === filenameKey(basename(sourcePath))) continue
      taken.add(filenameKey(name))
    }
    let candidate = `${stem}${extension}`
    let index = 2
    while (taken.has(filenameKey(candidate))) {
      candidate = `${stem}-${index}${extension}`
      index += 1
    }
    return candidate
  }

  // 변환할 파일에 변환 결과의 저장 위치를 할당합니다. 파일명은 가독성을 유지하며, 충돌 방지는 일반 import 규칙과 동일하게 적용되어 두 번의 변환이 서로
  // 덮어쓰는 것을 방지합니다.
  //
  // 여기서는 단순히 '이름을 하나 가져오자'는 것일 뿐, 자리 잡거나 파일을 생성하지 않습니다. 변환이 실패할 수 있으므로, 자료 디렉토리에 아무것도 없는 것보다 빈
  // 파일 하나를 남겨두는 것이 더 낫습니다. 실제 등록은 변환 성공 후 발생합니다.
  conversionTarget({ ownerId, sourcePath } = {}) {
    if (!this.configured()) {
      throw new KnowledgeImportError('library_unavailable', '资料库未配置存放目录。')
    }
    const absolute = resolve(normalizeSourcePath(sourcePath))
    if (classifySource(absolute) !== 'convertible') {
      throw new KnowledgeImportError('not_convertible', '这类文件不需要复杂文档转换。')
    }
    this.load()
    const safeOwnerId = String(ownerId || '')
    const existing = (this.owners.get(safeOwnerId) || [])
      .find(entry => sourceKey(entry.source) === sourceKey(absolute))
    this.assertCapacity(safeOwnerId, existing)
    mkdirSync(this.documentDirectory, { recursive: true, mode: 0o700 })
    const filename = this.uniqueFilename(ownerId, absolute, existing, '.md')
    return { filename, path: join(this.documentDirectory, filename), ownerId }
  }

  attachSummary(options = {}) {
    return withFileTransaction(this.store?.filePath, () => this.#attachSummary(options))
  }

  #attachSummary({ ownerId, id, title, gist, sections } = {}) {
    this.load()
    const entries = this.owners.get(String(ownerId || '')) || []
    const entry = entries.find(item => item.id === String(id || ''))
    if (!entry) return null
    if (title) entry.title = text(title, MAX_TITLE_CHARS)
    if (gist) entry.gist = text(gist, MAX_GIST_CHARS)
    if (Array.isArray(sections)) {
      entry.sections = sections
        .map(section => text(section, MAX_SECTION_CHARS))
        .filter(Boolean)
        .slice(0, MAX_SECTIONS)
    }
    entry.summarised = true
    this.save()
    return entry
  }

  list(ownerId) {
    this.load()
    return [...(this.owners.get(String(ownerId || '')) || [])]
  }

  get(ownerId, id) {
    return this.list(ownerId).find(entry => entry.id === String(id || '')) || null
  }

  pendingSummary(ownerId) {
    return this.list(ownerId).filter(entry => !entry.summarised)
  }

  // 파일과 함께 삭제: 이는 사용자가 명시적으로 요청한 삭제이므로, 용량 회수가 아님.
  remove(options = {}) {
    return withFileTransaction(this.store?.filePath, () => this.#remove(options))
  }

  #remove({ ownerId, id } = {}) {
    this.load()
    const safeOwnerId = String(ownerId || '')
    const entries = this.owners.get(safeOwnerId) || []
    const entry = entries.find(item => item.id === String(id || ''))
    if (!entry) return null
    this.owners.set(safeOwnerId, entries.filter(item => item.id !== entry.id))
    try {
      rmSync(entry.path, { force: true })
    } catch {
      // 파일을 삭제할 수 없으면 인덱스 제거를 막지 않아야 합니다: 목록에 표시되지 않는 것이 사용자의 의도입니다.
    }
    this.save()
    return entry
  }

  // 문서 요약 시에는 본문만 읽으면 되며, 문서의 첫 부분(범위와 목차)을 읽는 것으로 충분합니다.
  readHead(entry, maxChars) {
    try {
      const raw = readFileSync(entry.path, 'utf8')
      // NUL 바이트는 실제로 이진 데이터임을 나타냅니다. 확장명이 우리를 속였습니다.
      if (raw.includes('\u0000')) return ''
      return [...raw].slice(0, maxChars).join('')
    } catch {
      return ''
    }
  }

  health() {
    this.load()
    return {
      ...(this.store?.health() || { ok: true, persistenceEnabled: false, warning: null }),
      configured: this.configured(),
      documentDirectory: this.documentDirectory || null,
      owners: this.owners.size,
    }
  }
}

export const KNOWLEDGE_LIMITS = Object.freeze({
  MAX_ENTRIES_PER_OWNER,
  MAX_FILE_BYTES,
  MAX_TITLE_CHARS,
  MAX_GIST_CHARS,
  MAX_SECTIONS,
  MAX_SECTION_CHARS,
  TEXT_EXTENSIONS,
})
