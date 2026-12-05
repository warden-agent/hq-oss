// Bug 535: where a host the user allows for a project's agents points. Claude Code's sandbox proxy matches a host by its name and then connects to whatever
// that name resolves to, with no check of the address (real 2.1.322, 2026-12-03, a throwaway probe script: with `127.0.0.1.nip.io` on an
// engineer's list, a CONNECT to it reached a listener on 127.0.0.1, while the bare address, off the list, was refused). The proxy runs outside the
// sandbox, so a name that points at the user's router, a NAS or another machine (`192.168.1.1.nip.io`, any domain's record, a cloud machine's
// 169.254.169.254) would take an engineer onto the user's network, which the sandbox otherwise keeps it off: its own direct connections reach only
// this Mac's addresses. So HQ looks the name up as the user allows it and refuses one that points there. Not covered: a name whose answer changes later
// (DNS rebinding); only the proxy could check that, as it connects.
import dns from 'node:dns'
import net from 'node:net'

const V4: [string, number][] = [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] // the Mac itself, private and shared (Tailscale) networks, link-local, multicast and reserved
const LOCAL = new net.BlockList()
for (const [a, p] of V4) { LOCAL.addSubnet(a, p, 'ipv4'); LOCAL.addSubnet(`64:ff9b::${a}`, 96 + p, 'ipv6') } // NAT64's spelling of each (IPv4-mapped is checked as IPv4)
for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as [string, number][]) LOCAL.addSubnet(a, p, 'ipv6')

/** An address on this computer or the user's own network (or none that is reachable on the internet). */
export function localAddress(ip: string): boolean {
  const kind = net.isIP(ip); return kind === 4 ? LOCAL.check(ip, 'ipv4') : kind === 6 ? LOCAL.check(ip, 'ipv6') : false
}
export type Lookup = (host: string) => Promise<string[]>
const systemLookup: Lookup = async (host) => (await dns.promises.lookup(host, { all: true, verbatim: true })).map((a) => a.address)
/** How long HQ waits for an answer before it lets the host through as it did before (offline, a slow resolver). */
export const LOOKUP_MS = 3000

/** Why HQ won't allow `host` because of where it points now, in the user's words, or null. A name that doesn't resolve (offline, a typo, a resolver
 *  that drops private answers) or answers too late is allowed as before: the proxy can't reach anything through it either, as long as that holds. */
export async function addressProblem(host: string, lookup: Lookup = systemLookup, ms = LOOKUP_MS): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<string[]>((resolve) => { timer = setTimeout(() => resolve([]), ms); timer.unref() })
  const addrs = await Promise.race([lookup(host).catch(() => [] as string[]), late]).finally(() => clearTimeout(timer))
  const hit = addrs.find(localAddress)
  return hit ? `${host} points at ${hit}, an address on this computer or your own network: HQ keeps agents off your network.` : null
}
