// 메인 프로세스와 웹 렌더러가 공유하는 오브 스킨 목록이다. 스킨 형식은 { id, type, displayName }이다. 내장 스킨은 CSS 기반 theme,
// 가져온 스킨은 Codex 펫 패키지를 사용하는 sprite이며 선택 방식은 같다.

export const BUILTIN_ORB_SKINS = Object.freeze([
  Object.freeze({ id: 'fluid', type: 'theme', displayName: '流光声波球' }),
  Object.freeze({ id: 'goo', type: 'theme', displayName: '液态渐变球' }),
])

export const ORB_SKIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i

export function isBuiltinOrbSkin(id) {
  return BUILTIN_ORB_SKINS.some(skin => skin.id === String(id || ''))
}

export function normalizeOrbSkinId(value) {
  const id = String(value || '').trim()
  return ORB_SKIN_ID_PATTERN.test(id) ? id : ''
}

// 스킨 선택 순서는 orbSkin → orbStyle(기존 설정 읽기 호환용) → fluid다.
export function resolveOrbSkinId({ orbSkin, orbStyle } = {}) {
  return (
    normalizeOrbSkinId(orbSkin)
    || normalizeOrbSkinId(orbStyle)
    || 'fluid'
  )
}
