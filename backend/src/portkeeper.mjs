// Bug 543: the keeper of HQ's hooks port. Claude Code's own http hooks send an agent's token (the X-HQ-Token header) to whatever listens on
// 127.0.0.1:<hooks port>, and can't be made to check who that is first (as HQ's own scripts do, Bug 491). While the backend was down (a restart, a
// deploy, a crash) any local program could take the port (an engineer's command on a Mac can listen on any port) and get every running agent's
// token from its next hook, and answer the hook too. This small process holds the port instead, across the backend's restarts: it listens on
// 127.0.0.1 and ::1 and hands each connection, byte for byte, to the backend's Unix socket in HQ's private tmux folder. With no backend there it
// drops the connection, which callers already take as "HQ is away" (as they took a port nothing listened on). It costs a hook about 0.03 ms.
// The backend starts it (keeper.ts) and finds it again at its next start by the state file this writes. It ends when told to (SIGTERM), or when
// nothing is left that could send a hook: no backend answers and no agent's tmux session is left that still holds a token.
// Plain Node with no imports from HQ: it runs with the backend's node, on its own, outside the backend's tmux session.
// Usage: node portkeeper.mjs <port> <backend socket> <state file> <version> <tmux socket> <agents folder> [check ms]
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

/** The exit code when the port is taken (ports.ts PORT_TAKEN_EXIT): the backend then stops and names who holds it. */
export const TAKEN = 3
/** How a connection's bytes go to the backend: both ways, each side's end passed on as an end (half-open, so a caller that ends its side first
 *  still gets the whole answer). An error on either side, or no backend to connect to, drops both. */
export function relay(client, sock) {
  const up = net.connect({ path: sock, allowHalfOpen: true })
  const drop = () => { client.destroy(); up.destroy() }
  client.on('error', drop); up.on('error', drop)
  client.on('close', () => up.destroy()); up.on('close', () => client.end()) // what the backend wrote still goes out first
  client.setNoDelay(true)
  client.pipe(up); up.pipe(client)
}
/** A server whose connections go to the backend's socket. */
const keeperServer = (sock) => net.createServer({ allowHalfOpen: true }, (c) => relay(c, sock))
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
  const v4 = await listenOn(keeperServer(sock), port, '127.0.0.1')
  if (typeof v4 === 'string') { process.stderr.write(`hooks keeper: can't listen on 127.0.0.1:${port}: ${v4}\n`); process.exit(v4 === 'EADDRINUSE' ? TAKEN : 1) }
  const v6 = await listenOn(keeperServer(sock), port, '::1')
  if (typeof v6 === 'string' && !NO_SUCH_ADDRESS.has(v6)) {
    process.stderr.write(`hooks keeper: can't listen on [::1]:${port}: ${v6}\n`); process.exit(v6 === 'EADDRINUSE' ? TAKEN : 1)
  }
  const state = { pid: process.pid, port, sock, version, started: Date.now() }
  fs.writeFileSync(`${stateFile}.${process.pid}`, JSON.stringify(state), { mode: 0o600 }); fs.renameSync(`${stateFile}.${process.pid}`, stateFile)
  const readyFd = Number(process.env.HQ_KEEPER_READY_FD) // the backend that started it waits on this pipe (keeper.ts startKeeper)
  if (readyFd > 2) try { fs.writeSync(readyFd, 'listening\n'); fs.closeSync(readyFd) } catch { /* that backend has gone */ }
  const leave = (code) => {
    try { if (JSON.parse(fs.readFileSync(stateFile, 'utf8')).pid === process.pid) fs.rmSync(stateFile) } catch { /* gone or another's */ }
    process.exit(code)
  }
  process.on('SIGTERM', () => leave(0)); process.on('SIGINT', () => leave(0)); process.on('SIGHUP', () => {}) // a closed terminal is no reason to go
  let busy = false
  setInterval(async () => {
    if (busy) return; busy = true
    try { if (await nothingLeft(sock, tmuxSock, agentsDir)) { process.stderr.write('hooks keeper: no backend and no agent left; ending\n'); leave(0) } }
    finally { busy = false }
  }, checkMs)
}
if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) await main(process.argv.slice(2))
