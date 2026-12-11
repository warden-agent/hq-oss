// Bug 543: the keeper of HQ's hooks port. Claude Code's own http hooks send an agent's token (the X-HQ-Token header) to whatever listens on
// 127.0.0.1:<hooks port>, and can't be made to check who that is first (as HQ's own scripts do, Bug 491). While the backend was down (a restart, a
// deploy, a crash) any local program could take the port (an engineer's command on a Mac can listen on any port) and get every running agent's
// token from its next hook, and answer the hook too. This small process holds the port instead, across the backend's restarts: it listens on
// 127.0.0.1 and ::1 and hands each connection, byte for byte, to the backend's Unix socket in HQ's private tmux folder. With no backend there it
// drops the connection, which callers already take as "HQ is away" (as they took a port nothing listened on). It costs a hook about 0.03 ms.
// The backend starts it (keeper.ts) and finds it again at its next start by the state file this writes. It ends when told to (SIGTERM), or when
// nothing is left that could send a hook: no backend answers and no agent's tmux session is left that still holds a token.
// Bug 590: it holds at most AGENT_CONN_CAP connections at once, on both addresses together (conncap.mjs); past that one is answered 503 in plain words
// and closed, before anything is handed to the backend. A connection that sends nothing is closed after IDLE_MS, and one the backend has closed is
// closed in full HALF_OPEN_MS later, whether or not its caller closes its side.
// Plain Node with no imports from HQ but conncap.mjs (keeper.ts keeperVersion counts both): it runs with the backend's node, on its own, outside the
// backend's tmux session.
// Usage: node portkeeper.mjs <port> <backend socket> <state file> <version> <tmux socket> <agents folder> [check ms]
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { AGENT_CONN_CAP, capConnections, IDLE_MS } from './conncap.mjs'

/** The exit code when the port is taken (ports.ts PORT_TAKEN_EXIT): the backend then stops and names who holds it. */
export const TAKEN = 3
/** How a connection's bytes go to the backend: both ways, each side's end passed on as an end (half-open, so a caller that ends its side first
 *  still gets the whole answer). An error on either side, or no backend to connect to, drops both. */
export function relay(client, sock, halfOpenMs = HALF_OPEN_MS) {
  const up = net.connect({ path: sock, allowHalfOpen: true })
  const drop = () => { client.destroy(); up.destroy() }
  client.on('error', drop); up.on('error', drop)
  // Bug 590: once the backend has ended its side, a caller that keeps its own open is closed halfOpenMs later (it has had the whole answer by then)
  let timer = null
  const later = () => { if (!timer) { timer = setTimeout(drop, halfOpenMs); timer.unref?.() } }
  client.on('close', () => { clearTimeout(timer); up.destroy() })
  up.on('end', later); up.on('close', () => { client.end(); later() }) // what the backend wrote still goes out first
  client.setNoDelay(true)
  client.pipe(up); up.pipe(client)
}
/** Bug 590: how long a connection whose backend side has closed may stay open from its caller's side: time enough to read the last of an answer. */
const HALF_OPEN_MS = 10_000
/** The keeper's server: its connections go to the backend's socket, at most AGENT_CONN_CAP at once (Bug 590). Its ::1 server hands it the connections
 *  made there, so one cap counts both addresses. */
export function keeperServer(sock, o = {}) {
  const srv = net.createServer({ allowHalfOpen: true }, (c) => relay(c, sock, o.halfOpenMs))
  const cap = o.cap ?? AGENT_CONN_CAP
  capConnections(srv, { perSource: cap, total: cap, idleMs: o.idleMs ?? IDLE_MS,
    why: `HQ's hooks port refuses more than ${cap} connections at once; this one was closed. Try again shortly.` })
  return srv
}
/** Whether a backend accepts on `sock` now. */
export const backendThere = (sock) => new Promise((resolve) => {
  const c = net.connect(sock); c.once('connect', () => { c.destroy(); resolve(true) }); c.once('error', () => resolve(false))
})
/** The agents that still hold a token (HQ takes it out when one ends: Bug 510) and whose tmux session is still there. */
export function liveAgents(names, agentsDir) {
  const sessions = new Set(names)
  let ids = []; try { ids = fs.readdirSync(agentsDir) } catch { return [] }
  return ids.filter((id) => sessions.has(`hq-${id}`) && fs.existsSync(path.join(agentsDir, id, 'token')))
}
/** The session names on HQ's tmux server; [] when no server runs there; null when tmux couldn't say (the keeper then stays). */
export const sessionNames = (tmuxSock) => new Promise((resolve) => {
  execFile('tmux', ['-S', tmuxSock, 'list-sessions', '-F', '#{session_name}'], { timeout: 10_000 }, (err, stdout, stderr) => {
    if (!err) return resolve(stdout.split('\n').filter(Boolean))
    resolve(/no server running|error connecting|no such file|no sessions/i.test(`${stderr}`) ? [] : null)
  })
})

/** Whether the keeper's work is over: no backend accepts on `sock`, and no agent is left that could send a hook (liveAgents). False when tmux
 *  couldn't say. */
export async function nothingLeft(sock, tmuxSock, agentsDir) {
  if (await backendThere(sock)) return false
  const names = await sessionNames(tmuxSock)
  return names !== null && !liveAgents(names, agentsDir).length
}
/** Listens on `host`; resolves with the server, or with the error's code. */
const listenOn = (srv, port, host) => new Promise((resolve) => {
  srv.once('error', (e) => resolve(e.code ?? String(e))); srv.listen(port, host, () => resolve(srv))
})
/** No ::1 on this machine (some Linux containers): nobody else can listen there either. */
const NO_SUCH_ADDRESS = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EPROTONOSUPPORT'])

export async function main(argv) {
  const [portArg, sock, stateFile, version, tmuxSock, agentsDir, checkArg = '15000'] = argv
  const port = Number(portArg), checkMs = Math.max(50, Number(checkArg) || 15_000)
  // tests only: a smaller cap and time limits, so they can be reached
  const tune = (k) => { const v = Number(process.env[k]); return Number.isInteger(v) && v > 0 ? v : undefined }
  const srv = keeperServer(sock, { cap: tune('HQ_KEEPER_CONN_CAP'), idleMs: tune('HQ_KEEPER_IDLE_MS'), halfOpenMs: tune('HQ_KEEPER_HALF_OPEN_MS') })
  const v4 = await listenOn(srv, port, '127.0.0.1')
  if (typeof v4 === 'string') { process.stderr.write(`hooks keeper: can't listen on 127.0.0.1:${port}: ${v4}\n`); process.exit(v4 === 'EADDRINUSE' ? TAKEN : 1) }
  const v6 = await listenOn(net.createServer({ allowHalfOpen: true }, (c) => { srv.emit('connection', c) }), port, '::1')
  if (typeof v6 === 'string' && !NO_SUCH_ADDRESS.has(v6)) {
    process.stderr.write(`hooks keeper: can't listen on [::1]:${port}: ${v6}\n`); process.exit(v6 === 'EADDRINUSE' ? TAKEN : 1)
  }
  const state = { pid: process.pid, port, sock, version, started: Date.now() }
  fs.writeFileSync(`${stateFile}.${process.pid}`, JSON.stringify(state), { mode: 0o600 }); fs.renameSync(`${stateFile}.${process.pid}`, stateFile)
  const leave = (code) => {
    try { if (JSON.parse(fs.readFileSync(stateFile, 'utf8')).pid === process.pid) fs.rmSync(stateFile) } catch { /* gone or another's */ }
    process.exit(code)
  }
  // before it says it is ready: a SIGTERM sent as soon as it has said so was otherwise taken by the system's default, which ends the keeper with no
  // exit code and leaves its state file behind (GitHub's Linux runners, 2026-12-05 and 2026-12-09)
  process.on('SIGTERM', () => leave(0)); process.on('SIGINT', () => leave(0)); process.on('SIGHUP', () => {}) // a closed terminal is no reason to go
  const readyFd = Number(process.env.HQ_KEEPER_READY_FD) // the backend that started it waits on this pipe (keeper.ts startKeeper)
  if (readyFd > 2) try { fs.writeSync(readyFd, 'listening\n'); fs.closeSync(readyFd) } catch { /* that backend has gone */ }
  let busy = false
  setInterval(async () => {
    if (busy) return; busy = true
    try { if (await nothingLeft(sock, tmuxSock, agentsDir)) { process.stderr.write('hooks keeper: no backend and no agent left; ending\n'); leave(0) } }
    finally { busy = false }
  }, checkMs)
}
if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) await main(process.argv.slice(2))
