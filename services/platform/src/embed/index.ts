/**
 * Cross-origin `dsh.embed` 2.0 surface.
 *
 * @module @deepseek-ai/dsh-platform-services/embed
 */

export { loadEmbedConfig, parseExactOrigin, type EmbedConfig } from './config.ts'
export { EmbedHost, type EmbedHostEvent, type EmbedHostOptions, type EmbedReady } from './host.ts'
export { renderEmbedShell, type EmbedShellDocument, type EmbedShellMode } from './page.ts'
export {
  EMBED_PROTOCOL,
  EMBED_VERSION,
  EmbedProtocolError,
  EmbedSequence,
  createEnvelope,
  parseEnvelope,
  type EmbedDirection,
  type EmbedEnvelope,
  type EmbedMessageType,
} from './protocol.ts'
