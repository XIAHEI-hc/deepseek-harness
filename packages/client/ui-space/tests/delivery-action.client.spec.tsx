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
    render(<DeliverySpaceAction t={t} actionUrl={actionUrl} lookup={async () => status()} retry={async () => false} downloadUrl={versionId => `/download/${versionId}`} />)
    const link = await screen.findByRole('link', { name: '在资料空间打开' })
    expect(link.getAttribute('href')).toBe('/download/ver_1')
  })

  it('shows the pending state', async () => {
    render(<DeliverySpaceAction t={t} actionUrl={actionUrl} lookup={async () => status({ state: 'copying', versionId: null })} retry={async () => false} downloadUrl={() => ''} />)
    expect(await screen.findByText('正在归档…')).toBeTruthy()
  })

  it('shows a failed delivery and retries it', async () => {
    const lookup = vi.fn()
      .mockResolvedValueOnce(status({ state: 'failed', versionId: null, lastError: 'not-found' }))
      .mockResolvedValueOnce(status())
    const retry = vi.fn(async () => true)
    render(<DeliverySpaceAction t={t} actionUrl={actionUrl} lookup={lookup} retry={retry} downloadUrl={versionId => `/download/${versionId}`} />)
    fireEvent.click(await screen.findByRole('button', { name: '重试归档' }))
    await waitFor(() => { expect(retry).toHaveBeenCalledWith(actionUrl) })
    expect(await screen.findByRole('link', { name: '在资料空间打开' })).toBeTruthy()
  })

  it('renders nothing before a delivery row exists', async () => {
    const { container } = render(<DeliverySpaceAction t={t} actionUrl={actionUrl} lookup={async () => undefined} retry={async () => false} downloadUrl={() => ''} />)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(container.textContent).toBe('')
  })
})
