/** Sidebar and main-panel registrations of the asset-space plugin, driven against a real slot registry. */
import { Context } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'
import { describe, expect, it, onTestFinished } from 'vitest'
import { apply, inject } from '../src/client/index.ts'

/**
 * Mount the plugin into one context with the slots and locale services it needs.
 * @returns the registry and the mounted fiber's disposer.
 */
async function mount(): Promise<{ slots: SlotRegistry; dispose: () => Promise<void> }> {
  const ctx = new Context()
  const slots = new SlotRegistry(ctx)
  slots.register({
    name: 'root',
    children: {
      'sidebar.panellist': { kind: 'list', scope: 'root' },
      main: { kind: 'keyed', scope: 'root' },
      'conversation.session.panel.section': { kind: 'list', scope: 'session' },
    },
  } as never, () => null)
  ctx.provide('locale', {
    register: () => () => {},
    bind: () => (key: string) => key,
  } as never)
  const fiber = await ctx.plugin({ inject, apply }).await()
  onTestFinished(async () => { await fiber.dispose() })
  return { slots, dispose: async () => { await fiber.dispose() } }
}

describe('asset-space plugin registrations', () => {
  it('declares the services it binds', () => {
    expect(inject).toEqual(['slots', 'locale'])
  })

  it('registers one sidebar row and one keyed main panel', async () => {
    const { slots } = await mount()
    const rows = slots.entries('sidebar.panellist' as never)
    expect(rows).toHaveLength(1)
    expect((rows[0] as StoredEntry).options.id).toBe('space')
    const panels = slots.entries('main' as never)
    expect(panels).toHaveLength(1)
    expect((panels[0] as StoredEntry).options.key).toBe('space')
  })

  it('hands the page an injected face without exposing ids or paths', async () => {
    const { slots } = await mount()
    const panel = slots.entries('main' as never)[0] as StoredEntry
    const face = panel.inject?.() as Record<string, unknown>
    expect(typeof face['load']).toBe('function')
    expect(typeof face['upload']).toBe('function')
    expect(JSON.stringify(Object.keys(face))).not.toContain('ownerId')
    expect(JSON.stringify(Object.keys(face))).not.toContain('path')
  })

  it('registers the outputs and sources Session panel sections in order', async () => {
    const { slots } = await mount()
    const sections = slots.entries('conversation.session.panel.section' as never) as StoredEntry[]
    expect(sections.map(section => section.options.id)).toEqual(['space-outputs', 'space-sources'])
    expect(sections.map(section => section.options.order)).toEqual([10, 11])
    const labels = sections.map(section => (section.options.label as () => string)())
    expect(labels).toEqual(['resourcesOutputs', 'resourcesSources'])
  })

  it('lets both sections share one store and one network face', async () => {
    const { slots } = await mount()
    const sections = slots.entries('conversation.session.panel.section' as never) as StoredEntry[]
    const stores = new Set(sections.map(section => section.options.store))
    expect(stores.size).toBe(1)
    for (const section of sections) {
      const injectFace = section.inject as ((...args: [string, object]) => Record<string, unknown>) | undefined
      const face = injectFace?.('ses-1', {}) ?? {}
      expect(typeof face['load']).toBe('function')
      expect(typeof face['retry']).toBe('function')
      expect(typeof face['loadMore']).toBe('function')
    }
  })
})
