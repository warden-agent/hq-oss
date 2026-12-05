// Bug 551: a cap on how many connections a server holds open at once from one source, and from all sources together. The UI tester's host (uitesthost.mjs)
// and HQ's page server, whose page socket is where terminals open (ui.ts, termws.ts), are on this machine's loopback, where any local program can open
// connections by the thousand, each of them a file of HQ's open. A connection past a cap is answered in plain words (HTTP 503) and closed, before the server
// reads anything from it. On loopback every local program comes from 127.0.0.1 (or ::1), so there the source cap is the cap for all local programs together;
// `total` holds where they come from different addresses (Linux answers on all of 127.0.0.0/8). Both are set far above what HQ's own use needs.
// Plain Node, no imports from HQ.

/** How long a refused connection is kept for its 503 to be read, at most. */
const REFUSED_MS = 2000

/** The address a connection comes from, the same for its IPv4 and IPv4-mapped IPv6 forms. */
export const sourceOf = (sock) => String(sock.remoteAddress ?? '?').replace(/^::ffff:/, '')

/** Caps `server`'s open connections: `perSource` from one address, `total` in all (default 4 × perSource). A connection past either is answered `why` with a
 *  503 and closed, and never reaches the server's own handlers (the HTTP parser, a WebSocket upgrade). Call it once the server is made, before it listens:
 *  it takes over the server's 'connection' listeners as they are then. Connections handed to the server with emit('connection') (ports.ts's ::1 server)
 *  count too. `open()`: how many it holds now, `refused()`: how many it has refused. */
export function capConnections(server, { perSource, total = perSource * 4, why }) {
  const own = server.listeners('connection'), bySource = new Map(); let all = 0, refusedCount = 0
  server.removeAllListeners('connection')
  server.on('connection', (sock) => {
    const from = sourceOf(sock), n = bySource.get(from) ?? 0
    if (n >= perSource || all >= total) { refusedCount++; refuse(sock, why); return }
    bySource.set(from, n + 1); all++
    sock.once('close', () => { all--; const m = (bySource.get(from) ?? 1) - 1; if (m > 0) bySource.set(from, m); else bySource.delete(from) })
    for (const l of own) l.call(server, sock)
  })
  return { open: () => all, refused: () => refusedCount }
}
/** The refusal: said, what the caller sends meanwhile dropped, and closed once it has been read (or after REFUSED_MS). */
function refuse(sock, why) {
  const text = `${why}\n`
  sock.on('error', () => {}); sock.on('data', () => {}) // read and dropped, so closing doesn't reset the connection before the answer is read
  const timer = setTimeout(() => sock.destroy(), REFUSED_MS); timer.unref?.()
  sock.on('close', () => clearTimeout(timer))
  sock.end(`HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(text)}\r\nconnection: close\r\n\r\n${text}`)
  sock.on('end', () => sock.destroy())
}
