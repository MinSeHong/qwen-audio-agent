import electronUpdater from 'electron-updater'

import { friendlyUpdateError, initialUpdateState } from './update-status.mjs'

// electron-updater의 이벤트를 설정 창에 전달할 상태로 변환한다.
// 개발 환경처럼 enabled가 false면 app-update.yml 대신 업데이트를 사용할 수 없다는 메시지를 표시한다.
// autoUpdater는 처음 접근할 때 Electron 인스턴스를 만드는 getter이므로 Node 테스트에서도 모듈을 불러올 수 있도록 createDesktopUpdater 안에서 기본 구현을 가져온다.
export function createDesktopUpdater({
  currentVersion,
  enabled = true,
  notify = () => {},
  impl,
} = {}) {
  const updaterImpl = impl || electronUpdater.autoUpdater
  let state = initialUpdateState(currentVersion)
  const transition = patch => {
    state = { ...state, ...patch }
    notify(state)
  }

  updaterImpl.autoDownload = true
  updaterImpl.autoInstallOnAppQuit = true
  updaterImpl.logger = null

  updaterImpl.on('checking-for-update', () => {
    transition({ phase: 'checking', message: '' })
  })
  updaterImpl.on('update-available', info => {
    transition({
      phase: 'downloading',
      updateVersion: info?.version || '',
      percent: 0,
      message: '',
    })
  })
  updaterImpl.on('update-not-available', () => {
    transition({ phase: 'current', updateVersion: '', percent: 0 })
  })
  updaterImpl.on('download-progress', progress => {
    transition({
      phase: 'downloading',
      percent: Math.round(progress?.percent || 0),
    })
  })
  updaterImpl.on('update-downloaded', info => {
    transition({
      phase: 'downloaded',
      updateVersion: info?.version || state.updateVersion,
      percent: 100,
    })
  })
  updaterImpl.on('error', error => {
    transition({ phase: 'error', message: friendlyUpdateError(error) })
  })

  return {
    state: () => state,
    check: async () => {
      if (!enabled) {
        transition({ phase: 'error', message: '当前环境不支持自动更新' })
        return state
      }
      transition({ phase: 'checking', message: '' })
      try {
        await updaterImpl.checkForUpdates()
      } catch (error) {
        transition({ phase: 'error', message: friendlyUpdateError(error) })
      }
      return state
    },
    install: () => updaterImpl.quitAndInstall(),
  }
}
