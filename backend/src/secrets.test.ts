// Bug 505: what HQ stores in its events log has its secrets hidden (events.emit through secrets.ts), HQ's own tokens by value, and what HQ reads back from
// the log still works on the hidden text: a repair's proposed test command, a helper's tried test step, the test command's run before open_pr. Events from
// before the fix are scrubbed once at start-up, a batch at a time, and a restart goes on where it stopped. Every secret here is made up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b505-'))
const { migrate, run, one, q, getSetting } = await import('./db.ts'); migrate()
const { newToken, uiToken } = await import('./config.ts')
const { sha } = await import('./util.ts')
const { emit, bus } = await import('./events.ts')
const { scrub, scrubStoredEvents } = await import('./secrets.ts')
const { ranByEngineer } = await import('./auto.ts')
const { ranInSession } = await import('./teststeps.ts')

const now = Date.now(), AGENT_TOKEN = newToken(), UI = uiToken()
run("INSERT INTO repos(id, name, path, created_at) VALUES ('r1', 'b505a', '/tmp/b505a', ?)", now)
run("INSERT INTO features(id, repo_id, slug, title, request_text, status, created_at, updated_at) VALUES ('f1', 'r1', 'b505', 'B505', 'x', 'planning', ?, ?)", now, now)
run("INSERT INTO tickets(id, feature_id, key, slug, title, status, created_at, updated_at) VALUES ('t1', 'f1', 'B505-1', 'b505-1', 'Fix', 'implementing', ?, ?)", now, now)
run(`INSERT INTO agents(id, role, repo_id, feature_id, ticket_id, model_alias, token_hash, status, started_at)
  VALUES ('e505', 'engineer', 'r1', 'f1', 't1', 'sonnet', ?, 'working', ?)`, sha(AGENT_TOKEN), now)
const stored = (id: number) => one<{ payload: string }>('SELECT payload FROM events WHERE id = ?', id)!.payload

test('Bug 505: an event is stored and passed on with its secrets hidden: commands, URLs, HQ\'s own tokens; its shape and HQ\'s fields stay', () => {
  let heard: Record<string, unknown> | null = null; const on = (e: { payload: Record<string, unknown> }) => { heard = e.payload }; bus.on('event:b505.test', on)
  const other = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345' // a token's shape, but no token of HQ's
  const e = emit({ agentId: 'e505', source: 'system', kind: 'b505.test', payload: { ticket: 't1', key: 'B505-1', n: 3, ran: 'GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 npm test',
    error: `fetch http://127.0.0.1:1/mod/${AGENT_TOKEN}/next failed`, url: `/?token=${UI}`, other, nested: { password: 'pw-505' } } })
  bus.off('event:b505.test', on)
  const p = JSON.parse(stored(e.id!))
  assert.deepEqual(p, { ticket: 't1', key: 'B505-1', n: 3, ran: 'GITHUB_TOKEN=[hidden] npm test', error: 'fetch http://127.0.0.1:1/mod/[hidden]/next failed', url: '/?token=[hidden]',
    other, nested: { password: '[hidden]' } })
  assert.deepEqual(heard, p, 'what listeners and the page hear is what is stored')
  for (const s of [AGENT_TOKEN, UI, 'pw-505']) assert.ok(!JSON.stringify(q('SELECT payload FROM events')).includes(s))
})

test('Bug 505: HQ still reads what it stored: a repair\'s command that ran, a helper\'s tried step, even with a secret in them', () => {
  const cmd = 'API_TOKEN=tok-b505-1234 npm test', wt = '/tmp/b505-wt'
  run("UPDATE tickets SET worktree_path = ? WHERE id = 't1'", wt) // its engineer works there: ranByEngineer reads a line as run from that folder (Bug 500)
  emit({ agentId: 'e505', source: 'hook', kind: 'hook.PostToolUse:Bash', payload: { tool: 'Bash', ran: `cd ${wt} && ${cmd} 2>&1 | tail -20` } })
  assert.ok(!stored(q<{ id: number }>('SELECT MAX(id) AS id FROM events')[0]!.id).includes('tok-b505'))
  assert.equal(ranByEngineer('t1', cmd), true, 'the repair ran the command it proposes')
  assert.equal(ranByEngineer('t1', 'API_TOKEN=tok-b505-1234 npm run lint'), false, 'and not another one')
  assert.equal(ranInSession('e505', '.', cmd, wt), true, 'the helper ran the step it saves')
  assert.equal(ranInSession('e505', '.', 'API_TOKEN=tok-b505-1234 npm run e2e', wt), false)
  assert.equal(scrub(scrub(cmd)), scrub(cmd))
})

test('Bug 505: events from before the fix are scrubbed once, a batch at a time; a restart goes on from where it stopped; later ones are left alone', async () => {
  run('DELETE FROM events'); run("DELETE FROM settings WHERE key = 'events_scrubbed'")
  const raw = (payload: object) => { run("INSERT INTO events(agent_id, source, kind, payload, created_at) VALUES ('e505', 'hook', 'hook.PreToolUse:Bash', ?, ?)", JSON.stringify(payload), now) }
  for (let i = 0; i < 7; i++) raw(i % 2 ? { input: `{"command":"curl -H \\"Authorization: Bearer abcdefghijklmnop${i}234\\" x"}`, use: `u${i}` } : { input: '{"command":"npm test"}', use: `u${i}` })
  const before = q<{ id: number; payload: string }>('SELECT id, payload FROM events ORDER BY id')
  // the first start stops after two batches (the backend went down)
  let ticks = 0; void scrubStoredEvents({ batch: 2, tick: (fn) => { if (++ticks < 2) fn() } }) // each batch runs as its tick comes: here, at once, and never a third
  assert.equal(ticks, 2)
  const mark = getSetting<{ upTo: number; done: number } | null>('events_scrubbed', null)!
  assert.equal(mark.upTo, before.at(-1)!.id); assert.equal(mark.done, before[3]!.id, 'two batches of two')
  raw({ input: 'TOKEN=after-505', use: 'late' }) // written after the first start: emit scrubs those itself; the one-time pass doesn't reach it
  const changed = await scrubStoredEvents({ batch: 2 })
  assert.equal(changed, 1, 'the second start did what was left: one row of three')
  const after = q<{ id: number; payload: string }>('SELECT id, payload FROM events ORDER BY id')
  assert.ok(after.slice(0, 7).every((r) => !/abcdefghijklmnop\d234/.test(r.payload)))
  assert.deepEqual(after.slice(0, 7).map((r) => JSON.parse(r.payload).use), before.map((r) => JSON.parse(r.payload).use), 'the rest of each payload stays')
  assert.equal(after.filter((r, i) => r.payload === before[i]?.payload).length, 4, 'rows with nothing to hide are not written')
  assert.match(after.at(-1)!.payload, /after-505/)
  assert.equal(await scrubStoredEvents(), 0, 'done once: a later start does nothing')
})

test('Bug 505: the rule has a check: no field HQ puts on an event is secret-named, so none of HQ\'s own values is hidden whole', async () => {
  const { secretName } = await import('./redact.mjs')
  const dir = import.meta.dirname, keys = new Set<string>()
  for (const f of fs.readdirSync(dir).filter((n) => /\.(ts|mjs)$/.test(n) && !n.includes('.test.'))) {
    const s = fs.readFileSync(path.join(dir, f), 'utf8')
    const literals = [...s.matchAll(/payload: \{([^{}]*)\}/g), ...s.matchAll(/Object\.assign\(payload, \{([^{}]*)\}/g)].map((m) => m[1]!)
    for (const l of literals) for (const k of l.matchAll(/(?:^|,)\s*(\w+)\s*(?=[:,]|$)/g)) keys.add(k[1]!)
    for (const m of s.matchAll(/payload\.(\w+) =/g)) keys.add(m[1]!)
  }
  assert.ok(keys.size > 100, `${keys.size} fields found: the scan still reads the code`)
  assert.deepEqual([...keys].filter((k) => secretName(k)), [])
})
