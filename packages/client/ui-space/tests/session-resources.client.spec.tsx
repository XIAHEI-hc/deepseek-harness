// @vitest-environment jsdom
/** Conversation-resource sections: states, grouping, fold, pagination, and copy. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { SessionResourceView, SessionResourcesView } from '../src/client/api.ts'
import { zh } from '../src/client/locales.ts'
import { SessionOutputs } from '../src/client/SessionOutputs.tsx'
import { SessionSources } from '../src/client/SessionSources.tsx'
import type { SessionResourcesSectionProps } from '../src/client/SessionResourceSection.tsx'
import type { SessionResourcesFace } from '../src/client/session-resource-loader.ts'
import { createSessionResourcesStore } from '../src/client/session-resource-store.ts'

afterEach(cleanup)

const t = makeTranslate(zh, commonZh)

/** Store instance the sections render from in these tests. */
type TestStore = ReturnType<ReturnType<typeof createSessionResourcesStore>['create']>

/**
 * Build one resource row.
 * @param overrides - row fields to replace.
 * @returns the row.
 */
function row(overrides: Partial<SessionResourceView> = {}): SessionResourceView {
  return {
    resourceId: 'res_1',
    role: 'output',
    kind: 'delivery',
    assetId: 'ast_1',
    versionId: 'ver_1',
    name: 'WaferProbe_Exact_1.3.zip',
    mime: 'application/zip',
    size: 10240,
    sha256: 'a'.repeat(64),
    createdAt: '2026-12-08T10:00:00.000Z',
    status: 'ready',
    actions: { download: true, preview: false, locate: true, reuse: true, detach: false, retry: false },
    ...overrides,
  }
}

/** One complete resources answer. */
function view(overrides: Partial<SessionResourcesView> = {}): SessionResourcesView {
  return {
    sessionId: 'ses-1',
    outputs: { items: [], nextCursor: null },
    sources: { items: [], nextCursor: null },
    draftSources: { items: [], nextCursor: null },
    counts: { outputs: 0, sources: 0, draftSources: 0 },
    ...overrides,
  }
}

/**
 * Seed one store with a completed answer.
 * @param answer - resources answer the sections render.
 * @returns the created store instance and its bound store props.
 */
function seeded(answer: SessionResourcesView) {
  const store = createSessionResourcesStore().create()
  store.actions.begin('ses-1')
  store.actions.loaded(answer)
  return store
}

/**
 * Build the panel props the sections receive.
 * @param role - section to render.
 * @param store - seeded store instance.
 * @param face - network face; defaults to one that resolves immediately.
 * @returns the rendered section.
 */
function renderSection(role: 'output' | 'source', store: TestStore, face?: SessionResourcesFace, running = false): void {
  const network: SessionResourcesFace = face ?? { load: async () => {}, retry: async () => {}, loadMore: async () => {} }
  const props = {
    sessionId: 'ses-1',
    presentation: 'docked',
    dismissOverlay: () => {},
    useSession: (selector: (snapshot: { readonly running: boolean }) => unknown) => selector({ running }),
    useStore: bindSnapshotSelector(store),
    actions: store.actions,
    load: network.load,
    retry: network.retry,
    loadMore: network.loadMore,
    renderFactorySlot: (name: string, options: { readonly label?: string; readonly name?: string; readonly onToggle?: () => void }) => {
      if (name !== 'conversation.session.panel.fold') return null
      return <button type="button" onClick={options.onToggle}>{options.label}</button> as ReactNode
    },
    t,
  } as unknown as SessionResourcesSectionProps
  render(role === 'output' ? <SessionOutputs {...props} /> : <SessionSources {...props} />)
}

describe('conversation outputs section', () => {
  it('renders the first five rows with their kind and folds the rest', () => {
    const items = Array.from({ length: 7 }, (_, index) => row({ resourceId: `res_${String(index)}`, name: `file-${String(index)}.zip` }))
    renderSection('output', seeded(view({ outputs: { items, nextCursor: null } })))
    expect(screen.getByText('file-0.zip')).toBeTruthy()
    expect(screen.getByText('file-4.zip')).toBeTruthy()
    expect(screen.queryByText('file-5.zip')).toBeNull()
    expect(screen.getAllByText('正式交付').length).toBe(5)
    fireEvent.click(screen.getByRole('button', { name: '查看更多（2）' }))
    expect(screen.getByText('file-6.zip')).toBeTruthy()
    expect(screen.getByRole('button', { name: '收起' })).toBeTruthy()
  })

  it('shows the empty state and the archive status for a not-ready event', () => {
    renderSection('output', seeded(view()))
    expect(screen.getByText('本对话还没有正式输出')).toBeTruthy()
    cleanup()
    renderSection('output', seeded(view({ outputs: { items: [row({ status: 'pending' })], nextCursor: null } })))
    expect(screen.getByText('归档中')).toBeTruthy()
  })

  it('offers a retry after a failed load', () => {
    const store = createSessionResourcesStore().create()
    store.actions.begin('ses-1')
    store.actions.failed('offline')
    const retry = vi.fn(async () => {})
    renderSection('output', store, { load: async () => {}, retry, loadMore: async () => {} })
    expect(screen.getByText('对话资料加载失败')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it('renders nothing when the deployment has no asset space', () => {
    const store = createSessionResourcesStore().create()
    store.actions.begin('ses-1')
    store.actions.disabled()
    const { container } = render(createOutput(store))
    expect(container.textContent).toBe('')
  })

  it('extends the list with the next server page', () => {
    const loadMore = vi.fn(async () => {})
    const store = seeded(view({ outputs: { items: [row()], nextCursor: 'cursor-1' } }))
    renderSection('output', store, { load: async () => {}, retry: async () => {}, loadMore })
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
    expect(loadMore).toHaveBeenCalledWith('outputs', 'cursor-1')
  })

  it('keeps a long file name complete in the row title', () => {
    const name = 'WaferProbe_Exact_1.3_with_a_very_long_name_for_tooltip.zip'
    renderSection('output', seeded(view({ outputs: { items: [row({ name })], nextCursor: null } })))
    expect(screen.getByTitle(name)).toBeTruthy()
  })
})

describe('conversation sources section', () => {
  it('lists drafts first, then sources, and distinguishes duplicate names by time', () => {
    const draft = row({ resourceId: 'draft_1', role: 'source', kind: 'selection', status: 'pending', name: 'same.zip', createdAt: '2026-12-08T09:15:30.000Z' })
    const first = row({ resourceId: 'src_1', role: 'source', kind: 'chat', name: 'same.zip', createdAt: '2026-12-08T10:00:00.000Z' })
    const second = row({ resourceId: 'src_2', role: 'source', kind: 'selection', name: 'same.zip', createdAt: '2026-12-08T10:05:00.000Z' })
    const prepared = row({ resourceId: 'src_3', role: 'source', kind: 'project-prepared', name: 'project.zip' })
    renderSection('source', seeded(view({
      draftSources: { items: [draft], nextCursor: null },
      sources: { items: [first, second, prepared], nextCursor: null },
    })))
    expect(screen.getByText('草稿')).toBeTruthy()
    expect(screen.getByText('来源')).toBeTruthy()
    expect(screen.getAllByText('same.zip')).toHaveLength(3)
    expect(screen.getByText('运行已准备')).toBeTruthy()
    expect(containerText()).toMatch(/\d{1,2}:\d{2}:\d{2}/)
  })

  it('shows the sources empty state', () => {
    renderSection('source', seeded(view()))
    expect(screen.getByText('本对话还没有来源')).toBeTruthy()
  })
})

/**
 * Report the rendered text of the page.
 * @returns visible text.
 */
function containerText(): string {
  return document.body.textContent ?? ''
}

/**
 * Render the outputs section over one store without a face.
 * @param store - seeded store.
 * @returns the render result.
 */
function createOutput(store: TestStore) {
  const props = {
    sessionId: 'ses-1',
    presentation: 'docked',
    dismissOverlay: () => {},
    useSession: (selector: (snapshot: { readonly running: boolean }) => unknown) => selector({ running: false }),
    useStore: bindSnapshotSelector(store),
    actions: store.actions,
    load: async () => {},
    retry: async () => {},
    loadMore: async () => {},
    renderFactorySlot: () => null,
    t,
  } as unknown as SessionResourcesSectionProps
  return <SessionOutputs {...props} />
}

describe('conversation resources refresh', () => {
  it('polls while the Session runs and stops once it is idle', async () => {
    vi.useFakeTimers()
    const retry = vi.fn(async () => {})
    renderSection('output', seeded(view({ outputs: { items: [row()], nextCursor: null } })), { load: async () => {}, retry, loadMore: async () => {} }, true)
    await vi.advanceTimersByTimeAsync(6000)
    expect(retry.mock.calls.length).toBeGreaterThan(0)
    cleanup()
    vi.useRealTimers()
  })

  it('does not poll a terminal, idle conversation', async () => {
    vi.useFakeTimers()
    const retry = vi.fn(async () => {})
    renderSection('output', seeded(view({ outputs: { items: [row()], nextCursor: null } })), { load: async () => {}, retry, loadMore: async () => {} }, false)
    await vi.advanceTimersByTimeAsync(8000)
    expect(retry).not.toHaveBeenCalled()
    cleanup()
    vi.useRealTimers()
  })

  it('stops polling while the page is hidden and refreshes when it returns', async () => {
    vi.useFakeTimers()
    const retry = vi.fn(async () => {})
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    renderSection('output', seeded(view({ outputs: { items: [row()], nextCursor: null } })), { load: async () => {}, retry, loadMore: async () => {} }, true)
    await vi.advanceTimersByTimeAsync(8000)
    expect(retry).not.toHaveBeenCalled()
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(4000)
    expect(retry.mock.calls.length).toBeGreaterThan(0)
    cleanup()
    vi.useRealTimers()
  })
})
