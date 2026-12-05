// Bug 551: calls to the UI tester's host (hostcall.mjs) send the run's control token only to a server that proved it is the run's host, and only on the
// connection the proof came on. Servers here stand in for the host and for an app that took its port; uitester.test.ts does it with the real host and sandbox.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import type net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { callHost, hostProof, readControl, NONCE } from './hostcall.mjs'
import { proofOf } from './hqhello.mjs'

const TOKEN = 'ab'.repeat(32), control = { name: 'x-hq-control', value: TOKEN }
type Seen = { method: string; url: string; token: string | null; sock: net.Socket }
/** A server on a free port: `prove` answers /hello as it is given, everything else `{ ok: true }`. Every request is written down. */
async function serve(prove: (nonce: string, res: http.ServerResponse) => void) {
  const seen: Seen[] = []
  const srv = http.createServer((req, res) => {
    seen.push({ method: req.method!, url: req.url!, token: (req.headers['x-hq-control'] as string) ?? null, sock: req.socket })
    req.resume(); req.on('end', () => {
      const u = new URL(req.url!, 'http://h'); if (u.pathname === '/hello') return prove(u.searchParams.get('n') ?? '', res)
      res.setHeader('content-type', 'application/json'); res.end('{"ok":true}')
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  return { port: (srv.address() as net.AddressInfo).port, seen, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r) }) }
}
const answer = (res: http.ServerResponse, o: unknown, status = 200, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(o))
}

test('Bug 551: the host proves itself, and the call with the token goes on the connection the proof came on', async () => {
  const s = await serve((n, res) => answer(res, { proof: hostProof(TOKEN, n) }))
  try {
    const r = await callHost(s.port, 'pre', '{"tool_name":"x"}', control)
    assert.deepEqual(r, { status: 200, text: '{"ok":true}' })
    assert.equal(s.seen.length, 2); assert.match(s.seen[0]!.url, /^\/hello\?n=[0-9a-f]{32}$/); assert.equal(s.seen[0]!.token, null, 'the hello carries no token')
    assert.equal(s.seen[1]!.url, '/pre'); assert.equal(s.seen[1]!.token, TOKEN); assert.equal(s.seen[1]!.sock, s.seen[0]!.sock, 'one connection')
    // The proof is the host's own: hello.ts's roles prove nothing here, nor does a proof made with another run's token
    assert.notEqual(hostProof(TOKEN, 'a'.repeat(32)), proofOf(TOKEN, 'hooks', 'a'.repeat(32))); assert.ok(NONCE.test(s.seen[0]!.url.slice(9)))
  } finally { await s.close() }
})

test('Bug 551: what isn\'t the run\'s host never gets the token: no proof, a wrong one, another run\'s, an error, no answer at all', async () => {
  const fakes: [string, (n: string, res: http.ServerResponse) => void][] = [
    ['an app answering every call', (_n, res) => answer(res, { ok: true })],
    ['a made-up proof', (_n, res) => answer(res, { proof: 'f'.repeat(64) })],
    ['another run\'s token', (n, res) => answer(res, { proof: hostProof('cd'.repeat(32), n) })],
    ['HQ\'s own hello under the token', (n, res) => answer(res, { proof: proofOf(TOKEN, 'hooks', n) })],
    ['the right proof with a 404', (n, res) => answer(res, { proof: hostProof(TOKEN, n) }, 404)],
    ['not JSON', (_n, res) => { res.end('proof') }],
  ]
  for (const [what, prove] of fakes) {
    const s = await serve(prove)
    try {
      const r = await callHost(s.port, 'finish', '{"id":"s-01"}', control)
      assert.ok('refused' in r && /isn't HQ's host for this run/.test(r.refused), `${what}: ${JSON.stringify(r)}`)
      assert.deepEqual(s.seen.map((x) => x.method), ['GET'], what); assert.ok(s.seen.every((x) => x.token === null), what)
    } finally { await s.close() }
  }
  // Nothing listening, and a server that never answers: refused within the time limit
  const s = await serve(() => {}); const port = s.port; await s.close()
  const gone = await callHost(port, 'pre', '{}', control, 2000); assert.ok('refused' in gone && /didn't answer/.test(gone.refused), JSON.stringify(gone))
  const mute = await serve(() => {}), t0 = Date.now()
  try {
    const r = await callHost(mute.port, 'pre', '{}', control, 800); assert.ok('refused' in r && /didn't answer/.test(r.refused), JSON.stringify(r))
    assert.ok(Date.now() - t0 < 5000); assert.ok(mute.seen.every((x) => x.token === null))
  } finally { await mute.close() }
})

test('Bug 551: a proof on a connection that then closes is no proof for the next one: the token isn\'t sent on a new connection', async () => {
  // The right proof, then the connection closed: whoever answers a new connection on that port may no longer be the one that proved itself
  const s = await serve((n, res) => answer(res, { proof: hostProof(TOKEN, n) }, 200, { connection: 'close' }))
  try {
    const r = await callHost(s.port, 'close', '{}', control, 5000)
    assert.ok('refused' in r && /didn't answer/.test(r.refused), JSON.stringify(r))
    assert.deepEqual(s.seen.map((x) => [x.method, x.token]), [['GET', null]])
  } finally { await s.close() }
})

test('Bug 551: no token, a bad one or an unreadable file: no call at all', async () => {
  const s = await serve((n, res) => answer(res, { proof: hostProof(TOKEN, n) }))
  try {
    for (const c of [null, { name: 'x-hq-control', value: '' }, { name: 'x-hq-control', value: 'short' }]) assert.ok('refused' in await callHost(s.port, 'pre', '{}', c))
    assert.equal(s.seen.length, 0)
  } finally { await s.close() }
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b551-')), f = path.join(d, 'control-header')
  try {
    fs.writeFileSync(f, `x-hq-control: ${TOKEN}\n`); assert.deepEqual(readControl(f), control)
    for (const bad of ['', 'x-hq-control:', `x-hq-control: ${TOKEN}x`, 'x-hq-control: secret', `a b: ${TOKEN}`]) { fs.writeFileSync(f, bad); assert.equal(readControl(f), null, bad) }
    assert.equal(readControl(path.join(d, 'none')), null)
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})
