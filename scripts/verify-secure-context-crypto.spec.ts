import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  findSecureContextCryptoUses,
  isClientSource,
  listClientSources,
  scanSecureContextCrypto,
} from './verify-secure-context-crypto.ts'

const root = resolve(import.meta.dirname, '..')

describe('verify-secure-context-crypto', () => {
  it('rejects every receiver spelling of a randomUUID member access', () => {
    const source = [
      'const a = crypto.randomUUID()',
      'const b = globalThis.crypto.randomUUID()',
      "const c = crypto['randomUUID']()",
      'const d = window.crypto?.randomUUID()',
      'const e = globalThis.crypto[`randomUUID`]()',
    ].join('\n')
    expect(findSecureContextCryptoUses('packages/client/ui-x/src/client/a.ts', source).map(use => [use.line, use.expression])).toEqual([
      [1, 'crypto.randomUUID'],
      [2, 'globalThis.crypto.randomUUID'],
      [3, "crypto['randomUUID']"],
      [4, 'window.crypto.randomUUID'],
      [5, "globalThis.crypto['randomUUID']"],
    ])
  })

  it('accepts getRandomValues, own randomUUID helpers, and text in comments or strings', () => {
    const source = [
      "import { randomUUID } from '@deepseek-ai/dsh-util-crypto'",
      'const id = randomUUID()',
      'const bytes = crypto.getRandomValues(new Uint8Array(16))',
      '// crypto.randomUUID is absent on plain-HTTP LAN pages',
      "const text = 'globalThis.crypto.randomUUID()'",
      'const other = crypto.randomUUIDish',
      'const computed = crypto[name]',
    ].join('\n')
    expect(findSecureContextCryptoUses('packages/client/ui-x/src/client/a.ts', source)).toEqual([])
  })

  it('scans browser sources and skips Node faces, tests, and utilities', () => {
    expect(isClientSource('packages/client/ui-workspace/src/client/rows/NewProjectDialog.tsx')).toBe(true)
    expect(isClientSource('packages/client/web/src/platform.ts')).toBe(true)
    expect(isClientSource('packages/client/ui-primitives/src/index.js')).toBe(true)
    expect(isClientSource('packages/api/gateway/src/client/stream-client.ts')).toBe(true)
    expect(isClientSource('apps/web/src/main.ts')).toBe(true)
    expect(isClientSource('packages/client/ui-workspace/tests/rows.client.spec.tsx')).toBe(false)
    expect(isClientSource('packages/experimental/webworker-runtime/src/node/globals/crypto.ts')).toBe(false)
    expect(isClientSource('packages/util/crypto/src/index.ts')).toBe(false)
    expect(isClientSource('services/platform/src/runtime/manager.ts')).toBe(false)
    expect(isClientSource('packages/client/ui-workspace/README.md')).toBe(false)
  })

  it('discovers sources under every admitted root', () => {
    const files = listClientSources(root)
    expect(files).toContain('packages/client/ui-workspace/src/client/rows/NewProjectDialog.tsx')
    expect(files).toContain('apps/web/src/main.ts')
    expect(files.some(file => file.startsWith('packages/api/gateway/src/client/'))).toBe(true)
  })

  it('finds no randomUUID member access in the repository', () => {
    expect(scanSecureContextCrypto(root)).toEqual([])
  }, 120_000)
})
