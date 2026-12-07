// @vitest-environment jsdom
/** Composer asset picker: draft-only selection, cancel, removal, and escape. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { SpaceAssetView, SpaceSelection } from '../src/client/api.ts'
import { ComposerSpacePicker, type ComposerSpacePickerFace } from '../src/client/ComposerSpacePicker.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

const t = makeTranslate(zh, commonZh)

/** Validation face used by the picker tests. */
type Validate = (
  versionIds: readonly string[],
) => Promise<readonly { readonly versionId: string; readonly ok: boolean; readonly reason?: string }[]>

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
  version: { id: 'ver_1', ordinal: 1, size: 1024, mime: 'application/octet-stream', sha256: 'a'.repeat(64), createdAt: '2026-12-01T00:00:00.000Z' },
}

/**
 * Build one picker face.
 * @param selections - initial selections.
 * @returns the face and its spies.
 */
function makeFace(
  selections: readonly SpaceSelection[] = [],
  validate: Validate = async versionIds => versionIds.map(versionId => ({ versionId, ok: true })),
): { face: ComposerSpacePickerFace; add: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> } {
  const selected: SpaceSelection = {
    id: 'sel_1',
    sessionId: 'ses-1',
    assetId: 'ast_1',
    versionId: 'ver_1',
    draftId: null,
    expiresAt: '2026-12-02T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
  }
  const add = vi.fn(async (versionIds: readonly string[]) => versionIds.map((versionId, index) => ({ ...selected, id: `sel_new_${String(index)}`, versionId })))
  const remove = vi.fn(async () => true)
  return {
    face: {
      list: async () => [asset],
      selections: async () => selections,
      add,
      validate,
      remove,
    },
    add,
    remove,
  }
}

describe('composer space picker', () => {
  it('shows the selected count and adds checked versions', async () => {
    const { face, add } = makeFace()
    render(<ComposerSpacePicker t={t} {...face} />)
    fireEvent.click(await screen.findByRole('button', { name: '资料空间' }))
    fireEvent.click(await screen.findByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '创建' }))
    await waitFor(() => { expect(add).toHaveBeenCalledWith(['ver_1']) })
    expect(await screen.findByRole('button', { name: /资料空间 · 1/ })).toBeTruthy()
  })

  it('does not create a selection when cancelled', async () => {
    const { face, add } = makeFace()
    render(<ComposerSpacePicker t={t} {...face} />)
    fireEvent.click(await screen.findByRole('button', { name: '资料空间' }))
    fireEvent.click(await screen.findByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(add).not.toHaveBeenCalled()
  })

  it('removes one selected chip', async () => {
    const selection: SpaceSelection = {
      id: 'sel_1',
      sessionId: 'ses-1',
      assetId: 'ast_1',
      versionId: 'ver_1',
      draftId: null,
      expiresAt: '2026-12-02T00:00:00.000Z',
      createdAt: '2026-12-01T00:00:00.000Z',
    }
    const { face, remove } = makeFace([selection])
    render(<ComposerSpacePicker t={t} {...face} />)
    fireEvent.click(await screen.findByRole('button', { name: '移除所选资料' }))
    await waitFor(() => { expect(remove).toHaveBeenCalledWith('sel_1') })
    await waitFor(() => { expect(screen.queryByRole('button', { name: '移除所选资料' })).toBeNull() })
  })

  it('keeps the draft and reports an invalid selection per item', async () => {
    const { face, add } = makeFace([], async versionIds => versionIds.map(versionId => ({ versionId, ok: false, reason: 'not-ready' })))
    render(<ComposerSpacePicker t={t} {...face} />)
    fireEvent.click(await screen.findByRole('button', { name: '资料空间' }))
    fireEvent.click(await screen.findByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '创建' }))
    expect(await screen.findByText('有 1 项已失效，未加入本次选择。')).toBeTruthy()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(add).not.toHaveBeenCalled()
  })

  it('closes the popover with Escape without adding', async () => {
    const { face, add } = makeFace()
    render(<ComposerSpacePicker t={t} {...face} />)
    fireEvent.click(await screen.findByRole('button', { name: '资料空间' }))
    expect(await screen.findByRole('dialog')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    expect(add).not.toHaveBeenCalled()
  })
})
