// Bug 507: what HQ's servers read of a request before and around the token check (reqguard.ts). Nothing a stranger sends may throw out of a
// handler, leave a connection open or reach the user's notices; no body is read to its end once it is over the limit or refused.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { DISCARD, TIMEOUTS, TooLarge, clampInt, cookieValue, guardedServer, readJson, requestUrl, trust } from './reqguard.ts'

const ends: (() => void)[] = []
after(() => { for (const f of ends) f() })

test('requestUrl: a plain path parses; anything else is null, never a throw', () => {
  const base = 'http://127.0.0.1:1'
  for (const [t, path, search] of [['/', '/', ''], ['/api/state?limit=5', '/api/state', '?limit=5'], ['/assets//x.js', '/assets//x.js', ''], ['/%E0%A4%A', '/%E0%A4%A', ''],
    ['/api/hello?n=%zz', '/api/hello', '?n=%zz'], ['/a/../api/state', '/api/state', '']] as const) {
    const u = requestUrl(t, base); assert.equal(u?.pathname, path, t); assert.equal(u?.search, search, t); assert.equal(u?.host, '127.0.0.1:1', t)
  }
  assert.equal(requestUrl(undefined, base)?.pathname, '/')
  for (const t of ['//[', '//evil.test/api/state', '/\\evil.test/x', 'http://evil.test/api/state', '*', '', 'api/state', '//x:x/']) assert.equal(requestUrl(t, base), null, t)
})

test('cookieValue: the named cookie, decoded; a broken escape or none is null', () => {
  assert.equal(cookieValue('hq=abc', 'hq'), 'abc')
  assert.equal(cookieValue('a=1; hq=a%2Fb%3D; b=2', 'hq'), 'a/b=')
  assert.equal(cookieValue('xhq=1; hq=2', 'hq'), '2') // not the end of another cookie's name
  assert.equal(cookieValue('hq=%E0%A4%A', 'hq'), null)
  assert.equal(cookieValue('hq=%', 'hq'), null)
  assert.equal(cookieValue(undefined, 'hq'), null)
  assert.equal(cookieValue('other=1', 'hq'), null)
  assert.equal(cookieValue(Array.from({ length: 100 }, (_, i) => `c${i}=${i}`).join('; ') + '; hq=t', 'hq'), 't')
})

test('clampInt: a missing or non-number value is the fallback; others are whole and within the range', () => {
  const c = (v: string | null) => clampInt(v, 200, 1, 5000)
  assert.equal(c(null), 200); assert.equal(c(''), 200); assert.equal(c('abc'), 200); assert.equal(c('NaN'), 200); assert.equal(c('Infinity'), 200)
  assert.equal(c('-1'), 1); assert.equal(c('0'), 1); assert.equal(c('1e9'), 5000); assert.equal(c('2.7'), 2); assert.equal(c('300'), 300); assert.equal(c(' 40 '), 40)
  assert.equal(clampInt('-5', 15000, 0, 25000), 0)
})

/** A guarded server on a port the OS picks. */
async function serve(handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> | void) {
  const errors: unknown[] = [], srv = guardedServer('test', handler, (e) => errors.push(e))
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', () => ok())); ends.push(() => srv.close())
  const sockets: net.Socket[] = []; srv.on('connection', (s) => sockets.push(s))
  return { port: (srv.address() as net.AddressInfo).port, errors, srv, sockets }
}
/** Writes `head`, then `bytes` of body in 64 KB pieces (as fast as HQ reads them), and waits up to `ms` for HQ to close. */
function send(port: number, head: string, bytes = 0, ms = 5000) {
  return new Promise<{ status: string; closed: boolean; sent: number }>((done) => {
    const s = net.connect(port, '127.0.0.1'); let got = '', sent = 0, closed = false
    const timer = setTimeout(() => { s.destroy(); finish() }, ms)
    const finish = () => { clearTimeout(timer); done({ status: /^HTTP\/1\.1 (\d+)/.exec(got)?.[1] ?? 'none', closed, sent }) }
    s.on('data', (c) => { got += c.toString('latin1') }); s.on('error', () => {}); s.on('close', () => { closed = true; finish() })
    s.write(head)
    const piece = Buffer.alloc(64 * 1024, 'x')
    const pump = () => { while (!closed && sent < bytes) { sent += piece.length; if (!s.write(piece)) return void s.once('drain', pump) } }
    pump()
  })
}
const post = (len: number, extra = '') => `POST /x HTTP/1.1\r\nhost: h\r\ncontent-type: application/json\r\ncontent-length: ${len}\r\n${extra}\r\n`

test('the servers get HQ\'s time limits for a request\'s headers and whole request', async () => {
  const { srv } = await serve((_req, res) => { res.end() })
  assert.equal(srv.headersTimeout, TIMEOUTS.headersMs); assert.equal(srv.requestTimeout, TIMEOUTS.requestMs)
  assert.ok(TIMEOUTS.headersMs < 60_000 && TIMEOUTS.requestMs < 300_000) // tighter than Node's own
})

test('a throw is answered and closed: a stranger\'s goes to no one, a token holder\'s is reported', async () => {
  const { port, errors } = await serve((req) => { if (req.headers['x-ok']) trust(req); throw new Error('boom') })
  const stranger = await send(port, 'GET /x HTTP/1.1\r\nhost: h\r\n\r\n')
  assert.equal(stranger.status, '500'); assert.equal(stranger.closed, true); assert.equal(errors.length, 0)
  const holder = await send(port, 'GET /x HTTP/1.1\r\nhost: h\r\nx-ok: 1\r\n\r\n')
  assert.equal(holder.status, '500'); assert.equal(holder.closed, true); assert.equal(errors.length, 1)
  // an async throw too, and the server still answers after
  const { port: p2 } = await serve(async (req, res) => { if (req.url === '/bad') { await Promise.resolve(); throw new Error('later') } res.end('fine') })
  assert.equal((await send(p2, 'GET /bad HTTP/1.1\r\nhost: h\r\n\r\n')).status, '500')
  assert.equal(await (await fetch(`http://127.0.0.1:${p2}/`)).text(), 'fine')
})

test('a body over the limit: 413 at once, read no further than the limit and DISCARD, then closed', async () => {
  let read = 0
  const { port } = await serve(async (req, res) => {
    req.on('data', (c: Buffer) => { read += c.length })
    try { await readJson(req, 1024 * 1024) } catch (e) { assert.ok(e instanceof TooLarge); res.writeHead(413); res.end(); return }
    res.end('read')
  })
  // announced: refused before anything is read
  const big = await send(port, post(64 * 1024 * 1024), 64 * 1024 * 1024)
  assert.equal(big.status, '413'); assert.equal(big.closed, true)
  assert.ok(big.sent < 32 * 1024 * 1024, `the client wrote ${big.sent} bytes before HQ closed`)
  assert.ok(read <= 1024 * 1024 + DISCARD.bytes + 256 * 1024, `HQ read ${read} bytes`)
  // not announced (chunked): stopped as it passes the limit
  read = 0
  const chunked = await new Promise<{ status: string; closed: boolean }>((done) => {
    const s = net.connect(port, '127.0.0.1'); let got = '', closed = false
    s.on('data', (c) => { got += c }); s.on('error', () => {}); s.on('close', () => { closed = true; done({ status: /^HTTP\/1\.1 (\d+)/.exec(got)?.[1] ?? 'none', closed }) })
    s.write('POST /x HTTP/1.1\r\nhost: h\r\ntransfer-encoding: chunked\r\n\r\n')
    const piece = `10000\r\n${'x'.repeat(0x10000)}\r\n`; let n = 0
    const pump = () => { while (!closed && n++ < 1024) { if (!s.write(piece)) return void s.once('drain', pump) } }
    pump()
  })
  assert.equal(chunked.status, '413'); assert.equal(chunked.closed, true)
  assert.ok(read <= 1024 * 1024 + DISCARD.bytes + 256 * 1024, `HQ read ${read} bytes`)
  // fetch, a little over the limit, still reads the 413 (the drop lets it finish sending)
  for (let i = 0; i < 5; i++) assert.equal((await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: 'x'.repeat(1024 * 1024 + 10) })).status, 413)
  // NOT refused: a body at the limit
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: JSON.stringify('x'.repeat(1024 * 1024 - 2)) })).text(), 'read')
})

test('an answer before the body is read (a bad token) drops at most DISCARD of it, and a body that never ends is cut off', async () => {
  let read = 0
  const { port } = await serve((req, res) => { req.on('data', (c: Buffer) => { read += c.length }); req.pause(); res.writeHead(403); res.end() })
  const r = await send(port, post(64 * 1024 * 1024), 64 * 1024 * 1024)
  assert.equal(r.status, '403'); assert.equal(r.closed, true); assert.ok(read <= DISCARD.bytes + 256 * 1024, `HQ read ${read} bytes`)
  const was = DISCARD.ms; DISCARD.ms = 300
  try {
    const t0 = Date.now(), slow = await send(port, post(1000) + 'ab', 0, 5000)
    assert.equal(slow.status, '403'); assert.equal(slow.closed, true); assert.ok(Date.now() - t0 < 3000)
  } finally { DISCARD.ms = was }
  // NOT cut off: a refused request with a small body keeps its connection for the next request
  const agent = new http.Agent({ keepAlive: true }); ends.push(() => agent.destroy())
  const one = () => new Promise<number>((ok) => { const q = http.request({ port, method: 'POST', agent, headers: { 'content-length': 2 } }, (res) => { res.resume(); res.on('end', () => ok(res.statusCode!)) }); q.end('{}') })
  assert.equal(await one(), 403); assert.equal(await one(), 403)
})

test('a dropped body that ends within DISCARD leaves the connection to the next request, which is not counted against it', async () => {
  const { port, sockets } = await serve(async (req, res) => {
    if (req.url === '/refuse') { res.writeHead(403); res.end(); return }
    const b = await readJson(req, 16 * 1024 * 1024) as string; res.end(String(b.length))
  })
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 }); ends.push(() => agent.destroy())
  // `late`: the body is sent once HQ has answered (so all of it comes after the answer)
  const ask = (path: string, body: string, late: boolean) => new Promise<{ code: number; text: string }>((ok, no) => {
    const q = http.request({ port, path, method: 'POST', agent, headers: { 'content-length': Buffer.byteLength(body) } }, (res) => {
      if (late) q.end(body)
      let text = ''; res.on('data', (c) => { text += c }); res.on('end', () => ok({ code: res.statusCode!, text }))
    })
    q.on('error', no); if (late) q.flushHeaders(); else q.end(body)
  })
  assert.equal((await ask('/refuse', 'x'.repeat(1024 * 1024), true)).code, 403)
  const big = JSON.stringify('y'.repeat(6 * 1024 * 1024))
  assert.deepEqual(await ask('/read', big, false), { code: 200, text: String(6 * 1024 * 1024) })
  assert.equal(sockets.length, 1) // the same connection both times
})
