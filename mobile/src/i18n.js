import { currentLanguage } from '../../web/src/i18n.js'

const messages = {
  '正在读取连接配置…': { ko: '연결 설정을 불러오는 중…', en: 'Loading connection settings…' },
  '正在安全配对…': { ko: '안전하게 기기를 연결하는 중…', en: 'Pairing securely…' },
  '连接码无效，请在 Gateway 主机上重新生成': { ko: '연결 코드가 올바르지 않습니다. 게이트웨이를 실행 중인 컴퓨터에서 새 코드를 발급하세요.', en: 'Invalid connection code. Generate a new one on the Gateway host.' },
  '连接码已过期，请在 Gateway 主机上重新生成': { ko: '연결 코드가 만료되었습니다. 게이트웨이를 실행 중인 컴퓨터에서 새 코드를 발급하세요.', en: 'Connection code expired. Generate a new one on the Gateway host.' },
  '无法连接 Gateway': { ko: '게이트웨이에 연결할 수 없습니다.', en: 'Could not connect to the Gateway.' },
  '请扫描 Gateway CLI 输出的连接码': { ko: '게이트웨이 CLI에 표시된 QR 코드를 스캔하세요.', en: 'Scan the QR code shown by the Gateway CLI.' },
  '无法读取连接配置': { ko: '연결 설정을 불러올 수 없습니다.', en: 'Could not load connection settings.' },
  '没有读到配对码': { ko: '페어링 코드를 읽을 수 없습니다.', en: 'Could not read a pairing code.' },
  '断开这台 Gateway？之后需要重新扫码配对。': { ko: '이 게이트웨이와 연결을 해제할까요? 다시 연결하려면 QR 코드를 스캔해야 합니다.', en: 'Disconnect this Gateway? You will need to scan the code again to reconnect.' },
  '已断开，请重新扫码配对': { ko: '연결을 해제했습니다. 다시 연결하려면 QR 코드를 스캔하세요.', en: 'Disconnected. Scan the code again to pair.' },
  '断开': { ko: '연결 해제', en: 'Disconnect' },
  '连接你的 Agent': { ko: '내 에이전트에 연결', en: 'Connect to your agent' },
  'Gateway 和后台 Agent 继续运行在你的电脑上，手机通过安全连接与它对话。': { ko: '게이트웨이와 백엔드 에이전트는 컴퓨터에서 실행되며, 휴대폰은 보안 연결을 통해 대화합니다.', en: 'The Gateway and backend agent run on your computer. Your phone connects securely to chat.' },
  '正在连接…': { ko: '연결 중…', en: 'Connecting…' },
  '扫描配对码': { ko: '페어링 코드 스캔', en: 'Scan pairing code' },
  '或': { ko: '또는', en: 'or' },
  'Gateway 连接码': { ko: '게이트웨이 연결 코드', en: 'Gateway connection code' },
  '粘贴 Gateway 连接码': { ko: '게이트웨이 연결 코드 붙여넣기', en: 'Paste the Gateway connection code' },
  '连接': { ko: '연결', en: 'Connect' },
  '取消扫描': { ko: '스캔 취소', en: 'Cancel scan' },
  '移动端只连接 HTTPS Gateway 或连接码指定的局域网 IPv4 Gateway': { ko: '휴대폰에서는 HTTPS 게이트웨이 또는 연결 코드에 지정된 로컬 네트워크의 IPv4 게이트웨이에 연결할 수 있습니다.', en: 'Mobile devices require an HTTPS Gateway or the local IPv4 Gateway specified in the connection code.' },
  '移动端只连接 HTTPS Gateway，请先在电脑上开启远程访问': { ko: 'HTTPS 게이트웨이가 필요합니다. 먼저 컴퓨터에서 원격 접속을 켜세요.', en: 'An HTTPS Gateway is required. Enable remote access on your computer first.' },
  '配对失败（{status}）': { ko: '페어링 실패 ({status})', en: 'Pairing failed ({status})' },
}

export function mobileText(key, params = {}) {
  const locale = currentLanguage()
  const message = messages[key]?.[locale] ?? key
  return message.replace(/\{(\w+)\}/g, (match, name) => params[name] ?? match)
}
