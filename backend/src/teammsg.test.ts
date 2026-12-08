// Bug 579: a message to the whole team reaches each teammate once. It was one row, and the first agent handed it took it from everyone. Now
// sendMessage keeps the team row out of every queue and gives each teammate a copy of its own. Against a real SQLite DB in a temp HQ_HOME.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-team-'))
const { migrate, run, q } = await import('./db.ts')
migrate()
const { sendMessage, pendingFor, nextBatchFor, teamAllowed, teammates, readInbox, requeue } = await import('./delivery.ts')
const { getAgent } = await import('./agents.ts')
const { agentEvents } = await import('./eventtext.ts')
type Agent = NonNullable<ReturnType<typeof getAgent>>

function agent(id: string, role: string, repo: string, feature: string | null, status = 'idle'): void {
  run('INSERT INTO agents(id, role, repo_id, feature_id, model_alias, token_hash, status, started_at) VALUES (?, ?, ?, ?, \'sonnet\', \'x\', ?, ?)', id, role, repo, feature, status,
    Number(id.replace(/\D/g, '') || 0))
}
beforeEach(() => {
  for (const t of ['messages', 'batches', 'agents', 'repos', 'events']) run(`DELETE FROM ${t}`)
  run("INSERT INTO repos(id, name, path, kind, created_at, tpm_agent_id) VALUES ('r1', 'r1', '/tmp/r1', 'local', 1, 'tpm-1'), ('r2', 'r2', '/tmp/r2', 'local', 1, 'tpm-2')")
  agent('tpm-1', 'tpm', 'r1', null); agent('tpm-2', 'tpm', 'r2', null)
  agent('eng-1', 'engineer', 'r1', 'f1'); agent('eng-2', 'engineer', 'r1', 'f1'); agent('eng-3', 'engineer', 'r1', 'f2')
})
const a = (id: string): Agent => getAgent(id)!
const toTeam = (from: string, body = `fyi from ${from}`) => sendMessage({ repoId: a(from).repo_id, featureId: a(from).feature_id, channel: 'team', from, reason: 'fyi', body })
const hands = (id: string): string[] => (nextBatchFor(a(id))?.text ?? '').match(/fyi from [\w-]+/g) ?? []

test('Bug 579: each teammate is handed a team message, once; the first one handed it takes nothing from the rest', () => {
  toTeam('eng-1')
  assert.deepEqual(hands('tpm-1'), ['fyi from eng-1'])
  assert.deepEqual(hands('eng-2'), ['fyi from eng-1'], 'the other engineer of the feature still gets it')
  for (const x of ['eng-1', 'eng-3', 'tpm-2']) assert.deepEqual(pendingFor(a(x)), [], `${x}: the sender, another feature's engineer, another project's TPM`)
  run('UPDATE batches SET acked_at = 1'); for (const x of ['tpm-1', 'eng-2']) assert.equal(nextBatchFor(a(x)), null, `${x}: not again`)
})

test('Bug 579: who is on the team: the TPM (running or not) and the running engineers who hear it; not a Launch helper, a stopped engineer, the sender', () => {
  agent('eng-4', 'engineer', 'r1', 'f1', 'exited'); agent('launch-5', 'launcher', 'r1', null)
  assert.deepEqual(teammates('r1', 'f1', 'eng-1'), ['tpm-1', 'eng-2'])
  assert.deepEqual(teammates('r1', null, 'tpm-1'), ['eng-1', 'eng-2', 'eng-3'], 'the TPM\'s reaches every feature')
  run("UPDATE agents SET status = 'exited' WHERE id = 'tpm-1'"); assert.deepEqual(teammates('r1', 'f2', 'eng-3'), ['tpm-1'], 'a stopped TPM\'s copy waits for its next session')
  run("UPDATE repos SET tpm_agent_id = NULL WHERE id = 'r1'"); assert.deepEqual(teammates('r1', 'f2', 'eng-3'), [])
  assert.deepEqual(teammates(null, null, 'eng-1'), [])
})

test('Bug 579: the team row is out of every queue; the page and the limits see one message, the hand-outs one copy each', () => {
  const m = toTeam('tpm-1', 'fyi from tpm-1')
  const rows = q<{ id: string; to_id: string | null; team_of: string | null; delivered_at: number | null; delivery_method: string | null }>(
    'SELECT id, to_id, team_of, delivered_at, delivery_method FROM messages ORDER BY rowid')
  assert.deepEqual(rows.map((r) => [r.to_id, r.team_of, r.delivery_method]), [[null, null, 'team'], ['eng-1', m.id, null], ['eng-2', m.id, null], ['eng-3', m.id, null]])
  assert.equal(m.delivery_method, 'team')
  const sent = q<{ payload: string }>("SELECT payload FROM events WHERE kind = 'message.sent'").map((e) => JSON.parse(e.payload))
  assert.deepEqual(sent, [{ id: m.id, to: null, reason: 'fyi', channel: 'team', team: ['eng-1', 'eng-2', 'eng-3'] }], 'one event, naming the teammates')
  // Bug 550's limit counts team messages sent, not the copies
  for (let i = 0; i < 4; i++) toTeam('tpm-1'); assert.deepEqual(teamAllowed(a('tpm-1')), { ok: true }, '5 sent, 15 copies')
  toTeam('tpm-1'); assert.equal(teamAllowed(a('tpm-1')).ok, false)
})

test('Bug 579: a copy is retried and read on its own: one teammate\'s failed hand-out or read_inbox leaves the others\' copies alone', () => {
  toTeam('eng-1')
  const b = nextBatchFor(a('tpm-1'))!; requeue('tpm-1', b.id, 'submit_failed')
  assert.equal(pendingFor(a('tpm-1')).length, 1, 'back in the TPM\'s queue')
  assert.equal(readInbox(a('eng-2')).length, 1); assert.equal(pendingFor(a('eng-2')).length, 0)
  assert.equal(pendingFor(a('tpm-1')).length, 1, 'eng-2 reading its copy took nothing from the TPM')
})

test('Bug 579: a reply to the copy a teammate was shown is a reply to the team message', () => {
  const m = toTeam('eng-1'), copy = pendingFor(a('tpm-1'))[0]!
  assert.notEqual(copy.id, m.id)
  const r = sendMessage({ repoId: 'r1', channel: 'dm', from: 'tpm-1', to: 'eng-1', reason: 'answer', body: 'Yes.', inReplyTo: copy.id })
  assert.equal(r.in_reply_to, m.id)
  // what it must not change: a reply to an ordinary message
  const d = sendMessage({ repoId: 'r1', channel: 'dm', from: 'eng-1', to: 'tpm-1', reason: 'question', body: 'Blue?' })
  assert.equal(sendMessage({ repoId: 'r1', channel: 'dm', from: 'tpm-1', to: 'eng-1', reason: 'answer', body: 'Blue.', inReplyTo: d.id }).in_reply_to, d.id)
})

test('Bug 585: the sender\'s Events tab words a team message as one to the team, naming whom it reached', () => {
  run("UPDATE agents SET display_name = 'TPM r1' WHERE id = 'tpm-1'"); run("UPDATE agents SET display_name = 'eng F-2' WHERE id = 'eng-2'")
  toTeam('eng-1')
  assert.equal(agentEvents('eng-1', 1)[0]?.text, 'Sent a message to the team (TPM r1 and eng F-2)')
  sendMessage({ repoId: 'r1', channel: 'dm', from: 'eng-1', to: 'tpm-1', reason: 'question', body: 'Blue?' })
  assert.equal(agentEvents('eng-1', 1)[0]?.text, 'Sent a message to TPM r1', 'what it must not change: a DM names its one reader')
})
