import { english } from './i18n-en.js'
import { korean } from './i18n-ko.js'

let runtimeLanguage = ''
let tabPreference
const preferenceKey = 'qwen-audio-agent.web-ui-language'

function normalizeLanguage(language) {
  if (/^zh(?:[-_]|$)/i.test(language)) return 'zh-CN'
  if (/^ko(?:[-_]|$)/i.test(language)) return 'ko'
  return 'en'
}

export function setRuntimeLanguage(language = '') {
  runtimeLanguage = String(language || '').trim()
  syncDocumentLanguage()
}

export function syncDocumentLanguage() {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = currentLanguage()
  }
}

export function webLanguagePreference() {
  const requested = new URLSearchParams(globalThis.location?.search || '').get('lang')
  if (requested) return normalizeLanguage(requested)
  if (tabPreference !== undefined) return tabPreference
  try {
    return globalThis.localStorage?.getItem(preferenceKey) || ''
  } catch { return '' }
}

export function setWebLanguagePreference(language) {
  tabPreference = language ? normalizeLanguage(language) : ''
  const url = new URL(globalThis.location.href)
  if (url.searchParams.has('lang')) {
    if (tabPreference) url.searchParams.set('lang', tabPreference)
    else url.searchParams.delete('lang')
    globalThis.history.replaceState(globalThis.history.state, '', url)
  }
  try {
    if (tabPreference) globalThis.localStorage.setItem(preferenceKey, tabPreference)
    else globalThis.localStorage.removeItem(preferenceKey)
  } catch { /* The choice still applies to this tab when storage is unavailable. */ }
  syncDocumentLanguage()
  globalThis.window?.dispatchEvent(new Event('qwaudio:languagechange'))
}

export function currentLanguage() {
  return normalizeLanguage(runtimeLanguage || webLanguagePreference()
    || globalThis.navigator?.languages?.[0] || globalThis.navigator?.language || 'zh-CN')
}

export function t(zh, params) {
  const language = currentLanguage()
  const dictionary = language === 'ko' ? korean : english
  const text = language === 'zh-CN' || !Object.hasOwn(dictionary, zh) ? zh : dictionary[zh]
  if (!params) return text
  return text.replace(/\{(\w+)\}/g, (match, key) => (
    key in params ? String(params[key]) : match
  ))
}

syncDocumentLanguage()
