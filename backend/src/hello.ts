// Bug 491: HQ proves it is HQ before anyone sends it a secret. HQ's ports are fixed, and while the backend is down (a restart, a deploy) any
// local program can listen on them; the open tab and agents' scripts used to send their tokens to whatever answered there. Now they first ask
// `/hello?n=<nonce>` with no token, and only an answer that proves it holds HQ's key (a file under HQ's home that agents' sandboxes can't read)
// gets the token, on a new connection. The key never goes over the wire: only an HMAC of the asker's fresh nonce.
// Agents' scripts read the key file themselves (hqhello.mjs). The page gets a key of its own made from it (pageKey), in its snapshot.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type http from 'node:http'
import path from 'node:path'
import { PATHS } from './config.ts'
import { keepSecret, KEY_SHAPE } from './secretfile.ts'

/** Next to the agents' folders, so each agent's scripts find it from their own token file (hqhello.mjs keyFileFor), agents started before it existed too. */
export const HELLO_KEY_FILE = path.join(PATHS.agents, 'hello-key')
/** Which server proves itself: each has its own words in the proof, so one server's answer is no answer for another. */
export type HelloRole = 'hooks' | 'mcp' | 'ui'
/** What an asker's nonce looks like: hex, 32 to 128 characters. */
export const NONCE = /^[0-9a-f]{32,128}$/

let key: string | null = null
/** HQ's hello key: read from its file, or made once and kept (0600). A file that holds no key (an empty one after a full disk) is made again, written
 *  whole or not at all (Bug 513, secretfile.ts keepSecret: throws SecretUnwritable when it can't be). */
export function helloKey(file = HELLO_KEY_FILE): string {
  if (key && file === HELLO_KEY_FILE) return key
  const k = keepSecret(file, KEY_SHAPE, () => randomBytes(32).toString('hex'), "the key HQ proves itself with").value
  if (file === HELLO_KEY_FILE) key = k
  return k
}
/** The proof for one nonce: HMAC-SHA256 of `hq-hello:<role>:<nonce>` under `k`, hex. hqhello.mjs and the page (frontend hello.ts) work it out the same way. */
export const proof = (k: string, role: HelloRole, nonce: string): string => createHmac('sha256', k).update(`hq-hello:${role}:${nonce}`).digest('hex')
/** The page's key, sent in its snapshot (over the token-checked socket): made from HQ's key, so the page never holds the one agents' scripts check with. */
export const pageKey = (k: string = helloKey()): string => createHmac('sha256', k).update('hq-hello:page-key').digest('hex')
/** Whether `got` is the proof for this nonce, in constant time. */
export function proofOk(k: string, role: HelloRole, nonce: string, got: unknown): boolean {
  const want = Buffer.from(proof(k, role, nonce)); const g = Buffer.from(typeof got === 'string' ? got : '')
  return g.length === want.length && timingSafeEqual(g, want)
}
/** Answers `GET <at>?n=<nonce>` with `{ proof }` and says true; anything else is left to the server (false). Asked before any token check. */
export function answerHello(req: http.IncomingMessage, url: URL, res: http.ServerResponse, role: HelloRole, at = '/hello'): boolean {
  if (url.pathname !== at || (req.method ?? 'GET') !== 'GET') return false
  const n = url.searchParams.get('n') ?? ''
  const [code, body] = NONCE.test(n) ? [200, { proof: proof(role === 'ui' ? pageKey() : helloKey(), role, n) }] : [400, { error: 'n must be 32 to 128 hex characters' }]
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body))
  return true
}
