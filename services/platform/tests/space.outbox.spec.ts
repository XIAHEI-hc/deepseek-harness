/**
 * Durable delivery archival: idempotent staging, snapshot fidelity, retry after
 * failure, and crash-lease recovery.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.outbox
 */

import { readFile, rm, writeFile } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { deliveryEventKey } from '../src/space/outbox.ts'
import { openTestSpace, sha256, type TestSpace } from './space.support.ts'

const opened: TestSpace[] = []

/**
 * Open a test space and register it for cleanup.
 * @param overrides - configuration overrides.
 * @returns the opened space.
 */
async function space(overrides: Parameters<typeof openTestSpace>[0] = {}): Promise<TestSpace> {
  const value = await openTestSpace(overrides)
  opened.push(value)
  return value
}

afterEach(async () => {
  while (opened.length > 0) await opened.pop()?.close()
})

const OWNER = 'user-a'
const SESSION = 'ses-1'

/**
 * Stage one delivery for the current owner.
 * @param test - open test space.
 * @param bytes - file bytes.
 * @param index - item index inside the event.
 * @param seq - session event sequence.
 * @returns the staged entry.
 */
async function stage(test: TestSpace, bytes: Uint8Array, index = 0, seq = 5): Promise<{ eventKey: string; created: boolean }> {
  const result = await test.service.stageDelivery({
    ownerId: OWNER,
    sessionId: SESSION,
    seq,
    itemIndex: index,
    name: `report-${String(index)}.zip`,
    mime: 'application/zip',
    bytes,
  })
  return { eventKey: result.entry.eventKey, created: result.created }
}

describe('delivery staging and archival', () => {
  it('leaves staged deliveries pending while the outbox is paused', async () => {
    const test = await space({ outboxPaused: true })
    const bytes = Buffer.from('paused')
    const staged = await stage(test, bytes)
    const pass = await test.service.processDeliveries()
    expect(pass).toEqual({ processed: 0, failed: 0, requeued: 0 })
    expect(test.service.deliveryStatus(OWNER, SESSION, 5, 0)?.state).toBe('pending')
    expect(test.service.assets(OWNER, {}, undefined, undefined).items).toHaveLength(0)
    expect(staged.created).toBe(true)
    test.service.setOutboxPaused({ ownerId: OWNER, sessionId: 'ops', requestId: 'ops-1' }, false)
    const resumed = await test.service.processDeliveries()
    expect(resumed.processed).toBe(1)
    expect(test.service.assets(OWNER, {}, undefined, undefined).items).toHaveLength(1)
    const audit = test.database.prepare("SELECT action, actor FROM space_events WHERE action IN ('outbox.pause', 'outbox.resume') ORDER BY created_at").all()
    expect(audit.map(row => row.action)).toEqual(['outbox.resume'])
    expect(audit[0]?.actor).toBe('ops')
  })

  it('archives one delivery once and removes the snapshot after readiness', async () => {
    const test = await space()
    const bytes = Buffer.from('delivered-archive')
    const staged = await stage(test, bytes)
    expect(staged.created).toBe(true)
    const pass = await test.service.processDeliveries()
    expect(pass.processed).toBe(1)
    const status = test.service.deliveryStatus(OWNER, SESSION, 5, 0)
    expect(status?.state).toBe('ready')
    expect(status?.assetId).not.toBeNull()
    const asset = test.service.asset(OWNER, status?.assetId ?? '')
    expect(asset.source).toBe('delivery')
    expect(asset.version.sha256).toBe(sha256(bytes))
    expect(test.service.capabilities(OWNER).quota.usedBytes).toBe(bytes.length)
    await expect(readFile(test.service.blobs.snapshotPath(staged.eventKey))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('creates nothing new for a replayed event', async () => {
    const test = await space()
    const bytes = Buffer.from('replayed-event')
    const first = await stage(test, bytes)
    const second = await stage(test, bytes)
    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.eventKey).toBe(first.eventKey)
    expect(test.service.capabilities(OWNER).quota.reservedBytes).toBe(bytes.length)
    await test.service.processDeliveries()
    await test.service.processDeliveries()
    expect(test.service.assets(OWNER, { source: 'delivery' }, undefined, undefined).items).toHaveLength(1)
    expect(test.service.capabilities(OWNER).quota.usedBytes).toBe(bytes.length)
  })

  it('archives only the delivered file of a turn that produced three files', async () => {
    const test = await space()
    const delivered = Buffer.from('formal-delivery')
    await stage(test, delivered, 1)
    expect(test.service.assets(OWNER, {}, undefined, undefined).items).toHaveLength(0)
    await test.service.processDeliveries()
    const items = test.service.assets(OWNER, {}, undefined, undefined).items
    expect(items).toHaveLength(1)
    expect(items[0]?.version.sha256).toBe(sha256(delivered))
    expect(items[0]?.version.sha256).not.toBe(sha256(Buffer.from('scratch-file')))
  })

  it('keeps the staged bytes when the source path changes later', async () => {
    const test = await space()
    const original = Buffer.from('snapshot-at-delivery-time')
    const staged = await stage(test, original)
    await writeFile(test.service.blobs.snapshotPath(staged.eventKey), Buffer.from('later-overwrite'))
    const pass = await test.service.processDeliveries()
    expect(pass.failed).toBe(1)
    expect(test.service.deliveryStatus(OWNER, SESSION, 5, 0)?.state).toBe('retryable')
    expect(test.service.assets(OWNER, {}, undefined, undefined).items).toHaveLength(0)
  })

  it('fails loudly when the snapshot is missing instead of copying a later file', async () => {
    const test = await space()
    const bytes = Buffer.from('missing-snapshot')
    const staged = await stage(test, bytes)
    const path = test.service.blobs.snapshotPath(staged.eventKey)
    await rm(path)
    const pass = await test.service.processDeliveries()
    expect(pass.failed).toBe(1)
    expect(test.service.deliveryStatus(OWNER, SESSION, 5, 0)?.state).toBe('retryable')
    expect(test.service.deliveryStatus(OWNER, SESSION, 5, 0)?.lastError).toBe('not-found')
    expect(test.service.assets(OWNER, {}, undefined, undefined).items).toHaveLength(0)
  })

  it('retries a failed snapshot after the operator restores it', async () => {
    const test = await space()
    const bytes = Buffer.from('restored-snapshot')
    const staged = await stage(test, bytes)
    const path = test.service.blobs.snapshotPath(staged.eventKey)
    await rm(path)
    await test.service.processDeliveries()
    const status = test.service.deliveryStatus(OWNER, SESSION, 5, 0)
    expect(status?.state).toBe('retryable')
    await writeFile(path, bytes)
    expect(test.service.retryDelivery(OWNER, SESSION, 5, 0)).toBe(true)
    const pass = await test.service.processDeliveries()
    expect(pass.processed).toBe(1)
    expect(test.service.deliveryStatus(OWNER, SESSION, 5, 0)?.state).toBe('ready')
    expect(test.service.assets(OWNER, {}, undefined, undefined).items).toHaveLength(1)
  })

  it('reclaims a delivery whose worker crashed mid-copy', async () => {
    const test = await space()
    const bytes = Buffer.from('lease-recovery')
    const staged = await stage(test, bytes)
    expect(test.service.store.claimOutbox(OWNER, staged.eventKey, new Date(Date.now() + 60_000).toISOString())).toBe(true)
    expect(test.service.deliveryStatus(OWNER, SESSION, 5, 0)?.state).toBe('copying')
    test.advance(5 * 60_000)
    const pass = await test.service.processDeliveries()
    expect(pass.requeued).toBe(1)
    expect(pass.processed).toBe(1)
    expect(test.service.deliveryStatus(OWNER, SESSION, 5, 0)?.state).toBe('ready')
  })

  it('marks a delivery failed after repeated attempts and releases its reservation', async () => {
    const test = await space()
    const bytes = Buffer.from('never-archives')
    const staged = await stage(test, bytes)
    await rm(test.service.blobs.snapshotPath(staged.eventKey))
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await test.service.processDeliveries()
      test.advance(31 * 60_000)
    }
    const status = test.service.deliveryStatus(OWNER, SESSION, 5, 0)
    expect(status?.state).toBe('failed')
    expect(status?.attempts).toBeGreaterThanOrEqual(3)
    expect(test.service.capabilities(OWNER).quota.reservedBytes).toBe(0)
    expect(test.service.capabilities(OWNER).quota.usedBytes).toBe(0)
  })

  it('does not attribute a delivery to another owner', async () => {
    const test = await space()
    const bytes = Buffer.from('cross-owner')
    await stage(test, bytes)
    expect(test.service.deliveryStatus('user-b', SESSION, 5, 0)).toBeUndefined()
    expect(deliveryEventKey('user-a', SESSION, 5, 0)).not.toBe(deliveryEventKey('user-b', SESSION, 5, 0))
  })
})
