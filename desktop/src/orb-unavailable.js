import { desktopTranslator, effectiveDesktopLanguage, localizeDesktopDocument } from './i18n.mjs'

const language = effectiveDesktopLanguage(new URLSearchParams(location.search).get('lang'), navigator.language)
localizeDesktopDocument(document, desktopTranslator(language), language)

const button = document.querySelector('#open-settings')

function openSettings() {
  window.qwenAudioAgentDesktop.openSettings()
}

button.addEventListener('click', openSettings)
button.addEventListener('keydown', event => {
  if (event.key === 'Enter' || event.key === ' ') openSettings()
})
