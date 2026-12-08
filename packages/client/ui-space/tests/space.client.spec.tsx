// @vitest-environment jsdom
/** Asset-space page rendered with hand-built localized copy and an injected face. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { SpaceAssetView, SpaceCapabilities, SpacePage as SpaceAssetPage, SpacePreview } from '../src/client/api.ts'
import { SpacePage, type SpaceFace } from '../src/client/SpacePage.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

const t = makeTranslate(zh, commonZh)

const capabilities: SpaceCapabilities = {
  enabled: true,
  maxBytes: 100 * 1024 * 1024,
  quota: { usedBytes: 1024, reservedBytes: 0, limitBytes: 5 * 1024 * 1024 * 1024 },
  features: { folders: true, preview: true, trash: true, projects: true, outbox: true },
}

const asset: SpaceAssetView = {
  id: 'ast_1',
  name: '需求.xlsx',
  source: 'upload',
  folderId: '',
  favorite: false,
  status: 'ready',
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  version: { id: 'ver_1', ordinal: 1, size: 2048, mime: 'application/vnd.ms-excel', sha256: 'a'.repeat(64), createdAt: '2026-12-01T00:00:00.000Z' },
}

/**
 * Build one page face over fixed values.
 * @param page - assets returned by the listing.
 * @returns the face and its spies.
 */
function makeFace(
  page: SpaceAssetPage<SpaceAssetView> = { items: [asset], nextCursor: null },
): { face: SpaceFace; load: ReturnType<typeof vi.fn>; upload: ReturnType<typeof vi.fn>; trash: ReturnType<typeof vi.fn> } {
  const load = vi.fn(async () => ({ capabilities, folders: [], page }))
  const upload = vi.fn(async () => undefined)
  const trash = vi.fn(async () => undefined)
  const preview: SpacePreview = { kind: 'text', mime: 'text/plain', name: asset.name, sha256: 'a'.repeat(64), size: 2048, text: '预览内容' }
  const face: SpaceFace = {
    load,
    asset: async () => asset,
    versions: async () => [asset.version],
    takeLaunch: () => undefined,
    origins: async () => [],
    impact: async () => ({ assetId: asset.id, name: asset.name, projectBindings: [{ id: 'bnd-1', scopeId: 'proj-1' }], sessionBindings: [{ id: 'bnd-2', scopeId: 'ses-1' }], revision: 3 }),
    preview: async () => preview,
    contentUrl: () => '/content',
    downloadUrl: () => '/download',
    upload,
    createFolder: async () => undefined,
    update: async () => undefined,
    trash,
    restore: async () => undefined,
  }
  return { face, load, upload, trash }
}

describe('space page', () => {
  it('lists the signed-in user assets', async () => {
    const { face } = makeFace()
    render(<SpacePage t={t} {...face} />)
    expect(await screen.findByText('需求.xlsx')).toBeTruthy()
    expect(screen.getAllByText('我的上传').length).toBeGreaterThan(0)
  })

  it('shows the empty state for a new user', async () => {
    const { face } = makeFace({ items: [], nextCursor: null })
    render(<SpacePage t={t} {...face} />)
    expect(await screen.findByText('资料空间还是空的')).toBeTruthy()
  })

  it('renders an error with a retry that reloads', async () => {
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('暂不可用'))
      .mockResolvedValueOnce({ capabilities, folders: [], page: { items: [asset], nextCursor: null } })
    const { face } = makeFace()
    render(<SpacePage t={t} {...face} load={load} />)
    expect(await screen.findByRole('alert')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('需求.xlsx')).toBeTruthy()
  })

  it('notes a deleted source conversation without removing the download', async () => {
    const { face } = makeFace()
    render(<SpacePage t={t} {...face} origins={async () => [{ kind: 'chat', sessionId: 'ses-1', turnId: null, sourceDeleted: true }]} />)
    const nameNode = await screen.findByText(asset.name)
    fireEvent.click(nameNode.closest('button') as HTMLButtonElement)
    expect(await screen.findByText('来源对话已删除，已归档文件仍可下载。')).toBeTruthy()
    expect(screen.getByRole('link', { name: '下载' })).toBeTruthy()
  })

  it('opens a text preview and closes it with Escape', async () => {
    const { face } = makeFace()
    render(<SpacePage t={t} {...face} />)
    fireEvent.click(await screen.findByRole('button', { name: /需求\.xlsx/ }))
    expect(await screen.findByRole('dialog')).toBeTruthy()
    expect(await screen.findByText('预览内容')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  })

  it('uploads the selected file', async () => {
    const { face, upload } = makeFace()
    const { container } = render(<SpacePage t={t} {...face} />)
    await screen.findByText('需求.xlsx')
    const input = container.querySelector('input[type="file"]')
    expect(input).toBeTruthy()
    const file = new File(['body'], 'new.txt', { type: 'text/plain' })
    fireEvent.change(input as HTMLInputElement, { target: { files: [file] } })
    await waitFor(() => { expect(upload).toHaveBeenCalledWith(file, '') })
  })

  it('shows the reference impact before confirming a delete', async () => {
    const { face, trash } = makeFace()
    render(<SpacePage t={t} {...face} />)
    fireEvent.click(await screen.findByRole('button', { name: /需求\.xlsx/ }))
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: '移入回收站' }))
    expect(await screen.findByText('关联 1 个项目、1 条对话')).toBeTruthy()
    const confirm = screen.getAllByRole('button', { name: '移入回收站' })
    fireEvent.click(confirm[confirm.length - 1] as HTMLElement)
    await waitFor(() => { expect(trash).toHaveBeenCalledWith(asset.id, true, 3) })
  })

  it('filters by the AI-generated tab', async () => {
    const { face, load } = makeFace()
    render(<SpacePage t={t} {...face} />)
    await screen.findByText('需求.xlsx')
    fireEvent.click(screen.getByRole('button', { name: 'AI 生成' }))
    await waitFor(() => {
      expect(load).toHaveBeenCalledWith(expect.objectContaining({ source: 'delivery' }))
    })
  })

  it('opens the requested fixed version instead of the current one', async () => {
    const { face } = makeFace()
    const oldVersion = { ...asset.version, id: 'ver_old', ordinal: 1 }
    const currentVersion = { ...asset.version, id: 'ver_new', ordinal: 2 }
    const launched: SpaceFace = {
      ...face,
      asset: async () => ({ ...asset, version: currentVersion }),
      versions: async () => [currentVersion, oldVersion],
      takeLaunch: () => ({ assetId: asset.id, versionId: 'ver_old' }),
      preview: async () => ({ kind: 'text', mime: 'text/plain', name: asset.name, sha256: 'a'.repeat(64), size: 10, text: 'old version body' }),
      downloadUrl: versionId => `/download/${versionId}`,
    }
    render(<SpacePage t={t} {...launched} />)
    expect(await screen.findByText('历史版本 V1')).toBeTruthy()
    const link = await screen.findByRole('link', { name: '下载' })
    expect(link.getAttribute('href')).toBe('/download/ver_old')
  })
})
