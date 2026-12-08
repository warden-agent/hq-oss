// Migration 53 (Bug 579): team messages nobody had taken yet get a copy for each teammate, and the team row leaves every queue. One already taken
// (by the one agent the old code gave it to) and every DM are left as they were.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-migrate53-'))
const { migrate, run, q } = await import('./db.ts')

test('migration 53 gives each teammate its copy of a team message still waiting, and nothing else', () => {
  migrate(52)
  run("INSERT INTO repos(id, name, path, kind, created_at, tpm_agent_id) VALUES ('r1', 'r1', '/tmp/r1', 'local', 1, 'tpm-1')")
  const agent = (id: string, role: string, feature: string | null, status = 'idle') => run('INSERT INTO agents(id, role, repo_id, feature_id, model_alias, token_hash, '
    + "status, started_at) VALUES (?, ?, 'r1', ?, 'sonnet', 'x', ?, 1)", id, role, feature, status)
  agent('tpm-1', 'tpm', null, 'exited'); agent('eng-1', 'engineer', 'f1'); agent('eng-2', 'engineer', 'f1'); agent('eng-3', 'engineer', 'f2')
  agent('eng-4', 'engineer', 'f1', 'exited'); agent('launch-5', 'launcher', null)
  const msg = (id: string, channel: string, from: string, to: string | null, feature: string | null, delivered: number | null) => run('INSERT INTO messages(id, repo_id, '
    + "feature_id, channel, from_id, to_id, reason, body, created_at, delivered_at) VALUES (?, 'r1', ?, ?, ?, ?, 'fyi', ?, 10, ?)", id, feature, channel, from, to, `${id} body`, delivered)
  msg('waits', 'team', 'eng-1', null, 'f1', null) // an engineer's: the TPM (stopped: waits for its next session) and the other running engineer of f1
  msg('tpms', 'team', 'tpm-1', null, null, null) // the TPM's: every running engineer
  msg('taken', 'team', 'eng-1', null, 'f1', 20) // the old code gave it to one agent: left as it was
  msg('dm', 'dm', 'tpm-1', 'eng-1', null, null)
  migrate()
  const rows = q<{ id: string; to_id: string | null; team_of: string | null; delivered_at: number | null; delivery_method: string | null; body: string }>(
    'SELECT id, to_id, team_of, delivered_at, delivery_method, body FROM messages ORDER BY rowid')
  const copies = (of: string) => rows.filter((r) => r.team_of === of).map((r) => [r.to_id, r.delivered_at, r.body]).sort()
  assert.deepEqual(copies('waits'), [['eng-2', null, 'waits body'], ['tpm-1', null, 'waits body']])
  assert.deepEqual(copies('tpms'), [['eng-1', null, 'tpms body'], ['eng-2', null, 'tpms body'], ['eng-3', null, 'tpms body']])
  assert.deepEqual(copies('taken'), []); assert.deepEqual(copies('dm'), [])
  const row = (id: string) => rows.find((r) => r.id === id)!
  assert.deepEqual([row('waits').delivered_at, row('waits').delivery_method], [10, 'team'], 'the team row: out of every queue')
  assert.deepEqual([row('taken').delivered_at, row('taken').delivery_method], [20, null])
  assert.deepEqual([row('dm').delivered_at, row('dm').delivery_method], [null, null])
})
