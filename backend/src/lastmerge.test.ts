// Bug 539: a ticket's branch could make HQ's merge-time run quiet (package.json's "test" set to `true`), and auto mode merged it and every later ticket
// untested. HQ keeps how many tests the last merge's run counted (repos.last_merge_test) and holds back a run that counts none next to it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-lastmerge-'))
const { migrate, run, one } = await import('./db.ts')
const { emit } = await import('./events.ts')
const { getRepo, getTicket } = await import('./records.ts')
const { keepLastMerge, lastMerge, quietRun, quietWhy, testsRan } = await import('./lastmerge.ts')

const C = (passed: number, o: { failed?: number; skipped?: number; todo?: number; xfailed?: number } = {}) => ({ passed, failed: o.failed ?? 0, skipped: o.skipped ?? 0,
  ...(o.todo ? { todo: o.todo } : {}), ...(o.xfailed ? { xfailed: o.xfailed } : {}) })
const was = (counts: ReturnType<typeof C> | null, parts?: { dir: string; counts: ReturnType<typeof C> | null }[]) =>
  JSON.stringify({ key: 'T-01', test: 'npm test', counts, ...(parts ? { parts } : {}), at: 1 })
const repo = (last: string | null, cmd: string | null = null) => ({ last_merge_test: last, test_cmd: cmd })

test('Bug 539: tests that ran: skipped and todo tests didn\'t; xfailed ones did', () => {
  assert.equal(testsRan(null), 0); assert.equal(testsRan(C(0, { skipped: 4, todo: 1 })), 0)
  assert.equal(testsRan(C(2, { failed: 1, skipped: 4 })), 3); assert.equal(testsRan(C(0, { xfailed: 1 })), 1)
})

test('Bug 539: a run that counts no tests, or none HQ can read, next to a last merge that counted some, is held back with why', () => {
  const r = repo(was(C(3)))
  assert.equal(quietRun(r, { test: 'npm test', counts: null }), "HQ's run of `npm test` passed, but it printed no count of tests that HQ can read, while T-01, the last "
    + "ticket merged, ran 3 passed. Its branch may have changed what the tests run, so HQ didn't merge it. If the tests are meant to run that way now, merge it "
    + 'yourself: HQ then takes that as the new normal. If not, have it fixed, then press Try again.')
  assert.match(quietRun(r, { test: 'npm test', counts: C(0, { skipped: 3 }) })!, /passed, but no test ran in it \(0 passed, 3 skipped\), while T-01/)
  // the branch made `npm test` into `yarn test` (a lockfile): without a command of the user's own, any earlier run counts
  assert.match(quietRun(r, { test: 'yarn test', counts: null })!, /^HQ's run of `yarn test` passed, but it printed no count/)
})

test('Bug 539: what must NOT be held back: a run with a count, fewer tests, a project with no count before, a new command of the user\'s own', () => {
  assert.equal(quietRun(repo(was(C(3))), { test: 'npm test', counts: C(1) }), null) // fewer tests: a ticket may delete some (diffcheck reads that)
  assert.equal(quietRun(repo(was(C(3))), { test: 'npm test', counts: C(0, { failed: 0, xfailed: 1 }) }), null)
  assert.equal(quietRun(repo(null), { test: 'npm test', counts: null }), null) // nothing merged with a record yet: as before
  assert.equal(quietRun(repo(was(null)), { test: 'go test ./...', counts: null }), null) // the project never had a count HQ could read
  assert.equal(quietRun(repo(was(C(0, { skipped: 2 }))), { test: 'npm test', counts: null }), null) // nor one that ran a test
  assert.equal(quietRun(repo(was(C(3)), 'go test ./...'), { test: 'go test ./...', counts: null }), null) // the user's new command starts afresh
  assert.notEqual(quietRun(repo(was(C(3)), 'npm  test'), { test: 'npm  test', counts: null }), null) // the same command of theirs, however spaced, doesn't
  assert.equal(quietRun(repo('not json'), { test: 'npm test', counts: null }), null)
})

test('Bug 539: run part by part, a part that counted some and counts none now is held back, though the others count; a part that is gone is not', () => {
  const r = repo(was(C(5), [{ dir: 'web', counts: C(2) }, { dir: 'api', counts: C(3) }]))
  assert.match(quietRun(r, { test: 'chain', counts: C(3), parts: [{ dir: 'web', counts: null }, { dir: 'api', counts: C(3) }] })!,
    /passed, but in web\/ it printed no count of tests that HQ can read, while T-01, the last ticket merged, ran 2 passed there\./)
  assert.equal(quietRun(r, { test: 'chain', counts: C(3), parts: [{ dir: 'api', counts: C(3) }] }), null) // web/ has no tests now: deleted tests are said elsewhere
  assert.equal(quietRun(r, { test: 'chain', counts: C(4), parts: [{ dir: 'web', counts: C(1) }, { dir: 'api', counts: C(3) }] }), null)
  assert.equal(quietWhy({ key: 'T-01', test: 'x', counts: C(2), parts: [{ dir: '.', counts: C(2) }] }, { test: 'x', counts: C(1), parts: [{ dir: '.', counts: C(0) }] }),
    'in the top folder no test ran in it (0 passed), while T-01, the last ticket merged, ran 2 passed there')
})

test('Bug 539: each merge HQ tested is kept, newest wins; a plain Merge keeps the last count; the user\'s Merge of a ticket held for a quiet run takes that run', () => {
  migrate()
  run("INSERT INTO repos(id, name, path, kind, created_at) VALUES ('r539', 'b539u', '/tmp/hq-b539-unit', 'local', 0)")
  run("INSERT INTO features(id, repo_id, slug, title, request_text, status, created_at, updated_at) VALUES ('f539', 'r539', 'x', 'X', 'X', 'planning', 0, 0)")
  for (const k of ['T-01', 'T-02', 'T-03', 'T-04']) run("INSERT INTO tickets(id, feature_id, key, slug, title, status, created_at, updated_at)"
    + " VALUES (?, 'f539', ?, ?, ?, 'pr_ready', 0, 0)", k, k, k, k)
  const last = () => lastMerge(getRepo('r539')!)
  keepLastMerge(getTicket('T-01')!, { ran: 'pass', test: 'npm test', counts: C(3), ms: 1, on: 'main', at: 10, parts: [{ dir: 'web', counts: C(3) }] })
  assert.deepEqual(last(), { key: 'T-01', test: 'npm test', counts: C(3), parts: [{ dir: 'web', counts: C(3) }], at: 10 })
  keepLastMerge(getTicket('T-02')!, { ran: 'pass', test: 'npm test', counts: C(9), ms: 1, on: 'main', at: 5 }) // an older record noticed late
  assert.equal(last()!.key, 'T-01')
  keepLastMerge(getTicket('T-02')!, { ran: 'none', by: 'user', at: 20 }) // the user's plain Merge ran nothing: the last count stays
  assert.equal(last()!.key, 'T-01')
  // T-03 was held back for a quiet run; another park after it (T-04's) is no such thing
  run("UPDATE tickets SET auto_parked_why = 'quiet' WHERE id IN ('T-03', 'T-04')")
  emit({ agentId: null, source: 'system', kind: 'auto.parked', payload: { ticket: 'T-03', key: 'T-03', why: 'quiet', quiet: { test: 'npm test', counts: null } } })
  emit({ agentId: null, source: 'system', kind: 'auto.parked', payload: { ticket: 'T-04', key: 'T-04', why: 'quiet', quiet: { test: 'npm test', counts: null } } })
  emit({ agentId: null, source: 'system', kind: 'auto.parked', payload: { ticket: 'T-04', key: 'T-04', why: 'a reader found problems' } })
  keepLastMerge(getTicket('T-04')!, { ran: 'none', by: 'user', at: 30 })
  assert.equal(last()!.key, 'T-01')
  keepLastMerge(getTicket('T-03')!, { ran: 'none', by: 'outside', at: 40 }) // merged on GitHub by hand counts too: someone chose it
  assert.deepEqual(last(), { key: 'T-03', test: 'npm test', counts: null, at: 40, held: true })
  assert.equal(quietRun(getRepo('r539')!, { test: 'npm test', counts: null }), null) // the new normal: later quiet runs merge
})

test('Bug 539: migration 52 gives a project from before its newest merged ticket\'s passing run, and nothing to one with none', () => {
  run("UPDATE meta SET value = '51' WHERE key = 'schema_version'"); run('ALTER TABLE repos DROP COLUMN last_merge_test')
  run("INSERT INTO repos(id, name, path, kind, created_at) VALUES ('r2', 'b539m', '/tmp/hq-b539-m', 'local', 0), ('r3', 'b539n', '/tmp/hq-b539-n', 'local', 0)")
  run("INSERT INTO features(id, repo_id, slug, title, request_text, status, created_at, updated_at)"
    + " VALUES ('f2', 'r2', 'x', 'X', 'X', 'planning', 0, 0), ('f3', 'r3', 'y', 'Y', 'Y', 'planning', 0, 0)")
  const tk = (id: string, f: string, status: string, m: unknown) => run('INSERT INTO tickets(id, feature_id, key, slug, title, status, merge_test, created_at, updated_at)'
    + ' VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)',
    id, f, id, id, id, status, m === null ? null : typeof m === 'string' ? m : JSON.stringify(m))
  tk('M-1', 'f2', 'merged', { ran: 'pass', test: 'npm test', counts: C(2), ms: 1, on: 'main', at: 100, look: { ran: 'skipped', why: 'x' } })
  tk('M-2', 'f2', 'merged', { ran: 'pass', test: 'npm test', counts: C(4, { skipped: 1 }), ms: 1, on: 'main', at: 200 })
  tk('M-3', 'f2', 'merged', { ran: 'none', by: 'user', at: 300 }); tk('M-4', 'f2', 'pr_ready', null); tk('M-5', 'f2', 'merged', '{bad')
  tk('N-1', 'f3', 'merged', { ran: 'none', by: 'outside', at: 100 })
  migrate(52) // only 52 again: the later ones are applied already
  assert.deepEqual(lastMerge(getRepo('r2')!), { key: 'M-2', test: 'npm test', counts: C(4, { skipped: 1 }), at: 200 })
  assert.equal(one<{ last_merge_test: string | null }>("SELECT last_merge_test FROM repos WHERE id = 'r3'")!.last_merge_test, null)
  assert.equal(lastMerge(getRepo('r1') ?? { last_merge_test: null }), null)
})
