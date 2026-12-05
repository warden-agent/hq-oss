// The tester: as an auto run ends, one agent tries what the run built the way a person would, in a real browser (the rules are in testerrules.ts). Only
// features the run touched, only their screen criteria, a fixed number of actions each, and pages read as text, not screenshots: about 20,000 tokens a
// feature on the small engineer model. What it finds goes in the run's summary; nothing is sent back, because by now the work is merged.
// It is one headless Claude Code call (checker.ts), not an agent with a terminal. Its only tools are HQ's browser tools (testermcp.mjs), which Claude Code
// starts from the command HQ gives it: that command is HQ's own test sandbox around the MCP server, so the app and the browser run with localhost only and
// none of the user's credentials, in a throwaway checkout of main. An agent can't start a browser itself: Claude Code's own sandbox refuses it (smoke.ts).
// Spike on the real 2.1.322, 2026-11-17: four criteria tried in 6 actions (of 15), both planted problems found, nothing false, 12 s, about 20,000 tokens.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { DEFAULTS, PATHS } from './config.ts'
import { modelsOf } from './roles.ts'
import { call, STREAMED, toolCalls, type ToolCall } from './checker.ts'
import { appSpec, blocked, browsersPrefix, prepareApp, startWhy, type LookPlan } from './smoke.ts'
import { cleanEnv, inCheckout, ownTmp, runCache, runMark, runSandboxed, sandboxCommand } from './testrun.ts'
import { endMarked, RUN_MARK } from './procs.ts'
import { keepReport, testerPrompt, TESTER_SYSTEM, type ToTry, type Tried } from './testerrules.ts'
import { shq, startIn } from './util.ts'
import { readPlain } from './safefs.mjs'

const MCP = path.join(import.meta.dirname, 'testermcp.mjs')
/** Actions a feature gets (each open, click or type), and how long the whole try may take. */
export const TESTER_ACTIONS = Number(process.env.HQ_TESTER_ACTIONS) || 15
const TIMEOUT_MS = (Number(process.env.HQ_TESTER_TIMEOUT_S) || 600) * 1000
const TOOLS = ['open', 'click', 'type', 'done'].map((t) => `mcp__browse__${t}`).join(',')
const require = createRequire(import.meta.url)
/** HQ's own MCP SDK and zod, for the sandboxed server to import by path (the checkout it runs in has neither). */
const sdk = (): string => { const p = require.resolve('@modelcontextprotocol/sdk/server/mcp.js'), at = '@modelcontextprotocol/sdk'; return p.slice(0, p.indexOf(at) + at.length) }
const zod = (): string => path.dirname(require.resolve('zod'))
/** The tester's model in this project: its mode's; on Default the small engineer's, unless the user has set one for it. */
export const testerModel = (repoId: string): string => { const m = modelsOf(repoId); return m.tester ?? m.engineer_s ?? DEFAULTS.models.engineer_s }

type Out = { started: boolean | null; why: string | null; actions: { tool: string; ok: boolean }[]; report: unknown }
/** What a browse session (this tester's, or the first-map session's: firstmap.ts) ended with, as Claude Code itself told HQ (checker.ts toolCalls), never from
 *  the file the tools' server keeps in the checkout, which the app under test can write too (Bug 501). `report`: the input of the last `last` call the server
 *  took (an `ok` answer), null when none was; `actions`: the opens, clicks and typing it asked for. */
export function browseOutcome(calls: ToolCall[], last: 'done' | 'write_map'): { report: Record<string, unknown> | null; actions: number } {
  const ours = calls.filter((c) => c.name.startsWith('mcp__browse__')), name = (c: ToolCall) => c.name.slice('mcp__browse__'.length)
  return { report: ours.filter((c) => name(c) === last && c.ok === true).at(-1)?.input ?? null, actions: ours.filter((c) => ['open', 'click', 'type'].includes(name(c))).length }
}
/** What the server's file says about why the app didn't start, as words only (its `started: false`): a file the app can write, so it never outweighs a
 *  report Claude Code told HQ of; it only explains a session that ended without one. */
export const notStarted = (seen: { started?: unknown; why?: unknown } | null): string | null =>
  seen?.started === false ? (typeof seen.why === 'string' && seen.why ? seen.why.slice(0, 300) : 'the app couldn\'t be started') : null
/** The command Claude Code starts the browser tools with: HQ's test sandbox around the MCP server, in `wt`, with the clean environment a test run gets
 *  (Claude Code starts its MCP servers bare). `out`: where the server writes what the agent did, in the checkout, the one folder HQ and it both reach.
 *  `plan`: as prepareApp left it for this checkout (a port it moved is refused to the sandbox, Bug 374). */
export function serverCommand(wt: string, plan: LookPlan, out: string, tmp: string | null, more: Record<string, unknown> = {}, mark: string | null = null):
  { command: string; args: string[] } {
  const spec = { ...appSpec(wt, plan), sdk: sdk(), zod: zod(), cap: TESTER_ACTIONS, out, ...more } // more: the first-map session's mode, cap and rules (firstmap.ts)
  const inner = `cd ${shq(wt)} && ${browsersPrefix()}exec ${shq(process.execPath)} ${shq(MCP)} ${shq(JSON.stringify(spec))}`
  const cache = runCache(wt, tmp, false) // Bug 517: its project's package caches, which it may only read
  const box = sandboxCommand(wt, inner, { network: false, block: blocked(plan), tmp, cache }) // Bug 498: its own temp folder, the one it may write
  const env = { ...cleanEnv(tmp, null, cache), ...(mark ? { [RUN_MARK]: mark } : {}) } // Bug 547: `mark` (runMark) on all it starts, ended with endMarked
  // Bug 575: from the checkout, not from Claude Code's folder, which the sandbox hides
  return startIn(wt, { command: '/usr/bin/env', args: ['-i', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), box.bin, ...box.args] })
}
/** Tries one feature on `sha` (main as the run leaves it). `stopped`: auto mode went off or stopped meanwhile; nothing is kept. Everything it starts (the
 *  checkout, the call, the sandboxed server with the app and the browser under it) ends with it, however it ends. */
export function tryFeature(o: { repoPath: string; repoId: string; sha: string; plan: LookPlan; feature: ToTry; gen: number; runId: string }): Promise<Tried | 'stopped'> {
  const f = o.feature, base = { feature: f.handle, title: f.title, tickets: f.tickets }
  const skipped = (why: string): Tried => ({ ...base, state: 'skipped', why })
  return inCheckout(o.repoPath, o.sha, 'tester', o.gen, { repoId: o.repoId, ticketId: null, what: 'tester' }, async (wt, signal): Promise<Tried | 'stopped'> => {
    const got = await prepareApp(wt, o.plan, { signal, run: runSandboxed })
    if (got.kind === 'stopped') return 'stopped'
    if (got.kind !== 'ready') return skipped(got.kind === 'no_start' ? `the app couldn't be started (${got.why})` : got.why)
    const plan = got.plan
    const out = path.join(wt, '.hq-tester.json'), own = ownTmp(), said = toolCalls(), mark = runMark()
    try {
      const servers = { mcpServers: { browse: { type: 'stdio', ...serverCommand(wt, plan, out, own.tmp, {}, mark) } } }
      const m = testerModel(o.repoId), today = new Date().toISOString().slice(0, 10)
      const c = await call({ args: ['--model', m, '--tools', '', '--strict-mcp-config', '--mcp-config', JSON.stringify(servers), '--allowedTools', TOOLS, ...STREAMED,
        '--system-prompt', TESTER_SYSTEM],
        prompt: testerPrompt(f, TESTER_ACTIONS, today), signal, timeoutMs: TIMEOUT_MS, onEvent: said.onEvent })
      if (mark) await endMarked(mark) // Bug 547: the app and anything it started, before HQ reads what they left
      if (c.kind === 'stopped') return 'stopped'
      let seen: Out | null = null; try { seen = JSON.parse(readPlain(out)) as Out } catch { /* the server never wrote one, or not as a plain file (Bug 484) */ }
      keep(o.repoId, o.runId, f.handle, seen)
      if (c.kind === 'error') return skipped(`the tester couldn't be asked (${c.why})`)
      const got = browseOutcome(said.calls(), 'done'), down = notStarted(seen)
      if (!got.report) return skipped(down ? startWhy(down, plan) : 'the tester ended without saying what it found')
      return { ...base, state: 'tried', ...keepReport(got.report, f.criteria.map((x) => x.id)), actions: got.actions, ms: c.ms, tokens: c.tokens, model: m }
    } finally { if (mark) await endMarked(mark); await own.done() }
  })
}
/** What the tester did on a feature, step by step, kept in HQ's own folder for the project (never in the user's repo): the record a later replay would start
 *  from. Nothing reads it yet. */
function keep(repoId: string, runId: string, handle: string, seen: Out | null): void {
  if (!seen?.actions.length) return
  try {
    const dir = path.join(PATHS.projects, repoId, 'tried'); fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${runId}-${handle.replace(/[^A-Za-z0-9-]/g, '_')}.json`), JSON.stringify({ at: Date.now(), feature: handle, ...seen }, null, 1))
  } catch { /* a record only: the summary has what matters */ }
}
