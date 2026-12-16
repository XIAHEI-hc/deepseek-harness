/**
 * Settings shell root: the sidebar-foot trigger row plus the centered modal
 * panel with the section nav rail. In browsers below 768px the panel fills
 * the viewport and the rail turns into a horizontal strip; Windows and macOS
 * desktop windows retain the rail
 * (SettingsRoot.module.css). The shell is a pure composition face —
 * slot-owned text (trigger label, panel title, close label, sections) arrives
 * from registrants through slots; accessible names resolve from localized
 * content (trigger: shell locale; dialog: aria-labelledby the title node;
 * close: visually-hidden slot text). The optional platform identity launcher
 * seat renders directly above the trigger row; a deployment without a
 * platform identity leaves it empty and keeps this shell unchanged. Modal
 * open state and the active section
 * id belong to the declared owner store; the onboarding coordinator mounts
 * exactly one ordered registrant while the sessions-derived empty-Hero fact
 * is active. Visible dialog chrome belongs to the step, so a
 * mounted-but-deciding step paints nothing here.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import clsx from 'clsx'
import {
  ConnectionIndicator, Tooltip, focusWithoutRing, useModalLayer,
  IconAgentPresetOutlineMedium, IconArchiveOutlineMedium, IconCloseOutlineRegular, IconDataOutlineMedium,
  IconLoadingOutlineRegular, IconRemoteConnectionOutlineMedium, IconSettingsOutlineMedium, IconUserOutlineMedium,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ConnectionIndicatorState } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SettingsOnboardingStep, SettingsRootComponentProps, SettingsSectionRow } from './shell-contract.ts'
import { defaultSettingsSection, readSettingsRoute, writeSettingsRoute } from './settings-url.ts'
import css from './SettingsRoot.module.css'
import { DesktopUpdateIndicator } from './DesktopUpdateIndicator.tsx'

const RECOVERY_CONFIRMATION_MS = 2_000

/** Minimum visible time for the connecting pill; shorter attempts read as flicker. */
const CONNECTING_MIN_VISIBLE_MS = 800

/** Nav glyph by section id; unknown ids fall back to the settings gear. */
function navIcon(id: string) {
  if (id === 'account') return <IconUserOutlineMedium size={16} />
  if (id === 'models') return <IconDataOutlineMedium size={16} />
  if (id === 'agent-presets') return <IconAgentPresetOutlineMedium size={16} />
  if (id === 'archived-sessions') return <IconArchiveOutlineMedium size={16} />
  if (id === 'remote-connection') return <IconRemoteConnectionOutlineMedium size={16} />
  return <IconSettingsOutlineMedium size={16} />
}

type PanelProps = {
  rows: readonly SettingsSectionRow[]
  renderSlot: SettingsRootComponentProps['renderSlot']
  renderFactorySlot: SettingsRootComponentProps['renderFactorySlot']
  activeId: string | undefined
  onSelect: (id: string) => void
  onClose: () => void
  t: SettingsRootComponentProps['t']
}

/**
 * Modal layer the root places in the application document's body: full-viewport
 * mask + centered panel. Close paths: the header button, a mask click, and
 * document-level Escape (mounted only while open, so the listener lifetime is
 * the panel's).
 */
function SettingsPanel({ rows, renderSlot, renderFactorySlot, activeId, onSelect, onClose, t }: PanelProps) {
  // Opened without a requested section, the panel shows General when present and keeps showing that section
  // while other sections register or unregister around it.
  const [openedOn] = useState(() => defaultSettingsSection(rows))
  const explicit = activeId !== undefined
  const resolvedExplicit = explicit && rows.some(row => row.id === activeId)
  const lastResolved = useRef<string | undefined>(undefined)
  let active: string | undefined
  let pendingRequested = false
  if (explicit) {
    if (resolvedExplicit) active = activeId
    else if (lastResolved.current === activeId) active = defaultSettingsSection(rows)
    else pendingRequested = true
  } else {
    active = rows.some(row => row.id === openedOn) ? openedOn : defaultSettingsSection(rows)
  }
  const titleId = useId()

  const panel = useRef<HTMLDivElement>(null)
  const titleRef = useRef<HTMLDivElement>(null)
  const navRef = useRef<HTMLDivElement>(null)
  const previousActive = useRef<string | undefined>(active)
  useModalLayer(panel, true, onClose)
  useEffect(() => {
    if (resolvedExplicit) lastResolved.current = activeId
  }, [activeId, resolvedExplicit])
  // An explicitly requested section that unregisters falls back to the default section instead of leaving
  // the URL and the navigation pointing at a page that is no longer present.
  const fallback = explicit && !resolvedExplicit && lastResolved.current === activeId
  useEffect(() => {
    if (fallback && active !== undefined) onSelect(active)
  }, [active, fallback, onSelect])
  // Pin the default section once available so the URL, navigation, and content cannot drift when the ledger changes.
  useEffect(() => {
    if (!explicit && active !== undefined) onSelect(active)
  }, [active, explicit, onSelect])
  // A requested section may register after the panel opens. Move initial focus from the title to the now
  // available section so the first focused control is the active navigation entry.
  useLayoutEffect(() => {
    const previous = previousActive.current
    previousActive.current = active
    if (previous !== undefined || active === undefined) return
    const focused = document.activeElement
    if (focused !== null && focused !== document.body && focused !== panel.current && focused !== titleRef.current) return
    const nav = navRef.current
    /* v8 ignore next -- the navigation ref is attached while the panel is mounted */
    if (nav === null) return
    const button = [...nav.querySelectorAll<HTMLButtonElement>('[data-settings-section]')]
      .find(candidate => candidate.dataset.settingsSection === active)
    /* v8 ignore next -- every active row renders one navigation cell */
    if (button === undefined) return
    focusWithoutRing(button, { preventScroll: true })
    button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active])
  const onNavKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')]
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (currentIndex < 0) return
    let nextIndex: number
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % buttons.length
    else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + buttons.length) % buttons.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = buttons.length - 1
    else return
    event.preventDefault()
    buttons[nextIndex]?.focus()
  }
  let optionsContent: ReactNode = null
  if (active !== undefined) optionsContent = renderFactorySlot('settings.section.view', { id: active, close: onClose })
  else if (pendingRequested) {
    optionsContent = <div className={css.pending} role="status" aria-live="polite">
      <IconLoadingOutlineRegular size={18} className={css.pendingIcon} aria-hidden="true" />
      <span>{t('sectionLoading')}</span>
    </div>
  }

  // Portalled beside #root like the Modal primitive: a covering surface mounted
  // inside the root would precede the columns' chrome in document order, so a
  // chrome row that declares window drag after it would override its subtraction.
  return (
    <div className={css.overlay} role="presentation">
      <div className={css.mask} aria-hidden="true" onClick={onClose} />
      <div ref={panel} tabIndex={-1} data-shortcut-modal="settings" className={css.panel} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        {/* The four seats stay direct children of the panel and take their
            places from its grid: title and header share the first row, the
            navigation and the active section the second. */}
        <div ref={titleRef} className={css.navTitle} id={titleId} tabIndex={-1}
          data-modal-autofocus={active === undefined ? '' : undefined}>{renderSlot('settings.header', {})}</div>
        <nav className={css.nav}>
          <div ref={navRef} className={css.navList} onKeyDown={onNavKeyDown}>
            {rows.map(row => (
              <button
                key={row.id}
                type="button"
                data-settings-section={row.id}
                className={clsx(css.navCell, row.id === active && css.active)}
                aria-current={row.id === active ? 'true' : undefined}
                data-modal-autofocus={row.id === active ? '' : undefined}
                onFocus={(event) => { event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }}
                onClick={() => { onSelect(row.id) }}
              >
                <span className={css.navIcon} aria-hidden="true">
                  {renderSlot('settings.section.icon', { size: 16, active: row.id === active }, {
                    only: row.id, fallback: navIcon(row.id),
                  })}
                </span>
                <span className={css.navLabel}>{row.label}</span>
              </button>
            ))}
          </div>
        </nav>
        <div className={css.header}>
          <div className={css.actions}>{renderSlot('settings.action', {})}</div>
          <button type="button" className={css.close} onClick={onClose}>
            <IconCloseOutlineRegular size={14} />
            <span className={css.hiddenLabel}>{renderSlot('settings.close', {})}</span>
          </button>
        </div>
        <div className={css.options}>{optionsContent}</div>
      </div>
    </div>
  )
}

/**
 * Render the settings trigger and panel.
 * @param props - composed slot props (contract/slots.ts).
 * @returns the settings shell element tree.
 */
export function SettingsRoot(props: SettingsRootComponentProps) {
  const {
    wide, reconnect, useConnectionState, useSections, useOnboardingSteps, useSessions, renderSlot, renderFactorySlot, t,
    useDesktopUpdate, openDesktopUpdate, useStore, actions, useShortcuts, useDocumentPortal,
  } = props
  const Portal = useDocumentPortal()
  const { open, activeId } = useStore(state => state)
  const shortcut = useShortcuts(rows => rows.find(row => row.id === 'settings.open'))
  const { close, openSection } = actions
  // Settings navigation shared by the settings launcher and the platform
  // launcher beside it: the shell owns the panel and its section selection,
  // so every launcher reaches both surfaces through this one callback.
  const openSettings = (sectionId?: string): void => {
    if (sectionId === undefined) actions.open()
    else actions.openSection(sectionId)
  }
  const [requestedOnboarding, setRequestedOnboarding] = useState<string | undefined>()
  const [completedOnboarding, setCompletedOnboarding] = useState<ReadonlySet<string>>(() => new Set())
  const [showRecovery, setShowRecovery] = useState(false)
  const [holdConnecting, setHoldConnecting] = useState(false)
  const connectingShownAt = useRef<number | undefined>(undefined)

  // The ledger tick keeps the nav rows fresh: registrants re-register with
  // freshly localized text on locale change, and the trigger/header/close
  // seats re-render through their own outlets' subscriptions.
  const rows = useSections(s => s)
  useEffect(() => {
    if (!open) {
      writeSettingsRoute(window.location, window.history, undefined)
      return
    }
    const section = activeId ?? defaultSettingsSection(rows)
    if (section !== undefined) writeSettingsRoute(window.location, window.history, section)
  }, [activeId, open, rows])
  useEffect(() => {
    const syncFromLocation = (): void => {
      const route = readSettingsRoute(window.location)
      if (!route.open) { close(); return }
      if (route.sectionId === undefined) {
        close()
        actions.open()
      }
      else actions.openSection(route.sectionId)
    }
    window.addEventListener('popstate', syncFromLocation)
    return () => { window.removeEventListener('popstate', syncFromLocation) }
  }, [actions, close])
  const desktopUpdate = useDesktopUpdate(state => state)
  const connectionState = useConnectionState(state => state)
  const previousConnectionState = useRef(connectionState)
  const onboardingSteps = useOnboardingSteps(s => s)
  const onboardingActive = useSessions((state) => {
    const main = Object.values(state.byId)
      .find(session => (session.retainedBy.mainView ?? 0) > 0)
    return state.phase === 'ready' && (main === undefined || main.blank)
  })
  let onboardingStep: SettingsOnboardingStep | undefined
  if (requestedOnboarding !== undefined) onboardingStep = onboardingSteps.find(step => step.id === requestedOnboarding)
  // Automatic onboarding waits while Settings is open instead of tearing down the workspace.
  else if (onboardingActive && !open) onboardingStep = onboardingSteps.find(step => !completedOnboarding.has(step.id))

  useEffect(() => {
    if (onboardingActive) return
    setCompletedOnboarding(new Set())
  }, [onboardingActive])

  useLayoutEffect(() => {
    const previous = previousConnectionState.current
    previousConnectionState.current = connectionState
    if (connectionState !== 'connected') {
      setShowRecovery(false)
      return
    }
    if (previous !== 'disconnected' && previous !== 'connecting') return
    setShowRecovery(true)
  }, [connectionState])

  // The confirmation window starts when the recovered pill becomes visible,
  // which the connecting minimum-visible hold can delay past the transition.
  useLayoutEffect(() => {
    if (!showRecovery || holdConnecting) return
    const timeout = window.setTimeout(() => { setShowRecovery(false) }, RECOVERY_CONFIRMATION_MS)
    return () => { window.clearTimeout(timeout) }
  }, [showRecovery, holdConnecting])

  useLayoutEffect(() => {
    if (connectionState === 'connecting') {
      connectingShownAt.current = Date.now()
      return
    }
    const shownAt = connectingShownAt.current
    if (shownAt === undefined) return
    connectingShownAt.current = undefined
    const remaining = CONNECTING_MIN_VISIBLE_MS - (Date.now() - shownAt)
    if (remaining <= 0) return
    setHoldConnecting(true)
    const timeout = window.setTimeout(() => { setHoldConnecting(false) }, remaining)
    return () => {
      window.clearTimeout(timeout)
      setHoldConnecting(false)
    }
  }, [connectionState])

  const completeOnboardingStep = useCallback((id: string) => {
    setRequestedOnboarding(undefined)
    setCompletedOnboarding((previous) => {
      if (previous.has(id)) return previous
      return new Set([...previous, id])
    })
  }, [])

  let connectionIndicator: ConnectionIndicatorState | undefined
  if (connectionState === 'connecting' || holdConnecting) {
    connectionIndicator = 'connecting'
  } else if (connectionState === 'disconnected') {
    connectionIndicator = 'disconnected'
  } else if (showRecovery) {
    connectionIndicator = 'recovered'
  }

  return (
    <>
      <div className={css.noticeRow} hidden={!wide}><div className={css.notice}>{renderSlot('settings.notice', { openSettings })}</div></div>
      {renderSlot('settings.platform-launcher', {
        wide,
        settingsOpen: open,
        openSettings,
      })}
      <div className={clsx(css.triggerRow, !wide && css.railRow)}>
        {renderSlot('settings.launcher', {
          wide, settingsOpen: open, openSettings,
          ...(shortcut?.keys.length ? { settingsShortcut: { keys: shortcut.keys, aria: shortcut.aria } } : {}),
          openOnboarding: (id) => { close(); setRequestedOnboarding(id) },
        }, { fallback: <Tooltip disabled={open} label={t('trigger')} shortcutKeys={shortcut?.keys}>
          <button
            type="button"
            className={clsx(css.trigger, !wide && css.rail)}
            aria-label={t('trigger')}
            aria-keyshortcuts={shortcut?.aria}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => { actions.open() }}
          >
            {renderSlot('settings.trigger', { wide })}
          </button>
        </Tooltip> })}
        <ConnectionIndicator
          state={wide && desktopUpdate.presentation?.phase !== 'installing' ? connectionIndicator : undefined}
          disconnectedLabel={t('connection.error')}
          connectingLabel={t('connection.connecting')}
          recoveredLabel={t('connection.connected')}
          reconnectActionLabel={t('connection.reconnect')}
          restartActionLabel={t('connection.restart')}
          onReconnect={reconnect}
        />
        <DesktopUpdateIndicator wide={wide} hidden={connectionIndicator !== undefined && desktopUpdate.presentation?.phase !== 'installing'}
          t={t} view={desktopUpdate} onOpen={openDesktopUpdate} />
      </div>
      {open && (
        <Portal>
          <SettingsPanel
            rows={rows}
            renderSlot={renderSlot}
            renderFactorySlot={renderFactorySlot}
            activeId={activeId}
            onSelect={actions.select}
            onClose={close}
            t={t}
          />
        </Portal>
      )}
      {/* Dialog chrome and `#root` inert ownership live inside each step's
          visible branch. A step still deciding (private facts loading)
          renders null, so nothing paints or blocks while it decides. */}
      {onboardingStep !== undefined && renderSlot('settings.onboarding', {
        stepId: onboardingStep.id,
        explicit: requestedOnboarding !== undefined,
        complete: () => { completeOnboardingStep(onboardingStep.id) },
        openSection,
      }, { only: onboardingStep.id })}
    </>
  )
}
