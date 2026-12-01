import { t } from './i18n.js'

const gatewayErrorPrefixes = new Set(['实时语音连接恢复失败', '暂时无法处理权限回答', '休眠没有完成'])

export function gatewayErrorLabel(error) {
  if (typeof error !== 'string') return error
  const separator = error.indexOf('：')
  const prefix = error.slice(0, separator)
  if (separator !== -1 && gatewayErrorPrefixes.has(prefix)) {
    return t(`${prefix}：{detail}`, { detail: t(error.slice(separator + 1)) })
  }
  return t(error)
}

export function activityLabel(activity) {
  if (typeof activity === 'string') return gatewayErrorLabel(activity)
  const params = Object.fromEntries(Object.entries(activity.params).map(([key, value]) => [
    key, gatewayErrorLabel(value),
  ]))
  return t(activity.key, params)
}

export function resultLabel(message) {
  const title = String(message?.title || '').trim()
  return title || t('执行结果')
}
