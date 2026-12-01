// 작은 JSON 스냅샷의 지속성 기본 클래스입니다.
//
// 그것은 단순히 'JSON 스냅샷을 안전하게 디스크에 저장하고, 다음 시작 시 다시 읽는 것'만 담당하며, 스냅샷 내부의 데이터 모델에는 완전히 투명하지 않습니다 —
// 직렬화/역직렬화는 사용자가 직접 수행합니다.
//
// FrontendNotesStore와 MarkdownContextStore의 쓰기 패턴을 정렬합니다:
//   원자적 쓰기: tmp → replaceFileSync → chmod 600
//   손상 파일 격리. JSON 파싱에 실패하면 파일을 .corrupt-<ts>로 옮기고 서비스는 빈 스냅샷으로 계속 실행한다.
//   I/O 실패 시 다운그레이드: 메인 체인 차단하지 않고, setWarning 설정 및 영속성 해제
//   mtime와 내용 해시 이중 검증 — NTFS와 빠른 연속 쓰기 시 동일한 시간 스텁에 기록될 수 있음
//
// fileVersion는 서브클래스에서 지정하며, 데이터 모델이 변경될 때 반드시 증가해야 합니다. 버전 불일치 시 quarantine 분기를 통해 기존 파일을
// 격리하고 경고를 발생시킵니다. 이는 의도된 설계입니다 — 그렇지 않으면 기존 파일이 새 형식 기준으로 항목별로 검증되어 모두 폐기되고, 침묵하여 빈 스냅샷으로
// 변환됩니다.

import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { replaceFileSync } from '../../../shared/file-transaction-lock.mjs'

export class JsonSnapshotStore {
  constructor({
    filePath = null,
    fileVersion = 1,
    // 경고 메시지에 나타나서, 운영자가 어떤 데이터가 문제인지 한눈에 파악할 수 있도록 함.
    label = '数据',
    // 버전 필제외한 스냅샷 최상위 객체 필드 중 반드시 존재해야 하는 필드로, 형식이 맞지 않는 이전 파일을 차단하기 위해 사용됩니다.
    requiredKeys = [],
    now = () => Date.now(),
    onWarning = warning => console.warn(warning.message),
  } = {}) {
    this.filePath = filePath
    this.fileVersion = fileVersion
    this.label = label
    this.requiredKeys = requiredKeys
    this.now = now
    this.onWarning = onWarning
    this.persistenceDisabled = false
    this.warning = null
    this.loadedMtimeMs = 0
    this.loadedContentHash = ''
  }

  configured() {
    return Boolean(this.filePath)
  }

  enabled() {
    return this.configured() && !this.persistenceDisabled
  }

  // 손상, 버전 불일치 또는 필드 누락 시 null을 반환하며, 상위 계층은 이를 기준으로 빈 스냅샷을 사용 여부를 결정합니다.
  load() {
    if (!this.filePath) return null
    let raw
    try {
      raw = readFileSync(this.filePath, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return null
      this.disablePersistence(`无法读取${this.label}文件：${error.message}`)
      return null
    }
    this.loadedMtimeMs = this.fileMtimeMs()
    this.loadedContentHash = createHash('sha1').update(raw).digest('hex')
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      this.quarantine(`${this.label}文件不是有效的 JSON：${error.message}`)
      return null
    }
    if (!parsed || parsed.version !== this.fileVersion || !this.hasRequiredKeys(parsed)) {
      this.quarantine(`${this.label}文件格式无效`)
      return null
    }
    return parsed
  }

  hasRequiredKeys(parsed) {
    return this.requiredKeys.every(key => (
      parsed[key]
      && typeof parsed[key] === 'object'
      && !Array.isArray(parsed[key])
    ))
  }

  // 상위 계층에서 디스크가 다른 게이트웨이에 의해 업데이트되어 구버전으로 변경될 수 있습니다. true를 반환하면 디스크에 새로운 변화가 있음을 의미하며, 상위 계층은
  // 메모리 상태를 다시 로드하고 덮어써야 합니다. frontend-notes의 refreshIfChanged를 참조하세요.
  hasChanged() {
    if (!this.enabled()) return false
    const mtimeMs = this.fileMtimeMs()
    if (mtimeMs === this.loadedMtimeMs) {
      return this.currentContentHash() !== this.loadedContentHash
    }
    return true
  }

  save(snapshot) {
    if (!this.filePath) return true
    if (this.persistenceDisabled) return false
    try {
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 })
      const body = `${JSON.stringify({ version: this.fileVersion, ...snapshot }, null, 2)}\n`
      const temporary = `${this.filePath}.${process.pid}.tmp`
      writeFileSync(temporary, body, { encoding: 'utf8', mode: 0o600 })
      replaceFileSync(temporary, this.filePath)
      chmodSync(this.filePath, 0o600)
      this.loadedMtimeMs = this.fileMtimeMs()
      this.loadedContentHash = createHash('sha1').update(body).digest('hex')
      return true
    } catch (error) {
      this.disablePersistence(`无法写入${this.label}文件：${error.message}`)
      return false
    }
  }

  fileMtimeMs() {
    try {
      return statSync(this.filePath).mtimeMs
    } catch {
      return 0
    }
  }

  currentContentHash() {
    try {
      return createHash('sha1').update(readFileSync(this.filePath)).digest('hex')
    } catch {
      return ''
    }
  }

  quarantine(reason) {
    const quarantinePath = `${this.filePath}.corrupt-${this.now()}`
    try {
      renameSync(this.filePath, quarantinePath)
      this.setWarning(
        `${reason}；原文件已隔离为 ${quarantinePath}，服务将使用空${this.label}继续运行。`,
        quarantinePath,
      )
    } catch (error) {
      this.persistenceDisabled = true
      this.setWarning(
        `${reason}；隔离失败（${error.message}），已禁用${this.label}持久化以保护原文件。`,
      )
    }
  }

  disablePersistence(message) {
    this.persistenceDisabled = true
    this.setWarning(`${message}；已禁用${this.label}持久化，服务将继续运行。`)
  }

  setWarning(message, quarantinePath = null) {
    this.warning = { message, quarantinePath, at: this.now() }
    try {
      this.onWarning?.(this.warning)
    } catch {
      // Diagnostics must not prevent the voice service from starting.
    }
  }

  health() {
    return {
      ok: !this.warning,
      persistenceEnabled: this.enabled(),
      warning: this.warning,
    }
  }
}
