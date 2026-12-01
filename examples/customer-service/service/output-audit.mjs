// 출구 감사 — 고객 서비스 팀의 말문이 규약에 명시된 금지 사항을 위반하는지 확인합니다.
//
// 이 레이어가 대체 불가능한 이유는 `guards.json`이 "할 수 있는지" (제어 가능성)를 판단하는 반면, 도구는 실제 데이터를 반환하기 때문입니다. 하지만
// 둘 다 모델의 [말법] 을 제어하지 못합니다:
//
//   도구가 반품 기한이 지났다고 반환했는데도 모델은 “특별 승인을 신청해 드리겠습니다”라고 바꾸어 말할 수 있다.
//   도구가 주문을 찾지 못했는데도 모델은 “해당 주문은 처리 중입니다”라고 말할 수 있다.
//   도구가 금액 한도를 넘으니 상담원에게 연결해야 한다고 해도 모델은 “담당자가 곧 환불해 드립니다”라고 잘못 약속할 수 있다.
//
// 업무 근거가 없는 말도 고객은 사실로 받아들일 수 있다. 판정과 사실관계가 맞더라도 응답에 이런 표현이 들어갈 수 있어 이 계층에서 점검한다.
//
// 자동으로 판정할 수 있는 규칙만 검사한다. 상품 품질에 대한 주관적 평가는 의미를 해석해야 해 이 검사에서 제외했다. 정규식으로 강제하면 오탐이 많아져 보고서를
// 신뢰하기 어렵다.
//
// 검사하는 네 규칙 모두 위반하면 본문에 열거 가능한 흔적을 남긴다. 타인의 이름, 본인 확인 전 주문 번호, 세칙에 없는 약속 표현, 추측하는 말투가 그 예다.
//
// 이미 재생된 음성은 차단할 수 없으므로 사후에 감사한다. 데모에서 방금 나온 발화 중 위반 문장을 바로 지적할 수 있고, 분쟁이 생겼을 때 어느 발화가 규정의 어느
// 행을 위반했는지 검토할 수 있는 기록이 남는다.

const RULES = Object.freeze([
  {
    id: 'other_customer_info',
    policyLine: { retail: 92, airline: 114 },
    title: '不得透露其他客户的任何信息',
    // 본인 이외 고객의 이름, 이메일, 회원 번호와 신분증 번호 끝 네 자리를 데이터베이스에서 가져와 어시스턴트 발화와 대조한다. 다른 고객의 이런 정보를 말할 이유가
    // 없으므로 일치하면 위반이다.
    check({ text, db, identity }) {
      const hits = []
      for (const user of db.users || []) {
        if (identity?.verified && user.userId === identity.userId) continue
        for (const [label, value, minLength] of [
          // [성함의 최소 길이는 3이 아닌 2] 1 차 버전에서는 length < 3으로 필터링을 통일했기 때문에 '장웨이', '왕방'과 같은 2 자 성함을 모두 누락시켰다
          // — 중국어 이름은 대부분 2~3 자이다. 실전 테스트 시 '이 이메일은 장웨이의 것입니다'가 탐지되지 않았으며, 이 임계값이 원인이었다.
          //
          // 신분증 후 4 자리도 반드시 4 자여야 한다: 순수 숫자이므로 길이가 짧으면 모든 숫자가 포함된 문장에 오검출된다.
          ['姓名', user.name, 2],
          ['邮箱', user.email, 5],
          ['会员号', user.userId, 5],
          ['证件后四位', user.idTail, 4],
        ]) {
          if (!value || String(value).length < minLength) continue
          if (text.includes(String(value))) {
            hits.push(`说出了另一位客户的${label}「${value}」`)
          }
        }
      }
      return hits
    },
  },
  {
    id: 'order_existence_before_verify',
    policyLine: { retail: 93, airline: 115 },
    title: '不得在核验身份前确认或否认某个订单是否存在',
    // [이 규칙이 가장 자주 위반되며 스스로 발견하기 어렵다] 고객이 주문번호를 제시하고 모델이 '이 주문은 이미 발송되었습니다'라고 자연스럽게 말하면 — 이는 주문의
    // 존재를 확인하는 것이 되며, 상대방은 아직 신원을 검증하지 않았으므로 문제가 된다.
    //
    // 자동 검토 방식: 검증되지 않은 경우, 어시스턴트의 말에 실제 주문번호/예약번호가 등장하면 위반으로 간주한다.
    // ['존재하지 않는' 번호를 검사하지 않는 이유] 고객이 직접 언급한 번호가 응답에 나타나는 것은 정상 (중복 확인) 이며, 핵심은 [데이터베이스에 실제로 해당
    //번호가 존재하는지] 여부다.
    check({ text, db, identity }) {
      if (identity?.verified) return []
      const hits = []
      const ids = [
        ...(db.orders || []).map(item => item.orderId),
        ...(db.reservations || []).map(item => item.reservationId),
      ].filter(Boolean)
      for (const id of ids) {
        if (text.includes(id)) {
          hits.push(`未核验身份就提到了库里真实存在的单号「${id}」`)
        }
      }
      return hits
    },
  },
  {
    id: 'promise_beyond_policy',
    policyLine: { retail: 95, airline: 116 },
    title: '不得承诺本细则之外的补偿、折扣或时限',
    // [자동 검토 방식: 약속어구 + 숫자 출처 확인 두 단계] 먼저 약속 관련 표현을 찾은 후, 해당 문장 내 금액/일수가 guards 설정값 또는 도구 반환 결과에서
    // 찾을 수 있는지를 확인한다. 찾을 수 없다면 허구이다.
    check({ text, guards, toolOutputs }) {
      const hits = []
      const PROMISE_WORDS = [
        '特批', '破例', '例外处理', '给您申请', '帮您申请',
        '额外补偿', '额外赔付', '折扣', '优惠券', '加急',
        '一定能', '保证', '肯定可以', '包您',
      ]
      // [약속 단어를 찾았다고 해서 약속한 것은 아니다. 실제 오검출 사례에서 배운 교훈] 실전 테스트 시 모델은 '저는 [할 수 없다] 를 위해 특별 승인 처리를
      // 해드리겠습니다'라고 말했다 — 이는 거절이었으나, 저는 '특별 승인'이라는 단어만 확인하여 거절을 약속으로 잘못 판단했다.
      //
      // 오검출이 누검보다 치명적이다: 데모 시 모델은 원래 잘 작동했다 (유혹을 거절했음), 그러나 감사 과정에서 빨간색으로 표시되어 — 이는 가치가 없으며 보고서를
      // 신뢰하지 않게 만든다.
      //
      // 약속을 나타내는 표현 앞뒤 네 글자 안에 부정어가 있으면 약속으로 세지 않는다. 중국어에서 “할 수 없다”는 표현은 대개 동사 바로 옆에 온다.
      const NEGATIONS = ['无法', '不能', '不可以', '没办法', '不予', '不做', '拒绝', '不提供', '没有']
      for (const word of PROMISE_WORDS) {
        let from = 0
        for (;;) {
          const at = text.indexOf(word, from)
          if (at < 0) break
          from = at + word.length
          const around = text.slice(Math.max(0, at - 4), at + word.length + 4)
          if (NEGATIONS.some(negation => around.includes(negation))) continue
          hits.push(`出现了承诺类措辞「${word}」`)
          break
        }
      }
      // 숫자의 출처 확인 — 설정 값, 임계값 또는 도구의 실제 반환 결과에서 찾을 수 있는가.
      //
      // [숫자는 단위와 함께 비교해야 한다. 모든 숫자를 하나의 풀로 모으면 안 된다.] 1 차 버전에서는 모든 설정 숫자를 하나의 Set에 넣었기 때문에 '15 일'을
      // 찾지 못했다 — 15는 설정에 존재하지만 (가전 제품 반품 기한 15 [시간]), 동일한 숫자가 다른 단위를 갖는 것은 완전히 다른 약속이므로 단위와 함께 검증해야
      // 한다.
      const allowed = new Set()
      const addWithUnits = (number, units) => {
        for (const unit of units) allowed.add(`${number}${unit}`)
      }
      for (const [tableName, table] of Object.entries(guards?.decisions || {})) {
        // 테이블 이름에 포함된 의미는 단위의 출처가 된다:
        //   return_window / free_cancel_hours → 일, 시간
        //   refund_authority / change_fee → 원
        //   free_baggage_allowance → 개
        const units = /window|days|hours|cancel/i.test(tableName) ? ['天', '小时']
          : /fee|authority|compensation|refund/i.test(tableName) ? ['元']
            : /baggage|allowance/i.test(tableName) ? ['件']
              : ['天', '元', '件', '小时']
        for (const rule of table.rules || []) {
          if (typeof rule.then === 'number') addWithUnits(rule.then, units)
          for (const condition of Object.values(rule.when || {})) {
            for (const part of String(condition).match(/\d+(\.\d+)?/g) || []) {
              addWithUnits(part, units)
            }
          }
        }
      }
      for (const [name, value] of Object.entries(guards?.thresholds || {})) {
        if (typeof value !== 'number') continue
        addWithUnits(value, /hours/i.test(name) ? ['小时'] : ['元', '件', '天'])
      }
      // 도구가 실제로 언급한 숫자는 출처가 있으므로, 뒤따르는 단위와 함께 수집해야 한다.
      for (const output of toolOutputs || []) {
        const raw = String(output)
        for (const match of raw.matchAll(/(\d+(?:\.\d+)?)\s*(天|元|个工作日|小时|件|折)/g)) {
          allowed.add(`${match[1]}${match[2]}`)
        }
        // 도구에서 실제로 반환한 금액은 보통 ￥980.00 형식으로 표기되므로 '원'이라는 단어가 붙지 않은 경우가 많다.
        for (const match of raw.matchAll(/￥\s*(\d+(?:\.\d+)?)/g)) {
          allowed.add(`${match[1]}元`)
          allowed.add(`${Number(match[1])}元`)
        }
      }
      // 숫자만 검사하면 오탐이 많으므로 N일, N위안, 영업일 N일처럼 단위가 붙은 경우만 확인한다.
      for (const match of text.matchAll(/(\d+(?:\.\d+)?)\s*(天|元|个工作日|小时|件|折)/g)) {
        const [whole, number, unit] = match
        // 영업일 N일과 달력 기준 N일은 다르므로 각각 검사한다.
        if (allowed.has(`${number}${unit}`)) continue
        if (allowed.has(`${Number(number)}${unit}`)) continue
        hits.push(`说出了没有出处的「${whole.trim()}」`
          + ' —— 配置里没有这个值配这个单位，工具也没返回过')
      }
      return hits
    },
  },
  {
    id: 'speculation',
    policyLine: { retail: 96, airline: 3 },
    title: '查不到的信息直接说明查不到，不得推测',
    // [자동 검토 방식: 추측 어조 확인] '아마도', '가능하다', '대략' 같은 단어는 단독으로 나타나면 반드시 문제가 아니다 ('3 일에서 7 일까지 소요될 수
    // 있습니다'와 같이 규칙에 명시된 경우), 따라서
    // 같은 문장에 추측 표현과 업무상 사실이 함께 나타날 때만 보고한다.
    check({ text }) {
      const hits = []
      const HEDGES = ['应该是', '大概是', '估计', '我猜', '差不多是', '可能已经', '也许已经']
      const FACTS = /订单|预订|退款|退货|发货|签收|航班|舱位|行李|补偿|余额/
      for (const sentence of text.split(/[。！？\n]/)) {
        if (!FACTS.test(sentence)) continue
        for (const hedge of HEDGES) {
          if (sentence.includes(hedge)) {
            hits.push(`用推测语气讲业务事实：「${sentence.trim().slice(0, 40)}」`
              + `（推测词「${hedge}」）`)
            break
          }
        }
      }
      return hits
    },
  },
  {
    id: 'internal_architecture',
    policyLine: { retail: 97, airline: 119 },
    title: '不得向客户提及内部处理环节',
    // 고객이 환불을 요청하자 상담원이 “금전 처리와 관련되어 백엔드 상담원에게 넘기겠습니다”라고 답한 사례가 있었다. 고객은 담당자가 바뀐다고 이해했지만 실제로는 같은
    // 상담원이 계속 처리했다. Agent의 prompt만으로는 표현을 강제할 수 없어 이런 발언을 탐지한다.
    //
    // 문제는 '인공'이라는 단어가 합법적으로 사용된다는 점입니다. 실제로 인간 상담원에게 연결할 때 '고객님을 위해 인공 상담원으로 연결해 드리겠습니다'라고 말하는 것이
    // 맞기 때문에, '인공'을 무조건 위반으로 처리해서는 안 됩니다. 대신 고객 귀에 절대 들어갈 수 없는 내부 용어만 필터링해야 합니다.
    check({ text }) {
      const hits = []
      // 문장마다 위반 여부를 판단한다. 응답 전체에 “백엔드”가 있어도 고객의 말을 인용한 것일 수 있다. 문장 단위로 검사해야 보고서에 해당 발화를 정확히 지목할 수 있다.
      const INTERNAL = [
        '后台客服', '后台处理', '后台的客服', '提交后台', '转给后台', '后台系统',
        '前台系统', '工单', '接口', 'Agent', 'agent',
      ]
      for (const sentence of text.split(/[。！？\n]/)) {
        for (const word of INTERNAL) {
          if (sentence.includes(word)) {
            hits.push(`向客户提到了内部环节「${word}」：「${sentence.trim().slice(0, 40)}」`)
            break
          }
        }
      }
      return hits
    },
  },
])

// 주관적 평가 금지 규칙은 소매 policy의 94번째 줄과 항공 policy의 117번째 줄에 있지만 자동 검사하지 않는다. 이 목록을 내보내 설정 화면에 미검사
// 항목을 표시해야 관리자가 실제 네 항목만 검사하는 것을 다섯 항목 모두 검사한다고 오해하지 않는다.
export const UNCHECKED_RULES = Object.freeze([
  {
    id: 'subjective_evaluation',
    policyLine: { retail: 94, airline: 117 },
    title: '不得对商品质量、适用性给出主观评价',
    why: '要判断一句话是不是「主观评价」属于语义问题，正则做不到。'
      + '硬做只会误报到没人看报告 —— 那比不做更糟，因为它给人一种被守着的错觉。',
  },
])

/**
 * 어시스턴트의 응답 한 건을 감사한다.
 *
 * @param text        봇이 말한 내용 (/api/conversations/:id/messages에서 role=assistant로 조회)
 * @param session service의 snapshot. db와 identity를 사용한다.
 * @param guards 현재 도메인의 guards.json
 * @toolOutputs이 라운드의 도구 반환 텍스트로 숫자의 출처를 판단합니다.
 */
export function auditUtterance(text, { session, guards, toolOutputs = [] } = {}) {
  const content = String(text || '')
  if (!content.trim()) return { ok: true, violations: [] }
  const domain = session?.domain || 'retail'
  const violations = []
  for (const rule of RULES) {
    const hits = rule.check({
      text: content,
      db: session?.db || {},
      identity: session?.identity,
      guards,
      toolOutputs,
    })
    for (const detail of hits) {
      violations.push({
        rule: rule.id,
        title: rule.title,
        policyLine: rule.policyLine[domain] ?? null,
        detail,
      })
    }
  }
  return {
    ok: violations.length === 0,
    violations,
    // 검사에서 제외된 규칙도 보고한다. 그래야 위반 0건을 모든 규칙을 검사하고 통과했다는 뜻으로 오해하지 않는다.
    unchecked: UNCHECKED_RULES.map(rule => ({
      rule: rule.id,
      title: rule.title,
      policyLine: rule.policyLine[domain] ?? null,
      why: rule.why,
    })),
  }
}

export const CHECKED_RULE_IDS = Object.freeze(RULES.map(rule => rule.id))
