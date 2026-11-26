import { MAX_INPUT_FILE_BYTES, parseDataUrl } from '../../../shared/input-parts.mjs'

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'image/avif'])

export function inputImagePreview(registry, { ownerId, sessionId, ref }) {
  const [part] = registry.resolve({ ownerId, sessionId, refs: [ref] })
  const image = parseDataUrl(part?.url)
  if (!image || !IMAGE_TYPES.has(image.mimeType) || image.mimeType !== part.mime || image.bytes > MAX_INPUT_FILE_BYTES) {
    return null
  }
  return { mime: image.mimeType, bytes: Buffer.from(image.data, 'base64') }
}
