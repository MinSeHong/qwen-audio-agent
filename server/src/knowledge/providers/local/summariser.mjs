// 자료 요약기 — 프론트엔드가 이 파일이 대략 어떤 내용인지 알 수 있게 합니다.
//
// 이것은 검색 엔진이 아닙니다. 생성물은 세 가지로만 구성됩니다: 이 파일에 대한 한 줄 설명, 적절한 제목, 그리고 1 차 장 목록입니다. 프론트엔드가 작업을
// 분배할 때 명확하게 전달할 수 있으면 충분합니다.
//   "'신용카드 업무 매뉴얼'의 '연비 규칙' 섹션을 조회하라' ← 섹션 제목은 여기서 유래함. 나머지 검색, 위치 지정, 원문 읽기는 모두 백엔드가 경로를 받아 직접
// 처리한다.
//
// 세션 요약과 일치하는 규칙: 실패 시 침묵, 헤더만 읽기, 각 항목을 개별적으로 검증한 후 디스크에 기록.

import { containsSensitiveContent } from '../../../core/sensitive-content.mjs'
import { KNOWLEDGE_LIMITS } from './library.mjs'

const MAX_HEAD_CHARS = 8000

const DOMAIN_SYSTEM_PROMPT = [
  '你在为语音助手登记一份用户提供的资料（手册、规章、教材等），供它日后判断该不该查这份资料、以及该查哪一节。',
  '只输出一个 JSON 对象，不要输出任何其他文字。格式：',
  '{"title":"资料标题","gist":"一句话说明","sections":["一级章节标题"]}',
  '',
  '规则：',
  `- title 用资料自身的名称，不超过 ${KNOWLEDGE_LIMITS.MAX_TITLE_CHARS} 字；正文里找不到就根据内容起一个准确的。`,
  `- gist 一句话说清「这是什么资料、覆盖哪些范围」，不超过 ${KNOWLEDGE_LIMITS.MAX_GIST_CHARS} 字。不要评价，不要写“本文档介绍了”这类套话。`,
  `- sections 是资料的一级章节标题，最多 ${KNOWLEDGE_LIMITS.MAX_SECTIONS} 个，每个不超过 ${KNOWLEDGE_LIMITS.MAX_SECTION_CHARS} 字。`,
  '- sections 必须照抄资料里的原标题，不要改写、不要合并、不要自己编目录。这些标题是日后定位内容的锚点，改了就对不上原文。',
  '- 只看到开头一部分时，就只登记看到的章节，不要推测后面还有什么。',
  '- 没有明显章节结构时 sections 为空数组。',
  '- 不要摘录正文细节、条款内容或数字，那些留给需要时再查原文。',
].join('\n')

export class KnowledgeSummariser {
  constructor({
    library,
    audit = null,
    llmCall = null,
    logger = console,
    maxHeadChars = MAX_HEAD_CHARS,
  } = {}) {
    this.library = library
    this.audit = audit
    this.llmCall = llmCall
    this.logger = logger
    this.maxHeadChars = maxHeadChars
  }

  enabled() {
    return typeof this.llmCall === 'function' && Boolean(this.library)
  }

  // Import 후 호출. 실패는 요약이 없는 것뿐이며, 데이터 자체는 디스크에 저장되고 경로는 이미 사용 가능하므로 여기서는 절대 예외를 던지지 않음.
  maybeRun({ ownerId, id }) {
    if (!this.enabled()) return null
    const entry = this.library.get(ownerId, id)
    if (!entry || entry.summarised) return null
    return this.run({ ownerId, entry }).catch(error => {
      this.audit?.record({
        op: 'error',
        ownerId,
        error: `资料摘要失败：${String(error?.message || error)}`,
      })
      this.logger?.warn?.('domain.summarise_failed', {
        error: String(error?.message || error),
      })
      return null
    })
  }

  async run({ ownerId, entry }) {
    const head = this.library.readHead(entry, this.maxHeadChars)
    if (!head.trim()) {
      this.audit?.record({ op: 'skip', ownerId, reason: 'unreadable_document' })
      return null
    }

    let parsed
    try {
      const reply = await this.llmCall({
        system: DOMAIN_SYSTEM_PROMPT,
        user: [
          `## 文件名\n${entry.filename}`,
          `## 内容开头\n${head}`,
        ].join('\n\n'),
      })
      parsed = JSON.parse(String(reply || '').replace(/^```(?:json)?|```$/gm, '').trim())
    } catch (error) {
      this.audit?.record({
        op: 'error',
        ownerId,
        error: `资料摘要回复无法解析：${String(error?.message || error)}`,
      })
      return null
    }

    const title = String(parsed?.title || '').trim()
    const gist = String(parsed?.gist || '').trim()
    const sections = Array.isArray(parsed?.sections) ? parsed.sections : []
    // 자본 본문은 민감 게이트웨이만 통과하면 되지만(수술서에 '비밀번호 재설정 프로세스'가 정상이라고 명시되어 있음), 요약은 모델이 생성한 자유 텍스트라 예시 인증
    // 정보를 그대로 복사할 수 있으므로, 여기에서도 한 번 더 걸러야 합니다.
    if (containsSensitiveContent(`${title}\n${gist}\n${sections.join('\n')}`)) {
      this.audit?.record({ op: 'skip', ownerId, reason: 'sensitive_summary' })
      return null
    }

    const updated = this.library.attachSummary({
      ownerId,
      id: entry.id,
      title,
      gist,
      sections,
    })
    if (!updated) return null
    this.audit?.record({
      op: 'observe',
      ownerId,
      scope: 'domain',
      reason: 'summarised',
      detail: { title: updated.title, sections: updated.sections.length },
    })
    this.logger?.debug?.('domain.summarised', {
      title: updated.title,
      sections: updated.sections.length,
    })
    return updated
  }

  // 과거 미처리 데이터 복구: 프로세스 재시작 전에 가져오되 요약하지 못한 자료.
  async catchUp({ ownerId }) {
    if (!this.enabled()) return []
    const done = []
    for (const entry of this.library.pendingSummary(ownerId)) {
      const updated = await this.run({ ownerId, entry }).catch(() => null)
      if (updated) done.push(updated)
    }
    return done
  }
}

export const DOMAIN_SUMMARISER_MARKERS = { DOMAIN_SYSTEM_PROMPT }
