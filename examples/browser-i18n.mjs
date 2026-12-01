// 예제는 중국어를 기본으로 사용하며, 웹 앱에서 지정한 언어와 브라우저 언어를 따릅니다.
function exampleLocale() {
  if (typeof document === 'undefined') return 'zh-CN'
  const requested = new URLSearchParams(globalThis.location?.search || '').get('lang')
  let saved = ''
  try {
    saved = globalThis.localStorage?.getItem('qwen-audio-agent.web-ui-language')
  } catch { /* 로컬 저장소가 차단된 브라우저에서도 예제를 열 수 있습니다. */ }
  const language = requested || saved || globalThis.navigator?.languages?.[0] || globalThis.navigator?.language
  return /^ko(?:[-_]|$)/i.test(language || '') ? 'ko' : 'zh-CN'
}

export function createExampleTranslator(korean) {
  const locale = exampleLocale()
  return function translate(source, ...values) {
    if (typeof source === 'string') {
      return locale === 'ko' && Object.hasOwn(korean, source) ? korean[source] : source
    }
    const key = source.reduce((text, part, i) => text + '{' + (i - 1) + '}' + part)
    const format = locale === 'ko' && Object.hasOwn(korean, key) ? korean[key] : key
    return format.replace(/\{(\d+)\}/g, (match, index) => index < values.length ? String(values[index]) : match)
  }
}

export function localizeExamplePage(translate) {
  document.documentElement.lang = exampleLocale()
  if (document.documentElement.lang !== 'ko') return

  // 정적 HTML만 초기화합니다. 이후에 들어오는 대화, 정책 원문, 고객 데이터는 원문을 유지합니다.
  const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode
    if (node.parentElement?.closest('script, style, textarea')) continue
    const key = node.nodeValue.trim()
    if (key) node.nodeValue = node.nodeValue.replace(key, () => translate(key))
  }
  for (const attribute of ['aria-label', 'placeholder', 'title', 'data-prompt']) {
    for (const element of document.querySelectorAll('[' + attribute + ']')) {
      element.setAttribute(attribute, translate(element.getAttribute(attribute)))
    }
  }
}
