/**
 * Composition root for the DSH platform services.
 *
 * One process serves the public gateway, the identity service, and the per-user
 * runtime supervisor. Splitting them into separate processes is a deployment
 * choice the modules already allow: each factory takes its own config and its
 * dependencies as values.
 *
 * @module @deepseek-ai/dsh-platform-services/app
 */

import { join } from 'node:path'
import { createPlatformConfig, ensureGatewayKeyPair, loadPlatformConfig, type PlatformConfig } from './config.ts'
import { createEmbedControl, type EmbedControlHandle } from './embed/control.ts'
import { createEmbedRuntime, type EmbedRuntime } from './embed/runtime.ts'
import { createGateway, type GatewayHandle } from './gateway/index.ts'
import { createAssertionSigner } from './gateway/signer.ts'
import { createIdentityService } from './identity/index.ts'
import { findPlatformUserStateById } from './identity/lookup.ts'
import { createIntegrationService, runPreflight } from './integration/index.ts'
import { createRuntimeManager } from './runtime/index.ts'
import type { SyncDatabase } from './storage/database.ts'
import { openSpaceDatabase } from './space/database.ts'
import { SpaceHttp } from './space/http.ts'
import { openSpaceService, type SpaceService } from './space/service.ts'
import { createRuntimeScopeResolver } from './space/runtime-scope.ts'
import { SpaceRuntimeCapability } from './space/capability.ts'
import type { IdentityService, IntegrationService, RuntimeManager } from './contracts.ts'

/** Everything a running platform process owns. */
export interface PlatformApp {
  readonly config: PlatformConfig
  readonly identity: IdentityService
  readonly runtime: RuntimeManager
  /** Present only when `DSH_INTEGRATION_ENABLED=true`. */
  readonly integration: IntegrationService | undefined
  /** Present only when `DSH_SPACE_ENABLED=true`. */
  readonly space: SpaceService | undefined
  /** Present only when `DSH_EMBED_ENABLED=true`. */
  readonly embed: EmbedRuntime | undefined
  /** Private control listener when the embed is enabled. */
  readonly embedControl: EmbedControlHandle | undefined
  readonly gateway: GatewayHandle
  /**
   * Start the public listener.
   * @returns the actual bound host and port.
   */
  listen(): Promise<{ host: string; port: number }>
  /** Stop the listener, every runtime this supervisor started, and the databases. */
  close(): Promise<void>
}

/** Explicit composition overrides for embedded deployments and probes. */
export interface PlatformAppOptions {
  /**
   * Extra environment copied into every runtime when the process backend runs.
   * Used by embedded deployments to supply model-provider settings and by
   * probes to point the runtime at a scripted provider; the container backend
   * rejects it.
   */
  readonly runtimeEnv?: Readonly<Record<string, string>>
}

/**
 * Wire the identity, runtime, and gateway services from one configuration.
 * @param config - resolved platform configuration; defaults to the environment.
 * @param options - explicit composition overrides for embedded deployments and probes.
 * @returns the composed application, not yet listening.
 */
export async function createPlatformApp(
  config: PlatformConfig = loadPlatformConfig(),
  options: PlatformAppOptions = {},
): Promise<PlatformApp> {
  const keys = ensureGatewayKeyPair(config.gateway)
  const signer = createAssertionSigner({
    privateKeyFile: keys.privateKeyFile,
    issuer: config.gateway.issuer,
    audience: config.gateway.audience,
    keyId: config.gateway.keyId,
    assertionTtlSeconds: config.gateway.assertionTtlSeconds,
  })
  const identity = await createIdentityService(config.identity)
  let integration: IntegrationService | undefined
  if (config.integration.enabled) {
    const preflight = await runPreflight(config.integration)
    integration = createIntegrationService(config.integration, preflight, {
      capabilitySecret: config.runtime.spaceKeySecret,
      resolveRuntimeUser: (userId) => findPlatformUserStateById(config.identity, userId),
      sessionLive: (sessionId, userId, permissionVersion) => identity.isSessionActive(sessionId, userId, permissionVersion),
      audit: (event) => {
        identity.recordAudit(event)
      },
    })
  }
  const runtimeApiUrl = config.integration.runtimeApiUrl !== ''
    ? config.integration.runtimeApiUrl
    : config.runtime.kind === 'container'
      ? 'http://platform:8080'
      : `http://127.0.0.1:${String(config.gateway.listenPort)}`
  const integrationReady = integration !== undefined && integration.status().state === 'ready'
  const spaceCapability = config.space.enabled ? new SpaceRuntimeCapability(config.runtime.spaceKeySecret) : undefined
  const envForUser = !integrationReady && spaceCapability === undefined
    ? undefined
    : (userId: string): Readonly<Record<string, string>> => {
        const state = findPlatformUserStateById(config.identity, userId)
        if (state === undefined) return {}
        const environment: Record<string, string> = {}
        // Forward the deployment's model credential so a user runtime reaches the
        // real provider instead of a mock stream.
        const deepseekApiKey = process.env.DEEPSEEK_API_KEY
        if (deepseekApiKey !== undefined && deepseekApiKey !== '') {
          environment.DEEPSEEK_API_KEY = deepseekApiKey
        }
        if (integrationReady && integration !== undefined) {
          environment.DSH_INTEGRATION_API_URL = runtimeApiUrl
          environment.DSH_INTEGRATION_CAPABILITY_TOKEN = integration.mintRuntimeToken(state.user, state.permissionVersion)
        }
        if (spaceCapability !== undefined) {
          environment.DSH_SPACE_API_URL = runtimeApiUrl
          environment.DSH_SPACE_CAPABILITY_TOKEN = spaceCapability.mint(state.user, state.permissionVersion)
        }
        return environment
      }
  const runtime = await createRuntimeManager(
    { ...config.runtime, dataDir: config.dataDir, realm: config.realm },
    {
      // Assertion facts the supervisor stamps on every runtime it starts.
      runtimeAuth: {
        publicKeyFile: keys.publicKeyFile,
        issuer: config.gateway.issuer,
        audience: config.gateway.audience,
        keyId: config.gateway.keyId,
        replayWindowSeconds: config.gateway.replayWindowSeconds,
        maxLifetimeSeconds: config.gateway.maxAssertionLifetimeSeconds,
      },
      publicOrigin: config.gateway.publicOrigin,
      publicAuthority: config.runtime.publicAuthority,
      dataDir: join(config.dataDir, 'runtime'),
      audit: (event) => {
        identity.recordAudit({
          action: event.action,
          outcome: event.outcome,
          userId: event.userId,
          detail: {
            generation: event.generation,
            errorCode: event.errorCode,
            runtimeId: event.runtimeId,
          },
        })
      },
      ...(options.runtimeEnv === undefined ? {} : { runtimeEnv: options.runtimeEnv }),
      ...(envForUser === undefined ? {} : { envForUser }),
    },
  )
  let spaceDatabase: SyncDatabase | undefined
  let space: SpaceService | undefined
  if (config.space.enabled) {
    spaceDatabase = openSpaceDatabase(config.identity.storage, config.dataDir)
    const scopeResolver = createRuntimeScopeResolver({
      runtime,
      signer,
      permissionVersionOf: (userId) => findPlatformUserStateById(config.identity, userId)?.permissionVersion,
      publicAuthority: config.runtime.publicAuthority,
    })
    space = await openSpaceService({
      config: config.space,
      database: spaceDatabase,
      secret: config.runtime.spaceKeySecret,
      realm: config.realm,
      scopeResolver,
    })
  }
  const embed = config.embed.enabled ? createEmbedRuntime(config.embed) : undefined
  const embedControl = embed === undefined
    ? undefined
    : createEmbedControl(config.embed, embed, {
        audience: config.gateway.audience,
        audit: (event) => {
          identity.recordAudit({
            action: event.action,
            outcome: event.outcome,
            ...(event.subject === undefined ? {} : { subject: event.subject }),
            ...(event.sessionRef === undefined ? {} : { detail: { sessionRef: event.sessionRef } }),
          })
        },
      })
  const gateway = await createGateway(config, {
    identity,
    runtime,
    signer,
    ...(integration === undefined ? {} : { integration }),
    space: new SpaceHttp(space),
    ...(spaceCapability === undefined ? {} : { spaceCapability }),
    ...(embed === undefined ? {} : { embed }),
  })
  const cleanupTimer = space === undefined
    ? undefined
    : setInterval(() => {
        void space.sweep().catch(() => undefined)
      }, config.space.cleanupIntervalMs)
  cleanupTimer?.unref()
  const archiveTimer = space === undefined || !config.space.archiveWorker
    ? undefined
    : setInterval(() => {
        void space.processDeliveries().catch(() => undefined)
      }, config.space.archiveIntervalMs)
  archiveTimer?.unref()
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    if (cleanupTimer !== undefined) clearInterval(cleanupTimer)
    if (archiveTimer !== undefined) clearInterval(archiveTimer)
    await embedControl?.close().catch(() => undefined)
    await gateway.close().catch(() => undefined)
    await integration?.close().catch(() => undefined)
    await runtime.close().catch(() => undefined)
    await identity.close().catch(() => undefined)
    spaceDatabase?.close()
  }
  return {
    config,
    identity,
    runtime,
    integration,
    space,
    embed,
    embedControl,
    gateway,
    listen: async () => {
      const bound = await gateway.listen()
      try {
        await embedControl?.listen()
      } catch (error) {
        await gateway.close().catch(() => undefined)
        throw error
      }
      return bound
    },
    close,
  }
}

/** Build a testing configuration without reading the process environment. */
export { createPlatformConfig }
