/**
 * Plugin wiring: the bridge listens for presented events and validates its
 * configuration at load.
 *
 * @module @deepseek-ai/dsh-api-space-bridge/tests/plugin
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import { createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, type Config } from '../src/index.ts'

const directories: string[] = []
const originalFetch = globalThis.fetch

afterEach(async () => {
  globalThis.fetch = originalFetch
  while (directories.length > 0) await rm(directories.pop() ?? '', { recursive: true, force: true })
})

/** Create one temporary workspace. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-space-bridge-plugin-'))
  directories.push(directory)
  return directory
}

/**
 * Build one valid configuration.
 * @param apiUrl - platform URL.
 * @returns the configuration.
 */
function config(apiUrl = 'http://platform:8080'): Config {
  return { apiUrl, capability: 'runtime-token', maxFileBytes: 1024 * 1024, timeoutMs: 2_000, generation: 1 }
}

describe('space-bridge plugin', () => {
  it('rejects an invalid platform URL at load', () => {
    const ctx = new Context()
    expect(() => apply(ctx, config('not-a-url'))).toThrow()
  })

  it('stages one declared delivery when the session emits the event', async () => {
    const root = await workspace()
    await writeFile(join(root, 'report.zip'), Buffer.from('zip-body'))
    const calls: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input))
      return new Response('{}', { status: 201 })
    }) as typeof fetch
    const ctx = new Context()
    apply(ctx, config())
    const session = { id: brandString<SessionId>('ses-1'), header: { cwd: root } } as Session
    ctx.emit('session/event', session, {
      type: 'deliverables/presented',
      seq: SessionSeq(7),
      time: 0,
      data: { turn: 1, callId: brandString<ToolCallId>('call-1'), files: [{ path: 'report.zip' }] },
    })
    await vi.waitFor(() => { expect(calls).toHaveLength(1) })
    expect(calls[0]).toContain('/api/space/internal/deliveries/stage')
    expect(calls[0]).not.toContain(root)
  })

  it('ignores unrelated session events', async () => {
    const calls: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input))
      return new Response('{}', { status: 201 })
    }) as typeof fetch
    const ctx = new Context()
    apply(ctx, config())
    const session = { id: brandString<SessionId>('ses-1'), header: {} } as Session
    ctx.emit('session/event', session, { type: 'user/message', seq: SessionSeq(2), time: 0, surfaceOp: 'append' as const, data: createUserMessage({ content: [{ type: 'text', text: 'unrelated' }], source: { kind: 'user' } }) })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(calls).toHaveLength(0)
  })
})
