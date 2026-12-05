// Bug 544: HQ's sign-in cookie was on `/`, so the browser sent it with every page load to whatever answered on HQ's port: a reload while HQ was down
// handed it to the program there. It is on /api now (uiheaders.ts COOKIE_PATH). Here in HQ's own headless browser, as a person would: the link, a
// reload, HQ away and back with the tab open, a program on HQ's port while it is down, a reload there, HQ back, a cookie from before the change, and a
// tab with no cookie. Where the page isn't built or the browser isn't on the machine (the Docker image has none) the test skips and says why.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import type { Browser, Page } from 'playwright-core'
import { headlessShell } from '../src/smoke.ts'
import { startHq, waitFor, type Hq } from './harness.ts'

const EXE = headlessShell()
const SKIP = !fs.existsSync(path.resolve(import.meta.dirname, '../../frontend/dist/index.html')) ? 'the page is not built (npm --workspace frontend run build)'
  : !EXE ? "HQ's browser is not on this machine" : false
let hq: Hq, browser: Browser, token = ''
before(async () => {
  if (SKIP) return
  hq = await startHq(); token = fs.readFileSync(path.join(hq.hqHome, 'ui-token'), 'utf8').trim()
  await hq.api('repos', { path: hq.repo('b544x') })
  browser = await (await import('playwright-core')).chromium.launch({ executablePath: EXE! })
})
after(async () => { await browser?.close(); await hq?.stop() })

/** The board is drawn: HQ's snapshot came over the page's socket (the page shows only a line until then). */
const board = (page: Page) => page.locator('header').first().waitFor({ timeout: 20_000 })
/** A program on HQ's port while it is down, which keeps every request's path and Cookie header. */
async function squatter(port: number): Promise<{ seen: { path: string; cookie: string }[]; close: () => Promise<void> }> {
  const seen: { path: string; cookie: string }[] = []
  const s = http.createServer((q, r) => { seen.push({ path: q.url ?? '', cookie: q.headers.cookie ?? '' }); r.writeHead(200, { 'content-type': 'text/html' }); r.end('<h1>another program</h1>') })
  await new Promise<void>((ok, no) => { s.once('error', no); s.listen(port, '127.0.0.1', ok) })
  return { seen, close: () => new Promise<void>((ok) => { s.close(() => ok()); s.closeAllConnections() }) }
}

test('Bug 544: a reload while HQ is down sends the program on its port no cookie; HQ back, the page signs in by itself; the HQ-is-back reconnect still works',
  { skip: SKIP }, async () => {
    const base = `http://127.0.0.1:${hq.ports.ui}`, ctx = await browser.newContext(), page = await ctx.newPage()
    try {
      // the link, then a normal reload: the cookie is on /api, and the board comes back
      await page.goto(`${base}/?token=${token}`); await board(page)
      assert.deepEqual((await ctx.cookies()).map((c) => [c.name, c.path]), [['hq', '/api']])
      await page.reload(); await board(page)
      // HQ goes away and comes back with the tab open: the page says so, then picks up again with no reload (Bug 491's check before the cookie)
      await hq.down(); await page.getByText("Can't reach the HQ backend").waitFor({ timeout: 20_000 })
      await hq.up(); await page.getByText("Can't reach the HQ backend").waitFor({ state: 'detached', timeout: 30_000 })
      // HQ down, another program on its port, the tab reloads: the program gets the page load, without the cookie
      await hq.down(); const sq = await squatter(hq.ports.ui)
      try {
        await page.reload(); await page.getByText('another program').waitFor()
        await waitFor('the program to see the reload', () => sq.seen.length > 0)
        assert.equal(sq.seen[0]!.path, '/')
        assert.deepEqual(sq.seen.filter((r) => r.cookie.includes(token)), [], JSON.stringify(sq.seen))
      } finally { await sq.close() }
      // HQ back: a reload signs in again by itself (the cookie goes with the page's socket on /api/ws)
      await hq.up(); await page.reload(); await board(page)
    } finally { await ctx.close() }
  })

test('Bug 544: a cookie from before (on `/`) moves to /api at the next page load, and the board loads; a tab with no cookie says how to sign in', { skip: SKIP }, async () => {
  const base = `http://127.0.0.1:${hq.ports.ui}`, ctx = await browser.newContext(), page = await ctx.newPage()
  try {
    await ctx.addCookies([{ name: 'hq', value: token, domain: '127.0.0.1', path: '/', sameSite: 'Strict', httpOnly: true }])
    await page.goto(`${base}/`); await board(page)
    assert.deepEqual((await ctx.cookies()).map((c) => [c.name, c.path]), [['hq', '/api']])
    const none = await browser.newContext(), p = await none.newPage()
    try {
      const r = await p.goto(`${base}/`); assert.equal(r?.status(), 200)
      await p.getByText("This page isn't signed in to HQ").waitFor({ timeout: 20_000 })
    } finally { await none.close() }
  } finally { await ctx.close() }
})
