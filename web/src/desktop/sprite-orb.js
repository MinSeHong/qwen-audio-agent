import { t } from '../i18n.js'

// 기본 스프라이트 시트는 Codex Pet 형식을 따른다. pet.json의 animations.{name}.{frames,fps}로 스킨의 유효 프레임과 재생 속도를 지정한다. 재생 주기는 플로팅 버튼의 상태 머신이 정한다.

const DEFAULT_COLUMNS = 8
const DEFAULT_FRAME_WIDTH = 192
const DEFAULT_FRAME_HEIGHT = 208
const DEFAULT_ROWS = 9
const V2_ROWS = 11
const DEFAULT_FPS = 8
const MAX_FPS = 60

function idleAnimation() {
  const durations = [1680, 660, 660, 840, 840, 1920]
  return {
    frames: durations.map((durationMs, spriteIndex) => ({
      spriteIndex,
      durationMs,
    })),
    loopStart: 0,
    fallback: 'idle',
  }
}

function rowAnimation(
  rowIndex,
  frameCount,
  frameDurationMs,
  finalFrameDurationMs,
) {
  return {
    frames: Array.from({ length: frameCount }, (_, column) => ({
      spriteIndex: rowIndex * DEFAULT_COLUMNS + column,
      durationMs: column === frameCount - 1
        ? finalFrameDurationMs
        : frameDurationMs,
    })),
    loopStart: null,
    fallback: 'idle',
  }
}

export function defaultAnimations() {
  return {
    'idle': idleAnimation(),
    'running-right': rowAnimation(1, 8, 120, 220),
    'running-left': rowAnimation(2, 8, 120, 220),
    'waving': rowAnimation(3, 4, 140, 280),
    'jumping': rowAnimation(4, 5, 140, 280),
    'failed': rowAnimation(5, 8, 140, 240),
    'waiting': rowAnimation(6, 6, 150, 260),
    'running': rowAnimation(7, 6, 120, 220),
    'review': rowAnimation(8, 6, 150, 280),
  }
}

// 표시 상태와 단발성 이벤트를 Codex Pet의 아홉 트랙에 매핑한다. mode는 재생 주기를 정하고 blocksCues는 먼저 대기하던 이벤트가 시작, 깨우기, 대화를 덮어쓰지 못하게 한다. 스킨은 프레임만 정의한다.
export const PET_STATE_ANIMATION_POLICY = Object.freeze({
  idle: { name: 'idle', mode: 'loop' },
  connecting: { name: 'idle', mode: 'loop' },
  occupied: { name: 'idle', mode: 'loop' },
  hidden: { name: 'idle', mode: 'loop' },
  listening: { name: 'waiting', mode: 'loop', blocksCues: true },
  speaking: { name: 'waving', mode: 'loop', blocksCues: true },
  starting: { name: 'running', mode: 'loop', blocksCues: true },
  working: { name: 'running', mode: 'loop' },
  waking: { name: 'jumping', mode: 'once', blocksCues: true },
  processing: { name: 'review', mode: 'once', blocksCues: true },
  error: { name: 'failed', mode: 'once', blocksCues: true },
})

export const PET_EVENT_ANIMATION_POLICY = Object.freeze({
  ready: 'jumping',
  wake: 'jumping',
  'task.completed': 'jumping',
  'task.failed': 'failed',
  hover: 'jumping',
  'runtime.failed': 'failed',
})

export function spriteAnimationForEvent(event) {
  return PET_EVENT_ANIMATION_POLICY[event] || null
}

export function spriteAnimationEventForGatewayEvent(event = {}) {
  if (event.type === 'task.completed' || event.type === 'task.failed') {
    return event.type
  }
  return null
}

// orb-presentation.js가 표시 상태를 결정하며 알 수 없는 상태는 idle로 처리한다.
export function spriteAnimationForOrbState({
  state,
  baseAnimation = 'idle',
} = {}) {
  return PET_STATE_ANIMATION_POLICY[state]?.name || baseAnimation
}

export function spritePlaybackSelection({
  state,
  baseWorking = false,
  dragDirection = '',
  cue = null,
} = {}) {
  const fallback = baseWorking || state === 'working' ? 'running' : 'idle'
  const statePolicy = PET_STATE_ANIMATION_POLICY[state]
    || { name: fallback, mode: 'loop' }
  if (dragDirection === 'left' || dragDirection === 'right') {
    return {
      name: `running-${dragDirection}`,
      key: `drag:${dragDirection}`,
      loop: true,
      completion: 'none',
      fallback,
    }
  }
  if (
    cue?.id
    && cue.name
    && (!statePolicy.blocksCues || cue.name === statePolicy.name)
  ) {
    return {
      name: cue.name,
      key: `cue:${cue.id}`,
      loop: false,
      completion: 'cue',
      completionId: cue.id,
      fallback,
    }
  }
  return {
    name: statePolicy.name,
    key: `state:${state}:${statePolicy.name}`,
    loop: statePolicy.mode === 'loop',
    completion: 'none',
    completionId: null,
    fallback,
  }
}

export function spriteGeometry(manifest = {}) {
  const version = manifest.spriteVersionNumber ?? 1
  const frame = manifest.frame && typeof manifest.frame === 'object'
    ? manifest.frame
    : {
        width: DEFAULT_FRAME_WIDTH,
        height: DEFAULT_FRAME_HEIGHT,
        columns: DEFAULT_COLUMNS,
        rows: version === 2 ? V2_ROWS : DEFAULT_ROWS,
      }
  for (const key of ['width', 'height', 'columns', 'rows']) {
    if (!Number.isInteger(frame[key]) || frame[key] <= 0) return null
  }
  return {
    width: frame.width,
    height: frame.height,
    columns: frame.columns,
    rows: frame.rows,
    frameCount: frame.columns * frame.rows,
  }
}

export function frameRect(geometry, spriteIndex) {
  return {
    x: (spriteIndex % geometry.columns) * geometry.width,
    y: Math.floor(spriteIndex / geometry.columns) * geometry.height,
    width: geometry.width,
    height: geometry.height,
  }
}

// pet.json의 animations 설정으로 기본 트랙의 프레임과 재생 속도를 재정의한다. 이전 형식의 loop와 fallback은 무시한다.
export function resolveAnimations(manifest = {}, frameCount = 0) {
  const animations = defaultAnimations()
  const specs = manifest.animations
  if (specs && typeof specs === 'object' && !Array.isArray(specs)) {
    for (const [name, spec] of Object.entries(specs)) {
      if (!spec || !Array.isArray(spec.frames) || spec.frames.length === 0) {
        throw new Error(t('皮肤动画 {name} 至少要包含一帧', { name }))
      }
      const fps = spec.fps === undefined ? DEFAULT_FPS : spec.fps
      if (!Number.isFinite(fps) || fps <= 0 || fps > MAX_FPS) {
        throw new Error(t('皮肤动画 {name} 的 fps 非法', { name }))
      }
      const durationMs = 1000 / fps
      animations[name] = {
        frames: spec.frames.map(spriteIndex => ({ spriteIndex, durationMs })),
        loopStart: name === 'idle' ? 0 : null,
        fallback: 'idle',
      }
    }
  }
  for (const [name, animation] of Object.entries(animations)) {
    for (const frame of animation.frames) {
      if (
        !Number.isInteger(frame.spriteIndex)
        || frame.spriteIndex < 0
        || frame.spriteIndex >= frameCount
      ) {
        throw new Error(t('皮肤动画 {name} 引用了越界的帧索引', { name }))
      }
    }
  }
  return animations
}

function totalDuration(animation) {
  return animation.frames.reduce((sum, frame) => sum + frame.durationMs, 0)
}

// Codex의 current_animation_frame처럼 시작 후 경과 시간으로 현재 프레임과 다음 프레임까지의 지연을 계산한다. 단발성 재생이 끝나면 null을 반환하고 호출자가 대체 트랙으로 전환한다.
export function frameAtElapsed(animation, elapsedMs) {
  const total = totalDuration(animation)
  if (total <= 0) return null
  let position = Math.max(0, elapsedMs)
  if (position >= total) {
    if (animation.loopStart === null) return null
    const introDuration = animation.frames
      .slice(0, animation.loopStart)
      .reduce((sum, frame) => sum + frame.durationMs, 0)
    const loopDuration = total - introDuration
    if (loopDuration <= 0) return null
    position = introDuration + ((position - total) % loopDuration)
  }
  let cursor = 0
  for (const frame of animation.frames) {
    if (position < cursor + frame.durationMs) {
      return {
        spriteIndex: frame.spriteIndex,
        remainingMs: cursor + frame.durationMs - position,
      }
    }
    cursor += frame.durationMs
  }
  return null
}
