/** Sanitized space alerts for integrity failures and outbox backlog. */
import { createServer, type Server } from 'node:http'
import { readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openTestSpace, upload, type TestSpace } from './space.support.ts'

const opened: TestSpace[] = []
const servers: Server[] = []

afterEach(async () => {
  while (opened.length > 0) await opened.pop()?.close()
  while (servers.length > 0) {
    const server = servers.pop()
    await new Promise<void>(resolve => { server?.close(() => { resolve() }) })
  }
})

/** Start a webhook receiver. */
async function webhook(): Promise<{ url: string; received: Record<string, unknown>[] }> {
  const received: Record<string, unknown>[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>)
      response.writeHead(204)
      response.end()
    })
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  servers.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { url: `http://127.0.0.1:${String(address.port)}/alert`, received }
}

/** Open a test space and register it for cleanup. */
async function space(overrides: Parameters<typeof openTestSpace>[0]): Promise<TestSpace> {
  const value = await openTestSpace(overrides)
  opened.push(value)
  return value
}

describe('space alerts', () => {
  it('alerts and pauses on backlog, then resumes and replays', async () => {
    const hook = await webhook()
    const test = await space({ alertWebhookUrl: hook.url, backlogAlertThreshold: 1, outboxPaused: true })
    await test.service.stageDelivery({ ownerId: 'user-a', sessionId: 'ses-1', seq: 1, itemIndex: 0, name: 'a.txt', mime: 'text/plain', bytes: Buffer.from('a') })
    const paused = await test.service.processDeliveries()
    expect(paused.processed).toBe(0)
    await expect.poll(() => hook.received.length).toBe(1)
    expect(hook.received[0]).toMatchObject({ kind: 'backlog', pending: 1 })
    test.service.setOutboxPaused({ ownerId: 'user-a', sessionId: 'ops', requestId: 'ops-1' }, false)
    expect((await test.service.processDeliveries()).processed).toBe(1)
    expect(test.service.assets('user-a', {}, undefined, undefined).items).toHaveLength(1)
  })

  it('halts after a cross-owner version probe', async () => {
    const hook = await webhook()
    const test = await space({ alertWebhookUrl: hook.url })
    const item = await upload(test.service, 'user-a', 'private.txt', Buffer.from('private'))
    await expect(test.service.readVersionBytes('user-b', item.versionId)).rejects.toMatchObject({ code: 'not-found' })
    expect(() => test.service.assets('user-b', {}, undefined, undefined)).toThrow(/halted/)
    await expect.poll(() => hook.received.length).toBe(1)
    expect(hook.received[0]).toMatchObject({ kind: 'permission-leak', targetId: item.versionId, targetKind: 'version' })
  })

  it('alerts when stored bytes do not match the digest', async () => {
    const hook = await webhook()
    const test = await space({ alertWebhookUrl: hook.url })
    const item = await upload(test.service, 'user-a', 'tamper.txt', Buffer.from('original'))
    const files = (await readdir(join(test.directory, 'space', 'objects'), { recursive: true, withFileTypes: true }))
      .filter(entry => entry.isFile())
      .map(entry => join(entry.parentPath, entry.name))
    await writeFile(files[0] ?? '', Buffer.from('tampered'))
    await expect(test.service.readVersionBytes('user-a', item.versionId)).rejects.toMatchObject({ code: 'integrity-failed' })
    await expect.poll(() => hook.received.length).toBe(1)
    expect(hook.received[0]).toMatchObject({ kind: 'integrity', versionId: item.versionId })
  })
})
