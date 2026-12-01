// domains 디렉터리 아래 각 도메인의 policy.md를 knowledge 검색 소스로 등록한다.
//
// LocalDomainKnowledgeProvider는 DomainLibrary에 의존하며 gist/sections를 만드는 요약 모델과 별도의 가져오기 관리 화면이
// 필요하다. 여기서는 직접 작성한 고정 policy.md 파일의 절을 제목으로 찾을 수 있으므로 다시 요약할 필요가 없다.
//
// web_search를 끄자 모델은 소매 고객 상담 세칙을 확인해야 한다고 말하고도 찾지 못했다. 이러면 고객에게 되묻거나 상식에 기대어 답을 지어내기 쉽다.
// 상담에서 말하는 수치를 세칙의 특정 행까지 추적할 수 있도록 이 공급자가 검색 출발점을 제공한다.
//
// 검색 단위는 절이다. 문서 전체 3,000자를 컨텍스트에 넣으면 대화 기록이 밀려나지만 고객이 묻는 것은 반품 기한이나 배송비 부담 주체처럼 개별 항목이다.

import { readFileSync } from 'node:fs'

const KNOWLEDGE_PROVIDER_PROTOCOL_VERSION = 1

const DOMAIN_FILES = Object.freeze({
  retail: {
    url: new URL('../domains/retail/policy.md', import.meta.url),
    title: '明远优选零售客服细则',
  },
  airline: {
    url: new URL('../domains/airline/policy.md', import.meta.url),
    title: '云途航空客服细则',
  },
})

// ##로 시작하는 줄을 기준으로 절을 나누고 각 절의 시작 행 번호를 기록한다.
// 모델이 규칙을 인용할 때 “63번째 줄”처럼 위치를 표시하면 나중에 원문과 대조해 검증할 수 있다. 행 번호가 없는 검색 결과만으로는 지어낸 답을 확인하기 어렵다.
function splitSections(text, { domain, title }) {
  const lines = text.split(/\r?\n/)
  const sections = []
  let current = null
  for (const [index, line] of lines.entries()) {
    const heading = line.match(/^##\s+(.*)$/)
    if (heading) {
      if (current) sections.push(current)
      current = {
        heading: heading[1].trim(),
        startLine: index + 1,
        body: [],
      }
      continue
    }
    if (current) current.body.push(line)
    // 파일 설명 (제목 이전의 첫 몇 줄)은 어떤 장에도 포함되지 않습니다 — 규칙이 아닙니다.
  }
  if (current) sections.push(current)

  return sections.map((section, order) => ({
    id: `${domain}#${order + 1}`,
    domain,
    documentTitle: title,
    heading: section.heading,
    startLine: section.startLine,
    // 마지막 줄의 빈 줄은 제거하되 내부 줄바꿈은 유지합니다. 표가 이를 통해 가독성을 확보하기 때문입니다.
    text: section.body.join('\n').replace(/\n+$/, ''),
  }))
}

// surfaces.mjs와 마찬가지로 규칙으로 처리할 수 있는 부분은 모델에 맡기지 않는다. policy에는 장이 열 개 남짓이어서 벡터 검색 없이 문자 일치
// 점수만으로도 반품 기한과 배송비를 구분할 수 있다.
function score(section, query) {
  const needle = query.replace(/\s+/g, '')
  if (!needle) return 0
  const heading = section.heading.replace(/\s+/g, '')
  const body = section.text.replace(/\s+/g, '')

  let hits = 0
  // 제목 일치에 본문보다 높은 가중치를 준다. 실제로 “본인 확인”을 검색하면 해당 표현이 9절 상담원 연결의 본문에도 반복되어, 가중치가 없을 때는 본인 확인을
  // 다루는 1절보다 먼저 나왔다.
  //   제목 가중치 미적용 시 순위: 9절 상담원 연결, 1절 본인 확인.
  //   제목 가중치 적용 시 순위: 1절 본인 확인, 9절 상담원 연결.
  for (const char of new Set(needle)) {
    if (heading.includes(char)) hits += 3
    if (body.includes(char)) hits += 1
  }
  // 전체 문맥에서 추가 점수 부여 — 제목에「신분 확인」네 글자가 연속으로 등장하는 경우, 본문에 산발적으로 등장하는 것보다 신뢰도가 훨씬 높음.
  if (heading.includes(needle)) hits += 20
  if (body.includes(needle)) hits += 8
  return hits
}

export class PolicyKnowledgeProvider {
  #sections

  // 게이트웨이 하나는 도메인 하나만 담당한다. 초기 버전은 두 도메인의 문서를 함께 불러와 소매 대화에서 배송비 부담자를 조회했을 때 두 번째 결과로 항공사의 무료
  // 위탁 수하물 한도가 나왔다. 두 항목의 원문에 같은 글자가 들어 있기 때문이다.
  //
  // 도메인이 섞이면 순위만 바뀌는 것이 아니다. 소매 상담원이 항공 세칙으로 소매 질문에 답할 수 있다. 외부 인터넷 접속뿐 아니라 해당 도메인의 자료만 조회하도록
  // 출처를 제한해야 한다.
  //
  // 도메인은 환경 변수로 결정되며, `gateway/assistant/<domain>.md` 파일에 정의된 페르소나와 매칭됩니다. 하나의 프로세스당 하나의 도메인이며,
  // 도메인을 변경하려면 프로세스를 재시작해야 합니다. 실행 중에는 도메인 전환이 불가능합니다.
  constructor({ domain = process.env.CS_DOMAIN || 'retail' } = {}) {
    const file = DOMAIN_FILES[domain]
    if (!file) {
      throw new Error(`未知的客服域：${domain}（可选 ${Object.keys(DOMAIN_FILES).join(' / ')}）`)
    }
    this.domain = domain
    this.#sections = splitSections(readFileSync(file.url, 'utf8'), { domain, title: file.title })
  }

  describe() {
    return {
      protocolVersion: KNOWLEDGE_PROVIDER_PROTOCOL_VERSION,
      key: 'customer-service-policy',
      label: DOMAIN_FILES[this.domain].title,
      capabilities: { search: true },
    }
  }

  health() {
    return this.#sections.length
      ? { status: 'ready' }
      : { status: 'unconfigured', detail: '没有装载到任何 policy 章节' }
  }

  // 프로토콜에 정의된 메서드 이름은 `retrieve`이며, 첫 번째 버전에 `search`로 작성되어 조립 시 예외가 발생했습니다.
  // 「KnowledgeRetrievalProvider is missing required methods: retrieve」。
  // 계약은 `server/src/frontend/knowledge/retrieval-provider.mjs` 파일의 83번째 줄에 있습니다.
  async retrieve(request = {}, { ownerId } = {}) {
    void ownerId
    const query = String(request.query || '').trim()
    const limit = Math.min(Math.max(Number(request.topK) || 3, 1), 6)

    const ranked = this.#sections
      .map(section => ({ section, points: score(section, query) }))
      .filter(entry => entry.points > 0)
      .sort((left, right) => right.points - left.points)
      .slice(0, limit)

    return {
      results: ranked.map(({ section }) => ({
        id: section.id,
        // 권위 있는 원문을 한 글자도 바꾸지 않고 반환한다. 요약이나 의역을 거칠 때마다 원문이 달라질 수 있다.
        content: `《${section.documentTitle}》${section.heading}（第 ${section.startLine} 行起）\n\n${section.text}`,
        source: {
          id: section.id,
          title: `${section.documentTitle} · ${section.heading}`,
          // 로컬 경로는 비공개 주소여서 프로토콜이 uri 값을 버린다. 비공개 위치를 위한 필드인 locator에 담는다.
          locator: `domains/${section.domain}/policy.md#L${section.startLine}`,
          mimeType: 'text/markdown',
        },
        metadata: {
          domain: section.domain,
          heading: section.heading,
          startLine: section.startLine,
        },
      })),
    }
  }

  // 테스트 및 프로브에 사용되며, 프로토콜에 속하지 않습니다.
  sections() {
    return this.#sections
  }
}
