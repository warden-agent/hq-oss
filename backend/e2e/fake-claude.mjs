#!/usr/bin/env node
// Stand-in for the Claude Code binary in HQ's e2e tests (HQ_CLAUDE_BIN): no model, no tokens. It reports SessionStart to HQ
// the way Claude Code's command hook does, locks its --worktree the way Claude Code does, then idles until killed. A killed
// Claude Code leaves that lock behind, and so does this. The tests act as the agent themselves, with its token.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { callHost, readControl } from '../src/hostcall.mjs'

const args = process.argv.slice(2)
// `--version`, as HQ asks it at start and before each launch (Bug 97): the harness says which one, and by default it's the one HQ was checked on
if (args.includes('--version')) { console.log(`${process.env.HQ_FAKE_VERSION ?? '0.0.0'} (Claude Code)`); process.exit(0) }
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
// `-p`: HQ's one-shot reader (src/checker.ts), which answers a plan or a diff check and ends. No model here: what it reads says what it answers. A line
// `FAKE-CHECK: <json>` anywhere in the prompt (a test puts it in the plan, or in a file of the diff) is the structured answer; with none, "ok". `FAKE-CHECK:
// error` is an API error (exit 1, as the real one), `hang` never answers, `garbage` answers with something that isn't the answer asked for, `hold <name>`
// answers "ok" once the test makes $HOME/<name>. Each call is logged to $HOME/fake-checks.jsonl, so a test can count them and read what the reader was shown.
if (args.includes('-p')) {
  let prompt = ''; for await (const c of process.stdin) prompt += c
  const said = /FAKE-CHECK: (.*)/.exec(prompt)?.[1]?.trim()
  const call = { pid: process.pid, system: flag('--system-prompt'), prompt, model: flag('--model'), tools: flag('--tools'),
    cwd: process.cwd(), mcp: flag('--mcp-config'), strictMcp: args.includes('--strict-mcp-config'),
    addDirs: args.flatMap((a, i) => a === '--add-dir' ? [args[i + 1]] : []), claudeEnv: Object.keys(process.env).filter((k) => /^CLAUDE/.test(k)),
    settings: flag('--settings') ?? null, envNames: Object.keys(process.env) }
  fs.appendFileSync(path.join(process.env.HOME, 'fake-checks.jsonl'), `${JSON.stringify(call)}\n`)
  // The tester's call (src/tester.ts) and the first-map session (src/firstmap.ts) come with HQ's browser tools as an MCP server. The stand-in starts no server
  // and no browser: it prints the session's tool calls as Claude Code does with --output-format stream-json (Bug 501: HQ takes what the session reported
  // from there, never from the server's file): an open, a click and the last call, `done` with a report or `write_map` with a map. A `FAKE-TESTER: <json>` line in
  // the prompt (a test puts it in a criterion's text) changes that: `report` is done's input, `started: false` (with `why`) is a server whose app didn't start,
  // whose file says so and whose tools the session can't use. With none, a short try that found nothing, or a one-screen map. `FAKE-TESTER: hang` never
  // answers, `error` is an API error, `silent` ends without calling done.
  if (flag('--mcp-config')?.includes('"browse"')) {
    const told = /FAKE-TESTER: (.*)/.exec(prompt)?.[1]?.trim(), map = /^You write the feature map/.test(flag('--system-prompt') ?? '')
    if (told === 'hang') { setInterval(() => {}, 1000); await new Promise(() => {}) }
    if (told === 'error') { console.log(JSON.stringify({ type: 'result', is_error: true, result: 'API Error: Overloaded' })); process.exit(1) }
    const own = told && told !== 'silent' ? JSON.parse(told) : {}, n = { i: 0 }
    const call = (name, input, answer, isError = false) => {
      const id = `toolu_fake${++n.i}`
      console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: `mcp__browse__${name}`, input }] } }))
      console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: answer }], ...(isError ? { is_error: true } : {}) }] } }))
    }
    if (own.started === false) { // the server's app didn't start: its file says why, and each tool says so
      const spec = /'(\{.*\})'\s*$/.exec(JSON.parse(flag('--mcp-config')).mcpServers.browse.args.at(-1) ?? '')?.[1]
      const out = spec ? JSON.parse(spec.replace(/'\\''/g, "'")).out : null
      if (out) fs.writeFileSync(out, JSON.stringify({ started: false, why: own.why ?? 'the app didn\'t start', output: null, actions: [], report: null }))
      call('open', { path: '/' }, `${own.why ?? 'the app didn\'t start'}. There is nothing to try: call done and say so.`, true)
    } else if (told !== 'silent') {
      call('open', { path: '/' }, 'Page / "App"\n- button "Add"'); call('click', { role: 'button', name: 'Add' }, 'Page / "App"\n- button "Add"')
      if (map) call('write_map', { map: own.map ?? '## Start (page)\n- "Add" button: puts an item on the list\n' }, 'Taken. Stop now.')
      else call('done', own.report ?? { tried: ['Opened the start page', 'Pressed Add'], problems: [] }, 'Recorded. Stop now.')
    }
    console.log(JSON.stringify({ type: 'result', is_error: false, result: 'Done.', usage: { input_tokens: 19000, output_tokens: 1200 }, duration_ms: 9 })); process.exit(0)
  }
  // The UI tester (src/uitester.ts). Its planning call answers scenarios: `FAKE-PLAN: <json>` in the prompt (a test puts it in a criterion's text), else two.
  // `FAKE-PLAN: error` is an API error, `hang` never answers.
  if (/^You plan how to test/.test(flag('--system-prompt') ?? '')) {
    const plan = /FAKE-PLAN: (.*)/.exec(prompt)?.[1]?.trim()
    if (plan === 'error') { console.log(JSON.stringify({ type: 'result', is_error: true, result: 'API Error: Overloaded' })); process.exit(1) }
    if (plan === 'hang') { setInterval(() => {}, 1000); await new Promise(() => {}) }
    const structured_output = plan ? JSON.parse(plan) : { scenarios: [{ kind: 'basic', title: 'See the list', goal: 'Open the app and see the list of items on it.' },
      { kind: 'weird', title: 'Add nothing', goal: 'Press Add with an empty name and see what the app says.' }] }
    console.log(JSON.stringify({ type: 'result', is_error: false, result: '', structured_output, usage: { input_tokens: 3000, output_tokens: 500 }, total_cost_usd: 0.01 })); process.exit(0)
  }
  // The backend checker (src/backendcheck.ts) reads the recordings of the tester's run. `FAKE-BACKEND: <json>` in its prompt is its answer: a test puts it in
  // a backend criterion's text, where the other readers (which also see criteria) don't take it for theirs. `FAKE-CHECK:` works for it too, as for any reader.
  const backend = /^You check what a web app's backend did/.test(flag('--system-prompt') ?? '') ? /FAKE-BACKEND: (.*)/.exec(prompt)?.[1]?.trim() : null
  if (backend) {
    console.log(JSON.stringify({ type: 'result', is_error: false, result: '', structured_output: JSON.parse(backend), usage: { input_tokens: 9000, output_tokens: 700 }, duration_ms: 7 }))
    process.exit(0)
  }
  // Its sessions come with the browser and HQ's scenario tools. The stand-in starts neither: it does what they and Claude Code's hooks would, against the
  // tester's host (src/uitesthost.mjs, which is real: the app runs under it): for each scenario in the prompt, start it, open the page, look, click Add, and
  // finish it. As a browser would, it asks the app for the page when it opens it, and POSTs to /api/add when it clicks (at the address the host gave it).
  // `FAKE-UITEST: <json>` (by scenario id) is what it reports for each; with none, "ok". `hang` never answers; `error` is an API error. `page <name>` (Bug 460)
  // waits for $HOME/<name> before it opens the page, and reports what the app answered as a problem with A1, for a test to see whose app it was shown.
  // Each browser step's hooks are the ones HQ gave in --settings, run as Claude Code runs a command hook: in a shell, the hook's JSON on its stdin, its answer
  // on stdout (Bug 486: so what HQ puts in that command is what runs). A scenario that won't start ends the session, after one try at the page, as a real
  // tester may make: Claude Code runs that step's hooks all the same.
  const uitest = JSON.parse(flag('--mcp-config') ?? '{}').mcpServers?.uitest
  if (uitest) {
    const tools = JSON.parse(uitest.args[1]), told = /FAKE-UITEST: (.*)/.exec(prompt)?.[1]?.trim(), ctrl = tools.ctrl, page = /^page (\S+)$/.exec(told ?? '')?.[1]
    if (told === 'error') { console.log(JSON.stringify({ type: 'result', is_error: true, result: 'API Error: Overloaded' })); process.exit(1) }
    // As the scenario tools do (Bug 516): the run's control token from the file HQ names, sent only to a host that proved it is this run's (Bug 551)
    const control = readControl(tools.header)
    const host = async (what, body) => { const r = await callHost(ctrl, what, JSON.stringify(body), control); return 'text' in r ? JSON.parse(r.text) : { ok: false, why: r.refused } }
    const hooks = JSON.parse(flag('--settings') ?? '{}').hooks ?? {}
    const hook = (event, h) => {
      const c = hooks[event]?.find((m) => new RegExp(m.matcher).test(h.tool_name))?.hooks?.[0]?.command; if (!c) return {}
      try { return JSON.parse(execFileSync('/bin/sh', ['-c', c], { input: JSON.stringify({ hook_event_name: event, ...h }), encoding: 'utf8' }) || '{}') } catch { return {} }
    }
    let n = 0, seen = ''
    const tool = async (name, input, answer, act) => { const h = { tool_name: `mcp__browser__browser_${name}`, tool_input: input, tool_use_id: `t${++n}` }
      const pre = hook('PreToolUse', h); if (pre.hookSpecificOutput) return pre.hookSpecificOutput.permissionDecisionReason
      if (act) seen = await act().then((r) => r.text()).catch((e) => `no answer (${e.message})`)
      hook('PostToolUse', { ...h, tool_response: [{ type: 'text', text: answer }] }) }
    const reports = told && told !== 'hang' && !page ? JSON.parse(told) : {}
    for (const [, id] of prompt.matchAll(/^### (s-\d+)/gm)) {
      const s = await host('start', { id }).catch(() => ({ ok: false }))
      if (!s.ok) { await tool('navigate', { url: 'http://localhost/' }, '### Error\nno scenario'); break }
      if (told === 'hang') { setInterval(() => {}, 1000); await new Promise(() => {}) }
      while (page && !fs.existsSync(path.join(process.env.HOME, page))) await new Promise((r) => setTimeout(r, 100))
      await tool('navigate', { url: s.url }, `### Ran Playwright code\n\`\`\`js\nawait page.goto('${s.url}');\n\`\`\`\n### Page\n- Page URL: ${s.url}`, () => fetch(s.url))
      if (page) reports[id] = { outcome: 'problem', notes: [], findings: [{ kind: 'no_feedback', what: `The page said ${seen.trim()}.`, expected: 'x', criterion: 'A1' }] }
      await tool('snapshot', {}, '### Page\n- Page URL: /\n### Snapshot\n```yaml\n- textbox "Name" [ref=e2]\n- button "Add" [ref=e3]\n```')
      await tool('click', { element: 'Add button', ref: 'e3' }, "### Ran Playwright code\n```js\nawait page.getByRole('button', { name: 'Add' }).click();\n```",
        () => fetch(`${s.url}api/add`, { method: 'POST', body: '{"name":"Dune"}' }))
      await host('finish', { id, report: reports[id] ?? { outcome: 'ok', notes: [], findings: [] } })
    }
    console.log(JSON.stringify({ type: 'result', is_error: false, result: 'Done.', usage: { input_tokens: 20000, output_tokens: 1000 }, total_cost_usd: 0.05 })); process.exit(0)
  }
  if (said === 'hang') { setInterval(() => {}, 1000); await new Promise(() => {}) } // the timer keeps it alive: Node ends a script that only waits
  const hold = said?.startsWith('hold ') ? path.join(process.env.HOME, said.slice(5)) : null // Bug 208: the test acts while the reader has it
  while (hold && !fs.existsSync(hold)) await new Promise((r) => setTimeout(r, 100))
  const usage = { input_tokens: 2, cache_creation_input_tokens: 1500, cache_read_input_tokens: 0, output_tokens: 300 }
  if (said === 'crash') { console.error('Error: the stand-in fell over\n    at somewhere\n        ^'); process.exit(2) }
  if (said === 'error') { console.log(JSON.stringify({ type: 'result', is_error: true, api_error_status: 529, result: 'API Error: Overloaded', usage })); process.exit(1) }
  if (said === 'garbage') { console.log(JSON.stringify({ type: 'result', is_error: false, result: 'Looks fine to me!', usage })); process.exit(0) }
  const structured_output = said && !hold ? JSON.parse(said) : { verdict: 'ok', findings: [] }
  console.log(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(structured_output), structured_output, usage, duration_ms: 5 })); process.exit(0)
}
const settings = JSON.parse(fs.readFileSync(flag('--settings'), 'utf8'))
const worktree = flag('--worktree')
// Workspace trust, as Claude Code 2.1.322 has it (Bug 519): a session starts in a folder it trusts for this session (CLAUDE_CODE_SANDBOXED, as HQ starts
// its agents) or that has a trust record in ~/.claude.json. Otherwise --worktree won't start at all, and any other session waits at the trust dialog.
let records = {}; try { records = JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.claude.json'), 'utf8')).projects ?? {} } catch { /* none */ }
if (!process.env.CLAUDE_CODE_SANDBOXED && records[fs.realpathSync(process.cwd())]?.hasTrustDialogAccepted !== true) {
  if (worktree) {
    console.error('Error creating worktree: Workspace trust not yet accepted. Run `claude` once in this directory and accept the trust dialog, then retry with --worktree.')
    process.exit(1)
  }
  console.log(`Accessing workspace:\n${process.cwd()}\nQuick safety check: Is this a project you created or one you trust?`)
  console.log('❯ 1. Yes, I trust this folder\n  2. No, exit')
  setInterval(() => {}, 1000); await new Promise(() => {})
}
if (worktree) {
  const wt = path.join(process.cwd(), '.claude', 'worktrees', worktree)
  try { execFileSync('git', ['-C', process.cwd(), 'worktree', 'lock', '--reason', `claude session ${worktree} (pid ${process.pid} start ${new Date().toUTCString()})`, wt], { stdio: 'pipe' }) }
  catch (e) { console.error(`fake-claude: could not lock ${wt}: ${String(e.stderr ?? e).trim()}`) }
}
// Claude Code's own status file (Bug 62, presence.ts), which the tests then change as Claude Code would: hq.session(). Written before HQ hears of the session, so
// it is there once the agent shows as started, and never lands after a test's dialog to look newer than its alert (Bug 159). Whole or not at all: a temp file
// that HQ and hq.session() pass over (not .json), renamed into place.
const sessions = path.join(process.env.HOME, '.claude', 'sessions'), own = path.join(sessions, `${process.pid}.json`); fs.mkdirSync(sessions, { recursive: true })
fs.writeFileSync(`${own}.tmp`, JSON.stringify({ pid: process.pid, sessionId: flag('--session-id'), status: 'busy', statusUpdatedAt: Date.now() })); fs.renameSync(`${own}.tmp`, own)
// Runs HQ's own SessionStart command, as Claude Code does: the token comes from the agent's header file (Bug 87)
const start = { hook_event_name: 'SessionStart', session_id: flag('--session-id'), transcript_path: null, cwd: process.cwd(), source: 'startup', model: 'fake' }
execFileSync('/bin/sh', ['-c', settings.hooks.SessionStart[0].hooks[0].command], { input: JSON.stringify(start), stdio: ['pipe', 'ignore', 'inherit'] })
console.log(`fake-claude ${flag('--name') ?? ''} up (pid ${process.pid})`)
// Claude Code 2.1.300's screen when it waits at its prompt (Bug 25 tests): the input box and a footer with no "esc to interrupt"
if (process.env.HQ_FAKE_IDLE_SCREEN) console.log(`\n✻ Baked for 2s · done\n\n${'─'.repeat(60)}\n❯ \n${'─'.repeat(60)}\n  ⏸ manual mode on · ? for shortcuts · ← for agents`)
// A screen a test draws (hq.screen()), shown whenever it changes: a dialog's menu, say
const drawn = process.env.HQ_FAKE_SCREEN_DIR && path.join(process.env.HQ_FAKE_SCREEN_DIR, `${flag('--session-id')}.txt`); let shown = ''
setInterval(() => { if (!drawn) return; let t = ''; try { t = fs.readFileSync(drawn, 'utf8') } catch { return } if (t !== shown) { shown = t; process.stdout.write(`\x1b[2J\x1b[H${t}`) } }, 200)
// A command a test starts as this agent's Bash command (hq.spawn()): like Claude Code, a shell child of this process in a process group of its own (Bug 96)
const asked = process.env.HQ_FAKE_SCREEN_DIR && path.join(process.env.HQ_FAKE_SCREEN_DIR, `${flag('--session-id')}.spawn`)
setInterval(() => {
  if (!asked) return; let cmd = ''; try { cmd = fs.readFileSync(asked, 'utf8'); fs.rmSync(asked) } catch { return }
  const c = spawn('/bin/sh', ['-c', cmd], { detached: true, stdio: 'ignore' }); fs.writeFileSync(`${asked}ed`, String(c.pid))
}, 100)
