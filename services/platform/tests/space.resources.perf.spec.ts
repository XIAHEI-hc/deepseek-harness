/**
 * Conversation resource query performance evidence: 1000 archived rows for one
 * conversation, first page of 50, measured thirty times on the local SQLite
 * deployment. It also captures the SQLite version and the query planner's
 * index use so the report can state the environment and plan.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.resources.perf
 */
import { hrtime } from 'node:process'
import { describe, expect, it } from 'vitest'
import { deliveryEventKey } from '../src/space/outbox.ts'
import { actor, openTestSpace, type TestSpace } from './space.support.ts'

/** Archived rows seeded for the measurement. */
const ROWS = 1000

/**
 * Stage and archive one delivery so its fixed version exists.
 * @param test - opened space.
 * @returns the ready outbox row.
 */
async function archiveOne(test: TestSpace): Promise<NonNullable<ReturnType<TestSpace['service']['store']['outboxRows']>[number]>> {
  await test.service.stageDelivery({
    ownerId: 'user-a',
    sessionId: 'ses-seed',
    seq: 1,
    itemIndex: 0,
    name: 'seed.zip',
    mime: 'application/zip',
    bytes: Buffer.from('seed'),
    source: 'delivery',
  })
  for (let pass = 0; pass < 20; pass += 1) {
    const result = await test.service.processDeliveries()
    if (result.processed === 0 && result.requeued === 0 && result.failed === 0) break
  }
  const row = test.service.store.outboxRows('user-a', 'ses-seed')[0]
  if (row === undefined) throw new Error('seed delivery missing')
  return row
}

/**
 * Seed one conversation with the requested number of ready archived rows that
 * share the seed fixed version.
 * @param test - opened space.
 * @param seed - ready archived row supplying name, digest, and version.
 */
function seedRows(test: TestSpace, seed: Awaited<ReturnType<typeof archiveOne>>): void {
  for (let index = 0; index < ROWS; index += 1) {
    test.service.store.insertInheritedOutbox({
      ...seed,
      sessionId: 'ses-perf',
      seq: index + 10,
      itemIndex: 0,
      eventKey: deliveryEventKey('user-a', 'ses-perf', index + 10, 0),
      state: 'ready',
      snapshotId: '',
      retryAt: null,
      leaseUntil: null,
      lastError: null,
    })
  }
}

/**
 * Nearest-rank percentile of one ascending sample set.
 * @param sorted - ascending durations in milliseconds.
 * @param percentile - requested percentile in (0, 100].
 * @returns the sampled duration.
 */
function percentile(sorted: readonly number[], percentile: number): number {
  const rank = Math.ceil((percentile / 100) * sorted.length)
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] ?? 0
}

describe('conversation resource query performance', () => {
  it('serves the first fifty of a thousand rows under the 500ms P95 budget', async () => {
    const test = await openTestSpace()
    try {
      const seed = await archiveOne(test)
      seedRows(test, seed)
      const view = await test.service.sessionResources(actor('user-a'), 'ses-perf', { role: 'all', limit: 50 })
      expect(view.counts.outputs).toBe(ROWS)
      expect(view.outputs.items).toHaveLength(50)
      const samples: number[] = []
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const started = hrtime.bigint()
        const page = await test.service.sessionResources(actor('user-a'), 'ses-perf', { role: 'all', limit: 50 })
        expect(page.outputs.items).toHaveLength(50)
        samples.push(Number(hrtime.bigint() - started) / 1_000_000)
      }
      const sorted = [...samples].sort((left, right) => left - right)
      const sqlite = test.database.prepare('SELECT sqlite_version() AS version').get()?.['version']
      const plan = test.database.prepare(
        "EXPLAIN QUERY PLAN SELECT event_key, seq, item_index, name, state, asset_id, version_id FROM space_outbox WHERE owner_id = ? AND session_id = ? ORDER BY created_at DESC, event_key DESC LIMIT 50",
      ).all('user-a', 'ses-perf').map(row => String(row['detail'])).join(' | ')
      process.stdout.write(
        `PERF conversation-resources rows=${String(ROWS)} limit=50 samples=30 `
        + `p50=${percentile(sorted, 50).toFixed(2)}ms p95=${percentile(sorted, 95).toFixed(2)}ms `
        + `min=${(sorted[0] ?? 0).toFixed(2)}ms max=${(sorted.at(-1) ?? 0).toFixed(2)}ms `
        + `sqlite=${String(sqlite)} plan=${plan}\n`,
      )
      expect(percentile(sorted, 95)).toBeLessThanOrEqual(500)
    } finally {
      await test.close()
    }
  }, 60_000)
})
