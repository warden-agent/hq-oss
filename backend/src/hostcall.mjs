// Bug 551: how HQ, the UI tester's hooks (uitesthook.mjs) and its scenario tools (uitestmcp.mjs) call the tester's host (uitesthost.mjs) with the run's
// control token (Bug 516). The app under test runs beside the host in HQ's test sandbox: it can end the host and listen on its port in its place, and would
// then be sent the token with every call. So a call first asks `GET /hello?n=<nonce>`, and only a server that answers with the proof for that nonce under the
// run's token (hqhello.mjs proofOf, role 'uitest-host': the host has the token on its stdin, the app never sees it) gets the call with the token, on that same
// connection: the token never goes over a connection the proof didn't come on, so not to whoever listens on the port a moment later either.
// Plain Node, no imports from HQ but hqhello.mjs.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import { proofOf } from './hqhello.mjs'

/** The words the host's proof is made of, besides the nonce: no other server's proof (hello.ts's roles) is one for the host, nor the other way round. */
export const HOST_ROLE = 'uitest-host'
/** The host's proof for `nonce`, under the run's control token. */
export const hostProof = (token, nonce) => proofOf(token, HOST_ROLE, nonce)
/** What a caller's nonce looks like (hello.ts NONCE). */
export const NONCE = /^[0-9a-f]{32,128}$/

/** The control token's header from its file (uitester.ts controlHeader): `{ name, value }` from its one `name: value` line, or null when the file can't be
 *  read or holds something else. */
export function readControl(file) {
  try { const m = /^([A-Za-z0-9-]+):\s*([0-9a-f]{64})\s*$/.exec(fs.readFileSync(file, 'utf8').trim()); return m ? { name: m[1], value: m[2] } : null } catch { return null }
}

/** An agent of one connection: the first request opens it, the next one goes on it, kept open between them. There is never a second one: a request after the
 *  connection closed fails instead of opening another, so what it carries goes nowhere but where the first answer came from. */
class OneConnection extends http.Agent {
  constructor() { super({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 }); this.opened = false }
  createConnection(options, done) {
    if (this.opened) { process.nextTick(() => done(new Error('the host closed the connection it proved itself on'))); return undefined }
    this.opened = true; return super.createConnection(options, done)
  }
}
const ask = (agent, port, o, timeoutMs) => new Promise((resolve) => {
  const req = http.request({ host: '127.0.0.1', port, agent, path: o.path, method: o.method, headers: o.headers ?? {} }, (res) => {
    const parts = []; res.on('data', (c) => parts.push(c)); res.on('error', () => {})
    res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString('utf8') }))
  })
  const timer = setTimeout(() => req.destroy(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs)
  req.on('error', (e) => resolve({ error: String(e.message ?? e) })); req.on('close', () => clearTimeout(timer))
  req.end(o.body)
})

/** Calls the host on `port`: POST `/<route>` with `body` (a string), with the control header `control` ({ name, value }), once the server there proved it is
 *  the host. `{ status, text }`: the host's answer. `{ refused }`: the call wasn't made, and why (nothing answered, or what answered isn't the run's host, or
 *  there is no token to call with); the token went nowhere. */
export async function callHost(port, route, body, control, timeoutMs = 60_000) {
  if (!control || !/^[0-9a-f]{64}$/.test(control.value ?? '')) return { refused: 'HQ gave no control token for this run' }
  const agent = new OneConnection(), nonce = randomBytes(16).toString('hex'), t0 = Date.now()
  try {
    const hello = await ask(agent, port, { method: 'GET', path: `/hello?n=${nonce}` }, timeoutMs)
    if (hello.error) return { refused: `the tester's host didn't answer (${hello.error.slice(0, 100)})` }
    let got = ''; try { got = String(JSON.parse(hello.text).proof ?? '') } catch { /* not the host's answer */ }
    const want = Buffer.from(hostProof(control.value, nonce)), g = Buffer.from(got)
    if (hello.status !== 200 || g.length !== want.length || !timingSafeEqual(g, want)) return { refused: 'what answers on the tester\'s host\'s port isn\'t HQ\'s host for this run' }
    const r = await ask(agent, port, { method: 'POST', path: `/${route}`, body, headers: { [control.name]: control.value, 'content-type': 'application/json' } },
      Math.max(timeoutMs - (Date.now() - t0), 1))
    return r.error ? { refused: `the tester's host didn't answer (${r.error.slice(0, 100)})` } : r
  } finally { agent.destroy() }
}
