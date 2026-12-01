import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createMicrophoneStream,
  createPlaybackQueue,
  decodePcm,
  pcmBase64,
  resample,
} from '../voice.mjs'

// 음성 채널의 단위 테스트. [왜 테스트가 필요한가] 오디오 문제는 모두 '잘못 들리는' 현상일 뿐, 예외나 로그는 없습니다 — 변조, 크랙링, 두 개의 음이 겹치는
// 경우 등 모든 오류를 사람이 브라우저에서 직접 들어야만 발견할 수 있습니다. 인코딩/디코딩, 리샘플링, 큐잉 순서를 Node에서 실행함으로써 적어도 이 세 가지가
// 틀리지 않았음을 보장합니다.

// AudioContext는 Node 환경에 존재하지 않으므로, 여기서는 소스 시작/종료 시점을 기록하는 데만 쓰는 가짜 AudioContext를 만듭니다: 실제
// 음파를 내지 않지만 각 소스의 재생 시작 순서를 추적하여 순서 검증이 가능합니다.
function fakeContext({ currentTime = 0, sampleRate = 48_000 } = {}) {
  const started = []
  // 실제 브라우저에서는 source.stop()가 onended를 트리거하지만 가짜는 그렇지 않습니다 — 따라서 source를 저장해두고 테스트가 스스로 '재생 완료'
  // 시점을 결정하게 합니다.
  const sources = []
  const context = {
    currentTime,
    sampleRate,
    sources,
    state: 'running',
    destination: { name: 'destination' },
    closed: false,
    resumed: 0,
    started,
    resume() {
      this.resumed += 1
    },
    close() {
      this.closed = true
    },
    createBuffer(channels, length, rate) {
      return {
        length,
        sampleRate: rate,
        duration: length / rate,
        channelData: null,
        copyToChannel(data) {
          this.channelData = data
        },
      }
    },
    createBufferSource() {
      const source = {
        buffer: null,
        onended: null,
        stopped: false,
        connect() {},
        start(when) {
          started.push({ when, duration: this.buffer.duration })
        },
        stop() {
          this.stopped = true
        },
      }
      sources.push(source)
      return source
    },
  }
  return context
}

test('PCM16 编解码往返后波形基本不变', () => {
  const input = new Float32Array([0, 0.5, -0.5, 1, -1, 0.25])
  const output = decodePcm(pcmBase64(input))
  assert.equal(output.length, input.length)
  for (const [index, sample] of input.entries()) {
    // int16 양자화 오차의 상한은 약 1/32768 입니다.
    assert.ok(Math.abs(output[index] - sample) < 0.0001,
      `第 ${index} 个样本偏差过大：${output[index]} vs ${sample}`)
  }
})

test('超出 [-1,1] 的样本被夹住而不是溢出回绕', () => {
  // [이 규칙은 '음량이 커졌다'는 착각으로 이어지는 크랙링(buzzing) 버그를 막습니다.] 클립을 사용하지 않으면 1.2 * 0x7fff가 음수로 오버플로우되어
  // 파형이 반전됩니다 — 귀에는 찢어지는 소리로 들립니다.
  const output = decodePcm(pcmBase64(new Float32Array([1.8, -1.8])))
  assert.ok(output[0] > 0.99, `正向溢出没被夹住：${output[0]}`)
  assert.ok(output[1] < -0.99, `负向溢出没被夹住：${output[1]}`)
})

test('重采样按比例改变长度，同采样率时原样返回', () => {
  const input = new Float32Array(480)
  assert.equal(resample(input, 48_000, 16_000).length, 160)
  assert.equal(resample(input, 16_000, 48_000).length, 1440)
  // 동일한 샘플링 레이트에서는 반드시 동일한 객체를 반환해야 합니다: 43ms 간격의 콜백에서 매 프레임마다 복사하면 CPU를 헛되게 소모합니다.
  assert.equal(resample(input, 16_000, 16_000), input)
})

test('下行音频依次排队，后一片接在前一片结束处', () => {
  const context = fakeContext({ currentTime: 1 })
  const queue = createPlaybackQueue({ contextFactory: () => context })
  const chunk = pcmBase64(new Float32Array(2_400)) // 24k 샘플링 레이트에서 정확히 0.1초

  const first = queue.play(chunk, 24_000)
  const second = queue.play(chunk, 24_000)

  // 첫 번째 조각에는 안전 마진을 남겨야 한다. 그렇지 않으면 currentTime를 따라가지 못해 소리가 잘려나갈 수 있다.
  assert.ok(first.start > 1, `第一片起播时刻应大于 currentTime：${first.start}`)
  assert.ok(Math.abs(first.end - (first.start + 0.1)) < 1e-9)
  // [중요] 두 번째 조각은 반드시 첫 번째 조각 이후에 연결되어야 한다. 모두 currentTime에서 재생을 시작한다면 한 구절의 여러 조각들이 겹쳐서 하나의 큰
  // 잡음으로 들릴 것이다.
  assert.equal(second.start, first.end)
})

test('打断会停掉全部在播的源并把游标清零', () => {
  const context = fakeContext({ currentTime: 0 })
  const queue = createPlaybackQueue({ contextFactory: () => context })
  const chunk = pcmBase64(new Float32Array(2_400))
  queue.play(chunk, 24_000)
  queue.play(chunk, 24_000)
  assert.equal(queue.playing, true)

  queue.stop()
  assert.equal(queue.playing, false)
  // 커서를 초기화해야 다음 문장이 중단된 문장 뒤에서 0.2초를 기다리지 않고 바로 재생된다.
  const next = queue.play(chunk, 24_000)
  assert.ok(next.start < 0.1, `打断后下一句起播太晚：${next.start}`)
})

test('suspended 的 AudioContext 会被叫醒', () => {
  // 브라우저의 자동 재생 정책은 사용자 제스처가 아닌 곳에서 생성된 컨텍스트를 suspended 상태로 걸고, 그 결과 '모든 것이 정상인데 소리가 안 나옴'과 같은
  // 현상이 발생한다.
  const context = fakeContext()
  context.state = 'suspended'
  const queue = createPlaybackQueue({ contextFactory: () => context })
  queue.play(pcmBase64(new Float32Array(240)), 24_000)
  assert.equal(context.resumed, 1)
})

// ── 마이크 수집 ──

function fakeMic() {
  const context = fakeContext({ sampleRate: 48_000 })
  let processor = null
  context.createMediaStreamSource = () => ({ connect() {} , disconnect() {} })
  context.createScriptProcessor = () => {
    processor = { onaudioprocess: null, connect() {}, disconnect() {} }
    return processor
  }
  const tracks = [{ stopped: false, stop() { this.stopped = true } }]
  const mediaDevices = {
    calls: [],
    async getUserMedia(constraints) {
      this.calls.push(constraints)
      return { getTracks: () => tracks }
    },
  }
  return { context, mediaDevices, tracks, feed: samples => processor.onaudioprocess({
    inputBuffer: { getChannelData: () => samples },
  }) }
}

test('采集时申请回声消除，并把 48k 重采样到目标采样率', async () => {
  const rig = fakeMic()
  const chunks = []
  const mic = createMicrophoneStream({
    mediaDevices: rig.mediaDevices,
    contextFactory: () => rig.context,
    onChunk: audio => chunks.push(audio),
    targetRate: 16_000,
  })
  await mic.start()

  // 핸즈프리 통화는 반드시 에코 제거를 켜야 한다. 그렇지 않으면 모델이 방금 말한 자신의 목소리를 듣고 고객이라고 잘못 인식하게 된다.
  assert.equal(rig.mediaDevices.calls[0].audio.echoCancellation, true)

  rig.feed(new Float32Array(2_400))
  assert.equal(chunks.length, 1)
  // 48k → 16k: 2400 프레임을 800 프레임으로 줄이고, PCM16은 1600 바이트로 감소한다.
  assert.equal(decodePcm(chunks[0]).length, 800)
})

test('服务端指定的采样率会被采用', async () => {
  const rig = fakeMic()
  const chunks = []
  const mic = createMicrophoneStream({
    mediaDevices: rig.mediaDevices,
    contextFactory: () => rig.context,
    onChunk: audio => chunks.push(audio),
    targetRate: 16_000,
  })
  await mic.start()
  // voice.ready가 24k를 알리면 반드시 이에 맞춰 변경해야 한다. 그렇지 않으면 업링크가 변조되어 인식 결과가 이상하게 나빠지고, 마치 '모델이 안 되는
  // 것'처럼 보일 것이다.
  mic.setTargetRate(24_000)
  rig.feed(new Float32Array(2_400))
  assert.equal(decodePcm(chunks[0]).length, 1_200)
})

test('停止采集会关掉麦克风轨道', async () => {
  const rig = fakeMic()
  const mic = createMicrophoneStream({
    mediaDevices: rig.mediaDevices,
    contextFactory: () => rig.context,
    onChunk: () => {},
  })
  await mic.start()
  assert.equal(mic.active, true)
  mic.stop()
  // [track을 실제로 stop 해야 함] 단순히 노드를 disconnect 하는 것만으로는 브라우저 탭의 녹음 빨간 점이 계속 켜져 있어 사용자가 여전히 녹음
  // 중이라고 오해하게 된다.
  assert.equal(rig.tracks[0].stopped, true)
  assert.equal(mic.active, false)
})

test('麦克风初始化重入只申请一份流', async () => {
  const rig = fakeMic()
  const mic = createMicrophoneStream({
    mediaDevices: rig.mediaDevices, contextFactory: () => rig.context, onChunk() {},
  })
  await Promise.all([mic.start(), mic.start()])
  mic.stop()
  assert.equal(rig.mediaDevices.calls.length, 1)
  assert.equal(rig.tracks[0].stopped, true)
})

test('授权返回之前挂断，迟到的流立即关闭且不创建音频节点', async () => {
  let grant
  let stopped = 0
  const mic = createMicrophoneStream({
    mediaDevices: { getUserMedia: () => new Promise(resolve => { grant = resolve }) },
    contextFactory: () => assert.fail('挂断后不能创建音频上下文'),
    onChunk() {},
  })
  const starting = mic.start()
  mic.stop()
  grant({ getTracks: () => [{ stop() { stopped += 1 } }] })
  assert.equal(await starting, false)
  assert.equal(stopped, 1)
  assert.equal(mic.active, false)
})

test('旧授权迟到不覆盖新一轮麦克风', async () => {
  const rig = fakeMic()
  let grantOld
  let calls = 0
  let oldStopped = false
  const mic = createMicrophoneStream({
    mediaDevices: { getUserMedia: () => ++calls === 1
      ? new Promise(resolve => { grantOld = resolve })
      : rig.mediaDevices.getUserMedia({}) },
    contextFactory: () => rig.context, onChunk() {},
  })
  const old = mic.start()
  mic.stop()
  await mic.start()
  grantOld({ getTracks: () => [{ stop() { oldStopped = true } }] })
  await old
  assert.equal(oldStopped, true)
  assert.equal(mic.active, true)
  assert.equal(rig.tracks[0].stopped, false)
  mic.stop()
  assert.equal(rig.tracks[0].stopped, true)
})

test('创建采集节点失败时释放已获得的麦克风', async () => {
  const rig = fakeMic()
  const mic = createMicrophoneStream({
    mediaDevices: rig.mediaDevices,
    contextFactory() { throw new Error('音频设备不可用') }, onChunk() {},
  })
  await assert.rejects(mic.start(), /音频设备不可用/)
  assert.equal(rig.tracks[0].stopped, true)
  assert.equal(mic.active, false)
})

// - 재생 진행 상황 보고 -
// [이 그룹은 '게이트웨이에게 알리는 것'이 아니라 전체 데이터 경로를 지키는 것] 게이트웨이는 고객 측의 전사 결과를 pendingTranscripts에 담아
// playback.started를 기다리고, 이를 받으면 flush를 호출하고, flush 내부에서 conversationSync.record를 호출하여 데이터를
// 저장한다. 고객 페이지에서는 처음에 이 세 가지 피드백을 누락했는데, 실제 동작은 다음과 같음: 고객의 목소리는 정상적으로 재생되지만
// /api/conversations/:id/messages 엔드포인트에는 [어시스턴트의 메시지가 하나도 없음] — 사용자는 고객이 무엇을 말했는지만 보게 되고, 감사
// 로그에도 원문 기록이 없어 검증할 수 없다.

// 한 구절의 base64 단편. 내용은 중요하지 않으며, 샘플을 복원할 수 있으면 됨.
const CHUNK = pcmBase64(new Float32Array([0.1, -0.1, 0.2, -0.2]))

function recordingQueue(context) {
  const events = []
  const queue = createPlaybackQueue({
    contextFactory: () => context,
    onStarted: id => events.push(['started', id]),
    onEnded: id => events.push(['ended', id]),
    onCancelled: (id, started) => events.push(['cancelled', id, started]),
  })
  return { queue, events }
}

test('音频暂停或播放时钟未到时，不能提前确认起播', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const context = fakeContext()
  context.state = 'suspended'
  const { queue, events } = recordingQueue(context)
  t.after(() => queue.close())
  const { start } = queue.play(CHUNK, 24_000, 'paused')
  t.mock.timers.tick(100)
  assert.deepEqual(events, [])
  context.state = 'running'
  t.mock.timers.tick(100)
  assert.deepEqual(events, [])
  context.currentTime = start
  t.mock.timers.tick(100)
  assert.deepEqual(events, [['started', 'paused']])
})

test('暂停期间取消后不再等待或回报起播', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const context = fakeContext()
  context.state = 'suspended'
  const { queue, events } = recordingQueue(context)
  queue.play(CHUNK, 24_000, 'cancel-before-start')
  queue.stop()
  context.currentTime = 1
  context.state = 'running'
  t.mock.timers.tick(100)
  assert.deepEqual(events, [['cancelled', 'cancel-before-start', false]])
})

test('一句话的多个音频片只回报一次 playback.started', async () => {
  const context = fakeContext({ currentTime: 0 })
  const { queue, events } = recordingQueue(context)
  queue.play(CHUNK, 24_000, 'resp-1')
  queue.play(CHUNK, 24_000, 'resp-1')
  queue.play(CHUNK, 24_000, 'resp-1')
  // 오디오 클록을 전진시킨 후 타이머를 기다림. 오직 시스템 시간을 전진시키는 것만으로는 실제 재생 시작을 보장할 수 없다.
  context.currentTime = 0.03
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.deepEqual(events, [['started', 'resp-1']],
    '同一句话回报了多次 started，网关会重复 flush')
})

test('audio.done 之前不报 ended —— 后半句还没播', () => {
  const context = fakeContext({ currentTime: 0 })
  const { queue, events } = recordingQueue(context)
  queue.play(CHUNK, 24_000, 'resp-2')
  // 첫 번째 조각이 재생되지만 게이트웨이가 아직 '재생 완료'를 알리지 않은 상태 — 이때 ended를 보고하면 게이트웨이에게 '고객이 듣는 중이야'라고 알려주는
  // 것이므로, 실제로는 다음 조각이 아직 전송 중인 상태가 된다.
  context.sources.at(-1).onended()
  assert.equal(events.filter(([kind]) => kind === 'ended').length, 0,
    '音频还没发完就报了 ended')

  queue.play(CHUNK, 24_000, 'resp-2')
  queue.markDone('resp-2')
  assert.equal(events.filter(([kind]) => kind === 'ended').length, 0,
    '还有片子没播完就报了 ended')
  context.sources.at(-1).onended()
  assert.deepEqual(events.filter(([kind]) => kind === 'ended'), [['ended', 'resp-2']])
})

test('被打断的那一句要报 cancelled，否则网关一直等它结束', () => {
  const context = fakeContext({ currentTime: 0 })
  const { queue, events } = recordingQueue(context)
  queue.play(CHUNK, 24_000, 'resp-3')
  queue.stop()
  const cancelled = events.filter(([kind]) => kind === 'cancelled')
  assert.equal(cancelled.length, 1, '打断后没有销账，网关那份上下文回收不掉')
  assert.equal(cancelled[0][1], 'resp-3')
})

test('已经报过 ended 的句子不会再被 stop 报一次 cancelled', () => {
  const context = fakeContext({ currentTime: 0 })
  const { queue, events } = recordingQueue(context)
  queue.play(CHUNK, 24_000, 'resp-4')
  queue.markDone('resp-4')
  context.sources.at(-1).onended()
  queue.stop()
  assert.equal(events.filter(([kind]) => kind === 'cancelled').length, 0,
    '正常结束的句子又被报了 cancelled，网关会把它当成客户打断')
})

test('onended 是"已开始"的兜底 —— 后台标签页里定时器会被节流', () => {
  const context = fakeContext({ currentTime: 0 })
  const { queue, events } = recordingQueue(context)
  queue.play(CHUNK, 24_000, 'resp-5')
  // 타이머를 기다리지 않고 재생을 완료하도록 직접 설정: 실제 브라우저에서 백그라운드 탭은 setTimeout을 수 초 뒤로 밀거나 아예 실행하지 않지만, 오디오
  // 스레드는 정상적으로 렌더링을 끝낸다.
  context.sources.at(-1).onended()
  assert.deepEqual(events.filter(([kind]) => kind === 'started'), [['started', 'resp-5']],
    '定时器被节流时 started 就发不出去了，转写永远不落库')
})
