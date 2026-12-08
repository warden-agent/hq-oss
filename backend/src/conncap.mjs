// Bug 551: a cap on how many connections a server holds open at once from one source, and from all sources together. The UI tester's host (uitesthost.mjs)
// and HQ's page server, whose page socket is where terminals open (ui.ts, termws.ts), are on this machine's loopback, where any local program can open
// connections by the thousand, each of them a file of HQ's open. A connection past a cap is answered in plain words (HTTP 503) and closed, before the server
// reads anything from it. On loopback every local program comes from 127.0.0.1 (or ::1), so there the source cap is the cap for all local programs together;
// `total` holds where they come from different addresses (Linux answers on all of 127.0.0.0/8). Both are set far above what HQ's own use needs.
// Bug 590: the agents' ports too, the hooks port (its keeper, portkeeper.mjs, and the backend's hooks server behind it) and the tools port (mcp.ts). There a
// connection that sends nothing at all is closed after `idleMs`: Node's HTTP server never closes one (its time limits start with a request), so each would hold
// a place under the cap for good.
// Plain Node, no imports from HQ.

/** How long a refused connection is kept for its 503 to be read, at most. */
const REFUSED_MS = 2000

/** Bug 590: how many connections all agents together may hold open at once to HQ's hooks port, and to its tools port. A busy HQ holds far fewer: Claude
 *  Code (2.1.322) sends all of one session's http hooks on at most 2 kept connections (eight tool calls at once, 19 hooks, measured), and each agent adds
 *  its mod's waiting `next` and its posts, a waiting permission or build hook (hookwait.mjs, turnwait.mjs) and its tools relay's calls (mcprelay.mjs),
 *  one connection each and a short one to ask HQ to prove itself first: under 10 an agent at its busiest, 30 or so busy agents. */
export const AGENT_CONN_CAP = 512
/** Bug 590: how long a connection to the agents' ports may go without sending a byte (reqguard.ts TIMEOUTS.headersMs: the time a request's headers get). */
export const IDLE_MS = 15_000

/** The address a connection comes from, the same for its IPv4 and IPv4-mapped IPv6 forms. */
export const sourceOf = (sock) => String(sock.remoteAddress ?? '?').replace(/^::ffff:/, '')

/** Caps `server`'s open connections: `perSource` from one address, `total` in all (default 4 × perSource). A connection past either is answered `why` with a
 *  503 and closed, and never reaches the server's own handlers (the HTTP parser, a WebSocket upgrade). Call it once the server is made, before it listens:
 *  it takes over the server's 'connection' listeners as they are then. Connections handed to the server with emit('connection') (ports.ts's ::1 server)
 *  count too. `idleMs` (Bug 590): a connection taken that has sent no byte by then is answered 408 and closed; one that has sent anything is never timed
 *  here (a held permission or a waiting `next` waits as long as it needs). `open()`: how many it holds now, `refused()`: how many it has refused. */
export function capConnections(server, { perSource, total = perSource * 4, why, idleMs = 0 }) {
  const own = server.listeners('connection'), bySource = new Map(); let all = 0, refusedCount = 0
  server.removeAllListeners('connection')
  server.on('connection', (sock) => {
    const from = sourceOf(sock), n = bySource.get(from) ?? 0
    if (n >= perSource || all >= total) { refusedCount++; refuse(sock, why); return }
    bySource.set(from, n + 1); all++
    sock.once('close', () => { all--; const m = (bySource.get(from) ?? 1) - 1; if (m > 0) bySource.set(from, m); else bySource.delete(from) })
    if (idleMs > 0) { // bytesRead counts what the HTTP parser took straight from the socket too (it reads past 'data')
      const timer = setTimeout(() => { if (!sock.bytesRead && !sock.destroyed) refuse(sock, IDLE_WHY, '408 Request Timeout') }, idleMs); timer.unref?.()
      sock.once('close', () => clearTimeout(timer))
    }
    for (const l of own) l.call(server, sock)
  })
  return { open: () => all, refused: () => refusedCount }
}
const IDLE_WHY = 'HQ closes a connection that sends nothing.'
/** The refusal: said, what the caller sends meanwhile dropped, and closed once it has been read (or after REFUSED_MS). */
function refuse(sock, why, status = '503 Service Unavailable') {
  const text = `${why}\n`
  sock.on('error', () => {}); sock.on('data', () => {}) // read and dropped, so closing doesn't reset the connection before the answer is read
  const timer = setTimeout(() => sock.destroy(), REFUSED_MS); timer.unref?.()
  sock.on('close', () => clearTimeout(timer))
  sock.end(`HTTP/1.1 ${status}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(text)}\r\nconnection: close\r\n\r\n${text}`)
  sock.on('end', () => sock.destroy())
}
