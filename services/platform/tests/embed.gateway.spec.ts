/** Gateway embed shell surface: no auth, no data, exact frame-ancestors. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PlatformConfig } from '../src/config.ts'
import {
  FakeIdentityService,
  FakeRuntimeManager,
  createGatewayTestConfig,
  createTestSigner,
  removeGatewayTestConfig,
  startTestGateway,
  type RunningTestGateway,
  type TestSigner,
} from './gateway.fakes.ts'

let config: PlatformConfig
let identity: FakeIdentityService
let runtime: FakeRuntimeManager
let signer: TestSigner
let gateway: RunningTestGateway

function withEmbed(base: PlatformConfig, overrides: Partial<PlatformConfig['embed']>): PlatformConfig {
  return { ...base, embed: { ...base.embed, ...overrides } }
}

async function start(): Promise<void> {
  identity = new FakeIdentityService()
  runtime = new FakeRuntimeManager()
  signer = createTestSigner(config)
  gateway = await startTestGateway(config, { identity, runtime, signer: signer.signer })
}

beforeEach(() => {
  config = withEmbed(createGatewayTestConfig(), {
    enabled: true,
    instanceId: 'dsh-instance-a',
    issuer: 'dsh-gateway',
    parentOrigins: ['http://127.0.0.1:5173'],
  })
})

afterEach(async () => {
  await gateway.close()
  removeGatewayTestConfig(config)
})

describe('embed shell route', () => {
  it('serves an unauthenticated, data-free workspace shell with exact frame-ancestors', async () => {
    await start()
    const response = await fetch(`${gateway.url}/embed/workspace`)
    expect(response.status).toBe(200)
    expect(response.headers.get('x-frame-options')).toBeNull()
    const csp = response.headers.get('content-security-policy') ?? ''
    expect(csp).toContain('frame-ancestors http://127.0.0.1:5173')
    expect(csp).toContain("default-src 'none'")
    const body = await response.text()
    expect(body).toContain("frame.type !== 'HELLO'")
    expect(body).toContain("authState = 'pending'")
    // The assistant must not rediscover the native app by matching its UI copy.
    expect(body).not.toContain('clickNewChat')
    expect(body).not.toContain('新建会话')
    expect(body).not.toContain('querySelectorAll')
    expect(body).not.toContain('/api/v1/')
    expect(body).not.toContain('document.cookie')
    expect(body).toContain("fetch('/api/embed/v1/redeem'")
    expect(body).toContain("fetch('/api/embed/v1/resolve'")
    expect(body).toContain('dsh-embed-inner=')
  })

  it('serves the assistant shell and rejects non-GET requests', async () => {
    await start()
    expect((await fetch(`${gateway.url}/embed/assistant`)).status).toBe(200)
    expect((await fetch(`${gateway.url}/embed/assistant`, { method: 'POST' })).status).toBe(405)
  })

  it('returns 404 when the embed switch is off', async () => {
    config = withEmbed(createGatewayTestConfig(), { enabled: false })
    await start()
    expect((await fetch(`${gateway.url}/embed/workspace`)).status).toBe(404)
  })
})
