import { useEffect, useRef, useState } from 'react'
import { gatewayFetch } from './gateway-transport.js'
import { t } from './i18n.js'

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'image/avif'])

export function canPreviewImage(input) {
  return input.type === 'image' && Boolean(input.ref) && IMAGE_TYPES.has(input.mime)
}

export function draftImageUrl(part) {
  return IMAGE_TYPES.has(part?.mime) && part.url?.startsWith(`data:${part.mime};base64,`)
    ? part.url : ''
}

function ImagePreviewDialog({ src, name, onClose }) {
  const dialogRef = useRef(null)
  useEffect(() => {
    const dialog = dialogRef.current
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog ref={dialogRef} className="image-preview-dialog" aria-label={t('图片预览')}
    onCancel={event => { event.preventDefault(); onClose() }}
    onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <div className="image-preview-heading">
      <span>{name}</span>
      <button type="button" onClick={onClose} aria-label={t('关闭图片预览')}>×</button>
    </div>
    <img src={src} alt={name} />
  </dialog>
}

export default function ImagePreview({ src, name, className = '' }) {
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  if (failed) return <span className="image-preview-unavailable" title={t('图片预览不可用')}>{name}</span>
  return <>
    <button type="button" className={`image-thumbnail ${className}`} onClick={() => setOpen(true)}
      aria-label={t('预览图片 {name}', { name })} title={name}>
      <img src={src} alt={name} onError={() => setFailed(true)} />
      <span>{name}</span>
    </button>
    {open && <ImagePreviewDialog src={src} name={name} onClose={() => setOpen(false)} />}
  </>
}

function MessageImage({ input, sessionId }) {
  const [src, setSrc] = useState('')
  const name = input.filename || input.label || t('图片预览')
  useEffect(() => {
    const controller = new AbortController()
    let objectUrl = ''
    let disposed = false
    const load = async () => {
      try {
        const response = await gatewayFetch(`/api/input-images/${encodeURIComponent(sessionId)}/${encodeURIComponent(input.ref)}`, {
          signal: controller.signal,
        })
        if (!response.ok) return
        const blob = await response.blob()
        if (disposed || !IMAGE_TYPES.has(blob.type)) return
        objectUrl = URL.createObjectURL(blob)
        setSrc(objectUrl)
      } catch { /* Expired or unavailable attachments keep their filename. */ }
    }
    void load()
    return () => {
      disposed = true
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [input.ref, sessionId])
  return src
    ? <ImagePreview src={src} name={name} />
    : <span className="image-preview-unavailable" title={t('图片预览不可用')}>{name}</span>
}

export function MessageImages({ inputs = [], sessionId }) {
  const images = inputs.filter(canPreviewImage)
  if (!images.length || !sessionId) return null
  return <div className="message-images">
    {images.map(input => <MessageImage key={`${sessionId}:${input.ref}`} input={input} sessionId={sessionId} />)}
  </div>
}
