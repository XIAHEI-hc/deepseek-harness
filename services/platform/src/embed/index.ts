/**
 * Cross-origin `dsh.embed` 2.0 surface.
 *
 * @module @deepseek-ai/dsh-platform-services/embed
 */

export { createEmbedControl, type EmbedControlAudit, type EmbedControlHandle } from './control.ts'
export { loadEmbedConfig, parseExactOrigin, type EmbedConfig } from './config.ts'
export { EmbedHost, type EmbedHostEvent, type EmbedHostOptions, type EmbedReady } from './host.ts'
export { renderEmbedShell, type EmbedShellDocument, type EmbedShellMode } from './page.ts'
export {
  assertContainerIsolation,
  authorizeEmbedTool,
  EmbedThreadRegistry,
  IsolationError,
  safeWorkspacePath,
  validateSnapshot,
  type ContainerIsolationPolicy,
  type EmbedCapability,
  type EmbedTool,
  type IsolationFailure,
  type JobRecord,
  type ThreadBinding,
} from './isolation.ts'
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
export {
  EmbedRuntime,
  createEmbedRuntime,
  type EmbedGrantRequest,
  type EmbedRedeemFailure,
  type EmbedRedeemResult,
  type EmbedSessionView,
  type IssuedEmbedGrant,
  type RedeemedEmbedSession,
} from './runtime.ts'
