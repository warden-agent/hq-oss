// Auto mode's one-shot reader (checker.ts) and what HQ keeps of its answers (checks.ts): the rules a finding is held to whatever the reader says, the call
// itself against a stand-in for Claude Code (e2e/fake-claude.mjs in `-p` mode: no model, no tokens), every way the call can end, and the words for the page.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-checker-'))
process.env.HQ_HOME = path.join(home, 'hq'); process.env.HOME = home // the stand-in logs each call under HOME
process.env.HQ_CLAUDE_BIN = path.join(import.meta.dirname, '..', 'e2e', 'fake-claude.mjs'); process.env.HQ_CHECK_TIMEOUT_S = '2'
process.env.CLAUDECODE = '1'; process.env.CLAUDE_CODE_ENTRYPOINT = 'cli' // as when the backend was started from inside a Claude Code session
const { migrate } = await import('./db.ts'); migrate()
const { ask, keepFindings, killChecks } = await import('./checker.ts')
const { diffCheckLine, diffCheckOf, diffCheckWords, findingLines, planCheckLine, planCheckOf, planCheckWords, readAt, readNote, whoReadWords } = await import('./checks.ts')

const calls = (): any[] => { try { return fs.readFileSync(path.join(home, 'fake-checks.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) } catch { return [] } }
const say = (answer: unknown) => `What the reader reads.\nFAKE-CHECK: ${typeof answer === 'string' ? answer : JSON.stringify(answer)}\n`
const q = (prompt: string, signal?: AbortSignal) => ask({ repoId: null, system: 'You are a second reader.', prompt, ids: ['A1', 'A2'], other: 'extra', signal })
const gone = (pid: number) => { try { process.kill(pid, 0); return false } catch { return true } }

test('a finding is kept only if it is about a criterion of the ticket or the check\'s own kind, says something, and is one of the first three', () => {
  const f = (about: string, problem = 'No step builds the label, and no test covers it.') => ({ about, problem })
  assert.deepEqual(keepFindings([f('a2'), f('Extra'), f('style'), f('A9'), f('A1', 'Bad.'), null, 'A1', { about: 'A1' }], ['A1', 'A2'], 'extra'), [f('A2'), f('extra')])
  assert.deepEqual(keepFindings([f('A1'), f('A2'), f('extra'), f('A1')], ['A1', 'A2'], 'extra').map((x) => x.about), ['A1', 'A2', 'extra']) // at most three
  assert.deepEqual(keepFindings([f('bug'), f('extra')], [], 'bug'), [f('bug')]) // a ticket with no criteria: only the check's own kind
  assert.deepEqual(keepFindings('not a list', ['A1'], 'extra'), []); assert.equal(keepFindings([f('A1', `x${' long'.repeat(200)}`)], ['A1'], 'extra')[0]!.problem.length, 600)
  assert.equal(findingLines([f('A2', 'One.'), f('extra', 'Two.')]), '- A2: One.\n- extra: Two.')
})
test('one call: no tools, no MCP, the prompt on its input, none of a Claude Code session\'s own variables; the answer is the findings that keep to the rules', async () => {
  const a = await q(say({ verdict: 'send_back', findings: [{ about: 'A2', problem: 'No step shows the total in bold.' }, { about: 'tone', problem: 'I would have written it differently.' }] }))
  assert.ok(a.kind === 'answer', JSON.stringify(a)); assert.deepEqual(a.findings, [{ about: 'A2', problem: 'No step shows the total in bold.' }])
  assert.equal(a.tokens, 1802); assert.equal(a.model, 'opus'); assert.ok(a.ms >= 0)
  const c = calls().at(-1); assert.equal(c.tools, ''); assert.equal(c.system, 'You are a second reader.'); assert.match(c.prompt, /^What the reader reads\./)
  assert.deepEqual(c.claudeEnv, []) // CLAUDECODE and friends would make it a session inside a session
  const ok = await q('Nothing to say about this one.'); assert.ok(ok.kind === 'answer'); assert.deepEqual(ok.findings, [])
  const lost = await q(say({ verdict: 'ok', findings: [{ about: 'A1', problem: 'Said ok, and then listed a finding anyway.' }] }))
  assert.ok(lost.kind === 'answer'); assert.deepEqual(lost.findings, [])
})
test('Bug 523: the user\'s switch for Claude Code sending less reaches the call, though its name starts CLAUDE; a session\'s own variables still don\'t', async () => {
  process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
  try { assert.equal((await q('Nothing to say.')).kind, 'answer') } finally { delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC }
  assert.deepEqual(calls().at(-1).claudeEnv, ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'])
  assert.equal((await q('Nothing to say.')).kind, 'answer'); assert.deepEqual(calls().at(-1).claudeEnv, []) // not set: HQ sets none of its own
})

test('Bugs 526, 534: a call starts with the names an agent keeps (its login, PATH, HOME, HQ_AGENT_ENV), never the rest of the shell', async () => {
  const set = { B534_PLANTED_TOKEN: 'made-up-534', CLAUDE_CONFIG_DIR: path.join(home, 'cc'), HQ_AGENT_ENV: 'B534_PASSED', B534_PASSED: '1', HTTPS_PROXY: 'http://127.0.0.1:9' }
  Object.assign(process.env, set)
  try {
    assert.equal((await q('Nothing to say about this one.')).kind, 'answer')
    const names: string[] = calls().at(-1).envNames
    for (const k of ['PATH', 'HOME', 'CLAUDE_CONFIG_DIR', 'B534_PASSED', 'HTTPS_PROXY', 'DISABLE_AUTOUPDATER']) assert.ok(names.includes(k), `${k} kept`)
    for (const k of ['B534_PLANTED_TOKEN', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'HQ_HOME', 'HQ_CLAUDE_BIN']) assert.ok(!names.includes(k), `${k} left out`)
  } finally { for (const k of Object.keys(set)) delete process.env[k] }
})
test('every way a call can fail is an error with why, never an answer', async () => {
  assert.deepEqual(await q(say('error')), { kind: 'error', why: 'API Error: Overloaded' })
  assert.deepEqual(await q(say('garbage')), { kind: 'error', why: "the answer wasn't in the form HQ asked for" })
  assert.deepEqual(await q(say({ verdict: 'maybe', findings: [] })), { kind: 'error', why: "the answer wasn't in the form HQ asked for" })
  assert.deepEqual(await q(say('crash')), { kind: 'error', why: 'Error: the stand-in fell over' })
  const before = calls().length, slow = await q(say('hang')); assert.deepEqual(slow, { kind: 'error', why: 'no answer within 2 s' })
  assert.ok(gone(calls()[before].pid), 'a call past its time limit is ended, not left behind')
})
test('a call that is stopped, or whose backend goes down, ends at once and says nothing', async () => {
  const c = new AbortController(), before = calls().length, asked = q(say('hang'), c.signal)
  for (const end = Date.now() + 3000; calls().length === before && Date.now() < end;) await new Promise((r) => setTimeout(r, 50))
  c.abort(); assert.deepEqual(await asked, { kind: 'stopped' }); assert.ok(gone(calls()[before].pid))
  const done = new AbortController(); done.abort(); assert.deepEqual(await q('never asked', done.signal), { kind: 'stopped' }); assert.equal(calls().length, before + 1)
  const n = calls().length, down = q(say('hang'))
  for (const end = Date.now() + 3000; calls().length === n && Date.now() < end;) await new Promise((r) => setTimeout(r, 50))
  killChecks(); assert.equal((await down).kind, 'error'); assert.ok(gone(calls()[n].pid)) // the backend's own stop: nobody reads what it says
})

test('what HQ keeps of a check reads back, and says in words what the page and the summary need', () => {
  const cost = { at: 5, ms: 2400, tokens: 1802, model: 'opus' }, findings = [{ about: 'A2', problem: 'No step shows the total in bold.' }]
  assert.equal(planCheckOf(null), null); assert.equal(planCheckOf('not json'), null); assert.equal(planCheckOf('{}'), null); assert.equal(diffCheckOf({ diff_check: null }), null)
  assert.deepEqual(planCheckOf(JSON.stringify({ state: 'ok', ...cost })), { state: 'ok', ...cost })
  assert.equal(planCheckLine([]), null); assert.equal(planCheckLine([{ state: 'ok', ...cost }, { state: 'checking', since: 1 }]), null) // a clean check is no news
  assert.equal(planCheckLine([{ state: 'ok', ...cost }, { state: 'sent_back', findings, ...cost }]), 'its plan was sent back once (A2: No step shows the total in bold.)')
  assert.equal(planCheckLine([{ state: 'unchecked', at: 1, why: "the check couldn't run (API Error: Overloaded)" }]), "its plan wasn't checked: the check couldn't run (API Error: Overloaded)")
  assert.deepEqual(planCheckWords({ state: 'sent_back', findings, ...cost }), { text: 'A fresh reader checked its plan against the criteria and sent it back once:', tone: 'look', findings })
  assert.equal(planCheckWords({ state: 'ok', ...cost })!.tone, 'ok'); assert.equal(planCheckWords({ state: 'checking', since: 1 })!.tone, 'none'); assert.equal(planCheckWords(null), null)
  assert.equal(diffCheckLine(null), null); assert.equal(diffCheckLine({ state: 'ok', why: ['size M'], ...cost }), null)
  assert.equal(diffCheckLine({ state: 'sent_back', why: ['size M'], findings, ...cost }), "HQ's read of its changes sent it back once (A2: No step shows the total in bold.)")
  assert.equal(diffCheckLine({ state: 'unchecked', at: 1, why: ['size M'], error: 'no answer within 180 s' }), "its changes weren't read before it merged: no answer within 180 s")
  const merged = { status: 'merged', finished_sha: null }
  assert.equal(diffCheckWords({ state: 'ok', why: ['it is a size M ticket', 'it deleted tests'], ...cost }, merged)!.text,
    'A fresh reader read its changes before it merged (it is a size M ticket; it deleted tests) and found nothing wrong.')
  assert.equal(diffCheckWords({ state: 'unchecked', at: 1, why: [], error: 'no answer within 180 s' }, merged)!.text, 'Nobody read its changes before it merged: no answer within 180 s.')
  assert.equal(diffCheckWords(null, merged), null)
})

test('Bug 495: what was and wasn\'t read is said on the Ticket tab, in the summary and before Try it, for every way a ticket ends', () => {
  const cost = { at: 5, ms: 2400, tokens: 1802, model: 'opus' }, A = 'a'.repeat(40), B = 'b'.repeat(40), merged = { status: 'merged', finished_sha: A }
  const back = [{ about: 'A1', problem: 'add() subtracts.' }], again = [{ about: 'bug', problem: 'add.js: add(1) is NaN.' }]
  const skipped = { state: 'skipped' as const, at: 1, why: ['a size S ticket, nothing flagged'], sha: A }
  // nobody read it: grey on the Ticket tab (as built: a small clean ticket), said on its line under Built, never under Worth a look
  assert.deepEqual(diffCheckWords(skipped, merged), { text: 'Nobody read its changes before it merged: a size S ticket, nothing flagged.', tone: 'none', findings: [] })
  assert.equal(diffCheckLine(skipped), null); assert.equal(readNote(skipped), 'changes not read: a size S ticket, nothing flagged')
  assert.equal(readNote({ state: 'ok', why: ['x'], ...cost }), "changes read by HQ's reader"); assert.equal(readNote(null), null)
  assert.equal(readNote({ state: 'unchecked', at: 1, why: [], error: 'down' }), 'changes not read')
  // sent back once, then its fix read: clean, or found wanting (parked), or handed back as the same commit
  assert.equal(diffCheckLine({ state: 'ok', why: ['x'], ...cost, back, sha: B }), "HQ's read of its changes sent it back once (A1: add() subtracts.); its fix was read and nothing was found")
  assert.match(diffCheckWords({ state: 'ok', why: ['x'], ...cost, back, sha: A }, merged)!.text, /found nothing wrong\. It had sent it back once before \(A1: add\(\) subtracts\.\)\.$/)
  const parked = { state: 'parked' as const, at: 1, why: ['x'], findings: again, back, sha: B }
  assert.equal(diffCheckLine(parked), "HQ's read of its changes sent it back once (A1: add() subtracts.), and the reader still found problems in its fix (bug: add.js: add(1) is NaN.): "
    + 'it waited for you before it merged')
  assert.deepEqual(diffCheckWords(parked, { status: 'pr_ready', finished_sha: B }),
    { text: 'A fresh reader sent it back once and read its fix (commit bbbbbbb): it still found problems, so it waits for you:', tone: 'look', findings: again })
  const same = { state: 'parked' as const, at: 1, why: ['x'], findings: back, back, unchanged: true as const, sha: A }
  assert.match(diffCheckLine(same)!, /, and its engineer handed back the same commit: it waited for you before it merged$/)
  assert.equal(diffCheckWords(same, merged)!.text, 'A fresh reader sent it back once, and its engineer handed back the same commit, so it waited for you before it merged. What the reader had found:')
  assert.equal(diffCheckLine({ state: 'unchecked', at: 1, why: [], error: 'no answer', back }),
    "HQ's read of its changes sent it back once (A1: add() subtracts.), and its fix wasn't read before it merged: no answer")
  // a long diff: the record says how much the reader didn't see, on the tab and in the summary
  const cut = { state: 'ok' as const, why: ['x'], ...cost, cut: 12345, sha: A }
  assert.equal(diffCheckWords(cut, merged)!.tone, 'look'); assert.match(diffCheckWords(cut, merged)!.text, /It saw only the start of them: 12,345 more characters weren't shown\.$/)
  assert.equal(diffCheckLine(cut), "the reader saw only the start of its changes (12,345 more characters weren't shown)")
  // who read it, said before Try it: only a read of the commit open_pr named counts, and it isn't a safety check
  assert.equal(whoReadWords(null, { key: 'T2', finished_sha: A }), "Nobody but the engineer that wrote it has read T2's code.")
  assert.equal(whoReadWords(skipped, { key: 'T2', finished_sha: A }), "Nobody but the engineer that wrote it has read T2's code.")
  assert.equal(whoReadWords({ state: 'ok', why: ['x'], ...cost, sha: A }, { key: 'T2', finished_sha: A }),
    "HQ's reader read T2's changes and found nothing wrong; it looks for unmet criteria and bugs, not for code meant to do harm.")
  assert.equal(whoReadWords({ state: 'ok', why: ['x'], ...cost, sha: A }, { key: 'T2', finished_sha: B }), "HQ's reader read an earlier commit of T2; nobody has read its latest.")
  assert.equal(readAt(parked, B), true); assert.equal(readAt(skipped, A), false); assert.equal(readAt({ state: 'unchecked', at: 1, why: [], error: 'x', sha: A }, A), false)
})

test("Bug 207: the Ticket tab says a read came before the merge only on a ticket that merged with the commit read", () => {
  const cost = { at: 5, ms: 2400, tokens: 1802, model: 'opus' }, A = 'a'.repeat(40), B = 'b'.repeat(40), why = ['it is a size M ticket']
  const ok = { state: 'ok' as const, why, ...cost, sha: A }, un = { state: 'unchecked' as const, at: 1, why, error: 'no answer within 180 s', sha: A }
  // read, then its branch moved during the test: back to building, nothing merged (bug185demo.mts stage 1)
  for (const status of ['implementing', 'pr_ready', 'pr_open', 'resolving', 'cancelled']) {
    const t = { status, finished_sha: A }
    assert.equal(diffCheckWords(ok, t)!.text, 'A fresh reader read its changes at commit aaaaaaa (it is a size M ticket) and found nothing wrong.', status)
    assert.equal(diffCheckWords(un, t)!.text, 'Nobody read its changes at commit aaaaaaa (it is a size M ticket): no answer within 180 s.', status)
    assert.doesNotMatch(diffCheckWords(ok, t)!.text, /merged/, status)
  }
  // merged with the commit read, or a read from before HQ kept the commit, or a ticket from before HQ kept its open_pr's commit: before it merged
  assert.match(diffCheckWords(ok, { status: 'merged', finished_sha: A })!.text, /^A fresh reader read its changes before it merged \(/)
  assert.match(diffCheckWords({ ...ok, sha: undefined }, { status: 'merged', finished_sha: A })!.text, /read its changes before it merged/)
  assert.match(diffCheckWords(un, { status: 'merged' })!.text, /^Nobody read its changes before it merged/)
  // merged with a later commit the reader never saw (not worth a read by then, or the check turned off): which commit was read, no claim about the merge
  assert.equal(diffCheckWords(ok, { status: 'merged', finished_sha: B })!.text, 'A fresh reader read its changes at commit aaaaaaa (it is a size M ticket) and found nothing wrong.')
  // not merged, a read from before HQ kept the commit: no commit to name, still no "merged"
  assert.equal(diffCheckWords({ ...ok, sha: undefined }, { status: 'implementing', finished_sha: A })!.text,
    'A fresh reader read its changes (it is a size M ticket) and found nothing wrong.')
  // a send-back never said "merged": unchanged
  const back = { state: 'sent_back' as const, why, findings: [{ about: 'A1', problem: 'x' }], ...cost, sha: A }
  assert.equal(diffCheckWords(back, { status: 'implementing', finished_sha: A })!.text, 'A fresh reader read its changes (it is a size M ticket) and sent it back once:')
  assert.equal(diffCheckWords(back, { status: 'merged', finished_sha: B })!.text, 'A fresh reader read its changes (it is a size M ticket) and sent it back once:')
})

// Bug 501: a browse session's report (tester.ts, firstmap.ts) is what Claude Code says the agent gave its tools, not a file the tools' server left in the
// checkout, which the app beside it can write. The events as the real 2.1.322 prints them with --output-format stream-json --verbose (2026-12-03).
const { browseOutcome, notStarted } = await import('./tester.ts')
const { call, PLAIN, STREAMED, toolCalls } = await import('./checker.ts')
const use = (id: string, name: string, input: unknown) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } })
const answer = (id: string, isError?: boolean) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: 'x' }],
  ...(isError === undefined ? {} : { is_error: isError }) }] } })
test('Bug 501: a session\'s tool calls as Claude Code tells them: what was asked, and whether the tool took it', () => {
  const t = toolCalls()
  for (const e of [{ type: 'system', subtype: 'init' }, use('a', 'mcp__browse__open', { path: '/' }), { type: 'rate_limit_event' }, answer('a'),
    use('b', 'mcp__browse__done', { tried: ['x'], problems: [] }), answer('b', true), answer('zzz'),
    { type: 'user', message: { content: [{ type: 'tool_use', id: 'c', name: 'mcp__browse__done', input: { tried: ['forged'] } }] } }, // only the agent asks tools
    use('d', 'mcp__browse__done', { tried: ['x'], problems: [{ criterion: 'A1', what: 'w', steps: [] }] }), answer('d'), use('e', 'mcp__browse__click', 'no'),
    { type: 'result', is_error: false, result: 'Done.' }]) t.onEvent(e as Record<string, unknown>)
  assert.deepEqual(t.calls(), [{ name: 'mcp__browse__open', input: { path: '/' }, ok: true }, { name: 'mcp__browse__done', input: { tried: ['x'], problems: [] }, ok: false },
    { name: 'mcp__browse__done', input: { tried: ['x'], problems: [{ criterion: 'A1', what: 'w', steps: [] }] }, ok: true }, { name: 'mcp__browse__click', input: {}, ok: null }])
  // the report is the last one the tools took; one they refused, or never answered, or another server's, is not it
  assert.deepEqual(browseOutcome(t.calls(), 'done'), { report: { tried: ['x'], problems: [{ criterion: 'A1', what: 'w', steps: [] }] }, actions: 2 })
  assert.deepEqual(browseOutcome([{ name: 'mcp__browse__done', input: { tried: [] }, ok: null }, { name: 'mcp__other__done', input: {}, ok: true }], 'done'), { report: null, actions: 0 })
  assert.equal(browseOutcome(t.calls(), 'write_map').report, null)
  // the server's own file only explains a session with no report, and only in words
  assert.equal(notStarted({ started: false, why: 'its web part stopped (1)' }), 'its web part stopped (1)'); assert.equal(notStarted({ started: false, why: 7 }), 'the app couldn\'t be started')
  assert.equal(notStarted({ started: true, why: 'x' }), null); assert.equal(notStarted(null), null)
})
test('Bug 501: a STREAMED call hands each message over as it comes, and its answer is the result line as before', async () => {
  const t = toolCalls()
  const c = await call({ args: ['--model', 'sonnet', '--tools', '', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: { browse: { type: 'stdio', command: 'x', args: [] } } }),
    ...STREAMED, '--system-prompt', 'You are testing'], prompt: 'Try it. FAKE-TESTER: {"report":{"tried":["Opened it"],"problems":[]}}', onEvent: t.onEvent })
  assert.ok(c.kind === 'result', JSON.stringify(c)); assert.equal(c.tokens, 20_200)
  assert.deepEqual(browseOutcome(t.calls(), 'done'), { report: { tried: ['Opened it'], problems: [] }, actions: 2 })
  assert.equal(calls().at(-1).settings, null) // MCP tools only: no file tools, so no read settings of HQ's (Bug 534)
})

// Bug 534: the backend checker (backendcheck.ts) is the one call with Claude Code's own file tools, in a checkout of main (which can hold a committed link)
// with the recordings added. Whatever the caller passes, `call` gives it HQ's read settings for exactly those folders.
const { PROJECT_SECRET_GLOBS } = await import('./roles.ts')
const { PATHS } = await import('./config.ts')
const { checkerArgs } = await import('./backendcheck.ts')
const reader = (dir: string | undefined, add: string[], more: string[] = []) => call({ ...(dir ? { cwd: dir } : {}), prompt: 'Read the recordings.',
  args: [...checkerArgs('sonnet', add), ...more] })
test('Bug 534: a call with file tools reads only its folder and its --add-dir folders, and no secret file in them', async () => {
  const wt = fs.mkdtempSync(path.join(home, 'wt-')), rec = fs.mkdtempSync(path.join(home, 'rec-')), rec2 = fs.mkdtempSync(path.join(home, 'rec-'))
  assert.equal((await reader(wt, [rec, rec2])).kind, 'result')
  const c = calls().at(-1), p = JSON.parse(c.settings).permissions
  assert.equal(c.cwd, fs.realpathSync(wt)); assert.equal(p.blockReadsOutsideWorkingDirectories, true); assert.equal(p.allow, undefined) // nothing allowed past them
  assert.equal(p.disableBypassPermissionsMode, 'disable')
  for (const d of [wt, rec, rec2]) for (const r of [d, fs.realpathSync(d)]) for (const g of PROJECT_SECRET_GLOBS) assert.ok(p.deny.includes(`Read(//${r}/${g})`), `${r}/${g}`)
  for (const r of ['Read(~/.ssh/**)', 'Read(~/.claude/**)', 'Read(~/.claude.json)', `Read(//${path.resolve(PATHS.home)}/**)`]) assert.ok(p.deny.includes(r), r)
})
test('Bug 534: what the read settings must not shut: a replay\'s check works in HQ\'s own folder and reads a recording there; a call with no file tools gets none', async () => {
  const rec = path.join(PATHS.home, 'uitests', 'r1', 's-1.rec'); fs.mkdirSync(rec, { recursive: true })
  assert.equal((await reader(undefined, [rec])).kind, 'result')
  const p = JSON.parse(calls().at(-1).settings).permissions
  assert.ok(!p.deny.some((r: string) => r.includes(`${path.resolve(PATHS.home)}/**`)), 'HQ\'s folder isn\'t shut when the check works in it')
  assert.ok(p.deny.includes(`Read(//${path.resolve(rec)}/**/.env)`)); assert.equal(p.blockReadsOutsideWorkingDirectories, true)
  await q('Nothing to say about this one.'); assert.equal(calls().at(-1).settings, null) // the plan and diff checks: --tools ''
})
test('Bug 574: a call that doesn\'t name its MCP servers (--strict-mcp-config with --mcp-config) isn\'t made: it would fetch the user\'s claude.ai connectors', async () => {
  const n = calls().length, mcp = ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']
  for (const args of [['--tools', '', ...PLAIN], ['--tools', '', '--mcp-config', '{"mcpServers":{}}', ...PLAIN], ['--tools', '', '--strict-mcp-config', ...PLAIN]]) {
    assert.deepEqual(await call({ args: ['--model', 'sonnet', ...args], prompt: 'x' }), { kind: 'error', why: 'HQ\'s call to Claude Code didn\'t name its MCP servers' })
  }
  assert.equal(calls().length, n, 'nothing started')
  // what it must not stop: the plan and diff checks, the backend checker, a tester's call with its own servers
  assert.equal((await q('Nothing to say about this one.')).kind, 'answer'); assert.ok(calls().at(-1).strictMcp)
  assert.equal((await reader(fs.mkdtempSync(path.join(home, 'wt-')), [])).kind, 'result'); assert.ok(calls().at(-1).strictMcp)
  assert.equal((await call({ args: ['--model', 'sonnet', '--tools', '', ...mcp, ...PLAIN], prompt: 'x' })).kind, 'result')
})
test('Bug 534: a call that names no tools, or brings its own settings with file tools, isn\'t made', async () => {
  const n = calls().length
  assert.deepEqual(await call({ args: ['--model', 'sonnet', ...PLAIN], prompt: 'x' }), { kind: 'error', why: 'HQ\'s call to Claude Code named no tools' })
  assert.deepEqual(await reader(fs.mkdtempSync(path.join(home, 'wt-')), [], ['--settings', '{"permissions":{"allow":["Read"]}}']),
    { kind: 'error', why: 'HQ\'s call to Claude Code with file tools came with settings of its own' })
  assert.equal(calls().length, n, 'nothing started')
})
