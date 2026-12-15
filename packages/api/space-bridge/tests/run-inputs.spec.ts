/** Run-input materialization: verified read-only copies under the session workspace. */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { materializeRunInputs, type RunInputManifest } from '../src/run-inputs.ts'

const target = { apiUrl: 'http://platform:8080', capability: 'runtime-token', maxFileBytes: 1024, timeoutMs: 2_000 }
const directories: string[] = []

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop() ?? '', { recursive: true, force: true })
})

/** Create one session workspace. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-space-inputs-'))
  directories.push(directory)
  return directory
}

/** Build one manifest row. */
function item(alias: string, versionId: string, bytes: Buffer): RunInputManifest {
  return { alias, versionId, name: 'spec.txt', mime: 'text/plain', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}

/** Fetch implementation serving one fixed body per version. */
function fetcher(bodies: Record<string, Buffer>): typeof fetch {
  return async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const versionId = url.split('/versions/')[1]?.split('/')[0] ?? ''
    const body = bodies[versionId]
    if (body === undefined) return new Response('missing', { status: 404 })
    return new Response(new Uint8Array(body).buffer, { status: 200 })
  }
}

describe('run input materialization', () => {
  it('writes one read-only copy per alias and preserves both digests', async () => {
    const root = await workspace()
    const first = Buffer.from('alpha')
    const second = Buffer.from('beta')
    const items = [item('a01', 'ver-1', first), item('a02', 'ver-2', second)]
    const copies = await materializeRunInputs(root, items, target, fetcher({ 'ver-1': first, 'ver-2': second }))
    expect(copies.map(copy => copy.relativePath)).toEqual(['.dsh-space-inputs/a01/spec.txt', '.dsh-space-inputs/a02/spec.txt'])
    expect((await readFile(join(root, '.dsh-space-inputs/a01/spec.txt'))).toString()).toBe('alpha')
    expect((await readFile(join(root, '.dsh-space-inputs/a02/spec.txt'))).toString()).toBe('beta')
    const info = await stat(join(root, '.dsh-space-inputs/a01/spec.txt'))
    expect(info.mode & 0o200).toBe(0)
  })

  it('replaces a previous read-only copy when the same alias is materialized again', async () => {
    const root = await workspace()
    const first = Buffer.from('alpha')
    const second = Buffer.from('beta')
    await materializeRunInputs(root, [item('a01', 'ver-1', first)], target, fetcher({ 'ver-1': first }))
    expect((await stat(join(root, '.dsh-space-inputs/a01/spec.txt'))).mode & 0o200).toBe(0)
    const copies = await materializeRunInputs(root, [item('a01', 'ver-2', second)], target, fetcher({ 'ver-2': second }))
    expect(copies).toHaveLength(1)
    expect((await readFile(join(root, '.dsh-space-inputs/a01/spec.txt'))).toString()).toBe('beta')
    expect((await stat(join(root, '.dsh-space-inputs/a01/spec.txt'))).mode & 0o200).toBe(0)
  })

  it('refuses a digest mismatch before writing the copy', async () => {
    const root = await workspace()
    const bytes = Buffer.from('expected')
    const manifest = { ...item('a01', 'ver-1', bytes), sha256: 'b'.repeat(64) }
    await expect(materializeRunInputs(root, [manifest], target, fetcher({ 'ver-1': bytes }))).rejects.toThrow('digest-mismatch')
  })

  it('refuses duplicate aliases', async () => {
    const root = await workspace()
    const bytes = Buffer.from('same')
    await expect(materializeRunInputs(root, [item('a01', 'ver-1', bytes), item('a01', 'ver-2', bytes)], target, fetcher({ 'ver-1': bytes, 'ver-2': bytes }))).rejects.toThrow('duplicate-alias')
  })
})
