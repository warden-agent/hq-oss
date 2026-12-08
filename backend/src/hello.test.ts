// Bug 491: HQ proves it is HQ before the page or an agent's script sends it a secret. The key (hello.ts), the server's answer, the scripts' check
// (hqhello.mjs) and the page's check (frontend hello.ts) must agree, and a server without the key must never pass.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-hello-'))
process.env.HQ_HOME = path.join(tmp, 'hq')
const { HELLO_KEY_FILE, answerHello, helloKey, pageKey, proof, proofOk } = await import('./hello.ts')
const { keyFileFor, proofOf, whoIsThere } = await import('./hqhello.mjs')
const page = await import('../../frontend/src/hello.ts')
const ends: (() => void)[] = []
after(() => { for (const f of ends) f(); fs.rmSync(tmp, { recursive: true, force: true }) })

/** A server on a port the OS picks: HQ's hello for `role` under `key` at `at` (or `answer` instead), 404 for anything else. */
async function server(o: { role?: 'hooks' | 'mcp' | 'ui'; at?: string; answer?: (req: http.IncomingMessage, res: http.ServerResponse) => void; key?: string } = {}) {
  const asked: string[] = []
  const srv = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url} cookie=${req.headers.cookie ?? ''} auth=${req.headers.authorization ?? ''}`)
    if (o.answer) return o.answer(req, res)
    const url = new URL(req.url ?? '/', 'http://x')
    if (o.key) { // a server with some other key: answers like HQ, with the wrong proof
      if (url.pathname !== (o.at ?? '/hello')) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ proof: proof(o.key, o.role ?? 'hooks', url.searchParams.get('n') ?? '') })); return
    }
    if (!answerHello(req, url, res, o.role ?? 'hooks', o.at)) { res.writeHead(404); res.end() }
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  ends.push(() => { srv.closeAllConnections(); srv.close() })
  return { port: (srv.address() as net.AddressInfo).port, asked }
}
const agentToken = () => { const f = path.join(path.dirname(HELLO_KEY_FILE), 'eng-1', 'token'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'tok'); return f }

test('the key: made once at 0600, kept across reads, and made again when its file is empty or too short (never an empty key)', () => {
  const file = path.join(tmp, 'k1'), k = helloKey(file)
  assert.match(k, /^[0-9a-f]{64}$/); assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(helloKey(file), k, 'kept')
  fs.writeFileSync(file, ''); const again = helloKey(file); assert.match(again, /^[0-9a-f]{64}$/); assert.notEqual(again, k)
  fs.writeFileSync(file, 'short'); assert.match(helloKey(file), /^[0-9a-f]{64}$/)
  assert.equal(keyFileFor(agentToken()), HELLO_KEY_FILE, "an agent's scripts find HQ's key from their own token file")
})

test('the proof: the server, the agents\' scripts and the page work it out the same way; a role, nonce or key apart gives another', async () => {
  const k = 'a'.repeat(64), n = 'b'.repeat(32)
  assert.equal(proofOf(k, 'hooks', n), proof(k, 'hooks', n))
  assert.equal(await page.proofOf(k, 'ui', n), proof(k, 'ui', n))
  assert.notEqual(proof(k, 'mcp', n), proof(k, 'hooks', n)); assert.notEqual(proof(k, 'hooks', 'c'.repeat(32)), proof(k, 'hooks', n))
  assert.notEqual(proof('d'.repeat(64), 'hooks', n), proof(k, 'hooks', n))
  assert.ok(proofOk(k, 'hooks', n, proof(k, 'hooks', n))); assert.ok(!proofOk(k, 'hooks', n, proof(k, 'mcp', n))); assert.ok(!proofOk(k, 'hooks', n, undefined))
  assert.notEqual(pageKey(k), k, "the page's key isn't the one agents' scripts check with")
})

test('the server: answers a GET with a nonce, refuses a bad nonce, and leaves every other request to the server', async () => {
  const s = await server()
  const n = '0123456789abcdef'.repeat(2), r = await fetch(`http://127.0.0.1:${s.port}/hello?n=${n}`)
  assert.equal(r.status, 200); assert.equal(r.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await r.json(), { proof: proof(helloKey(), 'hooks', n) })
  for (const bad of ['', 'xyz', 'ab', 'A'.repeat(32), '0'.repeat(200)]) assert.equal((await fetch(`http://127.0.0.1:${s.port}/hello?n=${bad}`)).status, 400, bad)
  assert.equal((await fetch(`http://127.0.0.1:${s.port}/hello?n=${n}`, { method: 'POST' })).status, 404, 'only a GET')
  assert.equal((await fetch(`http://127.0.0.1:${s.port}/hooks`)).status, 404, 'another path')
  const ui = await server({ role: 'ui', at: '/api/hello' }), u = await (await fetch(`http://127.0.0.1:${ui.port}/api/hello?n=${n}`)).json()
  assert.equal(u.proof, proof(pageKey(), 'ui', n), "the page's proof is under the page's key")
})

test("agents' scripts: HQ is 'hq'; a server with another key, an error, a 404 or no JSON is 'other'; nothing listening, no answer in time or a 503 is 'away'", async () => {
  const tokenFile = agentToken(); helloKey()
  const hq = await server(); assert.equal(await whoIsThere(`http://127.0.0.1:${hq.port}/hooks`, 'hooks', tokenFile), 'hq')
  assert.equal(await whoIsThere(`http://127.0.0.1:${hq.port}/hooks`, 'mcp', tokenFile), 'other', "the hooks server's proof isn't the tools server's")
  assert.match(hq.asked[0]!, /^GET \/hello\?n=[0-9a-f]{32} cookie= auth=$/, 'no token goes with it')
  const other = await server({ key: 'e'.repeat(64) }); assert.equal(await whoIsThere(`http://127.0.0.1:${other.port}/hooks`, 'hooks', tokenFile), 'other')
  for (const answer of [(_q: http.IncomingMessage, s: http.ServerResponse) => { s.writeHead(404); s.end() },
    (_q: http.IncomingMessage, s: http.ServerResponse) => { s.writeHead(200); s.end('allow') },
    (_q: http.IncomingMessage, s: http.ServerResponse) => { s.writeHead(500, { 'content-type': 'application/json' }); s.end('{"proof":"x"}') }]) {
    const s = await server({ answer }); assert.equal(await whoIsThere(`http://127.0.0.1:${s.port}/mcp`, 'mcp', tokenFile), 'other')
  }
  const gone = await server(); const port = gone.port; ends.pop()!()
  assert.equal(await whoIsThere(`http://127.0.0.1:${port}/hooks`, 'hooks', tokenFile), 'away')
  const silent = await server({ answer: () => {} }), started = Date.now()
  assert.equal(await whoIsThere(`http://127.0.0.1:${silent.port}/hooks`, 'hooks', tokenFile, 300), 'away'); assert.ok(Date.now() - started < 3000)
  const dying = await server({ answer: (q) => q.socket.destroy() }); assert.equal(await whoIsThere(`http://127.0.0.1:${dying.port}/hooks`, 'hooks', tokenFile), 'away')
  // Bug 590: a 503 (HQ's connection cap, conncap.mjs) is a server too busy to take the connection: away for now, the token still unsent
  const busy = await server({ answer: (_q, r) => { r.writeHead(503, { 'content-type': 'text/plain' }); r.end("HQ's hooks port refuses more than 512 connections at once\n") } })
  assert.equal(await whoIsThere(`http://127.0.0.1:${busy.port}/hooks`, 'hooks', tokenFile), 'away'); assert.match(busy.asked[0]!, / auth=$/)
})

test("what it must not catch: with no key file to check with (a backend from before Bug 491) the scripts go on as before ('unchecked')", async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'old-')), tokenFile = path.join(dir, 'agents', 'eng-2', 'token')
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true }); fs.writeFileSync(tokenFile, 'tok')
  const s = await server(); assert.equal(await whoIsThere(`http://127.0.0.1:${s.port}/hooks`, 'hooks', tokenFile), 'unchecked')
  assert.equal(s.asked.length, 0, 'it asked nothing')
})

test("Bug 513: a key file that holds no key (empty, spaces, a few characters, not hex) proves nothing: 'away', nothing asked, no token sent", async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'bad-')), tokenFile = path.join(dir, 'agents', 'eng-3', 'token'), keyFile = keyFileFor(tokenFile)
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true }); fs.writeFileSync(tokenFile, 'tok')
  // A server that answers every hello with the proof for whatever key the file held: a stranger can work that out for an empty or short key
  for (const held of ['', '  \n', 'short', 'AB'.repeat(32), 'ab'.repeat(31)]) {
    fs.writeFileSync(keyFile, held)
    const s = await server({ key: held.trim() || 'x' })
    assert.equal(await whoIsThere(`http://127.0.0.1:${s.port}/hooks`, 'hooks', tokenFile), 'away', JSON.stringify(held)); assert.equal(s.asked.length, 0)
  }
  fs.writeFileSync(keyFile, `${'ab'.repeat(32)}\n`) // what it must not catch: HQ's key, as HQ writes it
  const s = await server({ key: 'ab'.repeat(32) }); assert.equal(await whoIsThere(`http://127.0.0.1:${s.port}/hooks`, 'hooks', tokenFile), 'hq')
  const k = path.join(dir, 'k'), good = 'cd'.repeat(32); fs.writeFileSync(k, `${good}\n`); const was = fs.statSync(k)
  assert.equal(helloKey(k), good); assert.equal(fs.readFileSync(k, 'utf8'), `${good}\n`, "HQ keeps a good key file as it is"); assert.equal(fs.statSync(k).ino, was.ino)
})

test("the page: HQ is 'hq'; another key or no proof is 'other'; nothing answering is 'away'; its cookie never goes with the question", async () => {
  const key = pageKey(), hq = await server({ role: 'ui', at: '/api/hello' })
  const calls: RequestInit[] = []
  const at = (port: number): typeof fetch => (input, init) => { calls.push(init ?? {}); return fetch(`http://127.0.0.1:${port}${String(input)}`, init) }
  assert.equal(await page.whoIsThere(key, 5000, at(hq.port)), 'hq')
  assert.equal(calls[0]!.credentials, 'omit'); assert.equal(calls[0]!.cache, 'no-store')
  const other = await server({ key: 'f'.repeat(64), role: 'ui', at: '/api/hello' }); assert.equal(await page.whoIsThere(key, 5000, at(other.port)), 'other')
  const plain = await server({ answer: (_q, s) => { s.writeHead(401); s.end('unauthorized') } }); assert.equal(await page.whoIsThere(key, 5000, at(plain.port)), 'other')
  assert.equal(await page.whoIsThere('0'.repeat(64), 5000, at(hq.port)), 'other', 'checked with another key')
  const gone = await server(); const port = gone.port; ends.pop()!()
  assert.equal(await page.whoIsThere(key, 5000, at(port)), 'away')
  const silent = await server({ answer: () => {} }); assert.equal(await page.whoIsThere(key, 300, at(silent.port)), 'away')
})
