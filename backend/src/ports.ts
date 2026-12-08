// Bug 118: HQ never runs half-started. If another program holds one of HQ's ports, HQ stops at start-up and says which port and
// who holds it, instead of running on with no MCP or hooks server (agents' tools and hooks then reach the other program or nothing).
// Bug 434: the same for a port browsers and fetch refuse (badports.ts): the page there never opens, and fetch never reaches hooks or MCP there.
// Bug 491: a program on HQ's port on another address counts too. On a Mac one on all addresses (0.0.0.0 or ::) can listen beside HQ's 127.0.0.1;
// it gets nothing while HQ is up and everything sent to HQ while it is down (a restart): the page's login and agents' tokens. One on ::1 gets what
// is sent to localhost. So HQ listens on ::1 too, won't start beside a program on any of these addresses, and on a Mac looks for one every minute.
import fs from 'node:fs'
import net from 'node:net'
import type http from 'node:http'
import { badPort } from './badports.ts'
import { BIND, PORTS } from './config.ts'
import { CantTell, portHolders } from './procs.ts'
import { readState, type HooksAt, type KeeperState } from './keeper.ts'

export type PortName = keyof typeof PORTS
const ROLE: Record<PortName, string> = { ui: 'the page and its API', hooks: "agents' hooks", mcp: "agents' tools (MCP)" }
const ENV: Record<PortName, string> = { ui: 'HQ_UI_PORT', hooks: 'HQ_HOOKS_PORT', mcp: 'HQ_MCP_PORT' }
/** The exit code of a start-up stopped by a taken port, or one browsers refuse (the e2e harness tells it from other start-up failures by this). */
export const PORT_TAKEN_EXIT = 3

/** Why `port` can't be listened on (its error code, e.g. EADDRINUSE), or null when it can. Opens and closes a listener at once.
 *  On a Mac a program on all addresses (0.0.0.0, ::) doesn't stop a listen on 127.0.0.1, and 127.0.0.1 then reaches HQ, which is
 *  all HQ hands out, so that isn't a taken port. */
export function cantListen(port: number, host = BIND): Promise<string | null> {
  return new Promise((resolve) => {
    const s = net.createServer(); s.once('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? String(e)))
    s.listen(port, host, () => s.close(() => resolve(null)))
  })
}
/** Bug 491: HQ listens on 127.0.0.1 (BIND) and on ::1 (`alsoOnV6`). A program on any of these addresses on HQ's port gets what is sent to HQ: on ::1 what
 *  goes to localhost, on all addresses (0.0.0.0, ::) everything while HQ is down. BIND comes first: what the message names for a port is its first.
 *  :: before 0.0.0.0: a program on :: also keeps a listen on 0.0.0.0 off, and one on 0.0.0.0 doesn't keep :: off, so each is named by its own address. */
export const ADDRESSES = [BIND, '::1', '::', '0.0.0.0'] as const
/** A machine without IPv6 (some Linux containers): there is no ::1 or :: to listen on, so nobody else can either. */
const NO_SUCH_ADDRESS = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EPROTONOSUPPORT'])
export type Taken = { name: PortName; port: number; code: string; host?: string }
/** HQ's ports that can't be listened on now, with why, one each: on 127.0.0.1 for any reason, on another address only when a program holds it there
 *  (`host` says which address). */
export async function takenPorts(ports: Partial<Record<PortName, number>> = PORTS, hosts: readonly string[] = ADDRESSES): Promise<Taken[]> {
  const out: Taken[] = []
  for (const name of Object.keys(ports) as PortName[]) {
    for (const host of hosts) {
      const port = ports[name]!, code = await cantListen(port, host)
      if (code && (host === BIND || code === 'EADDRINUSE')) { out.push({ name, port, code, ...(host === BIND ? {} : { host }) }); break }
    }
  }
  return out
}
/** The address in words. */
const WHERE: Record<string, string> = { '::1': 'on ::1 (localhost on IPv6)', '0.0.0.0': 'on all IPv4 addresses (0.0.0.0)', '::': 'on all addresses (::)' }
/** What the user reads, one line per port. `holder` is lsof's answer ("node (pid 123)") or null. */
export function takenMessage(taken: (Taken & { holder: string | null })[]): string {
  const lines = taken.map(({ name, port, code, holder, host }) => code === 'EADDRINUSE'
    ? `  port ${port} (${ROLE[name]}, ${ENV[name]}) is in use ${host ? `${WHERE[host] ?? `on ${host}`} ` : ''}by ${holder ?? 'another program (lsof could not say which)'}`
    : `  port ${port} (${ROLE[name]}, ${ENV[name]}) can't be used: ${code}`)
  const elsewhere = taken.some((t) => t.host) ? ['HQ itself listens on 127.0.0.1 and ::1. A program on its port on another address gets what is sent to HQ while',
    'HQ is down (agents\' tokens and the page\'s login among it), or what is sent to localhost, so HQ won\'t start beside it.'] : []
  return [`HQ can't start: ${taken.length === 1 ? 'one of its ports is' : 'its ports are'} not free.`, ...lines, ...elsewhere,
    'If that is another HQ backend, this HQ is already running. Otherwise stop that program and start HQ again,',
    'or start HQ with the variable above set to a free port (agents that are already running keep the old port until they restart).'].join('\n')
}
/** Bug 434: HQ's ports that browsers and fetch refuse to connect to. All three count: the page is a browser's; hooks are reached by Claude Code's http
 *  hooks and its mod's `$.http.fetch` (fetch inside Claude Code), and both hooks and MCP by Node's fetch in HQ's own tests and tools. */
export function refusedPorts(ports: Record<PortName, number> = PORTS): { name: PortName; port: number }[] {
  return (Object.keys(ports) as PortName[]).filter((name) => badPort(ports[name])).map((name) => ({ name, port: ports[name] }))
}
/** What the user reads for those, one line per port. */
export function refusedMessage(refused: { name: PortName; port: number }[]): string {
  const one = refused.length === 1
  return [`HQ can't start: web browsers and fetch refuse to connect to ${one ? 'one of its ports' : 'some of its ports'}.`,
    ...refused.map(({ name, port }) => `  port ${port} (${ROLE[name]}, ${ENV[name]})`),
    `Start HQ with ${one ? 'that variable' : 'those variables'} set to another port, or unset to use the default.`,
    'Refused ports include 6000, 6665–6669 and 10080 (the Fetch standard\'s list of bad ports).'].join('\n')
}
/** Not HQ itself: this backend, or its hooks port's keeper (Bug 543), which holds 127.0.0.1 and ::1 of that port. */
const notHq = (pid: number): boolean => pid !== process.pid && pid !== readState()?.pid
/** Says why and ends the process. A sync write: the backend's output goes through `| tee`, and `process.exit` drops async writes. A port taken on
 *  127.0.0.1 names whoever holds it there (the keeper of an HQ that runs already, too); one on all addresses (`host`) names the program beside HQ's. */
export async function stop(taken: Taken[]): Promise<never> {
  const holder = async (t: Taken) => {
    const h = (await portHolders(t.port)).find((x) => t.host ? notHq(x.pid) : x.pid !== process.pid); return h ? `${h.cmd} (pid ${h.pid})` : null // not HQ's own 127.0.0.1
  }
  const unknown = (e: unknown) => e instanceof CantTell ? `another program (\`${e.cmd}\` ${e.why}, so HQ couldn't say which)` : null // Bug 584
  const withHolder = await Promise.all(taken.map(async (t) => ({ ...t, holder: t.code === 'EADDRINUSE' ? await holder(t).catch(unknown) : null })))
  fs.writeSync(2, takenMessage(withHolder) + '\n')
  process.exit(PORT_TAKEN_EXIT)
}
/** Before HQ touches anything (database, agents, leftovers): a second HQ on the same home must not recover or sweep the first's agents. A refused port
 *  stops it first, without a listen. Bug 543: `kept`, HQ's own keeper holds the hooks port (keeper.ts keptHooksPort) and no backend is behind it, so
 *  only a program on all addresses beside it counts there (a Mac lets one listen). With a backend behind it, `kept` is null: the port counts as taken. */
export async function stopIfPortsTaken(o: { kept?: KeeperState | null } = {}): Promise<void> {
  const refused = refusedPorts(); if (refused.length) { fs.writeSync(2, refusedMessage(refused) + '\n'); process.exit(PORT_TAKEN_EXIT) } // Bug 434
  const taken = await takenPorts(o.kept ? { ui: PORTS.ui, mcp: PORTS.mcp } : PORTS)
  if (o.kept) taken.push(...await othersOnPorts({ hooks: PORTS.hooks }))
  if (taken.length) await stop(taken)
}
/** Bug 491: the same server on ::1 as well, so no other program can listen there and get what is sent to localhost: each connection made there is handed to
 *  `srv` as its own (requests and WebSocket upgrades alike). On a machine without IPv6 its listen fails, and `listening` takes that as fine. */
export function alsoOnV6(srv: http.Server, port: number): net.Server {
  const v6 = net.createServer((sock) => { srv.emit('connection', sock) }); v6.listen(port, '::1'); return v6
}
/** Resolves once `srv` listens (null), or with why it can't. On another address than 127.0.0.1 (`host`), no such address here counts as fine. */
const listening = (srv: net.Server, name: PortName, port: number, host?: string): Promise<Taken | null> => new Promise((resolve) => {
  if (srv.listening) return resolve(null)
  const onError = (e: NodeJS.ErrnoException) => {
    srv.off('listening', onListening)
    resolve(host && NO_SUCH_ADDRESS.has(e.code ?? '') ? null : { name, port, code: e.code ?? String(e), ...(host ? { host } : {}) })
  }
  const onListening = () => { srv.off('error', onError); resolve(null) }
  srv.once('error', onError); srv.once('listening', onListening)
})
/** Waits until each server listens, on 127.0.0.1 and (Bug 491) on ::1. A port taken since `stopIfPortsTaken` ends HQ the same way, before any loop starts.
 *  Bug 543: the hooks server listens on its keeper's socket instead when `hooksAt` says so: the keeper holds the port on both addresses. */
export async function listeningOrStop(servers: Record<PortName, http.Server>, hooksAt: HooksAt = { port: PORTS.hooks }): Promise<void> {
  const names = Object.keys(servers) as PortName[]
  const onPort = (name: PortName) => name !== 'hooks' || 'port' in hooksAt
  const results = await Promise.all(names.flatMap((name) => [listening(servers[name], name, PORTS[name]),
    ...(onPort(name) ? [listening(alsoOnV6(servers[name], PORTS[name]), name, PORTS[name], '::1')] : [])]))
  const taken = results.filter((r) => r !== null); if (taken.length) await stop(taken)
}
/** Bug 491: on a Mac a program can start listening on HQ's port on all addresses (0.0.0.0 or ::) while HQ runs: it gets nothing until HQ is next down,
 *  then everything. Who does, now, by port: a quick listen on each of those addresses, which HQ's own listeners (127.0.0.1, ::1) don't block there
 *  (measured on macOS 15). Not on Linux: there a listener on 127.0.0.1 keeps every other program off 0.0.0.0 and :: on that port. */
export async function othersOnPorts(ports: Partial<Record<PortName, number>> = PORTS, platform = process.platform): Promise<Taken[]> {
  if (platform !== 'darwin') return []
  const out: Taken[] = []
  for (const name of Object.keys(ports) as PortName[]) {
    const port = ports[name]!
    for (const host of ['::', '0.0.0.0']) { if (await cantListen(port, host) === 'EADDRINUSE') { out.push({ name, port, code: 'EADDRINUSE', host }); break } }
  }
  return out
}
/** What the user reads when `othersOnPorts` finds some: one notice, each program once with its ports. `holder` as in takenMessage. */
export function othersMessage(found: (Taken & { holder: string | null })[]): string {
  const groups = new Map<string, { who: string; where: string; ports: number[] }>()
  for (const t of found) {
    const who = t.holder ?? 'a program lsof could not name', where = WHERE[t.host ?? ''] ?? '', g = groups.get(`${who}|${where}`)
    if (g) g.ports.push(t.port); else groups.set(`${who}|${where}`, { who, where, ports: [t.port] })
  }
  const each = [...groups.values()].map((g) => `${g.who} on ${g.ports.length === 1 ? 'port' : 'ports'} ${g.ports.join(', ')}, ${g.where}`)
  return `Another program listens on HQ's ${found.length === 1 ? 'port' : 'ports'}: ${each.join('; ')}. While HQ runs it gets nothing, but while HQ is down `
    + '(a restart) it would get what is sent to HQ, agents\' tokens among it. Stop that program before HQ next restarts; HQ won\'t start while it is there.'
}
/** Bug 491: looks every `everyMs` (and once now) for `othersOnPorts`: `found` is told what to say when there are some and it changed (a notice the user
 *  ticked off doesn't come back every minute), `gone` when there are none any more. Ends with HQ (the timer doesn't hold it open), or with `stop`. */
export function watchOtherAddresses(found: (message: string) => void, gone: () => void, everyMs = 60_000, ports: Record<PortName, number> = PORTS) {
  let busy = false, said: string | null = null, looks = 0
  const look = async () => {
    if (busy) return; busy = true
    try {
      const now = await othersOnPorts(ports); if (!now.length) { said = null; return gone() }
      const holder = async (port: number) => { const h = (await portHolders(port, 'listening').catch(() => [])).find((x) => notHq(x.pid)); return h ? `${h.cmd} (pid ${h.pid})` : null }
      const words = othersMessage(await Promise.all(now.map(async (t) => ({ ...t, holder: await holder(t.port) })))); if (words !== said) { said = words; found(words) }
    } finally { busy = false; looks++ }
  }
  void look().catch(() => {}); const timer = setInterval(() => { void look().catch(() => {}) }, everyMs); timer.unref()
  return { stop: () => clearInterval(timer), looks: () => looks } // looks: how many have ended (for tests)
}
