// 고객 서비스 예제에 대한 자체 린트 설정입니다.
//
// [왜 따로 분리했는지] `eslint.config.mjs` 파일의 16번째 줄에서 `examples/**`를 명시적으로 무시하고 있습니다. 이는 상류 프로젝트의
// 결정이므로 변경하지 않았습니다. 따라서 `npm run lint`가 이 디렉토리에 대해 아무 출력도 하지 않지만, '아무것도 안 나옴'은 '통과한 것'과는
// 다릅니다: 아예 검사 자체가 안 되었기 때문입니다.
//
// 이 설정은 루트 설정의 규칙을 재사용하며, ignores에서 examples 항목만 제거하여 이 디렉토리를 실제로 검증할 수 있다. 실행 방법:
//
//   npx eslint . --config eslint.config.mjs        (이 디렉토리에서)
//   npm run lint --prefix examples/customer-service
//
// 루트 package.json 에도 example:customer-service:lint가 등록되어 smart-cockpit과 대칭적이다.

import base from '../../eslint.config.mjs'

export default base
  .map((entry) => {
    if (!entry.ignores) return entry
    return {
      ...entry,
      // examples 항목을 제거한다 — 그대로 두면 이 설정은 루트 설정과 동일하게 아무것도 검증하지 않게 된다. 나머지 무시 항목 (node_modules,
      // dist)은 유지해야 한다.
      ignores: entry.ignores.filter(pattern => pattern !== 'examples/**'),
    }
  })
  .concat([
    {
      // 이 디렉토리에서 추가로 무시해야 할 것: 런타임 생성물과 추출 캐시. 이들은 .gitignore 에서도 차단되지만 eslint는 .gitignore를 읽지 않는다.
      ignores: [
        '.runtime/**',
        '.runtime-*/**',
        'console/.cache/**',
        'domains/*/db.backup.json',
      ],
    },
  ])
