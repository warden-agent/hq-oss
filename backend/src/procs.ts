// Other programs on this machine: which one holds a port, and stopping what still runs inside a folder. Uses lsof and ps.
import { execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { real, sleep } from './util.ts'

/** Bug 584: how long HQ waits for one `ps` or `lsof` (`HQ_PROCS_LIMIT_MS`, else 10 s). lsof can hang on a network mount that stopped answering, and ps
 *  takes seconds on a busy Mac; nothing HQ does with either may wait for ever. */
export const toolLimitMs = (): number => { const v = Number(process.env.HQ_PROCS_LIMIT_MS); return v > 0 && Number.isFinite(v) ? v : 10_000 }
/** What one ps or lsof gave. `ok`: it exited 0 (lsof exits 1 when nothing matches, ps when a pid is gone). `cant`: why its output can't be read
 *  (it didn't answer in time, or gave more than HQ reads), and `out` is then empty: a cut-off listing would read as "those programs are gone". */
export type Ran = { ok: boolean; out: string; missing: boolean; cant: string | null }
/** Bug 584: runs ps or lsof with a time limit. It resolves when the limit is up even if the program never ends (one stuck in the kernel on a hung mount
 *  can't be killed, and a child it left can keep its output open), and that program is then left to end by itself: killed, and its output let go. */
export function runTool(cmd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<Ran> {
  return new Promise((resolve) => {
    let over = false; const ms = toolLimitMs()
    const end = (r: Ran) => { if (over) return; over = true; clearTimeout(limit); resolve(r) }
    const child = execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, killSignal: 'SIGKILL', ...(env ? { env } : {}) }, (err, stdout) => {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return end({ ok: false, out: '', missing: false, cant: 'gave more output than HQ reads' })
      end({ ok: !err, out: String(stdout ?? ''), missing: code === 'ENOENT', cant: null })
    })
    const limit = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* gone */ }
      child.stdout?.destroy(); child.stderr?.destroy(); child.unref()
      end({ ok: false, out: '', missing: false, cant: `didn't answer within ${ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`}` })
    }, ms)
  })
}
/** Bug 584: HQ couldn't tell what ps or lsof would have said. Never read as "nothing there" (nobody holds the port, the process is gone): each caller
 *  decides what is safe when it can't tell. */
export class CantTell extends Error {
  readonly cmd: string; readonly why: string
  constructor(cmd: string, why: string) {
    super(`HQ couldn't check which programs are running: \`${cmd}\` ${why}. Try again.`); this.name = 'CantTell'; this.cmd = cmd; this.why = why
  }
}
/** ps or lsof's output; throws CantTell when it couldn't be read. */
const out = async (cmd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> => {
  const r = await runTool(cmd, args, env); if (r.cant) throw new CantTell(cmd, r.cant)
  return r.out
}

/** lsof's program name for people: on Linux it gives node's thread name. */
const program = (c: string): string => c.replace(/-MainThread$/, '')
/** Bug 357: the processes with a TCP socket whose own end is on `port`, from lsof's `-iTCP:<port> -Fpcn` listing, each once: a listener, one bound
 *  there but not listening (lsof says CLOSED, not LISTEN: HQ's busy check finds the port taken, and a LISTEN-only lookup named nobody), or the near end
 *  of a connection made from that port. Not a program connected *to* the port (a browser on the app): its `n` line is `<its own end>-><the port>`.
 *  On Linux lsof can't place a bound socket that doesn't listen (it isn't in /proc/net/tcp), so that one stays unnamed there, as before. */
export function boundTo(listing: string, port: number): { pid: number; cmd: string }[] {
  const found = new Map<number, { pid: number; cmd: string }>(); let cur: { pid: number; cmd: string } | null = null
  for (const l of listing.split('\n')) {
    if (l.startsWith('p')) cur = { pid: Number(l.slice(1)), cmd: 'a program' }
    else if (l.startsWith('c') && cur) cur.cmd = program(l.slice(1))
    else if (l.startsWith('n') && cur && cur.pid > 0 && Number(/:(\d+)$/.exec(l.slice(1).split('->')[0]!)?.[1]) === port) found.set(cur.pid, cur)
  }
  return [...found.values()]
}
const bound = async (port: number) => boundTo(await out('lsof', ['-nP', `-iTCP:${port}`, '-Fpcn']), port)
/** The program holding this TCP port, e.g. "python3.1 (pid 55557)", or null: listening there, or bound there without listening (Bug 357). */
export async function portHolder(port: number): Promise<string | null> {
  const h = (await bound(port))[0]
  return h ? `${h.cmd} (pid ${h.pid})` : null
}

/** A process holding a port: its id, process group, program name and working folder (null when lsof can't see it). */
export type Holder = { pid: number; pgid: number | null; cmd: string; cwd: string | null }
/** Every process holding this TCP port (a `--reload` server has two: the watcher and its worker). `only`: 'bound' (who to name when the port is taken,
 *  and to stop for the user) counts a socket bound there that doesn't listen too (Bug 357); 'listening' only what answers there (Bug 44's check of
 *  whose page the preview shows: a bound socket answers nothing, and on macOS an app can listen beside it). */
export async function portHolders(port: number, only: 'bound' | 'listening' = 'bound'): Promise<Holder[]> {
  const found: { pid: number; cmd: string }[] = []
  if (only === 'bound') found.push(...await bound(port))
  else {
    for (const l of (await out('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'])).split('\n')) {
      if (l.startsWith('p')) found.push({ pid: Number(l.slice(1)), cmd: 'a program' })
      else if (l.startsWith('c') && found.length) found.at(-1)!.cmd = program(l.slice(1))
    }
  }
  const ps = [...new Map(found.filter((x) => x.pid > 0).map((x) => [x.pid, x])).values()]; if (!ps.length) return []
  const cwds = new Map<number, string>(); let pid = 0
  for (const l of (await out('lsof', ['-a', '-p', ps.map((x) => x.pid).join(','), '-d', 'cwd', '-Fpn'])).split('\n')) {
    if (l.startsWith('p')) pid = Number(l.slice(1)); else if (l.startsWith('n') && pid) cwds.set(pid, l.slice(1))
  }
  return Promise.all(ps.map(async (x) => ({ ...x, pgid: await pgidOf(x.pid), cwd: cwds.get(x.pid) ?? null })))
}

/** Bug 410: is this working folder inside one of HQ's own throwaway test checkouts (testrun.ts testWorktree: `<repo>/.claude/worktrees/hq-test-<key>`)? */
export const inTestCopy = (cwd: string | null): boolean => !!cwd && /(^|\/)\.claude\/worktrees\/hq-test-[^/]+(\/|$)/.test(cwd)
/** Bug 44: may the preview show what answers on its port? `group` is the preview's process group (its supervisor's). `show`:
 *  this app listens there and nothing else does. `clash`: another program listens on the same port too (one
 *  on 127.0.0.1 and one on all addresses can share it, and localhost may reach either), so the page could be that one.
 *  `wait`: only something else is there so far, and this app may still be starting; after `patience` ms that is shown anyway
 *  (a port Docker forwards is never in the preview's group). Bug 410: never HQ's own test copy of an app (its folder is a test checkout): that is never
 *  this app, and it ends by itself. And lsof seeing nobody is waited for too: the reply may have come from a program that has just gone (a test copy as
 *  its run ended), and the next look finds this app's own; after `patience` it is shown, for a machine whose lsof can't see the app. */
export function whoAnswers(holders: Holder[], group: number | null, waited: number, patience = 15_000): { kind: 'show' } | { kind: 'wait' } | { kind: 'clash'; others: Holder[] } {
  const mine = holders.filter((h) => group !== null && h.pgid === group), others = holders.filter((h) => !mine.includes(h))
  if (mine.length) return others.length ? { kind: 'clash', others } : { kind: 'show' }
  if (others.some((h) => inTestCopy(h.cwd))) return { kind: 'wait' }
  return waited < patience ? { kind: 'wait' } : { kind: 'show' }
}

/** Whose a port holder is, from its working folder (Bug 42). `hq`: a Launch helper's leftover in this repo's launch-*
 *  worktree, which HQ may stop on one click; `project`: anything else in this repo's folder (the user's own dev server, say);
 *  `repo`: another repo HQ knows; `other`: anywhere else. `name` is what the user reads. */
export type Whose = { kind: 'hq' | 'project' | 'repo' | 'other'; name: string }
export function whose(cwd: string | null, repos: { id: string; name: string; path: string }[], repoId: string, home = os.homedir()): Whose {
  const inside = (dir: string) => !!cwd && (cwd === dir || cwd.startsWith(dir + path.sep))
  const r = repos.filter((x) => inside(x.path)).sort((a, b) => b.path.length - a.path.length)[0]
  if (!r) return { kind: 'other', name: !cwd ? 'an unknown folder' : inside(home) ? `~${cwd.slice(home.length)}` : cwd }
  if (r.id !== repoId) return { kind: 'repo', name: r.name }
  const rel = path.relative(r.path, cwd!)
  if (/^\.claude\/worktrees\/launch-[^/]+(\/|$)/.test(rel)) return { kind: 'hq', name: `an old Launch helper run of ${r.name}` }
  return { kind: 'project', name: rel ? `${r.name}/${rel}` : r.name }
}

/** Each process's working folder from lsof's `-d cwd -Fpn` listing. A folder since removed still names its old path (Linux adds
 *  " (deleted)", which is dropped). */
export function cwdsOf(listing: string): Map<number, string> {
  const cwds = new Map<number, string>(); let pid = 0
  for (const l of listing.split('\n')) {
    if (l.startsWith('p')) pid = Number(l.slice(1))
    else if (l.startsWith('n') && pid) cwds.set(pid, l.slice(1).replace(/ \(deleted\)$/, ''))
  }
  return cwds
}
/** ps's elapsed time, `[[dd-]hh:]mm:ss`, in ms (whole seconds, so a start worked out from it is up to a second late). */
export function elapsedMs(etime: string): number {
  const [days, clock] = etime.includes('-') ? etime.split('-') as [string, string] : ['0', etime]
  const [s = 0, m = 0, h = 0] = clock.split(':').map(Number).reverse()
  return (((Number(days) * 24 + h) * 60 + m) * 60 + s) * 1000
}
/** Bug 319: how HQ asks ps when a process began: `lstart`, the date itself (last in the fields: it holds spaces), never "now less the elapsed
 *  time", which was late by however long ps took to answer (up to 2.8 s on a busy Mac). Read in English (macOS prints it in the user's language)
 *  and in UTC (no daylight-saving hour that comes twice), on a Mac and on Linux (procps prints `%a %b %e %H:%M:%S %Y` too). */
export const psEnv = (): NodeJS.ProcessEnv => ({ ...process.env, LC_ALL: 'C', TZ: 'UTC0' })
const MONTHS = 'JanFebMarAprMayJunJulAugSepOctNovDec'
/** ps's `lstart` read with psEnv, as its fields (`Fri Nov  6 22:45:58 2026`), in ms; NaN when it isn't one (a `-`). Whole seconds, cut down:
 *  up to a second early on a Mac, up to two on Linux (whose boot time is whole seconds too), never late. */
export function lstartMs(f: string[]): number {
  const [, mon = '', day, clock = '', year] = f, m = MONTHS.indexOf(mon), [h, min, s] = clock.split(':').map(Number)
  if (f.length !== 5 || mon.length !== 3 || m % 3 || clock.split(':').length !== 3) return NaN
  return Date.UTC(Number(year), m / 3, Number(day), h, min, s)
}
/** Bug 576: whether a working folder lsof gave is `dir` or inside it. lsof names a folder by its real path, and `dir` may go through a link (a project
 *  under /tmp, which is /private/tmp on a Mac; a project's `.claude` that is a link), so `dir` counts by its real path as well as by the one given. The
 *  folders above it are resolved, the folder itself never: one swapped for a link (Bug 509) must not name where it points, whose programs aren't HQ's. */
export function inFolder(dir: string): (cwd: string | undefined) => boolean {
  const d = path.resolve(dir), names = [...new Set([d, path.join(real(path.dirname(d)), path.basename(d))])]
  return (cwd) => !!cwd && names.some((n) => cwd === n || cwd.startsWith(n + path.sep))
}
/** Process ids whose working folder is `dir` or inside it (inFolder), from lsof's `-d cwd -Fpn` listing. */
export function pidsUnder(listing: string, dir: string): number[] {
  const inside = inFolder(dir)
  return [...cwdsOf(listing)].filter(([, cwd]) => inside(cwd)).map(([pid]) => pid)
}
/** Each process's listening TCP ports, from lsof's `-iTCP -sTCP:LISTEN -Fpn` listing (`n` lines: 127.0.0.1:3180, *:3180, [::1]:3180). */
export function listenPorts(listing: string): Map<number, number[]> {
  const ports = new Map<number, number[]>(); let pid = 0
  for (const l of listing.split('\n')) {
    if (l.startsWith('p')) pid = Number(l.slice(1))
    else if (l.startsWith('n') && pid) {
      const port = Number(/:(\d+)$/.exec(l)?.[1]); if (!port) continue
      const had = ports.get(pid) ?? []; if (!had.includes(port)) ports.set(pid, [...had, port])
    }
  }
  return ports
}
/** Bug 226: what listens on a TCP port from inside `dir` (a Launch helper's test servers), except `spare` groups and HQ's own. */
export async function listenersUnder(dir: string, spare: number[] = []): Promise<{ pid: number; pgid: number; port: number }[]> {
  const ports = listenPorts(await out('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'])); if (!ports.size) return []
  const keep = new Set([...spare, (await pgidOf(process.pid)) ?? -1]), found = []
  for (const pid of pidsUnder(await out('lsof', ['-a', '-p', [...ports.keys()].join(','), '-d', 'cwd', '-Fpn']), dir)) {
    const g = await pgidOf(pid); if (!g || keep.has(g)) continue
    for (const port of ports.get(pid) ?? []) found.push({ pid, pgid: g, port })
  }
  return found
}
/** The processes still in process group `pgid` (pgrep -g leaves some out, so this reads ps). */
export const groupPids = async (pgid: number): Promise<number[]> =>
  (await out('ps', ['-axo', 'pid=,pgid='])).split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter(([p, g]) => p && g === pgid).map(([p]) => p!)
/** The process group of `pid`, or null when it's gone. */
export const pgidOf = async (pid: number): Promise<number | null> => { const g = Number((await out('ps', ['-o', 'pgid=', '-p', String(pid)])).trim()); return g > 0 ? g : null }

export type Proc = { pid: number; ppid: number; pgid: number; uid: number; tty: string; stat: string; start: number }
export const PS = 'pid=,ppid=,pgid=,uid=,tty=,stat=,lstart='
/** `ps -axo` with the fields of PS, read with psEnv: fixed ones only (macOS's comm is a path and can hold spaces). `start` is when the process
 *  began, from ps's own date for it (Bug 319: whole seconds, so up to a second or two early, however long ps took; `now` when ps doesn't say). */
export const parsePs = (s: string, now = Date.now()): Proc[] => s.split('\n').map((l) => l.trim().split(/\s+/)).filter((f) => f.length >= 7 && Number(f[0]) > 0)
  .map(([pid, ppid, pgid, uid, tty, stat, ...began]) => { const ms = lstartMs(began)
    return { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), uid: Number(uid), tty: tty!, stat: stat!, start: Number.isFinite(ms) ? ms : now } })
/** Every process, from one ps with the fields of PS. */
export const allProcs = async (): Promise<Proc[]> => parsePs(await out('ps', ['-axo', PS], psEnv()))
export const noTty = (p: Pick<Proc, 'tty'>): boolean => /^\?+$/.test(p.tty) // macOS shows ??, Linux ?
export const zombie = (p: Pick<Proc, 'stat'>): boolean => p.stat.startsWith('Z')
type Seen = Pick<Proc, 'pid' | 'pgid' | 'start'>
/** Bug 537: is this the process HQ looked at, not a new one that got its pid since: the same pid with the same start date. A delayed signal (a SIGKILL after
 *  the grace) goes only to what this says. */
export const stillThere = (was: Seen, now: Seen[]): boolean => now.some((p) => p.pid === was.pid && p.start === was.start)
/** Bug 537: is process group `g` still the one HQ looked at: one of the processes it had then is still in it. A group whose processes have all ended is gone,
 *  and its number may lead a new process's group by now. */
export const sameGroup = (g: number, was: Seen[], now: Seen[]): boolean => was.some((p) => p.pgid === g && now.some((n) => n.pgid === g && n.pid === p.pid && n.start === p.start))

/** Bug 537: these processes' own line: each of them, what started it (its parent, that one's parent, and so on) and everything it started. */
export function lineOf(procs: Pick<Proc, 'pid' | 'ppid'>[], pids: number[]): Set<number> {
  const parent = new Map(procs.map((p) => [p.pid, p.ppid])), kids = new Map<number, number[]>(), up = new Set<number>(), down = new Set<number>()
  for (const p of procs) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p.pid])
  for (const pid of pids) { for (let p: number | undefined = pid; p && p > 1 && !up.has(p); p = parent.get(p)) up.add(p) }
  const todo = [...pids]; while (todo.length) { const p = todo.pop()!; for (const k of kids.get(p) ?? []) if (!down.has(k)) { down.add(k); todo.push(k) } }
  return new Set([...up, ...down])
}
/** Bug 537: the process groups that are wholly a folder's: every live process in the group is this user's, has no terminal, and works in `dir` (by
 *  `cwds`, inFolder: Bug 576) or was started, at any depth, by one that does. A group with anything else in it is left whole: the user's editor, whose language server works
 *  there; a shell the user `cd`'d in (it has a terminal); a program of theirs that started a server there in its own group. Never a `keep` group, or 1. */
export function groupsUnder(procs: Proc[], cwds: Map<number, string>, dir: string, keep: Set<number>, uid: number): number[] {
  const live = procs.filter((p) => !zombie(p)), kids = new Map<number, Proc[]>(), at = inFolder(dir), inside = (pid: number) => at(cwds.get(pid))
  for (const p of live) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p])
  const ok = (p: Proc) => p.uid === uid && noTty(p), under = new Set<number>(), todo = live.filter((p) => ok(p) && inside(p.pid))
  while (todo.length) { const p = todo.pop()!; if (under.has(p.pid)) continue; under.add(p.pid); todo.push(...(kids.get(p.pid) ?? []).filter(ok)) }
  return [...new Set(live.filter((p) => under.has(p.pid)).map((p) => p.pgid))].filter((g) => g > 1 && !keep.has(g) && live.every((p) => p.pgid !== g || under.has(p.pid)))
}
/** Stops every process group that is wholly `dir`'s (groupsUnder), except `spare` groups (and HQ's own): SIGTERM, then SIGKILL after 2 s to those groups
 *  still the ones it looked at (Bug 537). The Launch helper's test servers outlive it this way: its sandbox won't let it kill them, and they're orphaned
 *  when its shell ends (spike 2026-10-30), so they'd hold the ports HQ's real run needs. Returns the groups signalled. One ps of everything and one lsof
 *  of this user's processes with no terminal (not of every process, as before); a second ps only when something was signalled. */
export async function killUnder(dir: string, spare: number[] = []): Promise<number[]> {
  const procs = await allProcs(), uid = process.getuid?.() ?? -1
  const keep = new Set([...spare, procs.find((p) => p.pid === process.pid)?.pgid ?? -1])
  const ask = procs.filter((p) => p.uid === uid && noTty(p) && !zombie(p) && p.pid !== process.pid).map((p) => p.pid); if (!ask.length) return []
  const groups = groupsUnder(procs, cwdsOf(await out('lsof', ['-a', '-d', 'cwd', '-p', ask.join(','), '-Fpn'])), dir, keep, uid)
  for (const g of groups) { try { process.kill(-g, 'SIGTERM') } catch { /* gone */ } }
  if (groups.length) {
    await sleep(2000)
    const now = await allProcs().catch(() => []) // Bug 584: a ps that couldn't tell kills nothing more (a group's number may be someone else's by now)
    for (const g of groups) if (sameGroup(g, procs, now)) { try { process.kill(-g, 'SIGKILL') } catch { /* stopped */ } }
  }
  return groups
}

// Bug 547: on a Mac a program a sandboxed run starts can leave the run's process group (a session of its own: Node's `detached`, Python's os.setsid) and
// its folder, and live on after the run, still able to write the checkout. Its environment still holds the mark HQ gave the run, and macOS's `ps -E` shows
// the environment a process of the user's started with. (Linux needs none of this: bubblewrap's own process namespace ends with the run.)
/** The name of the environment variable that marks every process of one sandboxed run: `<backend pid>-<random>`. */
export const RUN_MARK = 'HQRUN_MARK' // not HQ_…: a run gets no variable of HQ's own (testrun.test.ts)
export const newRunMark = (): string => `${process.pid}-${randomBytes(8).toString('hex')}`
const MARKED = new RegExp(`(?:^|\\s)${RUN_MARK}=(\\d+)-([0-9a-f]{16})(?=\\s|$)`)
/** The processes of user `uid` (never `self`) whose mark `which` takes, from `ps -axww -E -o pid=,uid=,command=`: its command, its arguments, then its
 *  environment. A mark in the arguments counts too: only a run's own processes know one, and only theirs can carry it. */
export function markedIn(listing: string, uid: number, which: (backend: number, mark: string) => boolean, self = process.pid): number[] {
  return listing.split('\n').flatMap((l) => {
    const [, pid, u, rest] = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(l) ?? []
    const m = rest !== undefined ? MARKED.exec(rest) : null
    return m && Number(u) === uid && Number(pid) !== self && which(Number(m[1]), `${m[1]}-${m[2]}`) ? [Number(pid)] : []
  })
}
const MARK_PS = ['-axww', '-E', '-o', 'pid=,uid=,command=']
const killAll = (pids: number[]): void => { for (const p of pids) { try { process.kill(p, 'SIGKILL') } catch { /* gone */ } } }
/** Ends every process still carrying run mark `mark`, at once (the run is over: its own group was killed already). Looks again until none is left (one
 *  could have started another meanwhile), at most five times. How many it ended. macOS only; elsewhere 0. */
export async function endMarked(mark: string): Promise<number> {
  if (process.platform !== 'darwin') return 0
  const uid = process.getuid?.() ?? -1; let ended = 0
  for (let round = 0; round < 5; round++) {
    const look = await runTool('ps', MARK_PS); if (look.cant) break // Bug 584: ends what it could; the next sweep (start-up, exit) looks again
    const pids = markedIn(look.out, uid, (_b, m) => m === mark); if (!pids.length) break
    killAll(pids); ended += pids.length
  }
  return ended
}
const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }
/** At start-up and on the way down: ends the marked processes of runs whose backend is gone (`all`: this backend's too, as it goes). A backend that died
 *  mid-run never got to end them. Synchronous (it runs in the exit handler). How many it ended. */
export function sweepMarked(o: { all?: boolean } = {}): number {
  if (process.platform !== 'darwin') return 0
  let listing = '' // Bug 584: a ps that takes too long is killed, and nothing is ended (it runs at start-up and in the exit handler)
  try { listing = execFileSync('ps', MARK_PS, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: toolLimitMs(), killSignal: 'SIGKILL' }) } catch { return 0 }
  const pids = markedIn(listing, process.getuid?.() ?? -1, (b) => (o.all && b === process.pid) || (b !== process.pid && !pidAlive(b)))
  killAll(pids); return pids.length
}
