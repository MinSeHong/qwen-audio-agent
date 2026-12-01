import { ui } from "../../i18n.mjs"
import { useState, useRef, useEffect, useCallback, useLayoutEffect } from 'react'
import { displayToolName } from '../projections/tool-call-debug'

function formatArgs(args) {
  if (!args || Object.keys(args).length === 0) return ''
  return Object.entries(args).map(([k, v]) => {
    const value = v && typeof v === 'object'
      ? JSON.stringify(v)
      : String(v)
    return `${k}=${value}`
  }).join(', ')
}

const TOOL_TAGS = {
  vehicle_location_query: { label: ui('位置查询'), cls: 'tag-car' },
  vehicle_state_query: { label: ui('车况查询'), cls: 'tag-car' },
  vehicle_climate_control: { label: ui('空调控制'), cls: 'tag-car' },
  vehicle_temperature_control: { label: ui('温度控制'), cls: 'tag-car' },
  vehicle_window_control: { label: ui('车窗控制'), cls: 'tag-car' },
  vehicle_sunroof_control: { label: ui('天窗控制'), cls: 'tag-car' },
  vehicle_closure_control: { label: ui('开闭件控制'), cls: 'tag-car' },
  vehicle_comfort_control: { label: ui('舒适控制'), cls: 'tag-car' },
  vehicle_light_control: { label: ui('灯光控制'), cls: 'tag-car' },
  vehicle_sound_control: { label: ui('声音控制'), cls: 'tag-car' },
  vehicle_charging_control: { label: ui('充电控制'), cls: 'tag-car' },
  navigation_start: { label: ui('开始导航'), cls: 'tag-nav' },
  navigation_route_query: { label: ui('路线查询'), cls: 'tag-nav' },
  navigation_stop: { label: ui('停止导航'), cls: 'tag-nav' },
  navigation_add_waypoint: { label: ui('增加途经点'), cls: 'tag-nav' },
  navigation_remove_waypoint: { label: ui('删除途经点'), cls: 'tag-nav' },
  navigation_change_destination: { label: ui('变更目的地'), cls: 'tag-nav' },
  navigation_set_route_strategy: { label: ui('路线偏好'), cls: 'tag-nav' },
  navigation_search_place: { label: ui('地点搜索'), cls: 'tag-nav' },
  navigation_to_favorite: { label: ui('常用地点导航'), cls: 'tag-nav' },
  navigation_set_favorite: { label: ui('设置常用地点'), cls: 'tag-nav' },
  navigation_set_voice: { label: ui('导航播报'), cls: 'tag-nav' },
  navigation_set_view: { label: ui('导航视图'), cls: 'tag-nav' },
  maps_geo: { label: ui('地理编码'), cls: 'tag-nav' },
  maps_text_search: { label: ui('地点搜索'), cls: 'tag-nav' },
  maps_search_detail: { label: ui('地点详情'), cls: 'tag-nav' },
  maps_direction_driving: { label: ui('驾车路线'), cls: 'tag-nav' },
  maps_distance: { label: ui('距离测量'), cls: 'tag-nav' },
  music_state_query: { label: ui('音乐状态'), cls: 'tag-music' },
  music_play: { label: ui('音乐播放'), cls: 'tag-music' },
  music_toggle_playback: { label: ui('播放切换'), cls: 'tag-music' },
  music_pause: { label: ui('音乐暂停'), cls: 'tag-music' },
  music_next: { label: ui('下一首'), cls: 'tag-music' },
  music_previous: { label: ui('上一首'), cls: 'tag-music' },
  music_volume_control: { label: ui('音乐音量'), cls: 'tag-music' },
  music_source_control: { label: ui('媒体来源'), cls: 'tag-music' },
  music_favorite_control: { label: ui('音乐收藏'), cls: 'tag-music' },
  music_search: { label: ui('音乐搜索'), cls: 'tag-music' },
  memory: { label: ui('记忆'), cls: 'tag-skill' },
  flashbuy: { label: ui('闪购'), cls: 'tag-skill' },
  weather: { label: ui('天气'), cls: 'tag-nav' },
  web_search: { label: ui('联网查询'), cls: 'tag-skill' },
}

function progressTag(progress) {
  if (progress.domain === 'flashbuy') return { label: ui('闪购'), cls: 'tag-skill' }
  if (progress.domain === 'weather') return { label: ui('天气'), cls: 'tag-nav' }
  if (progress.domain === 'web_search') return { label: ui('联网'), cls: 'tag-skill' }
  return { label: ui('导航'), cls: 'tag-nav' }
}

function surfaceTag(call) {
  return call.surface === 'backend'
    ? { label: ui('后台'), cls: 'tag-backend' }
    : { label: ui('前台'), cls: 'tag-frontend' }
}

function getDefaultPosition(panel) {
  const container = panel?.parentElement
  if (!panel || !container) return { x: 0, y: 0 }

  const panelRect = panel.getBoundingClientRect()
  const containerRect = container.getBoundingClientRect()
  return {
    x: Math.max(0, containerRect.width - panelRect.width),
    y: 0,
  }
}

function clampPanelPosition(panel, position) {
  const container = panel?.parentElement
  if (!panel || !container) return { x: 0, y: 0 }

  const panelRect = panel.getBoundingClientRect()
  const containerRect = container.getBoundingClientRect()
  return {
    x: Math.max(0, Math.min(position.x, containerRect.width - panelRect.width)),
    y: Math.max(0, Math.min(position.y, containerRect.height - panelRect.height)),
  }
}

export default function ChatPanel({
  onClose,
  onClear,
  messages,
  onMessagesChange,
  onSendMessage,
  voiceActive = false,
}) {
  const [input, setInput] = useState('')
  const [position, setPosition] = useState(null)
  const didDragRef = useRef(false)
  const panelRef = useRef(null)
  const listRef = useRef(null)

  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!panel) return undefined
    const container = panel.parentElement

    const syncPanelPosition = () => {
      setPosition(prev => {
        const base = didDragRef.current && prev
          ? prev
          : getDefaultPosition(panel)
        const next = clampPanelPosition(panel, base)
        if (prev && prev.x === next.x && prev.y === next.y) return prev
        return next
      })
    }

    syncPanelPosition()
    const resizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(syncPanelPosition)
      : null
    resizeObserver?.observe(panel)
    if (container) resizeObserver?.observe(container)
    window.addEventListener('resize', syncPanelPosition)
    return () => {
      resizeObserver?.disconnect()
      window.removeEventListener('resize', syncPanelPosition)
    }
  }, [])

  useEffect(() => {
    listRef.current?.scrollTo(0, listRef.current.scrollHeight)
  }, [messages])

  const handleDragStart = useCallback((e) => {
    if (e.button !== undefined && e.button !== 0) return
    const panel = panelRef.current
    if (!panel) return
    const container = panel.parentElement
    if (!container) return

    e.preventDefault()
    didDragRef.current = true

    const panelRect = panel.getBoundingClientRect()
    const containerRect = container.getBoundingClientRect()
    const offsetX = e.clientX - panelRect.left
    const offsetY = e.clientY - panelRect.top

    const onMove = (ev) => {
      let x = ev.clientX - containerRect.left - offsetX
      let y = ev.clientY - containerRect.top - offsetY
      x = Math.max(0, Math.min(x, containerRect.width - panelRect.width))
      y = Math.max(0, Math.min(y, containerRect.height - panelRect.height))
      setPosition({ x, y })
    }

    const onUp = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onUp)
    }

    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', onUp)
    document.addEventListener('pointercancel', onUp)
  }, [])

  const sendMessage = () => {
    const text = input.trim()
    if (!text) return

    const userMsg = { id: crypto.randomUUID(), role: 'user', content: text }
    const accepted = onSendMessage?.(text) === true
    onMessagesChange([
      ...messages,
      userMsg,
      ...(accepted ? [] : [{
        id: crypto.randomUUID(),
        role: 'assistant',
        content: ui('对话中控尚未连接，请稍后再试。'),
      }]),
    ])
    setInput('')
  }

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      sendMessage()
    }
  }

  return (
    <div
      className="chat-panel"
      ref={panelRef}
      style={{
        left: position?.x || 0,
        top: position?.y || 0,
        visibility: position ? undefined : 'hidden',
      }}
    >
      <div className="chat-header" onPointerDown={handleDragStart}>
        <span className="chat-title">{ui("Qwen Audio Agent Smart Cockpit · 调试")}</span>
        <div className="chat-header-actions">
          <button
            className="chat-clear"
            onClick={onClear}
            onPointerDown={event => event.stopPropagation()}
            aria-label={ui("清空")}
            title={ui("清空")}
          >
            <svg className="icon icon-sm" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 7h16" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              <path d="M10 11v6M14 11v6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              <path d="M6 7l1 13h10l1-13M9 7V4h6v3" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
            </svg>
          </button>
          <button
            className="chat-close"
            onClick={onClose}
            onPointerDown={event => event.stopPropagation()}
            aria-label={ui("关闭")}
          >
            <svg className="icon icon-sm" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      </div>
      <div className="chat-messages" ref={listRef}>
        {messages.length === 0 && (
          <div className="chat-empty">{ui("输入消息开始对话")}</div>
        )}
        {messages.map((msg, i) => (
          <div key={msg.id || i} className="chat-msg-group">
            {msg.thinking && (
              <details className={`thinking-block ${!msg.thinkingMs ? 'is-thinking' : ''}`}>
                <summary className="thinking-summary">
                  {msg.thinkingMs ? ui`思考 · ${(msg.thinkingMs / 1000).toFixed(1)}s` : ui('思考中...')}
                </summary>
                <div className="thinking-content">{msg.thinking}</div>
              </details>
            )}
            {(msg.debug?.tool_calls?.length > 0 || msg.debug?.progress?.length > 0) && (
              <div className="chat-debug">
                {msg.debug.progress?.map((progress, j) => (
                  <div key={`progress-${j}`} className="debug-call debug-progress">
                    <span className={`debug-tag ${progressTag(progress).cls}`}>{progressTag(progress).label}</span>
                    <span className="debug-fn">{progress.stage}</span>
                    <span className="debug-result">{progress.message}</span>
                  </div>
                ))}
                {msg.debug.tool_calls.map((tc, j) => {
                  const displayName = displayToolName(tc.name)
                  const tag = TOOL_TAGS[displayName] || TOOL_TAGS[tc.name]
                  const layer = surfaceTag(tc)
                  return (
                    <div key={j} className="debug-call">
                      <span className={`debug-tag ${layer.cls}`}>{layer.label}</span>
                      {tag && <span className={`debug-tag ${tag.cls}`}>{tag.label}</span>}
                      <span className="debug-fn">{displayName || tc.name}</span>
                      <span className="debug-args">{formatArgs(tc.arguments)}</span>
                      {(tc.result || tc.status) && (
                        <span className="debug-result">{tc.result || tc.status}</span>
                      )}
                      {Number.isFinite(tc.duration_ms) && (
                        <span className="debug-time">{tc.duration_ms}ms</span>
                      )}
                    </div>
                  )
                })}
                <div className="debug-summary">
                  {msg.debug.rounds}{ui("轮 ·")} {msg.debug.usage?.total_tokens || 0} tokens · {msg.debug.duration_ms}ms
                </div>
              </div>
            )}
            <div className={`chat-bubble ${msg.role}`}>
              {msg.content}
              {msg.debug && !msg.debug.tool_calls?.length && !msg.debug.progress?.length && (
                <div className="debug-inline">{msg.debug.usage?.total_tokens || 0} tokens · {msg.debug.duration_ms}ms</div>
              )}
            </div>
          </div>
        ))}
      </div>
      {voiceActive ? (
        <div className="chat-input-area chat-input-voice-hint">
          <span>{ui("语音模式中，请通过麦克风交互")}</span>
        </div>
      ) : (
        <div className="chat-input-area">
          <div className="chat-input-row">
            <input
              className="chat-input"
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={ui("输入消息...")}
            />
            <button className="chat-send" onClick={sendMessage} disabled={!input.trim()}>
              <svg className="icon icon-sm" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M2 21 23 12 2 3v7l15 2-15 2v7Z" fill="currentColor" />
              </svg>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
