// Bug 491: an agent's scripts (hookwait.mjs, turnwait.mjs, mcprelay.mjs) ask the server to prove it is HQ before they send it the agent's token.
// While the backend is down for a restart, another local program can listen on HQ's port; it would get the token and could answer a request
// for HQ's OK with "allow". The proof: HQ answers `GET /hello?n=<nonce>` with an HMAC of the nonce under its key (hello.ts), a file under HQ's
// home that agents' sandboxes can't read. The token then goes on a new connection, so it reaches whoever listens now: HQ, which just answered.
// Plain Node with no imports from HQ: it runs with the backend's node, as a child of the agent's Claude Code.
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

/** HQ's key file: `<HQ home>/agents/hello-key`, next to this agent's own folder (`<HQ home>/agents/<id>/token`). */
export const keyFileFor = (tokenFile) => path.join(path.dirname(path.dirname(tokenFile)), 'hello-key')
/** The proof HQ gives for a nonce (hello.ts `proof`). */
export const proofOf = (key, role, nonce) => crypto.createHmac('sha256', key).update(`hq-hello:${role}:${nonce}`).digest('hex')

/** Who answers at `url`'s origin. 'hq': it proved it holds HQ's key. 'away': nothing answered (not listening, the connection dropped, no answer
 *  within `timeoutMs`, a 503: Bug 590), or (Bug 513) the key file holds no key (empty, a few characters): HQ makes a new one before it listens, so nothing to send
 *  to yet. 'other': something answered without the proof; the token must not go there. 'unchecked': there is no key file to check with (a backend
 *  from before Bug 491): the caller goes on as before. A new connection each time, like the requests that follow. */
export function whoIsThere(url, role, tokenFile, timeoutMs = 5000) {
  let key = null
  try { key = fs.readFileSync(keyFileFor(tokenFile), 'utf8').trim() } catch (e) { if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') key = '' } // unreadable: no proof
  if (key === null) return Promise.resolve('unchecked')
  if (!/^[0-9a-f]{64}$/.test(key)) return Promise.resolve('away') // hello.ts KEY_SHAPE
  const nonce = crypto.randomBytes(16).toString('hex'), want = Buffer.from(proofOf(key, role, nonce))
  return new Promise((resolve) => {
    const req = http.request(new URL(`/hello?n=${nonce}`, url), { method: 'GET', agent: false }, (res) => {
      const chunks = []; let whole = false
      res.on('data', (c) => chunks.push(c)); res.on('error', () => {})
      res.on('end', () => {
        whole = true
        let got = ''; try { got = String(JSON.parse(Buffer.concat(chunks).toString('utf8')).proof ?? '') } catch { /* not HQ's answer */ }
        const g = Buffer.from(got)
        // Bug 590: a 503 is a server too busy to take this connection (HQ's own cap, conncap.mjs): away for now, as when nothing answered
        resolve(res.statusCode === 200 && g.length === want.length && crypto.timingSafeEqual(g, want) ? 'hq' : res.statusCode === 503 ? 'away' : 'other')
      })
      res.on('close', () => { if (!whole) resolve('away') })
    })
    const timer = setTimeout(() => req.destroy(), timeoutMs)
    req.on('error', () => resolve('away')); req.on('close', () => clearTimeout(timer))
    req.end()
  })
}
