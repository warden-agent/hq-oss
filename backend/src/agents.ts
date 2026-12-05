// Agent lifecycle: create (token, generated settings/mcp/launch script), launch in tmux, stop, recover.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { agentTmpDir, PATHS, PORTS, CLAUDE_BIN, newToken } from './config.ts'
import { db, getSetting, one, q, run, now, setSetting } from './db.ts'
import { bus, emit, patch, type Patch } from './events.ts'
import { id, sha, shq } from './util.ts'
import * as tmux from './tmux.ts'
import { buildMcp, buildSettings, makeProtectedParents, modeOf, roleFlags, rolePromptPath, HOOK_HEADER_FILE, hookHeaderLine, TOKEN_HEADER, type Role } from './roles.ts'
import { resolveEndedAgent, resolveKind } from './attention.ts'
import { settleEnded } from './allowhosts.ts'
import { checkClaude } from './claudecheck.ts'
import { cleanStart, heldNames, quietEnv } from './agentenv.ts'
import { agentChanged } from './wake.ts'
import { readSecret, TOKEN_SHAPE } from './secretfile.ts'

export type Agent = {
  id: string; role: Role; repo_id: string | null; feature_id: string | null; ticket_id: string | null; review_request_id: string | null; model_alias: string; model_live: string | null
  /** The project's mode as this session started (its model is that mode's): base, default or pro. NULL: started before modes. */
  model_mode: string | null
  claude_session_id: string | null; transcript_path: string | null; tmux_session: string; cwd: string; token_hash: string; token_revoked_at: number | null
  status: string; in_plan_mode: number; last_event_at: number | null; takeover_locked_until: number | null; mod_seen_at: number | null; last_gate_allow_at: number | null
  paused_reason: string | null; started_at: number; ended_at: number | null; exit_code: number | null; launch_prompt: string | null; display_name: string | null
  fresh_start_at: number | null; fresh_start_then: string | null; fresh_start_msg: string | null; interrupted_at: number | null; ended_why: string | null
  /** Bugs 476, 481: a fresh start that continues is starting the session that takes over from this one (freshstart.ts completeFreshStart). */
  fresh_next_at: number | null
  /** Bug 195: when HQ cut a turn of its own short because its role is paused (pause.ts). Cleared when the role is resumed and HQ's "carry on" is on its way. */
  pause_stopped_at: number | null
  /** Why a `blocked` agent is blocked (Bug 72): 'dialog', or 'api_error' (its turn ended with an API error). Read only while the status is `blocked`; any other status clears it (update, Bug 218). */
  blocked_why: 'dialog' | 'api_error' | null
  /** The line its box shows ("Thinking", the tool it uses), as the last patch that carried one said it (keepLine, Bug 337). Read back at start-up only (ui.ts
   *  seedExtras); while HQ runs the page has it from the patches. */
  activity: string | null
}
/** A dialog or menu is on its terminal (or HQ must assume so), so Enter would pick an option there: blocked by anything but an API error (Bug 72), or
 *  paused on a usage limit. */
export const onDialog = (a: Agent): boolean => a.status === 'paused' || (a.status === 'blocked' && a.blocked_why !== 'api_error')
export const agentDir = (agentId: string): string => path.join(PATHS.agents, agentId)
export const tmuxName = (agentId: string): string => `hq-${agentId}`
export function getAgent(agentId: string): Agent | undefined { return one<Agent>('SELECT * FROM agents WHERE id = ?', agentId) }
/** The live agent whose token this is. Bug 513: only a token in newToken's shape is looked up, so '' (an empty header or bearer, a scrubbed or empty
 *  token file an agent's script read) finds no one, whatever rows hold. The lookup is by hash, so its time says nothing about the token. */
export function agentByToken(token: unknown): Agent | undefined {
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) return undefined
  const a = one<Agent>('SELECT * FROM agents WHERE token_hash = ?', sha(token)); if (!a || a.token_revoked_at) return undefined; return a
}
export function agentBySession(sessionId: string): Agent | undefined { return one<Agent>('SELECT * FROM agents WHERE claude_session_id = ?', sessionId) }
/** An agent as the page gets it: without its token's hash, and without its launch prompt (long, and nothing shows it: it's the
 *  agent's prompt.md). */
export const pageAgent = ({ activity: _line, ...a }: Agent) => ({ ...a, token_hash: undefined, launch_prompt: undefined }) // the line: from patches (Bug 337)
/** Bug 337: the box's line went with a restart (it was kept in memory only, ui.ts extras), so a working agent said "working" and nothing else until its next
 *  hook. Every patch that says it is kept with the agent, whoever sends it (a hook, a build's turn, a helper, the stuck loop). */
bus.on('patch', (p: Patch) => { if (p.entity === 'agent' && p.patch && p.patch.activity !== undefined) keepLine(p.id, p.patch.activity) })
function keepLine(agentId: string, line: unknown): void {
  const said = typeof line === 'string' && line ? line : null
  run('UPDATE agents SET activity = ? WHERE id = ? AND activity IS NOT ?', said, agentId, said) // the same line again (a build's beat): nothing written
}
export function liveAgents(): Agent[] { return q<Agent>("SELECT * FROM agents WHERE status != 'exited' ORDER BY started_at") }
/** Writes agent columns (a key that isn't one is a type error, not a failed UPDATE at runtime). `shown`: fields the page shows that
 *  aren't columns (a hook's activity line), sent in the same patch (Bug 98). */
export function update(agentId: string, fields: Partial<Omit<Agent, 'id'>>, shown: Record<string, unknown> = {}): void {
  // Bug 218: every status change passes here, so an agent that isn't blocked any more loses why it was (the API showed a stale reason)
  if (fields.status !== undefined && fields.status !== 'blocked' && !('blocked_why' in fields)) fields = { ...fields, blocked_why: null }
  // Bug 451: an agent that has ended has no interrupted turn (Bug 110), however it ended (Stop, lost, SessionEnd, a restart's look), and a late report
  // after it ended (a mod's aborted turn.complete) doesn't set one again. A Resume starts a new agent, with none
  if (fields.status === 'exited') fields = { ...fields, interrupted_at: null }
  else if (fields.interrupted_at && getAgent(agentId)?.status === 'exited') { const { interrupted_at: _late, ...rest } = fields; fields = rest }
  const keys = Object.keys(fields) as (keyof typeof fields)[]
  if (keys.length) run(`UPDATE agents SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => fields[k] as never), agentId)
  if (fields.status === 'exited') shown = { ...shown, activity: null } // Bug 122: an agent that has ended is doing nothing, however it ended
  if (keys.length || Object.keys(shown).length) patch('agent', agentId, { ...fields, ...shown })
  if (fields.status === 'exited') resolveEndedAgent(agentId) // Bugs 114, 153: every way an agent ends (Stop, lost, SessionEnd) passes here; its alerts end with it
  if (fields.status === 'exited') settleEnded(agentId) // Bug 425: a refusal whose hosts the user has allowed since: the next session has them
  if (keys.length) agentChanged(agentId, fields) // Bug 99: a waiting `next` looks again if delivery reads what changed
}

export type LaunchSpec = {
  role: Exclude<Role, 'tester'>; // the UI tester is no agent on the board: a headless call (uitester.ts)
  repoId?: string; featureId?: string; ticketId?: string; reviewRequestId?: string; model: string; cwd: string; displayName: string
  launchPrompt: string; worktreeName?: string; permissionMode?: 'plan' | 'acceptEdits'
  extraEnv?: Record<string, string>; repoAllowlist?: string[]; editOverrides?: string[]; size?: string
  /** Folders the session works in besides `cwd` (--add-dir: the TPM's project). Its settings keep their secret files from it too (Bug 511). */
  addDirs?: string[]
  /** Network: localhost only, not even the package registries (the test setup helper, testsetup.ts). */
  localOnly?: boolean
  /** Bug 520: the ports the session's own servers use (an engineer's block, the Launch helper's test ports): its sandbox reaches this machine through
   *  its proxy only on these (roles.ts ownLoopback). */
  localPorts?: number[]
}

/** Bug 519: Claude Code asks whether to trust a folder before a session starts there, and with --worktree it won't start at all in one it doesn't trust.
 *  HQ used to answer for the user with a trust record for the project in ~/.claude.json, which also let the user's own `claude` there load the project's
 *  hooks and MCP servers with no question, ever after. Claude Code's own CLAUDE_CODE_SANDBOXED (for hosts that run it in a sandbox of their own) trusts the
 *  folder for that session only and records nothing (real 2.1.322, 2026-12-03: an engineer with --worktree and a TPM start with no record and no dialog,
 *  the engineer's Bash sandbox still refuses writes; the same code in 2.1.300 and 2.1.332). What a session loads from the project doesn't change:
 *  engineers run --restricted and the TPM --setting-sources '', so nothing comes from it either way. HQ never writes ~/.claude.json. */
export const SESSION_TRUST: Record<string, string> = { CLAUDE_CODE_SANDBOXED: '1' }
/** The agent's own temp folder (Bug 81), private as Claude Code wants it; null when something not ours is already there (/tmp is
 *  everyone's): then the agent uses Claude Code's shared one, as before. */
function agentTmp(agentId: string): string | null {
  const d = agentTmpDir(agentId)
  try { fs.mkdirSync(d, { mode: 0o700 }); return d } catch { /* there already */ }
  try { const s = fs.lstatSync(d); if (!s.isDirectory() || s.uid !== process.getuid?.()) return null; fs.chmodSync(d, 0o700); return d } catch { return null }
}
export async function launchAgent(spec: LaunchSpec): Promise<Agent> {
  const agentId = id(({ engineer: 'eng', architect: 'arch', tpm: 'tpm', launcher: 'launch' } as const)[spec.role])
  const token = newToken()
  const dir = agentDir(agentId)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(dir, 'token'), token, { mode: 0o600 })
  fs.writeFileSync(path.join(dir, HOOK_HEADER_FILE), hookHeaderLine(token), { mode: 0o600 }) // what the SessionStart hook sends (Bug 87)
  // Bug 563: before Claude Code reads its sandbox rules, which keep it from making `.github` itself
  const unmade = (spec.role === 'engineer' || spec.role === 'launcher') && spec.worktreeName ? makeProtectedParents(spec.cwd, spec.worktreeName, spec.editOverrides) : []
  const tmp = agentTmp(agentId) // made in the same tick as the agent's row below: a sweep never sees one without the other
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(buildSettings(spec.role, token, { agentDir: dir, repoId: spec.repoId, repoPath: spec.cwd, worktreeName: spec.worktreeName,
    repoAllowlist: spec.repoAllowlist, editOverrides: spec.editOverrides, localOnly: spec.localOnly, addDirs: spec.addDirs, localPorts: spec.localPorts, tmpDir: tmp ?? undefined }), null, 2),
  { mode: 0o600 })
  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify(buildMcp(path.join(dir, 'token')), null, 2), { mode: 0o600 })
  fs.writeFileSync(path.join(dir, 'prompt.md'), spec.launchPrompt)
  const sessionId = randomUUID()
  const env: Record<string, string> = { HQ_AGENT_ID: agentId, HQ_BACKEND: `http://127.0.0.1:${PORTS.hooks}`, HQ_TOKEN_FILE: path.join(dir, 'token'), DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
    ...quietEnv(), ...SESSION_TRUST, ...(tmp ? { CLAUDE_CODE_TMPDIR: tmp } : {}), ...spec.extraEnv }
  const flags = ['--session-id', sessionId, '--name', spec.displayName, '--settings', path.join(dir, 'settings.json'), '--strict-mcp-config', '--mcp-config', path.join(dir, 'mcp.json'),
    '--plugin-dir', PATHS.plugin, '--append-system-prompt-file', rolePromptPath(spec.role),
    ...roleFlags(spec.role, { worktreeName: spec.worktreeName, model: spec.model, permissionMode: spec.permissionMode }), ...(spec.addDirs ?? []).flatMap((d) => ['--add-dir', d])]
  // Bug 494: only the names agentenv.ts keeps from the terminal's environment (tmux's: the user's whole shell), then HQ's own
  const script = ['#!/bin/bash', ...Object.entries(env).map(([k, v]) => `export ${k}=${shq(v)}`), `cd ${shq(spec.cwd)}`,
    ...cleanStart(Object.keys(env), [CLAUDE_BIN, ...flags].map(shq).join(' '))].join('\n') + '\n'
  const scriptPath = path.join(dir, 'launch.sh'); fs.writeFileSync(scriptPath, script, { mode: 0o700 })
  const t = now()
  run(`INSERT INTO agents(id, role, repo_id, feature_id, ticket_id, review_request_id, model_alias, model_mode, claude_session_id, tmux_session, cwd, token_hash, status, in_plan_mode, started_at,
       launch_prompt, display_name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, agentId, spec.role, spec.repoId ?? null, spec.featureId ?? null, spec.ticketId ?? null,
       spec.reviewRequestId ?? null, spec.model, modeOf(spec.repoId), sessionId, tmuxName(agentId), spec.cwd, sha(token), 'launching',
       spec.role === 'engineer' && spec.permissionMode !== 'acceptEdits' ? 1 : 0, t, spec.launchPrompt, spec.displayName)
  run('INSERT INTO sessions(id, agent_id, claude_session_id, started_at) VALUES (?,?,?,?)', id('ses'), agentId, sessionId, t)
  run('INSERT INTO batches(id, agent_id, text, created_at, method) VALUES (?,?,?,?,?)', id('B'), agentId, spec.launchPrompt, t, 'launch')
  // Bug 97: the binary may have changed since the last look (an update, when HQ_CLAUDE_BIN names the user's own). Never what stops a launch
  const claude = (await checkClaude().catch(() => null))?.runs ?? null
  try {
    await tmux.newSession(tmuxName(agentId), `bash ${shq(scriptPath)}; echo HQ-AGENT-EXITED; sleep 86400`, { cwd: spec.cwd })
  } catch (e) {
    lost(agentId, { launch: String(e) }); throw e // a launch that never started doesn't count against the parallel limit
  }
  const tk = newToken(); fs.writeFileSync(path.join(dir, 'tmux-token'), tk, { mode: 0o600 })
  // Bug 557: tmux runs these with its server's environment (the user's shell, a proxy and all): never through a proxy
  const told = (what: string) => `curl -s -m 2 --noproxy 127.0.0.1 -X POST http://127.0.0.1:${PORTS.hooks}/tmux/${agentId}/${tk}/${what}`
  await tmux.setHook(tmuxName(agentId), 'client-attached', told('attached'))
  await tmux.setHook(tmuxName(agentId), 'client-detached', told('detached'))
  // Bug 494: what it started without, by name, so a tool that fails for want of one has its reason on the agent's Events tab
  const held = await tmux.paneEnvNames(tmuxName(agentId)).then((names) => heldNames(Object.fromEntries(names.map((n) => [n, '1'])), Object.keys(env)), () => [])
  emit({ agentId, source: 'system', kind: 'agent.launched', payload: { role: spec.role, model: spec.model, cwd: spec.cwd, sessionId, claude, held, ...(unmade.length ? { unmade } : {}) } })
  const a = getAgent(agentId)!; patch('agent', agentId, pageAgent(a)); return a
}

/** Agents HQ is stopping at this moment. The terminal goes a moment before the row says exited, and a check that looks in between
 *  must not take the agent for one whose process died by itself (Bug 104). */
const stopping = new Set<string>()
export const beingStopped = (agentId: string): boolean => stopping.has(agentId)
/** `reason` is kept as the agent's `ended_why` (Bug 122), with the time, unless the agent had already ended when the stop began (a second Stop
 *  must not turn "replaced by a fresh start" into "stopped by you"). It's written after the terminal is gone, so a SessionEnd hook arriving while
 *  HQ stops a running agent doesn't leave Claude Code's reason in place of HQ's. */
export async function stopAgent(agentId: string, reason = 'stopped'): Promise<void> {
  const a = getAgent(agentId); if (!a) return
  stopping.add(agentId)
  try { await tmux.killSession(a.tmux_session) } finally { stopping.delete(agentId) } // the row is written in this same step, below
  update(agentId, a.status === 'exited' ? { status: 'exited' } : { status: 'exited', ended_at: now(), ended_why: reason })
  revokeToken(agentId); resolveKind('dialog', agentId) // a session that's over has no dialog (Bug 62)
  run('UPDATE sessions SET ended_at = ?, end_reason = ? WHERE agent_id = ? AND ended_at IS NULL', now(), reason, agentId)
  emit({ agentId, source: 'system', kind: 'agent.stopped', payload: { reason } })
}
/** An agent whose process is gone without HQ stopping it: exited, token revoked, and `agent.lost` for whoever cleans up. */
export function lost(agentId: string, payload: Record<string, unknown> = {}): void {
  const ended = getAgent(agentId)?.status === 'exited' // already gone another way: why and when it ended stay (Bug 122)
  update(agentId, ended ? { status: 'exited' } : { status: 'exited', ended_at: now(), ended_why: 'lost' })
  revokeToken(agentId); resolveKind('dialog', agentId); emit({ agentId, source: 'system', kind: 'agent.lost', payload })
}
export function revokeToken(agentId: string): void {
  update(agentId, { token_revoked_at: now() })
  scrubTokens(agentId)
}
/** Bug 510: the agent's token leaves its folder once it is no good: its http hooks' copies in `settings.json` (an X-HQ-Token header for each kind
 *  of hook) are taken out, the rest of the file kept (HQ reads its sandbox lists after the agent has gone), then `token` and `hook-header` go, and
 *  (Bug 526) `tmux-token`, its terminal's attach hooks' own: an ended agent's attach or detach is no business of HQ's any more.
 *  In that order, so a folder that still has `token` may still hold a copy, and start-up scrubs it again (scrubEnded). Nothing else there holds
 *  the token: launch.sh and mcp.json name the token file, not what is in it (agenttoken.test.ts reads every file of a launched agent). */
export function scrubTokens(agentId: string): void {
  const dir = agentDir(agentId), file = path.join(dir, 'settings.json')
  try {
    const text = fs.readFileSync(file, 'utf8')
    if (text.includes(TOKEN_HEADER)) fs.writeFileSync(file, JSON.stringify(JSON.parse(text, (k, v) => k === TOKEN_HEADER ? undefined : v), null, 2), { mode: 0o600 })
  } catch { /* no settings, or not JSON: nothing of ours to take out */ }
  for (const f of ['tmux-token', 'token', HOOK_HEADER_FILE]) { try { fs.rmSync(path.join(dir, f)) } catch {} } // Bug 526: the attach hooks' token too
}
/** Bug 510: at start-up, the folders of agents that ended with their token still on disk: one that ended halfway through its scrub, and once
 *  (`tokens_scrubbed`) every agent that ended before the scrub existed. The rest are only checked for a `token`, `hook-header` or (Bug 526) `tmux-token`
 *  file: agents that ended before the tmux one was taken out too. */
export function scrubEnded(): number {
  const all = !getSetting('tokens_scrubbed', false); let n = 0
  for (const { id: agentId } of q<{ id: string }>("SELECT id FROM agents WHERE status = 'exited' OR token_revoked_at IS NOT NULL")) {
    const dir = agentDir(agentId)
    if (!all && !['token', HOOK_HEADER_FILE, 'tmux-token'].some((f) => fs.existsSync(path.join(dir, f)))) continue
    if (fs.existsSync(dir)) { scrubTokens(agentId); n++ }
  }
  if (all) setSetting('tokens_scrubbed', true)
  return n
}
/** The agent's tmux token (the attach/detach hooks send it), or null: none in its file, or none of newToken's shape (Bug 513). Check one with sameSecret. */
export const tmuxToken = (agentId: string): string | null => readSecret(path.join(agentDir(agentId), 'tmux-token'), TOKEN_SHAPE)

/** On startup: reconcile DB agents with live tmux sessions. */
export async function recoverAgents(): Promise<void> {
  for (const a of liveAgents()) {
    const alive = await tmux.hasSession(a.tmux_session)
    const dead = alive ? await tmux.paneDead(a.tmux_session) : true
    if (!alive || dead) lost(a.id, { alive, dead })
    else {
      // A "until they detach" hold with nobody attached is left over (e.g. from the old rule that counted HQ's own view): clear it.
      if ((a.takeover_locked_until ?? 0) > now() + 86_400_000 && !(await tmux.clientPids(a.tmux_session)).length) update(a.id, { takeover_locked_until: 0 })
      emit({ agentId: a.id, source: 'system', kind: 'agent.recovered', payload: {} })
    }
  }
}
export function allAgents(): Agent[] { return q<Agent>('SELECT * FROM agents ORDER BY started_at DESC LIMIT 200') }
export { db }
