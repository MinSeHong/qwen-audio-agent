// 고객 상담 화면의 음성 채널. 마이크에서 수집한 소리를 PCM16으로 변환해 게이트웨이로 보내고 수신 오디오는 큐에 넣어 재생한다.
//
// 왜 `web/src/useRealtimeVoice.js`를 직접 재사용하지 않는가? 그것은 React Hook 이며, `useRef`, `useReducer`와
// `shared/` 하위의 여섯 개 모듈에 의존하고 있다. 하지만 이 작업대는 순수 HTML과 네이티브 모듈로 작성된 페이지이다. 그대로 가져오려면 React를
// 도입하거나, Hook을 알아볼 수 없는 형태로 분해해야 한다. 프로토콜 자체는 세 가지 일만 한다:
//   송신 메시지 {type:'audio.append', audio: base64(PCM16 @16k)}
//   수신 메시지 {type:'audio.delta', audio: base64, sampleRate: 24000, responseId}
//   재생 중 voice.state=listening 또는 playback.clear가 오면 중단한다. 30줄 정도로 구현할 수 있으므로 프로토콜에 맞춰 다시 작성하고,
// 코덱과 재생 대기열 알고리즘만 가져온다(web/src/audio.js와 useRealtimeVoice.js:479의 play).
//
// `AudioContext`과 `mediaDevices`를 외부에서 주입하는 것은 가독성을 위한 것이 아닙니다. 이 두 개는 Node.js 환경에 존재하지 않으므로,
// 주입함으로써 인코딩/디코딩, 큐 순서, 샘플링 레이트 전환이 단위 테스트에서 실행될 수 있게 됩니다. 이를 통해 개발자가 브라우저에서 직접 청취할 필요가 없습니다.

const DEFAULT_INPUT_RATE = 16_000
const DEFAULT_OUTPUT_RATE = 24_000
// 48kHz에서 2048프레임은 약 43ms다. 청크가 크면 지연이 들리고 작으면 base64 처리 비용의 비중이 커진다. 문제 발생 시 동작을 비교할 수 있도록
// web/ 프런트엔드와 같은 값을 사용한다.
const FRAME_SIZE = 2048
// 큐 시작 시 안전 여분 시간입니다. 0 이면 첫 번째 항목이 currentTime를 따라가지 못해 침묵으로 제거됩니다.
const SCHEDULE_MARGIN = 0.02

export function resample(input, from, to) {
  if (from === to) return input
  const ratio = from / to
  const output = new Float32Array(Math.max(1, Math.round(input.length / ratio)))
  for (let index = 0; index < output.length; index += 1) {
    const position = index * ratio
    const before = Math.floor(position)
    const after = Math.min(input.length - 1, before + 1)
    output[index] = input[before] * (1 - position + before) + input[after] * (position - before)
  }
  return output
}

export function pcmBase64(samples) {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  samples.forEach((sample, index) => {
    // 마이크로폰 게인 증폭 시 [-1, 1] 범위를 초과하여 1.2와 같은 값이 발생할 수 있습니다. 이 경우 `setInt16`을 호출하면 오버플로우가 발생해 큰 음수
    // 값으로 감싸집니다. 이는 소리가 더 크게 들리는 것이 아니라 찢어지는 소리(클리핑)로 인식됩니다.
    const clamped = Math.max(-1, Math.min(1, sample))
    view.setInt16(index * 2, clamped * 0x7fff, true)
  })
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary)
}

export function decodePcm(base64) {
  const binary = atob(base64)
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
  const view = new DataView(bytes.buffer)
  const output = new Float32Array(bytes.length / 2)
  for (let index = 0; index < output.length; index += 1) {
    output[index] = view.getInt16(index * 2, true) / 0x8000
  }
  return output
}

// 수신 오디오 재생.
//
// 게이트웨이는 한 문장의 오디오를 수십 조각으로 나누어 차례로 보낸다. 조각마다 즉시 start()를 호출하면 소리가 겹친다. cursor에 이전 조각의 종료 시점을
// 기록하고 다음 조각을 그 시점에 이어 재생한다.
//
// 왜 재생 진행 상황을 게이트웨이로 반드시 보고해야 하는가? 게이트웨이는 "오디오 전송이 완료되었다"는 의미만 있는 것이 아니다. 어시스턴트의 전사는 서버에서 먼저
// pendingTranscripts 배열에 쌓여 있으며, 클라이언트로부터 playback.started 이벤트를 받으면 비로소 flush된다 — 이 단계가 동시에
// 해당 문장을 대화 기록(realtime-presentation-runtime.mjs의 #flushPendingTranscripts)에 반영하는 역할을 수행한다.
// → #emitTranscript → conversationSync.record）。
//
// 회보되지 않은 결과 실측: 고객 서비스의 목소리는 정상적으로 재생되지만, 대화 기록에는 [어시스턴트 메시지가 하나도 없음]으로,
// `/api/conversations/:id/messages` 엔드포인트는 모두 user 메시지만 포함됩니다. 따라서 출구 감사 (export audit)는 원문을
// 기준으로 할 수 없습니다. 이는 단순한 알림 누수가 아니라 데이터 흐름의 절반이 누락된 것입니다.
export function createPlaybackQueue({
  contextFactory,
  outputRate = DEFAULT_OUTPUT_RATE,
  onStarted = () => {},
  onEnded = () => {},
  onCancelled = () => {},
} = {}) {
  if (typeof contextFactory !== 'function') {
    throw new Error('createPlaybackQueue 需要 contextFactory')
  }
  let context = null
  let cursor = 0
  let sources = []
  // 각 responseId에 대해 하나의 진행 상태를 유지합니다. responseId는 게이트웨이가 해당 문장을 인식하는 근거입니다 — 응답 시 이를 포함하지 않으면
  // 게이트웨이는 어떤 문장에 대한 확인인지 알 수 없어 해당 응답을 바로 버리게 됩니다.
  const tracked = new Map()

  const ensure = () => {
    // AudioContext는 “통화 시작” 버튼을 클릭한 사용자 동작 안에서 처음 생성한다. 그렇지 않으면 브라우저 자동 재생 정책 때문에 suspended 상태가
    // 되어 연결돼도 소리가 나지 않을 수 있다.
    if (!context) context = contextFactory()
    if (context.state === 'suspended') context.resume?.()
    return context
  }

  const stateOf = (responseId) => {
    if (!tracked.has(responseId)) {
      tracked.set(responseId, {
        pending: 0, started: false, done: false, ended: false, timer: null,
      })
    }
    return tracked.get(responseId)
  }

  const markStarted = (responseId) => {
    const state = tracked.get(responseId)
    if (!state || state.started || state.ended) return
    state.started = true
    if (state.timer !== null) {
      clearTimeout(state.timer)
      state.timer = null
    }
    onStarted(responseId)
  }

  const finishIfDone = (responseId) => {
    const state = tracked.get(responseId)
    // 음성 데이터가 아직 계속 도착하고 있는 상태(!done)에서 이미 큐에 대기 중인 클립이 일시적으로 0으로 초기화될 수 있습니다. 이때 ended를 보고하면
    // 게이트웨이에게 "이 문장은 끝났습니다"라고 알리는 효과가 생기는데, 실제로는 뒷부분이 아직 재생되지 않은 상태입니다.
    if (!state || state.ended || !state.done || state.pending > 0) return
    state.ended = true
    tracked.delete(responseId)
    onEnded(responseId)
  }

  return {
    // 클릭 콜백을 통해 동기적으로 호출하며, 첫 번째 하행 오디오 패킷이 도착한 후 컨텍스트를 생성하지 않습니다.
    prepare: ensure,
    play(base64, sampleRate = outputRate, responseId = '') {
      const active = ensure()
      const samples = decodePcm(base64)
      if (!samples.length) return null
      const buffer = active.createBuffer(1, samples.length, sampleRate || outputRate)
      buffer.copyToChannel(samples, 0)
      const source = active.createBufferSource()
      source.buffer = buffer
      source.connect(active.destination)
      const start = Math.max(active.currentTime + SCHEDULE_MARGIN, cursor)
      cursor = start + buffer.duration
      sources.push(source)
      const state = responseId ? stateOf(responseId) : null
      if (state) state.pending += 1
      source.onended = () => {
        sources = sources.filter(other => other !== source)
        if (!state) return
        state.pending -= 1
        // onended는 재생이 시작됐다는 보조 신호이기도 하다. 재생 종료는 시작 이후에만 발생한다. 백그라운드 탭에서는 타이머가 수 초 지연되거나 실행되지 않을 수
        // 있다. web/ 프런트엔드도 Electron용으로 같은 처리를 둔다(web/src/playback-lifecycle.js 참고).
        markStarted(responseId)
        finishIfDone(responseId)
      }
      source.start(start)
      if (state && !state.started && state.timer === null) {
        // 벽시계가 정각을 가리킨다고 해서 오디오가 끝난 것은 아닙니다: suspended 상태에서는 오디오 클럭이 멈춥니다.
        const checkStarted = () => {
          state.timer = null
          if (tracked.get(responseId) !== state || state.started) return
          if (active.state === 'running' && active.currentTime >= start) {
            markStarted(responseId)
          } else {
            state.timer = setTimeout(checkStarted, 20)
          }
        }
        state.timer = setTimeout(checkStarted, Math.max(0, (start - active.currentTime) * 1000))
      }
      return { start, end: cursor }
    },
    // 게이트웨이가 이 문장의 오디오를 모두 보냈다고 알려줍니다(audio.done). 그 이전에 ended를 보고하면 안 됩니다.
    markDone(responseId) {
      if (!responseId || !tracked.has(responseId)) return
      stateOf(responseId).done = true
      finishIfDone(responseId)
    },
    // 중단. 고객이 말하기 시작하면 즉시 침묵해야 합니다 — 이는 음성 시나리오에서 가장 자주 간과되지만, 누락되면 매우 어색하게 들립니다 (고객은 다음 문장을 말하고
    // 있는 반면 상담원은 이전 문장을 계속 읽는 중이기 때문입니다).
    stop() {
      for (const source of sources) {
        try {
          source.stop()
        } catch {
          // 아직 start가 안 된 source에 stop을 호출하면 예외가 발생하므로 무시해도 됩니다.
        }
      }
      sources = []
      cursor = 0
      // [중단된 문장은 반드시 소거해야 함] 그렇지 않으면 게이트웨이가 그 문장의 ended를 계속 기다리게 되고 해당 response 컨텍스트도 회수되지 않고 계속 붙어
      // 있게 됩니다.
      for (const [responseId, state] of [...tracked]) {
        if (state.timer !== null) clearTimeout(state.timer)
        tracked.delete(responseId)
        if (state.ended) continue
        onCancelled(responseId, state.started)
      }
    },
    close() {
      this.stop()
      context?.close?.()
      context = null
    },
    get playing() {
      return sources.length > 0
    },
  }
}

// 상행 수집.
//
// [ScriptProcessorNode를 AudioWorklet 대신 사용함] AudioWorklet은 별도의 .js 파일을 addModule로 등록해야 하지만 이
// 워크벤치는 단일 페이지 + 하나의 모듈로 구성되어 있어 추가 파일은 server.mjs에서 수동으로 라우팅을 써야 합니다. web/ 프론트엔드도
// ScriptProcessor를 사용합니다(useRealtimeVoice.js:814), 동작이 비교 가능합니다. 이는 폐기된 API 임에도 불구하고 이 데모의 수명
// 동안 사라지지 않을 것입니다.
export function createMicrophoneStream({
  mediaDevices,
  contextFactory,
  onChunk,
  onError = () => {},
  targetRate = DEFAULT_INPUT_RATE,
  frameSize = FRAME_SIZE,
} = {}) {
  if (!mediaDevices?.getUserMedia) throw new Error('createMicrophoneStream 需要 mediaDevices')
  if (typeof contextFactory !== 'function') throw new Error('createMicrophoneStream 需要 contextFactory')
  if (typeof onChunk !== 'function') throw new Error('createMicrophoneStream 需要 onChunk')

  let media = null
  let context = null
  let processor = null
  let source = null
  let muted = false
  let rate = targetRate
  let generation = 0
  let starting = null

  const release = () => {
    processor?.disconnect()
    source?.disconnect()
    if (processor) processor.onaudioprocess = null
    for (const track of media?.getTracks?.() || []) track.stop()
    context?.close?.()?.catch?.(onError)
    media = null
    context = null
    processor = null
    source = null
  }

  return {
    async start() {
      if (media) return true
      if (starting) return starting
      const version = generation
      const pending = (async () => {
        // 고객 상담은 스피커폰 통화이므로 세 옵션을 모두 켠다. 반향 제거를 끄면 모델이 자신의 음성을 고객 발화로 인식할 수 있다.
        const granted = await mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        })
        // 권한 팝업은 취소할 수 없으며, 끊긴 후 늦게 도착하는 스트림은 반드시 종료되어야 하고 다음 통화와 겹쳐서는 안 됩니다.
        if (version !== generation) {
          for (const track of granted.getTracks()) track.stop()
          return false
        }
        media = granted
        try {
          context = contextFactory()
          source = context.createMediaStreamSource(media)
          processor = context.createScriptProcessor(frameSize, 1, 1)
          processor.onaudioprocess = event => {
            if (muted) return
            try {
              const input = event.inputBuffer.getChannelData(0)
              // 샘플링 레이트는 voice.ready 이벤트로 알려지며 16k가 아닐 수 있습니다. context.sampleRate는 보통 48k 이므로 두 값이 다르면
              // 리샘플링을 해야 합니다 — 그렇지 않으면 서버 측에서 들리는 것이 변조된 음성이 됩니다.
              onChunk(pcmBase64(resample(input, context.sampleRate, rate)))
            } catch (error) {
              onError(error)
            }
          }
          source.connect(processor)
          // destination에 반드시 연결해야 합니다: 듣지 않아도 됩니다.] ScriptProcessorNode가 destination 없이 연결되지 않으면 일부
          // 구현에서는 오디오 프로세스 콜백이 한 번도 호출되지 않습니다 — 현상은 '마이크등은 켜져있지만 데이터가 업로드되지 않는다'는 것입니다.
          processor.connect(context.destination)
          return true
        } catch (error) {
          release()
          throw error
        }
      })()
      starting = pending
      try {
        return await pending
      } finally {
        if (starting === pending) starting = null
      }
    },
    stop() {
      generation += 1
      starting = null
      release()
    },
    setMuted(value) {
      muted = Boolean(value)
    },
    setTargetRate(value) {
      if (Number.isFinite(value) && value > 0) rate = value
    },
    get active() {
      return Boolean(media)
    },
    get targetRate() {
      return rate
    },
  }
}

export const VOICE_DEFAULTS = Object.freeze({
  inputRate: DEFAULT_INPUT_RATE,
  outputRate: DEFAULT_OUTPUT_RATE,
  frameSize: FRAME_SIZE,
})
