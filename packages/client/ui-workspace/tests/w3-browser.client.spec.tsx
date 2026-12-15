// @vitest-environment jsdom
/**
 * W3 Web V2 sidebar rendered through the real plugin apply on SlotTestRuntime:
 * the two regions, filtering, pagination, project previews, and project-row
 * actions. The top navigation and project home live in their own specs.
 */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { syncedConfig, usePinnedBrowserLanguages, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, within } from '@testing-library/react'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { apply, inject } from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'
import { SECTION_HOOK_CONTEXT, SECTION_INJECT } from './section-scroller.client.ts'

usePinnedBrowserLanguages('zh-CN')

const t = makeTranslate(zh, commonZh)
const sid = (id: string): SessionId => id as SessionId
const wid = (id: string): WorkspaceId => id as WorkspaceId
const runtimes: SlotTestRuntime[] = []
const startSession = vi.fn()

type FrameProps = PropsRenderSlots<'sidebar.workspaces'>

function SidebarFrame({ renderSlot }: FrameProps) {
  return <>{renderSlot('sidebar.workspaces', { wide: true, expandSidebar: () => {} }, { hookContext: SECTION_HOOK_CONTEXT })}</>
}

afterEach(async () => {
  cleanup()
  localStorage.clear()
  while (runtimes.length > 0) {
    const runtime = runtimes.pop()
    if (runtime !== undefined) await runtime.dispose()
  }
  startSession.mockClear()
})
beforeEach(() => { startSession.mockClear() })

function workspace(id: string, title: string, sessionIds: readonly SessionId[], personal = false): WorkspaceView {
  return {
    workspaceId: wid(id),
    title,
    path: personal ? '/personal' : `/projects/${id}`,
    ...(personal ? { personal: true } : {}),
    sessionIds,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

async function addSession(
  runtime: SlotTestRuntime,
  id: string,
  title: string,
  updatedAt: number,
  overrides: Partial<SessionSummary> = {},
): Promise<void> {
  await runtime.sessions.add({
    id,
    summary: { title, displayTitle: title, updatedAt, ...overrides },
  })
}

async function createBrowser(seed: (runtime: SlotTestRuntime) => Promise<void>): Promise<SlotTestRuntime> {
  const runtime = await SlotTestRuntime.create()
  runtimes.push(runtime)
  runtime.ctx.provide('shortcuts', { register: () => () => {}, catalog: createSnapshotStore([]) })
  runtime.ctx.provide('layout', { selectPanel: vi.fn(), beginNavigation: () => new AbortController().signal })
  runtime.releaseWorkspaceSource()
  runtime.remote.provideNamespaces({ directoryPicker: {} })
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
  await seed(runtime)
  await runtime.root.declare({
    'sidebar.workspaces': { kind: 'single', scope: 'root', inject: SECTION_INJECT },
  } as never, SidebarFrame as never)
  await runtime.mount({ inject: [...inject], apply }, syncedConfig({ recentViewLimit: 10, w3WebV2: true }))
  vi.spyOn(runtime.ctx.uiWorkspace, 'startSession').mockImplementation(startSession)
  return runtime
}

describe('W3 Web V2 sidebar', () => {
  it('separates recent and projects and filters blank, archived, child, and side rows', async () => {
    const runtime = await createBrowser(async (rt) => {
      await addSession(rt, 'personal-1', '个人会话', 10)
      await addSession(rt, 'alpha-1', '项目会话', 20)
      await addSession(rt, 'branch', '顶层分支', 15, { parentId: sid('alpha-1') })
      await addSession(rt, 'blank', '空白会话', 99, { blank: true })
      await addSession(rt, 'archived', '归档会话', 90)
      await addSession(rt, 'child', '子任务', 80, { origin: 'subagent' })
      await addSession(rt, 'side', '侧向会话', 70, { origin: 'side' })
      await addSession(rt, 'beta-1', 'Beta 会话', 5)
      await addSession(rt, 'pinned-old', '置顶旧会话', 1)
      await rt.workspaces.update((draft) => {
        draft.items = [
          workspace('personal', '个人', [sid('personal-1')], true),
          workspace('alpha', 'Alpha', [
            sid('alpha-1'), sid('branch'), sid('blank'), sid('archived'), sid('child'), sid('side'), sid('pinned-old'),
          ]),
          workspace('beta', 'Beta', [sid('beta-1')]),
        ]
        draft.pinnedSessionIds = [sid('pinned-old')]
        draft.archivedSessionIds = [sid('archived')]
      })
    })
    const view = runtime.renderRoot()

    expect(view.container.querySelector('[data-w3-browser="v2"]')).not.toBeNull()
    const recent = view.getByRole('tree', { name: t('w3.recent') })
    const rows = within(recent).getAllByRole('treeitem')
    expect(rows.map(row => row.getAttribute('data-row-key'))).toEqual([
      'session:pinned-old', 'session:alpha-1', 'session:branch', 'session:personal-1', 'session:beta-1',
    ])
    expect(rows[0]?.getAttribute('title')).toBe('置顶旧会话 · Alpha')
    expect(rows[3]?.getAttribute('title')).toBe('个人会话 · 个人对话')
    expect(rows.some(row => row.getAttribute('data-row-key') === 'session:blank')).toBe(false)
    expect(rows.some(row => row.getAttribute('data-row-key') === 'session:archived')).toBe(false)
    expect(rows.some(row => row.getAttribute('data-row-key') === 'session:child')).toBe(false)
    expect(rows.some(row => row.getAttribute('data-row-key') === 'session:side')).toBe(false)
    expect(view.container.querySelectorAll('[data-project-id]')).toHaveLength(2)
    expect(view.container.querySelector('[data-project-id="personal"]')).toBeNull()
    expect(within(view.container.querySelector('[data-project-id="alpha"]') as HTMLElement)
      .getByRole('button', { name: /^Alpha$/u })).toBeTruthy()
  })

  it('caps recent at ten, appends twenty per Show more without duplicates, and caps one project preview at five', async () => {
    const personalIds = Array.from({ length: 35 }, (_, index) => sid(`personal-${String(index + 1)}`))
    const alphaIds = Array.from({ length: 7 }, (_, index) => sid(`alpha-${String(index + 1)}`))
    const runtime = await createBrowser(async (rt) => {
      for (const [index, id] of personalIds.entries()) {
        await addSession(rt, id, `个人 ${String(index + 1).padStart(2, '0')}`, index + 1)
      }
      for (const [index, id] of alphaIds.entries()) {
        await addSession(rt, id, `项目 ${String(index + 1).padStart(2, '0')}`, 100 + index)
      }
      await rt.workspaces.update((draft) => {
        draft.items = [
          workspace('personal', '个人', personalIds, true),
          workspace('alpha', 'Alpha', alphaIds),
        ]
      })
    })
    const view = runtime.renderRoot()
    const recent = view.getByRole('tree', { name: t('w3.recent') })
    const keys = (): string[] => within(recent).getAllByRole('treeitem').map(row => row.getAttribute('data-row-key') ?? '')
    expect(keys()).toHaveLength(10)
    expect(new Set(keys()).size).toBe(10)

    fireEvent.click(view.getByRole('button', { name: t('w3.showMore') }))
    expect(keys()).toHaveLength(30)
    expect(new Set(keys()).size).toBe(30)
    fireEvent.click(view.getByRole('button', { name: t('w3.showMore') }))
    expect(keys()).toHaveLength(42)
    expect(new Set(keys()).size).toBe(42)
    expect(view.queryByRole('button', { name: t('w3.showMore') })).toBeNull()

    const group = view.container.querySelector('[data-project-id="alpha"]') as HTMLElement
    const expand = within(group).getByRole('button', { name: t('w3.expandProject') })
    fireEvent.click(expand)
    expect(within(group).getByRole('button', { name: t('w3.collapseProject') }).getAttribute('aria-expanded')).toBe('true')
    expect(within(group).getAllByRole('treeitem')).toHaveLength(5)
  })

  it('routes the arrow, name, plus, and settings through separate project row controls', async () => {
    const runtime = await createBrowser(async (rt) => {
      await addSession(rt, 'alpha-1', '项目会话', 20)
      await addSession(rt, 'alpha-2', '另一个会话', 10)
      await addSession(rt, 'personal-1', '个人会话', 5)
      await rt.workspaces.update((draft) => {
        draft.items = [
          workspace('personal', '个人', [sid('personal-1')], true),
          workspace('alpha', 'Alpha', [sid('alpha-1'), sid('alpha-2')]),
        ]
      })
    })
    const view = runtime.renderRoot()
    const group = view.container.querySelector('[data-project-id="alpha"]') as HTMLElement

    fireEvent.click(within(group).getByRole('button', { name: t('w3.expandProject') }))
    expect(startSession).not.toHaveBeenCalled()
    expect(within(group).getAllByRole('treeitem')).toHaveLength(2)

    fireEvent.click(within(group).getByRole('button', { name: /^Alpha$/u }))
    expect(startSession).toHaveBeenLastCalledWith(wid('alpha'), { clearPreviousDraft: false })

    startSession.mockClear()
    fireEvent.click(within(group).getByRole('button', { name: t('actions.newSession.aria', { name: 'Alpha' }) }))
    expect(startSession).toHaveBeenCalledOnce()
    expect(startSession).toHaveBeenCalledWith(wid('alpha'), { clearPreviousDraft: false })

    startSession.mockClear()
    fireEvent.click(within(group).getByRole('button', { name: t('w3.projectSettings.aria', { name: 'Alpha' }) }))
    expect(startSession).toHaveBeenCalledOnce()
    expect(startSession).toHaveBeenCalledWith(wid('alpha'), { clearPreviousDraft: false })
  })

  it('chips equal Recent titles only when their owning scopes differ', async () => {
    const runtime = await createBrowser(async (rt) => {
      await addSession(rt, 'alpha-same', '同名会话', 30)
      await addSession(rt, 'beta-same', '同名会话', 20)
      await addSession(rt, 'alpha-repeat-one', '同项目重名', 15)
      await addSession(rt, 'alpha-repeat-two', '同项目重名', 14)
      await addSession(rt, 'personal-unique', '独立会话', 10)
      await rt.workspaces.update((draft) => {
        draft.items = [
          workspace('personal', '个人', [sid('personal-unique')], true),
          workspace('alpha', 'Alpha', [sid('alpha-same'), sid('alpha-repeat-one'), sid('alpha-repeat-two')]),
          workspace('beta', 'Beta', [sid('beta-same')]),
        ]
      })
    })
    const view = runtime.renderRoot()
    const recent = view.getByRole('tree', { name: t('w3.recent') })
    const row = (id: string): HTMLElement => recent.querySelector(`[data-row-key="session:${id}"]`) as HTMLElement
    expect(within(row('alpha-same')).getByText('Alpha')).toBeTruthy()
    expect(within(row('beta-same')).getByText('Beta')).toBeTruthy()
    expect(within(row('alpha-repeat-one')).queryByText('Alpha')).toBeNull()
    expect(within(row('alpha-repeat-two')).queryByText('Alpha')).toBeNull()
    expect(within(row('personal-unique')).queryByText(t('personal.title'))).toBeNull()
    expect(row('alpha-same').getAttribute('title')).toContain('Alpha')
    expect(row('personal-unique').getAttribute('title')).toContain(t('personal.title'))
  })
})
