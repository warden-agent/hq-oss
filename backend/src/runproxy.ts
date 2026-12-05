// Bug 548: the internet for a Linux install step, and nothing of this machine's. With bubblewrap's --share-net an install shared the machine's network:
// it could call HQ's own ports on 127.0.0.1, connect to any abstract Unix socket (those belong to a network, not to a folder), and listen on every
// address of the machine. Now it has a network of its own, as the tests always had, with one way out: this proxy, which HQ runs outside the sandbox
// on a Unix socket in the run's temp folder (mounted in the sandbox; netbridge.mjs offers it there as an HTTP proxy on the sandbox's own 127.0.0.1).
// It carries CONNECT (https, and anything else a tool tunnels) and plain http, to any address but this machine's own: what a name resolves to is
// checked, and that address is the one it connects to (a name that answers differently a moment later gets nothing more). Engineers' installs on
// Linux go the same way, through Claude Code's sandbox proxy.
import dns from 'node:dns'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'

/** This machine's own addresses as an install would name them: loopback, and "any", which a connect takes for this machine. Its other addresses (the
 *  LAN's) stay open, as on a Mac (sandboxProfile): HQ listens on 127.0.0.1 only, and a company's package server may be on the LAN. */
const OWN = new net.BlockList()
OWN.addSubnet('127.0.0.0', 8, 'ipv4'); OWN.addSubnet('0.0.0.0', 8, 'ipv4'); OWN.addAddress('::1', 'ipv6'); OWN.addAddress('::', 'ipv6') // IPv4-mapped: as IPv4
export const thisMachine = (ip: string): boolean => { const k = net.isIP(ip); return k === 4 ? OWN.check(ip, 'ipv4') : k === 6 ? OWN.check(ip, 'ipv6') : true }

export type Lookup = (host: string) => Promise<string[]>
const systemLookup: Lookup = async (host) => (await dns.promises.lookup(host, { all: true, verbatim: true })).map((a) => a.address)
/** The address to connect to for `host`, or why not: every address it resolves to is checked, not only the first. */
export async function reachable(host: string, lookup: Lookup = systemLookup): Promise<{ ip: string } | { status: number; why: string }> {
  const bare = host.replace(/^\[(.*)\]$/, '$1'), addrs = net.isIP(bare) ? [bare] : await lookup(bare).catch(() => [] as string[])
  if (!addrs.length) return { status: 502, why: `${host} doesn't resolve` }
  if (addrs.some(thisMachine)) return { status: 403, why: `${host} is this computer: HQ's install steps reach the internet, never this computer's own servers` }
  return { ip: addrs[0]! }
}
/** `host:port` of a CONNECT, or null. */
export function target(s: string | undefined): { host: string; port: number } | null {
  const m = /^(\[[0-9a-fA-F:.]+\]|[^\s:/[\]]+):(\d{1,5})$/.exec(s ?? ''), port = Number(m?.[2])
  return m && port > 0 && port < 65536 ? { host: m[1]!, port } : null
}
const refuse = (c: net.Socket, status: number, why: string) => {
  c.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(why) + 1}\r\nConnection: close\r\n\r\n${why}\n`)
}

/** The proxy of one install, listening on the Unix socket `sock` (made at once: its path can go into the sandbox's rules). `close` ends it and every
 *  connection it carries. */
export function runProxy(sock: string, lookup: Lookup = systemLookup): { sock: string; close: () => Promise<void> } {
  if (Buffer.byteLength(sock) > 107) throw new Error(`HQ's folder for the install's way out is too deep for a Unix socket (${sock}): set TMPDIR to a shorter folder`)
  const open = new Set<net.Socket>(), keep = (s: net.Socket) => { open.add(s); s.on('close', () => open.delete(s)); s.on('error', () => s.destroy()) }
  const server = http.createServer(async (req, res) => { // plain http, by its whole URL
    let u: URL; try { u = new URL(req.url ?? '') } catch { u = new URL('x:') }
    if (u.protocol !== 'http:') { res.writeHead(400).end('HQ\'s proxy takes http://… URLs and CONNECT only\n'); return }
    const to = await reachable(u.hostname, lookup); if ('why' in to) { res.writeHead(to.status, { 'Content-Type': 'text/plain' }).end(`${to.why}\n`); return }
    const headers = { ...req.headers }; delete headers['proxy-connection']; delete headers['proxy-authorization']
    const up = http.request({ host: to.ip, port: Number(u.port) || 80, method: req.method, path: `${u.pathname}${u.search}`, headers, setHost: false }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res)
    })
    up.on('error', (e) => { if (!res.headersSent) res.writeHead(502).end(`${e.message}\n`); else res.destroy() }); req.pipe(up)
  })
  server.on('connection', keep)
  server.on('connect', async (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    const t = target(req.url); if (!t) return refuse(client, 400, 'HQ\'s proxy takes CONNECT host:port')
    const to = await reachable(t.host, lookup); if ('why' in to) return refuse(client, to.status, to.why)
    const up = net.connect({ host: to.ip, port: t.port }); keep(up)
    up.once('error', (e) => { if (!client.destroyed) refuse(client, 502, e.message) })
    up.once('connect', () => {
      up.removeAllListeners('error'); up.on('error', () => client.destroy()); client.on('close', () => up.destroy()); up.on('close', () => client.destroy())
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head.length) up.write(head); up.pipe(client); client.pipe(up)
    })
  })
  server.on('error', () => {}) // a socket that couldn't be made: the install finds no way out and says so
  server.listen(sock) // a Unix socket is bound before listen returns
  return { sock, close: () => new Promise<void>((resolve) => {
    for (const s of open) s.destroy()
    server.close(() => { fs.rmSync(sock, { force: true }); resolve() })
  }) }
}
