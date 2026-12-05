// Bug 507: what HQ's three servers (the page's, the hooks', the agents' tools') do with a request around their token checks. Anyone
// on the machine can reach their ports, so what comes in before the token is checked is a stranger's: its address, cookie and body
// are read here so that nothing in them can throw out of a handler (which left the connection open for good and raised a ⚠ notice
// on the user's board), no body is read for someone without a token, and a body over the limit is cut off, not read to its end.
import http from 'node:http'

/** A request body over the limit (the servers answer 413). */
export class TooLarge extends Error {}

/** The request's target as a URL on `base`, or null when it isn't a plain path HQ can read: only origin-form (`/x?y`), never
 *  absolute-form (`http://h/x`), `*`, a path that names another host (`//h/x`, `/\h/x`) or one the URL parser refuses. */
export function requestUrl(target: string | undefined, base: string): URL | null {
  const t = target ?? '/'
  if (t[0] !== '/' || t[1] === '/' || t[1] === '\\') return null
  try { return new URL(t, base) } catch { return null }
}

/** One cookie's value, or null when it isn't there or its %-escapes are broken. */
export function cookieValue(header: string | undefined, name: string): string | null {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(header ?? ''); if (!m) return null
  try { return decodeURIComponent(m[1]!) } catch { return null }
}

/** A whole number from a query parameter: `fallback` when it's missing or isn't a number, otherwise kept within [min, max]
 *  (a SQL `LIMIT -1` is no limit at all; a wait of `abc` was a timer of NaN, which fires at once, over and over). */
export function clampInt(v: string | null, fallback: number, min: number, max: number): number {
  if (v === null || v.trim() === '') return fallback
  const n = Number(v); if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

/** How much of a refused request's body HQ still reads and drops, and for how long, before it closes the connection. Reading a little
 *  lets the client read the answer (a 403, a 413): closed at once, Node's own fetch got ECONNRESET or EPIPE instead of the 413 in a
 *  third of tries (measured); read to its end, a stranger could make HQ read for as long as they liked. */
export const DISCARD = { bytes: 4 * 1024 * 1024, ms: 5000 }
const discarding = new WeakSet<http.IncomingMessage>()
/** The rest of a request HQ answered without reading its whole body: dropped up to DISCARD, then the connection is closed. Counted on the
 *  connection, not the request: once the answer is sent, Node drops an unread body itself and the request sees none of it. */
export function discardRest(req: http.IncomingMessage, limit = DISCARD): void {
  const sock = req.socket
  if (req.complete || bodyless(req) || req.destroyed || !sock || sock.destroyed || discarding.has(req)) return
  discarding.add(req)
  const from = sock.bytesRead
  const done = (): void => { clearTimeout(timer); sock.off('data', onData) }
  const cut = (): void => { done(); sock.destroy() }
  const onData = (): void => { if (req.complete) done(); else if (sock.bytesRead - from > limit.bytes) cut() } // after Node's own reader: the next request is not counted
  const timer = setTimeout(cut, limit.ms); timer.unref?.()
  sock.on('data', onData); req.once('end', done); sock.once('close', done)
  req.resume()
}

/** A request's JSON body (undefined when it's empty or not JSON). A body over `limit` bytes (by its Content-Length, or as it arrives)
 *  throws TooLarge at once: what came is dropped and the rest is cut off (discardRest), never read to its end. Up to `limit` more (or DISCARD,
 *  whichever is more) is still read and dropped, so a client that sent a little too much reads its 413. */
export function readJson(req: http.IncomingMessage, limit = 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0
    const onData = (c: Buffer): void => { size += c.length; if (size > limit) tooLarge(); else chunks.push(c) }
    const onEnd = (): void => { const b = Buffer.concat(chunks).toString('utf8'); try { resolve(b ? JSON.parse(b) : undefined) } catch { resolve(undefined) } }
    const tooLarge = (): void => { req.off('data', onData); req.off('end', onEnd); chunks.length = 0
      discardRest(req, { bytes: Math.max(limit, DISCARD.bytes), ms: DISCARD.ms }); reject(new TooLarge(`request body over ${limit} bytes`)) }
    if (Number(req.headers['content-length'] ?? 0) > limit) return tooLarge()
    req.on('data', onData); req.on('end', onEnd); req.on('error', reject)
  })
}

/** The header that closes the connection after this answer, for a request read to its end. One with a body still coming is closed by
 *  discardRest instead: closed at once, the client's unsent body makes the close a reset, and it may never read the answer. */
export const closing = (req: http.IncomingMessage): { connection?: 'close' } => req.complete || bodyless(req) ? { connection: 'close' } : {}
/** A request that has no body to come (a GET, say): Node calls it complete only once it has been read. */
const bodyless = (req: http.IncomingMessage): boolean => !req.headers['transfer-encoding'] && !Number(req.headers['content-length'] ?? 0)

/** Requests whose token was checked: an error while handling one is HQ's own and is reported (onError). */
const trusted = new WeakSet<http.IncomingMessage>()
export const trust = (req: http.IncomingMessage): void => { trusted.add(req) }
export const isTrusted = (req: http.IncomingMessage): boolean => trusted.has(req)

/** The longest a client may take to send a request's headers, and the whole request (Node's defaults: 60 s and 300 s). Every client
 *  of HQ is on this machine and sends its request at once; an answer that waits (a held permission, the mod's long poll) isn't counted. */
export const TIMEOUTS = { headersMs: 15_000, requestMs: 60_000 }
let quietSince = 0, quiet = 0
/** One line in the backend's log for a stranger's request that made a handler throw, at most one a minute (the rest counted). Never a
 *  notice or an event: those are the user's, and junk from someone without a token would fill them. */
function strangerLine(server: string, e: unknown): void {
  const t = Date.now(); if (t - quietSince < 60_000) { quiet++; return }
  console.warn(`[${server}] a request without a token made HQ fail; it was answered and closed: ${String(e).slice(0, 120)}${quiet ? ` (${quiet} more like it since the last line)` : ''}`)
  quietSince = t; quiet = 0
}

/** An HTTP server for `handler`, guarded: whatever the handler throws is answered (413 for a body too large, 500 otherwise) instead of
 *  leaving the connection open; an error on a request whose token was checked goes to `onError`, a stranger's only to the log; a body
 *  the handler answered without reading is cut off (discardRest); and it has HQ's time limits (TIMEOUTS). */
export function guardedServer(server: string, handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> | void,
  onError: (e: unknown, req: http.IncomingMessage) => void): http.Server {
  const srv = http.createServer((req, res) => {
    res.once('finish', () => discardRest(req))
    void (async () => { await handler(req, res) })().catch((e: unknown) => {
      if (isTrusted(req)) { try { onError(e, req) } catch { /* reporting it mustn't throw again */ } } else if (!(e instanceof TooLarge)) strangerLine(server, e)
      if (res.headersSent) { res.destroy(); return }
      const code = e instanceof TooLarge ? 413 : 500
      res.writeHead(code, { 'content-type': 'application/json', ...closing(req) })
      res.end(JSON.stringify({ error: e instanceof TooLarge ? e.message : 'HQ error' }))
    })
  })
  srv.headersTimeout = TIMEOUTS.headersMs; srv.requestTimeout = TIMEOUTS.requestMs
  return srv
}
