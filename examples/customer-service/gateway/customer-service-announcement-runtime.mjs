// 고객 상담의 처리 결과를 음성 안내로 변환하는 어댑터.
//
// 실행 결과 확인서는 고객 상담 에이전트의 업무 프로토콜에 속한다. 여기서 읽고 안내 문구로 변환해 범용 게이트웨이의 Task 프로토콜이나
// AnnouncementManager에 상담용 artifact/schema 의존성이 생기지 않게 한다.
import {
  AnnouncementManager,
} from '../../../server/src/voice/announcement/announcement-manager.mjs'
import {
  ProgressAnnouncementManager,
} from '../../../server/src/voice/announcement/progress-announcement-manager.mjs'

export const EXECUTION_RECEIPT_SCHEMA =
  'qwen-audio-agent/customer-service-execution-receipt@1'

export function executionReceiptFromArtifacts(artifacts = []) {
  for (const artifact of artifacts) {
    if (artifact?.artifactId !== 'customer-service-execution-receipt') continue
    for (const part of artifact.parts || []) {
      if (part?.data?.schema === EXECUTION_RECEIPT_SCHEMA) return part.data
    }
  }
  return null
}

function mustUseReceiptOnly(receipt) {
  return Boolean(receipt && (
    Number(receipt.committedCount) > 0
    || ['partial', 'failed', 'cancelled', 'declined'].includes(receipt.outcome)
  ))
}

function receiptPresentation(receipt) {
  return [
    '<customer_service_execution_receipt>',
    'source=runtime_verified',
    `receipt=${JSON.stringify(receipt)}`,
    '请仅根据此回执自然告知客户：只有 committedOperations 中列出的操作可以说已经完成。',
    'no_change、declined、cancelled、failed、partial 都不能说成全部完成。',
    '状态、金额、编号、时效和连带影响只可使用 committedOperations 的 result/summary 明确事实；不要补充通知、费用、权益或截止时间。',
    'initiated、pending、processing、已发起、处理中或待入账不等于到账、已结清或已入账；只有回执给出等价终态才能这样说。',
    '</customer_service_execution_receipt>',
  ].join('\n')
}

function projectTask(task, field) {
  const receipt = executionReceiptFromArtifacts(task.artifacts)
  if (!mustUseReceiptOnly(receipt)) return task
  return {
    ...task,
    // 백엔드 모델이 생성한 `result`/`error`와 원래의 `objective` 모두 이제 고객 사실로 간주되지 않습니다.
    objective: '',
    [field]: receiptPresentation(receipt),
  }
}

export class CustomerServiceAnnouncementManager extends AnnouncementManager {
  completed(task) {
    super.completed(projectTask(task, 'result'))
  }

  failed(task) {
    super.failed(projectTask(task, 'error'))
  }
}

export function createCustomerServiceTaskAnnouncementRuntime({
  resultOptions,
  progressOptions,
} = {}) {
  return {
    results: new CustomerServiceAnnouncementManager(resultOptions || {}),
    progress: new ProgressAnnouncementManager(progressOptions),
  }
}
