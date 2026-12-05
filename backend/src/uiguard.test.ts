// Bug 490: the UI server's Host, Origin and cookie rules (uiguard.ts). Bug 522: the hooks' and tools' servers' rule (agentRefusal). The real servers are
// checked in e2e/hardening.test.ts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { refusal, hostOk, devPort, agentRefusal, sdkHostCheck, PAGE_HEADER } from './uiguard.ts'

const P = 4780, me = `127.0.0.1:${P}`
const ask = (headers: Record<string, string>, method = 'GET') => ({ method, headers: { host: me, ...headers } })
const json = { 'content-type': 'application/json', [PAGE_HEADER]: '1' }

test('Host: this server by either name; anything else, or none, is refused', () => {
  for (const h of [me, `localhost:${P}`, `LOCALHOST:${P}`]) assert.equal(hostOk(h, P, null), true, h)
  for (const h of [undefined, '', 'evil.test', `evil.test:${P}`, '127.0.0.1', `127.0.0.1:${P + 1}`, '127.0.0.1:5173', `[::1]:${P}`]) assert.equal(hostOk(h, P, null), false, String(h))
  assert.equal(refusal({ method: 'GET', headers: { host: `evil.test:${P}` } }, P, 'api', true, null), 'bad host') // a token doesn't excuse it
})

test('Origin: HQ\'s own page only; :5173 only with the dev flag', () => {
  for (const o of [`http://127.0.0.1:${P}`, `http://localhost:${P}`]) assert.equal(refusal(ask({ origin: o }), P, 'api', false, null), null, o)
  for (const o of ['http://127.0.0.1:5173', 'http://localhost:5173', 'http://127.0.0.1:3090', 'http://localhost:15400', 'null', 'http://evil.test', `https://127.0.0.1:${P}`])
    for (const kind of ['page', 'api', 'ws'] as const) {
      assert.equal(refusal(ask({ origin: o }), P, kind, false, null), 'bad origin', `${o} ${kind}`)
      assert.equal(refusal(ask({ origin: o }), P, kind, true, null), 'bad origin', `${o} ${kind} with the token`)
    }
  // dev (HQ_DEV_UI=1): Vite's proxy keeps its own Host and the page's Origin
  const vite = { host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173' }
  assert.equal(refusal({ method: 'POST', headers: { ...vite, ...json } }, P, 'api', false, 5173), null)
  assert.equal(refusal({ method: 'GET', headers: vite }, P, 'ws', false, 5173), null)
  assert.equal(refusal({ method: 'GET', headers: vite }, P, 'ws', false, null), 'bad host')
  assert.equal(refusal(ask({ origin: 'http://127.0.0.1:3090' }), P, 'ws', false, 5173), 'bad origin') // the flag trusts 5173 only
})

test('cookie only: a change needs application/json and the page\'s header; a WebSocket needs an Origin', () => {
  const page = { origin: `http://${me}` }
  assert.equal(refusal(ask({ ...page, ...json }, 'POST'), P, 'api', false, null), null) // what the page sends
  assert.equal(refusal(ask({ ...page, 'content-type': 'application/json; charset=utf-8', [PAGE_HEADER]: '1' }, 'POST'), P, 'api', false, null), null)
  assert.match(refusal(ask({ ...page, 'content-type': 'text/plain', [PAGE_HEADER]: '1' }, 'POST'), P, 'api', false, null) ?? '', /application\/json/)
  assert.match(refusal(ask({ ...page, 'content-type': 'application/x-www-form-urlencoded' }, 'POST'), P, 'api', false, null) ?? '', /application\/json/)
  assert.match(refusal(ask({ 'content-type': 'application/json' }, 'POST'), P, 'api', false, null) ?? '', new RegExp(PAGE_HEADER))
  assert.match(refusal(ask({ 'content-type': 'application/json', [PAGE_HEADER]: '0' }, 'PUT'), P, 'api', false, null) ?? '', new RegExp(PAGE_HEADER))
  // reads stay as they were: the page's own GET carries no Origin
  assert.equal(refusal(ask({}), P, 'api', false, null), null)
  assert.equal(refusal(ask({}, 'HEAD'), P, 'api', false, null), null)
  assert.equal(refusal(ask({}), P, 'page', false, null), null)
  assert.equal(refusal(ask({}), P, 'ws', false, null), 'no origin')
  assert.equal(refusal(ask(page), P, 'ws', false, null), null)
})

test('NOT caught: whoever sends the token (harness, test tools, curl) needs no Origin, content type or page header', () => {
  assert.equal(refusal(ask({}, 'POST'), P, 'api', true, null), null) // curl -X POST with no body
  assert.equal(refusal(ask({ 'content-type': 'application/x-www-form-urlencoded' }, 'POST'), P, 'api', true, null), null) // curl -d
  assert.equal(refusal(ask({ 'content-type': 'application/json', origin: `http://${me}` }, 'POST'), P, 'api', true, null), null) // isohq.sh api
  assert.equal(refusal(ask({}), P, 'ws', true, null), null) // the e2e tabs (ws with Authorization)
})

test('the page sends the header on every API call (frontend/src/api.ts)', () => {
  const src = fs.readFileSync(new URL('../../frontend/src/api.ts', import.meta.url), 'utf8')
  assert.match(src, new RegExp(`fetch\\(\`/api/\\$\\{path\\}\`, \\{[^\\n]*'${PAGE_HEADER}': '1'`))
  // every other fetch of /api/ in the page is a GET (it needs no header)
  for (const f of fs.readdirSync(new URL('../../frontend/src/', import.meta.url)).filter((n) => /\.tsx?$/.test(n))) {
    const text = fs.readFileSync(new URL(`../../frontend/src/${f}`, import.meta.url), 'utf8')
    for (const m of text.matchAll(/fetch\((['`])\/api\/[^\n]*/g)) if (f !== 'api.ts') assert.doesNotMatch(m[0], /method:/, `${f}: ${m[0]}`)
  }
})

test('the dev flag: 1 is Vite\'s 5173, a number is the port Vite picked, anything else trusts nothing more', () => {
  assert.equal(devPort('1'), 5173); assert.equal(devPort('5174'), 5174)
  for (const v of [undefined, '', '0x10', 'yes', 'true', '5173 ', '123456', '99999', '0']) assert.equal(devPort(v), null, String(v))
  assert.equal(refusal({ method: 'GET', headers: { host: '127.0.0.1:5174', origin: 'http://127.0.0.1:5174' } }, P, 'ws', false, 5174), null)
  assert.equal(refusal({ method: 'GET', headers: { host: '127.0.0.1:5174', origin: 'http://127.0.0.1:5174' } }, P, 'ws', false, 5173), 'bad host')
})

// Bug 522: the headers each real caller of the hooks and tools servers sent to a stand-in on their port (2026-12-03), less the token
const H = 4781, at = `127.0.0.1:${H}`
const CALLERS: [string, Record<string, string>][] = [
  ['Claude Code 2.1.322\'s http hook (axios)', { accept: 'application/json, text/plain, */*', 'content-type': 'application/json', 'x-hq-token': 't', 'user-agent': 'axios/1.15.2',
    'accept-encoding': 'gzip, compress, deflate, br', host: at, connection: 'keep-alive' }],
  ['the mod in Claude Code 2.1.322 ($.http.fetch)', { 'x-hq-token': 't', connection: 'keep-alive', 'user-agent': 'Bun/1.4.4', accept: '*/*', host: at, 'accept-encoding': 'gzip, deflate, br, zstd' }],
  ['the mod\'s hello', { connection: 'keep-alive', 'user-agent': 'Bun/1.4.4', accept: '*/*', host: at }],
  ['agents\' scripts (Node http: hookwait, turnwait, the tools relay, hqhello)', { 'content-type': 'application/json', host: at, connection: 'close' }],
  ['tmux\'s hook and the SessionStart hook (curl)', { host: at, 'user-agent': 'curl/8.7.1', accept: '*/*' }],
  ['the e2e harness and test tools (Node fetch, the MCP SDK\'s client)', { host: at, 'sec-fetch-mode': 'cors', 'user-agent': 'node', accept: '*/*' }],
  ['a hook through a company proxy (it names the same host)', { host: at, via: '1.1 proxy', 'user-agent': 'axios/1.15.2' }],
  ['a caller that says localhost', { host: `localhost:${H}` }],
]

test('Bug 522: NOT caught on the hooks and tools servers: every real caller\'s headers, GET and POST', () => {
  for (const [who, headers] of CALLERS) for (const method of ['GET', 'POST']) assert.equal(agentRefusal({ method, headers }, H), null, `${who} ${method}`)
})

test('Bug 522: refused on the hooks and tools servers: another host\'s name, no Host, and any request a web page made', () => {
  for (const host of [undefined, '', `rebound.test:${H}`, 'rebound.test', '127.0.0.1', `127.0.0.1:${H + 1}`, '127.0.0.1:4780', `[::1]:${H}`, `127.0.0.1.nip.io:${H}`])
    assert.equal(agentRefusal({ method: 'POST', headers: host === undefined ? {} : { host } }, H), 'bad host', String(host))
  // a page: an Origin, even HQ's own page's (it never calls these servers) or 'null' (a sandboxed frame); a Sec-Fetch-Site with none (an <img>, a link)
  for (const extra of [{ origin: 'http://127.0.0.1:4780' }, { origin: `http://${at}` }, { origin: 'null' }, { origin: 'http://rebound.test' },
    { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-site': 'none' }])
    for (const method of ['GET', 'POST']) assert.equal(agentRefusal({ method, headers: { host: at, ...extra } }, H), 'not for web pages', `${JSON.stringify(extra)} ${method}`)
  // the Host rule comes first: a rebinding page is refused for its host
  assert.equal(agentRefusal({ headers: { host: `rebound.test:${H}`, origin: `http://rebound.test:${H}` } }, H), 'bad host')
})

test('Bug 522: the MCP SDK\'s Host check, as the tools server sets it, refuses another host\'s name and takes HQ\'s', async () => {
  const srv = http.createServer((req, res) => {
    const port = (srv.address() as { port: number }).port, server = new McpServer({ name: 't', version: '1' })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, ...sdkHostCheck(port) })
    res.on('close', () => { void transport.close(); void server.close() })
    void server.connect(transport).then(() => transport.handleRequest(req, res))
  })
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok))
  const port = (srv.address() as { port: number }).port
  const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'b522', version: '1' } } })
  const ask = (host: string) => new Promise<number>((ok, no) => {
    const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp', agent: false,
      headers: { host, 'content-type': 'application/json', accept: 'application/json, text/event-stream' } }, (res) => { res.resume(); ok(res.statusCode!) })
    r.on('error', no); r.end(init)
  })
  try {
    assert.equal(await ask(`rebound.test:${port}`), 403)
    assert.equal(await ask(`127.0.0.1:${port + 1}`), 403)
    assert.equal(await ask(`127.0.0.1:${port}`), 200)
    assert.equal(await ask(`localhost:${port}`), 200)
  } finally { srv.close() }
})
