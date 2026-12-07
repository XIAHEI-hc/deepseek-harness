/** Project/directory consistency helper. */
import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { scopeMismatch } from '../src/scope-guard.ts'

const a = brandString<WorkspaceId>('workspace-a')
const b = brandString<WorkspaceId>('workspace-b')

describe('project/directory consistency', () => {
  it('accepts a personal conversation with no project', () => {
    expect(scopeMismatch(undefined, a)).toBe(false)
    expect(scopeMismatch(undefined, undefined)).toBe(false)
  })

  it('accepts a conversation whose project owns the execution directory', () => {
    expect(scopeMismatch(a, a)).toBe(false)
  })

  it('rejects a conversation whose displayed project differs from the directory workspace', () => {
    expect(scopeMismatch(a, b)).toBe(true)
    expect(scopeMismatch(a, undefined)).toBe(true)
  })
})
