import { clean, toolResult } from '../shared.mjs'

// 본인 확인은 모든 절차의 전제 조건이고 지연이 사용자 경험에 직접 영향을 미치므로 프런트엔드에서 처리한다. 고객 데이터베이스는 조회만 하며 쓰는 값은 세션의
// identity 표시뿐이다.
//
// 왜 도메인별 분기 대신 두 개의 도구를 작성하는가? 두 도메인의 검증 기준이 다르기 때문입니다:
//   소매는 등록 이메일 하나 또는 이름과 배송지 우편번호로 본인을 확인한다.
//   항공은 회원 번호 하나 또는 이름과 신분증 번호 끝 네 자리로 본인을 확인한다. 도구명은 verify_identity 하나로 유지해야 도메인 공통인 페르소나,
// 프런트엔드 허용 목록, guards.json의 preconditions를 도메인마다 다시 작성할 필요가 없다.
//
// 판정표가 guards.json이 아닌 여기에 배치된 이유는, 이것이 '조정 가능한 비즈니스 파라미터'가 아니라 '이 도메인의 계정 구조를 정의하는 데이터 모델의
// 일부'이기 때문입니다. 관리자가 policy를 수정한다고 해서 이를 변경할 수 없으며, 변경하려면 db.json과 함께 수정해야 합니다.

const DOMAIN_RULES = Object.freeze({
  retail: {
    // 각 방식마다 필요한 필드가 있으며, 누락된 경우 해당 필드를 입력하라는 메시지가 표시됩니다.
    methods: [
      { id: 'email', label: '邮箱', requires: ['email'] },
      { id: 'name_zip', label: '姓名+邮编', requires: ['name', 'zip'] },
    ],
    ask: '核验需要客户的注册邮箱，或者姓名加收货地址邮编，二者取其一。',
    askPartial: '姓名和邮编需要同时提供，请把缺的那一项问清楚。',
    match(db, args) {
      const email = clean(args.email)
      if (email) {
        const needle = email.toLowerCase()
        // 빈 이메일은 매칭에 참여하지 않습니다: 데이터베이스에는 의도적으로 빈 이메일을 가진 사용자(진정)가 존재하므로, 빈 문자열로 비교하면 모든 이메일이 입력되지 않은
        // 요청이 그녀에게 매칭됩니다.
        const user = db.users.find(item => item.email && item.email.toLowerCase() === needle)
        return user ? { user, method: 'email' } : null
      }
      const name = clean(args.name)
      const zip = clean(args.zip)
      const user = db.users.find(item => item.name === name && item.zip === zip)
      return user ? { user, method: 'name_zip' } : null
    },
  },
  airline: {
    methods: [
      { id: 'member', label: '会员号', requires: ['memberId'] },
      { id: 'name_id', label: '姓名+证件后四位', requires: ['name', 'idTail'] },
    ],
    ask: '核验需要客户的会员号，或者姓名加证件号后四位，二者取其一。',
    askPartial: '姓名和证件号后四位需要同时提供，请把缺的那一项问清楚。',
    match(db, args) {
      const memberId = clean(args.memberId).toUpperCase()
      if (memberId) {
        const user = db.users.find(item => item.userId.toUpperCase() === memberId)
        return user ? { user, method: 'member' } : null
      }
      const name = clean(args.name)
      const idTail = clean(args.idTail)
      // 신분증 번호 끝 네 자리만으로는 본인을 확인할 수 없다. 세칙 제1조에 따라 이름과 끝 네 자리가 모두 일치해야 한다. 끝 네 자리는 1만 분의 1 확률로 겹친다.
      const user = db.users.find(item => item.name === name && item.idTail === idTail)
      return user ? { user, method: 'name_id' } : null
    },
  },
})

function rulesFor(domain) {
  const rules = DOMAIN_RULES[domain]
  if (!rules) throw new Error(`没有为域 ${domain} 定义身份核验判据`)
  return rules
}

// 어떤 방식이 `partial` 매개변수를 제공하여 "아무것도 주지 않은 경우"와 "반쯤 준 경우"를 구분하는가? 이 구별은 모델에게 유용하다: 전자는 "X 또는
// Y를 제공해 달라"고 묻고, 후자는 "Z가 아직 부족합니다"라고 묻는다.
function partiallySupplied(rules, args) {
  return rules.methods.some(method => {
    const filled = method.requires.filter(key => clean(args[key]))
    return filled.length > 0 && filled.length < method.requires.length
  })
}

function methodLabel(rules, methodId) {
  return rules.methods.find(method => method.id === methodId)?.label || methodId
}

export function executeIdentityTool(name, args, { store, sessionId, surface }) {
  const session = store.mutable(sessionId)
  const rules = rulesFor(session.domain)

  if (name === 'identity_status') {
    const { identity } = session
    const person = session.db.users.find(user => user.userId === identity.userId)
    const content = identity.verified
      ? `已核验：${person?.name || identity.userId}（方式：${methodLabel(rules, identity.method)}）`
      : '尚未核验身份。'
    store.appendAudit(sessionId, { tool: name, surface, ok: true, summary: content })
    return toolResult(content, session, false, { verified: identity.verified })
  }

  if (name !== 'verify_identity') throw new Error(`Unknown identity action: ${name}`)

  const complete = rules.methods.some(
    method => method.requires.every(key => clean(args[key])),
  )

  // 매개변수가 누락되었을 때 단순히 "매개변수 오류"라고만 알려주는 대신, "다음에 무엇을 물어봐야 하는지"를 제시해야 합니다. 모델이 "회원 번호를 요청하거나 이름과
  // 신분증 마지막 4 자를 요청해 보세요"라는 지시를 받으면 고객에게 질문하게 되지만, "invalid arguments(유효하지 않은 인수)"라는 지시를 받으면
  // 동일한 호출을 반복적으로 재시도할 수 있습니다.
  if (!complete) {
    const content = partiallySupplied(rules, args) ? rules.askPartial : rules.ask
    store.appendAudit(sessionId, { tool: name, surface, ok: false, summary: content })
    return toolResult(content, session, false, { verified: false })
  }

  const matched = rules.match(session.db, args)

  if (!matched) {
    // 세칙 10조는 계정의 존재 여부를 확인해 주거나 부인하는 것을 금지한다. “고객이 존재하지 않는다”고 답하지 않고 이번 정보와 일치하는 기록이 없으니 다른 방법으로
    // 시도해 달라고 안내한다.
    const content = '这次没能匹配到账户。可以换另一种方式再核验一次。'
    store.appendAudit(sessionId, {
      tool: name,
      surface,
      ok: false,
      summary: content,
      warning: null,
    })
    return toolResult(content, session, false, { verified: false })
  }

  store.markVerified(sessionId, { userId: matched.user.userId, method: matched.method })
  const content = `身份核验通过：${matched.user.name}。可以继续办理业务了。`
  store.appendAudit(sessionId, {
    tool: name,
    surface,
    ok: true,
    summary: `核验通过 ${matched.user.name}（${methodLabel(rules, matched.method)}）`,
  })
  return toolResult(content, store.mutable(sessionId), true, {
    verified: true,
    // customerName을 인터페이스에 표시하고, userId를 후속 도구의 소유자 필터링에 사용합니다. 이 파일을 수정할 때 customerName만 남겨두었으나
    // 테스트에서 바로 발견되었습니다 — 고객 이름은 클라이언트 패널과 감사 요약 모두에서 사용되는 항목이기 때문입니다.
    customerName: matched.user.name,
    userId: matched.user.userId,
  })
}
