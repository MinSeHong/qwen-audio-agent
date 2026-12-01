// 후보 풀의 영속화 스토어입니다.
//
// 승진 요구사항인 '≥2 개의 세션 간 이동'에 대한 증거를 저장하는 역할로, 순수 메모리 기반 구현은 프로세스 재시작 시 데이터가 초기화되어 세션 간 이동 증거가
// 영원히 모이지 않아 승진 메커니즘이 실제로 작동하지 않게 됩니다. 이 스토어는 후보 풀이 재시작을 넘어설 수 있도록 합니다.
//
// 디스크에 기록하는 세부 사항 (원자적 쓰기, 손상된 데이터 격리, mtime + 해시 이중 검증)은 모두 JsonSnapshotStore에서 처리하며, 여기서는
// '어떤 데이터인지, 어떤 버전인지, 스냅샷이 어떻게 구성되어야 하는지'만 선언합니다.
//
// v2: 슬롯 모델 (field/value/confirm)이 v1의 자유 텍스트 trait + 카운팅 모델을 대체합니다. 버전 번호는 반드시 증가시켜야 하며, 그렇지
// 않으면 v1 파일이 v2로 해석되어 각 항목이 검증 실패하고 침묵적으로 빈 풀로 변환됩니다.

import { JsonSnapshotStore } from '../../core/json-snapshot-store.mjs'

const FILE_VERSION = 2
const MAX_OWNERS = 200

// 후보 풀에는 store의 load, save, health, 경고 콜백만 필요하다. store는 내부 데이터 모델을 알 필요가 없으며 serialise와
// deserialise는 후보 풀이 맡는다. 스냅샷 형식은 다음과 같다.
//   { version, owners: { [ownerId]: [slot, ...] },
//     blocklist: { [ownerId]: [key, ...] } }
export class PreferenceCandidateStore extends JsonSnapshotStore {
  constructor({
    filePath = null,
    now = () => Date.now(),
    onWarning = warning => console.warn(warning.message),
    maxOwners = MAX_OWNERS,
  } = {}) {
    super({
      filePath,
      fileVersion: FILE_VERSION,
      label: '候选池',
      requiredKeys: ['owners'],
      now,
      onWarning,
    })
    this.maxOwners = maxOwners
  }
}
