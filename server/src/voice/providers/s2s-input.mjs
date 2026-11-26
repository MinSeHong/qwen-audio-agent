import { frontendInputProjection, inputFileParts, parseDataUrl } from '../../../../shared/input-parts.mjs'

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])

export function projectS2sInput(parts, options = {}, { visionEnabled = false } = {}) {
  if (!visionEnabled) return null
  const images = inputFileParts(parts).flatMap(part => {
    const data = parseDataUrl(part.url)
    // Inline uploads only: do not let the upstream model server fetch URLs.
    if (!data || !IMAGE_TYPES.has(data.mimeType) || data.mimeType !== part.mime) return []
    return [{ type: 'input_image', image_url: part.url }]
  })
  if (!images.length) return null
  return {
    conversationItem: {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: frontendInputProjection(parts, options) },
        ...images,
      ],
    },
  }
}
