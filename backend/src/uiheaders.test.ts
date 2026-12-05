// Bug 506: the headers on the UI server's answers and the ?token= link's way on (uiheaders.ts), and the page's own clean-up of an address that still
// carries one (frontend tokenurl.ts). The real server is checked in e2e/hardening.test.ts, the page in a real browser in e2e/uisweep.test.ts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { COOKIE_PATH, leaveTokenLink, pageFile, pagePolicy, signInCookies, signOutCookies, uiHeaders, withoutToken, WS_PATHS } from './uiheaders.ts'
import { addressWithoutToken } from '../../frontend/src/tokenurl.ts'

const parts = (policy: string) => new Map(policy.split(';').map((p) => p.trim().split(/\s+/)).map(([k, ...v]) => [k!, v]))

test('the page\'s policy: nothing by default, its own scripts only, no other page may frame it', () => {
  const p = parts(pagePolicy(4780))
  assert.deepEqual(p.get('default-src'), ["'none'"])
  assert.deepEqual(p.get('script-src'), ["'self'"]) // no inline script, no eval
  assert.deepEqual(p.get('frame-ancestors'), ["'none'"])
  assert.deepEqual(p.get('base-uri'), ["'none'"])
  assert.deepEqual(p.get('form-action'), ["'none'"])
  assert.deepEqual(p.get('connect-src'), ["'self'", 'ws://127.0.0.1:4780']) // this HQ's own WebSocket, by its port
  assert.deepEqual(parts(pagePolicy(9120)).get('connect-src'), ["'self'", 'ws://127.0.0.1:9120'])
  // no eval, no wildcard source, no address but this HQ's socket and the preview's localhost
  const sources = [...p.values()].flat()
  assert.deepEqual(sources.filter((s) => !s.startsWith("'")).sort(), ['http://127.0.0.1:*', 'http://localhost:*', 'ws://127.0.0.1:4780'])
  assert.ok(!sources.includes("'unsafe-eval'") && !sources.includes('*'))
})

test('what the policy must NOT block: the live preview of the user\'s app on localhost, xterm.js\'s own styles, the tab\'s icon', () => {
  const p = parts(pagePolicy(4780))
  assert.deepEqual(p.get('frame-src'), ['http://localhost:*', 'http://127.0.0.1:*'])
  assert.deepEqual(p.get('style-src'), ["'self'", "'unsafe-inline'"])
  assert.deepEqual(p.get('img-src'), ["'self'"])
})

test('every answer: no framing, no sniffing, no referrer, no other origin\'s loads; the API\'s answers are never kept', () => {
  for (const api of [false, true]) {
    const h = uiHeaders(4780, api)
    assert.equal(h['x-frame-options'], 'DENY'); assert.equal(h['x-content-type-options'], 'nosniff'); assert.equal(h['referrer-policy'], 'no-referrer')
    assert.equal(h['cross-origin-resource-policy'], 'same-origin'); assert.equal(h['content-security-policy'], pagePolicy(4780))
    assert.equal(h['cache-control'], api ? 'no-store' : undefined, `api ${api}`) // the page's own files keep their caching (ui.ts)
  }
})

test('the address without the token keeps the rest of the path and query, and stays on HQ\'s own address', () => {
  const o = 'http://127.0.0.1:4780', at = (p: string) => withoutToken(new URL(p, o), o)
  assert.equal(at('/?token=abc'), `${o}/`)
  assert.equal(at('/?token=abc&repo=r1'), `${o}/?repo=r1`)
  assert.equal(at('/x/y?a=1&token=abc&b=2&token=again'), `${o}/x/y?a=1&b=2`)
  assert.equal(at('/?tokens=1&token=abc'), `${o}/?tokens=1`) // only `token` itself
  for (const odd of ['/%2F%2Fevil.test/?token=abc', '/\\evil.test?token=abc', '//evil.test/?token=abc']) assert.ok(at(odd).startsWith(`${o}/`), `${odd} → ${at(odd)}`)
})

test('the link goes on by a redirect, and from a page of another site by a page of HQ\'s own (the SameSite=Strict cookie isn\'t sent after a redirect there)', () => {
  const to = 'http://127.0.0.1:4780/?a=1&b=2'
  for (const site of [undefined, '', 'none', 'same-origin', 'same-site']) assert.deepEqual(leaveTokenLink(to, site), { code: 302, headers: { location: to }, body: '' }, String(site))
  const page = leaveTokenLink(to, 'cross-site')
  assert.equal(page.code, 200); assert.match(page.headers['content-type']!, /^text\/html/)
  assert.ok(page.body.includes(`<meta http-equiv="refresh" content="0; url='http://127.0.0.1:4780/?a=1&amp;b=2'">`), page.body)
  assert.ok(page.body.includes('<a href="http://127.0.0.1:4780/?a=1&amp;b=2">Open HQ</a>'))
  assert.ok(!/<script/i.test(page.body)) // the policy allows no inline script
  const odd = leaveTokenLink(`http://127.0.0.1:4780/it's"<b>`, 'cross-site').body // quotes and markup can't leave the attribute
  assert.ok(odd.includes(`url='http://127.0.0.1:4780/it%27s&quot;&lt;b>'`), odd); assert.ok(!odd.includes('<b>'))
})

test('the page drops a token left in its address, and keeps the rest; an address with none is left alone', () => {
  assert.equal(addressWithoutToken('http://127.0.0.1:4780/?token=abc'), '/')
  assert.equal(addressWithoutToken('http://127.0.0.1:4780/x?a=1&token=abc#h'), '/x?a=1#h')
  assert.equal(addressWithoutToken('http://127.0.0.1:4780/?a=1'), null)
  assert.equal(addressWithoutToken('http://127.0.0.1:4780/'), null)
})

test('Bug 526: the page\'s files come from inside its own folder only, never a sibling whose name starts the same', () => {
  const dist = '/srv/hq/frontend/dist'
  assert.equal(pageFile(dist, '/'), `${dist}/index.html`) // what it must not catch: the page, its scripts, its icon
  assert.equal(pageFile(dist, '/assets/index-abc123.js'), `${dist}/assets/index-abc123.js`)
  assert.equal(pageFile(dist, '/favicon.svg'), `${dist}/favicon.svg`)
  for (const p of ['/../dist-old/secret.txt', '/../dist2/x', '/../../backend/src/ui.ts', '/..']) assert.equal(pageFile(dist, p), null, p)
})

/** A browser's rule for which requests a cookie's Path goes with (RFC 6265 5.1.4, the same in every browser). */
const pathMatch = (cookiePath: string, reqPath: string): boolean => reqPath === cookiePath
  || (reqPath.startsWith(cookiePath) && (cookiePath.endsWith('/') || reqPath[cookiePath.length] === '/'))
const pathOf = (setCookie: string) => /; Path=([^;]+)/.exec(setCookie)![1]!

test('Bug 544: the sign-in cookie goes with the API and the page\'s socket, and with no page load, so a reload sends the program on HQ\'s port nothing', () => {
  const [on, dropOld] = signInCookies('t/k=n')
  assert.equal(on, 'hq=t%2Fk%3Dn; Path=/api; SameSite=Strict; HttpOnly')
  assert.equal(pathOf(on!), COOKIE_PATH)
  assert.equal(dropOld, 'hq=; Path=/; Max-Age=0; SameSite=Strict; HttpOnly') // the cookie of before, which went with every page load
  for (const p of ['/api/state', '/api/agents/a1/message', '/api/hello', '/api/ws']) assert.ok(pathMatch(COOKIE_PATH, p), p) // NOT left out: what the page asks
  for (const p of ['/', '/index.html', '/assets/index-abc.js', '/favicon.svg', '/sw.js', '/apix', '/ws', '/x/api/state']) assert.ok(!pathMatch(COOKIE_PATH, p), p)
  assert.deepEqual(signOutCookies(), ['hq=; Path=/api; Max-Age=0; SameSite=Strict; HttpOnly', dropOld])
})

test('Bug 544: the page opens its socket on a path HQ answers and the cookie goes with', () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../../frontend/src/api.ts'), 'utf8')
  const at = [...src.matchAll(/new WebSocket\(`\$\{proto\}:\/\/\$\{location\.host\}([^`]*)`\)/g)].map((m) => m[1]!)
  assert.deepEqual(at, ['/api/ws'])
  assert.ok(WS_PATHS.includes(at[0]!) && pathMatch(COOKIE_PATH, at[0]!))
  const proxy = fs.readFileSync(path.resolve(import.meta.dirname, '../../frontend/vite.config.ts'), 'utf8') // Vite's dev server passes it on (HQ_DEV_UI)
  assert.match(proxy, /'\/api': \{ target: 'http:\/\/127\.0\.0\.1:4780', ws: true \}/)
})
