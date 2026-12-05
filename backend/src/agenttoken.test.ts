// Bug 510: an agent's token. (1) It reaches HQ in the X-HQ-Token header (hooks and mod) or as a bearer (tools), never in a URL: the path forms
// (`/hooks/<token>`, `/mod/<token>/<action>`) are taken only from an agent started before the first backend with this rule ran, so agents running
// across that deploy keep working. (2) A wrong or revoked token is refused on all three servers. (3) Once the token is no good, no file in the
// agent's folder holds it, however the agent ended, and start-up takes it out of folders that still do.
// Real SQLite in a temp HQ_HOME and HOME; the real hooks and tools servers on ports the OS picks; agents launched by the real launchAgent with a
// stand-in tmux and Claude Code on PATH (no real tmux or Claude Code is called).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b510-'))
process.env.HQ_HOME = path.join(root, 'hq'); process.env.HQ_HOOKS_PORT = '0'; process.env.HQ_MCP_PORT = '0'
// Its agents' temp folders under its own root, so they go with it, also in a run outside scripts/own-tmp.mjs (inside one, each file has its own prefix anyway: Bug 572)
process.env.HQ_AGENT_TMP = path.join(root, 'a-')
process.env.HOME = path.join(root, 'home'); fs.mkdirSync(process.env.HOME); fs.writeFileSync(path.join(process.env.HOME, '.claude.json'), '{}')
const bin = path.join(root, 'bin'); fs.mkdirSync(bin)
const gone = path.join(root, 'gone') // a terminal named in here has gone (has-session fails)
fs.mkdirSync(gone)
fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh
[ "$1" = -S ] || exit 9 # every call names HQ's socket (Bug 242)
shift 2
case "$1" in
  has-session) [ -e "${gone}/$3" ] && exit 1; exit 0 ;;
  display-message) echo 0 ;;
esac
exit 0
`, { mode: 0o755 })
fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "2.1.322 (Claude Code)"\n', { mode: 0o755 })
process.env.PATH = `${bin}:${process.env.PATH}`; process.env.HQ_CLAUDE_BIN = path.join(bin, 'claude')
const { migrate, run, getSetting } = await import('./db.ts')
migrate()
const { agentDir, getAgent, launchAgent, lost, recoverAgents, revokeToken, scrubEnded, stopAgent } = await import('./agents.ts')
const { TOKEN_HEADER } = await import('./roles.ts')
const { sha } = await import('./util.ts')
const { startHooksServer } = await import('./hooks.ts')
const { startMcpServer } = await import('./mcp.ts')

const before = Date.now()
const hooksSrv = startHooksServer(), mcpSrv = startMcpServer()
await Promise.all([hooksSrv, mcpSrv].map((s) => new Promise((r) => s.once('listening', r))))
const hooksUrl = `http://127.0.0.1:${(hooksSrv.address() as AddressInfo).port}`, mcpUrl = `http://127.0.0.1:${(mcpSrv.address() as AddressInfo).port}`
after(() => { for (const s of [hooksSrv, mcpSrv]) { s.close(); s.closeAllConnections() } fs.rmSync(root, { recursive: true, force: true }) })

let n = 0
/** An agent row with a token of its own, started `at` (default: now, after this backend's first start). */
function agent(at = Date.now()): { id: string; token: string } {
  const id = `eng-${++n}`, token = `token-of-${id}`.padEnd(32, '_') // a token's shape (newToken's): HQ looks up no other (Bug 513)
  run(`INSERT INTO agents(id, role, model_alias, tmux_session, cwd, token_hash, status, in_plan_mode, started_at) VALUES (?, 'engineer', 'sonnet', ?, '/tmp', ?, 'working', 0, ?)`,
    id, `hq-${id}`, sha(token), at)
  return { id, token }
}
const send = async (url: string, init: RequestInit = {}): Promise<number> => { const r = await fetch(url, init); await r.text(); return r.status }
const headers = (token: string) => ({ 'content-type': 'application/json', [TOKEN_HEADER]: token })
const hookBody = JSON.stringify({ hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'waiting' })
const viaHeader = {
  hook: (t: string) => send(`${hooksUrl}/hooks`, { method: 'POST', headers: headers(t), body: hookBody }),
  event: (t: string) => send(`${hooksUrl}/mod/event`, { method: 'POST', headers: headers(t), body: JSON.stringify({ kind: 'session.measure' }) }),
  next: (t: string) => send(`${hooksUrl}/mod/next?wait=0`, { headers: { [TOKEN_HEADER]: t } }),
}
const viaPath = {
  hook: (t: string) => send(`${hooksUrl}/hooks/${t}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: hookBody }),
  event: (t: string) => send(`${hooksUrl}/mod/${t}/event`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'session.measure' }) }),
  next: (t: string) => send(`${hooksUrl}/mod/${t}/next?wait=0`),
}
/** The tools server, as an agent's relay calls it (an MCP initialize with its bearer). */
const tools = (t: string) => send(`${mcpUrl}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${t}` },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) })
const all = async (calls: Record<string, (t: string) => Promise<number>>, t: string) => Object.fromEntries(await Promise.all(Object.entries(calls).map(async ([k, f]) => [k, await f(t)])))

test('an agent started now: its token is taken in the header, and refused in a URL', async () => {
  const a = agent()
  assert.deepEqual(await all(viaHeader, a.token), { hook: 200, event: 200, next: 200 })
  assert.deepEqual(await all(viaPath, a.token), { hook: 403, event: 403, next: 403 })
  assert.equal(await tools(a.token), 200)
  assert.equal(await send(`${hooksUrl}/mod/event`, { method: 'POST', body: '{}' }), 404) // no token at all: as `/hooks` with none (hooks.test.ts)
})

test('an agent started before this backend first ran keeps working the old way until it restarts (a deploy with agents running)', async () => {
  const a = agent(before - 60_000)
  assert.deepEqual(await all(viaPath, a.token), { hook: 200, event: 200, next: 200 })
  assert.deepEqual(await all(viaHeader, a.token), { hook: 200, event: 200, next: 200 })
})

test('when it was first run is kept: a restart doesn\'t move it, so an agent started since is still refused in a URL', async () => {
  const until = getSetting<number | null>('url_tokens_until', null)
  assert.ok(until && until >= before && until <= Date.now())
  const again = startHooksServer(); await new Promise((r) => again.once('listening', r)); again.close()
  assert.equal(getSetting('url_tokens_until', null), until)
})

test('a wrong token, and a revoked one, are refused on the hooks, the mod and the tools, in every form', async () => {
  assert.deepEqual(await all({ ...viaHeader, tools }, 'not-a-token'), { hook: 403, event: 403, next: 403, tools: 401 })
  assert.deepEqual(await all(viaPath, 'not-a-token'), { hook: 403, event: 403, next: 403 })
  const a = agent(before - 60_000) // old, so the path forms would take it
  revokeToken(a.id)
  assert.deepEqual(await all({ ...viaHeader, tools }, a.token), { hook: 403, event: 403, next: 403, tools: 401 })
  assert.deepEqual(await all(viaPath, a.token), { hook: 403, event: 403, next: 403 })
})

test("Bug 513: an empty, short or odd token finds no agent on any server, in any form, whatever rows hold; a tmux token too", async () => {
  // Rows no launch makes, so that a lookup of '' (or of a few characters) would find one if it were made: the rule is on what is presented
  const old = before - 60_000
  for (const [id, t] of [['eng-empty', ''], ['eng-short', 'abcde'], ['eng-space', ' ']]) {
    run(`INSERT INTO agents(id, role, model_alias, tmux_session, cwd, token_hash, status, in_plan_mode, started_at) VALUES (?, 'engineer', 'sonnet', ?, '/tmp', ?, 'working', 0, ?)`,
      id, `hq-${id}`, sha(t!), old)
  }
  run(`INSERT INTO agents(id, role, model_alias, tmux_session, cwd, token_hash, status, in_plan_mode, started_at)
    VALUES ('eng-nohash', 'engineer', 'sonnet', 'hq-x', '/tmp', '', 'working', 0, ?)`, old)
  const none = { hook: 404, event: 404, next: 404, tools: 401 } // no token: no route on the hooks server (as with no header), unauthorized on the tools
  for (const t of ['', ' ']) assert.deepEqual(await all({ ...viaHeader, tools }, t), none, `an empty header or bearer: ${JSON.stringify(t)}`)
  for (const t of ['abcde', 'x'.repeat(31), 'x'.repeat(33), `${'x'.repeat(31)}=`]) {
    assert.deepEqual(await all({ ...viaHeader, tools }, t), { hook: 403, event: 403, next: 403, tools: 401 }, JSON.stringify(t))
    assert.deepEqual(await all(viaPath, t), { hook: 403, event: 403, next: 403 }, `${t} in the path`)
  }
  assert.equal(await send(`${mcpUrl}/mcp`, { method: 'POST', headers: { authorization: 'Bearer' }, body: '{}' }), 401, '"Bearer" with nothing after it')
  assert.equal(await send(`${mcpUrl}/mcp`, { method: 'POST', body: '{}' }), 401, 'no Authorization')
  // The tmux hooks' token: in its file only in a token's shape; an empty or missing file, or one of a few characters, lets no attach through
  const a = agent(), dir = agentDir(a.id), tmuxFile = path.join(dir, 'tmux-token'), attach = (t: string) => send(`${hooksUrl}/tmux/${a.id}/${t}/attached`, { method: 'POST' })
  fs.mkdirSync(dir, { recursive: true })
  const good = 'T'.repeat(32); fs.writeFileSync(tmuxFile, `${good}\n`); assert.equal(await attach(good), 200, 'what it must not catch: the right one')
  assert.equal(await attach('U'.repeat(32)), 403)
  for (const held of ['', '  \n', 'abcde']) { fs.writeFileSync(tmuxFile, held); assert.equal(await attach(held.trim() || 'abcde'), 403, JSON.stringify(held)) }
  fs.rmSync(tmuxFile); assert.equal(await attach(good), 403, 'no file')
})

/** Every file under the folder, with what it holds. */
function files(dir: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const f of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (f.isFile()) { const p = path.join(f.parentPath, f.name); out.set(path.relative(dir, p), fs.readFileSync(p, 'utf8')) }
  }
  return out
}
const holding = (dir: string, token: string): string[] => [...files(dir)].filter(([, text]) => text.includes(token)).map(([f]) => f).sort()
const settings = (id: string) => JSON.parse(fs.readFileSync(path.join(agentDir(id), 'settings.json'), 'utf8'))
let launches = 0
async function launched(role: 'engineer' | 'tpm' = 'engineer') {
  const cwd = fs.mkdtempSync(path.join(root, 'work-'))
  const a = await launchAgent({ role, model: 'sonnet', cwd, displayName: `b510-${++launches}`, launchPrompt: 'Hello.', worktreeName: role === 'engineer' ? `B510-${launches}` : undefined })
  const token = fs.readFileSync(path.join(agentDir(a.id), 'token'), 'utf8').trim()
  return { id: a.id, token, dir: agentDir(a.id) }
}
/** What the scrub must leave: the settings with every hook and the sandbox, minus the token's header. */
function sameButToken(was: any, now: any): void {
  assert.deepEqual(Object.keys(now.hooks), Object.keys(was.hooks)); assert.deepEqual(now.sandbox, was.sandbox); assert.deepEqual(now.permissions, was.permissions)
  assert.ok(!JSON.stringify(now).includes(TOKEN_HEADER))
}

test('a launched agent\'s folder holds its token only in `token`, `hook-header` and its hooks\' headers in `settings.json` (what the scrub takes out)', async () => {
  for (const role of ['engineer', 'tpm'] as const) {
    const a = await launched(role)
    assert.deepEqual(holding(a.dir, a.token), ['hook-header', 'settings.json', 'token'], role)
    assert.ok(JSON.stringify(settings(a.id)).split(a.token).length - 1 >= 17, role) // one header per http hook
    await stopAgent(a.id)
  }
})

test('every way an agent ends leaves no copy of its token in its folder, and keeps the rest of its settings', async () => {
  const ways: Record<string, (id: string) => Promise<unknown>> = {
    'Stop': (id) => stopAgent(id),
    'a fresh start (its old session is stopped)': (id) => stopAgent(id, 'fresh_start'),
    'lost (its process died)': async (id) => lost(id, {}),
    'its own SessionEnd': (id) => send(`${hooksUrl}/hooks`, { method: 'POST', headers: headers(getAgentToken(id)),
      body: JSON.stringify({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' }) }),
    'gone while HQ was down (start-up)': async (id) => { fs.writeFileSync(path.join(gone, getAgent(id)!.tmux_session), ''); await recoverAgents() },
  }
  const tokens = new Map<string, string>(); const getAgentToken = (id: string) => tokens.get(id)!
  for (const [way, end] of Object.entries(ways)) {
    const a = await launched(); tokens.set(a.id, a.token); const was = settings(a.id)
    const tk = fs.readFileSync(path.join(a.dir, 'tmux-token'), 'utf8').trim(), attach = () => send(`${hooksUrl}/tmux/${a.id}/${tk}/attached`, { method: 'POST' })
    assert.equal(await attach(), 200, `${way}: what it must not catch: a running agent's terminal hooks`)
    await end(a.id)
    assert.equal(getAgent(a.id)!.status, 'exited', way); assert.ok(getAgent(a.id)!.token_revoked_at, way)
    assert.deepEqual(holding(a.dir, a.token), [], way)
    assert.ok(!fs.existsSync(path.join(a.dir, 'token')) && !fs.existsSync(path.join(a.dir, 'hook-header')), way)
    // Bug 526: the terminal's attach hooks' token goes with the rest, and an attach with it is refused
    assert.ok(!fs.existsSync(path.join(a.dir, 'tmux-token')), `${way}: tmux-token`); assert.equal(await attach(), 403, `${way}: attach after the end`)
    sameButToken(was, settings(a.id))
  }
})

test('/clear ends no session: the agent keeps its token and its settings', async () => {
  const a = await launched()
  assert.equal(await send(`${hooksUrl}/hooks`, { method: 'POST', headers: headers(a.token), body: JSON.stringify({ hook_event_name: 'SessionEnd', reason: 'clear' }) }), 200)
  assert.deepEqual(holding(a.dir, a.token), ['hook-header', 'settings.json', 'token'])
  assert.equal(await viaHeader.event(a.token), 200)
  await stopAgent(a.id)
})

test('start-up scrubs agents that ended before the scrub existed, and one whose scrub was cut short; a running agent is left alone', async () => {
  const old = await launched(), half = await launched(), live = await launched()
  const oldWas = settings(old.id)
  // ended under an older HQ: revoked, `token` and `hook-header` gone, the copies in settings.json left
  run('UPDATE agents SET status = ?, token_revoked_at = ? WHERE id = ?', 'exited', Date.now(), old.id)
  for (const f of ['token', 'hook-header']) fs.rmSync(path.join(old.dir, f))
  // a scrub cut short: settings.json rewritten without the headers, `token` still there
  run('UPDATE agents SET status = ?, token_revoked_at = ? WHERE id = ?', 'exited', Date.now(), half.id)
  revokeToken(half.id); fs.writeFileSync(path.join(half.dir, 'token'), half.token)
  run("DELETE FROM settings WHERE key = 'tokens_scrubbed'")
  scrubEnded()
  assert.deepEqual(holding(old.dir, old.token), []); sameButToken(oldWas, settings(old.id))
  assert.deepEqual(holding(half.dir, half.token), [])
  assert.deepEqual(holding(live.dir, live.token), ['hook-header', 'settings.json', 'token'])
  assert.equal(getSetting('tokens_scrubbed', false), true)
  // from now on only folders that still have a `token` are read again
  fs.writeFileSync(path.join(half.dir, 'token'), half.token); scrubEnded()
  assert.deepEqual(holding(half.dir, half.token), [])
  // Bug 526: or a `tmux-token` (an agent that ended before that went too); a running agent keeps its own
  fs.writeFileSync(path.join(old.dir, 'tmux-token'), 'T'.repeat(32)); scrubEnded()
  assert.ok(!fs.existsSync(path.join(old.dir, 'tmux-token')), 'an ended agent\'s tmux-token'); assert.ok(fs.existsSync(path.join(live.dir, 'tmux-token')), 'a running one\'s')
  await stopAgent(live.id)
})
