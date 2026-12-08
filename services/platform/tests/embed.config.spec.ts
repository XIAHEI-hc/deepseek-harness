/** Embed configuration is explicit, exact-origin, and fail-closed. */
import { describe, expect, it } from 'vitest'
import { loadEmbedConfig, parseExactOrigin } from '../src/embed/config.ts'

describe('loadEmbedConfig', () => {
  it('is disabled by default and does not require origins', () => {
    const config = loadEmbedConfig({}, { production: false })
    expect(config.enabled).toBe(false)
    expect(config.parentOrigins).toEqual([])
    expect(config.maxMessageBytes).toBe(16384)
  })

  it('accepts exact parent origins when enabled', () => {
    const config = loadEmbedConfig({
      DSH_EMBED_ENABLED: 'true',
      DSH_EMBED_INSTANCE_ID: 'dsh-a',
      DSH_EMBED_PARENT_ORIGINS: 'https://pixlab.example.internal,http://127.0.0.1:5173',
      DSH_EMBED_CONTROL_SECRET: 'control-secret-0123456789abcdef0123456789abcdef',
    }, { production: false })
    expect(config.enabled).toBe(true)
    expect(config.parentOrigins).toEqual(['https://pixlab.example.internal', 'http://127.0.0.1:5173'])
  })

  it('rejects wildcards, paths, credentials, and opaque origins', () => {
    for (const origin of ['*', 'https://pixlab.example.internal/path', 'https://user:pass@pixlab.example.internal', 'null']) {
      expect(() => loadEmbedConfig({
        DSH_EMBED_ENABLED: 'true',
        DSH_EMBED_INSTANCE_ID: 'dsh-a',
        DSH_EMBED_PARENT_ORIGINS: origin,
      }, { production: false })).toThrow(/invalid origin|at least one/u)
    }
  })

  it('requires https parents in production', () => {
    expect(() => loadEmbedConfig({
      DSH_EMBED_ENABLED: 'true',
      DSH_EMBED_INSTANCE_ID: 'dsh-a',
      DSH_EMBED_PARENT_ORIGINS: 'http://pixlab.example.internal',
      DSH_EMBED_CONTROL_SECRET: 'control-secret-0123456789abcdef0123456789abcdef',
    }, { production: true })).toThrow(/https/u)
  })

  it('requires a control secret when enabled', () => {
    expect(() => loadEmbedConfig({
      DSH_EMBED_ENABLED: 'true',
      DSH_EMBED_INSTANCE_ID: 'dsh-a',
      DSH_EMBED_PARENT_ORIGINS: 'http://127.0.0.1:5173',
    }, { production: false })).toThrow(/CONTROL_SECRET/u)
  })

  it('requires an instance id and at least one origin when enabled', () => {
    expect(() => loadEmbedConfig({ DSH_EMBED_ENABLED: 'true' }, { production: false }))
      .toThrow(/DSH_EMBED_INSTANCE_ID/u)
    expect(() => loadEmbedConfig({
      DSH_EMBED_ENABLED: 'true',
      DSH_EMBED_INSTANCE_ID: 'dsh-a',
    }, { production: false })).toThrow(/PARENT_ORIGINS/u)
  })

  it('parseExactOrigin keeps the origin only', () => {
    expect(parseExactOrigin('https://pixlab.example.internal')?.origin).toBe('https://pixlab.example.internal')
    expect(parseExactOrigin('https://pixlab.example.internal/')).toBeDefined()
    expect(parseExactOrigin('https://pixlab.example.internal/a')).toBeUndefined()
  })
})
