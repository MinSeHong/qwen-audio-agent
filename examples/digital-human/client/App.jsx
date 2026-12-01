import { ui } from "./i18n.mjs"
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import AvatarHero from './AvatarHero.jsx'
import defaultPreview from './assets/vidu-default-preview.png'
import { avatarVisualState, avatarStatusDot } from './avatar-status.js'
import { useDualConnection } from './useDualConnection.js'
import { installWindowDrag } from './window-drag.mjs'

const DEFAULT_IMAGE = 'https://scene.vidu.zone/media-asset/083014-Qww8rvO5sOtAKZW8.png'

// Standalone shell for bounded avatar mode. The product SPA (web/) owns tasks,
// permissions, the knowledge library and the multimodal composer; none of that
// exists here. Gateway conversation and the replaceable avatar renderer have
// separate connections; this example owns their presentation and transcript.

const SESSION_KEY = 'qwen-audio-agent.digital-human.session'
// Reject invalid hand-written session IDs before opening the ordinary Gateway.
const SESSION_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/

const STATUS_LABELS = {
  connecting: ui('正在连接'),
  idle: ui('待命'),
  listening: ui('正在听'),
  processing: ui('正在处理'),
  speaking: ui('正在说话'),
  audio_only: ui('仅音频（头像降级）'),
  error: ui('连接异常'),
}

function queryParam(name) {
  return new URLSearchParams(window.location.search).get(name)
}

function getSessionId() {
  const requested = queryParam('session')
  if (requested && SESSION_PATTERN.test(requested)) {
    localStorage.setItem(SESSION_KEY, requested)
    return requested
  }
  const current = localStorage.getItem(SESSION_KEY)
  if (current && SESSION_PATTERN.test(current)) return current
  const created = crypto.randomUUID()
  localStorage.setItem(SESSION_KEY, created)
  return created
}

// The example bridge owns renderer configuration and credentials. None of
// these fields are a special mode or provider setting on the Gateway.
function useExampleConfig() {
  const [resolved, setResolved] = useState({ config: null, notice: null })

  useEffect(() => {
    let cancelled = false
    const publish = value => { if (!cancelled) setResolved(value) }
    void (async () => {
      try {
        const response = await fetch('/api/config')
        const config = await response.json()
        if (!response.ok) throw new Error(config.error?.message || `HTTP ${response.status}`)
        if (!config.gatewayPath || !config.rendererPath || !config.persona) throw new Error(ui('示例服务配置不完整。'))
        publish({ config, notice: null })
      } catch (error) {
        publish({ config: null, notice: error?.message || String(error) })
      }
    })()
    return () => { cancelled = true }
  }, [])

  return resolved
}

export default function App() {
  const [sessionId, setSessionId] = useState(getSessionId)
  const [image, setImage] = useState(DEFAULT_IMAGE)
  const [imageError, setImageError] = useState(null)
  const imageEpoch = useRef(0)
  const dragRef = useRef(null)
  const { config, notice } = useExampleConfig()
  const vidu = config?.renderer?.id === 'vidu'
  const avatar = useDualConnection({ sessionId, config, image: image || DEFAULT_IMAGE, autoMic: vidu })
  const desktop = window.viduAvatarDesktop
  const overlay = Boolean(desktop && vidu)
  const [alwaysOnTop, setAlwaysOnTop] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [conversationOpen, setConversationOpen] = useState(false)
  useEffect(() => {
    if (desktop) return installWindowDrag(dragRef.current, desktop)
  }, [desktop])
  const upload = async event => {
    const epoch = ++imageEpoch.current
    const file = event.target.files?.[0]
    if (!file) return
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 4 * 1024 * 1024) {
      setImageError(ui('请选择不超过 4 MB 的 PNG/JPEG/WebP 图片。')); return
    }
    try {
      const result = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result)
        reader.onerror = reject
        reader.readAsDataURL(file)
      })
      if (epoch === imageEpoch.current) { setImage(result); setImageError(null) }
    } catch { if (epoch === imageEpoch.current) setImageError(ui('读取图片失败。')) }
  }

  const messagesRef = useRef(null)
  const stickToBottom = useRef(true)

  // The whole transport object is passed on purpose: avatarVisualState also
  // 연결 중에는 micEnabled를 읽어 듣는 중과 대기 상태를 구분한다.
  const visual = avatarVisualState(avatar)
  const dot = avatarStatusDot(visual)

  useLayoutEffect(() => {
    const container = messagesRef.current
    if (container && stickToBottom.current) container.scrollTop = container.scrollHeight
  }, [avatar.messages])

  // A new session closes both old connections and all queued media. A fresh
  // explicit connection gesture keeps browser audio activation unambiguous.
  const resetSession = () => {
    const next = crypto.randomUUID()
    localStorage.setItem(SESSION_KEY, next)
    stickToBottom.current = true
    setSessionId(next)
  }

  const renderMessage = message => (
    <article key={message.id} className={message.role}>
      <label>{message.role === 'user' ? ui('你') : 'qwen-audio'}</label>
      <div className="message-body">{message.content}</div>
      {message.interrupted && <small className="interrupted">{ui("已打断")}</small>}
    </article>
  )

  return (
    <main className={`app${vidu ? ' app-vidu' : ''}${desktop ? ' app-desktop' : ''}${overlay ? ' app-overlay' : ''}${settingsOpen ? ' settings-open' : ''}${conversationOpen ? ' conversation-open' : ''}`}>
      {desktop && <div className="desktop-toolbar">
        <div ref={dragRef} className="desktop-drag">{ui("数字人浮窗 · 拖动")}</div>
        {overlay && <>
          <button aria-expanded={conversationOpen} onClick={() => setConversationOpen(value => !value)}>{ui("对话")}</button>
          <button aria-expanded={settingsOpen} onClick={() => setSettingsOpen(value => !value)}>{ui("设置")}</button>
        </>}
        {desktop.setAlwaysOnTop && <button aria-pressed={alwaysOnTop} onClick={async () => {
          try { setAlwaysOnTop(await desktop.setAlwaysOnTop(!alwaysOnTop)) } catch { /* Window is closing. */ }
        }}>{alwaysOnTop ? ui('取消置顶') : ui('置顶')}</button>}
        <button onClick={() => { avatar.disconnect(); desktop.quit() }}>{ui("关闭")}</button>
        {desktop.canSwitchToOrb && <button onClick={() => { avatar.disconnect('switch_to_orb'); desktop.switchToOrb() }}>{ui("切换悬浮球")}</button>}
      </div>}
      <header>
        <div className="brand">
          <span>V</span>
          <div>qwen-audio-agent<small>DIGITAL HUMAN · REALTIME</small></div>
        </div>
        <div className="status">
          <i className={dot} />
          <span>{STATUS_LABELS[visual] || STATUS_LABELS.idle}</span>
        </div>
        <button className="ghost" onClick={resetSession}>{ui("新会话")}</button>
        <button
          className="ghost"
          onClick={avatar.start}
          disabled={!config || config.renderer?.enabled === false || avatar.state === 'connecting' || (avatar.state === 'connected' && avatar.rendererAvailable)}
          data-testid="avatar-connect"
        >
          {avatar.state === 'connected' ? (avatar.rendererAvailable ? ui('已连接') : ui('重新连接')) : avatar.state === 'connecting' ? ui('连接中…') : ui('连接数字人')}
        </button>
        <button className="ghost" onClick={avatar.interrupt} disabled={avatar.state !== 'connected'}>{ui("打断")}</button>
        <button className="ghost" onClick={() => avatar.disconnect()} disabled={avatar.state === 'idle'}>{ui("结束")}</button>
        <button
          className={`voice${avatar.micEnabled ? ' active' : ''}`}
          aria-label={avatar.micEnabled ? ui('麦克风静音') : ui('开启麦克风')}
          onClick={avatar.toggleMic}
          disabled={avatar.state !== 'connected'}
          data-testid="avatar-mic"
        >
          {avatar.micEnabled ? ui('麦克风静音') : ui('开启麦克风')}
        </button>
      </header>

      <section className="workspace">
        <AvatarHero avatar={avatar} personaId={config?.persona || '—'} rendererId={config?.renderer?.id} referenceImage={!image || image === DEFAULT_IMAGE ? defaultPreview : image} />
        {notice && <p className="notice" role="status">{notice}</p>}
        {vidu && <aside className="renderer-settings">
          <p role="status">{ui("Vidu 实验接入：播放原生音视频，但不支持准确的逐回复播放回执，暂不适用于可靠任务播报。 打断立即停播并关闭旧直播，下一条回复会重新建立直播，可能增加延迟和费用。 连接及待机也可能产生 Vidu/ARTC 费用；结束后挂断。")}</p>
          {config.renderer?.enabled === false && <p>{config.renderer.reason}</p>}
          <label>{ui("角色图片 HTTPS URL")}<input disabled={avatar.state !== 'idle' && avatar.state !== 'error'} value={image.startsWith('data:') ? '' : image}
            onChange={event => { imageEpoch.current++; setImage(event.target.value); setImageError(null) }} placeholder={DEFAULT_IMAGE} /></label>
          <label>{ui("或上传（最多 4 MB，连接前选择）")}<input disabled={avatar.state !== 'idle' && avatar.state !== 'error'} type="file" accept="image/png,image/jpeg,image/webp" onChange={upload} /></label>
          {image.startsWith('data:') && <small>{ui("已选择上传图片")}</small>}
          {imageError && <p role="alert">{imageError}</p>}
        </aside>}

        <div
          className="messages"
          ref={messagesRef}
          aria-live="polite"
          onScroll={event => {
            const container = event.currentTarget
            stickToBottom.current = (
              container.scrollHeight - container.scrollTop - container.clientHeight
              < 48
            )
          }}
        >
          {avatar.messages.length
            ? avatar.messages.map(renderMessage)
            : <div className="empty">
              <b>{ui("试着说")}</b>
              <span>{ui("说话或输入文字开始")}</span>
            </div>}
        </div>
      </section>
    </main>
  )
}
