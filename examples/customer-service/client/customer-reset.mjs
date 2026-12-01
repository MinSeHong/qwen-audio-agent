import { randomUUID } from 'node:crypto'

// 단일 통화 데모의 조정 진입점: 이전 작업을 취소하고, 비즈니스를 재설정하며, 마지막으로 대화 ID를 전환합니다. 이력 파일을 삭제하지도 않고, 프로세스가 고정된
// MCP 비즈니스 sessionId도 변경하지 않습니다.
export async function resetCustomer({ gatewayOrigin, serviceOrigin, agentOrigin,
  headers = {}, sessionId, conversationId, mode, fetchImpl = fetch }) {
  if (!['reset', 'new-customer'].includes(mode) || !conversationId) {
    throw new Error('Invalid customer reset request')
  }
  const call = async (origin, path, options = {}) => {
    const response = await fetchImpl(new URL(path, origin), {
      ...options, signal: AbortSignal.timeout(8_000),
    })
    if (!response.ok) throw new Error(`Customer cleanup failed (${response.status})`)
    return response.json()
  }
  const tasks = await call(gatewayOrigin,
    `/api/tasks?active=true&sessionId=${encodeURIComponent(conversationId)}`, { headers })
  if (!Array.isArray(tasks.tasks)) throw new Error('Invalid task cleanup response')
  for (const task of tasks.tasks) {
    await call(gatewayOrigin, `/api/tasks/${encodeURIComponent(task.id)}`, { method: 'DELETE', headers })
  }
  await call(agentOrigin, '/api/customer-service/reset', { method: 'POST' })
  const result = await call(serviceOrigin,
    `/api/service/${mode}?sessionId=${encodeURIComponent(sessionId)}`, { method: 'POST' })
  return { ...result, conversationRetained: false, conversationId: `customer-${randomUUID()}` }
}
