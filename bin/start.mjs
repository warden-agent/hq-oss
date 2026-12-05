#!/usr/bin/env node
// The published package's command (Bug 496): starts HQ's backend the way the README's tmux line does, in a tmux session of its own. HQ must run
// inside tmux: its agents live in sessions on the same tmux server and inherit that server's environment, and a backend started in a terminal
// would end with the terminal while its agents ran on. The command's name is the package's own name (package.json "bin" is a plain path).
// `<command>`: start HQ (or say where it already runs) and print the link that signs the user in (Bug 512: to a terminal only, read from HQ's own
// file; HQ's log never holds it). `<command> --help`, `<command> --version`.
// Settings come from the environment as for HQ itself (HQ_HOME, HQ_UI_PORT, HQ_HOOKS_PORT, HQ_MCP_PORT, TMUX_TMPDIR, …; see the README).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const NAME = pkg.name.replace(/^@[^/]+\//, ''), SESSION = 'hq-backend'
const ENTRY = path.join(ROOT, 'backend', 'dist', 'index.js'), PAGE = path.join(ROOT, 'frontend', 'dist', 'index.html')
const say = (s) => process.stdout.write(`${s}\n`), fail = (s) => { process.stderr.write(`${NAME}: ${s}\n`); process.exit(1) }
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

const arg = process.argv[2]
if (arg === '--version' || arg === '-v') { say(pkg.version); process.exit(0) }
if (arg) {
  const usage = `${NAME} ${pkg.version}: ${pkg.description}\n\nUsage: ${NAME}   start HQ in the tmux session "${SESSION}" and print its address\n`
    + `HQ needs Node ${pkg.engines.node}, git 2.38 or later, tmux, lsof, gh and Claude Code (see the README). Its state is in HQ_HOME (default ~/.hq).`
  if (arg === '--help' || arg === '-h') { say(usage); process.exit(0) }
  fail(`unknown option ${arg}\n\n${usage}`)
}
// engines.node is ">=N": npm only warns about it, so the command checks it
const floor = Number(/^>=\s*(\d+)/.exec(pkg.engines.node)?.[1]), major = Number(process.versions.node.split('.')[0])
if (!(major >= floor)) fail(`HQ needs Node ${pkg.engines.node}; this is Node ${process.versions.node}.`)
if (!fs.existsSync(ENTRY) || !fs.existsSync(PAGE)) fail(`this copy has no built backend or page (${path.relative(ROOT, ENTRY)}, ${path.relative(ROOT, PAGE)}): reinstall it.`)

// HQ's own tmux wrapper: the same server choice as the backend's (TMUX's when started inside tmux, else TMUX_TMPDIR's default), named with -S
const { hasSession, prepareSocket, socket, tmux } = await import('../backend/dist/tmux.js')
try { prepareSocket() } catch (e) { fail(e.message) }
const sock = socket(), attach = `tmux -S ${shq(sock)} attach -t ${SESSION}`, stop = `tmux -S ${shq(sock)} kill-session -t ${SESSION}`
const home = process.env.HQ_HOME ?? path.join(os.homedir(), '.hq'), log = path.join(home, 'logs', 'backend.log'), linkFile = path.join(home, 'ui-link')
const UP = /HQ backend up\. UI: (\S+)/

/** The address in the log's last "up" line from `from` on, or null. Without a token: a log written before Bug 512 had the link in it. */
const upLine = (from) => {
  try { const t = fs.readFileSync(log, 'utf8').slice(from); return [...t.matchAll(new RegExp(UP, 'g'))].at(-1)?.[1].replace(/\?.*/, '') ?? null } catch { return null }
}
/** How to open the page at `url`. The link with the token (HQ writes it, for its owner only, at each start) is printed only to a terminal:
 *  output that goes to a pipe or a file can be kept or read by others. */
const signIn = (url) => {
  let link = ''; try { link = fs.readFileSync(linkFile, 'utf8').trim() } catch { /* an HQ from before Bug 512, or not started yet */ }
  if (link && process.stdout.isTTY) return `Open this once (the page keeps a cookie):\n  ${link}`
  return `${url ? `Its address is ${url}. ` : ''}The link that signs you in ${link ? 'is' : 'is written at its start'} in ${linkFile}, readable by you alone: open it once (the page keeps a cookie).`
}
/** Bug 513: HQ's line saying it made a new sign-in token at this start (its file held none), with a line end; '' when it didn't. */
const remade = (from) => { try { const m = /^HQ's sign-in token .* was empty or damaged.*$/m.exec(fs.readFileSync(log, 'utf8').slice(from)); return m ? `${m[0]}\n` : '' } catch { return '' } }
const tail = () => { try { return fs.readFileSync(log, 'utf8').trimEnd().split('\n').slice(-15).join('\n') } catch { return '(no log)' } }

try { await tmux('-V') } catch (e) { if (/ENOENT|not found/i.test(String(e))) fail('tmux is not installed (macOS: brew install tmux; Linux: apt install tmux).') }
if (await hasSession(SESSION)) {
  const url = upLine(0)
  say(`HQ already runs in tmux session "${SESSION}". ${signIn(url)}\n  watch it: ${attach}\n  stop it:  ${stop}`); process.exit(0)
}
fs.mkdirSync(path.dirname(log), { recursive: true, mode: 0o700 })
fs.closeSync(fs.openSync(log, 'a', 0o600)); fs.chmodSync(log, 0o600) // Bug 512: tee appends to it as it is: the owner's only (an older one held the token)
const from = (() => { try { return fs.statSync(log).size } catch { return 0 } })()
// Agents inherit the server's environment. A server that already runs keeps its own, so HQ's settings and PATH are handed to the session; a
// Claude Code session's own variables (when started from one) never are, as HQ's agents are Claude Code sessions of their own.
const pass = Object.entries(process.env).filter(([k]) => k === 'PATH' || k.startsWith('HQ_')).flatMap(([k, v]) => ['-e', `${k}=${v}`])
const line = `${shq(process.execPath)} ${shq(ENTRY)} 2>&1 | tee -a ${shq(log)}`
for (const k of Object.keys(process.env)) if (k.startsWith('CLAUDE')) delete process.env[k]
// Bug 538: /bin/sh's own words, never the user's tmux `default-shell` (csh refuses `2>&1`)
try { await tmux('new-session', '-d', '-s', SESSION, '-c', path.dirname(ENTRY), ...pass, '/bin/sh', '-c', line) } catch (e) { fail(`tmux couldn't start HQ: ${e.message}`) }

// Wait for the backend's "up" line (it may first copy Claude Code into HQ_HOME), or for its session to end (it stops at once when a port is taken)
const limit = Date.now() + 120_000
for (;;) {
  const url = upLine(from)
  if (url) { say(`${remade(from)}HQ is up in tmux session "${SESSION}". ${signIn(url)}\n  watch it: ${attach}\n  stop it:  ${stop}`); break }
  if (!(await hasSession(SESSION))) fail(`HQ stopped as it started. The end of its log (${log}):\n${tail()}`)
  if (Date.now() > limit) { say(`HQ is still starting in tmux session "${SESSION}". ${signIn(null)}\n  watch it: ${attach}`); break }
  await new Promise((r) => setTimeout(r, 300))
}
