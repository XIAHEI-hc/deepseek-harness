/**
 * Media-type detection and safe preview policy for the asset space.
 *
 * The browser never decides whether content is rendered. A fixed allowlist maps
 * a conservative set of text and image types to inline rendering; every other
 * type, including HTML, SVG, PDF, and unknown binaries, is served as an
 * attachment with `X-Content-Type-Options: nosniff`.
 *
 * @module @deepseek-ai/dsh-platform-services/space/mime
 */

/** One detected media type. */
export interface DetectedType {
  readonly mime: string
  readonly inline: boolean
}

/** Extension map for the types the space records. */
const EXTENSION_TYPES: Readonly<Record<string, string>> = {
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  pdf: 'application/pdf',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

/** Types whose bytes are rendered as an image without active content. */
const INLINE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'])

/** Types whose bytes are shown as escaped text. */
const INLINE_TEXT = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/json'])

/**
 * Detect a media type from a user file name.
 * @param name - user-visible file name.
 * @returns the detected type; unknown extensions become `application/octet-stream`.
 */
export function detectType(name: string): DetectedType {
  const extension = /\.([A-Za-z0-9]+)$/.exec(name.trim())?.[1]?.toLowerCase() ?? ''
  const mime = EXTENSION_TYPES[extension] ?? 'application/octet-stream'
  return { mime, inline: false }
}

/**
 * Decide whether one recorded type may render inline.
 * @param mime - recorded media type.
 * @param inlineEnabled - deployment switch for inline preview.
 * @returns true only for the fixed text and image allowlist.
 */
export function mayRenderInline(mime: string, inlineEnabled: boolean): boolean {
  if (!inlineEnabled) return false
  return INLINE_IMAGES.has(mime) || INLINE_TEXT.has(mime)
}

/**
 * Build a safe attachment disposition for one downloaded file.
 * @param name - user-visible file name.
 * @returns an RFC 6266 header value with an ASCII fallback and UTF-8 name.
 */
export function attachmentDisposition(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  const encoded = encodeURIComponent(name).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

/**
 * Build the stable ETag of one immutable version.
 * @param sha256 - content digest.
 * @returns the quoted strong validator.
 */
export function versionEtag(sha256: string): string {
  return `"${sha256}"`
}
