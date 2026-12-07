/**
 * Delivery snapshotting: only presented files, safe reads, and capability-token
 * staging requests.
 *
 * @module @deepseek-ai/dsh-api-space-bridge/tests/archive
 */

import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { archivePresented, resolvePresentedPath, type ArchiveTarget, type PresentedEvent } from '../src/archive.ts'

const directories: string[] = []
const target: ArchiveTarget = {
  apiUrl: 'http://platform:8080',
  capability: 'capability-token',
  maxFileBytes: 1024 * 1024,
  timeoutMs: 2_000,
}

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop() ?? '', { recursive: true, force: true })
})

/** Create one temporary workspace. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-space-bridge-'))
  directories.push(directory)
  return directory
}

/**
 * Build one presented event.
 * @param files - presented files.
 * @returns the event payload.
 */
function event(files: PresentedEvent['files']): PresentedEvent {
  return { turn: 3, callId: 'call-1', files }
}

/** Fake fetch that records requests and answers one status. */
function recorder(status = 201): { fetchImpl: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return new Response('{}', { status })
  }) as typeof fetch
  return { fetchImpl, calls }
}

describe('delivery snapshotting', () => {
  it('stages exactly the declared files with a capability header', async () => {
    const root = await workspace()
    await writeFile(join(root, 'report.zip'), Buffer.from('zip-bytes'))
    await writeFile(join(root, 'scratch.txt'), Buffer.from('not-delivered'))
    const { fetchImpl, calls } = recorder()
    const outcomes = await archivePresented(target, 'ses-1', 9, root, event([{ path: 'report.zip' }]), fetchImpl)
    expect(outcomes).toEqual([{ index: 0, ok: true }])
    expect(calls).toHaveLength(1)
    const url = new URL(calls[0]?.url ?? '')
    expect(url.pathname).toBe('/api/space/internal/deliveries/stage')
    expect(url.searchParams.get('sessionId')).toBe('ses-1')
    expect(url.searchParams.get('seq')).toBe('9')
    expect(url.searchParams.get('index')).toBe('0')
    expect(url.searchParams.get('name')).toBe('report.zip')
    expect(url.searchParams.get('mime')).toBe('application/zip')
    expect(url.toString()).not.toContain(root)
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer capability-token')
  })

  it('accepts an absolute presented path', async () => {
    const root = await workspace()
    const absolute = join(root, 'absolute.txt')
    await writeFile(absolute, Buffer.from('absolute'))
    const { fetchImpl, calls } = recorder()
    const outcomes = await archivePresented(target, 'ses-1', 1, undefined, event([{ path: absolute }]), fetchImpl)
    expect(outcomes[0]?.ok).toBe(true)
    expect(new URL(calls[0]?.url ?? '').searchParams.get('name')).toBe('absolute.txt')
  })

  it('refuses a relative path without a working directory', () => {
    expect(() => resolvePresentedPath('relative.txt', undefined)).toThrow('session-cwd-missing')
  })

  it('rejects links, empty files, directories, and oversized files', async () => {
    const root = await workspace()
    try {
      await symlink(join(root, 'missing-target'), join(root, 'link.txt'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return
      throw error
    }
    await writeFile(join(root, 'empty.txt'), '')
    await mkdir(join(root, 'folder'))
    await writeFile(join(root, 'large.bin'), Buffer.alloc(2048, 0x61))
    await writeFile(join(root, 'original.txt'), 'hard')
    await link(join(root, 'original.txt'), join(root, 'hard.txt'))
    const { fetchImpl, calls } = recorder()
    const outcomes = await archivePresented(target, 'ses-1', 1, root, event([
      { path: 'link.txt' },
      { path: 'empty.txt' },
      { path: 'folder' },
      { path: 'large.bin' },
      { path: 'hard.txt' },
    ]), fetchImpl)
    expect(calls).toHaveLength(0)
    expect(outcomes.map(outcome => outcome.ok)).toEqual([false, false, false, false, false])
    for (const outcome of outcomes) expect(outcome.code).toBeDefined()
  })

  it('continues after one unreadable file', async () => {
    const root = await workspace()
    await writeFile(join(root, 'good.txt'), Buffer.from('good'))
    const { fetchImpl, calls } = recorder()
    const outcomes = await archivePresented(target, 'ses-1', 1, root, event([{ path: 'missing.txt' }, { path: 'good.txt' }]), fetchImpl)
    expect(outcomes.map(outcome => outcome.ok)).toEqual([false, true])
    expect(calls).toHaveLength(1)
  })

  it('reports the platform status when staging is refused', async () => {
    const root = await workspace()
    await writeFile(join(root, 'refused.txt'), Buffer.from('refused'))
    const { fetchImpl } = recorder(413)
    const outcomes = await archivePresented(target, 'ses-1', 1, root, event([{ path: 'refused.txt' }]), fetchImpl)
    expect(outcomes[0]).toEqual({ index: 0, ok: false, code: 'http-413' })
  })
})
