// Bug 550: every list HQ's tools take has a cap (toolcaps.mjs), and agents' messages to the whole team have a limit of their own. Asked the way Claude Code
// asks: the real tools server (mcp.ts) on a port the OS picks, the tester's and the UI tester's servers started as stdio programs, and the MCP SDK's own
// client. Also what the caps must NOT catch: a ticket with as many files, criteria and dependencies as real ones have, and HQ's own smaller limits (12
// criteria, 4 choices) still answering in HQ's words.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-toolcaps-'))
process.env.HQ_HOME = path.join(root, 'hq'); process.env.HQ_MCP_PORT = '0'
const { migrate, run, now } = await import('./db.ts')
migrate()
const { sha } = await import('./util.ts')
const { startMcpServer } = await import('./mcp.ts')
const { CAPS } = await import('./toolcaps.mjs')
type Role = import('./roles.ts').Role

const srv = startMcpServer(); await new Promise((r) => srv.once('listening', r))
const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
const clients: Client[] = []
after(async () => { for (const c of clients) await c.close().catch(() => {}); srv.close(); srv.closeAllConnections(); fs.rmSync(root, { recursive: true, force: true }) })

const repoDir = path.join(root, 'b550x'); fs.mkdirSync(repoDir)
run("INSERT INTO repos(id, name, path, kind, created_at) VALUES ('r550', 'b550x', ?, 'local', ?)", repoDir, now())
let n = 0
/** An agent of project r550, with the hash of a token of its own, as a launch leaves it. Returns its id and a connected client. */
async function agent(role: Role): Promise<{ id: string; client: Client }> {
  const id = `${role}-${++n}`, token = `token-of-${id}`.padEnd(32, '_')
  run(`INSERT INTO agents(id, role, model_alias, tmux_session, cwd, token_hash, status, in_plan_mode, started_at, last_event_at, repo_id)
    VALUES (?, ?, 'sonnet', ?, '/tmp', ?, 'working', 0, 1, 1, 'r550')`, id, role, `hq-${id}`, sha(token))
  const client = new Client({ name: 'hq-unit', version: '0.0.1' }); clients.push(client)
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  return { id, client }
}
type Said = { text: string; isError: boolean }
async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Said> {
  try {
    const r = await client.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean }
    return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError }
  } catch (e) { return { text: (e as Error).message, isError: true } } // the SDK may answer a bad call as a protocol error
}

/** Every list in a tool's input schema without a cap, and every object that takes keys of any name without a cap on how many, by path. */
function uncapped(schema: unknown, at = ''): string[] {
  if (!schema || typeof schema !== 'object') return []
  const s = schema as Record<string, unknown>, out: string[] = []
  if (s.type === 'array' && typeof s.maxItems !== 'number') out.push(at || '(the input)')
  if (s.additionalProperties && typeof s.additionalProperties === 'object' && typeof s.maxProperties !== 'number') out.push(`${at}{*}`)
  for (const [k, v] of Object.entries(s)) {
    if (k === 'properties' && v && typeof v === 'object') for (const [p, sub] of Object.entries(v)) out.push(...uncapped(sub, `${at}.${p}`))
    else if (Array.isArray(v)) v.forEach((sub, i) => out.push(...uncapped(sub, `${at}[${k} ${i}]`)))
    else if (v && typeof v === 'object' && k !== 'properties') out.push(...uncapped(v, `${at}/${k}`))
  }
  return out
}
async function uncappedTools(client: Client): Promise<string[]> {
  return (await client.listTools()).tools.flatMap((t) => uncapped(t.inputSchema).map((p) => `${t.name}${p}`))
}

test('every list in every role\'s tools has a cap, and so does every list in the tester\'s and the UI tester\'s tools', async () => {
  let lists = 0
  for (const role of ['tpm', 'engineer', 'launcher', 'architect', 'tester'] as Role[]) {
    const { client } = await agent(role)
    assert.deepEqual(await uncappedTools(client), [], `${role}'s tools`)
    lists += JSON.stringify((await client.listTools()).tools).split('"maxItems"').length - 1
  }
  assert.ok(lists >= 20, `the walk found ${lists} capped lists: it no longer reads the schemas`)
  for (const t of [await tester(), await uiTester()]) assert.deepEqual(await uncappedTools(t.client), [], t.name)
})

/** The tester's tools (testermcp.mjs), started without HQ's sandbox around them, for an "app" that never starts: its tools answer all the same. */
async function tester(): Promise<{ name: string; client: Client }> {
  const dir = fs.mkdtempSync(path.join(root, 'tester-'))
  const spec = { parts: [{ name: 'app', cwd: dir, run: 'exit 3', port: 'auto' }], show: 'app', startMs: 1000, pwCore: dir, sdk: sdk(), zod: zod(), cap: 5,
    out: path.join(dir, 'out.json') }
  const client = new Client({ name: 'hq-unit', version: '0.0.1' }); clients.push(client)
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(import.meta.dirname, 'testermcp.mjs'), JSON.stringify(spec)], stderr: 'pipe' }))
  return { name: 'testermcp', client }
}
/** The UI tester's scenario tools (uitestmcp.mjs), with no host to talk to: the schema check comes first either way. */
async function uiTester(): Promise<{ name: string; client: Client }> {
  const spec = { sdk: sdk(), zod: zod(), ctrl: 9, header: path.join(root, 'no-such-header'), ids: ['S1'] }
  const client = new Client({ name: 'hq-unit', version: '0.0.1' }); clients.push(client)
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(import.meta.dirname, 'uitestmcp.mjs'), JSON.stringify(spec)], stderr: 'pipe' }))
  return { name: 'uitestmcp', client }
}
const require = createRequire(import.meta.url)
const sdk = (): string => { const p = require.resolve('@modelcontextprotocol/sdk/server/mcp.js'), at = '@modelcontextprotocol/sdk'; return p.slice(0, p.indexOf(at) + at.length) }
const zod = (): string => path.dirname(require.resolve('zod'))

const many = (k: number, item: unknown = 0) => Array.from({ length: k }, () => item)
/** A refusal of an oversized list: an error, in a line or two, naming the list. */
function shortRefusal(r: Said, field: string, what: string): void {
  assert.equal(r.isError, true, `${what}: ${r.text.slice(0, 200)}`)
  assert.ok(r.text.length < 400, `${what}: the refusal is ${r.text.length} characters: ${r.text.slice(0, 300)}…`)
  assert.match(r.text, new RegExp(field), what)
}

test('the Bug 550 call: 500,000 wrong items in one list are refused in one short line, with no memory to speak of', async () => {
  const { client } = await agent('tpm')
  const big = many(500_000) // about 1 MB of JSON, under the 1 MiB body limit
  global.gc?.(); const before = process.memoryUsage().heapUsed
  const r = await call(client, 'create_ticket', { title: 'x', size: 'S', spec: 'x', criteria: [{ kind: 'ui', text: 'x' }], expected_files: big })
  const grew = process.memoryUsage().heapUsed - before
  shortRefusal(r, 'expected_files', 'create_ticket')
  assert.ok(grew < 150e6, `the call grew the heap by ${Math.round(grew / 1e6)} MB`) // before the fix: one issue per item, ~350 MB
})

test('each list of the TPM\'s and the engineer\'s tools, one item over its cap, is refused before HQ reads it, and says which list', async () => {
  const tpm = (await agent('tpm')).client, eng = (await agent('engineer')).client
  const crit = (k: number) => many(k, { kind: 'ui', text: 'when X happens, Y is true' })
  const cases: [Client, string, Record<string, unknown>, string][] = [
    [tpm, 'create_ticket', { title: 'x', size: 'S', spec: 'x', criteria: crit(1), expected_files: many(CAPS.files + 1, 'a.js') }, 'expected_files'],
    [tpm, 'create_ticket', { title: 'x', size: 'S', spec: 'x', criteria: crit(1), depends_on: many(CAPS.keys + 1, 'T-1') }, 'depends_on'],
    [tpm, 'create_ticket', { title: 'x', size: 'S', spec: 'x', criteria: crit(CAPS.criteria + 1) }, 'criteria'],
    [tpm, 'update_ticket_spec', { key: 'T-1', criteria: crit(CAPS.criteria + 1) }, 'criteria'],
    [tpm, 'set_merge_order', { keys: many(CAPS.keys + 1, 'T-1') }, 'keys'],
    [tpm, 'set_dependencies', { key: 'T-1', depends_on: many(CAPS.keys + 1, 'T-1') }, 'depends_on'],
    [tpm, 'ask_user', { question: 'Which?', choices: many(CAPS.choices + 1, 'A') }, 'choices'],
    [tpm, 'create_fix_ticket', { finding: 'P-1', title: 'x', size: 'S', spec: 'x', criteria: crit(CAPS.criteria + 1) }, 'criteria'],
    [eng, 'update_feature_map', { screens: many(CAPS.screens + 1, { screen: 'Home', add: ['"Add" button: adds an item'] }) }, 'screens'],
    [eng, 'update_feature_map', { screens: [{ screen: 'Home', add: many(CAPS.lines + 1, '"Add" button: adds an item') }] }, 'add'],
    [eng, 'update_feature_map', { screens: [{ screen: 'Home', remove: many(CAPS.lines + 1, '"Add" button: adds an item') }] }, 'remove'],
    [eng, 'open_pr', { title: 'x', body: 'x', tests: many(CAPS.tests + 1, { criterion: 'A1', cant_test: 'x' }) }, 'tests'],
  ]
  for (const [client, tool, args, field] of cases) shortRefusal(await call(client, tool, args), field, `${tool} ${field}`)
})

test('what the caps must not catch: a ticket as big as real ones is created and shown, and HQ\'s own limits still answer in HQ\'s words', async () => {
  const { client } = await agent('tpm')
  assert.match((await call(client, 'start_feature', { title: 'Lists', request: 'A list page' })).text, /^Started F-1 "Lists"/)
  const crit = (k: number) => Array.from({ length: k }, (_, i) => ({ kind: 'ui', text: `When item ${i + 1} is added, it shows in the list` }))
  const files = Array.from({ length: 19 }, (_, i) => `src/part${i}.js`) // the most files a real ticket listed
  for (const k of ['T-1', 'T-2']) assert.match((await call(client, 'create_ticket', { key: k, title: `Part ${k}`, size: 'S', spec: 'x', criteria: crit(3) })).text, /^Created/)
  const made = await call(client, 'create_ticket', { key: 'T-3', title: 'Big one', size: 'L', spec: 'x', criteria: crit(10), expected_files: files, depends_on: ['T-1', 'T-2'] })
  assert.equal(made.isError, false, made.text); assert.match(made.text, /^Created T-3 in F-1: Big one \(criteria A1, A2, .*A10\)$/)
  const listed = JSON.parse((await call(client, 'list_tickets', {})).text) as { tickets: { key: string; expected_files: string[]; depends_on: string[] }[] }[]
  const t3 = listed[0]!.tickets.find((t) => t.key === 'T-3')!
  assert.deepEqual(t3.expected_files, files); assert.deepEqual(t3.depends_on, ['T-1', 'T-2'])
  assert.equal((await call(client, 'set_merge_order', { keys: ['T-1', 'T-2', 'T-3'] })).text, 'Merge order of F-1 set.')
  assert.equal((await call(client, 'set_dependencies', { key: 'T-3', depends_on: ['T-1'] })).text, 'T-3 now waits on T-1.')
  // HQ's smaller limits sit under the caps, so a near miss gets HQ's own words, not a schema error
  assert.match((await call(client, 'create_ticket', { title: 'x', size: 'S', spec: 'x', criteria: crit(13) })).text, /^At most 12 criteria per ticket/)
  assert.equal((await call(client, 'ask_user', { question: 'Which?', choices: ['A', 'B', 'C', 'D', 'E'] })).text, 'At most 4 choices.')
  assert.match((await call(client, 'ask_user', { question: 'Which colour?', choices: ['Dark', 'Light', 'Follow the device'] })).text, /^Asked\./)
})

test('the tester\'s and the UI tester\'s reports: a normal one is taken, an oversized list is refused in one short line', async () => {
  const t = await tester()
  shortRefusal(await call(t.client, 'done', { tried: many(CAPS.tried + 1, 'x'), problems: [] }), 'tried', 'done tried')
  shortRefusal(await call(t.client, 'done', { tried: [], problems: many(CAPS.problems + 1, { criterion: 'T-1 A1', what: 'x', steps: [] }) }), 'problems', 'done problems')
  shortRefusal(await call(t.client, 'done', { tried: [], problems: [{ criterion: 'T-1 A1', what: 'x', steps: many(CAPS.steps + 1, 'x') }] }), 'steps', 'done steps')
  assert.deepEqual(await call(t.client, 'done', { tried: ['Added an item'], problems: [{ criterion: 'T-1 A1', what: 'No item shown.', steps: ['Open /', 'Click "Add"'] }] }),
    { text: 'Recorded. Stop now.', isError: false })
  const u = await uiTester(), finish = (more: Record<string, unknown>) => call(u.client, 'finish_scenario', { id: 'S1', outcome: 'ok', notes: [], findings: [], ...more })
  shortRefusal(await finish({ notes: many(CAPS.notes + 1, 'x') }), 'notes', 'finish notes')
  shortRefusal(await finish({ findings: many(CAPS.findings + 1, { kind: 'broken', at_step: 1, what: 'x', expected: 'y' }) }), 'findings', 'finish findings')
  const normal = await finish({ notes: ['Found Add at once'], findings: [{ kind: 'broken', at_step: 2, what: 'x', expected: 'y' }] })
  assert.match(normal.text, /^HQ gave no control token for this run$/, 'past the schema: it went on to call the host, with no token to call it with in this test')
})

test('messages to the whole team: six an hour from each agent, the seventh refused in plain words, shown in the Events tab, and a blocker shown to the user',
  async () => {
    const { q } = await import('./db.ts'), { eventLine } = await import('./eventtext.ts')
    const { id, client } = await agent('engineer'), other = await agent('engineer')
    const team = (body: string, reason = 'fyi') => call(client, 'send_message', { to: 'team', reason, body })
    for (let i = 1; i <= 6; i++) assert.match((await team(`Heads up ${i}: I renamed the list helper.`)).text, /^Sent \(msg/, `team message ${i}`)
    const over = await team('Heads up 7.')
    assert.equal(over.isError, true)
    assert.equal(over.text, 'Team message limit: 6 per hour. Nothing was sent, and nothing will remind you to send it later: don\'t promise to resend it. '
      + 'If it still matters, send it only to the one it is for ("tpm" or that engineer).')
    assert.equal(q("SELECT 1 FROM messages WHERE from_id = ? AND channel = 'team' AND team_of IS NULL", id).length, 6, 'the seventh was not stored') // Bug 579: not the copies
    const ev = q<{ kind: string; payload: string }>("SELECT kind, payload FROM events WHERE agent_id = ? AND kind = 'message.refused'", id)
    assert.equal(ev.length, 1); assert.equal(eventLine(ev[0]!.kind, JSON.parse(ev[0]!.payload)), 'HQ didn\'t send its fyi to the team: Team message limit: 6 per hour')
    const blocker = await team('I can\'t install the packages.', 'blocker') // never lost: the user sees it
    assert.equal(blocker.text, 'Team message limit: 6 per hour. HQ showed this blocker to the user instead; stop and wait for a message.')
    const shown = q<{ kind: string; detail: string }>("SELECT kind, detail FROM needs_attention WHERE agent_id = ? AND kind = 'dm_refused'", id)
    assert.equal(shown.length, 1); assert.match(shown[0]!.detail, /'s blocker to the team was refused \(Team message limit: 6 per hour\): I can't install the packages\.$/)
    // its own kind: a DM still goes, and another engineer's team messages aren't held back by this one's
    assert.match((await call(client, 'send_message', { to: 'user', reason: 'fyi', body: 'Still on it.' })).text, /^Sent/)
    assert.match((await call(other.client, 'send_message', { to: 'team', reason: 'fyi', body: 'Hi team.' })).text, /^Sent/)
  })
