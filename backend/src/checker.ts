// A second reader for auto mode: one fresh, one-shot question to Claude with no tools. On auto the same engineer writes the plan, the code and the tests, so
// if it misreads the ticket all three agree with each other. This asks a session that saw none of the engineer's reasoning: the plan check (plancheck.ts)
// before building, and the diff check (diffcheck.ts) before a merge. Not an agent: no terminal, no tools, no MCP, no hooks, no session kept; a few thousand
// tokens, a few seconds, and it ends by itself.
// Spike on the real 2.1.322, 2026-11-16: `claude -p --tools "" --json-schema …` answered in about 3 s with ~1,500 tokens in and ~400 out, through the same
// login the agents use (`--bare` can't be used: it never reads that login); an API error exits 1 with `is_error: true` in the same JSON.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { CLAUDE_BIN, PATHS } from './config.ts'
import { modelFor, secretReadRules } from './roles.ts'
import { keeps, userNames } from './agentenv.ts'
import type { Finding } from './checks.ts'

export type Asked = { kind: 'answer'; findings: Finding[]; ms: number; tokens: number; model: string } | { kind: 'error'; why: string } | { kind: 'stopped' }

export const MAX_FINDINGS = 3
const SCHEMA = JSON.stringify({ type: 'object', required: ['verdict', 'findings'], properties: { verdict: { type: 'string', enum: ['ok', 'send_back'] },
  findings: { type: 'array', maxItems: MAX_FINDINGS, items: { type: 'object', required: ['about', 'problem'], properties: { about: { type: 'string' }, problem: { type: 'string' } } } } } })
const TIMEOUT_MS = (Number(process.env.HQ_CHECK_TIMEOUT_S) || 180) * 1000

/** The rules both checks hold the reader to, enforced here and not left to it: every finding is about a criterion of the ticket or is the check's own kind
 *  (`other`), at most three, each with something to say. What's left is what HQ acts on; none left means the reader found nothing. */
export function keepFindings(raw: unknown, ids: string[], other: string): Finding[] {
  const list = Array.isArray(raw) ? raw : [], out: Finding[] = []
  for (const f of list) {
    const about = String((f as Finding | null)?.about ?? '').trim(), problem = String((f as Finding | null)?.problem ?? '').replace(/\s+/g, ' ').trim()
    const id = ids.find((x) => x.toLowerCase() === about.toLowerCase()) ?? (about.toLowerCase() === other ? other : null)
    if (id && problem.length >= 10 && out.length < MAX_FINDINGS) out.push({ about: id, problem: problem.slice(0, 600) })
  }
  return out
}
const running = new Set<number>() // the process groups of the calls under way
/** The backend is going down: a call's time limit is a timer in this process, and nobody would read its answer. */
export function killChecks(): void { for (const g of running) { try { process.kill(-g, 'SIGKILL') } catch { /* gone */ } } }
/** Where the calls run: a folder of HQ's own with nothing in it, so no project's files or settings are in reach. */
const cwd = (): string => { const d = path.join(PATHS.home, 'checks'); fs.mkdirSync(d, { recursive: true }); return d }
/** What the call's environment keeps of the backend's (Bugs 526, 534): the names an agent keeps (agentenv.ts: the user's login, PATH, HOME, a proxy and
 *  its certificates, plus HQ_AGENT_ENV), never the rest of the user's shell. That leaves out the variables a Claude Code session sets for what it starts
 *  (the backend may have been started from one: CLAUDECODE, CLAUDE_CODE_ENTRYPOINT), which would make this a session inside a session, and keeps the
 *  login ones the old `^CLAUDE` filter dropped (CLAUDE_CONFIG_DIR, CLAUDE_CODE_USE_BEDROCK), so a check signs in as the agents do. */
const env = (): NodeJS.ProcessEnv => {
  const extra = userNames()
  return { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => keeps(k, process.env, extra))), DISABLE_AUTOUPDATER: '1' }
}
/** Bug 534: what a call with file tools (Read, Grep, Glob: the backend checker's) may read, as settings of its own: only its folder and its --add-dir
 *  folders (blockReadsOutsideWorkingDirectories), never a project's secret files in them nor Claude Code's, HQ's or the home's keys (roles.ts
 *  secretReadRules, the agents' rules). Real 2.1.322, 2026-12-03, `-p` with the checker's flags: a link inside its folder or a recording to a file or
 *  folder outside them was refused already ("resolves through a symlink to …, which is outside the allowed working directories"), and Grep and Glob passed
 *  over links; this says it in HQ's own settings, so it holds whatever Claude Code a user runs (HQ_CLAUDE_BIN) and with nothing to ask in `-p`. */
export const readerSettings = (dirs: string[]): Record<string, unknown> => ({ permissions: { disableBypassPermissionsMode: 'disable', disableAutoMode: 'disable',
  blockReadsOutsideWorkingDirectories: true, deny: secretReadRules(dirs) } })
const valueOf = (args: string[], name: string): string | undefined => { const i = args.lastIndexOf(name); return i >= 0 ? args[i + 1] ?? '' : undefined }
/** Bug 574: the session gets only the MCP servers HQ names (`--mcp-config`), none of the user's (~/.claude.json, a project's .mcp.json, a plugin's) and
 *  no claude.ai connectors. Real 2.1.322 (2026-12-04, connections logged through a local proxy): a session without --strict-mcp-config fetches the
 *  user's claude.ai connector list from mcp-proxy.anthropic.com at start, in -p too, even with CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC; with it, it
 *  never connects there. Every agent (agents.ts launchAgent) and every one-off call starts this way. */
export const strictMcp = (args: string[]): boolean => args.includes('--strict-mcp-config') && valueOf(args, '--mcp-config') !== undefined
/** A call's flags as HQ runs them: every call names its MCP servers (strictMcp) and its tools (with no `--tools`, Claude Code gives it all of them, Bash
 *  and Edit too), and one that has any of Claude Code's own (not just MCP tools, `--tools ''`) gets readerSettings for its folder and its --add-dir folders, here, where no caller can leave it
 *  out. A string: why HQ won't make the call. */
export function callArgs(args: string[], dir: string): string[] | string {
  const tools = valueOf(args, '--tools')
  if (tools === undefined) return 'HQ\'s call to Claude Code named no tools'
  if (!strictMcp(args)) return 'HQ\'s call to Claude Code didn\'t name its MCP servers'
  if (!tools.trim()) return args
  if (args.includes('--settings')) return 'HQ\'s call to Claude Code with file tools came with settings of its own'
  return [...args, '--settings', JSON.stringify(readerSettings([dir, ...args.flatMap((a, i) => a === '--add-dir' && args[i + 1] ? [args[i + 1]!] : [])]))]
}

type Raw = { is_error?: boolean; result?: unknown; structured_output?: { verdict?: unknown; findings?: unknown }; usage?: Record<string, number>; total_cost_usd?: number }
export type Called = { kind: 'result'; r: Raw; ms: number; tokens: number } | { kind: 'error'; why: string } | { kind: 'stopped' }
/** One headless Claude Code call (`claude -p`, the prompt on its input), in a process group of its own that ends with the call: when it answers, at its time
 *  limit, when `signal` fires, or when the backend goes down. `result`: what it printed as its last JSON line, when the call itself didn't fail. `error`: why
 *  not, in words for the user. `stopped`: `signal` ended it; nothing follows. `env`: more variables for it (and for what it starts). `cwd`: the folder it starts in
 *  (HQ's own empty folder, by default; a checkout when it has read tools and needs one to read, backendcheck.ts). `onEvent`: each JSON line it prints, as it
 *  comes (with STREAMED: every message of the session, its tool calls among them). */
export function call(o: { args: string[]; prompt: string; signal?: AbortSignal; timeoutMs?: number; env?: Record<string, string>; cwd?: string
  onEvent?: (e: Record<string, unknown>) => void }): Promise<Called> {
  return new Promise((resolve) => {
    if (o.signal?.aborted) return resolve({ kind: 'stopped' })
    const began = Date.now(), limit = o.timeoutMs ?? TIMEOUT_MS, dir = o.cwd ?? cwd(), args = callArgs(o.args, dir)
    if (typeof args === 'string') return resolve({ kind: 'error', why: args })
    const p = spawn(CLAUDE_BIN, ['-p', ...args], { cwd: dir, env: { ...env(), ...o.env }, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }); if (p.pid) running.add(p.pid)
    let out = '', err = '', timedOut = false, result: Called | null = null, part = ''
    const kill = () => { try { process.kill(-p.pid!, 'SIGKILL') } catch { /* gone */ } }
    const timer = setTimeout(() => { timedOut = true; kill() }, limit)
    o.signal?.addEventListener('abort', kill)
    const done = (r: Called) => { if (result) return; result = r; clearTimeout(timer); o.signal?.removeEventListener('abort', kill); if (p.pid) running.delete(p.pid); resolve(r) }
    const events = (s: string) => {
      const lines = (part + s).split('\n'); part = lines.pop() ?? ''; if (part.length > 32 << 20) part = '' // a line that long is no message of HQ's
      for (const l of lines) {
        if (!l.startsWith('{')) continue
        try { const e = JSON.parse(l) as unknown; if (e && typeof e === 'object') o.onEvent!(e as Record<string, unknown>) } catch { /* not one */ }
      }
    }
    p.stdout.setEncoding('utf8').on('data', (s: string) => { out = (out + s).slice(-200_000); if (o.onEvent) events(s) })
    p.stderr.setEncoding('utf8').on('data', (s: string) => { err = (err + s).slice(-2000) })
    p.on('error', (e) => done({ kind: 'error', why: `Claude Code wouldn't start (${e.message})` }))
    p.stdin.on('error', () => {}) // it went before it read the prompt: `close` says why
    p.on('close', (code) => {
      kill() // what it started (an MCP server of HQ's, with an app and a browser under it) goes with it
      if (o.signal?.aborted) return done({ kind: 'stopped' })
      if (timedOut) return done({ kind: 'error', why: `no answer within ${Math.round(limit / 1000)} s` })
      const line = out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).at(-1)
      let r: Raw | null = null
      try { r = line ? JSON.parse(line) : null } catch { r = null }
      const said = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
      const said0 = err.split('\n').filter((l) => /[a-z]{3}/i.test(l) && !/^\s*at /.test(l)) // not a stack trace's lines, or the marks under one
      const lastWords = said0.find((l) => /error/i.test(l)) ?? said0.at(-1)
      if (!r) return done({ kind: 'error', why: said(lastWords) || `Claude Code ended with code ${code} and no answer` })
      if (r.is_error || code !== 0) return done({ kind: 'error', why: said(r.result) || `Claude Code ended with code ${code}` })
      const u = r.usage ?? {}, tokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0)
      done({ kind: 'result', r, ms: Date.now() - began, tokens })
    })
    p.stdin.end(o.prompt)
  })
}
/** The flags every call of HQ's shares: nothing of the user's or a project's settings, no slash commands, no session kept, one JSON line out. */
export const PLAIN = ['--setting-sources', '', '--disable-slash-commands', '--no-session-persistence', '--output-format', 'json']
/** PLAIN, with every message of the session printed as it comes, a JSON line each (`call`'s onEvent), and the same result line last. Checked on the real
 *  2.1.322, 2026-12-03: an MCP tool call is an `assistant` message's `tool_use` block with its whole input, and its answer a `user` message's `tool_result`
 *  with `is_error: true` when the tool said so. */
export const STREAMED = ['--setting-sources', '', '--disable-slash-commands', '--no-session-persistence', '--output-format', 'stream-json', '--verbose']
export type ToolCall = { name: string; input: Record<string, unknown>; ok: boolean | null }
/** The tool calls of a session, as Claude Code itself tells them (STREAMED): what the agent asked each tool and whether the tool answered with an error
 *  (`ok` null: no answer came). HQ's own record of what an agent said through a tool, which nothing the tool runs beside can write (Bug 501: the tools'
 *  server runs in the test sandbox with the app under test, which can write the checkout and any file the server could leave there). */
export function toolCalls(): { onEvent: (e: Record<string, unknown>) => void; calls: () => ToolCall[] } {
  const list: (ToolCall & { id: string })[] = []
  const blocks = (e: Record<string, unknown>): Record<string, unknown>[] => {
    const c = (e.message as { content?: unknown } | undefined)?.content; return Array.isArray(c) ? c.filter((b) => b && typeof b === 'object') : []
  }
  const onEvent = (e: Record<string, unknown>): void => {
    for (const b of blocks(e)) {
      if (e.type === 'assistant' && b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
        const input = b.input && typeof b.input === 'object' && !Array.isArray(b.input) ? b.input as Record<string, unknown> : {}
        list.push({ id: b.id, name: b.name, input, ok: null })
      } else if (e.type === 'user' && b.type === 'tool_result') { const t = list.find((x) => x.id === b.tool_use_id && x.ok === null); if (t) t.ok = b.is_error !== true }
    }
  }
  return { onEvent, calls: () => list.map(({ name, input, ok }) => ({ name, input, ok })) }
}

/** Asks a reader once. `system`: who the reader is and its rules. `prompt`: what it reads. `ids`: the ticket's criterion ids, and `other` the one more thing a
 *  finding may be about. An answer is the findings that keep to the rules (keepFindings); `error` is anything else, with why, in words for the user: the
 *  call failed, ran out of time, or answered with something that isn't the answer asked for. `stopped`: `signal` ended it; nothing follows. */
export async function ask(o: { repoId: string | null | undefined; system: string; prompt: string; ids: string[]; other: string; signal?: AbortSignal }): Promise<Asked> {
  const model = modelFor('architect', o.repoId) // the reader's model is its project's mode's (config.ts MODES)
  const c = await call({ args: ['--model', model, '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', ...PLAIN, '--json-schema', SCHEMA, '--system-prompt', o.system],
    prompt: o.prompt, signal: o.signal })
  if (c.kind !== 'result') return c
  const a = c.r.structured_output
  if (!a || (a.verdict !== 'ok' && a.verdict !== 'send_back') || !Array.isArray(a.findings)) return { kind: 'error', why: 'the answer wasn\'t in the form HQ asked for' }
  return { kind: 'answer', findings: a.verdict === 'ok' ? [] : keepFindings(a.findings, o.ids, o.other), ms: c.ms, tokens: c.tokens, model }
}
