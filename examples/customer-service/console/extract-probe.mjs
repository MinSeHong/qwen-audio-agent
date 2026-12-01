// console/extract.mjs가 추출 단계에서 데이터를 조사할 때 사용한다. 실행 중에는 사용하지 않는다.
//
// 이전 추출기는 policy 원문만 읽어 데이터베이스에 어떤 값이 있는지 몰랐다. 가구 상품이 없는데 “가구는 30일 이내 반품 가능”을 추출하거나, 저장된 상태에
// refunding이 없는데 “refunding이면 취소 가능”을 추출하는 등 실제 적용할 수 없는 규칙이 생겼다.
//
// 현재 console/coverage.mjs가 누락을 사후 검출하지만 별도의 목록을 만든다. 관리자는 “결정 대기 15건”과 “커버리지 누락 3곳”을 직접 대조해야 한다.
//
// 요약과 도구의 역할을 나눈다. 조회할 수 있는 데이터에는 두 종류가 있다.
//
//   값의 범위 (데이터베이스 내 category / status / cabin의 가능한 값들)
//     전체 데이터셋이 매우 작아 네 가지 필드의 값 합계가 20 개를 넘지 않습니다. 따라서 직접 요약하여 프롬프트에 포함시키세요.
//        이 도구를 만드는 것은 과잉 설계입니다: 모델은 본래 한 번에 제공해 줄 수 있는 것을 여러 차례 왕복해야만 얻게 됩니다.
//
//   샘플 분포 (어떤 카테고리가 30일 양쪽에 몇 건의 주문이 있는지)
//     카테고리, 임계값, 비교 방향을 조합하면 경우의 수가 너무 많으므로 필요한 조합만 조회한다.
//        이런 경우에만 도구가 필요합니다.
//
// 이 모듈은 두 가지 것을 내보냅니다: 요약 버전에는 `summarize()`를, 도구 버전에는 `TOOLS`와 `runTool()`를 제공합니다. 어느 버전이
// 필요한지는 추측하지 말고 대조 실험으로 결정합니다.

const FIELD_SOURCES = Object.freeze({
  // 필드 이름별로 검색할 컬렉션을 지정한다.
  category: ['products'],
  status: ['orders', 'reservations'],
  cabin: ['reservations'],
  memberTier: ['users'],
})

function valuesOf(db, field) {
  const found = new Set()
  for (const collection of FIELD_SOURCES[field] || []) {
    for (const row of db[collection] || []) {
      const value = row?.[field]
      if (value !== undefined && value !== null && value !== '') found.add(String(value))
    }
  }
  return [...found].sort()
}

// 저장소에 가구 상품이 있어도 실제 구매한 고객이 있어야 시연할 수 있다. 카테고리는 실제 주문 항목에 등장한 값으로 확인한다.
function purchasedCategories(db) {
  const found = new Set()
  for (const order of db.orders || []) {
    for (const line of order.items || []) {
      const product = (db.products || []).find(item => item.productId === line.productId)
      if (product?.category) found.add(product.category)
    }
  }
  return [...found].sort()
}

// 특정 상품 유형에서 배송을 마친 주문의 수령 후 경과 일수. 기한 규칙의 경계 양쪽에 샘플이 있는지 판단할 때 사용한다.
function deliveredDays(db, category) {
  const now = Date.now()
  const days = []
  for (const order of db.orders || []) {
    if (!order.deliveredAt) continue
    const matched = (order.items || []).some(line => {
      const product = (db.products || []).find(item => item.productId === line.productId)
      return product?.category === category
    })
    if (matched) days.push(Math.floor((now - new Date(order.deliveredAt).getTime()) / 86_400_000))
  }
  return days.sort((a, b) => a - b)
}

// 요약 방식. 정보를 프롬프트에 한 번에 넣는다.

export function summarize(db) {
  const lines = []
  for (const field of Object.keys(FIELD_SOURCES)) {
    const values = valuesOf(db, field)
    if (values.length) lines.push(`${field}: ${values.join('、')}`)
  }
  const purchased = purchasedCategories(db)
  if (purchased.length) {
    // 이 행은 `category` 와의 차이점이 바로 "데모가 가능한지 여부"에 있습니다.
    lines.push(`有客户买过的 category: ${purchased.join('、')}`)
  }
  if (!lines.length) return ''
  return `数据库里实际存在的取值（抽规则时对照这份，写了库里没有的值就在 gaps 里说明）：\n${
    lines.map(line => `- ${line}`).join('\n')}`
}

// 도구 사용 방식. 여러 차례에 걸쳐 데이터를 조사한다.

export const TOOLS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'list_data_values',
      description: '查数据库里某个字段实际出现过的取值。抽出一条按类别或状态分档的规则之后，'
        + '用它确认那个值在库里存不存在 —— 不存在的规则演示不出来，要写进 gaps。',
      parameters: {
        type: 'object',
        properties: {
          field: {
            type: 'string',
            enum: Object.keys(FIELD_SOURCES),
            description: '字段名。category 是商品类别，status 是订单或预订状态，'
              + 'cabin 是舱位，memberTier 是会员等级。',
          },
        },
        required: ['field'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'count_samples',
      description: '查某个商品类别下已签收订单的签收天数分布。抽出「某类别 N 天内可退」'
        + '这样的规则之后，用它确认库里有没有落在 N 天两侧的样本 —— '
        + '样本全在期限内的话「超期拒退」这一半就演示不出来。',
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', description: '商品类别，先用 list_data_values 确认它存在。' },
        },
        required: ['category'],
      },
    },
  },
])

export function runTool(db, name, args = {}) {
  if (name === 'list_data_values') {
    const field = String(args.field || '')
    if (!FIELD_SOURCES[field]) {
      return { error: `不认识的字段 ${field}，可查的是 ${Object.keys(FIELD_SOURCES).join(' / ')}` }
    }
    const values = valuesOf(db, field)
    const result = { field, values }
    if (field === 'category') result.purchased = purchasedCategories(db)
    return result
  }
  if (name === 'count_samples') {
    const category = String(args.category || '')
    const days = deliveredDays(db, category)
    return {
      category,
      deliveredDays: days,
      // [결론도 함께 제공] 단순히 일수 목록만 주면 모델이 스스로 비교해야 하므로 계산 오류를 발견하기 어렵습니다. 여기서는 분포를 명시적으로 제시합니다.
      note: days.length
        ? `这个类别有 ${days.length} 笔已签收订单，签收天数：${days.join('、')}`
        : `库里没有 ${category} 类别的已签收订单`,
    }
  }
  return { error: `不认识的工具 ${name}` }
}
