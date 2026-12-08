// @vitest-environment jsdom
/** Delivery-card action states over a hand-built injected face. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { SpaceDeliveryStatus } from '../src/client/api.ts'
import { DeliverySpaceAction } from '../src/client/DeliverySpaceAction.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(cleanup)

const t = makeTranslate(zh, commonZh)
const actionUrl = '/present?sessionId=ses-1&seq=3&index=0'

/**
 * Build one delivery status.
 * @param overrides - fields to replace.
 * @returns the status.
 */
function status(overrides: Partial<SpaceDeliveryStatus> = {}): SpaceDeliveryStatus {
  return {
    eventKey: 'a'.repeat(32),
    sessionId: 'ses-1',
    seq: 3,
    itemIndex: 0,
    state: 'ready',
    assetId: 'ast_1',
    versionId: 'ver_1',
    lastError: null,
    ...overrides,
  }
}

describe('delivery card action', () => {
  it('links a ready delivery to its version download', async () => {
    render(<DeliverySpaceAction t={t} actionUrl={actionUrl} lookup={async () => status()} retry={async () => false} downloadUrl={versionId => `/download/${versionId}`} openSource={() => {}} workspaces={async () => [{ workspaceId: 'ws-1', name: 'Research' }]} useInNewConversation={async () => true} />)
    const link = await screen.findByRole('link', { name: '在资料空间打开' })
    expect(link.getAttribute('href')).toBe('/download/ver_1')
  })

  it('shows the pending state', async () => {
    render(<DeliverySpaceAction t={t} actionUrl={actionUrl} lookup={async () => status({ state: 'copying', versionId: null })} retry={async () => false} downloadUrl={() => ''} openSource={() => {}} workspaces={async () => []} useInNewConversation={async () => true} />)
    expect(await screen.findByText('正在归档…')).toBeTruthy()
  })

  it('shows a failed delivery and retries it', async () => {
    const lookup = vi.fn()
      .mockResolvedValueOnce(status({ state: 'failed', versionId: null, lastError: 'not-found' }))
      .mockResolvedValueOnce(status())
    const retry = vi.fn(async () => true)
    render(<DeliverySpaceAction t={t} actionUrl={actionUrl} lookup={lookup} retry={retry} downloadUrl={versionId => `/download/${versionId}`} openSource={() => {}} workspaces={async () => [{ workspaceId: 'ws-1', name: 'Research' }]} useInNewConversation={async () => true} />)
    fireEvent.click(await screen.findByRole('button', { name: '重试归档' }))
    await waitFor(() => { expect(retry).toHaveBeenCalledWith(actionUrl) })
    expect(await screen.findByRole('link', { name: '在资料空间打开' })).toBeTruthy()
  })

  it('returns to the source and uses the version in a new conversation', async () => {
    const openSource = vi.fn()
    const useInNewConversation = vi.fn(async () => true)
    render(<DeliverySpaceAction t={t} actionUrl={actionUrl} lookup={async () => status()} retry={async () => false} downloadUrl={versionId => `/download/${versionId}`} openSource={openSource} workspaces={async () => [{ workspaceId: 'ws-1', name: 'Research' }]} useInNewConversation={useInNewConversation} />)
    fireEvent.click(await screen.findByRole('button', { name: '返回来源' }))
    expect(openSource).toHaveBeenCalledWith(actionUrl)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'ws-1' } })
    fireEvent.click(screen.getByRole('button', { name: '在新对话使用' }))
    await waitFor(() => { expect(useInNewConversation).toHaveBeenCalledWith(actionUrl, 'ver_1', 'ws-1') })
  })

  it('renders nothing before a delivery row exists', async () => {
    const { container } = render(<DeliverySpaceAction t={t} actionUrl={actionUrl} lookup={async () => undefined} retry={async () => false} downloadUrl={() => ''} openSource={() => {}} workspaces={async () => []} useInNewConversation={async () => true} />)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(container.textContent).toBe('')
  })

  it('requires an explicit target workspace before reuse', async () => {
    const useInNewConversation = vi.fn(async () => false)
    render(<DeliverySpaceAction t={t} actionUrl={actionUrl} lookup={async () => status()} retry={async () => false} downloadUrl={() => ''} openSource={() => {}} workspaces={async () => [{ workspaceId: 'ws-1', name: 'Research' }]} useInNewConversation={useInNewConversation} />)
    const button = await screen.findByRole('button', { name: '在新对话使用' })
    expect((button as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'ws-1' } })
    expect((button as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(button)
    await waitFor(() => { expect(useInNewConversation).toHaveBeenCalledTimes(1) })
  })
})
