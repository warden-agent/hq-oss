// Bug 543: the keeper of HQ's hooks port (portkeeper.mjs) and the backend's side of it (keeper.ts). The keeper runs as its own process here, on a port
// the OS picks, in front of a stand-in backend on a Unix socket in a private folder of the test's own.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { liveAgents, nothingLeft, TAKEN } from './portkeeper.mjs'
import { whoIsThere } from './hqhello.mjs'
import { backendSock, KEEPER_CODE, keeperOff, readState, sockProblem } from './keeper.ts'
import { AGENT_CONN_CAP } from './conncap.mjs'

const KEEPER = path.join(import.meta.dirname, 'portkeeper.mjs')
const dir = fs.mkdtempSync(path.join(fs.existsSync('/tmp') ? '/tmp' : os.tmpdir(), 'b543k-')) // short: a socket's path must fit in 104 bytes
fs.chmodSync(dir, 0o700)
const started: ChildProcess[] = []
after(() => { for (const k of started) try { k.kill('SIGKILL') } catch { /* gone */ } fs.rmSync(dir, { recursive: true, force: true }) })

let n = 0
/** A port nobody holds now (the OS picks it). */
const freePort = (): Promise<number> => new Promise((resolve) => {
  const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address() as net.AddressInfo; s.close(() => resolve(port)) })
})
/** Whether a listen on `port` works now: null (it did, and was closed at once), or its error code. */
const tryListen = (port: number, host = '127.0.0.1'): Promise<string | null> => new Promise((resolve) => {
  const s = net.createServer(); s.once('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? String(e))); s.listen(port, host, () => s.close(() => resolve(null)))
})
/** A keeper process on a free port for a backend socket of its own. `exit`: resolves with its exit code. */
async function keeper(o: { port?: number; checkMs?: number; tmuxSock?: string; agents?: string; env?: NodeJS.ProcessEnv } = {}) {
  const k = ++n, port = o.port ?? await freePort(), sock = path.join(dir, `b${k}.sock`), state = path.join(dir, `k${k}.json`)
  const agents = o.agents ?? path.join(dir, `agents${k}`); fs.mkdirSync(agents, { recursive: true })
  const child = spawn(process.execPath, [KEEPER, String(port), sock, state, 'v1', o.tmuxSock ?? path.join(dir, `tmux${k}`), agents, String(o.checkMs ?? 60_000)],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe'], env: { ...process.env, HQ_KEEPER_READY_FD: '3', ...o.env } })
  started.push(child)
  let err = ''; child.stderr!.on('data', (d) => { err += d })
  const exit = new Promise<number | null>((r) => child.once('exit', (c) => r(c)))
  const ready = await Promise.race([new Promise<true>((r) => (child.stdio[3] as NodeJS.ReadableStream).once('data', () => r(true))), exit.then(() => false as const)])
  return { child, port, sock, state, agents, ready, exit, err: () => err }
}
/** A stand-in backend on `sock`: answers each request with its method, path, token header and body length. */
const backend = (sock: string): Promise<http.Server> => new Promise((resolve) => {
  const s = http.createServer((req, res) => {
    let len = 0; req.on('data', (c) => { len += c.length })
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ url: req.url, token: req.headers['x-hq-token'], len, big: 'y'.repeat(300_000) })) })
  })
  s.listen(sock, () => resolve(s))
})

test('Bug 543: the keeper hands each connection to the backend\'s socket, both ways and whole', async () => {
  const k = await keeper(); assert.equal(k.ready, true, k.err())
  const be = await backend(k.sock)
  const body = 'x'.repeat(500_000)
  const r = await fetch(`http://127.0.0.1:${k.port}/hooks`, { method: 'POST', headers: { 'x-hq-token': 't-543' }, body })
  const j = await r.json() as { url: string; token: string; len: number; big: string }
  assert.deepEqual([r.status, j.url, j.token, j.len, j.big.length], [200, '/hooks', 't-543', 500_000, 300_000])
  // a caller that ends its side as soon as it has sent the request still gets the whole answer (half-open)
  const raw = await new Promise<string>((resolve, reject) => {
    const c = net.connect(k.port, '127.0.0.1', () => { c.end('GET /half HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n') }); let got = ''
    c.on('data', (d) => { got += d }); c.on('end', () => resolve(got)); c.on('error', reject)
  })
  assert.match(raw, /^HTTP\/1\.1 200/); assert.ok(raw.includes('"url":"/half"') && raw.includes('y'.repeat(1000)))
  // ::1 too, where localhost may go
  if (await tryListen(0, '::1') !== 'EADDRNOTAVAIL') assert.equal((await fetch(`http://[::1]:${k.port}/v6`)).status, 200)
  // the state file names it, for the backend's next start
  assert.deepEqual(readState(k.state) && { ...readState(k.state)!, started: 0 }, { pid: k.child.pid, port: k.port, sock: k.sock, version: 'v1', started: 0 })
  assert.equal((fs.statSync(k.state).mode & 0o777), 0o600)
  await new Promise((r) => be.close(r))
})

test('Bug 543: with no backend behind it the keeper still holds the port: nobody else can listen there, and a caller sees HQ away and sends nothing', async () => {
  const k = await keeper(); assert.equal(k.ready, true, k.err())
  assert.equal(await tryListen(k.port), 'EADDRINUSE')
  if (await tryListen(0, '::1') !== 'EADDRNOTAVAIL') assert.equal(await tryListen(k.port, '::1'), 'EADDRINUSE')
  await assert.rejects(fetch(`http://127.0.0.1:${k.port}/hooks`, { method: 'POST', body: '{}' })) // dropped, as a port nothing listened on was
  // HQ's own scripts (Bug 491) take the dropped connection as "HQ is away" and wait, as before
  const tokenFile = path.join(dir, 'agents-h', 'a1', 'token'); fs.mkdirSync(path.dirname(tokenFile), { recursive: true })
  fs.writeFileSync(path.join(dir, 'agents-h', 'hello-key'), 'a'.repeat(64)); fs.writeFileSync(tokenFile, 'tok')
  assert.equal(await whoIsThere(`http://127.0.0.1:${k.port}/hooks`, 'hooks', tokenFile, 3000), 'away')
  // and a backend that comes back is reached through the same keeper
  const be = await backend(k.sock)
  assert.equal((await fetch(`http://127.0.0.1:${k.port}/again`)).status, 200)
  await new Promise((r) => be.close(r))
})

test('Bug 543: a keeper whose port is taken ends at once with its own code, and writes no state', async () => {
  const held = net.createServer(); const port = await new Promise<number>((r) => held.listen(0, '127.0.0.1', () => r((held.address() as net.AddressInfo).port)))
  const k = await keeper({ port })
  assert.equal(k.ready, false); assert.equal(await k.exit, TAKEN); assert.match(k.err(), /EADDRINUSE/); assert.equal(fs.existsSync(k.state), false)
  held.close()
})

test('Bug 543: the keeper ends by itself once no backend answers and no agent is left; SIGTERM ends it and takes its state file away', async () => {
  const k = await keeper({ checkMs: 50 }) // no tmux server at its socket: no agent can be left
  assert.equal(k.ready, true, k.err())
  assert.equal(await k.exit, 0); assert.match(k.err(), /no backend and no agent left/); assert.equal(fs.existsSync(k.state), false)
  assert.equal(await tryListen(k.port), null) // the port is free again
  const t = await keeper(); assert.equal(t.ready, true); t.child.kill('SIGTERM'); assert.equal(await t.exit, 0); assert.equal(fs.existsSync(t.state), false)
})

test('Bug 543: what keeps the keeper: a backend that answers, or an agent whose tmux session is there and still holds a token', async () => {
  const agents = path.join(dir, 'agents-live'), sock = path.join(dir, 'live.sock'), noTmux = path.join(dir, 'no-tmux-server')
  for (const [id, token] of [['tpm-1', true], ['eng-2', false], ['eng-3', true]] as const) {
    fs.mkdirSync(path.join(agents, id), { recursive: true }); if (token) fs.writeFileSync(path.join(agents, id, 'token'), 't')
  }
  fs.writeFileSync(path.join(agents, 'hello-key'), 'k')
  // eng-2's token was taken out (it ended), eng-3 has no session any more, a session of the user's own isn't an agent
  assert.deepEqual(liveAgents(['hq-tpm-1', 'hq-eng-2', 'hq-backend', 'work'], agents), ['tpm-1'])
  assert.deepEqual(liveAgents(['hq-eng-2', 'hq-backend'], agents), [])
  assert.deepEqual(liveAgents(['hq-tpm-1'], path.join(dir, 'no-such-folder')), [])
  assert.equal(await nothingLeft(sock, noTmux, agents), true) // no backend, no tmux server
  const be = await backend(sock); assert.equal(await nothingLeft(sock, noTmux, agents), false); await new Promise((r) => be.close(r))
})

test('Bug 543: the backend\'s socket is short, one per HQ home, in the tmux folder; one in a folder others can reach, or too long, is refused', () => {
  const a = backendSock('/tmp/tmux-501/default', '/Users/x/.hq'), b = backendSock('/tmp/tmux-501/default', '/Users/x/other-hq')
  assert.equal(path.dirname(a), '/tmp/tmux-501'); assert.notEqual(a, b); assert.match(path.basename(a), /^hq-hooks-[0-9a-f]{8}\.sock$/)
  const own = fs.mkdtempSync(path.join(dir, 'p-')); fs.chmodSync(own, 0o700)
  assert.equal(sockProblem(path.join(own, 'h.sock')), null)
  fs.chmodSync(own, 0o755); assert.match(sockProblem(path.join(own, 'h.sock')) ?? '', /isn't a folder of this user's alone/)
  fs.chmodSync(own, 0o700); assert.match(sockProblem(path.join(own, 'h.sock'), (process.getuid?.() ?? 0) + 1) ?? '', /isn't a folder of this user's alone/)
  fs.writeFileSync(path.join(own, 'f.sock'), ''); assert.match(sockProblem(path.join(own, 'f.sock')) ?? '', /isn't a socket/)
  assert.match(sockProblem(path.join(own, 'x'.repeat(120))) ?? '', /longer than 103 bytes/)
  assert.match(sockProblem(path.join(dir, 'missing', 'h.sock')) ?? '', /doesn't exist/)
  const link = path.join(dir, 'link'); fs.symlinkSync(own, link); assert.match(sockProblem(path.join(link, 'h.sock')) ?? '', /isn't a folder/)
})

test('Bug 543: HQ_HOOKS_KEEPER=off turns the keeper off; anything else leaves it on', () => {
  for (const v of ['off', 'OFF', '0', 'no', 'false']) assert.equal(keeperOff({ HQ_HOOKS_KEEPER: v }), true, v)
  for (const v of [undefined, '', 'on', '1', 'yes']) assert.equal(keeperOff({ HQ_HOOKS_KEEPER: v }), false, String(v))
})

/** Bug 590: a stand-in backend that holds each request for its `?ms=` and counts the connections handed to it, and the most at once. */
async function holdingBackend(sock: string) {
  let conns = 0, open = 0, most = 0, requests = 0
  const s = http.createServer((req, res) => {
    requests++; req.resume()
    const ms = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('ms') ?? 0)
    setTimeout(() => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`ok ${req.url}`) }, ms)
  })
  s.on('connection', (c) => { conns++; open++; most = Math.max(most, open); c.once('close', () => { open-- }) })
  await new Promise<void>((r) => s.listen(sock, r))
  return { s, conns: () => conns, open: () => open, most: () => most, requests: () => requests,
    close: () => new Promise((r) => { s.closeAllConnections(); s.close(r) }) }
}
/** A raw connection to the keeper (127.0.0.1, or `host`), once it is made; `said()`: what came back, `closed`: when it closed. */
async function rawConn(port: number, host = '127.0.0.1', allowHalfOpen = false) {
  const c = net.connect({ port, host, allowHalfOpen }); let said = ''
  c.on('data', (d) => { said += d }); c.on('error', () => {})
  const closed = new Promise<void>((r) => c.once('close', () => r()))
  await new Promise<void>((r) => c.once('connect', () => r()))
  return { c, said: () => said, closed }
}
const waitUntil = async (what: string, ok: () => boolean | Promise<boolean>, ms = 10_000) => {
  for (const end = Date.now() + ms; !(await ok());) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 20)) }
}
const words = (cap: number) => `HQ's hooks port refuses more than ${cap} connections at once; this one was closed. Try again shortly.\n`
/** The keeper frees a connection's place once its own side has seen it close, which on a busy machine comes just after the caller's (GitHub's Linux
 *  runners, 2026-12-08 and 2026-12-09). A step that needs a place a connection has just left is tried again while the keeper refuses it for its cap. */
const REFUSED = Symbol('refused for the cap')
async function whenFree<T>(what: string, attempt: () => Promise<T | typeof REFUSED>): Promise<T> {
  for (const end = Date.now() + 10_000; ;) {
    const r = await attempt(); if (r !== REFUSED) return r
    if (Date.now() > end) throw new Error(`timed out waiting for a place for ${what}`); await new Promise((res) => setTimeout(res, 20))
  }
}
/** A fetch through the keeper, or REFUSED when it was refused for the cap, in the cap's own words (a 503 for anything else fails). */
const capped = async (cap: number, url: string, init?: RequestInit) => {
  const r = await fetch(url, init); if (r.status !== 503) return r
  assert.equal(await r.text(), words(cap)); return REFUSED
}
const hasV6 = async () => await tryListen(0, '::1') === null

test('Bug 590: past its cap the keeper answers 503 in plain words and hands the backend nothing; 127.0.0.1 and ::1 count together; then all is as before', async () => {
  const k = await keeper({ env: { HQ_KEEPER_CONN_CAP: '4' } }); assert.equal(k.ready, true, k.err())
  const be = await holdingBackend(k.sock)
  try {
    const v6 = await hasV6(), held = [await rawConn(k.port), await rawConn(k.port), await rawConn(k.port), await rawConn(k.port, v6 ? '::1' : '127.0.0.1')]
    await waitUntil('four connections handed to the backend', () => be.open() === 4)
    const r = await fetch(`http://127.0.0.1:${k.port}/hooks`, { method: 'POST', body: '{}' })
    assert.equal(r.status, 503); assert.equal(await r.text(), words(4))
    if (v6) assert.equal((await fetch(`http://[::1]:${k.port}/hooks`)).status, 503) // the other address shares the cap
    assert.equal(be.conns(), 4, 'a refused connection never reached the backend'); assert.equal(be.requests(), 0)
    held[0]!.c.destroy(); await held[0]!.closed
    await waitUntil('a place again', async () => (await fetch(`http://127.0.0.1:${k.port}/again`)).status === 200)
    for (const h of held) h.c.destroy()
  } finally { await be.close() }
})

test('Bug 590: the keeper closes a connection that sends nothing, and one the backend has closed that its caller keeps open; a held request is never cut', async () => {
  const k = await keeper({ env: { HQ_KEEPER_CONN_CAP: '1', HQ_KEEPER_IDLE_MS: '300', HQ_KEEPER_HALF_OPEN_MS: '300' } }); assert.equal(k.ready, true, k.err())
  const be = await holdingBackend(k.sock)
  try {
    // Sends nothing: told so and closed, and its place is free again
    const idle = await rawConn(k.port); await idle.closed
    assert.match(idle.said(), /^HTTP\/1\.1 408 Request Timeout\r\n/); assert.ok(idle.said().endsWith('\r\n\r\nHQ closes a connection that sends nothing.\n'), idle.said())
    // Held by the backend longer than the idle limit, as a waiting permission or `next` is: answered whole
    const close = { headers: { connection: 'close' } } // cap 1: a kept-alive connection would hold the only place
    const next = await whenFree('/next', () => capped(1, `http://127.0.0.1:${k.port}/next?ms=800`, close))
    assert.equal(await next.text(), 'ok /next?ms=800')
    // A caller that reads its answer and never closes its side: the backend has closed, so the keeper closes it in full and frees its place
    const half = await whenFree('the caller that keeps its side open', async () => {
      const h = await rawConn(k.port, '127.0.0.1', true)
      h.c.write('GET /x HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
      await waitUntil('the answer', () => h.said().includes('ok /x') || h.said().endsWith(`\r\n\r\n${words(1)}`))
      if (h.said().includes('ok /x')) return h
      assert.match(h.said(), /^HTTP\/1\.1 503 Service Unavailable\r\n/); h.c.destroy(); return REFUSED
    })
    await waitUntil('its place free again', async () => (await fetch(`http://127.0.0.1:${k.port}/after`, close)).status === 200)
    half.c.destroy()
  } finally { await be.close() }
})

test('Bug 590: at a busy HQ\'s load the keeper drops nothing: 300 requests held at once (waiting `next`s, permissions, hooks) are all answered', async () => {
  const k = await keeper(); assert.equal(k.ready, true, k.err())
  const be = await holdingBackend(k.sock)
  try {
    assert.ok(AGENT_CONN_CAP >= 300, 'far above a busy HQ'); const errs: string[] = []
    const one = (i: number) => new Promise<number>((resolve) => {
      const q = http.request(`http://127.0.0.1:${k.port}/mod/next?ms=3000&i=${i}`, { agent: false }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)) })
      q.on('error', (e: NodeJS.ErrnoException) => { errs.push(e.code ?? String(e)); resolve(-1) }); q.end()
    })
    // 50 at a time, each lot once the backend has it: agents act on their own, never 300 in one instant (that many connects at once overflow the
    // listen queues, 128 on a Mac, with or without a cap)
    const all: Promise<number>[] = []
    for (let lot = 0; lot < 6; lot++) {
      for (let i = 0; i < 50; i++) all.push(one(lot * 50 + i))
      await waitUntil(`lot ${lot + 1} at the backend`, () => be.requests() >= (lot + 1) * 50 || errs.length > 0)
    }
    const codes = await Promise.all(all)
    assert.deepEqual([...new Set(codes)], [200], JSON.stringify(codes.reduce((m: Record<number, number>, c) => ({ ...m, [c]: (m[c] ?? 0) + 1 }), {})) + errs.slice(0, 3).join() + k.err())
    assert.equal(be.requests(), 300)
    assert.ok(be.most() >= 290, `${be.most()} held at once`) // they really were at the backend together
  } finally { await be.close() }
})

test('Bug 590: across a backend restart the keeper\'s places come free: requests in flight are dropped as before, and the next ones go through', async () => {
  const k = await keeper({ env: { HQ_KEEPER_CONN_CAP: '2', HQ_KEEPER_HALF_OPEN_MS: '300' } }); assert.equal(k.ready, true, k.err())
  let be = await holdingBackend(k.sock)
  const inFlight = [1, 2].map(() => fetch(`http://127.0.0.1:${k.port}/hold?ms=30000`).then((r) => r.status, () => 'dropped'))
  await waitUntil('both at the backend', () => be.requests() === 2)
  await be.close() // the backend goes down mid-request
  assert.deepEqual(await Promise.all(inFlight), ['dropped', 'dropped'])
  be = await holdingBackend(k.sock)
  try {
    const back = () => whenFree('/back', () => capped(2, `http://127.0.0.1:${k.port}/back`)).then((r) => r.status)
    assert.deepEqual(await Promise.all([back(), back()]), [200, 200])
  } finally { await be.close() }
})

test('Bug 590: the keeper\'s version counts the cap it imports, so a backend with a new cap starts a new keeper', () => {
  assert.deepEqual(KEEPER_CODE.map((f) => path.basename(f)), ['portkeeper.mjs', 'conncap.mjs'])
  assert.match(fs.readFileSync(KEEPER, 'utf8'), /from '\.\/conncap\.mjs'/)
})
