// Real-composition acceptance for DeepSeek account sign-in from a plain browser. The
// scaffold boots the shipped Web Loader tree, so the real account provider drives
// auth_init, the loopback OAuth callback, and auth_exchange against a loopback Platform
// double, while a real Chromium follows the tab the Web UI preopens.
import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed, onTestFinished } from 'vitest'
import { compareOrRefreshGolden, launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { saveFailureShot } from './support.ts'

const OVERLAY_TEMPLATE = fileURLToPath(new URL('./fixtures/account-login/cordis.patch.yml', import.meta.url))
const MODE = webSnapshotMode()
const TOKEN = 'dsh_web_login_test'
const CODE = 'web-login-code'
const AVATAR_EXPECTED = fileURLToPath(new URL('./expected/account-login/avatar-retry.expected.md', import.meta.url))

/** Loopback Platform double: authorization handoff, code exchange, and the signed-in profile reads. */
async function mockPlatform() {
  const inits: Record<string, unknown>[] = []
  const pages: string[] = []
  let state: string | undefined
  let redirectUri: string | undefined
  let avatarRequests = 0
  let notificationLists = 0
  let profileReads = 0
  let balanceReads = 0
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const reply = (payload: unknown): void => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: payload } }))
    }
    if (url.pathname === '/dsh/authorize') {
      pages.push(url.href)
      // The user approves at once: Platform returns the browser to the Host callback.
      const callback = new URL(redirectUri ?? '/')
      callback.searchParams.set('code', CODE)
      callback.searchParams.set('state', state ?? '')
      res.writeHead(302, { location: callback.href }).end()
      return
    }
    if (url.pathname === '/dsh/authorized') {
      pages.push(url.href)
      res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Authorized</title>')
      return
    }
    if (req.method === 'POST' && url.pathname.startsWith('/auth-api/v0/dsh/')) {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk: string) => { body += chunk })
      req.on('end', () => {
        const payload = JSON.parse(body) as Record<string, unknown>
        if (url.pathname === '/auth-api/v0/dsh/auth_init') {
          inits.push(payload)
          state = String(payload.state)
          redirectUri = String(payload.redirect_uri)
          reply({ authorize_url: `${origin}/dsh/authorize?authorize_id=web`, authorize_id: 'web', expires_in: 300 })
          return
        }
        if (url.pathname === '/auth-api/v0/dsh/auth_exchange' && payload.code === CODE) {
          reply({ token: TOKEN, authorized_url: `${origin}/dsh/authorized` })
          return
        }
        res.writeHead(404).end()
      })
      return
    }
    if (url.pathname === '/avatar.svg') {
      avatarRequests++
      if (avatarRequests < 3) { res.writeHead(503, { 'cache-control': 'no-store' }).end(); return }
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=3600' })
        .end('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="16" fill="blue"/></svg>')
      return
    }
    if (url.pathname === '/usage' || url.pathname === '/top_up') {
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<title>${url.pathname}</title>`)
      return
    }
    if (req.headers['x-dsh-auth-token'] !== TOKEN) { res.writeHead(401).end(); return }
    if (url.pathname === '/auth-api/v0/users/current') {
      profileReads++
      // `email` is required by the provider's profile schema even when the account has none.
      reply({ id: 'web-user', email: '', id_profile: { name: 'Web User', picture: `${origin}/avatar.svg` } })
      return
    }
    if (url.pathname === '/api/v0/users/get_user_summary') {
      balanceReads++
      reply({ normal_wallets: [{ currency: 'CNY', balance: '1.00' }], bonus_wallets: [] })
      return
    }
    if (url.pathname === '/api/v0/users/notifications/list') {
      notificationLists++
      reply({ next_poll_after: 600, notifications: [] }); return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('account login: missing mock listener')
  const origin = `http://localhost:${String(address.port)}`
  return {
    origin, inits, pages, avatarRequests: () => avatarRequests, notificationLists: () => notificationLists,
    profileReads: () => profileReads, balanceReads: () => balanceReads,
    close: () => new Promise<void>((resolve) => { server.close(() => { resolve() }); server.closeAllConnections() }),
  }
}

describe.skipIf(MODE === 'record')('web e2e: DeepSeek account sign-in in a plain browser', () => {
  let root: string | undefined
  let scaffold: WebScaffold
  let overlay: string
  let browser: Browser
  let platform: Awaited<ReturnType<typeof mockPlatform>>

  beforeAll(async () => {
    platform = await mockPlatform()
    root = await mkdtemp(join(tmpdir(), 'dsh-web-account-login-'))
    overlay = join(root, 'account-login.overlay.yml')
    await writeFile(overlay, (await readFile(OVERLAY_TEMPLATE, 'utf8')).replaceAll('{{origin}}', platform.origin))
    scaffold = await launchWebScaffold({ extraOverlayPath: overlay })
    browser = await chromium.launch()
  })

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
    await platform?.close()
    if (root !== undefined) await rm(root, { recursive: true, force: true })
  })

  it('signs in through a themed tab and recovers both avatars on a later Settings entry', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'en-US', colorScheme: 'dark' })
    onTestFinished(() => context.close())
    const page = await context.newPage()
    const console = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-account-login'))
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    const menu = page.getByRole('button', { name: 'Account menu', exact: true })
    await menu.click()
    const tab = context.waitForEvent('page')
    const callback = context.waitForEvent('request', request => new URL(request.url()).pathname === '/oauth/callback')
    await page.getByRole('menuitem', { name: 'Sign in', exact: true }).click()
    const authorization = await tab
    expect((await (await callback).allHeaders())['sec-fetch-site']).toBe('cross-site')
    await authorization.waitForURL(url => url.pathname === '/dsh/authorized', { timeout: 30_000 })
    expect(await authorization.evaluate(() => window.opener === null)).toBe(true)
    await expect.poll(() => menu.textContent(), { timeout: 30_000 }).toBe('Web User')

    const pageOrigin = new URL(scaffold.authenticatedUrl).origin
    expect(platform.inits).toHaveLength(1)
    expect(platform.inits[0]).toMatchObject({ login_source: 'web', redirect_uri: `${pageOrigin}/oauth/callback` })
    const [authorize, authorized] = platform.pages.map(href => new URL(href))
    expect(authorize?.searchParams.get('theme')).toBe('dark')
    expect(authorized?.searchParams.get('login_source')).toBe('web')
    await expect.poll(platform.avatarRequests).toBe(1)
    await menu.locator('[data-avatar-status="failed"]').waitFor()
    expect(await menu.locator('img').count()).toBe(0)
    const states: string[] = []
    let expectedLists = 1
    const capture = async (stage: string): Promise<void> => {
      await expect.poll(platform.notificationLists).toBe(expectedLists)
      const sidebar = menu.locator('[data-avatar-status]')
      const account = page.getByRole('region', { name: 'Account', exact: true })
      const mounted = await account.count() > 0
      const settingsStatus = mounted
        ? await account.locator('[data-avatar-status]').getAttribute('data-avatar-status') : 'unmounted'
      states.push(`${stage}: sidebar=${await sidebar.getAttribute('data-avatar-status')}, settings=${settingsStatus}, `
        + `sidebarImages=${await menu.locator('img').count()}, settingsImages=${mounted ? await account.locator('img').count() : 0}, `
        + `requests=${platform.avatarRequests()}, notificationLists=${platform.notificationLists()}`)
    }
    await capture('Initial load')
    await menu.click()
    expectedLists++
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
    const account = settings.getByRole('region', { name: 'Account', exact: true })
    await settings.getByRole('button', { name: 'Account', exact: true }).click()
    await expect.poll(platform.avatarRequests).toBe(2)
    await account.locator('[data-avatar-status="failed"]').waitFor()
    expect(await menu.locator('img').count()).toBe(0)
    expect(await account.locator('img').count()).toBe(0)
    await capture('First Settings entry')
    await settings.getByRole('button', { name: 'Close', exact: true }).click()
    await settings.waitFor({ state: 'detached' })
    await menu.click()
    expectedLists++
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
    await settings.getByRole('button', { name: 'Account', exact: true }).click()
    await expect.poll(() => menu.locator('img').count()).toBe(1)
    await expect.poll(() => account.locator('img').count()).toBe(1)
    for (const image of [menu.locator('img'), account.locator('img')]) {
      await expect.poll(() => image.evaluate(element =>
        element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0)).toBe(true)
      expect(await image.getAttribute('src')).toBe(`${platform.origin}/avatar.svg`)
    }
    await capture('Second Settings entry')
    await settings.getByRole('button', { name: 'Close', exact: true }).click()
    await settings.waitFor({ state: 'detached' })
    await menu.click()
    expectedLists++
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
    await settings.getByRole('button', { name: 'Account', exact: true }).click()
    await account.waitFor()
    expect(await menu.locator('img').count()).toBe(1)
    expect(await account.locator('img').count()).toBe(1)
    expect(platform.avatarRequests()).toBe(3)
    await capture('Third Settings entry')
    await menu.locator('img').dispatchEvent('error')
    await menu.locator('[data-avatar-status="failed"]').waitFor()
    await account.locator('[data-avatar-status="failed"]').waitFor()
    expect(await menu.locator('img').count()).toBe(0)
    expect(await account.locator('img').count()).toBe(0)
    await capture('Rendered image failure')
    await settings.getByRole('button', { name: 'Close', exact: true }).click()
    await settings.waitFor({ state: 'detached' })
    await menu.click()
    expectedLists++
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
    await settings.getByRole('button', { name: 'Account', exact: true }).click()
    await expect.poll(() => menu.locator('img').count()).toBe(1)
    await expect.poll(() => account.locator('img').count()).toBe(1)
    await capture('Settings entry after rendered failure')
    await compareOrRefreshGolden(AVATAR_EXPECTED, states.join('\n'), MODE)
    expect(console.pageErrors).toEqual([])
    await context.close()
  }, 90_000)

  it('hands usage and top-up off through the transition card without leaking credentials', async () => {
    const fresh = await launchWebScaffold({ extraOverlayPath: overlay })
    onTestFinished(() => fresh.close())
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US', colorScheme: 'light' })
    onTestFinished(() => context.close())
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const page = await context.newPage()
    const console = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-account-handoff'))
    await page.goto(fresh.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    const menu = page.getByRole('button', { name: 'Account menu', exact: true })
    await menu.click()
    const signInTab = context.waitForEvent('page')
    await page.getByRole('menuitem', { name: 'Sign in', exact: true }).click()
    const authorization = await signInTab
    await authorization.waitForURL(url => url.pathname === '/dsh/authorized', { timeout: 30_000 })
    await expect.poll(() => menu.textContent(), { timeout: 30_000 }).toBe('Web User')
    await menu.click()
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
    await settings.waitFor({ timeout: 10_000 })
    await expect.poll(() => settings.getByRole('button', { name: 'General', exact: true }).getAttribute('aria-current')).toBe('true')
    await settings.getByRole('button', { name: 'Account', exact: true }).click()
    const account = settings.getByRole('region', { name: 'Account', exact: true })
    const usageLink = account.getByRole('link', { name: 'View usage', exact: true })
    await usageLink.waitFor({ timeout: 10_000 })

    const usageTabPromise = context.waitForEvent('page')
    await usageLink.click()
    const usageTab = await usageTabPromise
    await usageTab.waitForURL(url => url.pathname === '/usage', { timeout: 10_000 })
    const usageUrl = new URL(usageTab.url())
    expect(usageUrl.origin).toBe(platform.origin)
    expect(usageUrl.pathname).toBe('/usage')
    expect(usageUrl.search).toBe('')
    await settings.getByText('Opening usage page', { exact: true }).waitFor({ timeout: 10_000 })
    await usageTab.close()
    await settings.getByRole('button', { name: 'Back to settings', exact: true }).click()
    await expect.poll(() => usageLink.evaluate(element => element === document.activeElement)).toBe(true)

    const profileBefore = platform.profileReads()
    const balanceBefore = platform.balanceReads()
    const topUpLink = account.getByRole('link', { name: 'Top up', exact: true })
    const topUpTabPromise = context.waitForEvent('page')
    await topUpLink.click()
    const topUpTab = await topUpTabPromise
    await topUpTab.waitForURL(url => url.pathname === '/top_up', { timeout: 10_000 })
    const topUpUrl = new URL(topUpTab.url())
    expect(topUpUrl.origin).toBe(platform.origin)
    expect(topUpUrl.pathname).toBe('/top_up')
    expect(topUpUrl.search).toBe('')
    await topUpTab.close()
    const back = settings.getByRole('button', { name: 'Back to settings', exact: true })
    await back.waitFor({ timeout: 10_000 })
    await back.click()
    await expect.poll(() => platform.profileReads(), { timeout: 10_000 }).toBeGreaterThan(profileBefore)
    await expect.poll(() => platform.balanceReads(), { timeout: 10_000 }).toBeGreaterThan(balanceBefore)
    await expect.poll(() => account.getByRole('link', { name: 'Top up', exact: true }).evaluate(element => element === document.activeElement)).toBe(true)
    expect(await page.locator('body').innerText()).not.toMatch(/payment succeeded|top-up succeeded/i)

    await page.evaluate(() => { window.open = () => null })
    await account.getByRole('link', { name: 'Top up', exact: true }).click()
    await settings.getByText('New tab blocked', { exact: true }).waitFor({ timeout: 10_000 })
    await settings.getByRole('button', { name: 'Copy page link', exact: true }).click()
    await settings.getByRole('button', { name: 'Page link copied', exact: true }).waitFor({ timeout: 10_000 })
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${platform.origin}/top_up`)
    expect(await settings.getByRole('button', { name: 'Open again', exact: true }).isEnabled()).toBe(true)
    await settings.getByRole('button', { name: 'Back to settings', exact: true }).click()
    await account.getByRole('link', { name: 'View usage', exact: true }).waitFor({ timeout: 10_000 })
    expect(console.pageErrors).toEqual([])
    expect(console.warnings).toEqual([])

    // The embedded workspace iframe posture keeps the settings entry and handoff card reachable.
    const embedPage = await context.newPage()
    const embedConsole = watchConsole(embedPage)
    const embedUrl = new URL(fresh.baseUrl)
    embedUrl.hash = 'dsh-embed-workspace'
    await embedPage.goto(embedUrl.href, { waitUntil: 'load' })
    await embedPage.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    const embedSettings = embedPage.getByRole('button', { name: 'Settings', exact: true })
    await embedSettings.waitFor({ timeout: 10_000 })
    expect(await embedPage.getByRole('button', { name: 'Account menu', exact: true }).count()).toBe(0)
    await embedSettings.click()
    const embedDialog = embedPage.getByRole('dialog', { name: 'Settings', exact: true })
    await embedDialog.waitFor({ timeout: 10_000 })
    await embedDialog.getByRole('button', { name: 'Account', exact: true }).click()
    const embedAccount = embedDialog.getByRole('region', { name: 'Account', exact: true })
    const embedUsage = embedAccount.getByRole('link', { name: 'View usage', exact: true })
    await embedUsage.waitFor({ timeout: 10_000 })
    const embedTabPromise = context.waitForEvent('page')
    await embedUsage.click()
    const embedTab = await embedTabPromise
    await embedTab.waitForURL(url => url.pathname === '/usage', { timeout: 10_000 })
    expect(new URL(embedTab.url()).search).toBe('')
    await embedTab.close()
    await embedDialog.getByRole('button', { name: 'Back to settings', exact: true }).click()
    await expect.poll(() => embedUsage.evaluate(element => element === document.activeElement)).toBe(true)
    expect(embedConsole.pageErrors).toEqual([])
    expect(embedConsole.warnings).toEqual([])
    await embedPage.close()
  }, 120_000)
})
