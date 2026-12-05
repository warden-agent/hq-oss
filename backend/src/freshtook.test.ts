// Bug 565: an agent's session ended by itself while it wrote its fresh start's note, and before HQ's sweep noticed (every 10 s) the user's message
// started a new TPM (or their Resume a new engineer). The sweep's completeFreshStart then wrote HQ's note over the one that session started from,
// tried to start yet another session ("already running", "starting right now"), and parked the work with "Fresh start didn't finish" while the new
// one ran. Now it sees the session that took over (or is starting) and ends quietly. Against a real SQLite DB in a temp HQ_HOME; the whole run, with
// the user's message and Resume, is e2e/freshnext.test.ts.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b565-'))
process.env.TMUX_TMPDIR = process.env.HQ_HOME; delete process.env.TMUX // no tmux call is expected; any would go to this test's own socket
const { migrate, run, one, q } = await import('./db.ts')
migrate()
const { completeFreshStart } = await import('./freshstart.ts')
const { getAgent } = await import('./agents.ts')
const { readNote, saveNote } = await import('./notes.ts')
const { starting } = await import('./scheduler.ts')

const t0 = Date.now() - 60_000
let n = 0
/** A project of its own, its feature, and its TPM session `tpm` (recorded as the project's TPM). */
const project = (tpm: string): string => {
  const r = `b565r${++n}`
  run("INSERT INTO repos(id, name, path, kind, created_at, tpm_agent_id) VALUES (?, ?, ?, 'local', ?, ?)", r, `b565x${n}`, `/tmp/b565x${n}`, t0, tpm)
  run("INSERT INTO features(id, repo_id, slug, title, request_text, status, created_at, updated_at) VALUES (?, ?, ?, 'B', 'b', 'planning', ?, ?)", `${r}f`, r, `b565-${n}`, t0, t0)
  return r
}
const agent = (id: string, role: 'tpm' | 'engineer', repo: string, o: { status?: string; ticket?: string; then?: string } = {}) => run(`INSERT INTO agents(id, role, repo_id,
  feature_id, ticket_id, model_alias, token_hash, status, tmux_session, started_at, fresh_start_at, fresh_start_then) VALUES (?, ?, ?, ?, ?, 'opus', ?, ?, 'hq-b565-none', ?, ?, ?)`,
  id, role, repo, role === 'tpm' ? null : `${repo}f`, o.ticket ?? null, id, o.status ?? 'working', t0, o.then ? t0 + 1000 : null, o.then ?? null)
/** A ticket (no branch: a new session for it fails at once, without starting anything) whose engineer is `assignee`. */
const ticket = (repo: string, assignee: string): string => {
  const t = `${repo}t${++n}`
  run(`INSERT INTO tickets(id, feature_id, key, slug, title, status, assignee_agent_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'B', 'implementing', ?, ?, ?)`,
    t, `${repo}f`, `B-${n}`, `b-${n}`, assignee, t0, t0)
  return t
}
const failed = (id: string) => q<{ detail: string }>("SELECT detail FROM needs_attention WHERE agent_id = ? AND kind = 'fresh_start_failed' AND resolved_at IS NULL", id)
const done = (id: string) => q<{ payload: string }>("SELECT payload FROM events WHERE agent_id = ? AND kind = 'fresh_start.done'", id).map((e) => JSON.parse(e.payload))
const repoRow = (id: string) => ({ ...one<{ tpm_agent_id: string; tpm_parked_at: number | null }>('SELECT tpm_agent_id, tpm_parked_at FROM repos WHERE id = ?', id)! })
// a plain object: node:sqlite's rows have no prototype
const ticketRow = (id: string) => ({ ...one<{ assignee_agent_id: string; parked_at: number | null }>('SELECT assignee_agent_id, parked_at FROM tickets WHERE id = ?', id)! })

test('Bug 565: the TPM ended by itself before its note and a new TPM runs: the fresh start ends quietly, its note and the new TPM left alone', async () => {
  for (const then of ['continue', 'park'] as const) {
    const old = `b565-tpm-${then}`, next = `b565-tpm-${then}-new`, r = project(old)
    agent(old, 'tpm', r, { status: 'exited', then }); agent(next, 'tpm', r)
    saveNote(getAgent(old)!, '## What the user wants\n- B565-OLDER') // the note the new TPM started from (written before this fresh start)
    run('UPDATE agents SET fresh_start_at = ? WHERE id = ?', Date.now() + 1000, old) // asked after that note: none of its own came in
    run('UPDATE repos SET tpm_agent_id = ? WHERE id = ?', next, r) // the user's message started the new TPM (tpm.ts took)
    await completeFreshStart(old, 'fallback', 'its session ended first') // the sweep
    assert.deepEqual(failed(old), [], then) // was "… saved its note, but the new session didn't start: …'s TPM is already running"
    assert.deepEqual(repoRow(r), { tpm_agent_id: next, tpm_parked_at: null }, then) // 'park' parked the project's TPM while the new one ran
    assert.equal(readNote(`resume:repo:${r}`), '## What the user wants\n- B565-OLDER', then) // not HQ's "didn't leave a note"
    const a = getAgent(old)!; assert.equal(a.fresh_start_at, null, then); assert.equal(a.fresh_next_at, null, then); assert.equal(a.ended_why, 'fresh_start', then)
    assert.deepEqual(done(old).map((p) => [p.then, p.took]), [[then, next]], then)
    assert.equal(getAgent(next)!.status, 'working')
  }
})

test('Bug 565: the same for an engineer whose ticket was resumed, and while that engineer is still starting', async () => {
  const r = project('b565-tpm-e')
  const old = 'b565-eng-old', next = 'b565-eng-new'
  agent(old, 'engineer', r, { status: 'exited', then: 'continue' }); const t = ticket(r, next); run('UPDATE agents SET ticket_id = ? WHERE id = ?', t, old)
  agent(next, 'engineer', r, { ticket: t })
  await completeFreshStart(old, 'fallback', 'its session ended first')
  assert.deepEqual(failed(old), []) // was "… still has an engineer running"
  assert.deepEqual(ticketRow(t), { assignee_agent_id: next, parked_at: null }); assert.equal(readNote(`resume:ticket:${t}`), null)
  assert.deepEqual(done(old).map((p) => p.took), [next])
  // Resume pressed a moment ago: its engineer is still starting (the ticket still names the old one)
  const old2 = 'b565-eng-old2'; const t2 = ticket(r, old2); agent(old2, 'engineer', r, { status: 'exited', then: 'continue', ticket: t2 })
  starting.add(t2)
  try { await completeFreshStart(old2, 'fallback', 'its session ended first') } finally { starting.delete(t2) }
  assert.deepEqual(failed(old2), []) // was "… is already starting"
  assert.deepEqual(ticketRow(t2), { assignee_agent_id: old2, parked_at: null }); assert.deepEqual(done(old2).map((p) => p.took), ['starting'])
})

test('Bug 565, what it must not catch: nobody took over: HQ writes its note, parks a fresh start waiting for Resume, and says when the new session fails', async () => {
  const r = project('b565-tpm-p')
  agent('b565-tpm-p', 'tpm', r, { status: 'exited', then: 'park' })
  await completeFreshStart('b565-tpm-p', 'fallback', 'its session ended first')
  assert.ok(repoRow(r).tpm_parked_at); assert.match(readNote(`resume:repo:${r}`)!, /didn't leave a note: its session ended first/)
  assert.deepEqual(done('b565-tpm-p').map((p) => p.took), [undefined])
  const old = 'b565-eng-alone'; const t = ticket(r, old); agent(old, 'engineer', r, { status: 'exited', then: 'continue', ticket: t })
  await completeFreshStart(old, 'fallback', 'its session ended first') // its new session can't start (no branch here): the notice, as before
  assert.match(failed(old)[0]!.detail, /saved its note, but the new session didn't start: B-\d+ has nothing to resume/)
  assert.ok(ticketRow(t).parked_at); assert.match(readNote(`resume:ticket:${t}`)!, /didn't leave a note: its session ended first/)
})
