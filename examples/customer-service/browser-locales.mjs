import { readFileSync } from 'node:fs'

export function serveBrowserLocale(request, response, url, pageModuleUrl) {
  if (request.method !== 'GET') return false
  const asset = url.pathname === '/browser-i18n.mjs'
    ? new URL('../browser-i18n.mjs', import.meta.url)
    : url.pathname === '/ko.mjs' ? new URL('./ko.mjs', pageModuleUrl) : null
  if (!asset) return false
  try {
    const source = readFileSync(asset)
    response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' })
    response.end(source)
  } catch {
    response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
    response.end('Could not load example translations')
  }
  return true
}
