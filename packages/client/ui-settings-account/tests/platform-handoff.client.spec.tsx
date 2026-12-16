// @vitest-environment jsdom
/** Unified usage/top-up handoff states in the Account settings section. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { AccountDetails, AccountView } from '@deepseek-ai/dsh-deepseek-account/types'
import type { ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'
import {
  hasEmptyBalance, platformHandoffAfterAccountChange, resolvePlatformHandoffStart,
} from '../src/client/platform-handoff.ts'
import type { PlatformPages, PlatformDestination } from '../src/client/platform-pages.ts'
import { en, type AccountKey } from '../src/client/locales.ts'
import {
  AccountSection, type AccountSectionInjected, type AccountSnapshot,
} from '../src/client/AccountSection.tsx'

const links = { usageUrl: 'https://platform.example.test/usage', topUpUrl: 'https://platform.example.test/top_up' }
const theme: ThemeSnapshot = {
  preference: 'light', fontSizes: { text: 14, code: 11, terminal: 13 }, fontFamilies: { text: '', code: '', terminal: '' },
  active: { id: 'light', colorScheme: 'light', tokens: {} }, themes: [], revision: 0,
}

/** Flush the zero-delay handoff loading turn. */
async function flushHandoff(): Promise<void> {
  await act(async () => { await Promise.resolve() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}

function fakeTab() {
  const tab: {
    opener: { closed: boolean } | null
    close: ReturnType<typeof vi.fn>
    location: { replace: ReturnType<typeof vi.fn> }
  } = { opener: { closed: false }, close: vi.fn(), location: { replace: vi.fn() } }
  return tab
}

function mountHandoff(options: {
  readonly view?: AccountView | undefined
  readonly details?: Partial<AccountDetails> | undefined
  readonly failed?: boolean
  readonly refreshAccount?: () => Promise<void>
  readonly platformOpen?: PlatformPages['open']
} = {}) {
  const store = createSnapshotStore<AccountSnapshot>({
    view: 'view' in options
      ? options.view
      : { status: 'credential-stored', attempt: null, links },
    details: 'details' in options
      ? options.details
      : { balance: { status: 'ready', value: [{ currency: 'CNY', balance: '1.00' }], bonusWallets: [] } },
    avatar: undefined,
    failed: options.failed ?? false,
  })
  let expiredListener: (() => void) | undefined
  const refreshAccount = vi.fn(options.refreshAccount ?? (async () => {}))
  const start = vi.fn(async () => {})
  const operations: AccountSectionInjected = {
    hooks: { account: { getSnapshot: () => store.getSnapshot(), subscribe: listener => store.subscribe(listener) } },
    avatarFailed: vi.fn(),
    subscribeSessionExpired: (listener) => { expiredListener = listener; return () => { expiredListener = undefined } },
    ...options.platformOpen === undefined ? {} : {
      openPlatformPage: (page: PlatformDestination, onClose: (reason: 'returned' | 'superseded') => void) =>
        options.platformOpen!(page, onClose),
    },
    refreshAccount,
    contactUs: vi.fn(), showLogin: vi.fn(), setOnboarding: vi.fn(),
    start, cancel: vi.fn(async () => {}), hasRunningAccountTasks: vi.fn(async () => false), signOut: vi.fn(async () => {}),
  }
  const useAccount = <T,>(selector: (value: AccountSnapshot) => T): T =>
    selector(useSyncExternalStore(listener => store.subscribe(listener), () => store.getSnapshot()))
  const globals = {} as GlobalStandardProps
  const view = render(<AccountSection {...globals} {...operations}
    useAccount={useAccount}
    useTheme={selector => selector(theme)}
    close={() => {}} t={key => en[key as AccountKey]} />)
  return {
    store, operations, refreshAccount, start, view,
    platformOpen: operations.openPlatformPage,
    setSnapshot: (next: AccountSnapshot) => { act(() => { store.set(next) }) },
    expire: () => { act(() => { expiredListener?.() }) },
  }
}

const originalOpen = window.open
const originalClipboard = Object.getOwnPropertyDescriptor(Navigator.prototype, 'clipboard')
const originalOnLine = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine')

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  window.open = originalOpen
  if (originalClipboard === undefined) Reflect.deleteProperty(navigator, 'clipboard')
  else Object.defineProperty(Navigator.prototype, 'clipboard', originalClipboard)
  if (originalOnLine === undefined) Reflect.deleteProperty(navigator, 'onLine')
  else Object.defineProperty(Navigator.prototype, 'onLine', originalOnLine)
  Reflect.deleteProperty(document, 'visibilityState')
})

describe('platform handoff model', () => {
  it('resolves start states from sign-in, link, network, and balance facts', () => {
    const base = { signedIn: true, streamFailed: false, link: links.usageUrl, online: true, emptyBalance: false }
    expect(resolvePlatformHandoffStart(base)).toEqual({ kind: 'open', url: links.usageUrl })
    expect(resolvePlatformHandoffStart({ ...base, signedIn: false })).toEqual({ kind: 'expired', url: links.usageUrl })
    expect(resolvePlatformHandoffStart({ ...base, link: undefined })).toEqual({ kind: 'expired', url: undefined })
    expect(resolvePlatformHandoffStart({ ...base, link: '' })).toEqual({ kind: 'expired', url: '' })
    expect(resolvePlatformHandoffStart({ ...base, streamFailed: true })).toEqual({ kind: 'failed', url: links.usageUrl })
    expect(resolvePlatformHandoffStart({ ...base, online: false })).toEqual({ kind: 'failed', url: links.usageUrl })
    expect(resolvePlatformHandoffStart({ ...base, emptyBalance: true })).toEqual({ kind: 'empty', url: links.usageUrl })
  })

  it('derives account-change transitions without replaying an expired handoff', () => {
    const ok = { signedIn: true, linkAvailable: true, streamFailed: false, online: true }
    expect(platformHandoffAfterAccountChange('opened', ok)).toBeUndefined()
    expect(platformHandoffAfterAccountChange('loading', { ...ok, signedIn: false })).toBe('expired')
    expect(platformHandoffAfterAccountChange('opened', { ...ok, linkAvailable: false })).toBe('expired')
    expect(platformHandoffAfterAccountChange('expired', { ...ok, signedIn: false })).toBeUndefined()
    expect(platformHandoffAfterAccountChange('expired', ok)).toBeUndefined()
    expect(platformHandoffAfterAccountChange('loading', { ...ok, streamFailed: true })).toBe('failed')
    expect(platformHandoffAfterAccountChange('empty', { ...ok, online: false })).toBe('failed')
    expect(platformHandoffAfterAccountChange('opened', { ...ok, streamFailed: true })).toBeUndefined()
    expect(platformHandoffAfterAccountChange('blocked', { ...ok, streamFailed: true })).toBeUndefined()
  })

  it('recognizes missing balance records without treating loading as empty', () => {
    expect(hasEmptyBalance(undefined)).toBe(false)
    expect(hasEmptyBalance({ status: 'failed' })).toBe(true)
    expect(hasEmptyBalance({ status: 'ready', value: [], bonusWallets: [] })).toBe(true)
    expect(hasEmptyBalance({ status: 'ready', value: [{ currency: 'CNY', balance: '1' }], bonusWallets: [] })).toBe(false)
    expect(hasEmptyBalance({ status: 'ready', value: [], bonusWallets: [{ currency: 'CNY', balance: '1' }] })).toBe(false)
  })
})

describe('Web transition card', () => {
  it('shows loading, opens the Host-provided usage URL in a prepared tab, and restores focus on return', async () => {
    const tab = fakeTab()
    const open = vi.fn(() => tab as never)
    window.open = open
    const mounted = mountHandoff()
    const usage = screen.getByRole('link', { name: en.usage })
    usage.focus()
    await act(async () => { fireEvent.click(usage) })
    expect(open).toHaveBeenCalledWith('about:blank', '_blank')
    expect(screen.getByText(en.handoffPreparingTitle)).toBeTruthy()
    expect(screen.getByText(en.handoffPreparingState)).toBeTruthy()
    expect(screen.getByRole('button', { name: en.handoffOpen }).hasAttribute('disabled')).toBe(true)
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: en.handoffPreparingTitle }))
    await flushHandoff()
    expect(tab.location.replace).toHaveBeenCalledExactlyOnceWith(links.usageUrl)
    expect(tab.opener).toBeNull()
    expect(screen.getByText(en.handoffUsageTitle)).toBeTruthy()
    expect(screen.getByText(en.handoffOpenedStateTab)).toBeTruthy()
    expect(screen.getByText(en.handoffRoute)).toBeTruthy()
    expect(screen.getByRole('button', { name: en.handoffReopen }).hasAttribute('disabled')).toBe(false)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffBack })) })
    expect(screen.getByRole('region', { name: en.nav })).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('link', { name: en.usage }))
    expect(mounted.refreshAccount).not.toHaveBeenCalled()
  })

  it('refreshes profile and balance on return from top-up without reporting payment success', async () => {
    const tab = fakeTab()
    window.open = vi.fn(() => tab as never)
    const mounted = mountHandoff()
    const topUpAnchor = screen.getByText(en.topUp).closest('a')!
    await act(async () => { fireEvent.click(topUpAnchor) })
    await flushHandoff()
    expect(tab.location.replace).toHaveBeenCalledExactlyOnceWith(links.topUpUrl)
    expect(mounted.refreshAccount).not.toHaveBeenCalled()
    act(() => {
      window.dispatchEvent(new Event('blur'))
      window.dispatchEvent(new Event('focus'))
    })
    await flushHandoff()
    expect(mounted.refreshAccount).toHaveBeenCalledOnce()
    expect(screen.getByText(en.handoffReturnedTitle)).toBeTruthy()
    expect(screen.getByText(en.handoffReturnedBodyTopUp)).toBeTruthy()
    expect(document.body.textContent).not.toContain('payment succeeded')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffBack })) })
    expect(mounted.refreshAccount).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(screen.getByRole('link', { name: en.topUp }))
  })

  it('shows the blocked state with copy and reopen actions while keeping settings usable', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(Navigator.prototype, 'clipboard', { configurable: true, value: { writeText } })
    let allowOpen = false
    const openedTab = fakeTab()
    window.open = vi.fn(() => {
      if (!allowOpen) return null
      return openedTab as never
    })
    mountHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.topUp })) })
    await flushHandoff()
    expect(screen.getByText(en.handoffBlockedTitle)).toBeTruthy()
    expect(screen.getByText(en.handoffBlockedState)).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffCopyPageLink })) })
    expect(writeText).toHaveBeenCalledExactlyOnceWith(links.topUpUrl)
    expect(screen.getByRole('button', { name: en.handoffPageLinkCopied })).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffPageLinkCopied })) })
    expect(writeText).toHaveBeenCalledTimes(2)
    allowOpen = true
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffReopen })) })
    expect(screen.getByText(en.handoffPreparingTitle)).toBeTruthy()
    await flushHandoff()
    expect(openedTab.location.replace).toHaveBeenCalledExactlyOnceWith(links.topUpUrl)
    expect(screen.getByText(en.handoffTopUpTitle)).toBeTruthy()
  })

  it('reports copy failure and expired cancellation cleanly', async () => {
    vi.useFakeTimers()
    Object.defineProperty(Navigator.prototype, 'clipboard', {
      configurable: true, value: { writeText: vi.fn(async () => { throw new Error('denied') }) },
    })
    window.open = vi.fn(() => null)
    mountHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByText(en.handoffBlockedTitle)).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffCopyPageLink })) })
    expect(screen.getByRole('button', { name: en.copyFailed })).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
    expect(screen.getByRole('button', { name: en.handoffCopyPageLink })).toBeTruthy()
  })

  it('reports copy failure when the clipboard API is unavailable', async () => {
    Reflect.deleteProperty(Navigator.prototype, 'clipboard')
    window.open = vi.fn(() => null)
    mountHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    await flushHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffCopyPageLink })) })
    expect(screen.getByRole('button', { name: en.copyFailed })).toBeTruthy()
  })

  it('shows failed state for offline requests and recovers on explicit retry', async () => {
    Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, value: false })
    const tab = fakeTab()
    const open = vi.fn(() => tab as never)
    window.open = open
    mountHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    expect(screen.getByText(en.handoffFailedTitle)).toBeTruthy()
    expect(screen.getByText(en.handoffFailedState)).toBeTruthy()
    expect(open).not.toHaveBeenCalled()
    Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, value: true })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffReopen })) })
    await flushHandoff()
    expect(tab.location.replace).toHaveBeenCalledExactlyOnceWith(links.usageUrl)
  })

  it('closes a pending tab when cancelled from loading', async () => {
    vi.useFakeTimers()
    const tab = fakeTab()
    window.open = vi.fn(() => tab as never)
    mountHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffCancel })) })
    expect(tab.close).toHaveBeenCalledOnce()
    expect(screen.getByText(en.handoffCancelledTitle)).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffBack })) })
    expect(screen.getByRole('region', { name: en.nav })).toBeTruthy()
  })

  it('closes a pending tab and reports failure when navigation throws', async () => {
    const tab = fakeTab()
    tab.location.replace.mockImplementation(() => { throw new Error('blocked') })
    window.open = vi.fn(() => tab as never)
    mountHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    await flushHandoff()
    expect(tab.close).toHaveBeenCalledOnce()
    expect(screen.getByText(en.handoffFailedTitle)).toBeTruthy()
  })

  it('offers an empty-balance state whose Open page action still starts the handoff', async () => {
    const tab = fakeTab()
    window.open = vi.fn(() => tab as never)
    mountHandoff({ details: { balance: { status: 'failed' } } })
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    expect(screen.getByText(en.handoffEmptyTitle)).toBeTruthy()
    expect(screen.getByText(en.handoffEmptyState)).toBeTruthy()
    expect(screen.getByRole('button', { name: en.handoffOpen })).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffOpen })) })
    await flushHandoff()
    expect(tab.location.replace).toHaveBeenCalledExactlyOnceWith(links.usageUrl)
  })

  it('expires on session expiry and signs in again without replaying the open', async () => {
    vi.useFakeTimers()
    const tab = fakeTab()
    const open = vi.fn(() => tab as never)
    window.open = open
    const mounted = mountHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    mounted.expire()
    expect(tab.close).toHaveBeenCalledOnce()
    expect(screen.getByText(en.handoffExpiredTitle)).toBeTruthy()
    expect(screen.getByText(en.handoffExpiredState)).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffSignInAgain })) })
    expect(mounted.start).toHaveBeenCalledOnce()
    expect(open).toHaveBeenCalledOnce()
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(tab.location.replace).not.toHaveBeenCalled()
    expect(screen.getByText(en.handoffExpiredTitle)).toBeTruthy()
  })

  it('moves an active handoff to expired on sign-out and offers explicit reopen after sign-in returns', async () => {
    const tab = fakeTab()
    const open = vi.fn(() => tab as never)
    window.open = open
    const mounted = mountHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    await flushHandoff()
    const current = mounted.store.getSnapshot()
    mounted.setSnapshot({
      ...current,
      view: { status: 'signed-out', attempt: null, links },
    })
    expect(screen.getByText(en.handoffExpiredTitle)).toBeTruthy()
    mounted.setSnapshot({ ...current })
    expect(screen.getByText(en.handoffExpiredTitle)).toBeTruthy()
    expect(open).toHaveBeenCalledOnce()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffReopen })) })
    await flushHandoff()
    expect(open).toHaveBeenCalledTimes(2)
    expect(tab.location.replace).toHaveBeenCalledTimes(2)
  })

  it('shows account loading until the first snapshot arrives', () => {
    mountHandoff({ view: undefined, details: undefined, failed: false })
    expect(screen.getByText(en.loading)).toBeTruthy()
    expect(screen.getByText(en.signInDescription)).toBeTruthy()
    expect(screen.getByRole('button', { name: en.signIn }).hasAttribute('disabled')).toBe(true)
  })

  it('maps stream failure while loading to the failed card', async () => {
    vi.useFakeTimers()
    const tab = fakeTab()
    window.open = vi.fn(() => tab as never)
    const mounted = mountHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    const current = mounted.store.getSnapshot()
    mounted.setSnapshot({ ...current, failed: true })
    expect(screen.getByText(en.handoffFailedTitle)).toBeTruthy()
    expect(tab.close).toHaveBeenCalledOnce()
  })

  it('swallows a failed post-return refresh and treats a throwing open as blocked', async () => {
    const tab = fakeTab()
    window.open = vi.fn(() => tab as never)
    const rejected = mountHandoff({ refreshAccount: async () => { throw new Error('offline') } })
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.topUp })) })
    await flushHandoff()
    act(() => {
      window.dispatchEvent(new Event('blur'))
      window.dispatchEvent(new Event('focus'))
    })
    await flushHandoff()
    expect(rejected.refreshAccount).toHaveBeenCalledOnce()
    expect(screen.getByText(en.handoffReturnedTitle)).toBeTruthy()
    cleanup()
    window.open = vi.fn(() => { throw new Error('popup blocked') })
    mountHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    await flushHandoff()
    expect(screen.getByText(en.handoffBlockedTitle)).toBeTruthy()
  })

  it('shows Desktop expired and failed cards and reopens the overlay explicitly', async () => {
    let closeOverlay: ((reason: 'returned' | 'superseded') => void) | undefined
    const platformOpen = vi.fn<PlatformPages['open']>((_page, onClose) => {
      closeOverlay = onClose
      return () => {}
    })
    mountHandoff({
      view: { status: 'credential-stored', attempt: null, links: { usageUrl: links.usageUrl, topUpUrl: '' } },
      platformOpen,
    })
    const topUpAnchor = screen.getByText(en.topUp).closest('a')!
    await act(async () => { fireEvent.click(topUpAnchor) })
    expect(screen.getByText(en.handoffExpiredTitle)).toBeTruthy()
    expect(platformOpen).not.toHaveBeenCalled()
    cleanup()
    const failed = mountHandoff({ failed: true, platformOpen })
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    expect(screen.getByText(en.handoffFailedTitle)).toBeTruthy()
    failed.setSnapshot({ ...failed.store.getSnapshot(), failed: false })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffReopen })) })
    expect(platformOpen).toHaveBeenCalledWith('usage', expect.any(Function))
    await act(async () => { closeOverlay?.('returned') })
    expect(screen.getByRole('region', { name: en.nav })).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('link', { name: en.usage }))
  })

  it('moves explicit reopen to failed when the account stream or network fails', async () => {
    const tab = fakeTab()
    window.open = vi.fn(() => tab as never)
    const failed = mountHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    await flushHandoff()
    failed.setSnapshot({ ...failed.store.getSnapshot(), failed: true })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffReopen })) })
    expect(screen.getByText(en.handoffFailedTitle)).toBeTruthy()
    cleanup()
    window.open = vi.fn(() => fakeTab() as never)
    mountHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    await flushHandoff()
    Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, value: false })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: en.handoffReopen })) })
    expect(screen.getByText(en.handoffFailedTitle)).toBeTruthy()
  })

  it('moves an empty-balance card to failed when the stream fails', async () => {
    const mounted = mountHandoff({ details: { balance: { status: 'failed' } } })
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    expect(screen.getByText(en.handoffEmptyTitle)).toBeTruthy()
    mounted.setSnapshot({ ...mounted.store.getSnapshot(), failed: true })
    expect(screen.getByText(en.handoffFailedTitle)).toBeTruthy()
  })

  it('resolves a loading handoff to empty when the balance record disappears before it opens', async () => {
    vi.useFakeTimers()
    const tab = fakeTab()
    window.open = vi.fn(() => tab as never)
    const mounted = mountHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    mounted.setSnapshot({ ...mounted.store.getSnapshot(), details: { balance: { status: 'failed' } } })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByText(en.handoffEmptyTitle)).toBeTruthy()
    expect(tab.close).toHaveBeenCalledOnce()
  })

  it('returns from an opened usage tab only after blur and visibility transitions', async () => {
    window.open = vi.fn(() => fakeTab() as never)
    const mounted = mountHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    await flushHandoff()
    act(() => { window.dispatchEvent(new Event('focus')) })
    expect(screen.getByText(en.handoffUsageTitle)).toBeTruthy()
    act(() => { window.dispatchEvent(new Event('blur')) })
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(screen.getByText(en.handoffUsageTitle)).toBeTruthy()
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(screen.getByText(en.handoffReturnedTitle)).toBeTruthy()
    expect(screen.getByText(en.handoffReturnedBodyUsage)).toBeTruthy()
    expect(mounted.refreshAccount).not.toHaveBeenCalled()
    act(() => {
      window.dispatchEvent(new Event('blur'))
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(screen.getByText(en.handoffReturnedTitle)).toBeTruthy()
  })

  it('keeps the session-expired state stable when no handoff is active or expiry repeats', async () => {
    const mounted = mountHandoff()
    mounted.expire()
    expect(screen.getByRole('region', { name: en.nav })).toBeTruthy()
    window.open = vi.fn(() => fakeTab() as never)
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    await flushHandoff()
    mounted.expire()
    mounted.expire()
    expect(screen.getByText(en.handoffExpiredTitle)).toBeTruthy()
  })

  it('closes a pending tab when the section unmounts', async () => {
    vi.useFakeTimers()
    const tab = fakeTab()
    window.open = vi.fn(() => tab as never)
    const mounted = mountHandoff()
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: en.usage })) })
    mounted.view.unmount()
    expect(tab.close).toHaveBeenCalledOnce()
  })
})
