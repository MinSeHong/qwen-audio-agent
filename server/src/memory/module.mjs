import { FrontendMemoryRuntime } from './runtime.mjs'
import { createConfiguredMemoryProvider } from './provider-factory.mjs'
import { MemoryExtractor } from './learning/extractor.mjs'
import { PreferenceCandidateStore } from './learning/preference-candidate-store.mjs'
import { PreferenceCandidatePool } from './learning/preference-candidates.mjs'
import { PreferencePromoter } from './learning/preference-promoter.mjs'
import { ProfileObserver } from './learning/profile-observer.mjs'
import { MemorySessionObserver } from './session-observer.mjs'

export function createMemoryModule({ config, logger, conversationSync, textModelCall,
  audit, memoryProvider, frontendMemory } = {}) {
  let defaultMemoryProvider = null
  if (memoryProvider === undefined && !frontendMemory) {
    defaultMemoryProvider = createConfiguredMemoryProvider({
      config,
      logger,
    })
  }
  const memoryProviderRuntime = memoryProvider === undefined
    ? defaultMemoryProvider
    : memoryProvider
  const frontendMemoryRuntime = frontendMemory || (memoryProviderRuntime
    ? new FrontendMemoryRuntime({ provider: memoryProviderRuntime })
    : null)
  const providerOwnsSessionObservation = (
    typeof frontendMemoryRuntime?.ownsSessionObservation === 'function'
    && frontendMemoryRuntime.ownsSessionObservation() === true
  )
  const memoryExtractor = providerOwnsSessionObservation
    ? null
    : new MemoryExtractor({
        memoryService: frontendMemoryRuntime,
        conversationSync,
        audit,
        llmCall: textModelCall,
        logger,
      })
  // 선호 자동 업데이트: 관찰기는 종료된 세션에서 선호 신호를 추론 → 슬롯 풀이 세션 간 확인을 누적 → 임계치 도달 시 승진기가 USER.md의 관찰 추론 섹션에
  // 기록. 슬롯 풀은 반드시 디스크에 저장되어야 하며, 그렇지 않으면 재시작 시 초기화되어 세션 간 확인이 영원히 채워지지 않음. 관찰기는 모델이 필요하며 API 키가
  // 없을 경우 null이 되어 연결이 '명시적 경로만'으로 퇴화됨 — 슬롯 풀과 승진기는 여전히 비어있는 상태로 작동하지만 오류는 발생하지 않음.
  let preferenceCandidates = null
  let preferencePromoter = null
  let profileObserver = null
  if (config.preferenceLearningEnabled && !providerOwnsSessionObservation) {
    preferenceCandidates = new PreferenceCandidatePool({
      store: new PreferenceCandidateStore({
        filePath: config.preferenceCandidatePath,
        onWarning: warning => logger.warn('preference.persistence_warning', { warning }),
      }),
    })
    preferencePromoter = new PreferencePromoter({
      // Promotion uses the provider’s synchronous snapshot; without a provider
      // the promoter stays disabled.
      memoryService: memoryProviderRuntime,
      // Keep promotions silent, but serialize their complete read/write/confirm
      // transaction with explicit edits through the runtime's owner lane.
      withOwnerWrite: frontendMemoryRuntime?.withOwnerWrite?.bind(frontendMemoryRuntime),
      candidatePool: preferenceCandidates,
      audit,
      logger,
    })
    profileObserver = textModelCall
      ? new ProfileObserver({
          candidatePool: preferenceCandidates,
          conversationSync,
          audit,
          llmCall: textModelCall,
          logger,
        })
      : null
  }
  // A successful explicit edit establishes a new learning boundary. Do not
  // clear chat history: only pre-edit evidence and in-flight learning expire.
  const unsubscribeLearning = (memoryExtractor?.enabled() || preferencePromoter?.enabled()
    || providerOwnsSessionObservation)
    ? frontendMemoryRuntime?.subscribe?.(event => {
        if (!['gateway-memory-api', 'realtime-tool'].includes(event.source)) return
        conversationSync?.discardRecorded?.(event.ownerId)
        preferenceCandidates?.discardPending(event.ownerId)
      })
    : null
  return {
    services: {
      frontendMemory: frontendMemoryRuntime,
      frontendMemoryService: memoryProviderRuntime,
      memoryProvider: memoryProviderRuntime,
      preferenceCandidates, preferencePromoter, profileObserver,
    },
    sessionObservers: [new MemorySessionObserver({
      memoryService: frontendMemoryRuntime, memoryExtractor, preferencePromoter,
      profileObserver, conversationSync,
    })],
    close: () => {
      unsubscribeLearning?.()
      return frontendMemoryRuntime?.close?.()
    },
    mountRoutes(app) {
      // Provider-neutral memory control plane for replaceable Conversation Clients.
      // It exposes the same bounded documents used by Realtime without leaking the
      // Markdown default or any injected provider's persistence details.
      app.get('/api/memory', (req, res, next) => {
        if (!frontendMemoryRuntime) {
          return res.status(404).json({ error: 'frontend memory is not configured' })
        }
        try {
          return res.json({
            documents: frontendMemoryRuntime.list(req.identity.ownerId),
          })
        } catch (error) {
          return next(error)
        }
      })

      app.patch('/api/memory', async (req, res, next) => {
        if (!frontendMemoryRuntime) {
          return res.status(404).json({ error: 'frontend memory is not configured' })
        }
        const changes = req.body?.changes
        if (!Array.isArray(changes) || changes.length === 0) {
          return res.status(400).json({ error: 'changes must be a non-empty array' })
        }
        try {
          return res.json(await frontendMemoryRuntime.apply(
            req.identity.ownerId,
            changes,
            { source: 'gateway-memory-api' },
          ))
        } catch (error) {
          if (error?.code === 'stale_document') {
            return res.status(409).json({ error: error.message, code: error.code })
          }
          if (['invalid_edit', 'ambiguous_edit', 'edit_not_found'].includes(error?.code)) {
            return res.status(400).json({ error: error.message, code: error.code })
          }
          return next(error)
        }
      })
    },
  }
}
