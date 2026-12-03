// @vitest-environment jsdom
/** Project material dialog rendered with hand-built props over a test-owned request source. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ProjectFileView, WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { GlobalStandardProps, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { allowAllAccess, bindSnapshotSelector, contextMenuHook, makeTranslate, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ProjectFilesRequest } from '../src/client/contract/slots.ts'
import { ProjectFilesDialog } from '../src/client/rows/ProjectFilesDialog.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

const t: PropsLocale<'workspace'>['t'] = makeTranslate(zh, commonZh)
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })
function hook<T>(snapshot: T) {
  return function select<S>(selector: (state: T) => S): S { return selector(snapshot) }
}
const standard: GlobalStandardProps = {
  useSessions: hook({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }),
  useSessionStatus: hook(new Map()),
  useSessionRetainInfo: () => undefined,
  usePanelInfo,
  useContextMenu: contextMenuHook(),
  useResource,
  useWorkspaces: hook({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }),
  ...allowAllAccess,
  ...responsiveHooks(),
  ...themeHooks(),
}

const wid = (id: string): WorkspaceId => id as WorkspaceId
const stored = (id: string, name: string): ProjectFileView => ({
  fileId: id,
  name,
  path: `.dsh-project-files/${id}/${name}`,
  size: 4,
  addedAt: '2026-01-01T00:00:00.000Z',
})

function dialog(share: Partial<Parameters<typeof ProjectFilesDialog>[0]> = {}) {
  const request = createSnapshotStore<ProjectFilesRequest | null>(null)
  const settleProjectFiles = vi.fn(() => { request.set(null) })
  const loadProjectFiles = vi.fn(async () => [stored('file-1', '说明.txt')])
  const addProjectFile = vi.fn(async (input: { name: string; contentBase64: string }) => stored('file-2', input.name))
  const readProjectFile = vi.fn(async (_workspaceId: WorkspaceId, fileId: string) => ({
    file: stored(fileId, '说明.txt'),
    contentBase64: btoa('blue'),
  }))
  render(
    <ProjectFilesDialog
      {...standard}
      t={t}
      useProjectFilesRequest={bindSnapshotSelector(request)}
      settleProjectFiles={settleProjectFiles}
      loadProjectFiles={loadProjectFiles}
      addProjectFile={addProjectFile}
      readProjectFile={readProjectFile}
      {...share}
    />,
  )
  return {
    ask: (workspaceId = 'project-1', title = '项目一') => {
      act(() => { request.set({ workspaceId: wid(workspaceId), title }) })
    },
    settleProjectFiles, loadProjectFiles, addProjectFile, readProjectFile,
  }
}

describe('ProjectFilesDialog', () => {
  it('loads and lists the material versions of the requested project', async () => {
    const d = dialog()
    expect(screen.queryByRole('dialog')).toBeNull()
    d.ask()
    await waitFor(() => { expect(d.loadProjectFiles).toHaveBeenCalledWith(wid('project-1')) })
    expect(await screen.findByText('说明.txt')).toBeTruthy()
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('adds one local file as a new version with its base64 bytes', async () => {
    const d = dialog()
    d.ask()
    await screen.findByText('说明.txt')
    const input = screen.getByTestId('project-file-input')
    fireEvent.change(input, { target: { files: [new File(['blue'], '说明.txt', { type: 'text/plain' })] } })
    await waitFor(() => { expect(d.addProjectFile).toHaveBeenCalledOnce() })
    const request = d.addProjectFile.mock.calls[0]![0]
    expect(request).toMatchObject({
      workspaceId: 'project-1',
      name: '说明.txt',
      contentBase64: btoa('blue'),
    })
    await waitFor(() => { expect(screen.getAllByText('说明.txt')).toHaveLength(2) })
  })

  it('downloads a stored version and releases its object URL', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const createObjectURL = vi.fn(() => 'blob:project-file')
    const revokeObjectURL = vi.fn()
    const original = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL }
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL
    try {
      const d = dialog()
      d.ask()
      await screen.findByText('说明.txt')
      fireEvent.click(screen.getByRole('button', { name: '下载' }))
      await waitFor(() => { expect(d.readProjectFile).toHaveBeenCalledWith(wid('project-1'), 'file-1') })
      expect(createObjectURL).toHaveBeenCalledOnce()
      expect(click).toHaveBeenCalledOnce()
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:project-file')
    } finally {
      URL.createObjectURL = original.createObjectURL
      URL.revokeObjectURL = original.revokeObjectURL
      click.mockRestore()
    }
  })

  it('reports a failed load and still closes', async () => {
    const d = dialog({ loadProjectFiles: vi.fn(async () => { throw new Error('denied') }) })
    d.ask()
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '无法加载项目资料。')
    fireEvent.click(screen.getAllByRole('button', { name: '关闭' })[0]!)
    expect(d.settleProjectFiles).toHaveBeenCalledOnce()
  })
})
