import { useCallback, useEffect, useState } from 'react'
import { t } from './i18n.js'
import { gatewayFetch } from './gateway-transport.js'

// 자료실에서 로컬 매뉴얼, 규정, 교재를 어시스턴트에 추가한다.
//
// 로컬 서비스가 디스크의 파일을 직접 읽으므로 파일 경로를 입력받는다. 브라우저 파일 선택기는 전체 경로를 제공하지 않는다. Electron에서는 네이티브 파일 선택기를 사용할 수 있다.
//
// 문서는 비동기로 추가한다. 제공자가 텍스트를 바로 수집하거나 복합 문서를 먼저 변환한다.

const POLL_INTERVAL_MS = 2000

function formatBytes(bytes) {
  if (!bytes) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export default function KnowledgeLibraryPanel({ onClose, getTask }) {
  const [documents, setDocuments] = useState([])
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  // 자료실에 추가하는 중인 파일의 taskId와 파일 이름을 저장한다.
  const [converting, setConverting] = useState([])
  // 기능이 꺼져 있으면 패널에 해당 상태를 표시한다.
  const [disabled, setDisabled] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const response = await gatewayFetch('api/domain', { cache: 'no-store' })
      if (response.status === 404) {
        setDisabled(true)
        return
      }
      if (!response.ok) throw new Error(String(response.status))
      const payload = await response.json()
      setDocuments(Array.isArray(payload.documents) ? payload.documents : [])
      setDisabled(false)
    } catch {
      setError(t('读不到资料列表'))
    }
  }, [])

  useEffect(() => { refresh() }, [refresh])

  // 변환 상태를 주기적으로 확인한다. 변환을 마친 파일은 서버가 등록하므로 목록만 갱신한다.
  useEffect(() => {
    if (!converting.length) return undefined
    const timer = setInterval(async () => {
      for (const item of converting) {
        const task = await getTask?.(item.taskId).catch(() => null)
        const status = task?.status
        if (!status || ['queued', 'running', 'delegated', 'finalizing'].includes(status)) {
          continue
        }
        setConverting(items => items.filter(entry => entry.taskId !== item.taskId))
        if (status === 'completed') {
          setNotice(t('“{name}” 已收进资料库', { name: item.filename }))
          refresh()
        } else {
          setError(task?.error || t('“{name}” 提取失败', { name: item.filename }))
        }
      }
    }, POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [converting, getTask, refresh])

  const submit = async event => {
    event.preventDefault()
    const trimmed = path.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const response = await gatewayFetch('api/domain/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: trimmed }),
      })
      const payload = await response.json().catch(() => ({}))
      if (response.status === 202) {
        setConverting(items => [
          ...items,
          { taskId: payload.task_id, filename: payload.target || trimmed },
        ])
        setNotice(t('正在加入资料库'))
        setPath('')
        return
      }
      if (!response.ok) {
        setError(payload.message || payload.error || t('导入失败（{status}）', {
          status: response.status,
        }))
        return
      }
      setNotice(t('已收进资料库：{name}', { name: payload.document?.title || trimmed }))
      setPath('')
      refresh()
    } catch {
      setError(t('导入失败，请稍后再试'))
    } finally {
      setBusy(false)
    }
  }

  const remove = async document => {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const response = await gatewayFetch(`api/domain/${encodeURIComponent(document.id)}`, {
        method: 'DELETE',
      })
      if (!response.ok) throw new Error(String(response.status))
      setNotice(t('已移除：{name}', { name: document.title }))
      refresh()
    } catch {
      setError(t('移除失败，请稍后再试'))
    } finally {
      setBusy(false)
    }
  }

  return <aside className="knowledge-panel" aria-label={t('资料库')}>
    <header>
      <b>{t('资料库')}</b>
      {onClose && <button type="button" onClick={onClose} aria-label={t('关闭')}>×</button>}
    </header>

    {disabled
      ? <p className="knowledge-hint">{t('资料库功能未开启。')}</p>
      : <>
        <form onSubmit={submit}>
          <input
            type="text"
            value={path}
            spellCheck={false}
            placeholder={t('粘贴本机文件路径，例如 /Users/me/手册.md')}
            onChange={event => setPath(event.target.value)}
          />
          <button type="submit" disabled={busy || !path.trim()}>
            {t('加入资料库')}
          </button>
        </form>
        <p className="knowledge-hint">
          {t('支持 Markdown、txt 等文本；复杂文档会先提取文字。')}
        </p>

        {error && <p className="knowledge-error" role="alert">{error}</p>}
        {notice && <p className="knowledge-notice">{notice}</p>}

        {converting.map(item => <div key={item.taskId} className="knowledge-item pending">
          <b>{item.filename}</b>
          <small>{t('正在加入…')}</small>
        </div>)}

        {!documents.length && !converting.length && <p className="knowledge-hint">
          {t('还没有资料。加进来之后，助手就知道该去查哪一份。')}
        </p>}

        {documents.map(document => <div key={document.id} className="knowledge-item">
          <b>{document.title}</b>
          {document.gist && <small>{document.gist}</small>}
          {document.sections?.length > 0 && <small className="knowledge-sections">
            {document.sections.join(' · ')}
          </small>}
          <small className="knowledge-meta">
            {[
              document.filename,
              formatBytes(document.bytes),
              document.summarised ? '' : t('待摘要'),
            ].filter(Boolean).join(' · ')}
          </small>
          <button type="button" onClick={() => remove(document)} disabled={busy}>
            {t('移除')}
          </button>
        </div>)}
      </>}
  </aside>
}
