/** Stored-byte integrity failure halts further space access until restart. */
import { readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openTestSpace, upload, type TestSpace } from './space.support.ts'

const opened: TestSpace[] = []

afterEach(async () => {
  while (opened.length > 0) await opened.pop()?.close()
})

/** Open a test space. */
async function space(): Promise<TestSpace> {
  const value = await openTestSpace()
  opened.push(value)
  return value
}

describe('space integrity halt', () => {
  it('rejects the corrupt version and blocks later reads', async () => {
    const test = await space()
    const item = await upload(test.service, 'user-a', 'tamper.txt', Buffer.from('original'))
    const objects = join(test.directory, 'space', 'objects')
    const files = (await readdir(objects, { recursive: true, withFileTypes: true }))
      .filter(entry => entry.isFile())
      .map(entry => join(entry.parentPath, entry.name))
    expect(files).toHaveLength(1)
    await writeFile(files[0] ?? '', Buffer.from('tampered'))
    await expect(test.service.readVersionBytes('user-a', item.versionId)).rejects.toMatchObject({ code: 'integrity-failed' })
    expect(() => test.service.assets('user-a', {}, undefined, undefined)).toThrow(/halted/)
    const events = test.database.prepare("SELECT action, actor FROM space_events WHERE action = 'space.integrity.halt'").all()
    expect(events).toHaveLength(1)
    expect(events[0]?.actor).toBe('runtime:user-a')
  })
})
