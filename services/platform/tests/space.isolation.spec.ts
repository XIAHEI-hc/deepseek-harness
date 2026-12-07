/**
 * Isolation tests: delivery path safety and the task container argument list.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/space.isolation
 */

import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { copyDeliverable, safeSegments } from '../src/space/delivery.ts'
import {
  buildTaskContainerArgs,
  buildTaskMounts,
  requireTaskIsolation,
  TASK_INPUT_MOUNT,
  TASK_OUTPUT_MOUNT,
  TASK_TMP_MOUNT,
  TASK_WORK_MOUNT,
} from '../src/runtime/task-container.ts'

const directories: string[] = []

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop() ?? '', { recursive: true, force: true })
})

/** Create one isolated directory tree. */
async function makeTree(): Promise<{ output: string; destination: string }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-task-'))
  directories.push(root)
  const output = join(root, 'out')
  const destination = join(root, 'archive')
  await mkdir(output, { recursive: true })
  return { output, destination }
}

describe('delivery path safety', () => {
  it('copies a regular file and reports its digest', async () => {
    const tree = await makeTree()
    await mkdir(join(tree.output, 'reports'), { recursive: true })
    const body = Buffer.from('delivered bytes')
    await writeFile(join(tree.output, 'reports', 'summary.txt'), body)
    const copied = await copyDeliverable({ outputRoot: tree.output, relativePath: 'reports/summary.txt', destinationRoot: tree.destination, destinationName: 'body', maxBytes: 1024 })
    expect(copied.size).toBe(body.length)
    expect(copied.sha256).toBe(createHash('sha256').update(body).digest('hex'))
  })

  it('refuses parent traversal and absolute paths', async () => {
    const tree = await makeTree()
    expect(() => safeSegments('../secret.txt')).toThrow(expect.objectContaining({ code: 'invalid-name' }))
    expect(() => safeSegments('/etc/passwd')).toThrow(expect.objectContaining({ code: 'invalid-name' }))
    expect(() => safeSegments('C:\\Windows\\win.ini')).toThrow(expect.objectContaining({ code: 'invalid-name' }))
    await expect(copyDeliverable({ outputRoot: tree.output, relativePath: '../outside.txt', destinationRoot: tree.destination, destinationName: 'x', maxBytes: 1024 })).rejects.toMatchObject({ code: 'invalid-name' })
  })

  it('refuses a symbolic link', async () => {
    const tree = await makeTree()
    const outside = join(tree.output, '..', 'outside.txt')
    await writeFile(outside, 'outside')
    try {
      await symlink(outside, join(tree.output, 'link.txt'), 'file')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return
      throw error
    }
    await expect(copyDeliverable({ outputRoot: tree.output, relativePath: 'link.txt', destinationRoot: tree.destination, destinationName: 'x', maxBytes: 1024 })).rejects.toMatchObject({ code: 'storage-unavailable' })
  })

  it('refuses a hard link with more than one name', async () => {
    const tree = await makeTree()
    await writeFile(join(tree.output, 'original.txt'), 'linked')
    try {
      await link(join(tree.output, 'original.txt'), join(tree.output, 'hard.txt'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return
      throw error
    }
    await expect(copyDeliverable({ outputRoot: tree.output, relativePath: 'hard.txt', destinationRoot: tree.destination, destinationName: 'x', maxBytes: 1024 })).rejects.toMatchObject({ code: 'storage-unavailable' })
  })

  it('refuses an oversized or empty delivery', async () => {
    const tree = await makeTree()
    await writeFile(join(tree.output, 'big.txt'), Buffer.alloc(2048, 0x61))
    await writeFile(join(tree.output, 'empty.txt'), '')
    await expect(copyDeliverable({ outputRoot: tree.output, relativePath: 'big.txt', destinationRoot: tree.destination, destinationName: 'x', maxBytes: 1024 })).rejects.toMatchObject({ code: 'upload-too-large' })
    await expect(copyDeliverable({ outputRoot: tree.output, relativePath: 'empty.txt', destinationRoot: tree.destination, destinationName: 'x', maxBytes: 1024 })).rejects.toMatchObject({ code: 'upload-empty' })
  })
})

describe('task container isolation', () => {
  it('builds only the four allowed mounts', () => {
    const mounts = buildTaskMounts({ input: 'C:\\tasks\\r1\\in', work: 'C:\\tasks\\r1\\work', output: 'C:\\tasks\\r1\\out', tmp: 'C:\\tasks\\r1\\tmp' })
    expect(mounts.map(mount => mount.containerPath)).toEqual([TASK_INPUT_MOUNT, TASK_WORK_MOUNT, TASK_OUTPUT_MOUNT, TASK_TMP_MOUNT])
    expect(mounts[0]?.readOnly).toBe(true)
    expect(mounts[1]?.readOnly).toBe(false)
  })

  it('refuses a mount that exposes the container runtime socket', () => {
    expect(() => buildTaskMounts({ input: '/var/run/docker.sock', work: '/tasks/w', output: '/tasks/o', tmp: '/tasks/t' })).toThrow(expect.objectContaining({ code: 'isolation-unavailable' }))
  })

  it('refuses task execution without an isolation image', () => {
    expect(() => requireTaskIsolation('')).toThrow(expect.objectContaining({ code: 'isolation-unavailable' }))
    expect(() => buildTaskContainerArgs({
      runId: '0'.repeat(32),
      image: '',
      uid: 1000,
      memoryLimitMb: 2048,
      cpuLimit: '1',
      pidsLimit: 256,
      mounts: buildTaskMounts({ input: '/tasks/w/in', work: '/tasks/w/work', output: '/tasks/w/out', tmp: '/tasks/w/tmp' }),
    })).toThrow(expect.objectContaining({ code: 'isolation-unavailable' }))
  })

  it('emits a read-only, networkless, capability-free argument list', () => {
    const runId = 'a'.repeat(32)
    const args = buildTaskContainerArgs({
      runId,
      image: 'registry.example/dsh-task:1',
      uid: 1000,
      memoryLimitMb: 2048,
      cpuLimit: '1',
      pidsLimit: 256,
      mounts: buildTaskMounts({ input: '/tasks/w/in', work: '/tasks/w/work', output: '/tasks/w/out', tmp: '/tasks/w/tmp' }),
    })
    expect(args).toContain('--read-only')
    expect(args).toContain('none')
    expect(args).toContain('ALL')
    expect(args).toContain('no-new-privileges')
    expect(args).toContain('--pids-limit')
    expect(args.join(' ')).toContain('/tasks/w/in:/input:ro')
    expect(args.join(' ')).not.toContain('/var/run/docker.sock')
    expect(args.join(' ')).not.toContain('DSH_RUNTIME_ROOT')
    expect(args.join(' ')).not.toContain('spaces/')
    expect(args.at(-1)).toBe('registry.example/dsh-task:1')
  })

  it('refuses an extra mount or a writable input mount', () => {
    const base = {
      runId: 'b'.repeat(32),
      image: 'registry.example/dsh-task:1',
      uid: 1000,
      memoryLimitMb: 2048,
      cpuLimit: '1',
      pidsLimit: 256,
    }
    const four = buildTaskMounts({ input: '/tasks/w/in', work: '/tasks/w/work', output: '/tasks/w/out', tmp: '/tasks/w/tmp' })
    expect(() => buildTaskContainerArgs({ ...base, mounts: [...four, { hostPath: '/etc', containerPath: '/etc', readOnly: true }] })).toThrow(expect.objectContaining({ code: 'isolation-unavailable' }))
    expect(() => buildTaskContainerArgs({ ...base, mounts: four.map(mount => mount.containerPath === TASK_INPUT_MOUNT ? { ...mount, readOnly: false } : mount) })).toThrow(expect.objectContaining({ code: 'isolation-unavailable' }))
  })
})
