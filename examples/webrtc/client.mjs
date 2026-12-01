// Browser-only WebRTC client. The model is selected when starting the Gateway.
import { BrowserWebRtcConnection } from './webrtc-browser.mjs'
import { createExampleTranslator, localizeExamplePage } from './example-i18n.mjs'

const korean = {
  "麦克风已静音": "마이크가 음소거되었습니다.",
  "可以说话了": "말씀하세요",
  "你": "나",
  "已打断": "중단됨",
  "无法读取网关配置，请检查访问凭证": "게이트웨이 설정을 읽지 못했습니다. 접근 권한을 확인하세요.",
  "Omni 模式 · 可开启摄像头提问。模型由启动命令指定，页面不修改网关配置。": "Omni 모드 · 카메라로 질문 가능. 모델은 시작 명령으로 지정되며, 페이지에서 게이트웨이 설정을 수정하지 않습니다.",
  "Audio 模式 · 语音与文字对话。体验摄像头请以 example:webrtc:omni 重启网关。": "Audio 모드 · 음성 및 텍스트 대화. 카메라 체험하려면 example:webrtc:omni로 게이트웨이를 재시작하세요.",
  "已断开": "연결 해제됨",
  "正在思考": "생각 중입니다.",
  "本次模型回复失败，请查看连接详情或重试。": "이번 모델 응답이 실패했습니다. 연결 세부 정보를 확인하거나 다시 시도하세요.",
  "网关返回错误，请查看连接详情": "게이트웨이에서 오류가 발생했습니다. 연결 세부 정보를 확인하세요.",
  "语音服务暂不可用": "음성 서비스가 현재 사용 가능하지 않습니다.",
  "当前账号的语音正在被其他客户端使用，可在连接设置中选择接管。": "다른 클라이언트가 이 계정의 음성을 사용 중입니다. 연결 설정에서 음성 연결을 가져올 수 있습니다.",
  "正在说话": "말하는 중",
  "正在建立连接": "연결 중입니다.",
  "会话 ID 仅支持字母、数字、点、冒号、下划线和横线": "세션 ID는 알파벳, 숫자, 점, 콜론, 밑줄 및 하이픈만 지원됩니다.",
  "未获得麦克风或摄像头权限，请在浏览器地址栏允许访问后重试。": "마이크 또는 카메라 권한이 부여되지 않았습니다. 브라우저 주소창에서 접근 허용 후 다시 시도하세요.",
  "连接失败，可重试": "연결 실패. 다시 시도할 수 있습니다.",
  "麦克风开启": "마이크 켜짐",
  "无法读取模型信息，请检查网关状态或在连接设置中填写访问凭证。": "모델 정보를 읽지 못했습니다. 게이트웨이 상태를 확인하거나 연결 설정에서 접근 권한을 입력하세요.",
  "正在读取模型": "모델 정보 불러오는 중",
  "模型在启动时指定": "시작 시 모델 지정됨",
  "新会话": "새 세션",
  "连接设置": "연결 설정",
  "连接语音": "음성 연결",
  "断开": "연결 해제",
  "正在读取网关配置": "게이트웨이 설정 읽는 중...",
  "Gateway 访问凭证": "Gateway 인증 정보",
  "本机通常留空，不是百炼 API Key": "이 컴퓨터에서 접속할 때는 보통 비워 둡니다. Bailian API 키를 입력하는 곳이 아닙니다.",
  "接管当前账号已有客户端": "이 계정의 기존 음성 연결 가져오기",
  "模型在网关启动时指定，此页面不修改模型配置。相同身份与会话 ID 用于恢复对话。": "모델은 게이트웨이 시작 시 지정되며, 이 페이지에서는 모델 설정을 변경하지 않습니다. 동일한 신원과 세션 ID를 사용하여 대화를 복원합니다.",
  "连接语音或打断回复": "음성 연결 또는 응답 중단",
  "你说，我来调度。": "말씀해 주세요. 제가 처리할게요.",
  "尚未连接": "연결되지 않음",
  "对话记录": "대화 기록",
  "从一句话开始": "한 문장부터 시작해 보세요.",
  "开启麦克风，或在下方输入文字。": "마이크를 켜거나 아래에 텍스트를 입력하세요.",
  "请简短介绍一下你自己。": "본인을 간단하게 소개해 주세요.",
  "认识一下": "인사하기",
  "帮我规划今天的工作安排。": "오늘 일정을 계획해 주세요.",
  "规划今天": "일정 계획",
  "请描述你从摄像头里看到了什么。": "카메라에서 본 내용을 설명해 주세요.",
  "看看镜头": "카메라 확인",
  "实时画面": "실시간 화면",
  "Omni 输入": "Omni 입력",
  "消息": "메시지",
  "输入消息，或直接开口说话…": "메시지를 입력하거나 마이크에 말씀하세요…",
  "摄像头": "카메라",
  "Enter 发送 · Shift + Enter 换行": "Enter 전송 · Shift + Enter 줄바꿈",
  "打断": "중단",
  "发送": "보내기",
  "音视频通过媒体轨道传输，控制事件通过 DataChannel 传输。建议佩戴耳机。": "오디오/비디오는 미디어 트랙을 통해, 제어 이벤트는 DataChannel을 통해 전달됩니다. 이어폰 착용 권장.",
  "播放与连接详情": "재생 및 연결 정보",
  "开发者视图": "개발자 뷰",
  "确认已听完": "청취 완료 확인",
  "播放回执根据接收音量估计；若浏览器拦截自动播放，请点击播放器。此页面是 examples/webrtc 示例。": "수신 음량을 기준으로 재생 완료 여부를 추정합니다. 브라우저가 자동 재생을 차단했다면 플레이어를 누르세요. examples/webrtc 예제입니다."
}
const ui = createExampleTranslator(korean)
localizeExamplePage(ui)
const $ = id => document.getElementById(id)
let active = null
let closing = null
let connecting = false
let configuration = null
let muted = false
let messages = []
const lines = []
const historyKey = 'qwen-audio-agent.webrtc.session'
try { $('session').value = localStorage.getItem(historyKey) || 'webrtc-demo' } catch {}

function log(event) {
  const text = typeof event === 'string' ? event : JSON.stringify(event)
  lines.push(`${new Date().toLocaleTimeString()} ${text.slice(0, 4000)}`)
  if (lines.length > 80) lines.shift()
  $('log').textContent = lines.join('\n')
  $('log').scrollTop = $('log').scrollHeight
}
function notice(text = '') { $('notice').textContent = text; $('notice').hidden = !text }
function state(name, text) { $('app').dataset.state = name; $('status').textContent = text }
function headers() { const token = $('token').value.trim(); return token ? { Authorization: `Bearer ${token}` } : {} }
function controls() {
  const busy = connecting || Boolean(closing)
  const ready = active?.ready === true
  $('connect').disabled = Boolean(active) || busy
  $('disconnect').disabled = !active || Boolean(closing)
  $('send').disabled = !ready || busy
  $('interrupt').disabled = !ready || busy
  $('mute').disabled = !ready || busy
  $('camera').disabled = !configuration?.video_input || busy
  $('new-session').disabled = busy
  $('session').disabled = Boolean(active) || busy
  $('token').disabled = Boolean(active) || busy
  $('takeover').disabled = Boolean(active) || busy
}
function send(event) {
  return active?.send(event) || false
}
function receipt(type, responseId) { send({ type: `qwaudio.playback.${type}`, response_id: responseId }) }
function listening() { if (active?.ready) state('listening', muted ? ui('麦克风已静音') : ui('可以说话了')) }
function messageText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(part => part.text || part.transcript || '').join('\n')
  return ''
}
function renderMessages() {
  const container = $('messages')
  const atBottom = container.scrollHeight - container.clientHeight - container.scrollTop < 64
  const fragment = document.createDocumentFragment()
  for (const message of messages) {
    const article = document.createElement('article')
    article.className = `message ${message.role}${message.live ? ' live' : ''}`
    const title = document.createElement('header')
    title.textContent = message.role === 'user' ? ui('你') : 'qwen-audio'
    const content = document.createElement('div')
    content.className = 'content'
    content.textContent = message.content
    article.append(title, content)
    if (message.interrupted) { const hint = document.createElement('small'); hint.textContent = ui('已打断'); article.append(hint) }
    fragment.append(article)
  }
  $('message-list').replaceChildren(fragment)
  $('empty').hidden = messages.length > 0
  if (atBottom) container.scrollTop = container.scrollHeight
}
function transcript(event) {
  const role = event.type.startsWith('conversation.item.') ? 'user' : 'assistant'
  const final = event.type.endsWith('.completed') || event.type.endsWith('.done')
  const text = final ? event.transcript : event.delta
  if (typeof text !== 'string') return
  const id = `${role}:${event.response_id || event.item_id || 'current'}`
  let message = messages.find(item => item.id === id)
  if (!message && role === 'user') message = messages.find(item => item.pending && item.content === text)
  if (!message) { message = { id, role, content: '', live: true }; messages.push(message) }
  message.id = id
  message.pending = false
  message.content = final || text.startsWith(message.content) ? text : message.content + text
  message.live = !final
  messages = messages.slice(-200)
  renderMessages()
}

async function loadConfiguration() {
  const response = await fetch('/api/v1/webrtc/config', { headers: headers(), signal: AbortSignal.timeout(5000) })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error?.message || ui('无法读取网关配置，请检查访问凭证'))
  configuration = result
  $('model').textContent = result.model
  $('model-label').textContent = result.video_input ? 'Qwen Omni' : 'Qwen Audio'
  $('model-capabilities').textContent = result.video_input ? 'Text · Audio · Video' : 'Text · Audio'
  $('model-note').textContent = result.video_input
    ? ui('Omni 模式 · 可开启摄像头提问。模型由启动命令指定，页面不修改网关配置。')
    : ui('Audio 模式 · 语音与文字对话。体验摄像头请以 example:webrtc:omni 重启网关。')
  $('vision-prompt').hidden = !result.video_input
  if (!result.video_input) $('camera').checked = false
  controls()
  return result
}

async function disconnect() {
  if (closing) return closing
  const current = active
  active = null
  if (!current) return
  closing = (async () => {
    clearInterval(current.meter)
    for (const track of current.camera?.getTracks() || []) track.stop()
    await current.close()
    $('preview').srcObject = null
    $('camera-panel').hidden = true
    $('ack').disabled = true
    $('elapsed').textContent = '00:00'
    $('app').style.setProperty('--level', 0)
    for (const message of messages) message.live = false
    renderMessages()
    state('idle', ui('已断开'))
  })()
  controls()
  try { await closing } finally { closing = null; controls() }
}

function received(current, event) {
  if (active !== current) return
  log(event)
  if (event.type === 'session.updated') {
    listening()
    controls()
    if (!current.historyRequested) {
      current.historyRequested = true
      send({ type: 'qwaudio.command', event: { type: 'conversation.history', event_id: crypto.randomUUID(), session_id: current.sessionId } })
    }
  }
  if (event.type.includes('audio_transcription.') || event.type.startsWith('response.audio_transcript.')) transcript(event)
  if (event.type === 'response.created') state('processing', ui('正在思考'))
  if (event.type === 'qwaudio.output.started') {
    $('ack').disabled = false
  }
  if (event.type === 'output_audio_buffer.cleared') {
    for (const message of messages) if (message.live && message.role === 'assistant') { message.live = false; message.interrupted = true }
    renderMessages()
    listening()
  }
  if (event.type === 'response.done' && event.response?.status === 'failed') notice(ui('本次模型回复失败，请查看连接详情或重试。'))
  if (event.type === 'error') notice(event.error?.message || ui('网关返回错误，请查看连接详情'))
  if (event.type === 'qwaudio.event') {
    const item = event.event
    if (item.type === 'conversation.history.result') {
      const history = (item.messages || []).filter(message => ['user', 'assistant'].includes(message.role)).slice(-40)
        .map((message, index) => ({ id: `history:${message.id || index}`, role: message.role, content: messageText(message.content) }))
      const pending = messages.filter(message => message.pending)
      messages = [...history, ...pending.filter(message => !history.some(saved => saved.role === message.role && saved.content === message.content))]
      renderMessages()
    }
    if (item.type === 'voice.connection' && item.state === 'unavailable') notice(item.message || ui('语音服务暂不可用'))
    if (item.type === 'voice.ownership' && item.state === 'busy') notice(ui('当前账号的语音正在被其他客户端使用，可在连接设置中选择接管。'))
    if (item.type === 'transcript.discard') {
      const id = item.itemId || item.turnId
      messages = messages.filter(message => !id || message.id !== `user:${id}`)
      renderMessages()
    }
  }
  if (event.type === 'qwaudio.connection.closed') void disconnect()
}

function analyser(context, stream) {
  const source = context.createMediaStreamSource(stream)
  const node = context.createAnalyser()
  node.fftSize = 1024
  source.connect(node)
  const samples = new Float32Array(node.fftSize)
  return () => {
    node.getFloatTimeDomainData(samples)
    return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length)
  }
}
function meter(current) {
  const seconds = Math.floor((performance.now() - current.startedAt) / 1000)
  $('elapsed').textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
  const input = current.inputLevel?.() || 0
  const output = current.outputLevel?.() || 0
  $('app').style.setProperty('--level', Math.min(1, Math.max(muted ? 0 : input, output) * 5))
}

async function connect() {
  if (active || closing || connecting) return
  const auth = headers()
  const current = new BrowserWebRtcConnection({ sessionId: $('session').value.trim(), takeover: $('takeover').checked,
    audio: $('remote'),
    fetch: (url, init = {}) => fetch(url, { ...init, headers: { ...auth, ...init.headers } }),
    onEvent: event => received(current, event),
    onState: value => { if (active === current && value === 'disconnected') void disconnect() },
    onError: error => { notice(error.message); log(error.message) },
    onPlayback: value => {
      if (active !== current) return
      if (value === 'speaking') state('speaking', ui('正在说话'))
      else { $('ack').disabled = true; listening() }
    },
  })
  current.startedAt = performance.now()
  active = current
  connecting = true
  controls()
  notice()
  state('connecting', ui('正在建立连接'))
  try {
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(current.sessionId)) throw new Error(ui('会话 ID 仅支持字母、数字、点、冒号、下划线和横线'))
    const config = await loadConfiguration()
    if (active !== current) return
    try { localStorage.setItem(historyKey, current.sessionId) } catch {}
    await current.connect()
    if (active !== current || current.closed) return
    await current.activateAudio()
    await current.setMicrophoneEnabled(!muted)
    if (active !== current) return
    if (current.microphone) current.inputLevel = analyser(current.context, current.microphone)
    if ($('camera').checked && config.video_input) {
      const camera = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 10, max: 15 } } })
      if (active !== current) { camera.getTracks().forEach(track => track.stop()); return }
      current.camera = camera
      await current.setVideoTrack(camera.getVideoTracks()[0])
      $('preview').srcObject = camera
    }
    $('camera-panel').hidden = !current.camera
    current.meter = setInterval(() => { if (active === current) meter(current) }, 50)
  } catch (error) {
    if (active === current) {
      await disconnect()
      const detail = error.name === 'NotAllowedError' ? ui('未获得麦克风或摄像头权限，请在浏览器地址栏允许访问后重试。') : error.message
      notice(detail); log(detail); state('error', ui('连接失败，可重试'))
    }
  } finally { connecting = false; controls() }
}

$('connect').onclick = () => void connect()
$('disconnect').onclick = () => void disconnect()
$('interrupt').onclick = () => active?.interrupt()
$('orb').onclick = () => { if (!active) void connect(); else if (active.ready) active.interrupt() }
$('mute').onclick = () => {
  muted = !muted
  $('mute').setAttribute('aria-pressed', String(muted))
  $('mute').querySelector('span').textContent = muted ? ui('麦克风已静音') : ui('麦克风开启')
  active?.setMicrophoneEnabled(!muted).catch(error => notice(error.message))
  listening()
}
$('camera').onchange = async () => { if (active) { await disconnect(); await connect() } }
$('settings-toggle').onclick = () => {
  $('settings-panel').hidden = !$('settings-panel').hidden
  $('settings-toggle').setAttribute('aria-expanded', String(!$('settings-panel').hidden))
}
$('new-session').onclick = async () => {
  const reconnect = Boolean(active)
  await disconnect()
  $('session').value = crypto.randomUUID()
  try { localStorage.setItem(historyKey, $('session').value) } catch {}
  messages = []; renderMessages(); notice()
  if (reconnect) await connect()
}
$('message').onsubmit = event => {
  event.preventDefault()
  const text = $('text').value.trim()
  if (!text || !active?.ready) return
  if (!send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })) return
  send({ type: 'response.create' })
  messages.push({ id: `local:${crypto.randomUUID()}`, role: 'user', content: text, pending: true })
  renderMessages()
  $('messages').scrollTop = $('messages').scrollHeight
  $('text').value = ''
  state('processing', ui('正在思考'))
}
$('text').onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); $('message').requestSubmit() }
}
for (const button of document.querySelectorAll('[data-prompt]')) button.onclick = () => { $('text').value = button.dataset.prompt; $('text').focus() }
$('ack').onclick = () => {
  for (const [responseId, output] of active?.outputs || []) { if (!output.started) receipt('started', responseId); receipt('ended', responseId) }
  active?.outputs.clear(); $('ack').disabled = true; listening()
}
window.addEventListener('pagehide', () => { void disconnect() })
controls()
void loadConfiguration().catch(error => { log(error.message); $('model-note').textContent = ui('无法读取模型信息，请检查网关状态或在连接设置中填写访问凭证。') })
