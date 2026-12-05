// HQ's three servers refuse what they should (see harness.ts): the permission policy per role and mode, MCP tools scoped by
// role, the UI API's token, Host and Origin checks (the hooks' and tools' servers' too: Bug 522), bad verdicts and settings, and oversized bodies.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { createHmac } from 'node:crypto'
import { WebSocket } from 'ws'
import { startHq, waitFor, type Hq } from './harness.ts'

let hq: Hq, tpm: any, eng: any, ticketRow: any
after(async () => { await hq?.stop() })
before(async () => {
  hq = await startHq()
  const dir = hq.repo('hardening')
  const repo = (await hq.api('repos', { path: dir })).json
  const f = (await hq.api('features', { repoId: repo.id, title: 'Hardening', request: 'Build it' })).json
  tpm = await waitFor('the TPM', async () => (await hq.state()).agents.find((a: any) => a.id === f.tpm_agent_id && a.status === 'working'))
  ticketRow = (await hq.api('tickets', { featureId: f.id, title: 'Box', size: 'S', spec: 'A box.' })).json
  const e = (await hq.api(`tickets/${ticketRow.id}/launch`, {})).json
  eng = await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === e.id && a.status === 'working'))
})
const permission = (agentId: string, tool: string, mode: string, input: Record<string, unknown> = {}) =>
  hq.hook(agentId, { hook_event_name: 'PermissionRequest', tool_name: tool, tool_input: input, permission_mode: mode })
const decision = (r: any) => r.hookSpecificOutput.decision.behavior

test('permission policy: engineer Bash after planning only, hq tools always, anything else denied and reported', async () => {
  assert.equal(decision(await permission(eng.id, 'Bash', 'acceptEdits', { command: 'npm test' })), 'allow')
  assert.equal(decision(await permission(eng.id, 'Bash', 'plan', { command: 'npm test' })), 'deny')
  assert.equal(decision(await permission(eng.id, 'mcp__hq__get_ticket', 'plan')), 'allow')
  assert.equal(decision(await permission(tpm.id, 'Bash', 'default', { command: 'ls' })), 'deny') // only engineers run commands
  assert.equal(decision(await permission(eng.id, 'WebFetch', 'acceptEdits', { url: 'https://example.com' })), 'deny')
  await waitFor('the unexpected-prompt notice', async () => (await hq.state()).attention.find((a: any) => a.kind === 'unexpected_prompt' && a.agent_id === eng.id))
})

test('MCP tools are scoped by role', async () => {
  const notFound = (r: { text: string; isError: boolean }) => r.isError && /not found/i.test(r.text)
  const call = (id: string, tool: string, args: Record<string, unknown> = {}) => hq.mcp(id, tool, args).catch((e) => ({ text: String(e), isError: true }))
  assert.ok(notFound(await call(eng.id, 'create_ticket', { title: 'x', size: 'S', spec: 'x' })))
  assert.ok(notFound(await call(eng.id, 'assign_ticket', { key: ticketRow.key })))
  assert.ok(notFound(await call(tpm.id, 'get_ticket')))
  assert.ok(notFound(await call(tpm.id, 'open_pr', { title: 'x', body: 'x' })))
  assert.equal((await call(eng.id, 'get_ticket')).isError, false)
  assert.equal((await call(tpm.id, 'list_tickets')).isError, false)
})

test('UI API: token and Origin checked; the ?token= link only opens the page', async () => {
  const base = `http://127.0.0.1:${hq.ports.ui}`, token = fs.readFileSync(path.join(hq.hqHome, 'ui-token'), 'utf8').trim()
  assert.equal((await fetch(`${base}/api/state`)).status, 401)
  assert.equal((await fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${token}`, origin: 'http://evil.test' } })).status, 403)
  assert.equal((await fetch(`${base}/api/state?token=${token}`)).status, 401)
  // Bug 506: the link sets the cookie and goes on to the same address without the token
  const page = await fetch(`${base}/?token=${token}&repo=r1`, { redirect: 'manual' }); assert.equal(page.status, 302)
  assert.deepEqual(page.headers.getSetCookie(), [`hq=${token}; Path=/api; SameSite=Strict; HttpOnly`, 'hq=; Path=/; Max-Age=0; SameSite=Strict; HttpOnly']) // Bug 544
  assert.equal(page.headers.get('location'), `${base}/?repo=r1`)
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: `hq=${encodeURIComponent(token)}` } })).status, 200)
})

// Bug 506: every answer of the UI server says it may not be framed or sniffed and sends no referrer, the page has its policy, and the API's
// answers aren't kept. A route list, refusals and errors included, so a new way to answer without them shows here.
test('Bug 506: every answer carries the framing, sniffing, referrer and content policy headers', async () => {
  const port = hq.ports.ui, base = `http://127.0.0.1:${port}`, token = fs.readFileSync(path.join(hq.hqHome, 'ui-token'), 'utf8').trim()
  const cookie = `hq=${encodeURIComponent(token)}`, bearer = `Bearer ${token}`, me = `127.0.0.1:${port}`, page = { origin: base, 'content-type': 'application/json', 'x-hq-page': '1' }
  const routes: [string, { method?: string; path: string; headers: Record<string, string>; body?: string }, number][] = [
    ['the page', { path: '/', headers: { host: me, cookie } }, 200],
    ['a file', { path: '/favicon.svg', headers: { host: me, cookie } }, 200],
    ['the link', { path: `/?token=${token}`, headers: { host: me } }, 302],
    ['the link, clicked on another site', { path: `/?token=${token}`, headers: { host: me, 'sec-fetch-site': 'cross-site' } }, 200],
    ['a stale token with the cookie', { path: '/?token=old', headers: { host: me, cookie } }, 302],
    ['a wrong token', { path: '/?token=wrong', headers: { host: me } }, 401],
    ['the page without the cookie', { path: '/', headers: { host: me } }, 200], // Bug 544: the page needs no sign-in
    ['the page on localhost', { path: '/', headers: { host: `localhost:${port}` } }, 302],
    ['another host name', { path: '/', headers: { host: `rebound.test:${port}` } }, 403],
    ['the state', { path: '/api/state', headers: { host: me, authorization: bearer } }, 200],
    ['the state without the token', { path: '/api/state', headers: { host: me } }, 401],
    ['the hello', { path: `/api/hello?n=${'ab'.repeat(16)}`, headers: { host: me } }, 200],
    ['a bad hello', { path: '/api/hello?n=x', headers: { host: me } }, 400],
    ['an API path that is not there', { method: 'POST', path: '/api/nothing-here', headers: { host: me, authorization: bearer, 'content-type': 'application/json' }, body: '{}' }, 404],
    ['a change by GET', { path: `/api/agents/${tpm.id}/stop`, headers: { host: me, authorization: bearer } }, 405],
    ['a change from another port', { method: 'POST', path: '/api/settings', headers: { host: me, cookie, ...page, origin: 'http://127.0.0.1:3090' }, body: '{}' }, 403],
    ['a bad setting', { method: 'POST', path: '/api/settings', headers: { host: me, cookie, ...page }, body: JSON.stringify({ key: 'nope', value: 1 }) }, 400],
    ['a body that is not JSON', { method: 'POST', path: '/api/settings', headers: { host: me, cookie, ...page }, body: '{' }, 400],
    ['a message to an agent that is not there', { method: 'POST', path: '/api/agents/nobody/message', headers: { host: me, cookie, ...page }, body: '{}' }, 404],
  ]
  for (const [what, req, code] of routes) {
    const r = await raw(port, req); assert.equal(r.status, code, what)
    const h = r.headers, csp = String(h['content-security-policy'] ?? '')
    assert.equal(h['x-frame-options'], 'DENY', what); assert.equal(h['x-content-type-options'], 'nosniff', what); assert.equal(h['referrer-policy'], 'no-referrer', what)
    assert.match(csp, /(^|; )frame-ancestors 'none'(;|$)/, what); assert.match(csp, /^default-src 'none'; script-src 'self';/, what)
    if (req.path.startsWith('/api/')) assert.equal(h['cache-control'], 'no-store', what)
  }
  // The link's answers aren't kept either, and the page from another site moves on by itself, with no script
  const link = await raw(port, { path: `/?token=${token}`, headers: { host: me } }); assert.equal(link.headers['cache-control'], 'no-store')
  const cross = await raw(port, { path: `/?token=${token}&a=1`, headers: { host: me, 'sec-fetch-site': 'cross-site' } })
  assert.equal(cross.headers['cache-control'], 'no-store'); assert.match(String(cross.headers['set-cookie']), /^hq=[^;]+; Path=\/api; SameSite=Strict; HttpOnly,hq=; Path=\/; Max-Age=0;/)
  assert.match(cross.body, new RegExp(`<meta http-equiv="refresh" content="0; url='${base}/\\?a=1'">`)); assert.ok(!cross.body.includes(token)); assert.ok(!/<script/i.test(cross.body))
  // a stale token with the cookie goes on without it; a wrong one without the cookie gets nothing. Bug 544: a cookie that comes with a page load is one set
  // on `/` before, so it moves to /api
  const stale = await raw(port, { path: '/?token=old', headers: { host: me, cookie } }); assert.equal(stale.headers.location, `${base}/`)
  assert.match(String(stale.headers['set-cookie']), /^hq=[^;]+; Path=\/api; .*,hq=; Path=\/; Max-Age=0;/)
  assert.equal((await raw(port, { path: '/?token=wrong', headers: { host: me } })).headers['set-cookie'], undefined)
})

/** A raw request, so the Host header can be set (fetch won't). */
const raw = (port: number, opts: { method?: string; path: string; headers: Record<string, string>; body?: string }) =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((ok, no) => {
    const r = http.request({ host: '127.0.0.1', port, method: opts.method ?? 'GET', path: opts.path, headers: opts.headers }, (res) => {
      let body = ''; res.setEncoding('utf8'); res.on('data', (c) => { body += c }); res.on('end', () => ok({ status: res.statusCode!, headers: res.headers, body }))
    })
    r.on('error', no); r.end(opts.body)
  })
/** Whether the WebSocket opens (true) or is refused (false). */
const wsOpens = (port: number, headers: Record<string, string>, at = '/ws') => new Promise<boolean>((ok) => {
  const w = new WebSocket(`ws://127.0.0.1:${port}${at}`, { headers }); const t = setTimeout(() => { w.terminate(); ok(false) }, 10_000)
  w.once('open', () => { clearTimeout(t); w.close(); ok(true) }); w.once('error', () => { clearTimeout(t); ok(false) })
})

test('Bug 490: the cookie alone drives nothing from another port; Host checked; the token holder unchanged', async () => {
  const port = hq.ports.ui, base = `http://127.0.0.1:${port}`, token = fs.readFileSync(path.join(hq.hqHome, 'ui-token'), 'utf8').trim()
  const cookie = `hq=${encodeURIComponent(token)}`, page = `http://127.0.0.1:${port}`, msg = `api/agents/${tpm.id}/message`
  const post = (headers: Record<string, string>, body = JSON.stringify({ body: 'b490 hello' })) => fetch(`${base}/${msg}`, { method: 'POST', headers, body })
  // A page on another port of the host: refused whatever it sends (5173 too, without HQ_DEV_UI)
  for (const origin of ['http://127.0.0.1:5173', 'http://localhost:5173', 'http://127.0.0.1:3090']) {
    assert.equal((await post({ cookie, origin, 'content-type': 'application/json', 'x-hq-page': '1' })).status, 403, origin)
    assert.equal(await wsOpens(port, { cookie, origin }), false, origin)
  }
  // The cookie with no Origin: a change needs JSON and the page's header; a WebSocket needs an Origin
  assert.equal((await post({ cookie, 'content-type': 'text/plain' })).status, 403)
  assert.equal((await post({ cookie, 'content-type': 'application/json' })).status, 403)
  assert.equal(await wsOpens(port, { cookie }), false)
  // Host: another name for 127.0.0.1 is refused, even with the token
  assert.equal((await raw(port, { path: '/api/state', headers: { host: `rebound.test:${port}`, authorization: `Bearer ${token}` } })).status, 403)
  assert.equal(await wsOpens(port, { host: `rebound.test:${port}`, authorization: `Bearer ${token}` }), false)
  // The page on localhost goes to 127.0.0.1 and drops a cookie there (previews open on localhost)
  const lh = await raw(port, { path: `/?token=${token}`, headers: { host: `localhost:${port}` } })
  assert.equal(lh.status, 302); assert.equal(lh.headers.location, `${base}/?token=${token}`)
  assert.deepEqual(lh.headers['set-cookie'], ['hq=; Path=/api; Max-Age=0; SameSite=Strict; HttpOnly', 'hq=; Path=/; Max-Age=0; SameSite=Strict; HttpOnly']) // Bug 544: both paths
  // NOT refused: HQ's page (what api.ts sends), its WebSocket, and whoever sends the token (curl -d, a ws client)
  assert.equal((await post({ cookie, origin: page, 'content-type': 'application/json', 'x-hq-page': '1' })).status, 200)
  assert.equal(await wsOpens(port, { cookie, origin: page }), true)
  assert.equal((await post({ authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' })).status, 200)
  assert.equal(await wsOpens(port, { authorization: `Bearer ${token}` }), true)
  assert.equal((await raw(port, { path: '/api/state', headers: { host: `localhost:${port}`, authorization: `Bearer ${token}` } })).status, 200)
})

// Bug 544: the cookie was on `/`, so a browser sent it with every page load, to whatever answered on HQ's port: a reload while HQ was down handed it
// to the program there. It is on /api now (the API and the page's socket), and the page needs no sign-in. The real browser: e2e/pagecookie.test.ts.
test('Bug 544: the page needs no sign-in and sets no cookie; a cookie from before moves to /api; the page\'s socket on /api/ws takes the cookie', async () => {
  const port = hq.ports.ui, base = `http://127.0.0.1:${port}`, me = `127.0.0.1:${port}`, token = fs.readFileSync(path.join(hq.hqHome, 'ui-token'), 'utf8').trim()
  const cookie = `hq=${encodeURIComponent(token)}`
  for (const [what, headers] of [['no cookie', {}], ['a wrong cookie', { cookie: 'hq=nope' }]] as [string, Record<string, string>][]) {
    const r = await raw(port, { path: '/', headers: { host: me, ...headers } }); assert.equal(r.status, 200, what); assert.equal(r.headers['set-cookie'], undefined, what)
  }
  // a page load that still carries a good cookie has the one from before (on `/`): it moves, on the page itself and not on its files
  const moved = await raw(port, { path: '/?repo=r1', headers: { host: me, cookie } }); assert.equal(moved.status, 200)
  assert.deepEqual(moved.headers['set-cookie'], [`hq=${token}; Path=/api; SameSite=Strict; HttpOnly`, 'hq=; Path=/; Max-Age=0; SameSite=Strict; HttpOnly'])
  assert.equal((await raw(port, { path: '/favicon.svg', headers: { host: me, cookie } })).headers['set-cookie'], undefined)
  // the page's socket: the cookie from HQ's own page opens it; no cookie, or the cookie with no Origin, doesn't. /ws stays for tools that send the token
  assert.equal(await wsOpens(port, { cookie, origin: base }, '/api/ws'), true)
  assert.equal(await wsOpens(port, { origin: base }, '/api/ws'), false)
  assert.equal(await wsOpens(port, { cookie }, '/api/ws'), false)
  assert.equal(await wsOpens(port, { cookie, origin: 'http://127.0.0.1:3090' }, '/api/ws'), false)
  assert.equal(await wsOpens(port, { authorization: `Bearer ${token}` }, '/api/ws'), true)
  assert.equal(await wsOpens(port, { authorization: `Bearer ${token}` }), true)
  assert.equal(await wsOpens(port, { authorization: `Bearer ${token}` }, '/api/wss'), false)
})

test('bad verdicts, bad settings and oversized bodies are refused (1 MB; 8 MB for hooks)', async () => {
  const hold = hq.hook(eng.id, { hook_event_name: 'PermissionRequest', tool_name: 'ExitPlanMode', tool_input: { plan: 'Plan: a box', planFilePath: null }, permission_mode: 'plan' })
  const review = await waitFor('the review', async () => (await hq.state()).reviews.find((r: any) => r.ticket_id === ticketRow.id && r.status === 'open'))
  const bad = await hq.api(`reviews/${review.id}/answer`, { verdict: 'lgtm', by: 'user' })
  assert.equal(bad.status, 400); assert.match(bad.json.error, /verdict/)
  assert.equal((await hq.state()).reviews.find((r: any) => r.id === review.id).status, 'open') // still answerable
  assert.equal((await hq.api(`reviews/${review.id}/answer`, { verdict: 'approve', by: 'user' })).json.ok, true)
  assert.equal(decision(await hold), 'allow')

  const s = await hq.api('settings', { key: 'models', value: 'opus' }); assert.equal(s.status, 400); assert.match(s.json.error, /models/)
  assert.equal((await hq.api('settings', { key: 'whatever', value: 1 })).status, 400)
  assert.equal((await hq.api('settings', { key: 'concurrency_cap', value: 3 })).status, 200)

  const big = JSON.stringify({ body: 'x'.repeat(2 * 1024 * 1024) })
  const ui = await fetch(`http://127.0.0.1:${hq.ports.ui}/api/agents/${tpm.id}/message`, { method: 'POST', headers: { authorization: `Bearer ${fs.readFileSync(path.join(hq.hqHome, 'ui-token'), 'utf8').trim()}`, 'content-type': 'application/json' }, body: big })
  assert.equal(ui.status, 413)
  const hookUrl = `http://127.0.0.1:${hq.ports.hooks}/hooks` // hooks carry whole tool outputs: 8 MB there
  const headers = { 'content-type': 'application/json', 'x-hq-token': hq.agentToken(eng.id) }
  const read = { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, tool_response: 'x'.repeat(2 * 1024 * 1024) }
  const hook2 = await fetch(hookUrl, { method: 'POST', headers, body: JSON.stringify(read) })
  assert.equal(hook2.status, 200)
  const hook = await fetch(hookUrl, { method: 'POST', headers, body: JSON.stringify({ body: 'x'.repeat(9 * 1024 * 1024) }) })
  assert.equal(hook.status, 413)
  // Bug 87: the token comes in a header. Bug 510: the old `/hooks/<token>` is taken only from an agent started before the first backend with that
  // rule ran (src/agenttoken.test.ts has that case); this engineer started after, so its token in the URL is refused. Anything else is refused too
  const ev = JSON.stringify({ hook_event_name: 'Notification', message: 'x' }), ct = { 'content-type': 'application/json' }
  assert.equal((await fetch(hookUrl, { method: 'POST', headers: { ...ct, 'x-hq-token': 'not-a-token' }, body: ev })).status, 403)
  assert.equal((await fetch(hookUrl, { method: 'POST', headers: ct, body: ev })).status, 404)
  assert.equal((await fetch(`${hookUrl}/${hq.agentToken(eng.id)}`, { method: 'POST', headers: ct, body: ev })).status, 403)
  assert.equal((await fetch(`${hookUrl}/${hq.agentToken(eng.id)}/x`, { method: 'POST', headers: ct, body: ev })).status, 404)
  const mcp = await fetch(`http://127.0.0.1:${hq.ports.mcp}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${hq.agentToken(eng.id)}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: big })
  assert.equal(mcp.status, 413)
  assert.equal((await hq.api('state')).status, 200) // and HQ is still fine
})

/** Bug 507: `head` (and `bytes` of body, in 64 KB pieces, as fast as HQ reads them) on a raw connection; the status HQ answered (or 'none')
 *  and whether it closed the connection within `ms`. */
const rawSend = (port: number, head: string, o: { bytes?: number; ms?: number } = {}) =>
  new Promise<{ status: string; closed: boolean; sent: number }>((done) => {
    const s = net.connect(port, '127.0.0.1'); let got = '', sent = 0, closed = false
    const timer = setTimeout(() => { s.destroy(); finish() }, o.ms ?? 3000)
    const finish = () => { clearTimeout(timer); done({ status: /^HTTP\/1\.1 (\d+)/.exec(got)?.[1] ?? 'none', closed, sent }) }
    s.on('data', (c) => { got += c.toString('latin1') }); s.on('error', () => {}); s.on('close', () => { closed = true; finish() })
    s.write(head)
    const piece = Buffer.alloc(64 * 1024, 'x')
    const pump = () => { while (!closed && sent < (o.bytes ?? 0)) { sent += piece.length; if (!s.write(piece)) return void s.once('drain', pump) } }
    // A big body goes one piece first, and the rest once the answer's first bytes are in (HQ answers before it reads a body it refuses), or after half a
    // second with none. Sent in one go, HQ's close can reach this end as a reset while it is still writing, and on Linux Node then drops the unread
    // answer with the socket: the test read "no answer" for a 403 that was sent (two test files side by side in Docker, 2026-12-04).
    if (!o.bytes) return
    sent += piece.length; s.write(piece)
    const rest = () => { clearTimeout(wait); s.off('data', rest); pump() }, wait = setTimeout(rest, 500)
    s.on('data', rest)
  })
const headOf = (method: string, target: string, headers: Record<string, string | number>) =>
  `${method} ${target} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`

test('Bug 507: a stranger\'s junk is answered and closed on all three servers, with no notice and no event; numbers clamped; WebSocket frames capped', async () => {
  const { ui, hooks, mcp } = hq.ports, token = fs.readFileSync(path.join(hq.hqHome, 'ui-token'), 'utf8').trim(), MB = 1024 * 1024
  const errors = async () => ((await hq.api('events?limit=5000')).json as any[]).filter((e) => ['backend.error', 'hook.error'].includes(e.kind)).length
  const errorsBefore = await errors(), logBefore = hq.log().length
  const ws = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': 13, 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' }
  const at = (port: number) => ({ host: `127.0.0.1:${port}` }), json = { 'content-type': 'application/json' }
  // [what, port, request, { status, closed, bytes, ms }]: 'none' + closed is a refused upgrade (as Bug 490's refusals)
  const cases: [string, number, string, { status: string; closed?: boolean; bytes?: number; ms?: number }][] = [
    ['ui: a target the URL parser refuses', ui, headOf('GET', '//[', at(ui)), { status: '400', closed: true }],
    ['ui: a target naming another host', ui, headOf('GET', '//evil.test/api/state', at(ui)), { status: '400', closed: true }],
    ['ui: absolute-form', ui, headOf('GET', 'http://evil.test/api/state', at(ui)), { status: '400', closed: true }],
    ['ui: the hello behind a bad target', ui, headOf('GET', '//[/api/hello?n=' + 'ab'.repeat(16), at(ui)), { status: '400', closed: true }],
    ['ui: a broken escape in the cookie, the page', ui, headOf('GET', '/', { ...at(ui), cookie: 'hq=%E0%A4%A' }), { status: '200' }], // Bug 544: no sign-in
    ['ui: a broken escape in the cookie, the API', ui, headOf('GET', '/api/state', { ...at(ui), cookie: 'hq=%E0%A4%A' }), { status: '401' }],
    ['ui: a broken escape in the cookie, the WebSocket', ui, headOf('GET', '/ws', { ...at(ui), ...ws, origin: `http://127.0.0.1:${ui}`, cookie: 'hq=%E0%A4%A' }), { status: 'none', closed: true }],
    ['ui: a WebSocket on a bad target', ui, headOf('GET', '//[', { ...at(ui), ...ws, origin: `http://127.0.0.1:${ui}` }), { status: 'none', closed: true }],
    ['ui: a body with no token', ui, headOf('POST', '/api/settings', { ...at(ui), ...json, 'content-length': 64 * MB }), { status: '403', closed: true, bytes: 64 * MB, ms: 10_000 }],
    ['ui: a body over the limit with the token', ui, headOf('POST', '/api/settings', { ...at(ui), ...json, authorization: `Bearer ${token}`, 'content-length': 64 * MB }),
      { status: '413', closed: true, bytes: 64 * MB, ms: 10_000 }],
    ['hooks: a target the URL parser refuses', hooks, headOf('GET', '//[', at(hooks)), { status: '400', closed: true }],
    ['hooks: the hello behind a bad target', hooks, headOf('GET', '//[/hello', at(hooks)), { status: '400', closed: true }],
    // the token is checked before the body is read: answered with 1 byte of 8 MB sent
    ['hooks: a bad token, 8 MB announced', hooks, headOf('POST', '/hooks', { ...at(hooks), ...json, 'x-hq-token': 'nope', 'content-length': 8 * MB }) + 'x', { status: '403', ms: 1500 }],
    ['hooks: a bad token, 64 MB sent', hooks, headOf('POST', '/hooks', { ...at(hooks), ...json, 'x-hq-token': 'nope', 'content-length': 64 * MB }),
      { status: '403', closed: true, bytes: 64 * MB, ms: 10_000 }],
    ['hooks: a bad mod token, 64 MB sent', hooks, headOf('POST', '/mod/nope/event', { ...at(hooks), ...json, 'content-length': 64 * MB }),
      { status: '403', closed: true, bytes: 64 * MB, ms: 10_000 }],
    ['hooks: no such route, 64 MB sent', hooks, headOf('POST', '/nothing', { ...at(hooks), ...json, 'content-length': 64 * MB }), { status: '404', closed: true, bytes: 64 * MB, ms: 10_000 }],
    ['mcp: a target the URL parser refuses', mcp, headOf('GET', '//[', at(mcp)), { status: '400', closed: true }],
    ['mcp: a bad token, 64 MB sent', mcp, headOf('POST', '/mcp', { ...at(mcp), ...json, authorization: 'Bearer nope', 'content-length': 64 * MB }),
      { status: '401', closed: true, bytes: 64 * MB, ms: 10_000 }],
  ]
  for (const [what, port, head, want] of cases) {
    const r = await rawSend(port, head, { bytes: want.bytes, ms: want.ms })
    assert.equal(r.status, want.status, what)
    if (want.closed) assert.equal(r.closed, true, `${what}: the connection is closed`)
    if (want.bytes) assert.ok(r.sent < 32 * MB, `${what}: HQ read ${r.sent} bytes before it closed`)
  }
  // a stranger's junk raised no notice and wrote no event, and nothing went unhandled; HQ answers as before
  const st = await hq.state(); assert.equal(st.attention.filter((a: any) => a.kind === 'backend_error').length, 0)
  assert.equal(await errors(), errorsBefore)
  assert.doesNotMatch(hq.log().slice(logBefore), /unhandledRejection|uncaughtException/)

  // after the token: every number from a query is clamped. `limit=-1` was every row; `abc` a 500 (and on the mod's `wait`, a NaN timer)
  const rows = async (q: string) => { const r = await hq.api(`events?${q}`); assert.equal(r.status, 200, q); return (r.json as any[]).length }
  assert.equal(await rows('limit=-1'), 1); assert.equal(await rows('limit=0'), 1); assert.equal(await rows('limit=abc'), Math.min(200, await rows('limit=5000')))
  assert.ok(await rows('limit=3') <= 3)
  const tab = async (q: string) => ((await hq.api(`agents/${eng.id}/events?${q}`)).json.events as any[]).length
  assert.ok(await tab('limit=-1') <= 1); assert.ok(await tab('limit=1e9') <= 1000)
  const modHeaders = { ...json, 'x-hq-token': hq.agentToken(eng.id) } // Bug 510: the mod's token in its header
  const t0 = Date.now(), next = await fetch(`http://127.0.0.1:${hooks}/mod/next?wait=-5`, { method: 'POST', headers: modHeaders, body: '{}' })
  assert.equal(next.status, 200); await next.text(); assert.ok(Date.now() - t0 < 5000) // a wait under 0 is none

  // WebSocket: a frame over 1 MiB closes that socket with 1009; another tab's socket and HQ carry on; a frame under it is fine
  const open = (): Promise<WebSocket> => new Promise((ok, no) => { const w = new WebSocket(`ws://127.0.0.1:${ui}/ws`, { headers: { authorization: `Bearer ${token}` } }); w.once('open', () => ok(w)); w.once('error', no) })
  const other = await open(), big = await open(), small = await open()
  const closed = new Promise<number>((ok) => big.once('close', (code) => ok(code))); big.on('error', () => {})
  big.send(JSON.stringify({ type: 'term.input', agentId: 'nobody', data: 'x'.repeat(2 * MB) }))
  assert.equal(await closed, 1009)
  const answered = (w: WebSocket) => new Promise<boolean>((ok) => { const t = setTimeout(() => ok(false), 10_000)
    w.on('message', (m) => { if (JSON.parse(String(m)).type === 'snapshot') { clearTimeout(t); ok(true) } }); w.send(JSON.stringify({ type: 'snapshot' })) })
  small.send(JSON.stringify({ type: 'term.input', agentId: 'nobody', data: 'x'.repeat(MB / 2) }))
  assert.equal(await answered(small), true); assert.equal(await answered(other), true)
  other.close(); small.close()
  assert.equal((await hq.api('state')).status, 200)
  assert.equal((await hq.state()).attention.filter((a: any) => a.kind === 'backend_error').length, 0)
  assert.doesNotMatch(hq.log().slice(logBefore), /unhandledRejection|uncaughtException/)
})

test('Bug 551: one program holds at most 256 connections to the page server, its page sockets among them; past that it is refused in plain words; then all is as before',
  async () => {
    const ui = hq.ports.ui, headers = { authorization: `Bearer ${fs.readFileSync(path.join(hq.hqHome, 'ui-token'), 'utf8').trim()}` }
    const open = (): Promise<WebSocket | string> => new Promise((ok) => {
      const w = new WebSocket(`ws://127.0.0.1:${ui}/ws`, { headers }); w.once('open', () => ok(w)); w.on('error', () => {})
      w.once('unexpected-response', (_q, res) => { let b = ''; res.on('data', (c) => { b += c }); res.on('end', () => ok(`${res.statusCode} ${b}`)) })
    })
    const held: WebSocket[] = [], refused: string[] = [], words = 'HQ refuses more than 256 connections at once from one program to its page.\n'
    try {
      // Until one is refused (this test's earlier calls may still hold a few kept-alive connections of their own)
      while (!refused.length && held.length < 300) { for (const w of await Promise.all(Array.from({ length: 16 }, open))) { if (typeof w === 'string') refused.push(w); else held.push(w) } }
      assert.ok(held.length > 230 && held.length <= 256, `${held.length} taken`); assert.deepEqual([...new Set(refused)], [`503 ${words}`])
      const r = await raw(ui, { path: '/api/state', headers }); assert.equal(r.status, 503); assert.equal(r.body, words)
      // The agents' servers are not the page's: an agent's tools still answer
      assert.equal((await hq.mcp(tpm.id, 'list_tickets', {})).isError ?? false, false)
    } finally { for (const w of held) w.terminate() }
    // Must not catch: once they are gone, the page's socket opens, a terminal opens on it and shows the agent's screen
    const w = await waitFor('the page socket again', async () => { const x = await open(); if (typeof x === 'string') return null; return x }, 10_000)
    try {
      const screen = new Promise<string>((ok) => {
        let got = ''; w.on('message', (m) => { const o = JSON.parse(String(m)); if (o.type === 'term' && o.agentId === tpm.id) { got += o.data; if (got.trim()) ok(got) } })
      })
      w.send(JSON.stringify({ type: 'term.open', agentId: tpm.id, cols: 120, rows: 30 }))
      assert.match(await Promise.race([screen, new Promise<string>((ok) => setTimeout(() => ok(''), 15_000))]), /\S/, 'the terminal shows something')
      w.send(JSON.stringify({ type: 'term.close', agentId: tpm.id }))
    } finally { w.terminate() }
    assert.equal((await hq.api('state')).status, 200)
  })

test('Bug 522: the hooks and tools servers take only their own host\'s name and no web page\'s request, /hello too; refused quietly, the body unread', async () => {
  const { hooks, mcp, ui } = hq.ports, tok = hq.agentToken(eng.id), MB = 1024 * 1024
  const key = fs.readFileSync(path.join(hq.hqHome, 'agents', 'hello-key'), 'utf8').trim(), nonce = 'b522'.repeat(8)
  const proof = (role: string) => createHmac('sha256', key).update(`hq-hello:${role}:${nonce}`).digest('hex')
  const ct = { 'content-type': 'application/json' }, rpc = { ...ct, accept: 'application/json, text/event-stream', authorization: `Bearer ${tok}` }
  const hook = JSON.stringify({ session_id: 'b522', hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, tool_response: 'b522' })
  const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'b522', version: '1' } } })
  // [what, port, method, path, headers, body]: every one carries the right token (or asks /hello), so only Host and Origin can refuse it
  type Ask = [string, number, string, string, Record<string, string>, string?]
  const asks = (host: string, extra: Record<string, string> = {}): Ask[] => [
    ['a hook', hooks, 'POST', '/hooks', { host, ...ct, 'x-hq-token': tok, ...extra }, hook],
    ['the mod', hooks, 'POST', '/mod/event', { host, ...ct, 'x-hq-token': tok, ...extra }, JSON.stringify({ kind: 'b522' })],
    ['the hooks\' hello', hooks, 'GET', `/hello?n=${nonce}`, { host, ...extra }],
    ['a tool call', mcp, 'POST', '/mcp', { host, ...rpc, ...extra }, init],
    ['the tools\' hello', mcp, 'GET', `/hello?n=${nonce}`, { host, ...extra }],
  ]
  const mine = async () => ((await hq.api(`events?agent=${eng.id}&limit=5000`)).json as any[]).length
  const errors = async () => ((await hq.api('events?limit=5000')).json as any[]).filter((e) => ['backend.error', 'hook.error'].includes(e.kind)).length
  const eventsBefore = await mine(), errorsBefore = await errors(), logBefore = hq.log().length
  // Refused: a rebinding page's name for 127.0.0.1, HQ's other ports, a page's Origin (HQ's own page's too), a Sec-Fetch-Site with no Origin (an <img>)
  const refused: Ask[] = [
    ...asks(`rebound.test:${hooks}`).filter((a) => a[1] === hooks), ...asks(`rebound.test:${mcp}`).filter((a) => a[1] === mcp),
    ...asks(`127.0.0.1:${ui}`),
    ...asks('127.0.0.1:0').map((a): Ask => { a[4].host = `127.0.0.1:${a[1]}`; a[4].origin = `http://127.0.0.1:${ui}`; return a }),
    ...asks('127.0.0.1:0').map((a): Ask => { a[4].host = `127.0.0.1:${a[1]}`; a[4]['sec-fetch-site'] = 'cross-site'; return a }),
  ]
  for (const [what, port, method, p, headers, body] of refused) {
    const r = await raw(port, { method, path: p, headers, body })
    assert.equal(r.status, 403, `${what} ${JSON.stringify(headers)}`); assert.doesNotMatch(r.body, /proof|result/, what)
  }
  // HTTP/1.0 with no Host at all
  for (const port of [hooks, mcp]) assert.equal((await rawSend(port, `GET /hello?n=${nonce} HTTP/1.0\r\n\r\n`)).status, '403')
  // refused before the body is read: a 64 MB hook with the right token and a rebinding Host is answered after a little of it, and closed
  for (const [port, p, h] of [[hooks, '/hooks', { 'x-hq-token': tok }], [mcp, '/mcp', { authorization: `Bearer ${tok}` }]] as const) {
    const r = await rawSend(port, headOf('POST', p, { host: `rebound.test:${port}`, ...ct, ...h, 'content-length': 64 * MB }), { bytes: 64 * MB, ms: 10_000 })
    assert.equal(r.status, '403'); assert.equal(r.closed, true); assert.ok(r.sent < 32 * MB, `HQ read ${r.sent} bytes`)
  }
  // quietly: no event for the agent, no notice, no error, nothing in the log
  assert.equal(await mine(), eventsBefore); assert.equal(await errors(), errorsBefore)
  assert.equal((await hq.state()).attention.filter((a: any) => a.kind === 'backend_error').length, 0)
  assert.doesNotMatch(hq.log().slice(logBefore), /\[(hooks|mcp)\]|unhandledRejection|uncaughtException/)

  // NOT refused: what every real caller sends (127.0.0.1:<port>, no Origin), and localhost, on 127.0.0.1 and on ::1 (localhost may mean either)
  const v6 = (port: number, method: string, p: string, headers: Record<string, string>, body?: string) => new Promise<{ status: number; body: string }>((ok, no) => {
    const r = http.request({ host: '::1', port, method, path: p, headers, agent: false }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (c) => { b += c }); res.on('end', () => ok({ status: res.statusCode!, body: b }))
    }); r.on('error', no); r.end(body)
  })
  for (const host of ['127.0.0.1', 'localhost']) for (const [what, port, method, p, headers, body] of asks(`${host}:0`)) {
    headers.host = `${host}:${port}`
    for (const [via, r] of [['127.0.0.1', await raw(port, { method, path: p, headers, body })], ['::1', await v6(port, method, p, headers, body)]] as const) {
      assert.equal(r.status, 200, `${what} as ${headers.host} on ${via}: ${r.body.slice(0, 200)}`)
      if (p.startsWith('/hello')) assert.equal(JSON.parse(r.body).proof, proof(port === hooks ? 'hooks' : 'mcp'), what)
      if (p === '/mcp') assert.match(r.body, /"protocolVersion"/, what)
    }
  }
  assert.ok(await mine() > eventsBefore, 'the hooks that got in were heard')
})

test("Bug 512: HQ's home is the user's alone, its output holds no token (the link is in a 0600 file), the user's worktree keeps its modes, a new link on purpose",
  async () => {
  const home = hq.hqHome, base = `http://127.0.0.1:${hq.ports.ui}`, mode = (p: string) => fs.lstatSync(p).mode & 0o777
  const token = () => fs.readFileSync(path.join(home, 'ui-token'), 'utf8').trim(), link = () => fs.readFileSync(path.join(home, 'ui-link'), 'utf8')
  const bearer = (t: string) => fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${t}` } }).then((r) => r.status)
  assert.equal(mode(home), 0o700)
  for (const f of ['hq.sqlite', 'hq.sqlite-wal', 'hq.sqlite-shm', 'ui-token', 'ui-link']) assert.equal(mode(path.join(home, f)), 0o600, f)
  const old = token(); assert.equal(link(), `${base}/?token=${old}\n`)
  assert.ok(!hq.log().includes(old), `what the backend printed (a log keeps it) holds no token:\n${hq.log()}`)
  assert.ok(hq.log().includes(`HQ backend up. UI: ${base}/ `) && hq.log().includes(path.join(home, 'ui-link')), hq.log())
  // What HQ makes in the user's repo is not made private: the engineer's worktree has the modes the repo's own checkout has
  const st = await hq.state(), wt = st.tickets.find((t: any) => t.id === ticketRow.id).worktree_path, repo = st.repos[0].path
  assert.equal(mode(path.join(wt, 'server.js')), mode(path.join(repo, 'server.js')))
  // An older HQ's loose modes, and a new link: the user deletes ui-token and restarts
  fs.chmodSync(home, 0o755); fs.chmodSync(path.join(home, 'hq.sqlite'), 0o644); fs.chmodSync(path.join(home, 'logs'), 0o755)
  const log = path.join(home, 'logs', 'backend.log'); fs.writeFileSync(log, 'an old log\n'); fs.chmodSync(log, 0o644)
  await hq.down(); fs.rmSync(path.join(home, 'ui-token')); const from = hq.log().length; await hq.up()
  for (const p of [home, path.join(home, 'logs')]) assert.equal(mode(p), 0o700, p)
  for (const p of [path.join(home, 'hq.sqlite'), log]) assert.equal(mode(p), 0o600, p)
  assert.match(hq.log().slice(from), /HQ's folder .* could be read by other accounts on this computer: HQ made it and \d+ files and folders in it yours alone/)
  const fresh = token(); assert.notEqual(fresh, old); assert.equal(link(), `${base}/?token=${fresh}\n`); assert.equal(mode(path.join(home, 'ui-link')), 0o600)
  assert.equal(await bearer(old), 401, 'the old link signs no one in'); assert.equal(await bearer(fresh), 200)
  assert.ok(!hq.log().includes(fresh))
  const again = hq.log().length; await hq.restart() // a private home: nothing to say
  assert.doesNotMatch(hq.log().slice(again), /could be read by other accounts/); assert.equal(await bearer(fresh), 200, 'the link lasts through restarts')
})

test("Bug 513: a ui-token holding no token (empty, spaces, a few characters) is made again at start-up, said once; nothing empty signs anyone in; one HQ can't write stops it",
  async () => {
  const home = hq.hqHome, port = hq.ports.ui, me = `127.0.0.1:${port}`, base = `http://${me}`, file = path.join(home, 'ui-token')
  const status = (p: string, headers: Record<string, string> = {}) => raw(port, { path: p, headers: { host: me, ...headers } }).then((r) => r.status)
  const said = /HQ's sign-in token \(.*ui-token\) was empty or damaged, so HQ made a new one and a new link/, saidAll = new RegExp(said.source, 'g')
  // What it must not catch: a good token file is kept byte for byte through a restart, and nothing is said (nobody's link changes at a deploy)
  const good = fs.readFileSync(file); let from = hq.log().length; await hq.restart()
  assert.deepEqual(fs.readFileSync(file), good); assert.doesNotMatch(hq.log().slice(from), said)
  for (const held of ['', '  \n', 'abcde']) {
    await hq.down(); fs.writeFileSync(file, held); from = hq.log().length; await hq.up()
    const fresh = fs.readFileSync(file, 'utf8'), was = held.trim(); assert.match(fresh, /^[A-Za-z0-9_-]{32}$/, JSON.stringify(held))
    assert.equal(hq.log().slice(from).match(saidAll)?.length, 1, `said once:\n${hq.log().slice(from)}`); assert.ok(!hq.log().includes(fresh))
    assert.equal(fs.readFileSync(path.join(home, 'ui-link'), 'utf8'), `${base}/?token=${fresh}\n`)
    for (const [what, headers] of [['nothing', {}], ['"Bearer"', { authorization: 'Bearer' }], ['"Bearer "', { authorization: 'Bearer ' }], ['an empty cookie', { cookie: 'hq=' }],
      ['what the file held', { authorization: `Bearer ${was}` }], ['what it held, as the cookie', { cookie: `hq=${was}` }]] as [string, Record<string, string>][]) {
      assert.equal(await status('/api/state', headers), 401, `${JSON.stringify(held)}: ${what}`)
      assert.equal(await status('/', headers), 200, `${JSON.stringify(held)}: ${what}, the page (Bug 544: it needs no sign-in)`)
      assert.equal(await wsOpens(port, { origin: base, ...headers }), false, `${JSON.stringify(held)}: ${what}, the WebSocket`)
    }
    const empty = await raw(port, { path: '/?token=', headers: { host: me } }); assert.equal(empty.status, 401); assert.equal(empty.headers['set-cookie'], undefined)
    assert.equal(await status(`/?token=${encodeURIComponent(was)}`), 401)
    // The new link opens the page, and the cookie it sets drives it, as always
    const link = await raw(port, { path: `/?token=${fresh}`, headers: { host: me } }); assert.equal(link.status, 302)
    const cookie = String(link.headers['set-cookie']).split(';')[0]!; assert.equal(cookie, `hq=${fresh}`)
    assert.equal(await status('/api/state', { cookie }), 200); assert.equal(await wsOpens(port, { origin: base, cookie }), true)
  }
  // A token HQ can't write (here a folder in its place; a full disk alike): HQ doesn't start, and says why
  await hq.down(); fs.rmSync(file); fs.mkdirSync(file); fs.writeFileSync(path.join(file, 'x'), '')
  await assert.rejects(hq.up(), /HQ can't start: it couldn't save the token that signs you in in \S*ui-token \(/)
  fs.rmSync(file, { recursive: true }); await hq.up(); assert.match(fs.readFileSync(file, 'utf8'), /^[A-Za-z0-9_-]{32}$/)
})
