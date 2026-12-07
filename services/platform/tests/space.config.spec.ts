/** Space configuration validation for the alert channel. */
import { describe, expect, it } from 'vitest'
import { loadSpaceConfig } from '../src/space/config.ts'

const context = { appEnv: 'testing' as const, dataDir: 'C:/tmp/data', runtimeRoot: 'C:/tmp/spaces' }

describe('space alert configuration', () => {
  it('accepts an https webhook and a non-negative threshold', () => {
    const config = loadSpaceConfig({ DSH_SPACE_ALERT_WEBHOOK_URL: 'https://alerts.example/space', DSH_SPACE_BACKLOG_ALERT_THRESHOLD: '5' }, context)
    expect(config.alertWebhookUrl).toBe('https://alerts.example/space')
    expect(config.backlogAlertThreshold).toBe(5)
  })

  it('rejects a non-http webhook', () => {
    expect(() => loadSpaceConfig({ DSH_SPACE_ALERT_WEBHOOK_URL: 'ftp://alerts.example' }, context)).toThrow(/http or https/u)
  })

  it('rejects a negative backlog threshold', () => {
    expect(() => loadSpaceConfig({ DSH_SPACE_BACKLOG_ALERT_THRESHOLD: '-1' }, context)).toThrow(/non-negative integer|must not be negative/u)
  })
})
