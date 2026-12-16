/** Account settings renders safe Host state and explicit login actions. */
import { Big } from 'big.js'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from 'react'
import {
  Button, focusWithoutRing, IconCheckOutlineRegular, IconLoadingOutlineRegular, IconRightUpOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AccountDetails, AccountView, SignInAttemptId, SignInAttemptView } from '@deepseek-ai/dsh-deepseek-account/types'
import type { PropsRuntime, PropsLocale, InjectFace, HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PlatformDestination, PlatformPage, PlatformPages } from './platform-pages.ts'
import {
  hasEmptyBalance, platformHandoffAfterAccountChange, resolvePlatformHandoffStart,
  type PlatformHandoffPhase, type PlatformHandoffState,
} from './platform-handoff.ts'
import { formatBalance } from './formatBalance.ts'
import { AccountAvatar } from './AccountAvatar.tsx'
import type { AccountAvatarSnapshot } from './account-avatar.ts'
import { authorizeUrlWithTheme } from './authorize-url.ts'
import css from './AccountSection.module.css'

/** Safe account snapshot shared by the settings page and launcher. */
export interface AccountSnapshot {
  /** Latest Host state, absent until the stream responds. */
  view: AccountView | undefined
  /** Sanitized profile and balance query outcomes, absent while loading. */
  details: Partial<AccountDetails> | undefined
  /** Shared picture load; absent until a profile supplies a picture or after sign-out. */
  avatar: AccountAvatarSnapshot | undefined
  /** Whether the state stream failed. */
  failed: boolean
  /** Explicitly opened account dialog outside onboarding. */
  loginVisible?: boolean
  /** Latest explicit start request failed before a Host state was available. */
  loginFailed?: boolean
  /** Model credential onboarding owns the login dialog and delays account notifications while mounted. */
  onboarding?: boolean
  /** Desktop introduction covers the workspace during loading, saving, and exit animation.
   * True on Desktop until shell.overlay reports visibility, false in browsers; Desktop layouts must render that slot.
   */
  desktopOnboardingVisible?: boolean
}

/** Host operations injected into the Cordis-free account component. */
export interface AccountSectionInjected {
  /** @param snapshot - picture attempt whose rendered image failed; superseded attempts are ignored. */
  avatarFailed: (snapshot: AccountAvatarSnapshot) => void
  /** Subscribe to live credential-expiry notifications.
   * @param listener - callback after the current credential is removed.
   * @returns listener cleanup.
   */
  subscribeSessionExpired?: (listener: () => void) => () => void
  /** Subscribe to live model sign-in guidance; the returned function removes the listener.
   * @param listener - callback for one rejected account-model request.
   * @returns listener cleanup.
   */
  subscribeModelSignInRequired?: (listener: () => void) => () => void
  /** Desktop-only: show one page in the account feature's shared native host; absent in ordinary browsers. */
  openPlatformPage?: PlatformPages['open']

  /** Account stream owned by the Host, observed through a framework hook. */
  hooks: {
    account: HostObservable<AccountSnapshot>
  }
  /**
   * Retry a failed avatar, read the profile and balances, and notify account refresh extensions. The Settings launcher
   * calls it on each entry, and a page opener on return from top-up.
   * @returns after the account queries settle; image loading completes independently.
   */
  refreshAccount: () => Promise<void>
  /** Open the external support questionnaire with the account, build and environment sampled by this click. */
  contactUs: () => void
  /** Open or dismiss the login dialog. */
  showLogin: (visible: boolean) => void
  /** Claim dialog ownership for the onboarding step. */
  setOnboarding: (active: boolean) => void
  /** @returns after the login attempt is created. */
  start: () => Promise<void>
  /** @param id - attempt to cancel. @returns after cancellation or an already-admitted commit. */
  cancel: (id: SignInAttemptId) => Promise<void>
  /** @returns whether a running task currently uses the account token. */
  hasRunningAccountTasks: () => Promise<boolean>
  /** @returns after local account credentials are removed. */
  signOut: () => Promise<void>
}
/** Composed account section props. */
export type AccountSectionProps =
  PropsRuntime<'settings.section'> & PropsLocale<'settings.account'> & InjectFace<AccountSectionInjected>
/** The running sign-in attempt's actions: the authorization link and its Cancel. */
function AttemptActions({ attempt, busy, colorScheme, t, run, cancel }: {
  readonly attempt: SignInAttemptView
  readonly busy: boolean
  readonly colorScheme: 'light' | 'dark'
  readonly t: AccountSectionProps['t']
  readonly run: (action: () => Promise<void>) => Promise<void>
  readonly cancel: AccountSectionInjected['cancel']
}) {
  const cancelAttempt = useCallback((): void => { void run(() => cancel(attempt.id)) }, [attempt.id, cancel, run])
  return <div className={css.actions}>
    {attempt.authorizeUrl && <a className={css.linkButton} href={authorizeUrlWithTheme(attempt.authorizeUrl, colorScheme)}
      target="_blank" rel="noreferrer">
      {t('open')}
    </a>}
    <Button variant="outline" disabled={busy || attempt.phase === 'committing'} onClick={cancelAttempt}>{t('cancel')}</Button>
  </div>
}

type HandoffCopy = {
  readonly title: string
  readonly body: string
  readonly state: string
  readonly tone: 'neutral' | 'warning' | 'error'
}

/** Browsers without a Clipboard API lack the property at runtime even though the DOM types declare it. */
function clipboardApi(): Clipboard | undefined {
  const candidate: { readonly clipboard?: Clipboard } = navigator
  return candidate.clipboard
}

/** Copy and state-box tone for one handoff phase. */
function handoffCopy(
  handoff: PlatformHandoffState, t: AccountSectionProps['t'],
): HandoffCopy {
  const destinationKey = handoff.destination === 'usage' ? 'handoffUsageTitle' : 'handoffTopUpTitle'
  const copies: Record<PlatformHandoffPhase, HandoffCopy> = {
    loading: { title: t('handoffPreparingTitle'), body: t('handoffPreparingBody'), state: t('handoffPreparingState'), tone: 'neutral' },
    opened: { title: t(destinationKey), body: t('handoffRedirectBody'), state: t('handoffOpenedStateTab'), tone: 'neutral' },
    empty: { title: t('handoffEmptyTitle'), body: t('handoffEmptyBody'), state: t('handoffEmptyState'), tone: 'neutral' },
    blocked: { title: t('handoffBlockedTitle'), body: t('handoffBlockedBody'), state: t('handoffBlockedState'), tone: 'warning' },
    failed: { title: t('handoffFailedTitle'), body: t('handoffFailedBody'), state: t('handoffFailedState'), tone: 'error' },
    expired: { title: t('handoffExpiredTitle'), body: t('handoffExpiredBody'), state: t('handoffExpiredState'), tone: 'error' },
    cancelled: { title: t('handoffCancelledTitle'), body: t('handoffCancelledBody'), state: t('handoffCancelledState'), tone: 'neutral' },
    returned: {
      title: t('handoffReturnedTitle'),
      body: t(handoff.destination === 'top-up' ? 'handoffReturnedBodyTopUp' : 'handoffReturnedBodyUsage'),
      state: t('handoffReturnedState'),
      tone: 'neutral',
    },
  }
  return copies[handoff.phase]
}

type HandoffCardProps = {
  readonly handoff: PlatformHandoffState
  readonly t: AccountSectionProps['t']
  readonly headingRef: RefObject<HTMLHeadingElement | null>
  readonly copyState: 'copied' | 'failed' | null
  readonly busy: boolean
  readonly requiresSignIn: boolean
  readonly onBack: () => void
  readonly onCancel: () => void
  readonly onOpen: () => void
  readonly onCopyLink: () => void
  readonly onSignInAgain: () => void
}

/** One step state for the three-step handoff progress indicator. */
function handoffStepState(phase: PlatformHandoffPhase, index: number): 'done' | 'current' | 'pending' {
  if (phase === 'opened' || phase === 'returned') return 'done'
  if (index === 0) return 'done'
  if (index === 1) return 'current'
  return 'pending'
}

/** ChatGPT-style transition card shared by usage and top-up handoffs. */
function HandoffCard({
  handoff, t, headingRef, copyState, busy, requiresSignIn, onBack, onCancel, onOpen, onCopyLink, onSignInAgain,
}: HandoffCardProps) {
  const copy = handoffCopy(handoff, t)
  const stepKeys = ['handoffStepRequest', 'handoffStepConnect', 'handoffStepOpen'] as const
  const cancellable = handoff.phase === 'loading'
  const canSignInAgain = handoff.phase === 'expired' && requiresSignIn
  const primaryLabel = (() => {
    if (handoff.phase === 'loading') return t('handoffOpen')
    if (handoff.phase === 'empty') return t('handoffOpen')
    if (canSignInAgain) return t('handoffSignInAgain')
    return t('handoffReopen')
  })()
  const primaryDisabled = handoff.phase === 'loading'
    || (canSignInAgain ? busy : handoff.url === undefined)
  const onPrimary = canSignInAgain ? onSignInAgain : onOpen
  const copyLabel = (() => {
    if (copyState === 'copied') return t('handoffPageLinkCopied')
    if (copyState === 'failed') return t('copyFailed')
    return t('handoffCopyPageLink')
  })()
  return <div className={css.handoffCard} data-handoff-phase={handoff.phase} data-handoff-destination={handoff.destination}>
    <div className={css.handoffLogo} aria-hidden="true">
      {handoff.phase === 'loading'
        ? <IconLoadingOutlineRegular size={20} className={css.handoffSpinner} />
        : <IconRightUpOutlineRegular size={20} />}
    </div>
    <h2 ref={headingRef} tabIndex={-1} className={css.handoffTitle}>{copy.title}</h2>
    <p className={css.handoffBody}>{copy.body}</p>
    <ol className={css.handoffSteps} aria-label={t('handoffStepsLabel')}>
      {stepKeys.map((key, index) => {
        const state = handoffStepState(handoff.phase, index)
        return <li key={key} className={`${css.handoffStep} ${css[state]}`} data-state={state}
          aria-current={state === 'current' ? 'step' : undefined}>
          {index < stepKeys.length - 1 && <span className={css.stepConnector} aria-hidden="true" />}
          <i className={css.handoffStepMark} aria-hidden="true">
            {state === 'done' ? <IconCheckOutlineRegular size={12} /> : index + 1}
          </i>
          <span className={css.handoffStepLabel}>{t(key)}</span>
        </li>
      })}
    </ol>
    <div className={`${css.handoffState}${copy.tone === 'warning' ? ` ${css.handoffStateWarn}` : ''}${copy.tone === 'error' ? ` ${css.handoffStateError}` : ''}`}
      role={copy.tone === 'error' ? 'alert' : 'status'}>
      <span className={css.routePill}>{t('handoffRoute')}</span>
      <span className={css.handoffStateText}>{copy.state}</span>
    </div>
    <div className={css.handoffActions}>
      <Button variant="outline" className={css.handoffAction} onClick={cancellable ? onCancel : onBack}>
        {t(cancellable ? 'handoffCancel' : 'handoffBack')}
      </Button>
      {handoff.phase === 'blocked' && <Button variant="outline" className={css.handoffAction}
        disabled={handoff.url === undefined} onClick={onCopyLink}>{copyLabel}</Button>}
      <Button variant="primary" className={css.handoffAction} disabled={primaryDisabled} onClick={onPrimary}>
        {primaryLabel}
      </Button>
    </div>
    <p className={css.handoffTiny}>{t('handoffTiny')}</p>
  </div>
}

/** @param props - localized actions, account subscription, and the shared Platform page channel. @returns account settings UI. */
export function AccountSection({
  t, useAccount, useTheme, start, cancel, openPlatformPage, avatarFailed, refreshAccount, subscribeSessionExpired,
}: AccountSectionProps) {
  const { view: state, details, avatar, failed: streamFailed } = useAccount(value => value)
  const colorScheme = useTheme(snapshot => snapshot.active.colorScheme)
  // The shared host owns the native view; this page holds only its own request,
  // and only while it is the latest owner.
  const releasePage = useRef<(() => void) | undefined>(undefined)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [handoff, setHandoff] = useState<PlatformHandoffState | null>(null)
  const [sessionInvalidated, setSessionInvalidated] = useState(false)
  const [copyState, setCopyState] = useState<'copied' | 'failed' | null>(null)
  const sectionRef = useRef<HTMLElement>(null)
  const cardHeadingRef = useRef<HTMLHeadingElement>(null)
  const pendingTabRef = useRef<{ win: Window; destination: PlatformDestination; url: string } | null>(null)
  const restoredDestinationRef = useRef<PlatformDestination | null>(null)
  const refreshedRef = useRef(false)
  const explicitOpenRef = useRef(false)
  const hadHandoffRef = useRef(false)
  const previousSignedInRef = useRef(false)
  const copyTimerRef = useRef<number | undefined>(undefined)
  const profile = details?.profile?.status === 'ready' ? details.profile.value : undefined
  const wallets = details?.balance?.status === 'ready' ? details.balance.value : undefined
  const bonusWallets = details?.balance?.status === 'ready'
    ? details.balance.bonusWallets.filter(wallet => new Big(wallet.balance).gt(0)) : []
  const showBonusRow = details?.balance?.status !== 'ready' || bonusWallets.length > 0
  const attempt = state?.attempt
  const active = attempt !== null && attempt !== undefined
    && ['initializing', 'waiting-browser', 'exchanging', 'committing'].includes(attempt.phase)
  const signedIn = state?.status === 'credential-stored'
  const latest = useRef({
    signedIn: false, streamFailed: false,
    usageUrl: undefined as string | undefined, topUpUrl: undefined as string | undefined, emptyBalance: false,
  })
  latest.current = {
    signedIn, streamFailed,
    usageUrl: state?.links.usageUrl,
    topUpUrl: state?.links.topUpUrl,
    emptyBalance: hasEmptyBalance(details?.balance),
  }
  useEffect(() => () => {
    releasePage.current?.()
    releasePage.current = undefined
  }, [])
  useEffect(() => {
    if (signedIn) return
    releasePage.current?.()
    releasePage.current = undefined
  }, [signedIn])
  const showPage = useCallback((open: PlatformPages['open'], page: PlatformPage, afterReturn?: () => void) => {
    releasePage.current?.()
    releasePage.current = open(page, () => {
      releasePage.current = undefined
      afterReturn?.()
    })
  }, [])
  const closePendingTab = useCallback((): void => {
    const pending = pendingTabRef.current
    pendingTabRef.current = null
    if (pending === null) return
    try { pending.win.close() } catch (_error) {
      // The preopened tab may already be closed by the browser.
    }
  }, [])
  useEffect(() => () => { closePendingTab() }, [closePendingTab])
  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
  }, [])
  const run = useCallback(async (action: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setFailed(false)
    try { await action() } catch { setFailed(true) } finally { setBusy(false) }
  }, [])
  const openSignIn = useCallback((): void => { void run(start) }, [run, start])
  const refreshTopUpOnce = useCallback((): void => {
    if (refreshedRef.current) return
    refreshedRef.current = true
    void refreshAccount().catch((_error: unknown) => {
      // refreshAccount reports per-field failures through the account snapshot.
    })
  }, [refreshAccount])
  const beginTabAttempt = useCallback((destination: PlatformDestination, url: string): void => {
    let tab: Window | null = null
    try { tab = window.open('about:blank', '_blank') } catch (_error) {
      tab = null
    }
    if (tab === null) {
      pendingTabRef.current = null
    } else {
      try { tab.opener = null } catch (_error) {
        // Removing the opener on about:blank is best effort.
      }
      pendingTabRef.current = { win: tab, destination, url }
    }
    refreshedRef.current = false
    explicitOpenRef.current = false
    setSessionInvalidated(false)
    setCopyState(null)
    setHandoff({ destination, phase: 'loading', carrier: 'tab', url })
  }, [])
  const beginHandoff = useCallback((destination: PlatformDestination): void => {
    const snapshot = latest.current
    const url = destination === 'usage' ? snapshot.usageUrl : snapshot.topUpUrl
    const online = typeof navigator === 'undefined' || navigator.onLine
    const start = resolvePlatformHandoffStart({
      signedIn: snapshot.signedIn, streamFailed: snapshot.streamFailed, link: url, online, emptyBalance: snapshot.emptyBalance,
    })
    if (openPlatformPage !== undefined) {
      if (start.kind === 'expired' || start.kind === 'failed') {
        setSessionInvalidated(false)
        setCopyState(null)
        setHandoff({ destination, phase: start.kind, carrier: 'overlay', url: start.url })
        return
      }
      setSessionInvalidated(false)
      showPage(openPlatformPage, destination)
      return
    }
    if (start.kind === 'open') {
      beginTabAttempt(destination, start.url)
      return
    }
    setSessionInvalidated(false)
    setCopyState(null)
    setHandoff({ destination, phase: start.kind, carrier: 'tab', url: start.url })
  }, [beginTabAttempt, openPlatformPage, showPage])
  const openFromCard = useCallback((destination: PlatformDestination): void => {
    /* v8 ignore next -- the callback exists only while its card renders */
    if (handoff === null) return
    const snapshot = latest.current
    const url = destination === 'usage' ? snapshot.usageUrl : snapshot.topUpUrl
    const online = typeof navigator === 'undefined' || navigator.onLine
    /* v8 ignore next 4 -- the primary action disables or changes to sign-in when the link or credential leaves */
    if (!snapshot.signedIn || url === undefined || url === '') {
      closePendingTab()
      setHandoff({ ...handoff, phase: 'expired', url })
      return
    }
    if (snapshot.streamFailed || !online) {
      closePendingTab()
      setHandoff({ ...handoff, phase: 'failed', url })
      return
    }
    if (openPlatformPage !== undefined) {
      restoredDestinationRef.current = destination
      showPage(openPlatformPage, destination, () => { setHandoff(null) })
      return
    }
    beginTabAttempt(destination, url)
    explicitOpenRef.current = true
  }, [beginTabAttempt, closePendingTab, handoff, openPlatformPage, showPage])
  const leaveHandoff = useCallback((): void => {
    /* v8 ignore next -- card controls render only while a handoff is active */
    if (handoff === null) return
    closePendingTab()
    restoredDestinationRef.current = handoff.destination
    if (handoff.destination === 'top-up' && (handoff.phase === 'opened' || handoff.phase === 'returned')) {
      refreshTopUpOnce()
    }
    setHandoff(null)
  }, [closePendingTab, handoff, refreshTopUpOnce])
  const cancelHandoff = useCallback((): void => {
    /* v8 ignore next -- card controls render only while a handoff is active */
    if (handoff === null) return
    closePendingTab()
    setHandoff({ ...handoff, phase: 'cancelled' })
  }, [closePendingTab, handoff])
  const copyPageLink = useCallback((): void => {
    /* v8 ignore next -- copy renders only while a handoff is active */
    if (handoff === null) return
    const url = handoff.url
    const showResult = (result: 'copied' | 'failed'): void => {
      setCopyState(result)
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = undefined
        setCopyState(null)
      }, 2_000)
    }
    const clipboard = clipboardApi()
    if (clipboard === undefined) {
      showResult('failed')
      return
    }
    /* v8 ignore next 4 -- the blocked card carries the Host link before copy renders */
    if (url === undefined || url === '') {
      showResult('failed')
      return
    }
    void clipboard.writeText(url).then(() => { showResult('copied') }, () => { showResult('failed') })
  }, [handoff])
  // Finish a pending handoff on the loading timer once the click gesture has rendered the card.
  const loadingDestination = handoff?.carrier === 'tab' && handoff.phase === 'loading' ? handoff.destination : undefined
  useEffect(() => {
    if (loadingDestination === undefined) return
    const timer = window.setTimeout(() => {
      const snapshot = latest.current
      const url = loadingDestination === 'usage' ? snapshot.usageUrl : snapshot.topUpUrl
      const online = typeof navigator === 'undefined' || navigator.onLine
      let start = resolvePlatformHandoffStart({
        signedIn: snapshot.signedIn, streamFailed: snapshot.streamFailed, link: url, online, emptyBalance: snapshot.emptyBalance,
      })
      if (start.kind === 'empty' && explicitOpenRef.current) start = { kind: 'open', url: start.url }
      const update = (phase: PlatformHandoffPhase): void => {
        setHandoff({ destination: loadingDestination, phase, carrier: 'tab', url: start.url })
      }
      if (start.kind !== 'open') {
        closePendingTab()
        update(start.kind)
        return
      }
      const pending = pendingTabRef.current
      pendingTabRef.current = null
      if (pending === null) {
        update('blocked')
        return
      }
      try {
        pending.win.location.replace(start.url)
        update('opened')
      } catch (_error) {
        try { pending.win.close() } catch (_closeError) {
          // The preopened tab may already be closed by the browser.
        }
        update('failed')
      }
    }, 0)
    return () => { window.clearTimeout(timer) }
  }, [closePendingTab, loadingDestination])
  // Account snapshot changes and sign-out can invalidate an in-flight or visible handoff.
  useEffect(() => {
    if (handoff === null) return
    const online = typeof navigator === 'undefined' || navigator.onLine
    const link = handoff.destination === 'usage' ? state?.links.usageUrl : state?.links.topUpUrl
    const next = platformHandoffAfterAccountChange(handoff.phase, {
      signedIn, linkAvailable: link !== undefined && link !== '', streamFailed, online,
    })
    if (next === undefined || next === handoff.phase) return
    if (handoff.phase === 'loading' || next === 'expired') closePendingTab()
    setHandoff({ ...handoff, phase: next })
  }, [closePendingTab, handoff, signedIn, state?.links.topUpUrl, state?.links.usageUrl, streamFailed])
  // Server-expired credentials stop any pending tab and surface the relogin state without replaying the open.
  useEffect(() => subscribeSessionExpired?.(() => {
    setSessionInvalidated(true)
    closePendingTab()
    setHandoff(previous => previous === null || previous.phase === 'expired' ? previous : { ...previous, phase: 'expired' })
  }), [closePendingTab, subscribeSessionExpired])
  useEffect(() => {
    if (signedIn && !previousSignedInRef.current) setSessionInvalidated(false)
    previousSignedInRef.current = signedIn
  }, [signedIn])
  // A user returning to this window from the opened tab is the Web return signal.
  useEffect(() => {
    if (handoff?.carrier !== 'tab' || handoff.phase !== 'opened') return
    const destination = handoff.destination
    let blurred = false
    let handled = false
    const finish = (): void => {
      if (handled || !blurred) return
      handled = true
      blurred = false
      if (destination === 'top-up') refreshTopUpOnce()
      setHandoff({ ...handoff, phase: 'returned' })
    }
    const onBlur = (): void => { blurred = true }
    const onFocus = (): void => { finish() }
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') finish()
    }
    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [handoff, refreshTopUpOnce])
  // Move focus into the transition card when it replaces the account page, and back to the
  // initiating destination link when the user returns to settings.
  useLayoutEffect(() => {
    const visible = handoff !== null
    if (visible && !hadHandoffRef.current) {
      hadHandoffRef.current = true
      const heading = cardHeadingRef.current
      /* v8 ignore next -- the card always renders its heading while the handoff is visible */
      if (heading !== null) focusWithoutRing(heading, { preventScroll: true })
    } else if (!visible) {
      hadHandoffRef.current = false
    }
  }, [handoff])
  useEffect(() => {
    if (handoff !== null) return
    const destination = restoredDestinationRef.current
    if (destination === null) return
    restoredDestinationRef.current = null
    /* v8 ignore next -- the account section keeps its ref while the card unmounts */
    const links = sectionRef.current?.querySelectorAll<HTMLAnchorElement>('[data-platform-link]') ?? []
    const target = [...links].find(link => link.dataset.platformLink === destination)
    target?.focus()
  }, [handoff])
  const handlePlatformClick = (event: MouseEvent<HTMLAnchorElement>, destination: PlatformDestination): void => {
    /* v8 ignore next -- modified clicks keep the anchor's native new-tab behavior */
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    beginHandoff(destination)
  }
  const openHandoffFromCard = useCallback((): void => {
    /* v8 ignore next -- the callback exists only while its card renders */
    if (handoff !== null) openFromCard(handoff.destination)
  }, [handoff, openFromCard])
  /**
   * The Platform entry the balance rows share with the Usage action: the transition card on
   * Web and the embedded page on Desktop. A wallet read that failed still reaches the same
   * destination, so the user can inspect the balance the Harness could not load; the
   * destination comes from the account links, not from the wallet response.
   * @param label - localized link copy.
   * @param className - link treatment for the row that renders it, absent when the sheet has no such rule.
   * @returns the Platform anchor.
   */
  const platformLink = (label: string, className: string | undefined) => (
    <a className={className} href={state?.links.usageUrl}
      data-platform-link="usage" aria-disabled={state === undefined}
      target="_blank" rel="noreferrer" onClick={(event) => { handlePlatformClick(event, 'usage') }}>{label}</a>
  )
  const status = failed || streamFailed || attempt?.phase === 'failed' ? t('failed')
    : attempt?.phase === 'expired' ? t('expired')
      : active ? t(attempt.phase === 'initializing' ? 'initializing' : attempt.phase === 'waiting-browser' ? 'waiting' : 'completing')
        : signedIn ? profile?.contact ?? t(details?.profile === undefined ? 'loading' : 'profileUnavailable') : t('signInDescription')
  if (handoff !== null) {
    return <section ref={sectionRef} className={css.section} aria-label={t('nav')}>
      <HandoffCard handoff={handoff} t={t} headingRef={cardHeadingRef} copyState={copyState} busy={busy}
        requiresSignIn={!signedIn || sessionInvalidated}
        onBack={leaveHandoff} onCancel={cancelHandoff} onOpen={openHandoffFromCard}
        onCopyLink={copyPageLink} onSignInAgain={openSignIn} />
    </section>
  }
  if (!signedIn && !active) {
    const initialLoading = state === undefined && !streamFailed
    let signedOutDescription: string
    if (initialLoading) signedOutDescription = t('signInDescription')
    else if (failed || streamFailed) signedOutDescription = t('failed')
    else signedOutDescription = t('settingsSignedOutDescription')
    return (
      <section ref={sectionRef} className={css.signedOut} aria-label={t('nav')}>
        <div className={css.signedOutContent}>
          <div className={css.signedOutCopy}>
            <span className={css.signedOutTitle}>{initialLoading ? t('loading') : t('settingsSignedOutTitle')}</span>
            <span className={css.signedOutDescription} role="status">{signedOutDescription}</span>
          </div>
          <Button variant="primary" className={css.signInButton} disabled={busy || state === undefined}
            onClick={openSignIn}>{t('signIn')}</Button>
        </div>
      </section>
    )
  }
  return (
    <section ref={sectionRef} className={css.section} aria-label={t('nav')}>
      <div className={css.card}>
        <div className={css.identity}>
          <span className={css.avatar} data-avatar-status={signedIn ? avatar?.status : undefined}>
            <AccountAvatar avatar={signedIn ? avatar : undefined} avatarFailed={avatarFailed} />
          </span>
          <div className={css.identityCopy}>
            <span className={css.name}>{signedIn ? profile?.name ?? t('signedIn') : t('signedOut')}</span>
            <span className={css.status} role="status">{status}</span>
          </div>
        </div>
        {signedIn && <a className={css.accountInfo} href={new URL('/', state.links.usageUrl).href} target="_blank" rel="noopener noreferrer">
          {t('accountInfo')}<IconRightUpOutlineRegular size={12} />
        </a>}
      </div>
      {active && <AttemptActions attempt={attempt} busy={busy} colorScheme={colorScheme} t={t} run={run} cancel={cancel} />}
      <div className={css.balanceCard}>
        <div className={css.row}>
          <span>{t('balance')}</span>
          {signedIn && wallets !== undefined && wallets.length > 0
            ? <span className={css.amount}>{wallets.map(wallet => <span key={wallet.currency}>
              {formatBalance(wallet.balance, wallet.currency === 'CNY' ? '¥' : '$')}
            </span>)}</span>
            : !signedIn || details?.balance === undefined
              ? <span className={css.unavailable}>{t(!signedIn ? 'balanceSignedOut' : 'loading')}</span>
              : platformLink(t('balanceUnavailable'), css.unavailableLink)}
        </div>
        {signedIn && showBonusRow && <>
          <div className={css.divider} />
          <div className={css.row}>
            <span>{t('bonusBalance')}</span>
            <span className={css.bonusValue}>
              {bonusWallets.length > 0
                ? <span className={css.amount}>{bonusWallets.map(wallet => <span key={wallet.currency}>
                  {formatBalance(wallet.balance, wallet.currency === 'CNY' ? '¥' : '$')}
                </span>)}</span>
                : details?.balance === undefined
                  ? <span className={css.unavailable}>{t('loading')}</span>
                  : platformLink(t('balanceUnavailable'), css.unavailableLink)}
            </span>
          </div>
        </>}
        <div className={css.divider} />
        <div className={css.row}>
          <span className={css.secondary}>{t('more')}</span>
          <div className={css.links}>
            {platformLink(t('usage'), css.linkButton)}
            <a className={`${css.linkButton} ${css.primary}`}
              href={state?.links.topUpUrl} data-platform-link="top-up" aria-disabled={state === undefined}
              target="_blank" rel="noreferrer"
              onClick={(event) => { handlePlatformClick(event, 'top-up') }}>{t('topUp')}</a>
          </div>
        </div>
      </div>
    </section>
  )
}
