// Bug 551: the cap on connections one source holds open at once (conncap.mjs), on a real HTTP server with a WebSocket server on it, as HQ's page server has.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { WebSocketServer, WebSocket } from 'ws'
import { capConnections, sourceOf } from './conncap.mjs'

const WHY = 'This test server refuses more than 3 connections at once from one program.'
/** An HTTP server capped at `perSource` (and `total`), with a WebSocket endpoint; `requests` counts what its handler saw. */
async function capped(perSource: number, total?: number) {
  let requests = 0
  const srv = http.createServer((_q, s) => { requests++; s.end('ok') }), wss = new WebSocketServer({ noServer: true })
  srv.on('upgrade', (q, sock, head) => wss.handleUpgrade(q, sock, head, (ws) => ws.send('hello')))
  const cap = capConnections(srv, { perSource, ...(total ? { total } : {}), why: WHY })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as net.AddressInfo).port
  return { srv, cap, port, requests: () => requests, close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); srv.closeAllConnections(); srv.close(r) }) }
}
/** A raw connection that sends a request and reads everything until the server closes it (or `ms` passes): what came back. */
const ask = (port: number, ms = 3000) => new Promise<string>((resolve) => {
  const c = net.connect({ host: '127.0.0.1', port }, () => c.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')); let got = ''
  c.on('data', (d) => { got += d }); c.on('close', () => resolve(got)); c.on('error', () => {}); setTimeout(() => { c.destroy(); resolve(got) }, ms)
})
const opened = (port: number) => new Promise<net.Socket>((resolve) => { const c = net.connect({ host: '127.0.0.1', port }, () => resolve(c)); c.on('error', () => {}) })
const until = async (ok: () => boolean, ms = 5000) => { for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise((r) => setTimeout(r, 10)); return ok() }

test('Bug 551: past the cap a connection is refused in plain words before the server reads it; under it, and once one closes, all goes on as before', async () => {
  const s = await capped(3)
  try {
    const held = [await opened(s.port), await opened(s.port), await opened(s.port)]
    assert.ok(await until(() => s.cap.open() === 3))
    const r = await ask(s.port)
    assert.match(r, /^HTTP\/1\.1 503 Service Unavailable\r\n/); assert.ok(r.endsWith(`\r\n\r\n${WHY}\n`), r)
    assert.equal(s.requests(), 0, 'the refused request never reached the server'); assert.equal(s.cap.refused(), 1)
    // A WebSocket past the cap is refused with the same words
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws`)
    const said = await new Promise<string>((resolve) => {
      ws.on('unexpected-response', (_q, res) => { let b = ''; res.on('data', (c) => { b += c }); res.on('end', () => resolve(`${res.statusCode} ${b}`)) })
      ws.on('open', () => resolve('open')); ws.on('error', (e) => resolve(`error ${e.message}`)) })
    assert.equal(said, `503 ${WHY}\n`)
    // Must not catch: once one closes, a new request and a new WebSocket are taken
    held[0]!.destroy(); assert.ok(await until(() => s.cap.open() === 2))
    assert.match(await ask(s.port), /^HTTP\/1\.1 200 OK/); assert.equal(s.requests(), 1); assert.ok(await until(() => s.cap.open() === 2))
    const ok = new WebSocket(`ws://127.0.0.1:${s.port}/ws`)
    assert.equal(await new Promise((resolve) => { ok.on('message', (m) => resolve(String(m))); ok.on('error', (e) => resolve(e.message)) }), 'hello'); ok.terminate()
    for (const h of held) h.destroy(); assert.ok(await until(() => s.cap.open() === 0), 'closed connections are counted out')
  } finally { await s.close() }
})

test('Bug 551: the total holds across sources, connections handed over with emit(\'connection\') count too, and sources are told apart by address', async () => {
  const s = await capped(10, 2)
  // As ports.ts alsoOnV6 hands the page server its ::1 connections
  const v6 = net.createServer((sock) => { s.srv.emit('connection', sock) }); await new Promise<void>((r) => v6.listen(0, '127.0.0.1', r))
  try {
    const a = await opened(s.port), b = await opened((v6.address() as net.AddressInfo).port)
    assert.ok(await until(() => s.cap.open() === 2))
    assert.match(await ask(s.port), /^HTTP\/1\.1 503/); assert.equal(s.requests(), 0)
    a.destroy(); b.destroy(); assert.ok(await until(() => s.cap.open() === 0))
    assert.match(await ask(s.port), /^HTTP\/1\.1 200/)
  } finally { v6.close(); await s.close() }
  assert.equal(sourceOf({ remoteAddress: '::ffff:127.0.0.1' } as net.Socket), '127.0.0.1'); assert.equal(sourceOf({ remoteAddress: '::1' } as net.Socket), '::1')
})

test('Bug 551: a hundred requests one after another on fresh connections, as hooks make them, never come near the cap', async () => {
  const s = await capped(3)
  try {
    for (let i = 0; i < 100; i++) assert.equal(await (await fetch(`http://127.0.0.1:${s.port}/`, { headers: { connection: 'close' } })).text(), 'ok')
    assert.equal(s.cap.refused(), 0); assert.equal(s.requests(), 100)
  } finally { await s.close() }
})

test('Bug 590: with idleMs a connection that sends nothing is answered 408 and closed; one whose answer the server holds longer is never cut', async () => {
  let requests = 0
  const srv = http.createServer((q, s) => { requests++; setTimeout(() => s.end(`held ${q.url}`), 600) }) // held past idleMs, as a permission or a `next` is
  const cap = capConnections(srv, { perSource: 2, total: 2, why: WHY, idleMs: 200 })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r)); const port = (srv.address() as net.AddressInfo).port
  try {
    const idle = await opened(port); let said = ''; idle.on('data', (d) => { said += d })
    const closed = new Promise<void>((r) => idle.once('close', () => r()))
    const held = fetch(`http://127.0.0.1:${port}/next`).then((r) => r.text())
    await closed
    assert.match(said, /^HTTP\/1\.1 408 Request Timeout\r\n/); assert.ok(said.endsWith('\r\n\r\nHQ closes a connection that sends nothing.\n'), said)
    assert.equal(await held, 'held /next') // sent at once, answered after 600 ms: never timed
    assert.equal(requests, 1); assert.equal(cap.refused(), 0); assert.ok(await until(() => cap.open() <= 1))
  } finally { srv.closeAllConnections(); srv.close() }
})

test('Bug 590: without idleMs (the page server, the tester\'s host) an idle connection is left as before', async () => {
  const s = await capped(3)
  try {
    const idle = await opened(s.port); let closed = false; idle.once('close', () => { closed = true })
    assert.equal(await until(() => closed, 500), false); assert.equal(s.cap.open(), 1); idle.destroy()
  } finally { await s.close() }
})
