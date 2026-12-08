import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  assertContainerIsolation,
  authorizeEmbedTool,
  EmbedThreadRegistry,
  safeWorkspacePath,
  validateSnapshot,
} from '../src/embed/isolation.ts'

const binding = (threadRef: string, spaceKey: string, userId = 'user-a') => ({
  threadRef,
  userId,
  spaceKey,
  capabilities: ['read', 'download'] as const,
})

describe('EmbedThreadRegistry', () => {
  it('refuses guessed and foreign workspace, job, and artifact ids', () => {
    const registry = new EmbedThreadRegistry()
    registry.bind(binding('thread-a', 'space-a'))
    registry.bind(binding('thread-b', 'space-b'))
    registry.registerArtifact('user-a', 'thread-a', 'artifact-a')
    registry.startJob('user-a', 'thread-a', 'job-a', 'run r1024')
    expect(() => registry.assertResource('user-a', 'thread-b', 'job', 'job-a')).toThrowError('JOB_FOREIGN_THREAD')
    expect(() => registry.assertResource('user-b', 'thread-b', 'job', 'job-a')).toThrow('THREAD_FOREIGN_USER')
    expect(() => registry.assertResource('user-a', 'thread-a', 'workspace', 'space-b')).toThrow('RESOURCE_NOT_FOUND')
    expect(() => registry.assertResource('user-a', 'thread-b', 'artifact', 'artifact-a')).toThrow('RESOURCE_NOT_FOUND')
  })

  it('applies the first-action policy and the restricted-entry policy', () => {
    expect(() => authorizeEmbedTool('bind_context', false)).not.toThrow()
    expect(() => authorizeEmbedTool('read_run', false)).toThrow('CONTEXT_REQUIRED')
    for (const tool of ['shell', 'bash', 'exec', 'web', 'docker', 'http']) {
      expect(() => authorizeEmbedTool(tool, true)).toThrow('TOOL_FORBIDDEN')
    }
    for (const tool of ['read_run', 'read_metrics', 'read_logs', 'read_artifacts']) {
      expect(() => authorizeEmbedTool(tool, true)).not.toThrow()
    }
  })

  it('rejects a tampered snapshot and symlink escape', () => {
    const snapshot = '{"run":"r1024","failed":14}'
    validateSnapshot(createHash('sha256').update(snapshot).digest('hex'), snapshot)
    expect(() => validateSnapshot('0'.repeat(64), snapshot)).toThrowError('SNAPSHOT_TAMPERED')
    const root = mkdtempSync(join(tmpdir(), 'dsh-embed-root-'))
    const outside = mkdtempSync(join(tmpdir(), 'dsh-embed-outside-'))
    mkdirSync(join(root, 'workspace'))
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    symlinkSync(outside, join(root, 'workspace', 'link'), 'junction')
    expect(() => safeWorkspacePath(join(root, 'workspace'), '../secret.txt')).toThrow('PATH_ESCAPE')
    expect(() => safeWorkspacePath(join(root, 'workspace'), '/etc/passwd')).toThrow('PATH_ESCAPE')
    expect(() => safeWorkspacePath(join(root, 'workspace'), 'link')).toThrow('PATH_ESCAPE')
  })

  it('cancels, expires, and isolates late results', () => {
    const registry = new EmbedThreadRegistry({ jobLimit: 1 })
    registry.bind(binding('thread-a', 'space-a'))
    registry.startJob('user-a', 'thread-a', 'job-a', 'first')
    registry.runJob('user-a', 'thread-a', 'job-a')
    registry.appendOutput('user-a', 'thread-a', 'job-a', 'first output')
    expect(() => registry.startJob('user-a', 'thread-a', 'job-b', 'second')).toThrow('JOB_LIMIT_REACHED')
    registry.cancelJob('user-a', 'thread-a', 'job-a')
    registry.settleJob('user-a', 'thread-a', 'job-a', 'succeeded')
    expect(registry.listJobs('user-a', 'thread-a')[0]?.status).toBe('cancelled')
    expect(() => registry.appendOutput('user-a', 'thread-a', 'job-a', 'late')).toThrow('JOB_NOT_RUNNING')
  })

  it('keeps concurrent outputs separate and reconciles restart orphans', () => {
    const registry = new EmbedThreadRegistry({ jobLimit: 4 })
    registry.bind(binding('thread-a', 'space-a'))
    registry.startJob('user-a', 'thread-a', 'job-a', 'a')
    registry.startJob('user-a', 'thread-a', 'job-b', 'b')
    registry.runJob('user-a', 'thread-a', 'job-a')
    registry.runJob('user-a', 'thread-a', 'job-b')
    registry.appendOutput('user-a', 'thread-a', 'job-a', 'A')
    registry.appendOutput('user-a', 'thread-a', 'job-b', 'B')
    const jobs = registry.listJobs('user-a', 'thread-a')
    expect(jobs.map((job) => job.outputs)).toEqual([['A'], ['B']])
    expect(registry.reconcile(['job-a'])).toEqual(['job-b'])
  })

  it('refuses source, secret, business-network, and Docker-socket containers', () => {
    const safe = {
      dockerSocketMounted: false,
      workspaceReadOnly: true,
      inputReadOnly: true,
      businessNetwork: false,
      sourceMounts: [],
      secretEnvNames: [],
    }
    expect(() => assertContainerIsolation(safe)).not.toThrow()
    for (const policy of [
      { ...safe, dockerSocketMounted: true },
      { ...safe, workspaceReadOnly: false },
      { ...safe, inputReadOnly: false },
      { ...safe, businessNetwork: true },
      { ...safe, sourceMounts: ['/app/packages'] },
      { ...safe, secretEnvNames: ['DEEPSEEK_API_KEY'] },
    ]) {
      expect(() => assertContainerIsolation(policy)).toThrowError('CONTAINER_POLICY_INVALID')
    }
  })
})
