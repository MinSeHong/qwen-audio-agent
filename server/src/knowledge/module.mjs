import { KnowledgeLibrary } from './providers/local/library.mjs'
import { KnowledgeSummariser } from './providers/local/summariser.mjs'
import { LocalKnowledgeProvider } from './providers/local/provider.mjs'
import { AgentDocumentConverter } from './providers/local/document-converter.mjs'
import { FrontendKnowledgeRuntime } from './runtime.mjs'
import { KnowledgeLibraryService } from './library-service.mjs'
import { supportsKnowledgeManagement } from './provider.mjs'

export function createKnowledgeModule({ config, logger, textModelCall, audit,
  workBackend, agent, backendRuntime, taskManager, knowledgeProvider,
  knowledgeRetrievalProvider, frontendKnowledge, knowledgeRuntimeOptions } = {}) {
  // 내장 문서 저장소: 사용자가 업로드한 매뉴얼 / 규정 / 교재를 의미합니다. 실제 문서는 공유 knowledge/documents/ 디렉토리에 저장되며,
  // Provider는 Markdown 단편을 직접 읽어서 기본 검색을 수행하고, 백엔드 Agent는 복잡한 문서 등록 시에만 격리 변환기로만 사용되도록 합니다.
  let domainLibrary = null
  let domainSummariser = null
  if (config.domainLibraryEnabled) {
    domainLibrary = new KnowledgeLibrary({
      documentDirectory: config.domainDocumentDirectory,
      indexPath: config.domainIndexPath,
      onWarning: warning => logger.warn('domain.persistence_warning', { warning }),
    })
    domainSummariser = textModelCall
      ? new KnowledgeSummariser({
          library: domainLibrary,
          audit,
          llmCall: textModelCall,
          logger,
        })
      : null
  }

  // 지식 검색 Provider의 조립은 데이터베이스 이후에 배치됩니다. 로컬 데이터베이스는 직접적으로 Provider로 사용할 수 있기 때문입니다(참조:
  // knowledge/providers/local/provider.mjs).
  //
  // 우선순위: 호스트 명시적 주입 > 로컬 데이터베이스 백업. 하나의 Gateway는 하나의 Provider만 연결해야 합니다 — 이는 Provider 패턴의 정상적인
  // 의미입니다. 사용자가 기업 지식 서비스를 구성했다면 이미 더 완전한 솔루션을 보유하고 있으므로, 이 경량 구현으로 이를 덮어쓸 필요는 없습니다. 두 가지를 병렬로
  // 유지하려면 호스트가 직접 두 Provider를 감싸서 knowledgeBaseIds로 라우팅하거나 결과를 병합하는 계층을 작성해야 합니다 — 이는 애플리케이션
  // 레벨의 자유입니다.
  const canConvertDocuments = typeof workBackend.runIsolated === 'function'
    && (backendRuntime != null || agent.describe?.()?.enabled !== false)
  const knowledgeProviderRuntime = knowledgeProvider
    || knowledgeRetrievalProvider
    || (domainLibrary ? new LocalKnowledgeProvider({
        library: domainLibrary,
        summariser: domainSummariser,
        documentConverter: canConvertDocuments
          ? new AgentDocumentConverter({ backendRuntime: workBackend })
          : null,
      }) : null)
  const frontendKnowledgeRuntime = frontendKnowledge || (knowledgeProviderRuntime
    ? new FrontendKnowledgeRuntime({
        ...(knowledgeRuntimeOptions && typeof knowledgeRuntimeOptions === 'object'
          ? knowledgeRuntimeOptions
          : {}),
        provider: knowledgeProviderRuntime,
      })
    : null)
  const knowledgeLibrary = knowledgeProviderRuntime
    && supportsKnowledgeManagement(knowledgeProviderRuntime)
    ? new KnowledgeLibraryService({
        provider: knowledgeProviderRuntime,
        taskManager,
      })
    : null
  return {
    services: {
      frontendKnowledge: frontendKnowledgeRuntime, knowledgeProvider: knowledgeProviderRuntime,
      knowledgeLibrary, domainLibrary, domainSummariser,
    },
    close: () => frontendKnowledgeRuntime?.close?.(),
    mountRoutes(app) {
      // 데이터베이스. 진입점은 '로컬 경로 전송'이 아닌 바이트 스트림 업로드 — 이는 로컬 서비스이므로, 사용자가 이미 파일을 보유하고 있으므로 base64 변환 후
      // 디스크에 저장하는 것보다 복사하는 것이 훨씬 간단합니다. 웹 프론트엔드 버튼은 선택된 파일의 경로를 POST하면 됩니다.
      app.get('/api/domain', async (req, res, next) => {
        if (!knowledgeLibrary) {
          res.status(404).json({ error: 'domain_library_disabled' })
          return
        }
        try {
          res.json({
            documents: await knowledgeLibrary.list({ ownerId: req.identity.ownerId }),
          })
        } catch (error) {
          next(error)
        }
      })

      app.post('/api/domain/import', (req, res, next) => {
        if (!knowledgeLibrary) {
          res.status(404).json({ error: 'domain_library_disabled' })
          return
        }
        try {
          const { task, target } = knowledgeLibrary.startIngestion({
            ownerId: req.identity.ownerId,
            sourcePath: req.body?.path,
          })
          res.status(202).json({
            status: 'ingesting',
            task_id: task.id,
            target,
          })
        } catch (error) {
          next(error)
        }
      })

      app.delete('/api/domain/:id', async (req, res, next) => {
        if (!knowledgeLibrary) {
          res.status(404).json({ error: 'domain_library_disabled' })
          return
        }
        try {
          const result = await knowledgeLibrary.remove({
            ownerId: req.identity.ownerId,
            documentId: req.params.id,
          })
          if (!result?.removed) {
            res.status(404).json({ error: 'not_found' })
            return
          }
          res.json({ removed: result.document })
        } catch (error) {
          next(error)
        }
      })
    },
  }
}
