// 설정 창의 설치 버튼에서 중복 실행을 막고 스크립트 실행 확인 및 진행 알림을 처리한다.
// main.mjs의 IPC 연결과 분리해 의존성을 주입하고 CLI와 같은 shared/backend/install.mjs를 사용한다.

import {
  installBackend,
  installSupport,
} from '../../../shared/backend/install.mjs'

export function createBackendInstaller({
  env = process.env,
  platform = process.platform,
  install = installBackend,
  confirmScript = async () => false,
} = {}) {
  const pending = new Set()
  const currentEnvironment = () => typeof env === 'function' ? env() : env
  return {
    support(id) {
      return installSupport(id, { env: currentEnvironment(), platform })
    },
    async install(id, { onProgress = () => {}, inspect, signal } = {}) {
      if (pending.has(id)) {
        throw new Error('该后台 Agent 正在安装中，请等待完成')
      }
      pending.add(id)
      try {
        return await install(id, {
          env: currentEnvironment(),
          platform,
          onProgress,
          signal,
          ...(inspect ? { inspect } : {}),
          confirmStep: step => confirmScript(step),
        })
      } finally {
        pending.delete(id)
      }
    },
  }
}
