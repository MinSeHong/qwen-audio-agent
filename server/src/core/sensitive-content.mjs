// 민감 콘텐츠 게이트 — 기억 기록 측면의 공통 기준.
//
// 세 가지 쓰기 링크(추출기, 이미지 관찰기, 대화 요약)의 프롬프트 각각에 '비밀번호/키/인증코드를 절대 추출하지 마라'는 내용이 포함되어 있지만, 프롬프트는
// 유연한 제약일 뿐입니다. 여기가 그 뒤의 단단한 게이트입니다.
//
// 규칙을 여러 곳에 복사하면 새로운 패턴을 한 곳에만 추가했을 때 다른 경로로 비밀이 저장될 수 있다. 후보 하나를 잘못 제외하더라도 비밀이 디스크에 쌓이지 않도록
// 규칙을 한곳에서 관리한다.
//
// 설계 방향은 의도적으로 보수적이다:
//   오인 판단(false positive)의 비용은 한 번의 기억을 잃는 것이며, 사용자가 다시 말하면 됩니다.
//   · 거짓 음성(false negative) 판정의 비용은 비밀이 영구 저장되고 발견하기 어렵다는 점이다

const SENSITIVE_PATTERNS = [
  /(?:api[_-]?key|access[_-]?key|secret|token|password|passwd)/i,
  /(?:密码|密钥|口令|验证码|令牌|证件号|身份证)/,
  /\bsk-[A-Za-z0-9]{8,}/,
  // 긴 숫자 문자열: 신용카드 번호, 신분증 번호, 전화번호를 연결합니다.
  /\b\d{11,19}\b/,
  // base64 형식의 긴 문자열: 대부분 붙여넣기 된 인증서입니다.
  /[A-Za-z0-9+/]{40,}={0,2}/,
]

export function containsSensitiveContent(value) {
  const text = String(value || '')
  return SENSITIVE_PATTERNS.some(pattern => pattern.test(text))
}

export { SENSITIVE_PATTERNS }
