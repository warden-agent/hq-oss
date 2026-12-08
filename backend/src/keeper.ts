// Bug 543: HQ's hooks port is held by a small process of its own (portkeeper.mjs) that outlives the backend, so no other program can take the port
// while the backend restarts and get agents' tokens from Claude Code's http hooks (which can't check who answers, as HQ's own scripts do: Bug 491).
// The backend listens on a Unix socket in the folder of HQ's tmux socket (the user's alone: tmux insists on it) and the keeper hands it each
// connection. This file finds the keeper at start-up, starts one when there is none, and starts it again if it ends while the backend runs.
// HQ_HOOKS_KEEPER=off: the backend listens on the hooks port itself, as before (the port is then free while it restarts).
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { PATHS, PORTS } from './config.ts'
import { backendThere } from './portkeeper.mjs'
import { portHolders } from './procs.ts'
import { socket } from './tmux.ts'

export const KEEPER_FILE = path.join(import.meta.dirname, 'portkeeper.mjs')
export const KEEPER_STATE = path.join(PATHS.home, 'hooks-keeper.json')
/** What the keeper wrote once it listened: its process, the port it holds, the backend socket it hands connections to, the code it runs. */
export type KeeperState = { pid: number; port: number; sock: string; version: string }
/** Where the backend's hooks server listens: the keeper's socket, or the port itself (keeper off, or no private folder for the socket). */
export type HooksAt = { sock: string } | { port: number }
/** How the user sees the keeper's own exit for a taken port (ports.ts PORT_TAKEN_EXIT; portkeeper.mjs TAKEN). */
const TAKEN = 3

export const keeperOff = (env: NodeJS.ProcessEnv = process.env): boolean => /^(off|0|no|false)$/i.test(env.HQ_HOOKS_KEEPER ?? '')
/** The files the keeper runs: itself and (Bug 590) the connection cap it imports. */
export const KEEPER_CODE = [KEEPER_FILE, path.join(import.meta.dirname, 'conncap.mjs')]
/** The keeper's code, by a short hash: a backend whose keeper runs other code (an update) starts it again. */
export const keeperVersion = (): string => { const h = createHash('sha256'); for (const f of KEEPER_CODE) h.update(fs.readFileSync(f)); return h.digest('hex').slice(0, 12) }
/** The backend's socket: next to HQ's tmux socket, one per HQ home (several HQs can share a tmux folder). A short path: a socket's must fit in 104 bytes. */
export const backendSock = (tmuxSock: string = socket(), home: string = PATHS.home): string =>
  path.join(path.dirname(tmuxSock), `hq-hooks-${createHash('sha256').update(path.resolve(home)).digest('hex').slice(0, 8)}.sock`)
/** A Unix socket's path, with its end byte, must fit in 104 bytes on a Mac (108 on Linux). */
const SOCK_PATH_MAX = 103
/** Why `sock` can't be used, or null: too long a path, or a folder that isn't this user's alone (anyone who can write there could put a socket of
 *  their own in its place and get what the keeper hands on). */
export function sockProblem(sock: string, uid: number | undefined = process.getuid?.()): string | null {
  if (Buffer.byteLength(sock) > SOCK_PATH_MAX) return `its path ${sock} is longer than ${SOCK_PATH_MAX} bytes`
  const dir = path.dirname(sock)
  let st: fs.Stats; try { st = fs.lstatSync(dir) } catch { return `its folder ${dir} doesn't exist` }
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0) return `its folder ${dir} isn't a folder of this user's alone (0700)`
  try { if (!fs.lstatSync(sock).isSocket()) return `${sock} is there and isn't a socket` } catch { /* not there: fine */ }
  return null
}
export function readState(file: string = KEEPER_STATE): KeeperState | null {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Number.isInteger(s?.pid) && s.pid > 1 && Number.isInteger(s.port) && typeof s.sock === 'string' && typeof s.version === 'string' ? s : null
  } catch { return null }
}
/** Whether this user's process `pid` runs (EPERM: another user's, never the keeper). */
export const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
/** The keeper `s` names, when its process runs and is the one listening on its port. */
async function isKeeper(s: KeeperState): Promise<boolean> {
  if (!alive(s.pid)) return false
  return (await portHolders(s.port, 'listening').catch(() => [])).some((h) => h.pid === s.pid)
}
/** Ends keeper `s`, and waits (up to 5 s) until its process has gone, so its port is free. */
async function endKeeper(s: KeeperState): Promise<void> {
  try { process.kill(s.pid, 'SIGTERM') } catch { return }
  for (const until = Date.now() + 5000; alive(s.pid) && Date.now() < until;) await new Promise((r) => setTimeout(r, 25))
  if (alive(s.pid)) try { process.kill(s.pid, 'SIGKILL') } catch { /* gone */ }
}

/** At start-up, before the ports are checked: the keeper of this HQ that holds the hooks port now and runs this code, for this port and socket. A
 *  keeper of ours for another port or older code is ended (its port is checked and held again just after). One with a backend behind it is left
 *  alone and not ours to use: this HQ runs already, and the port check stops this start (Bug 118). */
export async function keptHooksPort(): Promise<{ kept: KeeperState | null }> {
  const s = readState(); if (!s || !await isKeeper(s)) return { kept: null }
  if (await backendThere(s.sock)) return { kept: null }
  if (!keeperOff() && s.port === PORTS.hooks && s.sock === backendSock() && s.version === keeperVersion()) return { kept: s } // off: the port is the backend's
  await endKeeper(s); return { kept: null }
}
/** Starts a keeper on PORTS.hooks for `sock`. `taken`: the port was taken (the keeper exits with TAKEN). Resolves once it listens or has ended. */
export function startKeeper(sock: string, checkMs = Number(process.env.HQ_KEEPER_CHECK_MS ?? 15_000)):
  Promise<{ state: KeeperState } | { taken: boolean; why: string }> {
  fs.mkdirSync(PATHS.logs, { recursive: true, mode: 0o700 })
  const log = fs.openSync(path.join(PATHS.logs, 'hooks-keeper.log'), 'a', 0o600)
  const args = [KEEPER_FILE, String(PORTS.hooks), sock, KEEPER_STATE, keeperVersion(), socket(), PATHS.agents, String(checkMs)]
  // its own process group and session: a tmux kill-session or Ctrl-C that ends the backend leaves it; fd 3 tells the backend it listens
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', log, log, 'pipe'], cwd: '/', // it holds no folder of HQ's
    env: { ...process.env, HQ_KEEPER_READY_FD: '3' } })
  fs.closeSync(log)
  const ready = child.stdio[3] as Readable
  return new Promise((resolve) => {
    const limit = setTimeout(() => { child.kill('SIGKILL'); done({ taken: false, why: 'it did not listen within 10 s' }) }, 10_000)
    const done = (r: { state: KeeperState } | { taken: boolean; why: string }) => {
      clearTimeout(limit); child.off('exit', onExit); ready.destroy(); child.unref(); resolve(r)
    }
    const onExit = (code: number | null, signal: string | null) => done({ taken: code === TAKEN, why: `it ended (${signal ?? `exit ${code}`})` })
    child.once('exit', onExit)
    ready.once('data', () => { const s = readState(); if (s && s.pid === child.pid) done({ state: s }) })
  })
}
/** Where the hooks server listens, once ports are checked (`kept`: keptHooksPort's). A keeper this HQ starts now, or the one it found. `stop` ends
 *  HQ (a taken port: Bug 118); `note` says why HQ listens on the port itself (no keeper). */
export async function holdHooksPort(kept: KeeperState | null, stop: () => Promise<never>, note: (words: string) => void): Promise<HooksAt> {
  if (kept) return { sock: kept.sock }
  if (keeperOff()) return { port: PORTS.hooks }
  const sock = backendSock(), problem = sockProblem(sock)
  if (problem) { note(`HQ listens on its hooks port itself: the socket its port keeper needs can't be used (${problem}).`); return { port: PORTS.hooks } }
  const got = await startKeeper(sock)
  if ('state' in got) return { sock }
  if (got.taken) return stop()
  note(`HQ listens on its hooks port itself: its port keeper couldn't start (${got.why}; ${path.join(PATHS.logs, 'hooks-keeper.log')}).`)
  return { port: PORTS.hooks }
}
/** The backend's socket file before it listens: an old one (a backend that ended) is taken away. Nothing answers there (checked at start-up). */
export function clearSock(sock: string): void { try { if (fs.lstatSync(sock).isSocket()) fs.rmSync(sock) } catch { /* not there */ } }
/** While the backend runs: a keeper that ended (killed, a crash) is started again at once, so the port is never free for long. `trouble`: it couldn't
 *  be, so agents' hooks don't reach HQ (another program took the port, which is named). Checked every `everyMs`; the timer doesn't hold HQ open. */
export function watchKeeper(at: HooksAt, trouble: (words: string) => void, everyMs = 2000): { stop: () => void } {
  if (!('sock' in at)) return { stop: () => {} }
  let busy = false, next = 0
  const look = async () => {
    const s = readState(); if (busy || (s && alive(s.pid)) || Date.now() < next) return
    busy = true
    try {
      const got = await startKeeper(at.sock); if ('state' in got) return
      next = Date.now() + 60_000 // a port another program holds: tried again each minute, not every look
      const h = (await portHolders(PORTS.hooks, 'listening').catch(() => []))[0]
      trouble(`HQ's hooks port ${PORTS.hooks} is ${got.taken ? `held by ${h ? `${h.cmd} (pid ${h.pid})` : 'another program'}` : 'not held'} since HQ's port keeper `
        + `ended, and a new one couldn't start (${got.why}): agents' hooks don't reach HQ. Stop that program, then restart HQ.`)
    } finally { busy = false }
  }
  const timer = setInterval(() => { void look().catch(() => {}) }, everyMs); timer.unref()
  return { stop: () => clearInterval(timer) }
}
