/**
 * `dsh.embed` 2.0 wire types, validation, and per-direction sequence state.
 *
 * The protocol is transport-neutral: PixLab is the trusted parent, DSH is the
 * framed child. Every frame carries a channel id, a unique request id, a
 * monotonically increasing sequence per direction, and a context revision.
 * The child accepts only exact allowlisted parent origins and the parent
 * accepts only the exact iframe `contentWindow`; those transport checks live in
 * the host and shell, while this module owns message semantics.
 *
 * @module @deepseek-ai/dsh-platform-services/embed/protocol
 */

/** Stable protocol discriminator. */
export const EMBED_PROTOCOL = 'dsh.embed'
/** Protocol version for the iframe v2 contract. */
export const EMBED_VERSION = '2.0'

/** Direction a frame travels. */
export type EmbedDirection = 'parent-to-frame' | 'frame-to-parent'

/** Parent-to-frame message types. */
export const PARENT_MESSAGE_TYPES = [
  'HELLO', 'AUTH', 'SET_CONTEXT', 'SET_MODE', 'OPEN_THREAD', 'NEW_CHAT',
  'ATTACH_RESOURCE', 'OPEN_LIBRARY', 'THEME_CHANGED', 'LOGOUT', 'ACK', 'ERROR',
] as const

/** Frame-to-parent message types. */
export const FRAME_MESSAGE_TYPES = [
  'READY', 'AUTH_OK', 'CONTEXT_APPLIED', 'THREAD_CHANGED', 'JOB_PROGRESS',
  'REPORT_READY', 'NAVIGATE', 'SESSION_EXPIRED', 'ACK', 'ERROR',
] as const

/** One known message type. */
export type ParentMessageType = typeof PARENT_MESSAGE_TYPES[number]
/** One known child message type. */
export type FrameMessageType = typeof FRAME_MESSAGE_TYPES[number]
/** Any known message type. */
export type EmbedMessageType = ParentMessageType | FrameMessageType

/** Payload fields required per message type. */
const PAYLOAD_FIELDS: Readonly<Record<EmbedMessageType, readonly string[]>> = {
  HELLO: ['mode', 'theme', 'locale'],
  READY: ['frameNonce'],
  AUTH: ['code', 'frameNonce'],
  AUTH_OK: [],
  SET_CONTEXT: ['contextRef'],
  CONTEXT_APPLIED: ['contextRef'],
  SET_MODE: ['mode'],
  OPEN_THREAD: ['threadRef'],
  THREAD_CHANGED: ['threadRef'],
  NEW_CHAT: ['contextRef'],
  ATTACH_RESOURCE: ['resourceRef'],
  OPEN_LIBRARY: [],
  THEME_CHANGED: ['theme'],
  LOGOUT: [],
  JOB_PROGRESS: ['jobRef', 'stage'],
  REPORT_READY: ['artifactRef', 'threadRef'],
  NAVIGATE: ['routeKey'],
  SESSION_EXPIRED: [],
  ACK: ['replyTo'],
  ERROR: ['replyTo', 'code', 'retryable'],
}

/** Top-level fields every envelope may carry. */
const ENVELOPE_FIELDS = new Set([
  'protocol', 'version', 'type', 'channelId', 'requestId', 'seq', 'revision', 'payload',
])

/** Protocol failure with a stable machine code. */
export class EmbedProtocolError extends Error {
  /**
   * @param code - stable failure code.
   * @param detail - short, non-secret explanation for local diagnostics.
   */
  constructor(readonly code: string, detail = '') {
    super(detail === '' ? code : `${code}: ${detail}`)
    this.name = 'EmbedProtocolError'
  }
}

/** Validated envelope. */
export interface EmbedEnvelope {
  readonly protocol: typeof EMBED_PROTOCOL
  readonly version: typeof EMBED_VERSION
  readonly type: EmbedMessageType
  readonly channelId: string
  readonly requestId: string
  readonly seq: number
  readonly revision: number
  readonly payload: Readonly<Record<string, unknown>>
}

/** Options for parsing one raw frame. */
export interface ParseOptions {
  /** Direction the receiver expects. */
  readonly direction: EmbedDirection
  /** Hard frame cap in UTF-8 bytes. */
  readonly maxBytes: number
  /** Optional exact channel binding. */
  readonly channelId?: string | undefined
}

/**
 * Parse and validate one raw postMessage frame.
 * @param raw - `MessageEvent.data`; only strings are accepted.
 * @param options - direction, byte cap, and optional channel binding.
 * @returns the validated envelope.
 * @throws {EmbedProtocolError} with a stable code on any protocol violation.
 */
export function parseEnvelope(raw: unknown, options: ParseOptions): EmbedEnvelope {
  if (typeof raw !== 'string') throw new EmbedProtocolError('INVALID_MESSAGE', 'frame must be a string')
  if (new TextEncoder().encode(raw).byteLength > options.maxBytes) {
    throw new EmbedProtocolError('OVERSIZE', 'frame exceeds maxMessageBytes')
  }
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new EmbedProtocolError('INVALID_MESSAGE', 'frame is not JSON')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new EmbedProtocolError('INVALID_MESSAGE', 'frame must be an object')
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!ENVELOPE_FIELDS.has(key)) throw new EmbedProtocolError('UNKNOWN_FIELD', key)
  }
  if (record.protocol !== EMBED_PROTOCOL) throw new EmbedProtocolError('INVALID_PROTOCOL')
  if (record.version !== EMBED_VERSION) throw new EmbedProtocolError('UNSUPPORTED_VERSION')
  if (typeof record.type !== 'string' || !isKnownType(record.type)) {
    throw new EmbedProtocolError('UNKNOWN_TYPE')
  }
  const type = record.type
  const allowed = options.direction === 'parent-to-frame' ? PARENT_MESSAGE_TYPES : FRAME_MESSAGE_TYPES
  if (!(allowed as readonly string[]).includes(type)) {
    throw new EmbedProtocolError('WRONG_DIRECTION', type)
  }
  const channelId = requireString(record, 'channelId', 1, 128)
  if (options.channelId !== undefined && channelId !== options.channelId) {
    throw new EmbedProtocolError('WRONG_CHANNEL')
  }
  const requestId = requireString(record, 'requestId', 1, 128)
  const seq = requireInteger(record, 'seq', 1, Number.MAX_SAFE_INTEGER)
  const revision = requireInteger(record, 'revision', 0, Number.MAX_SAFE_INTEGER)
  const payload = requirePayload(type, record.payload)
  return {
    protocol: EMBED_PROTOCOL,
    version: EMBED_VERSION,
    type,
    channelId,
    requestId,
    seq,
    revision,
    payload,
  }
}

/** Per-direction sequence and revision guard. */
export class EmbedSequence {
  private lastSeq = 0
  private revision = 0
  private readonly requestIds = new Set<string>()

  /**
   * Accept one validated envelope in arrival order.
   * @param envelope - validated frame.
   * @returns the envelope when accepted.
   * @throws {EmbedProtocolError} for duplicate, out-of-order, or stale frames.
   */
  accept(envelope: EmbedEnvelope): EmbedEnvelope {
    if (this.requestIds.has(envelope.requestId)) throw new EmbedProtocolError('DUPLICATE_REQUEST')
    if (envelope.seq !== this.lastSeq + 1) throw new EmbedProtocolError('STALE_SEQUENCE')
    if (envelope.revision < this.revision) throw new EmbedProtocolError('STALE_REVISION')
    this.lastSeq = envelope.seq
    this.revision = envelope.revision
    this.requestIds.add(envelope.requestId)
    return envelope
  }

  /** Highest accepted sequence. */
  get sequence(): number {
    return this.lastSeq
  }

  /** Highest accepted revision. */
  get currentRevision(): number {
    return this.revision
  }
}

/** Build one outbound frame. */
export function createEnvelope(input: {
  readonly type: EmbedMessageType
  readonly channelId: string
  readonly requestId: string
  readonly seq: number
  readonly revision: number
  readonly payload?: Readonly<Record<string, unknown>> | undefined
}): EmbedEnvelope {
  return {
    protocol: EMBED_PROTOCOL,
    version: EMBED_VERSION,
    type: input.type,
    channelId: input.channelId,
    requestId: input.requestId,
    seq: input.seq,
    revision: input.revision,
    payload: input.payload ?? {},
  }
}

function isKnownType(value: string): value is EmbedMessageType {
  return (PARENT_MESSAGE_TYPES as readonly string[]).includes(value)
    || (FRAME_MESSAGE_TYPES as readonly string[]).includes(value)
}

function requireString(record: Record<string, unknown>, key: string, min: number, max: number): string {
  const value = record[key]
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    throw new EmbedProtocolError('INVALID_MESSAGE', key)
  }
  return value
}

function requireInteger(record: Record<string, unknown>, key: string, min: number, max: number): number {
  const value = record[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new EmbedProtocolError('INVALID_MESSAGE', key)
  }
  return value
}

function requirePayload(type: EmbedMessageType, raw: unknown): Readonly<Record<string, unknown>> {
  const fields = PAYLOAD_FIELDS[type]
  if (raw === undefined) {
    if (fields.length === 0) return {}
    throw new EmbedProtocolError('INVALID_MESSAGE', `${type} payload is required`)
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new EmbedProtocolError('INVALID_MESSAGE', `${type} payload must be an object`)
  }
  const payload = raw as Record<string, unknown>
  for (const key of Object.keys(payload)) {
    if (!fields.includes(key)) throw new EmbedProtocolError('UNKNOWN_FIELD', `${type}.${key}`)
  }
  for (const field of fields) {
    if (!(field in payload)) throw new EmbedProtocolError('INVALID_MESSAGE', `${type}.${field}`)
  }
  if (type === 'ERROR') {
    if (typeof payload.retryable !== 'boolean') throw new EmbedProtocolError('INVALID_MESSAGE', 'ERROR.retryable')
    requirePayloadString(payload, 'replyTo', 1, 128)
    requirePayloadString(payload, 'code', 1, 64)
  } else {
    for (const field of fields) requirePayloadString(payload, field, 1, 512)
  }
  return payload
}

function requirePayloadString(payload: Record<string, unknown>, key: string, min: number, max: number): void {
  const value = payload[key]
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    throw new EmbedProtocolError('INVALID_MESSAGE', key)
  }
}
