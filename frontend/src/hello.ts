// Bug 491: the page asks HQ to prove it is HQ before its login (the `hq` cookie, which the browser sends by itself) goes out again after HQ was away.
// While the backend is down for a restart another program can listen on HQ's port; the page's reconnects and its boxes' repeated questions used to
// hand it the cookie. HQ answers `/api/hello?n=<nonce>` (sent without the cookie) with an HMAC of the nonce under the page's key, which the page got
// in its snapshot over the socket HQ checked the cookie on (backend hello.ts). Something that can't is "another program": the page waits for HQ.
export type Who = 'hq' | 'away' | 'other'

const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
/** HQ's proof for a nonce: HMAC-SHA256 of `hq-hello:<role>:<nonce>` under `key`, hex (backend hello.ts `proof`). */
export async function proofOf(key: string, role: string, nonce: string): Promise<string> {
  const enc = new TextEncoder()
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return hex(new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(`hq-hello:${role}:${nonce}`))))
}
/** Who answers at HQ's address now: 'hq' (proved it), 'away' (nothing answered in time), or 'other' (an answer without the proof). No cookie goes with it. */
export async function whoIsThere(key: string, timeoutMs = 5000, get: typeof fetch = fetch): Promise<Who> {
  const nonce = hex(crypto.getRandomValues(new Uint8Array(16)))
  let status = 0, text = ''
  try {
    const r = await get(`/api/hello?n=${nonce}`, { credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) })
    status = r.status; text = await r.text()
  } catch { return 'away' }
  let got = ''; try { got = String(JSON.parse(text).proof ?? '') } catch { return 'other' }
  return status === 200 && got === await proofOf(key, 'ui', nonce) ? 'hq' : 'other'
}
