// What auto mode tells the user about a failure: the line that names it, never a stack trace.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-auto-unit-'))
const { autoRuns, failedLine, ranByEngineer, testChange, unaskedCmds } = await import('./auto.ts')
const { migrate, q, run } = await import('./db.ts'); migrate()

test('failedLine: names what failed in node, pytest and go output, and falls back on the last line', () => {
  assert.equal(failedLine("▶ list\n✖ shows who has the book (1.2ms)\n  AssertionError: 1 == 2\n    at Test.run (node:internal/test_runner/test:1095:25)\nℹ fail 1\n✖ failing tests:\n"),
    '✖ shows who has the book')
  assert.equal(failedLine('tests/test_a.py .F\n=== FAILURES ===\nE   assert 1 == 2\ntests/test_a.py:3: AssertionError\n1 failed in 0.1s'), 'E   assert 1 == 2')
  assert.equal(failedLine('--- FAIL: TestList (0.00s)\nFAIL\nexit status 1'), '--- FAIL: TestList (0.00s)')
  assert.equal(failedLine('something odd'), 'something odd'); assert.equal(failedLine(''), '')
})

test('Bug 63: every project keeps its newest runs, so a busy one can\'t push out a quiet one\'s last run', () => {
  run("INSERT INTO auto_runs(id, repo_id, status, started_at) VALUES ('quiet', 'r-quiet', 'finished', 1)")
  for (let i = 0; i < 30; i++) run("INSERT INTO auto_runs(id, repo_id, status, started_at) VALUES (?, 'r-busy', 'finished', ?)", `busy-${i}`, 100 + i)
  const runs = autoRuns(), busy = runs.filter((r) => r.repo_id === 'r-busy')
  assert.ok(runs.some((r) => r.id === 'quiet'))
  assert.equal(busy.length, 20); assert.equal(busy[0]!.id, 'busy-29') // the newest of them
  assert.deepEqual(runs.map((r) => r.started_at), runs.map((r) => r.started_at).sort((a, b) => b - a)) // newest first, as the UI and tests read it
})

test('Bug 109: a recorded change to the command it replaced is no change; a real one, or one from the command HQ found, still is', () => {
  const rec = (was: string | null, now: string) => ({ test_change: JSON.stringify({ was, now, left_out: 'x' }) })
  assert.equal(testChange(rec('npm run test:offline', 'npm run test:offline')), null)
  assert.equal(testChange(rec('npm run  test:offline', ' npm run test:offline\n')), null, 'spacing aside')
  assert.equal(testChange(rec('npm test', 'npm run test:offline'))?.now, 'npm run test:offline')
  assert.equal(testChange(rec('npm test', 'npm test -- --offline'))?.was, 'npm test', 'a longer line that holds the old one is a change')
  assert.equal(testChange(rec(null, 'npm test'))?.now, 'npm test') // was: the one HQ found, which the record doesn't name
  assert.equal(testChange({ test_change: null }), null); assert.equal(testChange(undefined), null); assert.equal(testChange({ test_change: 'not json' }), null)
})

test('Bug 500: a repair engineer ran a command only when a line of its session ran it, as the shared reader reads it; a mention is no run', () => {
  const at = Date.now(), wt = '/tmp/hq-b500-unit/wt'
  run("INSERT INTO repos(id, name, path, kind, created_at) VALUES ('r500', 'b500', '/tmp/hq-b500-unit', 'local', ?)", at)
  run("INSERT INTO features(id, repo_id, slug, title, request_text, created_at, updated_at) VALUES ('f500', 'r500', 'f', 'F', 'x', ?, ?)", at, at)
  run("INSERT INTO tickets(id, feature_id, key, slug, title, worktree_path, created_at, updated_at) VALUES ('t500', 'f500', 'T-01', 't', 'T', ?, ?, ?)", wt, at, at)
  run("INSERT INTO agents(id, role, ticket_id, model_alias, token_hash, started_at) VALUES ('e500', 'engineer', 't500', 'sonnet', 'x', ?)", at)
  const ran = (line: string, failed = false) => run("INSERT INTO events(agent_id, source, kind, payload, created_at) VALUES ('e500', 'hook', ?, ?, ?)",
    failed ? 'hook.PostToolUseFailure:Bash' : 'hook.PostToolUse:Bash', JSON.stringify({ ran: line }), at)
  for (const line of ['echo "npm run test:unit"', 'git commit -qm "use npm run test:unit"', "cat > notes.md <<'EOF'\nnpm run test:unit\nEOF", 'npm run test:unitx'])
    ran(line)
  assert.equal(ranByEngineer('t500', 'npm run test:unit'), false, 'mentions and other commands are no run')
  assert.equal(ranByEngineer('t500', 'true'), false, 'nor is `true` inside another word')
  ran(`cd "${wt}" && npm run build; npm run test:unit -- --reporter=dot 2>&1 | tail -20`, true) // as engineers type it: it ran, and failed
  assert.equal(ranByEngineer('t500', 'npm run test:unit'), true); assert.equal(ranByEngineer('t500', '  '), false)
})

test('Bug 500: a test command a repair saved on auto before HQ asked is said once, at start-up; a plain one, or the user\'s own, is not', () => {
  const at = Date.now(), notes = () => q<{ kind: string; detail: string }>("SELECT kind, detail FROM needs_attention WHERE kind LIKE 'test_cmd_unasked:%' ORDER BY created_at")
  const repo = (id: string, cmd: string) => run("INSERT INTO repos(id, name, path, kind, created_at, test_cmd) VALUES (?, ?, '/tmp/hq-b500-none', 'local', ?, ?)", id, id, at, cmd)
  const changed = (repoId: string, now: string, by?: string) => run("INSERT INTO events(agent_id, source, kind, payload, created_at) VALUES (NULL, 'system', 'auto.test_changed', ?, ?)",
    JSON.stringify({ repo: repoId, ticket: 'T-09', was: null, now, left_out: 'x', ...(by ? { by } : {}) }), at)
  repo('rq1', 'true'); changed('rq1', 'true') // a repair's, by HQ: said
  repo('rq2', 'npm run test:unit'); changed('rq2', 'npm run test:unit') // a plain one: nothing to say
  repo('rq3', 'npm test || true'); changed('rq3', 'npm test') // the user typed another since: theirs
  repo('rq4', 'echo ok'); changed('rq4', 'echo ok', 'user') // the user OK'd it
  repo('rq5', 'node -e 0') // typed by the user: never a repair's
  unaskedCmds(); unaskedCmds()
  const n = notes(); assert.deepEqual(n.map((x) => x.kind), ['test_cmd_unasked:rq1'], 'once')
  assert.match(n[0]!.detail, /^rq1: a repair \(T-09\) made `true` the test command on auto, before HQ asked you about commands like it: `true` runs no tests\. HQ goes on/)
  run("UPDATE needs_attention SET resolved_at = ? WHERE kind = 'test_cmd_unasked:rq1'", at); unaskedCmds()
  assert.equal(notes().length, 1, 'ticked away: not said again at the next start-up')
})
