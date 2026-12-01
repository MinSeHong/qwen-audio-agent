// 여러 번 추출 결과의 일관성 분석.
//
// [왜 '여러 번 실행 시 일관성 여부'로 모델의 자체 신뢰도(confidence) 대신 사용하는가] 실제 테스트 결과: 동일한 policy를 3회 추출
// (temperature: 0) 했을 때 모델은 모든 항목에 대해 certain을 표시했으나 order_rules는 매번 달랐고, 두 번에서 동일한 원문으로 대해
// 【반대 순서】를 부여했습니다. 모델의 자체 평가는 신뢰할 수 없으나 여러 실행 간 일관성은 관찰 가능한 사실입니다.
//
// 학술적으로는 이를 self-consistency 라고 하며, 일반적으로 다수 투표로 정확도를 높이는 데 사용합니다. 여기서는 투표를 수행하지 않고 논쟁 자체를 통해
// '사람의 판단이 필요한 항목은 무엇인가'를 파악합니다. policy 텍스트가 모호할 경우 동일한 모델을 여러 번 적용해도 결과가 달라지며, 그 차이가 우리가 찾는
// 신호입니다.

// 각 추출 항목에 하나의 지문을 생성하여 실행 간 비교를 통해 '이것이 동일한 규칙인지' 판단합니다.
// [지문에는 결론도 포함해야 함] '반품 윈도우 = 30 일'과 '반품 윈도우 = 7 일'은 동일한 주제의 두 가지 결론으로, 반드시 논쟁으로 간주되어야 합니다.
// 그렇지 않으면 모순된 숫자가 두 번 제시되더라도 하나로 취급됩니다.
export function fingerprint(item) {
  switch (item.kind) {
    // [수치형 필드는 topic과 함께 필드 정규화를 따름] topic만 필드를 건너뛰고 fingerprint는 건너뛰지 않으면 window:apparel=30과
    // threshold:return_window_apparel=30을 같은 주제로 묶지만 결론은 다르게 처리하여 인터페이스에서 '결론 충돌'로 보고하게 됩니다. 실제로는
    // 동일한 값이므로 이는 오류입니다.
    case 'threshold':
    case 'window':
      return `value:${entityOf(item)}=${valueOf(item)}`
    case 'escalation':
      return `escalation:${normalize(item.trigger)}`
    case 'order':
      return `order:${normalize(item.before)}->${normalize(item.after)}`
    case 'lookup':
      // 교차 표 전체를 비교합니다: 행 수가 바뀌거나 특정 셀의 값이 바뀌면 모두 논쟁으로 간주합니다. 그러나 inputs의 명칭은 비교하지 않습니다. reason과
      // reason_for_return은 동일한 차원의 두 가지 표현일 뿐이며 이를 충돌로 간주하면 오직 노이즈만 생성됩니다.
      return `lookup:${item.name}:${(item.rows || [])
        .map(row => `${Object.values(row.when || {}).map(normalize).sort().join(',')}=${row.then}`)
        .sort()
        .join('|')}`
    case 'gap':
      return `gap:${normalize(item.topic)}`
    default:
      return `${item.kind}:${normalize(JSON.stringify(item))}`
  }
}

// 주제 지문은 '어떤 일에 대한지'만 보고 결론은 보지 않습니다. 이를 통해 '동일한 주제의 다른 결론'을 하나의 그룹으로 묶어 인터페이스에서 세 가지 버전을 병렬로
// 표시할 수 있습니다. 이는 서로 무관한 항목으로 처리되는 것을 방지합니다.
//
// [교차 필드 병합] 모델은 가끔 'apparel 반품 윈도우 30 일'을 category_windows에, 때로는 thresholds(이름:
// return_window_apparel)에 배치합니다. 이는 동일한 규칙의 두 가지 위치일 뿐이며 인터페이스에서 한 줄로 표시되어야 합니다. 따라서 수치형 주제
// 키는 「엔티티 + 수치 + 단위」를 사용하며 필드명은 포함하지 않습니다.
export function topic(item) {
  switch (item.kind) {
    case 'threshold':
    case 'window':
      return `value:${entityOf(item)}`
    case 'escalation': return `escalation:${normalize(item.trigger)}`
    case 'order': return `order:${[normalize(item.before), normalize(item.after)].sort().join('~')}`
    case 'lookup': return `lookup:${item.name}`
    case 'gap': return `gap:${normalize(item.topic)}`
    default: return `${item.kind}`
  }
}

// threshold의 name 또는 window의 category에서 '어떤 엔티티에 대한지'를 추출합니다.
// return_window_apparel → apparel；refund_ceiling → refund_ceiling。
// 접두사 제거는 남은 내용이 있을 때만 수행합니다. 그렇지 않으면 refund_ceiling이 ceiling으로 줄어 다른 xxx_ceiling과 충돌하게 됩니다.
const VALUE_PREFIXES = ['return_window_', 'window_', 'compensation_', 'fee_']

function entityOf(item) {
  if (item.kind === 'window') return normalize(item.category)
  const name = normalize(item.name)
  for (const prefix of VALUE_PREFIXES) {
    if (name.startsWith(prefix) && name.length > prefix.length) {
      return name.slice(prefix.length)
    }
  }
  return name
}

// window는 days를, threshold는 value를 사용합니다. 양쪽은 사실 동일한 내용을 말합니다.
function valueOf(item) {
  return item.kind === 'window' ? item.days : item.value
}

function normalize(value) {
  return String(value || '').trim().replace(/\s+/g, '')
}

// gaps의 topic은 자유 텍스트로, 매번 표현이 다릅니다:
//   “미수령 주문의 처리 범위”, “미수령 주문의 세부 처리 절차”, “미수령 주문 처리 절차의 세부 사항”은 세 번의 추출에서 같은 주제를 다르게 표현한 것이다.
// 표현마다 지문을 달리 만들면 세 건의 판단 대기 항목이 생겨 실제 의견 차이를 찾기 어렵다.
//
// 문자 단위 Jaccard 유사도를 기반으로 클러스터링을 수행합니다. 이는 중국어에 효과적이며, 동일한 내용의 다른 표현들이 대부분 공통된 문자를 공유하기
// 때문입니다. 0.55는 실험에서 도출한 임계값입니다: 0.7은 위의 세 항목을 구분하지 못합니다.
// 0.4는 '교체품 가격 차이'와 '혼합 결제'를 잘못 병합합니다.
const SIMILARITY_THRESHOLD = 0.55

// 일반적인 접두사와 접미사를 제거한 후 비교하면 클러스터링 효과를 크게 높일 수 있습니다. 접미사: 「…의 판단 기준」「…의 경계」「…의 세부 사항」접두사:
// 「정의되지 않은…」「규정하지 않은…」「설명하지 않은…」— 모델은 이를 자주 시작어로 사용하며, 동일한 내용은 때로는 접두사가 붙고 때로는 붙지 않습니다. 또한
// 'escalation'에는 '단건', '각 건'과 같은 수량을 나타내는 명사를 제거해야 합니다: 실제로 동일한 규칙을 한 번은 '환불 금액이 2000위안 초과'로,
// 다른 한 번은 '단건 환불 금액이 2000위안 초과'로 작성한 사례가 있습니다.
const NOISE_SUFFIX = /(的?(具体)?(判定|认定|界定|计算)?(标准|边界|细节|细化|方式|形式|机制|流程|范围|条件|说明|时机|时间点|限制)+)$/
const NOISE_PREFIX = /^(未(定义|规定|说明|明确|涉及)|单笔|每笔|单个)/

function denoise(text) {
  return text.replace(NOISE_PREFIX, '').replace(NOISE_SUFFIX, '')
}

function similarity(left, right) {
  const a = new Set(left)
  const b = new Set(right)
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const char of a) if (b.has(char)) shared += 1
  return shared / new Set([...a, ...b]).size
}

// 여러 주제 키를 클러스터링하여 원본 키 → 클러스터 대표 키 매핑을 반환합니다.
//
// [자유 텍스트 유형에만 클러스터링: gap과 escalation] 수치형 주제 키는 구조화되어 있어 정확한 비교만으로도 충분합니다 — 이를 모호하게 클러스터링하면
// 'apparel 30 일'과 'accessory 30 일'이 병합됩니다. order도 클러스터링하지 않습니다: 양 끝은 이미 정렬 및 정규화되어 있으며, 더
// 모호하게 하면 '신분 확인 → 주문 취소'와 '신분 확인 → 주소 수정'을 하나의 항목으로 합쳐버립니다. 이는 두 개의 다른 비즈니스 제약입니다.
const CLUSTERED_KINDS = ['gap:', 'escalation:']

function clusterTopics(keys) {
  const mapping = new Map()
  // 카테고리별로 분리하여 클러스터링 — gap과 escalation이 텍스트 유사성으로 병합되지 않도록 합니다. 인터페이스에서는 두 가지 다른 항목 (한 것은 격차,
  // 한 것은 규칙) 입니다.
  for (const prefix of CLUSTERED_KINDS) {
    const clusters = []
    for (const key of keys.filter(item => item.startsWith(prefix))) {
      const text = denoise(key.slice(prefix.length))
      const found = clusters.find(cluster => similarity(cluster.text, text) >= SIMILARITY_THRESHOLD)
      if (found) {
        mapping.set(key, found.representative)
      } else {
        clusters.push({ text, representative: key })
        mapping.set(key, key)
      }
    }
  }
  return mapping
}

// runs: 여러 번의 partition() 결과 배열로, 각각 { determined, undecided } 형태입니다.
export function consense(runs) {
  const total = runs.length
  if (!total) return { agreed: [], disputed: [], runs: 0 }

  // 각 실행의 모든 항목을 평탄화하여 어떤 실행에서 나타났는지 기록합니다.
  //
  // [determinedRuns은 '실행 번호의 집합'을 기록해야 하며, 횟수를 기록할 수 없습니다.] 지문은 필드를 가로지르며 병합되므로, 동일한 실행 내에서 두
  // 개체가 하나의 지분을 공유할 수 있습니다 (모델이 apparel 30일 을 category_windows와 thresholds에 동시에 배치). 이때 카운터가 두
  // 번 증가하므로 count === total 이라는 판정 기준이 항상 성립하지 않습니다 — 네 개의 본래 결정된 시간 제한이 모두 '안정적이지만 모호한' 것으로
  // 판정됩니다. 집합을 사용하면 중복에 영향을 받지 않습니다.
  const seen = new Map()
  for (const [index, run] of runs.entries()) {
    const determined = new Set(run.determined || [])
    for (const item of [...(run.determined || []), ...(run.undecided || [])]) {
      const key = fingerprint(item)
      const entry = seen.get(key) || { item, runs: new Set(), determinedRuns: new Set() }
      entry.runs.add(index)
      if (determined.has(item)) entry.determinedRuns.add(index)
      seen.set(key, entry)
    }
  }

  // 주제별로 그룹화하여 동일한 주제 내에서 몇 가지 다른 결론이 있는지 확인합니다. gap 유형은 먼저 유사도 클러스터링을 수행하여 동일한 사건의 다양한 표현을 하나의
  // 대표 키로 통합 — 그렇지 않으면 세 번의 추출에서 세 가지 표현이 세 개의 판단 항목으로 나뉩니다.
  const rawTopics = [...new Set([...seen.values()].map(entry => topic(entry.item)))]
  const clusterMapping = clusterTopics(rawTopics)

  const byTopic = new Map()
  for (const [key, entry] of seen) {
    const raw = topic(entry.item)
    const name = clusterMapping.get(raw) || raw
    const group = byTopic.get(name) || []
    group.push({ key, ...entry, count: entry.runs.size })
    byTopic.set(name, group)
  }

  const agreed = []
  const disputed = []

  for (const [name, variants] of byTopic) {
    // 동일한 주제에 하나의 결론만 있고, 모든 실행에서 제시됨 → 안정적.
    if (variants.length === 1 && variants[0].count === total) {
      // [또한 각 실행마다 '결정된 항목'이어야 합니다.] 매번 추출되지만 매번 ambiguous로 판정되는 항목 (예: gaps)은 안정적임에도 사람이 보아야 함 —
      // 안정적으로 사람이 보아야 하는 것입니다.
      if (variants[0].determinedRuns.size === total) {
        agreed.push({ ...variants[0].item, agreement: `${total}/${total}` })
      } else {
        disputed.push({
          ...variants[0].item,
          agreement: `${total}/${total}`,
          disputeKind: 'stable_but_ambiguous',
          variants: [],
        })
      }
      continue
    }

    // 여러 결론이 있거나, 특정 결론이 일부 실행에서만 나타남 → 사람이 판단해야 함. 정렬 후 가장 많이 나타난 것을 기본 제안으로 채택 — 사용자는 한 번에 수락할
    // 수 있습니다.
    const sorted = [...variants].sort((left, right) => right.count - left.count)
    const majority = sorted[0]
    disputed.push({
      ...majority.item,
      agreement: `${majority.count}/${total}`,
      // 세 가지 불일치 형태는 인터페이스에서 차별적으로 처리해야 합니다:
      //   conflicting_values  동일한 주제에서 다른 결론 제시 → 병렬 표시하여 사용자가 하나 선택
      //   partial_agreement   일부 실행만 이를 추출 → 누락일 수도 있고 환각일 수도 있음
      disputeKind: variants.length > 1 ? 'conflicting_values' : 'partial_agreement',
      variants: sorted.slice(1).map(entry => ({
        ...entry.item,
        agreement: `${entry.count}/${total}`,
      })),
      topicKey: name,
    })
  }

  // 가장 큰 차이는 앞에 배치합니다: 발생 횟수가 적을수록 의심스럽고, 사람이 먼저 보아야 합니다.
  disputed.sort((left, right) => {
    const leftCount = Number(String(left.agreement).split('/')[0])
    const rightCount = Number(String(right.agreement).split('/')[0])
    return leftCount - rightCount
  })

  return { agreed, disputed, runs: total }
}
