/**
 * Explicit opt-in configuration for the cross-origin PixLab embed.
 *
 * Embedding is disabled by default. When enabled, every parent origin is an
 * exact origin (`scheme://host[:port]`); wildcards, paths, credentials, and
 * opaque `null` origins are refused. The shell route still carries no user
 * data; authorization is a later phase.
 *
 * @module @deepseek-ai/dsh-platform-services/embed/config
 */

/** Configuration for the cross-origin embed shell. */
export interface EmbedConfig {
  /** Whether `/embed/workspace` and `/embed/assistant` are served at all. */
  readonly enabled: boolean
  /** Stable instance id bound into every grant and audit record. */
  readonly instanceId: string
  /** Issuer id used by the private grant exchange. */
  readonly issuer: string
  /** Exact parent origins allowed by CSP `frame-ancestors` and message checks. */
  readonly parentOrigins: readonly string[]
  /** Hard cap for one browser protocol frame, in UTF-8 bytes. */
  readonly maxMessageBytes: number
  /** Time allowed from HELLO to READY before the shell reports a timeout. */
  readonly handshakeTimeoutMs: number
  /** Time allowed for the inner native page to report UI readiness before the shell offers retry. */
  readonly innerReadyTimeoutMs: number
  /** Delay after inner readiness before an old host with no navigation command gets the default new chat. */
  readonly defaultActionDelayMs: number
  /** Private control listener host; must not be a public gateway bind. */
  readonly controlHost: string
  /** Private control listener port. */
  readonly controlPort: number
  /** Shared service secret accepted from PixLab's private control client. */
  readonly controlSecret: string
  /** One-time grant lifetime in milliseconds. */
  readonly grantTtlMs: number
  /** Bound embed session lifetime in milliseconds. */
  readonly sessionTtlMs: number
  /** Host-only cookie carrying the bound embed session. */
  readonly sessionCookieName: string
}

/** Resolve and validate embed configuration from the process environment. */
export function loadEmbedConfig(
  env: NodeJS.ProcessEnv,
  options: { readonly production: boolean },
): EmbedConfig {
  const enabled = readBoolean(env, 'DSH_EMBED_ENABLED', false)
  const instanceId = readString(env, 'DSH_EMBED_INSTANCE_ID', '')
  const issuer = readString(env, 'DSH_EMBED_ISSUER', 'dsh-gateway')
  const rawOrigins = readString(env, 'DSH_EMBED_PARENT_ORIGINS', '')
  const parentOrigins = rawOrigins === ''
    ? []
    : rawOrigins.split(',').map((item) => item.trim()).filter((item) => item !== '')
  const maxMessageBytes = readInteger(env, 'DSH_EMBED_MAX_MESSAGE_BYTES', 16 * 1024)
  const handshakeTimeoutMs = readInteger(env, 'DSH_EMBED_HANDSHAKE_TIMEOUT_MS', 10_000)
  const innerReadyTimeoutMs = readInteger(env, 'DSH_EMBED_INNER_TIMEOUT_MS', 15_000)
  const defaultActionDelayMs = readInteger(env, 'DSH_EMBED_DEFAULT_ACTION_DELAY_MS', 800)
  const controlHost = readString(env, 'DSH_EMBED_CONTROL_HOST', '127.0.0.1')
  const controlPort = readInteger(env, 'DSH_EMBED_CONTROL_PORT', 8091)
  const controlSecret = readString(env, 'DSH_EMBED_CONTROL_SECRET', '')
  const grantTtlMs = readInteger(env, 'DSH_EMBED_GRANT_TTL_MS', 30_000)
  const sessionTtlMs = readInteger(env, 'DSH_EMBED_SESSION_TTL_MS', 8 * 60 * 60 * 1000)
  const sessionCookieName = readString(env, 'DSH_EMBED_SESSION_COOKIE_NAME', 'dsh_embed_session')
  if (enabled) {
    if (instanceId === '') throw new Error('DSH_EMBED_INSTANCE_ID is required when DSH_EMBED_ENABLED=true')
    if (issuer === '') throw new Error('DSH_EMBED_ISSUER must not be empty')
    if (parentOrigins.length === 0) {
      throw new Error('DSH_EMBED_PARENT_ORIGINS must list at least one exact origin when embedding is enabled')
    }
    for (const origin of parentOrigins) {
      const parsed = parseExactOrigin(origin)
      if (parsed === undefined) throw new Error(`DSH_EMBED_PARENT_ORIGINS contains an invalid origin: ${JSON.stringify(origin)}`)
      if (options.production && parsed.protocol !== 'https:') {
        throw new Error(`DSH_EMBED_PARENT_ORIGINS must use https in production: ${origin}`)
      }
    }
    if (maxMessageBytes < 1024 || maxMessageBytes > 256 * 1024) {
      throw new Error('DSH_EMBED_MAX_MESSAGE_BYTES must be between 1024 and 262144')
    }
    if (handshakeTimeoutMs < 1000 || handshakeTimeoutMs > 120_000) {
      throw new Error('DSH_EMBED_HANDSHAKE_TIMEOUT_MS must be between 1000 and 120000')
    }
    if (innerReadyTimeoutMs < 1000 || innerReadyTimeoutMs > 120_000) {
      throw new Error('DSH_EMBED_INNER_TIMEOUT_MS must be between 1000 and 120000')
    }
    if (defaultActionDelayMs < 0 || defaultActionDelayMs > 60_000) {
      throw new Error('DSH_EMBED_DEFAULT_ACTION_DELAY_MS must be between 0 and 60000')
    }
    if (controlSecret.length < 32) {
      throw new Error('DSH_EMBED_CONTROL_SECRET (>=32 characters) is required when embedding is enabled')
    }
    if (!Number.isInteger(controlPort) || controlPort < 1 || controlPort > 65535) {
      throw new Error('DSH_EMBED_CONTROL_PORT must be a TCP port')
    }
    if (grantTtlMs < 5_000 || grantTtlMs > 300_000) {
      throw new Error('DSH_EMBED_GRANT_TTL_MS must be between 5000 and 300000')
    }
    if (sessionTtlMs < 60_000 || sessionTtlMs > 24 * 60 * 60 * 1000) {
      throw new Error('DSH_EMBED_SESSION_TTL_MS must be between 60000 and 86400000')
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(sessionCookieName)) {
      throw new Error('DSH_EMBED_SESSION_COOKIE_NAME must be a safe cookie name')
    }
  }
  return {
    enabled, instanceId, issuer, parentOrigins, maxMessageBytes, handshakeTimeoutMs,
    innerReadyTimeoutMs, defaultActionDelayMs,
    controlHost, controlPort, controlSecret, grantTtlMs, sessionTtlMs, sessionCookieName,
  }
}

/**
 * Parse an exact origin with no path, query, fragment, credentials, or wildcard.
 * @param value - candidate origin serialization.
 * @returns the parsed URL, or undefined when the value is not an exact origin.
 */
export function parseExactOrigin(value: string): URL | undefined {
  if (value === '' || value === 'null' || value.includes('*')) return undefined
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return undefined
  }
  if (parsed.origin === 'null') return undefined
  if (parsed.username !== '' || parsed.password !== '') return undefined
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return undefined
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  return parsed
}

function readString(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const value = env[name]
  return value === undefined ? fallback : value.trim()
}

function readBoolean(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const value = env[name]
  if (value === undefined || value === '') return fallback
  if (value === 'true' || value === '1') return true
  if (value === 'false' || value === '0') return false
  throw new Error(`${name} must be true or false`)
}

function readInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = env[name]
  if (value === undefined || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed)) throw new Error(`${name} must be an integer`)
  return parsed
}
