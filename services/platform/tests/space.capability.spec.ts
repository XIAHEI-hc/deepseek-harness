/** Runtime space capabilities are bound to one platform boot. */
import { describe, expect, it } from 'vitest'
import { SpaceRuntimeCapability } from '../src/space/capability.ts'
import { testUser } from './gateway.fakes.ts'

const SECRET = 'capability-test-secret-0123456789abcdef'

describe('space runtime capability boot binding', () => {
  it('accepts its own token and rejects a token from another boot', () => {
    const first = new SpaceRuntimeCapability(SECRET, 'boot-a')
    const second = new SpaceRuntimeCapability(SECRET, 'boot-b')
    const token = first.mint(testUser('user-a'), 1)
    expect(first.verify(token)?.userId).toBe('user-a')
    expect(second.verify(token)).toBeUndefined()
  })

  it('rejects an expired token', () => {
    const capability = new SpaceRuntimeCapability(SECRET, 'boot-a')
    const token = capability.mint(testUser('user-a'), 1)
    expect(capability.verify(token, Date.now() + 60 * 60_000)).toBeUndefined()
  })
})
