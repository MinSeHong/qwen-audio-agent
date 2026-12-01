// 데스크톱 자동 업데이트의 상태와 표시 문구를 관리한다.
// 주 프로세스(updater.mjs), 설정 화면(settings.js), Node 테스트에서 함께 사용하며 Electron이나 Node 내장 모듈을 불러오지 않는다.

import { desktopTranslator } from './i18n.mjs'

export function initialUpdateState(currentVersion) {
  return {
    phase: 'idle',
    currentVersion,
    updateVersion: '',
    percent: 0,
    message: '',
  }
}

export function friendlyUpdateError(error) {
  const text = String(error?.message || error || '').trim()
  const firstLine = text.split('\n')[0].trim()
  if (/latest-mac\.yml|latest\.yml|404/.test(firstLine)) {
    return '暂未发布可用于自动更新的版本'
  }
  if (/ENOTFOUND|ETIMEDOUT|ECONNREFUSED|ECONNRESET|network|net::/i.test(firstLine)) {
    return '网络连接失败，请稍后重试'
  }
  if (/code sign|not signed|signature/i.test(firstLine)) {
    return '当前安装包未签名，无法自动更新'
  }
  return firstLine.slice(0, 120) || '检查更新失败'
}

export function updaterStatusText(status, t = desktopTranslator('zh-CN')) {
  const version = status?.currentVersion || ''
  switch (status?.phase) {
    case 'checking':
      return `${version} · ${t('正在检查更新…')}`
    case 'downloading': {
      const percent = status.percent > 0 ? ` ${status.percent}%` : ''
      return t('发现新版本 {version}，正在下载{percent}…', { version: status.updateVersion, percent })
    }
    case 'downloaded':
      return t('新版本 {version} 已就绪', { version: status.updateVersion })
    case 'current':
      return `${version} · ${t('已是最新版本')}`
    case 'error':
      return `${version} · ${t(status.message || '检查更新失败')}`
    default:
      return version
  }
}

export function updaterButtonState(status) {
  if (status?.phase === 'downloaded') {
    return { label: '重启更新', action: 'install', disabled: false }
  }
  if (status?.phase === 'checking' || status?.phase === 'downloading') {
    return { label: '检查更新', action: 'check', disabled: true }
  }
  return { label: '检查更新', action: 'check', disabled: false }
}
