/** Shared handoff state and transition rules for usage and top-up destinations. */
import type { AccountDetails } from '@deepseek-ai/dsh-deepseek-account/types'
import type { PlatformDestination } from './platform-pages.ts'

/** Phases a safe external-page handoff can display. */
export type PlatformHandoffPhase =
  | 'loading'
  | 'opened'
  | 'empty'
  | 'blocked'
  | 'failed'
  | 'expired'
  | 'cancelled'
  | 'returned'

/** Carrier showing the destination: a browser tab on Web or the shared native overlay on Desktop. */
export type PlatformHandoffCarrier = 'tab' | 'overlay'

/** State of one active handoff. */
export interface PlatformHandoffState {
  readonly destination: PlatformDestination
  readonly phase: PlatformHandoffPhase
  readonly carrier: PlatformHandoffCarrier
  /** Host-provided destination URL when the account state has supplied one. */
  readonly url: string | undefined
}

/** Outcome of resolving the account snapshot for a new handoff. */
export type PlatformHandoffStart =
  | { readonly kind: 'open'; readonly url: string }
  | { readonly kind: 'empty'; readonly url: string }
  | { readonly kind: 'failed'; readonly url: string | undefined }
  | { readonly kind: 'expired'; readonly url: string | undefined }

/**
 * Decide the initial handoff outcome from the current account snapshot.
 * @param input - sign-in state, Host link, connection state, and whether a balance record exists.
 * @returns the phase to enter before attempting to open the destination.
 */
export function resolvePlatformHandoffStart(input: {
  readonly signedIn: boolean
  readonly streamFailed: boolean
  readonly link: string | undefined
  readonly online: boolean
  readonly emptyBalance: boolean
}): PlatformHandoffStart {
  if (!input.signedIn || input.link === undefined || input.link === '') return { kind: 'expired', url: input.link }
  if (input.streamFailed || !input.online) return { kind: 'failed', url: input.link }
  if (input.emptyBalance) return { kind: 'empty', url: input.link }
  return { kind: 'open', url: input.link }
}

/** Account checks applied while a handoff is already visible. */
export interface PlatformHandoffAccountCheck {
  readonly signedIn: boolean
  readonly linkAvailable: boolean
  readonly streamFailed: boolean
  readonly online: boolean
}

/**
 * Derive the handoff phase after an account snapshot change, or undefined when the current phase stays.
 * @param phase - visible handoff phase.
 * @param check - current account and connectivity facts.
 * @returns the replacement phase, or undefined to keep the current one.
 */
export function platformHandoffAfterAccountChange(
  phase: PlatformHandoffPhase,
  check: PlatformHandoffAccountCheck,
): PlatformHandoffPhase | undefined {
  if (!check.signedIn || !check.linkAvailable) return phase === 'expired' ? undefined : 'expired'
  if ((check.streamFailed || !check.online) && (phase === 'loading' || phase === 'empty')) return 'failed'
  return undefined
}

/**
 * Whether the balance snapshot carries no displayable record.
 * @param balance - account balance query snapshot, absent while loading.
 * @returns true for a failed read or a ready read with no recharge or bonus wallets.
 */
export function hasEmptyBalance(balance: AccountDetails['balance'] | undefined): boolean {
  if (balance === undefined) return false
  if (balance.status === 'failed') return true
  return balance.value.length === 0 && balance.bonusWallets.length === 0
}
