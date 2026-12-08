/**
 * Shared body of the Session panel's conversation-resource sections.
 *
 * The output section lists formal deliveries; the source section lists drafts
 * first and committed references after them. Both register the same store, so
 * the panel requests the conversation once and each section reads that answer.
 */
import { useEffect, useState, type ReactNode } from 'react'
import type {
  InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime, PropsStore,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {
  SessionResourceKind, SessionResourceView, SessionResourceStatus,
} from './api.ts'
import { SessionResourceRow } from './SessionResourceRow.tsx'
import type { createSessionResourcesStore, SessionResourceLoadRole } from './session-resource-store.ts'
import css from './SessionResources.module.css'
import type { SpaceKey } from './locales.ts'

/** Network face both sections receive from the plugin body. */
export interface SessionResourcesFace {
  /** Request both groups once; repeat calls before the answer arrives share one request. */
  load(this: void): Promise<void>
  /** Request both groups again after a failure or a deliberate refresh. */
  retry(this: void): Promise<void>
  /** Extend one role's list with its next server page. */
  loadMore(this: void, role: SessionResourceLoadRole, cursor: string): Promise<void>
}

/** Full props of one conversation-resource section. */
export type SessionResourcesSectionProps =
  PropsRuntime<'conversation.session.panel.section'>
  & PropsRenderFactories
  & PropsStore<ReturnType<typeof createSessionResourcesStore>>
  & InjectFace<SessionResourcesFace>
  & PropsLocale<'space'>

/** Which role one section shows. */
export type SessionResourcesSectionRole = 'output' | 'source'

/** Where a section's empty text comes from. */
interface SectionText {
  readonly empty: SpaceKey
  readonly title: SpaceKey
}

const TEXT: Record<SessionResourcesSectionRole, SectionText> = {
  output: { empty: 'resourcesEmptyOutputs', title: 'resourcesOutputs' },
  source: { empty: 'resourcesEmptySources', title: 'resourcesSources' },
}

/** Localized label key of one resource kind. */
const KIND_KEY: Record<SessionResourceKind, SpaceKey> = {
  delivery: 'resourcesKindDelivery',
  chat: 'resourcesKindChat',
  selection: 'resourcesKindSelection',
  'project-prepared': 'resourcesKindPrepared',
  manual: 'resourcesKindManual',
  answer: 'resourcesKindAnswer',
  legacy: 'resourcesKindLegacy',
}

/** Localized label key of one non-ready status. */
const STATUS_KEY: Partial<Record<SessionResourceStatus, SpaceKey>> = {
  pending: 'resourcesStatusPending',
  copying: 'resourcesStatusPending',
  retryable: 'resourcesStatusFailed',
  failed: 'resourcesStatusFailed',
  unavailable: 'resourcesStatusUnavailable',
  revoked: 'resourcesStatusUnavailable',
}

/** Rows one group shows before its fold control. */
const FIRST_ROWS = 5

/**
 * Format one archived instant as a short local clock.
 * @param createdAt - ISO-8601 archive instant.
 * @returns hours, minutes, and seconds when the runtime supplies them.
 */
function clockOf(createdAt: string): string {
  const date = new Date(createdAt)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(date)
}

/**
 * Render one conversation-resource section.
 * @param props - panel owner values, the shared store, the network face, and copy.
 * @returns the section body, or null while hidden.
 */
export function SessionResourceSection({
  role, sessionId, load, retry, loadMore, renderFactorySlot, useStore, t,
}: SessionResourcesSectionProps & { readonly role: SessionResourcesSectionRole }): ReactNode {
  const state = useStore(snapshot => snapshot)
  const [outputsExpanded, setOutputsExpanded] = useState(false)
  const [sourcesExpanded, setSourcesExpanded] = useState(false)
  const [draftsExpanded, setDraftsExpanded] = useState(false)

  useEffect(() => {
    setOutputsExpanded(false)
    setSourcesExpanded(false)
    setDraftsExpanded(false)
  }, [sessionId])

  useEffect(() => {
    void load()
  }, [load, sessionId])

  if (state.status === 'disabled' || state.status === 'idle') return null
  if (state.status === 'loading') {
    return <p className={css.state}><span className={css.stateText}>{t('resourcesLoading')}</span></p>
  }
  if (state.status === 'error') {
    return (
      <p className={css.state}>
        <span className={css.stateText}>{t('resourcesError')}</span>
        <button type="button" className={css.retry} onClick={() => { void retry() }}>{t('retry')}</button>
      </p>
    )
  }

  const text = TEXT[role]
  const items = role === 'output' ? state.outputs : state.sources
  const drafts = role === 'source' ? state.draftSources : []
  if (items.length === 0 && drafts.length === 0) {
    return <p className={css.state}><span className={css.stateText}>{t(text.empty)}</span></p>
  }

  const nameCounts = new Map<string, number>()
  for (const item of [...drafts, ...items]) nameCounts.set(item.name, (nameCounts.get(item.name) ?? 0) + 1)

  const rowMeta = (item: SessionResourceView): string => {
    const status = STATUS_KEY[item.status]
    const base = status === undefined ? t(KIND_KEY[item.kind]) : t(status)
    if ((nameCounts.get(item.name) ?? 0) < 2) return base
    const clock = clockOf(item.createdAt)
    return clock === '' ? base : `${base} · ${clock}`
  }

  const shownItems = role === 'output'
    ? items.slice(0, outputsExpanded ? items.length : FIRST_ROWS)
    : items.slice(0, sourcesExpanded ? items.length : FIRST_ROWS)
  const shownDrafts = drafts.slice(0, draftsExpanded ? drafts.length : FIRST_ROWS)
  const toggleItems = (): void => {
    if (role === 'output') setOutputsExpanded(value => !value)
    else setSourcesExpanded(value => !value)
  }
  const fold = (expanded: boolean, onToggle: () => void, count: number, title: SpaceKey): ReactNode => renderFactorySlot('conversation.session.panel.fold', {
    expanded,
    label: expanded ? t('resourcesShowLess') : t('resourcesShowMore', { count }),
    name: `${expanded ? t('resourcesShowLess') : t('resourcesShowMore', { count })} ${t(title)}`,
    onToggle,
  })
  const cursor = role === 'output' ? state.outputCursor : state.sourceCursor

  return (
    <div data-session-resources={role}>
      {drafts.length > 0 && <div className={css.groupLabel}>{t('resourcesDrafts')}</div>}
      {shownDrafts.map(item => <SessionResourceRow key={item.resourceId} name={item.name} meta={rowMeta(item)} />)}
      {drafts.length >= FIRST_ROWS + 2 && fold(draftsExpanded, () => { setDraftsExpanded(value => !value) }, drafts.length - FIRST_ROWS, 'resourcesDrafts')}
      {role === 'source' && drafts.length > 0 && items.length > 0 && <div className={css.groupLabel}>{t('resourcesSources')}</div>}
      {shownItems.map(item => <SessionResourceRow key={item.resourceId} name={item.name} meta={rowMeta(item)} />)}
      {items.length >= FIRST_ROWS + 2 && fold(role === 'output' ? outputsExpanded : sourcesExpanded, toggleItems, items.length - FIRST_ROWS, text.title)}
      {cursor !== null && (
        <button
          type="button"
          className={css.loadMore}
          disabled={state.moreLoading !== null}
          onClick={() => { void loadMore(role === 'output' ? 'outputs' : 'sources', cursor) }}
        >
          {t('resourcesLoadMore')}
        </button>
      )}
    </div>
  )
}
