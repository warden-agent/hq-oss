// Bug 490: who may talk to the UI server. A browser sends the `hq` cookie by itself to every port of the host, so a page
// served from another port (a preview, an engineer's server, any dev server) gets it for free. The rules here make the
// cookie alone not enough: the request must name HQ's own host and come from HQ's own page. A request that carries the token
// itself (`Authorization: Bearer`: the e2e harness, test tools, curl) was made by someone who has the token, so only the
// Host and Origin checks apply to it.
// Bug 522: the Host rule (hostOk) is all three servers' own: the hooks' and the tools' servers (hooks.ts, mcp.ts) check it too, and refuse any
// request a web page made (agentRefusal).
import type { IncomingHttpHeaders } from 'node:http'

/** The header the page sends with every change it asks for. A page on another origin can't send it without a CORS
 *  preflight, which HQ never answers. */
export const PAGE_HEADER = 'x-hq-page'
/** The port of a Vite dev server to trust as well (`npm run frontend`, which proxies /api and /ws here): `HQ_DEV_UI=1` for
 *  Vite's 5173, or the port it picked (`HQ_DEV_UI=5174`). Unset: none. */
export function devPort(v: string | undefined): number | null {
  if (v === '1') return 5173
  const n = /^\d{3,5}$/.test(v ?? '') ? Number(v) : 0; return n > 0 && n < 65536 ? n : null
}
export const DEV_UI = devPort(process.env.HQ_DEV_UI)

/** The Host headers that name this server: `127.0.0.1:<port>` and `localhost:<port>` (and, in dev, Vite's). */
export const hosts = (port: number, dev: number | null): string[] =>
  [`127.0.0.1:${port}`, `localhost:${port}`, ...(dev ? [`127.0.0.1:${dev}`, `localhost:${dev}`] : [])]
/** The Host header names this server (or, in dev, Vite's), so a page on another name (DNS rebinding) is refused. */
export const hostOk = (host: string | undefined, port: number, dev: number | null = DEV_UI): boolean => !!host && hosts(port, dev).includes(host.toLowerCase())
/** The Origin, when sent, is HQ's own page (or, in dev, Vite's). */
export const originOk = (origin: string, port: number, dev: number | null = DEV_UI): boolean => hosts(port, dev).some((h) => origin === `http://${h}`)
const isJson = (type: string | undefined): boolean => /^application\/json\s*(;|$)/i.test(type ?? '')

export type Asked = { method?: string; headers: IncomingHttpHeaders }
/** Why the UI server refuses this request, or null to go on to the token check. `bearer`: it carries the right token in
 *  Authorization. `kind`: a page or file, an API call, or the WebSocket upgrade. */
export function refusal(req: Asked, port: number, kind: 'page' | 'api' | 'ws', bearer: boolean, dev: number | null = DEV_UI): string | null {
  const { host, origin } = req.headers
  if (!hostOk(host, port, dev)) return 'bad host'
  if (origin !== undefined && !originOk(origin, port, dev)) return 'bad origin'
  if (bearer || kind === 'page') return null
  // From here on only the cookie can vouch for it
  if (kind === 'ws') return origin === undefined ? 'no origin' : null // a browser always sends one on a WebSocket
  const method = (req.method ?? 'GET').toUpperCase()
  if (method === 'GET' || method === 'HEAD') return null // reads: another origin can't read the answer
  if (!isJson(req.headers['content-type'])) return 'changes must be sent as application/json'
  if (req.headers[PAGE_HEADER] !== '1') return `changes need the ${PAGE_HEADER} header`
  return null
}

/** Bug 522: why the hooks or the tools server (hooks.ts, mcp.ts) refuses this request, or null to go on. Asked first, before `/hello`, any token or any
 *  body. Their callers are programs on this machine: Claude Code's http hooks and the mod (`$.http.fetch`), agents' scripts (hookwait, turnwait, the
 *  tools relay, hqhello), tmux's curl. Each names the address HQ gave it, `127.0.0.1:<port>`, even through a proxy, and none sends an Origin or a
 *  Sec-Fetch-Site (Claude Code 2.1.322, Node's fetch and http, curl; checked 2026-12-03): only a browser does, on every request, an <img> too. So a
 *  request that names another host (DNS rebinding) or that a web page made is refused, whatever token it carries. */
export function agentRefusal(req: Asked, port: number): string | null {
  if (!hostOk(req.headers.host, port, null)) return 'bad host'
  if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) return 'not for web pages'
  return null
}
/** Bug 522: the MCP SDK's own Host check on the tools server's transport, a second layer under agentRefusal (SDK 1.32.1, which marks it deprecated in
 *  favour of a check like ours). Its Origin list can't say "none" (an empty one checks nothing), so that part is HQ's alone. */
export const sdkHostCheck = (port: number) => ({ enableDnsRebindingProtection: true, allowedHosts: hosts(port, null) })
