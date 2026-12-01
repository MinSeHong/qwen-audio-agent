// 세션 요약 생성기 — 세션 종료 시 해당 세션을 토픽과 한 줄의 핵심 내용으로 압축합니다.
//
// 왜 독립적인 세 번째 모델 호출이 아니라 추출기나 관찰자에 연결하는 것이냐:
//   추출기는 '사용자가 명시한 것만 기록하고 추측하지 않는다'는 입장을 따르며, 그 산출물은 바로 USER.md에 반영됩니다.
//     MEMORY.md 요약은 본질적으로 일반화된 내용으로, 경계선과 혼용하면 그 경계가 희미해집니다.
//   · 옵저버의 출력은 'quote(문장 그대로 사용자 턴에서 가져옴)'에 대한 엄격한 검증이 필요하며, gist는 요약입니다.
//     원문 그대로면 영원히 통과할 수 없으므로, 이를 위한 검증 예외를 열어 해당 보호 장치를 뚫는 셈이다.
//   세 가지 실패도 서로 격리되어야 합니다: 요약 실패가 한 번의 프로필 관찰을 함께 잃게 해서는 안 됩니다.
//
// 다른 두 링크와 동일한 규율:
//   동일 출처 입력 (ConversationSync의 본장 전사)은 어떤 세션 내 압축 메커니즘에도 의존하지 않습니다.
//   · 실패 시 침묵, 세션 종료 지연 또는 중단 없음, 절대 소리 내지 않음
//   회화가 너무 짧으면 모델을 호출하지 않아 불필요한 왕복을 줄입니다.

import { SESSION_DIGEST_LIMITS, normaliseTopics } from './session-digest.mjs'

const SUMMARY_SYSTEM_PROMPT = [
  '你在为语音助手记录「这场对话聊了什么」，供以后用户问起「前几天我们聊的那个」时检索。',
  '只输出一个 JSON 对象，不要输出任何其他文字。格式：',
  '{"topics":["话题"],"gist":"一句话要点"}',
  '',
  '规则：',
  `- topics 是本场真正谈过的话题名，最多 ${SESSION_DIGEST_LIMITS.MAX_TOPICS} 个，每个不超过 ${SESSION_DIGEST_LIMITS.MAX_TOPIC_CHARS} 字。`,
  '- topics 要用用户自己会说出口的词。用户提到专有名词（项目名、工具名、文件名）时优先照用原词，这是以后检索的入口。',
  `- gist 用一句话写清「聊了什么、有没有结论」，不超过 ${SESSION_DIGEST_LIMITS.MAX_GIST_CHARS} 字。`,
  '- 不要写成完整摘要，不要分点，不要复述过程，不要评价用户。',
  '- 助手说了什么不重要，重点是这场围绕什么展开。',
  '- 绝不写入：密码、密钥、验证码、令牌、证件号码、详细住址、健康与医疗信息。',
  '- 本场没聊出任何可指认的话题时输出 {"topics":[],"gist":""}。',
].join('\n')

function transcriptLines(messages, maxChars) {
  const lines = []
  let used = 0
  for (const message of [...messages].reverse()) {
    const content = String(message?.content || '').replace(/\s+/g, ' ').trim()
    if (!content) continue
    const line = `${message.role === 'user' ? '用户' : '助手'}: ${content}`
    if (lines.length && used + line.length > maxChars) break
    lines.unshift(line)
    used += line.length
  }
  return lines
}

export class SessionSummariser {
  constructor({
    digestPool,
    conversationSync,
    audit = null,
    llmCall = null,
    logger = console,
    minUserMessages = 4,
    maxTranscriptChars = 6000,
    // 이 필드의 외부 작업을 가져옵니다. taskManager를 직접 주입하는 대신 콜백을 사용했습니다: 여기서는 단순히 '이 필드에 어떤 작업들이 있는지'라는 기능만
    // 필요하므로, conversation/ 가 task/ 에 의존하면 두 도메인이 서로 묶이는 문제가 발생합니다.
    listSessionWork = null,
  } = {}) {
    this.digestPool = digestPool
    this.conversationSync = conversationSync
    this.audit = audit
    this.llmCall = llmCall
    this.logger = logger
    this.minUserMessages = minUserMessages
    this.maxTranscriptChars = maxTranscriptChars
    this.listSessionWork = listSessionWork
  }

  enabled() {
    return typeof this.llmCall === 'function' && Boolean(this.digestPool)
  }

  maybeRun({ ownerId, sessionId }) {
    if (!this.enabled()) return null
    const safeOwnerId = String(ownerId || '')
    if (!safeOwnerId || !sessionId) return null
    // 재연결은 동일한 세션에서 두 번의 닫기 훅을 트리거하게 합니다; 이미 기록했으므로 추가 호출이 불필요합니다.
    if (this.digestPool.has({ ownerId: safeOwnerId, sessionId })) return null
    const messages = this.conversationSync?.list({
      ownerId: safeOwnerId,
      sessionId,
    }) || []
    const userMessages = messages.filter(message => message.role === 'user')
    if (userMessages.length < this.minUserMessages) return null
    return this.run({
      ownerId: safeOwnerId,
      sessionId,
      messages,
      turns: userMessages.length,
    }).catch(error => {
      this.audit?.record({
        op: 'error',
        ownerId: safeOwnerId,
        error: String(error?.message || error),
      })
      this.logger?.warn?.('session_digest.summarise_failed', {
        error: String(error?.message || error),
      })
      return null
    })
  }

  async run({ ownerId, sessionId, messages, turns }) {
    const lines = transcriptLines(messages, this.maxTranscriptChars)
    if (!lines.length) return null

    let parsed
    try {
      const reply = await this.llmCall({
        system: SUMMARY_SYSTEM_PROMPT,
        user: ['## 对话转写', lines.join('\n')].join('\n'),
      })
      parsed = JSON.parse(String(reply || '').replace(/^```(?:json)?|```$/gm, '').trim())
    } catch (error) {
      this.audit?.record({
        op: 'error',
        ownerId,
        error: `会话摘要回复无法解析：${String(error?.message || error)}`,
      })
      return null
    }

    const topics = normaliseTopics(parsed?.topics)
    const gist = String(parsed?.gist || '').replace(/\s+/g, ' ').trim()
    const work = this.collectWork({ ownerId, sessionId })
    // 주제가 없고, 핵심도 없으며, 실제 업무도 수행하지 않았으니 이 회의는 기록할 가치가 없다.
    if (!topics.length && !gist && !work.length) {
      this.audit?.record({ op: 'skip', ownerId, reason: 'no_topic' })
      return null
    }

    const digest = this.digestPool.record({
      ownerId,
      sessionId,
      topics,
      gist,
      turns,
      work,
    })
    if (!digest) {
      // 서버 측도 거부합니다(민감한 내용, 필드 불완전). 그것은 오류가 아니라 단순히 회수하는 것입니다.
      this.audit?.record({ op: 'skip', ownerId, reason: 'digest_rejected' })
      return null
    }
    this.audit?.record({
      op: 'observe',
      ownerId,
      scope: 'session_digest',
      reason: 'summarised',
      detail: { topics: digest.topics, turns: digest.turns, work: digest.work.length },
    })
    this.logger?.debug?.('session_digest.recorded', {
      topics: digest.topics.length,
      turns: digest.turns,
      work: digest.work.length,
    })
    return digest
  }

  // 작업 명세서의 최종 상태는 30 일만 유지하고, 요약은 90 일을 유지합니다. 본 회의에서 분배된 작업을 요약에 기록하여, 작업 명세서를 정리한 후에도 '지난 달
  // 이 일을 해달라고 요청했다'고 답할 수 있게 합니다. 다만 그 시점에는 상태를 확인할 수는 없습니다. 작업을 조회하지 못한다는 것은 오류가 아닙니다: 이 연결
  // 경로가 실패해도 전체 요약이 함께 삭제되어서는 안 됩니다.
  collectWork({ ownerId, sessionId }) {
    if (typeof this.listSessionWork !== 'function') return []
    try {
      return this.listSessionWork({ ownerId, sessionId }) || []
    } catch (error) {
      this.logger?.warn?.('session_digest.collect_work_failed', {
        error: String(error?.message || error),
      })
      return []
    }
  }
}

export const SUMMARISER_MARKERS = { SUMMARY_SYSTEM_PROMPT }
