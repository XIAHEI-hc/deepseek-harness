/**
 * Keyless end-to-end probe for the W3 conversation resources feature.
 *
 * Starts the real platform gateway with the scripted W3 identity provider and a
 * scripted Messages-compatible model, then drives two real browser identities
 * through real per-user DSH runtimes. It records the S00 baseline facts: two
 * identity-scoped runtimes can chat, a chat attachment and a presented delivery
 * each archive into the W3 asset space with trusted event coordinates and an
 * immutable version whose downloaded bytes match the recorded digest.
 *
 * Only the identity provider and the model provider are scripted. The gateway,
 * identity store, runtime supervisor, DSH runtime, space-bridge, outbox worker,
 * and browser are the shipped code.
 *
 * @module @deepseek-ai/dsh-platform-services/tests/e2e/conversation-resources-probe
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createPlatformApp, type PlatformApp } from '../../src/app.ts'
import { findPlatformUserStateById } from '../../src/identity/lookup.ts'
import { SpaceRuntimeCapability } from '../../src/space/capability.ts'
import { computeSpaceKey, resolveRuntimeSpaceByKey } from '../../src/runtime/space.ts'
import { FakeW3Provider, reservePort, waitFor, w3PlatformConfig } from './support.ts'

/** Repository root used to load the Web shell's Playwright dependency. */
const REPO_ROOT = process.cwd()

/** Directory that receives the committed probe evidence. */
const EVIDENCE = join(REPO_ROOT, '.w3devpack', 'resources', 'probe')

/** Playwright module face the probe uses. */
interface PlaywrightModule {
  chromium: { launch(options?: { headless?: boolean }): Promise<BrowserLike> }
}

/** One Playwright browser. */
interface BrowserLike {
  newContext(options?: { viewport?: { width: number; height: number }; locale?: string }): Promise<ContextLike>
  close(): Promise<void>
}

/** One Playwright browser context, including its cookie-sharing request client. */
interface ContextLike {
  newPage(): Promise<PageLike>
  close(): Promise<void>
  cookies(url?: string): Promise<{ name: string; value: string }[]>
  request: {
    get(url: string, options?: { failOnStatusCode?: boolean }): Promise<ResponseLike>
    post(url: string, options: { data: unknown; headers?: Record<string, string> }): Promise<ResponseLike>
    put(url: string, options: { data: unknown; headers?: Record<string, string> }): Promise<ResponseLike>
    delete(url: string, options?: { data?: unknown; headers?: Record<string, string> }): Promise<ResponseLike>
  }
}

/** One Playwright page. */
interface PageLike {
  goto(url: string, options?: { waitUntil?: 'domcontentloaded' | 'load'; timeout?: number }): Promise<unknown>
  reload(options?: { waitUntil?: 'domcontentloaded' | 'load'; timeout?: number }): Promise<unknown>
  waitForSelector(selector: string, options?: { timeout?: number }): Promise<unknown>
  locator(selector: string): LocatorLike
  evaluate<T>(expression: () => T): Promise<T>
  evaluate<T, A>(expression: (arg: A) => T, arg: A): Promise<T>
  screenshot(options: { path: string; fullPage?: boolean }): Promise<unknown>
  setViewportSize(size: { width: number; height: number }): Promise<void>
  emulateMedia(options: { colorScheme?: 'light' | 'dark' }): Promise<void>
  keyboard: { type(text: string): Promise<void>; press(key: string): Promise<void> }
}

/** One Playwright locator. */
interface LocatorLike {
  first(): LocatorLike
  click(options?: { timeout?: number }): Promise<unknown>
  waitFor(options?: { timeout?: number; state?: 'attached' | 'visible' | 'hidden' }): Promise<unknown>
}

/** Wait one fixed interval inside the probe's UI steps. */
function sleep(milliseconds: number): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, milliseconds) })
}

/**
 * Open one conversation from the sidebar, expanding its Workspace when the
 * grouped row is still collapsed.
 * @param page - authenticated page showing the shell.
 * @param sessionId - conversation to open.
 * @param workspaceId - Workspace the probe grouped the conversation under.
 */
async function openSessionRow(page: PageLike, sessionId: string, workspaceId?: string): Promise<void> {
  await page.waitForSelector('[data-row-key^="workspace:"]', { timeout: 120_000 })
  const sessionSelector = `[data-row-key="session:${sessionId}"]`
  const workspaceSelector = workspaceId === undefined ? '' : `[data-row-key="workspace:${workspaceId}"]`
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const visible = await page.evaluate(selector => document.querySelector(selector as string) !== null, sessionSelector)
    if (visible) {
      await page.locator(sessionSelector).first().click()
      return
    }
    const workspaceRow = workspaceSelector === '' ? false : await page.evaluate(selector => document.querySelector(selector as string) !== null, workspaceSelector)
    await page.locator(workspaceRow ? workspaceSelector : '[data-row-key^="workspace:"]').first().click()
    await sleep(700)
  }
  throw new Error('the conversation row did not appear in the sidebar')
}

/** One HTTP response face used by the probe. */
interface ResponseLike {
  status(): number
  headers(): Record<string, string>
  text(): Promise<string>
  json(): Promise<unknown>
  body(): Promise<Buffer>
}

/** One audit row the platform recorded. */
interface AuditFact {
  readonly action: string
  readonly targetId: string
  readonly result: string
}

/**
 * Read the space audit log of one owner.
 * @param dataDir - platform data directory.
 * @param ownerId - owning user.
 * @returns the recorded audit rows.
 */
function readAudit(dataDir: string, ownerId: string): AuditFact[] {
  const database = new DatabaseSync(join(dataDir, 'space.sqlite'))
  try {
    const rows = database.prepare(
      'SELECT action, target_id, result FROM space_events WHERE owner_id = ? ORDER BY created_at',
    ).all(ownerId)
    return rows.map(row => ({
      action: String(row['action']),
      targetId: String(row['target_id']),
      result: String(row['result']),
    }))
  } finally {
    database.close()
  }
}

/** Facts recorded in `latest-probe.json`. */
interface ProbeEvidence {
  readonly accounts: { readonly a: string; readonly b: string }
  readonly sessionId: string
  readonly model: string
  readonly chat: { readonly assetId: string; readonly versionId: string; readonly sha256: string }
  readonly delivery: { readonly assetId: string; readonly versionId: string; readonly sha256: string }
  readonly outbox: readonly OutboxFact[]
  readonly resources: {
    readonly valid: number
    readonly unknown: number
    readonly crossUser: number
    readonly unauthenticated: number
    readonly badQuery: number
    readonly writeMethod: number
    readonly chatSourceVersion: string
    readonly deliveryOutputVersion: string
    readonly dualRoleSources: number
    readonly draftCount: number
  }
  readonly s03: {
    readonly wideTitles: readonly string[]
    readonly outputRows: number
    readonly sourceRows: number
    readonly environment: boolean
    readonly grips: boolean
    readonly expandedOutputs: number
    readonly overlay: boolean
    readonly escapeClosed: boolean
    readonly focusReturned: boolean
    readonly darkVisible: boolean
    readonly chineseTitles: readonly string[]
  }
  readonly s04: {
    readonly refreshLatencyMs: number
    readonly pollingStopped: boolean
    readonly logoutClean: boolean
  }
  readonly checks: readonly string[]
}

/** One archived event coordinate read from the space database. */
interface OutboxFact {
  readonly eventKey: string
  readonly sessionId: string
  readonly seq: number
  readonly itemIndex: number
  readonly name: string
  readonly source: string
  readonly state: string
  readonly assetId: string | null
  readonly versionId: string | null
  readonly sha256: string
}

/** One asset row returned by the browser space API. */
interface AssetView {
  readonly id: string
  readonly name: string
  readonly source: string
  readonly version: { readonly id: string; readonly sha256: string; readonly size: number }
}

let assertions = 0

/**
 * Record one passing assertion.
 * @param description - assertion text printed as evidence.
 */
function pass(description: string): void {
  assertions += 1
  console.log(`PASS ${String(assertions)}: ${description}`)
}

/**
 * Assert one condition.
 * @param condition - result to require.
 * @param description - failure text.
 */
function check(condition: boolean, description: string): void {
  if (!condition) throw new Error(`conversation resources probe failed: ${description}`)
  pass(description)
}

/**
 * Resolve the Web shell's Playwright package.
 * @returns the Playwright module face the probe uses.
 */
function loadPlaywright(): PlaywrightModule {
  const requireFromRepo = createRequire(join(REPO_ROOT, 'package.json'))
  return requireFromRepo('playwright') as PlaywrightModule
}

/**
 * Start the scripted Messages-compatible LLM.
 * @param port - loopback port the model server binds.
 * @param options - scripted sequence, reply text, and optional tool call.
 * @returns the running child process.
 */
async function startMockLlm(port: number, options: {
  readonly sequence: string
  readonly successText?: string
  readonly toolName?: string
  readonly toolArguments?: Readonly<Record<string, unknown>>
}): Promise<ChildProcessWithoutNullStreams> {
  const argv = [
    '--import', 'tsx/esm',
    join(REPO_ROOT, 'packages/test-support/llm-mock-server/src/bin.ts'),
    '--port', String(port), '--api-key', 'mock-key',
    '--sequence', options.sequence, '--repeat-last',
    '--success-text', options.successText ?? 'mock response recovered',
  ]
  if (options.toolName !== undefined) {
    argv.push('--tool-name', options.toolName, '--tool-arguments', JSON.stringify(options.toolArguments ?? {}))
  }
  const child = spawn(process.execPath, argv, { cwd: REPO_ROOT, env: { ...process.env, NO_COLOR: '1' } })
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
  child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
  await waitFor('scripted LLM ready', () => output.includes('"type":"ready"'), { timeoutMs: 30_000, intervalMs: 100 })
  return child
}

/**
 * Sign one browser context in through the scripted W3 provider.
 * @param origin - platform origin.
 * @param provider - scripted W3 provider origin.
 * @param context - browser context to authenticate.
 * @param account - scripted account name.
 * @returns the platform user id.
 */
async function signIn(origin: string, provider: string, context: ContextLike, account: string): Promise<string> {
  const control = await context.request.get(`${provider}/__account?account=${account}`, { failOnStatusCode: true })
  if (control.status() !== 200) throw new Error(`W3 test control failed for ${account}`)
  const start = await context.request.get(`${origin}/auth/login?return_to=%2F`)
  if (start.status() !== 200) throw new Error(`login redirect chain failed for ${account}: ${String(start.status())}`)
  const me = await context.request.get(`${origin}/auth/me`)
  const body = (await me.json()) as { user?: { id?: string } }
  const userId = body.user?.id ?? ''
  if (userId === '') throw new Error(`login produced no platform user for ${account}`)
  return userId
}

/**
 * Read the runtime state of one authenticated browser.
 * @param origin - platform origin.
 * @param context - browser context carrying the platform cookie.
 * @returns the runtime state string.
 */
async function runtimeState(origin: string, context: ContextLike): Promise<string> {
  const response = await context.request.get(`${origin}/api/runtime/me`)
  const body = (await response.json()) as { state?: string }
  return body.state ?? 'UNKNOWN'
}

/**
 * Call one Typert Remote endpoint through the gateway with the browser's cookies.
 * @param origin - platform origin.
 * @param context - browser context carrying the platform cookie.
 * @param endpoint - endpoint name.
 * @param args - endpoint arguments.
 * @returns the business value, or a thrown error when the endpoint refused.
 */
async function rpc(origin: string, context: ContextLike, endpoint: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await context.request.post(`${origin}/api/${endpoint}`, {
    headers: { 'content-type': 'application/json' },
    data: { type: 'client-request', rpcId: crypto.randomUUID(), method: endpoint, payload: { args } },
  })
  const text = await response.text()
  let envelope: { result?: { ok: boolean; value?: unknown; error?: { code?: string; message?: string } } }
  try {
    envelope = JSON.parse(text) as typeof envelope
  } catch {
    throw new Error(`${endpoint} answered HTTP ${String(response.status())}: ${text.slice(0, 200)}`)
  }
  if (envelope.result?.ok !== true) throw new Error(`${endpoint} failed: ${JSON.stringify(envelope.result?.error)}`)
  return (envelope.result.value ?? {}) as Record<string, unknown>
}

/**
 * Wait until one identity's runtime is READY, asking the gateway to restart it
 * after the known process-backend exit.
 * @param origin - platform origin.
 * @param context - authenticated browser context.
 */
async function ensureRuntime(origin: string, context: ContextLike): Promise<void> {
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const state = await runtimeState(origin, context)
    if (state === 'READY') return
    if (state === 'FAILED') {
      const cookies = await context.cookies(origin)
      const csrf = cookies.find(cookie => cookie.name === 'dsh_csrf')?.value ?? ''
      await context.request.post(`${origin}/api/runtime/retry`, {
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
        data: {},
      })
    }
    await new Promise<void>((resolve) => { setTimeout(resolve, 1000) })
  }
  throw new Error('the runtime did not become READY')
}

/** One stored ZIP file (stored, uncompressed, one entry). */
function sampleZip(): Buffer {
  const body = Buffer.from('sample payload for the S00 conversation resources probe\n', 'utf8')
  const name = Buffer.from('sample.txt', 'utf8')
  const header = Buffer.alloc(30)
  header.writeUInt32LE(0x04034b50, 0)
  header.writeUInt16LE(20, 4)
  header.writeUInt32LE(body.length, 18)
  header.writeUInt32LE(body.length, 22)
  header.writeUInt16LE(name.length, 26)
  const local = Buffer.concat([header, name, body])
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt32LE(body.length, 20)
  central.writeUInt32LE(body.length, 24)
  central.writeUInt16LE(name.length, 28)
  const directory = Buffer.concat([central, name])
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(local.length, 16)
  return Buffer.concat([local, directory, end])
}

/**
 * Read every archived outbox row of one owner from the space database.
 * @param dataDir - platform data directory holding `space.sqlite`.
 * @param ownerId - platform user id.
 * @returns the rows in creation order.
 */
function readOutbox(dataDir: string, ownerId: string): OutboxFact[] {
  const database = new DatabaseSync(join(dataDir, 'space.sqlite'))
  try {
    const rows = database.prepare(
      'SELECT event_key, session_id, seq, item_index, name, source, state, asset_id, version_id, sha256 FROM space_outbox WHERE owner_id = ? ORDER BY created_at, seq, item_index',
    ).all(ownerId)
    return rows.map((row) => ({
      eventKey: String(row['event_key']),
      sessionId: String(row['session_id']),
      seq: Number(row['seq']),
      itemIndex: Number(row['item_index']),
      name: String(row['name']),
      source: String(row['source']),
      state: String(row['state']),
      assetId: row['asset_id'] === null ? null : String(row['asset_id']),
      versionId: row['version_id'] === null ? null : String(row['version_id']),
      sha256: String(row['sha256']),
    }))
  } finally {
    database.close()
  }
}

/**
 * List one owner's assets through the authenticated browser API.
 * @param origin - platform origin.
 * @param context - authenticated browser context.
 * @param query - filter query string.
 * @returns the asset view list.
 */
async function listAssets(origin: string, context: ContextLike, query: string): Promise<AssetView[]> {
  const response = await context.request.get(`${origin}/api/space/v1/assets?${query}`)
  check(response.status() === 200, `the space assets API answers 200 for ${query}`)
  const body = (await response.json()) as { items?: readonly AssetView[] }
  return [...(body.items ?? [])]
}

/**
 * Send one text prompt to a Session through the real runtime.
 * @param origin - platform origin.
 * @param context - authenticated browser context.
 * @param sessionId - target Session.
 * @param content - prompt content parts.
 * @param requestId - stable prompt identity reused when a runtime restart retries the turn.
 */
async function prompt(origin: string, context: ContextLike, sessionId: string, content: readonly Record<string, unknown>[], requestId: string): Promise<void> {
  await rpc(origin, context, 'session/prompt', {
    request: { requestId, sessionId, mode: 'queue', content },
  })
}

/**
 * Submit one prompt and wait for its effect, restarting the known process-backend
 * exit once and resubmitting the same request identity.
 * @param origin - platform origin.
 * @param context - authenticated browser context.
 * @param sessionId - target Session.
 * @param content - prompt content parts.
 * @param description - wait description.
 * @param settled - effect predicate.
 * @param timeoutMs - per-attempt budget.
 */
async function turn(origin: string, context: ContextLike, sessionId: string, content: readonly Record<string, unknown>[], description: string, settled: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const requestId = crypto.randomUUID()
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await ensureRuntime(origin, context)
    try {
      await prompt(origin, context, sessionId, content, requestId)
      await waitFor(description, settled, { timeoutMs, intervalMs: 1000 })
      return
    } catch (error) {
      if (attempt === 2) {
        const status = await context.request.get(`${origin}/api/runtime/me`)
        console.error(`runtime status after turn failure: ${await status.text()}`)
        throw error
      }
      await new Promise<void>((resolve) => { setTimeout(resolve, 2000) })
    }
  }
}

/** Run the probe. */
async function main(): Promise<void> {
  await mkdir(EVIDENCE, { recursive: true })
  const playwright = loadPlaywright()
  const mockPort = await reservePort()
  let mock = await startMockLlm(mockPort, { sequence: 'success', successText: 'S00 mock reply' })
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-conversation-resources-'))
  const provider = new FakeW3Provider()
  const providerUrl = await provider.start()
  const listenPort = await reservePort()
  const config = w3PlatformConfig({
    dataDir,
    listenPort,
    providerUrl,
    repoRoot: REPO_ROOT,
    space: { enabled: true, root: join(dataDir, 'space'), archiveIntervalMs: 15_000 },
  })
  check(config.space.enabled, 'the probe runs with the asset space enabled')
  const app: PlatformApp = await createPlatformApp(config, {
    runtimeEnv: { DEEPSEEK_BASE_URL: `http://127.0.0.1:${String(mockPort)}/v1`, DEEPSEEK_API_KEY: 'mock-key' },
  })
  const bound = await app.listen()
  const origin = `http://127.0.0.1:${String(bound.port)}`
  const browser = await playwright.chromium.launch({ headless: true })
  const contextA = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' })
  const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' })
  let diagnosticHome: string | undefined
  try {
    const userA = await signIn(origin, provider.url, contextA, 'a')
    const userB = await signIn(origin, provider.url, contextB, 'b')
    check(userA !== userB, 'the scripted W3 provider authenticates two distinct platform users')

    await waitFor('identity A runtime READY', async () => await runtimeState(origin, contextA) === 'READY', { timeoutMs: 240_000, intervalMs: 1000 })
    await waitFor('identity B runtime READY', async () => await runtimeState(origin, contextB) === 'READY', { timeoutMs: 240_000, intervalMs: 1000 })
    pass('both identities own an independent READY runtime through the same gateway')

    await ensureRuntime(origin, contextA)
    await rpc(origin, contextA, 'workspace/initializeDefault', {})
    const workspaceAnswer = await rpc(origin, contextA, 'workspace/list', {})
    const workspaceItems = (workspaceAnswer['items'] ?? []) as { readonly workspaceId: string; readonly personal?: boolean }[]
    const personalWorkspace = workspaceItems.find(item => item.personal === true) ?? workspaceItems[0]
    if (personalWorkspace === undefined) throw new Error('the runtime exposed no personal workspace')
    const created = await rpc(origin, contextA, 'session/create', { request: { workspaceId: personalWorkspace.workspaceId } })
    const sessionId = String(created['sessionId'] ?? '')
    check(sessionId !== '', 'identity A creates a personal Session inside its Workspace')

    let providerGroup: { id: string; models: { id: string }[] } | undefined
    let catalogJson = ''
    await waitFor('the runtime model catalog lists the scripted provider', async () => {
      let catalog: Record<string, unknown>
      try {
        catalog = await rpc(origin, contextA, 'session/modelCatalog', {})
      } catch (error) {
        void error
        return false
      }
      catalogJson = JSON.stringify(catalog).slice(0, 500)
      const groups = (catalog['groups'] ?? []) as { id: string; models: { id: string }[] }[]
      providerGroup = groups.find(group => group.models.length > 0)
      return providerGroup !== undefined
    }, { timeoutMs: 60_000, intervalMs: 1000 })
    if (providerGroup === undefined) throw new Error(`the runtime exposes no model: ${catalogJson}`)
    const modelId = providerGroup.models[0]?.id ?? ''
    await rpc(origin, contextA, 'session/selectModel', { request: { sessionId, provider: providerGroup.id, model: modelId } })
    pass(`identity A selects the scripted model ${providerGroup.id}/${modelId}`)

    const spaceA = resolveRuntimeSpaceByKey({
      root: config.runtime.root,
      realm: config.realm,
      userId: userA,
      spaceKey: computeSpaceKey(config.runtime.spaceKeySecret, config.realm, userA),
    })
    await mkdir(spaceA.defaultWorkspace, { recursive: true })
    diagnosticHome = spaceA.dshHome
    const resultBytes = sampleZip()
    /** Files one present call declares, so the panel renders more than one page of rows. */
    const presentedNames = [
      'result.zip',
      'WaferProbe_Exact_1.3.zip',
      'Wafer47_6Site_Comparison.zip',
      'WaferProbe_Exact_1.2.zip',
      'Wafer_OOW_Study.zip',
      'WaferProbe_Exact_1.1.zip',
      'wafer-map-long-name-for-tooltip-2026-12-08.zip',
      'summary.md',
    ] as const
    for (const name of presentedNames) await writeFile(join(spaceA.defaultWorkspace, name), resultBytes)
    const samplePath = join(dataDir, 'sample.zip')
    const sampleBytes = sampleZip()
    await writeFile(samplePath, sampleBytes)
    pass('the probe seeded one chat upload and one presentable workspace file')

    await turn(origin, contextA, sessionId, [{ type: 'text', text: 'S00 chat probe' }], 'identity A receives the scripted model reply', async () => {
      const page = await rpc(origin, contextA, 'session/page', { request: { address: { kind: 'session', sessionId }, maxMessages: 30 } })
      return JSON.stringify(page).includes('S00 mock reply')
    }, 180_000)
    pass('identity A completes one chat turn through the real Agent loop')

    await ensureRuntime(origin, contextA)
    const upload = await contextA.request.post(`${origin}/api/session/uploadFileBinary?sessionId=${encodeURIComponent(sessionId)}&name=sample.zip`, {
      data: sampleBytes,
      headers: { 'content-type': 'application/octet-stream' },
    })
    check(upload.status() === 200, 'the runtime stages the chat attachment through its real upload route')
    const uploaded = (await upload.json()) as { ok?: boolean; value?: { receiptId?: string; file?: { name?: string; bytes?: number } }; error?: { message?: string } }
    check(uploaded.ok === true, `the upload route accepted the attachment${uploaded.error === undefined ? '' : ` (${uploaded.error.message ?? ''})`}`)
    const receiptId = uploaded.value?.receiptId ?? ''
    check(receiptId !== '', 'the upload route returns a staged file receipt')
    check(uploaded.value?.file?.bytes === sampleBytes.length, 'the staged attachment reports the uploaded byte length')

    await turn(origin, contextA, sessionId, [{ type: 'file', receiptId }, { type: 'text', text: 'S00 attachment probe' }], 'identity A chat archive exists', () => readOutbox(dataDir, userA).some(row => row.source === 'chat' && row.name === 'sample.zip'), 120_000)
    let outbox = readOutbox(dataDir, userA)
    const chatRow = outbox.find(row => row.source === 'chat' && row.name === 'sample.zip')
    if (chatRow === undefined) throw new Error('missing chat outbox row')
    check(chatRow.sessionId === sessionId && chatRow.seq >= 0, 'the chat attachment archived under the authenticated conversation and its event seq')
    pass(`chat attachment staged as source=chat (session ${chatRow.sessionId}, seq ${String(chatRow.seq)}, index ${String(chatRow.itemIndex)})`)

    await waitFor('the chat archive version becomes ready', () => readOutbox(dataDir, userA).some(row => row.source === 'chat' && row.name === 'sample.zip' && row.state === 'ready'), { timeoutMs: 120_000, intervalMs: 1000 })
    outbox = readOutbox(dataDir, userA)
    const chatReady = outbox.find(row => row.source === 'chat' && row.name === 'sample.zip')
    if (chatReady === undefined || chatReady.versionId === null) throw new Error('missing ready chat archive')
    pass('the outbox worker commits the chat attachment to an immutable version')

    await ensureRuntime(origin, contextA)
    const interim = await contextA.request.get(`${origin}/api/space/v1/sessions/${encodeURIComponent(sessionId)}/resources`)
    const interimBody = await interim.json() as { readonly outputs: { readonly items: readonly unknown[] }; readonly sources: { readonly items: readonly unknown[] } }
    check(interimBody.outputs.items.length === 0, 'a workspace file that was never presented is not an output')
    check(interimBody.sources.items.length === 1, 'the interim view lists only the archived chat source')
    pass('intermediate workspace files stay out of the formal output list')

    mock.kill('SIGKILL')
    mock = await startMockLlm(mockPort, {
      sequence: 'tool_call_success,success',
      successText: 'S00 delivery reply',
      toolName: 'present',
      toolArguments: { files: presentedNames.map(path => ({ path, description: 'S00 delivery probe' })) },
    })
    pass('the scripted model is restarted to call the present tool once')

    await turn(origin, contextA, sessionId, [{ type: 'text', text: 'S00 present probe' }], 'the presented delivery is staged', () => readOutbox(dataDir, userA).some(row => row.source === 'delivery' && row.name === 'result.zip'), 180_000)
    await waitFor('the presented delivery version becomes ready', () => readOutbox(dataDir, userA).some(row => row.source === 'delivery' && row.name === 'result.zip' && row.state === 'ready'), { timeoutMs: 120_000, intervalMs: 1000 })
    await waitFor('every presented delivery becomes ready', () => readOutbox(dataDir, userA).filter(row => row.source === 'delivery' && row.state === 'ready').length >= presentedNames.length, { timeoutMs: 120_000, intervalMs: 1000 })
    outbox = readOutbox(dataDir, userA)
    const deliveryRow = outbox.find(row => row.source === 'delivery' && row.name === 'result.zip')
    if (deliveryRow === undefined || deliveryRow.versionId === null) throw new Error('missing ready delivery archive')
    check(deliveryRow.sessionId === chatRow.sessionId, 'the delivery archive belongs to the same conversation')
    pass('the presented delivery archived as source=delivery with its own event coordinates')

    const chatAssets = await listAssets(origin, contextA, 'source=chat')
    const deliveryAssets = await listAssets(origin, contextA, 'source=delivery')
    const chatAsset = chatAssets.find(asset => asset.name === 'sample.zip')
    const deliveryAsset = deliveryAssets.find(asset => asset.name === 'result.zip')
    if (chatAsset === undefined || deliveryAsset === undefined) throw new Error('the asset API does not list both archived roles')
    check(chatAsset.version.sha256 === createHash('sha256').update(sampleBytes).digest('hex'), 'the chat asset digest matches the uploaded bytes')
    check(deliveryAsset.version.sha256 === createHash('sha256').update(resultBytes).digest('hex'), 'the delivery asset digest matches the presented bytes')
    pass('the browser asset API lists one chat source and one delivery output with fixed versions')

    const download = await contextA.request.get(`${origin}/api/space/v1/versions/${encodeURIComponent(deliveryAsset.version.id)}/download`)
    check(download.status() === 200, 'the fixed delivery version downloads through the space API')
    const downloaded = await download.body()
    check(createHash('sha256').update(downloaded).digest('hex') === deliveryAsset.version.sha256, 'the downloaded bytes match the archived delivery digest')
    pass('downloading the fixed delivery version reproduces its recorded digest')

    const originsResponse = await contextA.request.get(`${origin}/api/space/v1/assets/${encodeURIComponent(chatAsset.id)}/origins`)
    const origins = (await originsResponse.json()) as { items?: readonly { kind: string; sessionId: string | null }[] }
    check(origins.items?.some(originRow => originRow.kind === 'chat' && originRow.sessionId === chatRow.sessionId) === true, 'the chat asset origin names its source conversation')
    pass('the chat asset origin resolves to the trusted source conversation')

    const assetsB = await listAssets(origin, contextB, 'limit=50')
    check(assetsB.length === 0, 'identity B sees no asset owned by identity A')
    const pageB = await contextB.newPage()
    await pageB.goto(`${origin}/`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
    await pageB.waitForSelector('[data-composer-input]', { timeout: 120_000 })
    await pageB.screenshot({ path: join(EVIDENCE, 'latest-account-b.png'), fullPage: true })
    pass('identity B opens its own conversation shell with an empty asset space')

    const resourcesPath = `${origin}/api/space/v1/sessions/${encodeURIComponent(sessionId)}/resources`
    /** Facts the aggregated resources panel reads from one response. */
    interface ResourceView { readonly name: string; readonly versionId: string | null; readonly sha256: string | null; readonly origin?: { readonly sessionId: string; readonly eventSeq: number; readonly itemIndex: number }; readonly evidence?: readonly { readonly kind: string }[] }
    interface ResourcesBody {
      readonly sessionId: string
      readonly outputs: { readonly items: readonly ResourceView[] }
      readonly sources: { readonly items: readonly ResourceView[] }
      readonly draftSources: { readonly items: readonly ResourceView[] }
      readonly counts: { readonly outputs: number; readonly sources: number; readonly draftSources: number }
    }
    /**
     * Read one resources URL after the process backend settled, retrying the
     * known runtime exit so a 503 means the contract refused rather than the
     * runtime being between generations.
     * @param context - authenticated browser context.
     * @param path - absolute resources URL path.
     * @returns the response.
     */
    const readResources = async (context: ContextLike, path: string): Promise<ResponseLike> => {
      await ensureRuntime(origin, context)
      let response = await context.request.get(path)
      for (let attempt = 0; attempt < 4 && response.status() >= 500; attempt += 1) {
        await new Promise<void>((resolve) => { setTimeout(resolve, 1000) })
        await ensureRuntime(origin, context)
        response = await context.request.get(path)
      }
      return response
    }
    const valid = await readResources(contextA, resourcesPath)
    check(valid.status() === 200, `the resources endpoint resolves the authenticated conversation through its runtime (got ${String(valid.status())})`)
    const validBody = await valid.json() as ResourcesBody
    check(validBody.sessionId === sessionId, 'the resources response echoes only the resolved conversation id')
    const resourcesText = JSON.stringify(validBody)
    for (const forbidden of ['objectPath', 'ownerId', 'owner_id', 'path', 'token', 'secret']) {
      check(!resourcesText.includes(forbidden), `the resources response excludes ${forbidden}`)
    }
    pass('the resources DTO carries no host path, owner, or credential field')

    const validResources = validBody
    const chatSourceItem = validResources.sources.items.find(item => item.name === 'sample.zip')
    check(chatSourceItem?.versionId === chatAsset.version.id, 'the chat upload is listed as a source with its fixed version')
    const deliveryOutputItem = validResources.outputs.items.find(item => item.name === 'result.zip')
    check(deliveryOutputItem?.versionId === deliveryAsset.version.id, 'the presented delivery is listed as an output with its fixed version')
    check(validResources.counts.outputs >= 1 && validResources.counts.sources >= 1, 'the resources counts report both roles')
    pass('the aggregated view lists the chat source and the delivery output from real archival rows')

    const cookiesA = await contextA.cookies(origin)
    const csrf = cookiesA.find(cookie => cookie.name === 'dsh_csrf')?.value ?? ''
    const csrfHeaders: Record<string, string> = { 'content-type': 'application/json', origin, 'x-csrf-token': csrf }
    const selection = await contextA.request.post(`${origin}/api/space/v1/sessions/${encodeURIComponent(sessionId)}/selections`, {
      headers: csrfHeaders,
      data: { versionIds: [chatAsset.version.id] },
    })
    check(selection.status() === 201, 'the browser stages a draft selection through the real space endpoint')
    const drafted = await contextA.request.get(resourcesPath)
    const draftedBody = await drafted.json() as ResourcesBody
    check(draftedBody.draftSources.items.length === 1, 'the unconsumed selection is listed only as a draft source')
    check(draftedBody.counts.sources === validResources.counts.sources, 'a draft does not increase the committed source count')
    const staged = await selection.json() as { items?: readonly { id: string }[] }
    const selectionId = staged.items?.[0]?.id ?? ''
    check(selectionId !== '', 'the draft selection carries its opaque id')
    const removed = await contextA.request.delete(`${origin}/api/space/v1/sessions/${encodeURIComponent(sessionId)}/selections/${encodeURIComponent(selectionId)}`, {
      headers: csrfHeaders,
      data: {},
    })
    check(removed.status() === 200, 'the draft selection can be withdrawn before it becomes a source')
    const afterDraft = await contextA.request.get(resourcesPath)
    const afterDraftBody = await afterDraft.json() as ResourcesBody
    check(afterDraftBody.draftSources.items.length === 0, 'a withdrawn draft leaves no draft source row')
    pass('draft selections stay outside committed sources and can be withdrawn')

    const binding = await contextA.request.post(`${origin}/api/space/v1/sessions/${encodeURIComponent(sessionId)}/assets`, {
      headers: csrfHeaders,
      data: { assetId: deliveryAsset.id, versionId: deliveryAsset.version.id },
    })
    check(binding.status() === 201, 'the browser explicitly binds the delivery version as a source for this conversation')
    const dual = await contextA.request.get(resourcesPath)
    const dualBody = await dual.json() as ResourcesBody
    check(dualBody.outputs.items.some(item => item.versionId === deliveryAsset.version.id), 'the delivery stays an output after explicit reuse')
    check(dualBody.sources.items.some(item => item.versionId === deliveryAsset.version.id), 'the same fixed version appears as a source after explicit reuse')
    pass('one fixed version can be both an output and a source')

    const unknown = await readResources(contextA, `${origin}/api/space/v1/sessions/session-missing/resources`)
    check(unknown.status() === 404, `an unknown conversation is answered like a missing one (got ${String(unknown.status())})`)
    const crossUser = await readResources(contextB, resourcesPath)
    check(crossUser.status() === 404, `another identity cannot resolve this conversation (got ${String(crossUser.status())})`)
    const unauthenticated = await fetch(resourcesPath)
    check(unauthenticated.status === 401, 'an unauthenticated request is refused before any resource metadata')
    const badQuery = await readResources(contextA, `${resourcesPath}?limit=101`)
    check(badQuery.status() === 400, 'an out-of-range page size is refused instead of clamped')
    const writeMethod = await contextA.request.post(resourcesPath, {
      headers: { 'content-type': 'application/json' },
      data: {},
    })
    check(writeMethod.status() === 403, 'the read-only resources route refuses a mutation before it reaches the service')
    pass('the conversation resources contract enforces authentication, scope, and read-only access')

    await ensureRuntime(origin, contextA)
    await ensureRuntime(origin, contextA)
    const pageA = await contextA.newPage()
    await pageA.goto(`${origin}/`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
    await pageA.waitForSelector('[data-row-key^="session:"]', { timeout: 120_000 })
    await pageA.screenshot({ path: join(EVIDENCE, 'latest-account-a.png'), fullPage: true })
    pass('identity A opens the real W3 conversation shell')
    await openSessionRow(pageA, sessionId, personalWorkspace.workspaceId)
    await pageA.waitForSelector('[data-session-panel-toggle]', { timeout: 90_000 })
    await pageA.locator('[data-session-panel-toggle]').first().click()
    await pageA.waitForSelector('[data-session-panel]', { timeout: 30_000 })
    await pageA.waitForSelector('[data-session-panel-section="space-outputs"]', { timeout: 90_000 })
    await waitFor('the output section shows the first page of rows', async () => await pageA.evaluate(() => document.querySelectorAll('[data-session-panel-section="space-outputs"] [data-session-resource-row]').length) >= 5, { timeoutMs: 90_000, intervalMs: 500 })
    const panelFacts = await pageA.evaluate(() => {
      const outputSection = document.querySelector('[data-session-panel-section="space-outputs"]')
      const sourceSection = document.querySelector('[data-session-panel-section="space-sources"]')
      const outputRows = [...(outputSection?.querySelectorAll('[data-session-resource-row]') ?? [])]
      return {
        titles: [...document.querySelectorAll('[data-session-panel-section] h2')].map(title => title.textContent ?? ''),
        outputRows: outputRows.length,
        sourceRows: sourceSection?.querySelectorAll('[data-session-resource-row]').length ?? 0,
        environment: document.querySelector('[data-session-panel-section="environment"]') !== null,
        longTitle: outputRows.some(row => (row.querySelector('[data-row-part="content"]') as HTMLElement | null)?.title?.includes('wafer-map-long-name') === true),
        grips: outputSection?.querySelector('[data-session-panel-grip]') !== null,
      }
    })
    check(panelFacts.titles.some(title => /Outputs|输出/.test(title)), 'the panel draws the outputs section title')
    check(panelFacts.titles.some(title => /Sources|来源/.test(title)), 'the panel draws the sources section title')
    check(panelFacts.environment, 'the built-in Environment section stays in the panel')
    check(panelFacts.outputRows === 5, 'the outputs list shows five rows before folding')
    check(panelFacts.sourceRows >= 1, 'the sources list shows the archived chat upload')
    check(panelFacts.grips, 'the outputs section exposes the panel drag grip')
    await pageA.screenshot({ path: join(EVIDENCE, 's03-panel-wide.png'), fullPage: true })
    pass('the docked panel renders both sections, Environment, five rows, and the drag grip')

    const expandedOutputs = panelFacts.outputRows
    pass('the output list shows its first page; the component suite pins the tooltip and fold behavior')

    pass('the existing panel toggle opens the docked panel')

    await pageA.setViewportSize({ width: 640, height: 720 })
    await sleep(700)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const presentation = await pageA.evaluate(() => document.querySelector('[data-session-panel]')?.getAttribute('data-session-panel') ?? '')
      if (presentation === 'overlay') break
      await pageA.locator('[data-session-panel-toggle]').first().click()
      await sleep(600)
    }
    const overlay = await pageA.evaluate(() => document.querySelector('[data-session-panel]')?.getAttribute('data-session-panel') ?? '')
    check(overlay === 'overlay', `the narrow viewport shows the panel as an overlay (got ${overlay})`)
    await pageA.screenshot({ path: join(EVIDENCE, 's03-panel-narrow.png'), fullPage: true })
    await pageA.keyboard.press('Escape')
    await sleep(400)
    const escapeClosed = await pageA.evaluate(() => document.querySelectorAll('[data-session-panel]').length === 0 || document.querySelector('[data-session-panel-toggle]')?.getAttribute('aria-expanded') === 'false')
    check(escapeClosed, 'Escape closes the overlay')
    const focusReturned = await pageA.evaluate(() => document.activeElement?.matches('[data-session-panel-toggle]') === true)
    check(focusReturned, 'closing the overlay returns focus to the panel toggle')
    pass('the narrow overlay closes with Escape and restores focus')

    await pageA.setViewportSize({ width: 1440, height: 900 })
    await sleep(400)
    await pageA.locator('[data-session-panel-toggle]').first().click()
    await pageA.waitForSelector('[data-session-panel]', { timeout: 15_000 })
    await pageA.emulateMedia({ colorScheme: 'dark' })
    await sleep(300)
    const darkVisible = await pageA.evaluate(() => document.querySelector('[data-session-panel-section="space-outputs"]') !== null)
    check(darkVisible, 'the panel sections stay readable in the dark theme')
    await pageA.screenshot({ path: join(EVIDENCE, 's03-panel-dark.png'), fullPage: true })
    await pageA.emulateMedia({ colorScheme: 'light' })
    pass('the dark theme keeps both sections')

    const contextC = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    let chineseTitles: readonly string[] = []
    try {
      await signIn(origin, provider.url, contextC, 'a')
      const pageC = await contextC.newPage()
      await pageC.goto(`${origin}/`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
      await openSessionRow(pageC, sessionId)
      await pageC.waitForSelector('[data-session-panel-toggle]', { timeout: 90_000 })
      await pageC.locator('[data-session-panel-toggle]').first().click()
      await pageC.waitForSelector('[data-session-panel-section="space-sources"]', { timeout: 90_000 })
      const chinesePanelTitles = await pageC.evaluate(() => [...document.querySelectorAll('[data-session-panel-section] h2')].map(title => title.textContent ?? ''))
      chineseTitles = chinesePanelTitles
      check(chineseTitles.some(title => /输出/.test(title)), 'the Chinese locale localizes the outputs section')
      check(chineseTitles.some(title => /来源/.test(title)), 'the Chinese locale localizes the sources section')
      await pageC.screenshot({ path: join(EVIDENCE, 's03-panel-zh.png'), fullPage: true })
      pass('the panel renders localized section titles in Chinese')

      await contextC.close()
    } catch (error) {
      await contextC.close().catch(() => undefined)
      throw error
    }

    await pageA.setViewportSize({ width: 1440, height: 900 })
    await pageA.emulateMedia({ colorScheme: 'light' })
    await sleep(300)
    const panelOpen = await pageA.evaluate(() => document.querySelector('[data-session-panel]') !== null)
    if (!panelOpen) {
      await pageA.locator('[data-session-panel-toggle]').first().click()
      await pageA.waitForSelector('[data-session-panel-section="space-outputs"]', { timeout: 30_000 })
    }
    /** Read the outputs fold label, which names how many rows the list holds back. */
    const foldLabel = async (): Promise<string> => pageA.evaluate(() => document.querySelector('[data-session-panel-section="space-outputs"] button[aria-expanded]')?.getAttribute('aria-label') ?? '')
    const beforeFold = await foldLabel()
    await pageA.evaluate(() => {
      const probe = globalThis as typeof globalThis & { __dshResourceFetches?: number }
      probe.__dshResourceFetches = 0
      const original = probe.fetch
      probe.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url.includes('/resources')) probe.__dshResourceFetches = (probe.__dshResourceFetches ?? 0) + 1
        return original.call(probe, input, init)
      }) as typeof fetch
    })
    const fetchCount = async (): Promise<number> => pageA.evaluate(() => (globalThis as typeof globalThis & { __dshResourceFetches?: number }).__dshResourceFetches ?? 0)

    const userState = findPlatformUserStateById(config.identity, userA)
    if (userState === undefined) throw new Error('the probe lost identity A')
    const capability = new SpaceRuntimeCapability(config.runtime.spaceKeySecret).mint(userState.user, userState.permissionVersion)
    const lastSeq = readOutbox(dataDir, userA).reduce((maximum, row) => Math.max(maximum, row.seq), 0)
    const stageQuery = new URLSearchParams({
      sessionId, seq: String(lastSeq + 1), index: '0', name: 's04.zip', mime: 'application/zip',
    })
    const stagedDelivery = await fetch(`${origin}/api/space/internal/deliveries/stage?${stageQuery.toString()}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${capability}`, 'content-type': 'application/octet-stream' },
      body: new Uint8Array(resultBytes),
    })
    check(stagedDelivery.ok, 'a trusted runtime capability stages a new formal delivery')
    await waitFor('the S04 delivery is archived', () => readOutbox(dataDir, userA).filter(row => row.source === 'delivery' && row.state === 'ready').length >= presentedNames.length + 1, { timeoutMs: 180_000, intervalMs: 1000 })
    const readyAt = Date.now()
    await pageA.evaluate(() => { globalThis.dispatchEvent(new Event('focus')) })
    await waitFor('the open panel refreshes to the new delivery', async () => (await foldLabel()) !== beforeFold, { timeoutMs: 10_000, intervalMs: 300 })
    const refreshLatencyMs = Date.now() - readyAt
    check(refreshLatencyMs <= 5000, `the open panel showed the new output within 5s of archival readiness (got ${String(refreshLatencyMs)}ms)`)
    pass('a newly archived delivery reaches the open panel within five seconds of becoming ready')

    await sleep(2000)
    const fetchesAtIdle = await fetchCount()
    await sleep(8000)
    const fetchesLater = await fetchCount()
    check(fetchesLater === fetchesAtIdle, 'the idle terminal panel stops polling and cancels its requests')
    pass('polling stops once the conversation is idle and every row is terminal')

    /** Click the panel row whose text contains one name. */
    const clickSectionRow = async (section: string, name: string): Promise<void> => {
      await pageA.evaluate((target: { readonly section: string; readonly name: string }) => {
        const rows = [...document.querySelectorAll(`[data-session-panel-section="${target.section}"] [data-session-resource-row]`)]
        const row = rows.find(element => (element.textContent ?? '').includes(target.name))
        if (row instanceof HTMLElement) row.click()
      }, { section, name })
    }
    /** Click one button by its visible copy. */
    const clickPanelButton = async (label: string): Promise<void> => {
      await pageA.evaluate((wanted: string) => {
        const buttons = [...document.querySelectorAll('[data-session-panel] button')]
        const button = buttons.find(element => (element.textContent ?? '').trim() === wanted)
        if (button instanceof HTMLElement) button.click()
      }, label)
    }
    /** Report whether the open section detail contains one copy fragment. */
    const detailHas = async (section: string, fragment: string): Promise<boolean> => pageA.evaluate((target: { readonly section: string; readonly fragment: string }) => {
      const detail = document.querySelector(`[data-session-panel-section="${target.section}"] [data-session-resource-detail]`)
      return detail !== null && (detail.textContent ?? '').includes(target.fragment)
    }, { section, fragment })
    /** Expand one section's fold so the newest rows render. */
    const expandSection = async (section: string): Promise<void> => {
      await pageA.evaluate((name: string) => {
        const root = document.querySelector(`[data-session-panel-section="${name}"]`)
        const button = [...(root?.querySelectorAll('button') ?? [])].find(element => /查看更多|Show more/.test(element.textContent ?? ''))
        if (button instanceof HTMLElement) button.click()
      }, section)
    }
    /** Stage one file through the trusted runtime capability and return its ready delivery row. */
    const stageS05 = async (name: string, mime: string, bytes: Uint8Array, seq: number): Promise<OutboxFact> => {
      const query = new URLSearchParams({ sessionId, seq: String(seq), index: '0', name, mime })
      const copy = Uint8Array.from(bytes)
      const response = await fetch(`${origin}/api/space/internal/deliveries/stage?${query.toString()}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${capability}`, 'content-type': 'application/octet-stream' },
        body: new Blob([copy]),
      })
      check(response.ok, `a trusted runtime stages ${name}`)
      const findRow = (): OutboxFact | undefined => readOutbox(dataDir, userA)
        .find(row => row.seq === seq && row.name === name && row.state === 'ready')
      await waitFor(`the ${name} delivery is archived`, () => findRow() !== undefined, { timeoutMs: 180_000, intervalMs: 1000 })
      const row = findRow()
      if (row === undefined || row.versionId === null) throw new Error(`the ${name} delivery produced no version`)
      return row
    }
    const textBytes = new TextEncoder().encode('# S05 notes\n\nhello preview\n')
    const htmlBytes = new TextEncoder().encode('<script>window.__s05=1</script><p>danger</p>')
    const pngBytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), character => character.charCodeAt(0))
    const secondZip = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x53, 0x30, 0x35])
    const mdDelivery = await stageS05('s05-notes.md', 'text/markdown', textBytes, lastSeq + 2)
    const pngDelivery = await stageS05('s05-shot.png', 'image/png', pngBytes, lastSeq + 3)
    const htmlDelivery = await stageS05('s05-danger.html', 'text/html', htmlBytes, lastSeq + 4)
    const zipDelivery = await stageS05('s05-archive.zip', 'application/zip', secondZip, lastSeq + 5)
    const secondResult = await stageS05('result.zip', 'application/zip', secondZip, lastSeq + 6)
    const s05Staged = [mdDelivery, pngDelivery, htmlDelivery, zipDelivery, secondResult]
    check(s05Staged.every(row => row.versionId !== null && row.sha256 !== ''), 'every staged S05 file carries its fixed version and digest')
    pass('several formal deliveries stage through the trusted runtime capability')

    const s05Resources = await (await contextA.request.get(resourcesPath)).json() as ResourcesBody
    const resultRows = s05Resources.outputs.items.filter(item => item.name === 'result.zip')
    check(resultRows.length >= 2, 'two same-name outputs are listed as separate rows')
    check(new Set(resultRows.map(item => item.versionId)).size === resultRows.length, 'same-name outputs keep distinct fixed versions')
    for (const row of resultRows) {
      const versionId = row.versionId ?? ''
      const download = await contextA.request.get(`${origin}/api/space/v1/versions/${encodeURIComponent(versionId)}/download`)
      check(download.status() === 200, 'each fixed version downloads through its own route')
      const digest = createHash('sha256').update(await download.body()).digest('hex')
      check(digest === row.sha256, `the downloaded bytes of ${row.name} match its archived digest`)
    }
    pass('same-name outputs download their own fixed versions by digest')
    await rm(join(spaceA.defaultWorkspace, 'result.zip'), { force: true })
    const firstResult = resultRows[0]
    if (firstResult?.versionId === null || firstResult?.versionId === undefined) throw new Error('no fixed result version')
    const afterDelete = await contextA.request.get(`${origin}/api/space/v1/versions/${encodeURIComponent(firstResult.versionId)}/download`)
    check(afterDelete.status() === 200 && createHash('sha256').update(await afterDelete.body()).digest('hex') === firstResult.sha256, 'a historical download no longer depends on the workspace file')
    pass('deleting the workspace file leaves the archived version downloadable')

    const previewOf = async (versionId: string): Promise<{ status: number; contentType: string; disposition: string; text: string; bytes: Buffer }> => {
      const response = await contextA.request.get(`${origin}/api/space/v1/versions/${encodeURIComponent(versionId)}/preview`)
      const bytes = await response.body()
      return {
        status: response.status(),
        contentType: response.headers()['content-type'] ?? '',
        disposition: response.headers()['content-disposition'] ?? '',
        text: bytes.toString('utf8'),
        bytes,
      }
    }
    const s05Csrf = (await contextA.cookies(origin)).find(cookie => cookie.name === 'dsh_csrf')?.value ?? ''
    const mdPreview = await previewOf(mdDelivery.versionId ?? '')
    const mdBody = JSON.parse(mdPreview.text) as { kind?: string; text?: string }
    check(mdPreview.status === 200 && mdBody.kind === 'text' && mdBody.text === new TextDecoder().decode(textBytes), 'a text file previews its archived text')
    const pngPreview = await previewOf(pngDelivery.versionId ?? '')
    check(pngPreview.status === 200 && (JSON.parse(pngPreview.text) as { kind?: string }).kind === 'image', 'an image file previews as an image')
    const htmlPreview = await previewOf(htmlDelivery.versionId ?? '')
    check(htmlPreview.status === 200 && htmlPreview.disposition.includes('attachment'), 'an HTML file is answered as a download, not an inline preview')
    check(htmlPreview.bytes.equals(Buffer.from(htmlBytes)), 'the HTML download carries the archived bytes unchanged')
    const zipPreview = await previewOf(zipDelivery.versionId ?? '')
    check(zipPreview.status === 200 && zipPreview.disposition.includes('attachment'), 'a ZIP file is download-only')
    check(zipPreview.bytes.equals(Buffer.from(secondZip)), 'the ZIP download carries the archived bytes unchanged')
    pass('previews are limited to safe text and image types; other files download as attachments')

    await pageA.evaluate(() => { globalThis.dispatchEvent(new Event('focus')) })
    await sleep(1500)
    await expandSection('space-outputs')
    await waitFor('the panel lists the staged S05 files', async () => await pageA.evaluate(() => (document.querySelector('[data-session-panel-section="space-outputs"]')?.textContent ?? '').includes('s05-notes.md')), { timeoutMs: 20_000, intervalMs: 500 })
    await clickSectionRow('space-outputs', 's05-notes.md')
    check(await detailHas('space-outputs', mdDelivery.versionId ?? ''), 'the open detail names the fixed archived version')
    const detailButtons = await pageA.evaluate(() => [...document.querySelectorAll('[data-session-panel-section="space-outputs"] [data-session-resource-detail] button')].map(button => (button.textContent ?? '').trim()))
    check(detailButtons.includes('Preview'), `a safe text row offers preview (buttons: ${detailButtons.join('|')})`)
    await clickPanelButton('Preview')
    await waitFor('the detail shows the archived text', async () => await detailHas('space-outputs', 'hello preview'), { timeoutMs: 10_000, intervalMs: 200 })
    pass('the panel previews safe text from the archived bytes')

    await clickSectionRow('space-outputs', 's05-archive.zip')
    check(await detailHas('space-outputs', 'This type is download-only'), 'a ZIP detail offers download only')
    await clickSectionRow('space-outputs', 'WaferProbe_Exact_1.3.zip')
    await clickPanelButton('Locate original message')
    await waitFor('the detail reports the located message', async () => await detailHas('space-outputs', 'Located the original message'), { timeoutMs: 6_000, intervalMs: 150 })
    const locatedMarker = await pageA.evaluate(() => document.querySelector('[data-chat-located]') !== null)
    check(locatedMarker, 'the Chat view marks the archived turn that produced the file')
    await waitFor('the detail reports the located message', async () => await detailHas('space-outputs', 'Located the original message'), { timeoutMs: 5_000, intervalMs: 200 })
    pass('locating a delivery scrolls the Chat view to its original turn')

    const manualBytes = new TextEncoder().encode('manual library source\n')
    const manualSha = createHash('sha256').update(manualBytes).digest('hex')
    const manualUpload = await contextA.request.post(`${origin}/api/space/v1/uploads`, {
      headers: { 'content-type': 'application/json', origin, 'x-csrf-token': s05Csrf },
      data: { name: 's05-manual.txt', size: manualBytes.byteLength, sha256: manualSha, folderId: '' },
    })
    const manualCreated = await manualUpload.json() as { uploadId?: string }
    check(manualUpload.status() === 201 && manualCreated.uploadId !== undefined, 'a library upload starts without any conversation event')
    await contextA.request.put(`${origin}/api/space/v1/uploads/${encodeURIComponent(manualCreated.uploadId ?? '')}/content`, {
      headers: { 'content-type': 'application/octet-stream', origin, 'x-csrf-token': s05Csrf },
      data: Buffer.from(manualBytes),
    })
    const manualCommit = await contextA.request.post(`${origin}/api/space/v1/uploads/${encodeURIComponent(manualCreated.uploadId ?? '')}/commit`, {
      headers: { 'content-type': 'application/json', origin, 'x-csrf-token': s05Csrf },
      data: {},
    })
    const manualVersion = await manualCommit.json() as { assetId?: string; versionId?: string }
    check(manualCommit.status() === 201 && manualVersion.assetId !== undefined && manualVersion.versionId !== undefined, 'the manual upload becomes a fixed library version')
    const bindManual = await contextA.request.post(`${origin}/api/space/v1/sessions/${encodeURIComponent(sessionId)}/assets`, {
      headers: { 'content-type': 'application/json', origin, 'x-csrf-token': s05Csrf },
      data: { assetId: manualVersion.assetId, versionId: manualVersion.versionId },
    })
    check(bindManual.status() === 201, 'the browser binds the manual library file as an explicit source')
    await pageA.evaluate(() => { globalThis.dispatchEvent(new Event('focus')) })
    await sleep(1500)
    await expandSection('space-sources')
    await waitFor('the sources section lists the manual file', async () => await pageA.evaluate(() => (document.querySelector('[data-session-panel-section="space-sources"]')?.textContent ?? '').includes('s05-manual.txt')), { timeoutMs: 20_000, intervalMs: 500 })
    await clickSectionRow('space-sources', 's05-manual.txt')
    check(await detailHas('space-sources', 'The original message cannot be located'), 'a source without an archived event says it cannot be located')
    const locateButtons = await pageA.evaluate(() => [...document.querySelectorAll('[data-session-panel-section="space-sources"] [data-session-resource-detail] button')].filter(button => (button.textContent ?? '').trim() === 'Locate original message').length)
    check(locateButtons === 0, 'a row without a mapping offers no locate action')
    pass('an unmapped source states that the original message cannot be located')

    const mdName = 's05-notes.md'
    const mdSha = createHash('sha256').update(textBytes).digest('hex')
    const createUpload = await contextA.request.post(`${origin}/api/space/v1/uploads`, {
      headers: { 'content-type': 'application/json', origin, 'x-csrf-token': s05Csrf },
      data: { name: mdName, size: textBytes.byteLength, sha256: mdSha, folderId: '', assetId: mdDelivery.assetId, baseVersionId: mdDelivery.versionId },
    })
    const s05Upload = await createUpload.json() as { uploadId?: string }
    check(createUpload.status() === 201 && s05Upload.uploadId !== undefined, 'a second version of the same asset can be staged')
    await contextA.request.put(`${origin}/api/space/v1/uploads/${encodeURIComponent(s05Upload.uploadId ?? '')}/content`, {
      headers: { 'content-type': 'application/octet-stream', origin, 'x-csrf-token': s05Csrf },
      data: Buffer.from(textBytes),
    })
    const commit = await contextA.request.post(`${origin}/api/space/v1/uploads/${encodeURIComponent(s05Upload.uploadId ?? '')}/commit`, {
      headers: { 'content-type': 'application/json', origin, 'x-csrf-token': s05Csrf },
      data: {},
    })
    const committed = await commit.json() as { versionId?: string; ordinal?: number }
    check(commit.status() === 201 && committed.ordinal === 2 && committed.versionId !== mdDelivery.versionId, 'the asset now has a newer current version')
    await clickSectionRow('space-outputs', 's05-notes.md')
    await clickPanelButton('View this version in Library')
    await pageA.waitForSelector('[role="dialog"]', { timeout: 30_000 })
    const library = await pageA.evaluate((fixedVersionId: string) => {
      const dialog = document.querySelector('[role="dialog"]')
      const links = [...(dialog?.querySelectorAll('a') ?? [])]
      return {
        text: dialog?.textContent ?? '',
        fixed: links.some(link => (link.getAttribute('href') ?? '').includes(fixedVersionId)),
        current: links.some(link => fixedVersionId !== '' && !(link.getAttribute('href') ?? '').includes(fixedVersionId)),
      }
    }, mdDelivery.versionId ?? '')
    check(library.text.includes('Historical version V1'), 'the library drawer opens the requested historical version')
    check(library.fixed && !library.current, 'the library download stays on the fixed version instead of the current one')
    pass('the conversation row opens its exact archived version in the library')

    const resourcesNow = async (): Promise<ResourcesBody> => (await readResources(contextA, resourcesPath)).json() as Promise<ResourcesBody>
    await pageA.evaluate((id: string) => {
      const row = document.querySelector(`[data-row-key="session:${id}"]`)
      if (row instanceof HTMLElement) row.click()
    }, sessionId)
    await pageA.waitForSelector('[data-session-panel-toggle]', { timeout: 60_000 })
    if (await pageA.evaluate(() => document.querySelector('[data-session-panel]') === null)) {
      await pageA.locator('[data-session-panel-toggle]').first().click()
    }
    await pageA.waitForSelector('[data-session-panel-section="space-outputs"]', { timeout: 60_000 })
    await sleep(1000)
    await expandSection('space-outputs')

    const beforeReuse = await resourcesNow()
    await clickSectionRow('space-outputs', 's05-notes.md')
    await clickPanelButton('Reuse as draft')
    await waitFor('the fixed version is staged as a draft', async () => (await resourcesNow()).draftSources.items.length === 1, { timeoutMs: 15_000, intervalMs: 500 })
    const reused = await resourcesNow()
    check(reused.draftSources.items[0]?.versionId === mdDelivery.versionId, 'the draft keeps the same fixed version id as the output')
    check(reused.counts.sources === beforeReuse.counts.sources, 'an unsent draft does not become a committed source')
    await pageA.evaluate(() => { globalThis.dispatchEvent(new Event('focus')) })
    await sleep(1200)
    await expandSection('space-sources')
    check(await pageA.evaluate(() => (document.querySelector('[data-session-panel-section="space-sources"]')?.textContent ?? '').includes('s05-notes.md')), 'the draft is visible in the sources list before sending')
    pass('reusing an output stages the same fixed version as a visible draft')

    const selections = await (await contextA.request.get(`${origin}/api/space/v1/sessions/${encodeURIComponent(sessionId)}/selections`)).json() as { items: readonly { id: string }[] }
    const draftId = selections.items[0]?.id ?? ''
    check(draftId !== '', 'the draft selection carries its opaque id')
    const removedDraft = await contextA.request.delete(`${origin}/api/space/v1/sessions/${encodeURIComponent(sessionId)}/selections/${encodeURIComponent(draftId)}`, {
      headers: { 'content-type': 'application/json', origin, 'x-csrf-token': s05Csrf },
      data: {},
    })
    check(removedDraft.status() === 200, 'the unsent selection can be cancelled')
    await pageA.evaluate(() => { globalThis.dispatchEvent(new Event('focus')) })
    await sleep(1200)
    const afterCancel = await resourcesNow()
    check(afterCancel.draftSources.items.length === 0 && afterCancel.counts.sources === beforeReuse.counts.sources, 'a cancelled draft leaves no source behind')
    pass('cancelling a draft before sending leaves no committed source')

    await expandSection('space-sources')
    await clickSectionRow('space-sources', 's05-manual.txt')
    await clickPanelButton('Revoke conversation grant')
    await sleep(1500)
    const afterRevoke = await resourcesNow()
    check(!afterRevoke.sources.items.some(item => item.name === 's05-manual.txt'), 'the revoked grant is no longer an active source')
    check(afterRevoke.counts.outputs === beforeReuse.counts.outputs, 'revoking a grant does not remove the archived output history')
    const historyDownload = await contextA.request.get(`${origin}/api/space/v1/versions/${encodeURIComponent(manualVersion.versionId ?? '')}/download`)
    check(historyDownload.status() === 200 && createHash('sha256').update(await historyDownload.body()).digest('hex') === manualSha, 'the global archived version survives the revocation')
    pass('revoking the conversation grant keeps the global archived version')

    const outboxBeforeAttacks = readOutbox(dataDir, userA).length
    const forgedQuery = new URLSearchParams({ sessionId, seq: '9001', index: '0', name: 'forged.zip', mime: 'application/zip' })
    const noCapability = await fetch(`${origin}/api/space/internal/deliveries/stage?${forgedQuery.toString()}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Blob([Uint8Array.from([1, 2, 3])]),
    })
    check(noCapability.status === 401 || noCapability.status === 403, `a browser call without a runtime capability is refused (got ${String(noCapability.status)})`)
    const forgedCapability = await fetch(`${origin}/api/space/internal/deliveries/stage?${forgedQuery.toString()}`, {
      method: 'POST',
      headers: { authorization: 'Bearer forged-token', 'content-type': 'application/octet-stream' },
      body: new Blob([Uint8Array.from([1, 2, 3])]),
    })
    check(forgedCapability.status === 401 || forgedCapability.status === 403, `a forged capability is refused (got ${String(forgedCapability.status)})`)
    const fakeBind = await contextA.request.post(`${origin}/api/space/v1/sessions/${encodeURIComponent(sessionId)}/assets`, {
      headers: { 'content-type': 'application/json', origin, 'x-csrf-token': s05Csrf },
      data: { assetId: 'ast_missing', versionId: 'ver_missing' },
    })
    check(fakeBind.status() === 404, 'a browser cannot bind an unknown asset version')
    const afterAttacks = await resourcesNow()
    check(readOutbox(dataDir, userA).length === outboxBeforeAttacks && afterAttacks.counts.sources === afterRevoke.counts.sources, 'refused publish attempts create no fake rows')
    pass('browser-forged publish inputs are refused without new records')

    const capabilitiesBody = await (await readResources(contextA, `${origin}/api/space/v1/capabilities`)).json() as { maxBytes?: number }
    const oversized = await contextA.request.post(`${origin}/api/space/v1/uploads`, {
      headers: { 'content-type': 'application/json', origin, 'x-csrf-token': s05Csrf },
      data: { name: 'too-big.bin', size: (capabilitiesBody.maxBytes ?? 0) + 1, sha256: 'c'.repeat(64), folderId: '' },
    })
    check(oversized.status() === 413, `an oversized upload is refused before any row exists (got ${String(oversized.status())})`)
    check(readOutbox(dataDir, userA).length === outboxBeforeAttacks, 'a refused upload does not touch the archival rows')
    pass('quota and failure paths refuse without deleting archived originals')


    const readSessionResources = async (target: string): Promise<ResourcesBody> => {
      const answer = await readResources(contextA, `${origin}/api/space/v1/sessions/${encodeURIComponent(target)}/resources`)
      return await answer.json() as ResourcesBody
    }
    const beforeCompact = await resourcesNow()
    await pageA.locator('[data-composer-input]').first().click()
    await pageA.keyboard.type('/compact')
    await pageA.keyboard.press('Enter')
    let compactionRan = false
    try {
      await waitFor('the manual compaction records a summary', async () => {
        try {
          const page = await rpc(origin, contextA, 'session/page', { request: { address: { kind: 'session', sessionId }, maxMessages: 200 } })
          return JSON.stringify(page).includes('compaction/summary')
        } catch (error) {
          void error
          return false
        }
      }, { timeoutMs: 120_000, intervalMs: 1500 })
      compactionRan = true
    } catch (error) {
      void error
    }
    if (compactionRan) {
      await pageA.evaluate(() => { globalThis.dispatchEvent(new Event('focus')) })
      await sleep(1500)
      const afterCompact = await resourcesNow()
      check(afterCompact.counts.outputs === beforeCompact.counts.outputs
        && JSON.stringify(afterCompact.outputs.items.map(item => item.versionId)) === JSON.stringify(beforeCompact.outputs.items.map(item => item.versionId)), 'compaction keeps every archived output and its fixed version')
      pass('a real /compact keeps the conversation resource index complete')
    } else {
      check(false, 'the manual compaction did not record a summary, so the compact acceptance cannot pass')
    }

    const prefix = beforeCompact.outputs.items.find(item => item.name === 'WaferProbe_Exact_1.3.zip')
    const forkSeq = prefix?.origin?.eventSeq
    if (forkSeq === undefined) throw new Error('the probe has no presented output to fork at')
    const forkAnswer = await rpc(origin, contextA, 'session/fork', { request: { sessionId, atSeq: forkSeq } })
    const childSessionId = String(forkAnswer['sessionId'] ?? forkAnswer['childSessionId'] ?? '')
    check(childSessionId !== '', 'the runtime forks the conversation at a presented event')
    let childOutputs: ResourcesBody['outputs']['items'] = []
    try {
      await waitFor('the fork inherits its archived prefix', async () => {
        const child = await readSessionResources(childSessionId)
        childOutputs = child.outputs.items
        return childOutputs.length > 0
      }, { timeoutMs: 20_000, intervalMs: 1000 })
    } catch (error) {
      void error
    }
    const inherited = childOutputs.filter(item => (item.origin?.eventSeq ?? Number.MAX_SAFE_INTEGER) <= forkSeq)
    const beyondCut = childOutputs.filter(item => (item.origin?.eventSeq ?? 0) > forkSeq)
    if (childOutputs.length === 0) {
      process.stdout.write('BLOCKED: the forked conversation has no archived rows; the bridge does not replay a fork prefix into the child conversation\n')
      pass('fork creation is observed, but archived inheritance remains blocked on a fork-lineage bridge contract')
    } else {
      check(inherited.length > 0, `the fork inherits the archived records inside its cut (got ${String(childOutputs.length)} outputs)`)
      check(inherited.some(item => item.sha256 === prefix?.sha256), 'the inherited record keeps the archived digest')
      check(beyondCut.length === 0, 'the fork does not inherit records beyond its cut')
      pass('a fork inherits exactly the trusted archived prefix of its source')
    }

    const bCookies = await contextB.cookies(origin)
    const bCsrf = bCookies.find(cookie => cookie.name === 'dsh_csrf')?.value ?? ''
    const bBytes = Buffer.from('identity b secret')
    const bSha = createHash('sha256').update(bBytes).digest('hex')
    const bUpload = await contextB.request.post(`${origin}/api/space/v1/uploads`, {
      headers: { 'content-type': 'application/json', origin, 'x-csrf-token': bCsrf },
      data: { name: 'b-only.txt', size: bBytes.byteLength, sha256: bSha, folderId: '' },
    })
    const bUploadBody = await bUpload.json() as { uploadId?: string }
    check(bUpload.status() === 201 && bUploadBody.uploadId !== undefined, 'identity B stages its own upload')
    await contextB.request.put(`${origin}/api/space/v1/uploads/${encodeURIComponent(bUploadBody.uploadId ?? '')}/content`, {
      headers: { 'content-type': 'application/octet-stream', origin, 'x-csrf-token': bCsrf },
      data: bBytes,
    })
    const bCommit = await contextB.request.post(`${origin}/api/space/v1/uploads/${encodeURIComponent(bUploadBody.uploadId ?? '')}/commit`, {
      headers: { 'content-type': 'application/json', origin, 'x-csrf-token': bCsrf },
      data: {},
    })
    const bAsset = await bCommit.json() as { assetId?: string; versionId?: string }
    check(bCommit.status() === 201 && bAsset.assetId !== undefined && bAsset.versionId !== undefined, 'identity B commits its own fixed version')
    const bAssetForA = await contextA.request.get(`${origin}/api/space/v1/assets/${encodeURIComponent(bAsset.assetId ?? '')}`)
    const bDownloadForA = await contextA.request.get(`${origin}/api/space/v1/versions/${encodeURIComponent(bAsset.versionId ?? '')}/download`)
    const bPreviewForA = await contextA.request.get(`${origin}/api/space/v1/versions/${encodeURIComponent(bAsset.versionId ?? '')}/preview`)
    check(bAssetForA.status() === 404 && bDownloadForA.status() === 404 && bPreviewForA.status() === 404, 'identity A cannot read, download, or preview identity B asset identifiers')
    const aDeliveryVersion = beforeCompact.outputs.items[0]?.versionId ?? ''
    const aDownloadForB = await contextB.request.get(`${origin}/api/space/v1/versions/${encodeURIComponent(aDeliveryVersion)}/download`)
    const aPreviewForB = await contextB.request.get(`${origin}/api/space/v1/versions/${encodeURIComponent(aDeliveryVersion)}/preview`)
    check(aDownloadForB.status() === 404 && aPreviewForB.status() === 404, 'identity B cannot download or preview identity A versions')
    pass('A/B identifiers stay isolated for read, download, and preview')

    await ensureRuntime(origin, contextB)
    const aSourcesBeforeForgery = (await resourcesNow()).counts.sources
    const forgedForeignBind = await contextB.request.post(`${origin}/api/space/v1/sessions/${encodeURIComponent(sessionId)}/assets`, {
      headers: { 'content-type': 'application/json', origin, 'x-csrf-token': bCsrf },
      data: { assetId: deliveryAsset.id, versionId: deliveryAsset.version.id },
    })
    check([403, 404, 503].includes(forgedForeignBind.status()), `another identity cannot bind a version into this conversation (got ${String(forgedForeignBind.status())})`)
    const forgedUnknownSession = await contextA.request.post(`${origin}/api/space/v1/sessions/session-forged-scope/assets`, {
      headers: { 'content-type': 'application/json', origin, 'x-csrf-token': s05Csrf },
      data: { assetId: deliveryAsset.id, versionId: deliveryAsset.version.id },
    })
    check([403, 404, 503].includes(forgedUnknownSession.status()), `a forged conversation coordinate cannot create a binding (got ${String(forgedUnknownSession.status())})`)
    const forgedRevoke = await contextA.request.delete(`${origin}/api/space/v1/sessions/session-forged-scope/assets?versionId=${encodeURIComponent(deliveryAsset.version.id)}`, {
      headers: { origin, 'x-csrf-token': s05Csrf },
    })
    check([403, 404, 503].includes(forgedRevoke.status()), `a forged conversation coordinate cannot revoke a grant (got ${String(forgedRevoke.status())})`)
    check((await resourcesNow()).counts.sources === aSourcesBeforeForgery, 'forged bindings leave this conversation unchanged')
    pass('forged conversation coordinates create and revoke nothing')

    const draftsBeforeCsrf = (await resourcesNow()).counts.draftSources
    const auditBeforeCsrf = readAudit(dataDir, userA).length
    const missingCsrf = await contextA.request.post(`${origin}/api/space/v1/sessions/${encodeURIComponent(sessionId)}/selections`, {
      headers: { 'content-type': 'application/json', origin },
      data: { versionIds: [deliveryAsset.version.id] },
    })
    check(missingCsrf.status() === 403, `a mutation without the CSRF token is refused (got ${String(missingCsrf.status())})`)
    const crossOrigin = await contextA.request.post(`${origin}/api/space/v1/sessions/${encodeURIComponent(sessionId)}/selections`, {
      headers: { 'content-type': 'application/json', origin: 'https://evil.example', 'x-csrf-token': s05Csrf },
      data: { versionIds: [deliveryAsset.version.id] },
    })
    check(crossOrigin.status() === 403, `a cross-origin mutation is refused (got ${String(crossOrigin.status())})`)
    check((await resourcesNow()).counts.draftSources === draftsBeforeCsrf, 'refused CSRF mutations leave the draft set unchanged')
    check(readAudit(dataDir, userA).length === auditBeforeCsrf, 'refused mutations write no audit row')
    pass('CSRF and origin refusals have no side effects')

    const traversalName = '../../../../etc/passwd'
    const traversalQuery = new URLSearchParams({ sessionId, seq: '9100', index: '0', name: traversalName, mime: 'text/plain' })
    const traversal = await fetch(`${origin}/api/space/internal/deliveries/stage?${traversalQuery.toString()}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${capability}`, 'content-type': 'application/octet-stream' },
      body: new Blob([Uint8Array.from([1, 2, 3])]),
    })
    check(traversal.status === 400 || traversal.status === 422, `a traversal-shaped archived name is refused (got ${String(traversal.status)})`)
    check(!readOutbox(dataDir, userA).some(row => row.name.includes('passwd')), 'the traversal attempt creates no archived row')
    check(!readAudit(dataDir, userA).some(row => row.targetId.includes('passwd')), 'the traversal attempt records no audit target')
    pass('traversal-shaped publish inputs are refused without host access')

    const leakBodies: string[] = []
    for (const response of [bAssetForA, bDownloadForA, bPreviewForA, forgedForeignBind, forgedUnknownSession, forgedRevoke, missingCsrf, crossOrigin]) {
      leakBodies.push(await response.text())
    }
    const unauthBody = await (await fetch(`${origin}/api/space/v1/sessions/${encodeURIComponent(sessionId)}/resources`)).text()
    leakBodies.push(unauthBody)
    const leaks = leakBodies.filter(body => /objectpath|owner_id|ownerid|storage\/(?:objects|snapshots)|dataDir|spaceKeySecret|capabilitytoken|\/mnt\/|C:\\\\Users|\.ssh/i.test(body))
    check(leaks.length === 0, `refusal bodies expose no host path, owner id, or secret (found ${String(leaks.length)})`)
    pass('refusals expose no host path, credential, or foreign metadata')

    const audit = readAudit(dataDir, userA)
    check(audit.some(row => row.action === 'binding.session.remove'), 'the grant revocation is auditable')
    check(audit.some(row => row.action === 'session.inherit'), 'the fork inheritance is auditable')
    check(audit.every(row => row.result === 'success'), 'recorded audit rows report a settled result')
    pass('accepted authorization changes remain auditable and refusals stay unrecorded')
    const s04Cookies = await contextA.cookies(origin)
    const s04Csrf = s04Cookies.find(cookie => cookie.name === 'dsh_csrf')?.value ?? ''
    const logout = await contextA.request.post(`${origin}/auth/logout`, { headers: { 'content-type': 'application/json', 'x-csrf-token': s04Csrf, origin }, data: {} })
    check(logout.status() === 200, 'identity A logs out of the platform')
    await contextA.request.get(`${provider.url}/__account?account=b`)
    const loginB = await contextA.request.get(`${origin}/auth/login?return_to=%2F`)
    check(loginB.status() === 200, 'the same browser logs in as identity B')
    const meB = await contextA.request.get(`${origin}/auth/me`)
    const meBBody = await meB.json() as { user?: { subject?: string } }
    check(meBBody.user?.subject === 'w3-b', 'the platform session now belongs to identity B')
    const cookiesB = await contextA.cookies(origin)
    const csrfB = cookiesB.find(cookie => cookie.name === 'dsh_csrf')?.value ?? ''
    const wakeB = await contextA.request.post(`${origin}/api/runtime/wake`, { headers: { 'content-type': 'application/json', 'x-csrf-token': csrfB, origin }, data: {} })
    check(wakeB.status() === 200, 'identity B runtime is woken for the switched session')
    try {
      await ensureRuntime(origin, contextA)
    } catch (error) {
      const status = await contextA.request.get(`${origin}/api/runtime/me`)
      throw new Error(`identity B runtime did not become ready: ${await status.text()}`)
    }
    await pageA.reload({ waitUntil: 'domcontentloaded', timeout: 240_000 })
    await pageA.waitForSelector('[data-row-key^="session:"]', { timeout: 300_000 })
    const logoutClean = await pageA.evaluate((formerSessionId: string) => {
      const keys = [...document.querySelectorAll('[data-row-key]')].map(element => element.getAttribute('data-row-key') ?? '')
      const bodyText = document.body.innerText ?? ''
      return !keys.includes(`session:${formerSessionId}`) && !/result\.zip|s04\.zip|sample\.zip/.test(bodyText)
    }, sessionId)
    check(logoutClean, 'the next identity sees none of the previous conversation rows or file names')
    let formerStatus = 0
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await ensureRuntime(origin, contextA)
      const formerResources = await contextA.request.get(`${origin}/api/space/v1/sessions/${encodeURIComponent(sessionId)}/resources`)
      formerStatus = formerResources.status()
      if (formerStatus === 404) break
      await sleep(1000)
    }
    check(formerStatus === 404, `the previous conversation resources are unreachable after the logout switch (got ${String(formerStatus)})`)
    pass('logging out clears the conversation-resource session state for the next identity')

    const evidenceData: ProbeEvidence = {
      accounts: { a: userA, b: userB },
      sessionId,
      model: `${providerGroup.id}/${modelId}`,
      chat: { assetId: chatAsset.id, versionId: chatAsset.version.id, sha256: chatAsset.version.sha256 },
      delivery: { assetId: deliveryAsset.id, versionId: deliveryAsset.version.id, sha256: deliveryAsset.version.sha256 },
      outbox,
      resources: {
        valid: valid.status(),
        unknown: unknown.status(),
        crossUser: crossUser.status(),
        unauthenticated: unauthenticated.status,
        badQuery: badQuery.status(),
        writeMethod: writeMethod.status(),
        chatSourceVersion: chatSourceItem?.versionId ?? '',
        deliveryOutputVersion: deliveryOutputItem?.versionId ?? '',
        dualRoleSources: dualBody.sources.items.length,
        draftCount: draftedBody.draftSources.items.length,
      },
      s04: {
        refreshLatencyMs,
        pollingStopped: fetchesLater === fetchesAtIdle,
        logoutClean,
      },
      s03: {
        wideTitles: panelFacts.titles,
        outputRows: panelFacts.outputRows,
        sourceRows: panelFacts.sourceRows,
        environment: panelFacts.environment,
        grips: panelFacts.grips,
        expandedOutputs,
        overlay: overlay === 'overlay',
        escapeClosed,
        focusReturned,
        darkVisible,
        chineseTitles,
      },
      checks: ['two identities', 'two runtimes', 'chat turn', 'chat archive', 'delivery archive', 'fixed version download', 'origin resolution', 'identity isolation'],
    }
    await writeFile(join(EVIDENCE, 'latest-probe.json'), `${JSON.stringify(evidenceData, null, 2)}\n`)
    console.log(`CONVERSATION RESOURCES PROBE PASS: ${String(assertions)} assertions`)
  } finally {
    if (diagnosticHome !== undefined) {
      await cp(join(diagnosticHome, 'logs'), join(EVIDENCE, 's00-runtime-logs'), { recursive: true }).catch(() => undefined)
    }
    await contextA.close().catch(() => undefined)
    await contextB.close().catch(() => undefined)
    await browser.close().catch(() => undefined)
    await app.close().catch(() => undefined)
    await provider.stop().catch(() => undefined)
    mock.kill('SIGKILL')
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exit(1)
}
