// Bug 458: the handoff notes Clear and Remove archive (clear.ts archive) follow lastNote's rule (Bug 442). A note an earlier session left, which
// the last session took over from and ended without replacing (Fresh start, then a plain Stop), is kept, under a first line naming whose session
// left it, when, and that the last one left none; SUMMARY.md's Note column says the same. The last session's own note (or HQ's for it) is archived
// as it was. Sessions are named by id: all of a ticket's engineers share one display name.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-archivenote-'))
const { migrate, q, run } = await import('./db.ts')
migrate()
const { archive, deleteRows, deleteRepoRows } = await import('./clear.ts')
const { keptLastTpm } = await import('./tpm.ts')
const { lastNote, saveNote } = await import('./notes.ts')
const { features, getRepo, tickets } = await import('./records.ts')
const { PATHS } = await import('./config.ts')

const t0 = Date.UTC(2026, 10, 27, 10, 0, 0), min = 60_000
run("INSERT INTO repos(id, name, path, kind, created_at) VALUES ('r1', 'b458', '/tmp/b458-none', 'local', ?)", t0)
run("INSERT INTO features(id, repo_id, slug, title, request_text, status, created_at, updated_at) VALUES ('f1', 'r1', 'orders', 'Orders', 'An orders page', 'planning', ?, ?)", t0, t0)
const ticket = (id: string, key: string) =>
  run("INSERT INTO tickets(id, feature_id, key, slug, title, status, created_at, updated_at) VALUES (?, 'f1', ?, ?, ?, 'implementing', ?, ?)", id, key, key, `${key} page`, t0, t0)
const agent = (id: string, role: string, at: number, ticketId: string | null = null) =>
  run(`INSERT INTO agents(id, role, repo_id, feature_id, ticket_id, model_alias, token_hash, status, tmux_session, started_at, display_name)
    VALUES (?, ?, 'r1', ?, ?, 'opus', ?, 'exited', 'hq-b458-none', ?, ?)`, id, role, role === 'tpm' ? null : 'f1', ticketId, id, at, role === 'tpm' ? 'TPM b458' : 'eng T-0x')
/** The note as saveNote leaves it: the docs row, and HANDOFF.md in HQ's folder for the ticket (it moves into the archive with the workspace). */
const note = (scope: string, text: string, at: number, key?: string) => {
  run("INSERT INTO docs(scope, key, text, updated_at) VALUES (?, 'note', ?, ?)", scope, text, at)
  if (key) { const d = path.join(PATHS.workspaces, 'f1', 'tickets', key); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'HANDOFF.md'), `${text}\n`) }
}

// T-01: eng-a wrote its note for a Fresh start; eng-b took over from it and was stopped with no note of its own (the bug)
ticket('t1', 'T-01'); agent('eng-a', 'engineer', t0, 't1'); note('resume:ticket:t1', '## Where I stopped\n- NOTE-OF-eng-a', t0 + min, 'T-01'); agent('eng-b', 'engineer', t0 + 2 * min, 't1')
// T-02: the last session's own note, written after it started: archived as it is
ticket('t2', 'T-02'); agent('eng-c', 'engineer', t0, 't2'); agent('eng-d', 'engineer', t0 + min, 't2'); note('resume:ticket:t2', '## Where I stopped\n- NOTE-OF-eng-d', t0 + 2 * min, 'T-02')
// T-03: HQ's note for eng-e (it never answered), then eng-f took over and was stopped
ticket('t3', 'T-03'); agent('eng-e', 'engineer', t0, 't3'); note('resume:ticket:t3', "(Written by HQ: the engineer didn't leave a note: it never answered.)", t0 + min, 'T-03')
agent('eng-f', 'engineer', t0 + 2 * min, 't3')
// T-04: a note but no engineer rows (data from before them): as before, nothing to compare with
ticket('t4', 'T-04'); note('resume:ticket:t4', '## Where I stopped\n- NOTE-OF-nobody', t0, 'T-04')
// The project's TPM: an earlier session's note (that session's row went with an earlier clear); the last TPM session left none
note('resume:repo:r1', '## What the user wants\n- TPM-NOTE', t0); agent('tpm-z', 'tpm', t0 + 3 * min)

const dir = archive(getRepo('r1')!, features(), tickets(), new Map())
const read = (...p: string[]) => fs.readFileSync(path.join(dir, ...p), 'utf8')
const handoff = (key: string) => read('orders-f1', 'tickets', key, 'HANDOFF.md')
const row = (key: string) => read('SUMMARY.md').split('\n').find((l) => l.startsWith(`| ${key} `))!.split('|').at(-2)!.trim()
const when = (t: number) => new Date(t).toLocaleString('en-GB')

test("an earlier engineer's note the last one took over from is kept, under a line saying whose it is and that the last one left none", () => {
  const text = handoff('T-01'), [head, ...rest] = text.split('\n\n')
  assert.equal(head, `(Archived by HQ: eng-a's session left this note on ${when(t0 + min)}. The last session, eng-b, worked after it and ended without writing one,`
    + ' so what this says is in flight or next may be out of date: the commits on its branch are newer.)')
  assert.equal(rest.join('\n\n'), '## Where I stopped\n- NOTE-OF-eng-a\n') // the note itself, whole (Bug 73)
  assert.equal(row('T-01'), "from eng-a's session; eng-b left none")
})

test("the last session's own note, and a note with no sessions to compare, are archived as they were", () => {
  assert.equal(handoff('T-02'), '## Where I stopped\n- NOTE-OF-eng-d\n'); assert.equal(row('T-02'), 'yes')
  assert.equal(handoff('T-04'), '## Where I stopped\n- NOTE-OF-nobody\n'); assert.equal(row('T-04'), 'yes')
})

test("HQ's note for an earlier session says both", () => {
  assert.match(handoff('T-03'), /^\(Archived by HQ: eng-e's session left this note on .*The last session, eng-f, .*\n\n\(Written by HQ: the engineer didn't leave a note/)
  assert.equal(row('T-03'), "HQ's, from eng-e's session; eng-f left none")
})

test("the TPM's note too: an earlier session's, whose row is gone, is labelled as an earlier session's", () => {
  assert.equal(read('tpm', 'HANDOFF.md').split('\n\n')[0], `(Archived by HQ: an earlier session left this note on ${when(t0)}. The last session, tpm-z, worked after it`
    + ' and ended without writing one, so what this says is in flight or next may be out of date: SUMMARY.md and each FEATURE.md are newer.)')
  assert.match(read('tpm', 'HANDOFF.md'), /\n\n## What the user wants\n- TPM-NOTE\n$/)
})

// Bug 468: the Clear deletes the TPM rows; the last TPM session is kept, so the next TPM (lastNote) and the next Clear's archive still label the note
test('after a Clear deletes the TPM rows, the last TPM session is kept for lastNote and the next archive; Remove drops it', () => {
  const ids = (sql: string) => (q(sql) as { id: string }[]).map((r) => r.id)
  deleteRows('r1', ['f1'], ids('SELECT id FROM tickets'), ids('SELECT id FROM agents'))
  assert.equal(q('SELECT id FROM agents').length, 0)
  assert.deepEqual({ ...keptLastTpm('r1') }, { id: 'tpm-z', started_at: t0 + 3 * min })
  assert.equal(lastNote('resume:repo:r1', keptLastTpm('r1'))?.own, false) // what tpm.ts launch hands the next TPM: labelled, not "the previous TPM's"
  const again = archive(getRepo('r1')!, [], [], new Map()) // a second Clear before any TPM ran again
  assert.match(fs.readFileSync(path.join(again, 'tpm', 'HANDOFF.md'), 'utf8'), /^\(Archived by HQ: an earlier session left this note on .*The last session, tpm-z, worked after it/)
  // what it must not catch: a note the kept session wrote itself, and a Clear with no TPM rows leaves the kept one as it is
  saveNote({ role: 'tpm', repo_id: 'r1', feature_id: null, ticket_id: null }, '## What the user wants\n- OWN-NOTE')
  assert.equal(lastNote('resume:repo:r1', keptLastTpm('r1'))?.own, true)
  assert.equal(fs.readFileSync(path.join(archive(getRepo('r1')!, [], [], new Map()), 'tpm', 'HANDOFF.md'), 'utf8'), '## What the user wants\n- OWN-NOTE\n')
  deleteRows('r1', [], [], []); assert.equal(keptLastTpm('r1')?.id, 'tpm-z')
  deleteRepoRows('r1'); assert.equal(keptLastTpm('r1'), undefined)
})
