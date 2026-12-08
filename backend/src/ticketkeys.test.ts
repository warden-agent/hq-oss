// Bug 515: names an agent or the user chooses never become a path HQ removes, renames or writes. A ticket key is checked as the TPM gives it
// (create_ticket) and again wherever HQ uses one for a folder, so a key saved before the check (or written another way) is refused with words and nothing
// of another ticket's, or outside HQ's folders, is touched; a project's name archives into a folder of its own under HQ's archive. Every key HQ and TPMs
// really make still works. Real SQLite in a temp HQ_HOME, real git repos in a temp folder; no agents start.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b515-'))
const { migrate, run, one } = await import('./db.ts')
migrate()
const { goodKey, keyProblem, ownChild, plainName, ticketFolder, worktreeName } = await import('./names.ts')
const { archiveName } = await import('./projectname.ts')
const { createTicket, launchEngineer } = await import('./tickets.ts')
const { saveNote } = await import('./notes.ts')
const { archive, clearRepo } = await import('./clear.ts')
const { testWorktree } = await import('./testrun.ts')
const { excludeHqFolders, removeMerged } = await import('./worktrees.ts')
const { getRepo } = await import('./records.ts')
const { PATHS } = await import('./config.ts')

const sh = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const newRepo = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b515-repo-')))
  sh(dir, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(dir, 'app.js'), 'one\n'); sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'base')
  return dir
}
const now = Date.now()
let n = 0
/** A repo row and a feature in it; `name` the project's name. */
function project(dir: string, name = 'b515x'): { repo: string; feature: string } {
  const repo = `r${++n}`, feature = `f${n}`
  run("INSERT INTO repos(id, name, path, kind, created_at, next_ticket) VALUES (?, ?, ?, 'local', ?, 1)", repo, name, dir, now)
  run("INSERT INTO features(id, repo_id, slug, title, request_text, status, merge_order, handle, created_at, updated_at) VALUES (?,?,'list','List','x','planning','[]','F-1',?,?)",
    feature, repo, now, now)
  return { repo, feature }
}
/** A ticket row written straight into the DB: as one saved before Bug 515, or by any other way in. */
const stored = (id: string, feature: string, key: string, o: { status?: string; worktree?: string; branch?: string } = {}) =>
  run('INSERT INTO tickets(id, feature_id, key, slug, title, status, branch, worktree_path, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    id, feature, key, 'item', `${key} title`, o.status ?? 'queued', o.branch ?? null, o.worktree ?? null, now, now)
const count = (feature: string) => one<{ n: number }>('SELECT COUNT(*) AS n FROM tickets WHERE feature_id = ?', feature)!.n

const HOSTILE = ['T-01/../T-02', '..', '.', '...', '--help', '-x', 'a b', 'a\nb', 'T\0', 'x'.repeat(500), 'A'.repeat(33), 'T~1', 'T^1', 'T:1', 'T@{1', 'T.lock',
  'T-1.2', '../../x', 'T/1', 'T\\1', '1-T', '_T', 'É-1', '']
const REAL = ['T-01', 'T-1', 'T-10', 'T1', 'APP-7', 'APP-10', 'INV-1', 'SHOP-11', 'UI-1', 'UI_2', 'PAY-9', 'RT-3', 'X1', 'TX', 'ORD-6', 'LIB-1', 'A'.repeat(32)]

test('the key rule: every shape HQ and TPMs really make passes; anything that could be a path, an option or a bad branch does not', () => {
  for (const k of REAL) { assert.ok(goodKey(k), k); assert.equal(keyProblem(k), null, k); assert.equal(worktreeName(k), k) }
  for (const k of HOSTILE) assert.ok(!goodKey(k), JSON.stringify(k))
  const words = keyProblem('T-01/../T-02')!
  assert.match(words, /^"T-01\/\.\.\/T-02" can't be a ticket key: keys look like T-12: letters, digits, dashes and underscores, up to 32 of them, starting with a letter\.$/)
  assert.match(keyProblem('a\nb')!, /^"a\\nb" can't/, 'a newline is written out, not printed')
  assert.ok(keyProblem('x'.repeat(500))!.length < 200, 'a long key is cut in the message')
})

test('a folder name where HQ uses a key: a plain one-folder name, looser than the key rule so an older odd key (T-3.1) keeps working', () => {
  for (const s of [...REAL, 'T-3.1', 'hq-test-T-01-check', 'tkt-1a2b3c4d']) assert.ok(plainName(s), s)
  for (const s of ['..', '.', '', '.hidden', '-x', '--help', 'a/b', 'a\\b', 'a b', 'a\nb', 'T\0', 'x'.repeat(256), '../x']) assert.ok(!plainName(s), JSON.stringify(s))
  const REFUSED = /HQ won't use the ticket key .* as a folder name \(keys look like T-12.*Cancel the ticket and create it again/
  for (const k of ['..', '.', 'T-01/../T-02', '--help', 'a\nb']) assert.throws(() => worktreeName(k), REFUSED)
  assert.equal(ticketFolder({ key: 'T-01', id: 'tkt-1' }), 'T-01')
  assert.equal(ticketFolder({ key: '../../x', id: 'tkt-1' }), 'tkt-1', "a key that can't be a folder name: the ticket's own id")
})

test('create_ticket: a hostile key is refused with what to do and nothing is created; honest keys work', () => {
  const p = project('/tmp/b515-none')
  for (const k of HOSTILE.filter(Boolean)) {
    assert.throws(() => createTicket(p.feature, { key: k, title: 'a', size: 'S', spec: 's' }), /can't be a ticket key: keys look like T-12.*Leave the key out and HQ names it\. Nothing was created\./,
      JSON.stringify(k))
  }
  assert.equal(count(p.feature), 0)
  for (const k of ['APP-7', 'SHOP-11', ' INV-1 ']) assert.equal(createTicket(p.feature, { key: k, title: 'a', size: 'S', spec: 's' }).key, k.trim())
  assert.equal(createTicket(p.feature, { title: 'a', size: 'S', spec: 's' }).key, 'T-01', 'no key: HQ names it')
  assert.equal(createTicket(p.feature, { key: '', title: 'a', size: 'S', spec: 's' }).key, 'T-02', 'an empty key is no key')
})

test('create_ticket: a key that differs from one in the project only in capitals is refused (one folder on a Mac disk); HQ\'s own count skips one', () => {
  const p = project('/tmp/b515-none')
  createTicket(p.feature, { key: 'T-01', title: 'a', size: 'S', spec: 's' })
  assert.throws(() => createTicket(p.feature, { key: 'T-01', title: 'a', size: 'S', spec: 's' }), /^Error: ticket T-01 exists$/)
  assert.throws(() => createTicket(p.feature, { key: 't-01', title: 'a', size: 'S', spec: 's' }),
    /ticket T-01 exists, and t-01 differs from it only in capitals: on this computer's disk the two would share one folder\. Pick another key\. Nothing was created\./)
  createTicket(p.feature, { key: 't-02', title: 'a', size: 'S', spec: 's' })
  assert.equal(createTicket(p.feature, { title: 'a', size: 'S', spec: 's' }).key, 'T-03', 'T-02 would share t-02\'s folder')
  assert.equal(count(p.feature), 3)
})

test("a key that starts like HQ's own folders (its test checkouts, its helpers') is refused when new and when stored: HQ would remove that worktree", async () => {
  const { HQ_FOLDERS } = await import('./names.ts')
  const keys = ['hq-test-T-1', 'HQ-TEST-T-1', 'launch-1', 'testsetup-x', 'teststeps-x']
  for (const k of keys) { assert.ok(goodKey(k), k); assert.match(keyProblem(k)!, /can't be a ticket key: a key can't start with "hq-test-", "launch-", "testsetup-", "teststeps-": HQ names/, k) }
  for (const k of ['T-1', 'HQ-1', 'test-1', 'launcher', 'Lunch-1']) assert.equal(keyProblem(k), null, k) // only those starts, nothing near them
  assert.equal(path.basename(testWorktree('/r', 'T-1')), `${HQ_FOLDERS.test}T-1`) // the folder a key like hq-test-T-1 would have taken
  const p = project('/tmp/b518-none')
  assert.throws(() => createTicket(p.feature, { key: 'hq-test-T-1', title: 'a', size: 'S', spec: 's' }),
    /HQ names its own folders that way\. Leave the key out and HQ names it\. Nothing was created\./)
  assert.equal(count(p.feature), 0)
  for (const k of keys) assert.throws(() => worktreeName(k), /HQ won't use the ticket key .* as a folder name \(a key can't start with .*Cancel the ticket and create it again/, k)
  const dir = newRepo(), q = project(dir); stored('b518-key', q.feature, 'hq-test-T-1') // saved before the check: Launch refuses, nothing is made
  await assert.rejects(launchEngineer('b518-key', { synced: true }), /HQ won't use the ticket key "hq-test-T-1" as a folder name/)
  assert.ok(!fs.existsSync(path.join(dir, '.claude', 'worktrees', 'hq-test-T-1')))
})

test("a key saved before the check never reaches git: Launch refuses with words and another ticket's worktree stays", async () => {
  const dir = newRepo(), p = project(dir), root = path.join(dir, '.claude', 'worktrees')
  const other = path.join(root, 'T-02'); sh(dir, 'worktree', 'add', '-q', '-b', 'hq/list/T-02-item', other) // clean: nothing stopped a forced remove before
  stored('b515-bad', p.feature, 'T-01/../T-02')
  await assert.rejects(launchEngineer('b515-bad', { synced: true }), /HQ won't use the ticket key "T-01\/\.\.\/T-02" as a folder name/)
  stored('b515-dots', p.feature, '..')
  await assert.rejects(launchEngineer('b515-dots', { synced: true }), /HQ won't use the ticket key "\.\." as a folder name/)
  assert.ok(fs.existsSync(path.join(other, 'app.js')), "the other ticket's worktree is still there")
  assert.match(sh(dir, 'worktree', 'list'), /T-02/)
  assert.equal(sh(dir, 'branch', '--list', 'hq/list/T-01*'), '', 'no branch was made')
})

test('Launch refuses a link where a ticket\'s worktree goes, and leaves it and what it points at alone', async () => {
  const dir = newRepo(), p = project(dir), root = path.join(dir, '.claude', 'worktrees')
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b515-dummy-')); sh(elsewhere, 'init', '-q', '-b', 'main')
  fs.writeFileSync(path.join(elsewhere, 'keep.txt'), 'dummy'); sh(elsewhere, 'add', '.'); sh(elsewhere, 'commit', '-qm', 'x')
  fs.mkdirSync(root, { recursive: true }); fs.symlinkSync(elsewhere, path.join(root, 'T-05'))
  stored('b515-link', p.feature, 'T-05')
  await assert.rejects(launchEngineer('b515-link', { synced: true }), /isn't a plain folder in .*\.claude\/worktrees \(a link\?\), so HQ won't use or replace it/)
  assert.ok(fs.lstatSync(path.join(root, 'T-05')).isSymbolicLink()); assert.equal(fs.readFileSync(path.join(elsewhere, 'keep.txt'), 'utf8'), 'dummy')
})

test("a handoff note of a ticket whose key can't be a folder name goes in the ticket's own folder, inside its feature's", () => {
  const p = project('/tmp/b515-none')
  stored('b515-note', p.feature, '../../../escaped')
  const file = saveNote({ role: 'engineer', repo_id: p.repo, feature_id: p.feature, ticket_id: 'b515-note' }, 'NOTE-B515')
  assert.equal(file, path.join(PATHS.workspaces, p.feature, 'tickets', 'b515-note', 'HANDOFF.md'))
  assert.equal(fs.readFileSync(file!, 'utf8'), 'NOTE-B515\n')
  assert.ok(!fs.existsSync(path.join(PATHS.workspaces, '..', 'escaped')) && !fs.existsSync(path.join(path.dirname(PATHS.workspaces), 'escaped')))
})

test('a project named "..", "." or with odd characters archives into a folder of its own under the archive', () => {
  for (const [name, want] of [['..', 'repo'], ['.', 'repo'], ['...', 'repo'], ['a/b', 'a-b'], ['-x', 'x'], ['a\nb', 'a-b'], ['.hidden.', 'hidden'], ['../x', 'x'],
    ['My App', 'My-App'], ['shop.v2', 'shop.v2'], ['x'.repeat(300), 'x'.repeat(100)]] as const) {
    assert.equal(archiveName(name), want, JSON.stringify(name)); assert.ok(plainName(archiveName(name)))
  }
  const p = project('/tmp/b515-none', '..')
  const dir = archive(getRepo(p.repo)!, [], [], new Map(), 'removed')
  assert.equal(path.dirname(path.dirname(dir)), PATHS.archive); assert.equal(path.basename(path.dirname(dir)), 'repo')
  assert.ok(fs.existsSync(path.join(dir, 'SUMMARY.md')))
})

test("Clear leaves a worktree path that isn't a plain folder in .claude/worktrees as it is, says so, and archives the ticket's note by its id", async () => {
  const dir = newRepo(), p = project(dir, 'b515c'), root = path.join(dir, '.claude', 'worktrees')
  // a path saved from the key "../victim": a real worktree of the repo, with work not committed, outside the worktrees folder
  const victim = path.join(dir, '.claude', 'victim'); sh(dir, 'worktree', 'add', '-q', '-b', 'hq/list/victim', victim); fs.writeFileSync(path.join(victim, 'app.js'), 'half done\n')
  stored('b515-v', p.feature, '../victim', { status: 'implementing', worktree: path.join(root, '../victim'), branch: 'hq/list/victim' })
  const fine = path.join(root, 'T-07'); sh(dir, 'worktree', 'add', '-q', '-b', 'hq/list/T-07-item', fine)
  stored('b515-ok', p.feature, 'T-07', { status: 'implementing', worktree: fine, branch: 'hq/list/T-07-item' })
  run("INSERT INTO docs(scope, key, text, updated_at) VALUES ('resume:ticket:b515-v', 'note', 'VICTIM-NOTE', ?)", now)
  const r = await clearRepo(p.repo)
  assert.equal(r.done, true)
  assert.ok(fs.existsSync(victim) && fs.readFileSync(path.join(victim, 'app.js'), 'utf8') === 'half done\n', 'left as it was: not committed in, not removed')
  assert.equal(sh(dir, 'log', '-1', '--format=%s', 'hq/list/victim'), 'base')
  assert.ok(!fs.existsSync(fine), 'an ordinary ticket worktree goes as before')
  const notice = one<{ detail: string }>('SELECT detail FROM needs_attention WHERE kind = ?', `repo_cleared_left:${p.repo}`)!.detail
  assert.match(notice, /These worktrees couldn't be removed \(their code is safe on its branch\): \.\.\/victim: HQ won't touch it: it isn't a plain folder in the repo's \.claude\/worktrees\./)
  const [arch] = fs.readdirSync(path.join(PATHS.archive, 'b515c')).map((d) => path.join(PATHS.archive, 'b515c', d))
  const fdir = fs.readdirSync(arch!).find((d) => d.startsWith('F-1-'))!
  assert.equal(fs.readFileSync(path.join(arch!, fdir, 'tickets', 'b515-v', 'HANDOFF.md'), 'utf8'), 'VICTIM-NOTE\n')
})

test("HQ's test checkouts and the merged-worktree cleanup take only a plain folder right in .claude/worktrees", async () => {
  assert.equal(testWorktree('/r', 'T-01-check'), '/r/.claude/worktrees/hq-test-T-01-check')
  for (const k of ['T-01/../../../x', '../x', 'a\nb', 'a b']) assert.throws(() => testWorktree('/r', k), /HQ won't make a test checkout named after .*: it isn't a plain folder name/)
  const dir = newRepo(), root = path.join(dir, '.claude', 'worktrees')
  const deeper = path.join(root, 'nested', 'T-08'); sh(dir, 'worktree', 'add', '-q', '-b', 'hq/list/T-08-item', deeper) // merged (no commits of its own) and clean
  assert.deepEqual(await removeMerged(dir, deeper, 'hq/list/T-08-item', 'main'), { removed: false, why: 'not a ticket worktree of this repo' })
  assert.ok(fs.existsSync(deeper))
  const plain = path.join(root, 'T-09'); sh(dir, 'worktree', 'add', '-q', '-b', 'hq/list/T-09-item', plain)
  assert.deepEqual(await removeMerged(dir, plain, 'hq/list/T-09-item', 'main'), { removed: true }, 'a ticket worktree as HQ makes them still goes')
  assert.ok(!ownChild(root, root) && !ownChild(root, deeper))
})

test("Bug 580: Clear and Launch still refuse a plain folder in .claude/worktrees that git doesn't list as a worktree, and leave it as it is", async () => {
  const dir = newRepo(), p = project(dir, 'b580c'), root = path.join(dir, '.claude', 'worktrees')
  await excludeHqFolders(dir) // as HQ does for every project it makes worktrees in
  const loose = path.join(root, 'T-03'); fs.mkdirSync(loose, { recursive: true }); fs.writeFileSync(path.join(loose, 'mine.txt'), 'kept')
  stored('b580-loose', p.feature, 'T-03', { status: 'implementing', worktree: loose, branch: 'hq/list/T-03-item' })
  const fine = path.join(root, 'T-04'); sh(dir, 'worktree', 'add', '-q', '-b', 'hq/list/T-04-item', fine)
  stored('b580-ok', p.feature, 'T-04', { status: 'implementing', worktree: fine, branch: 'hq/list/T-04-item' })
  assert.equal((await clearRepo(p.repo)).done, true)
  assert.equal(fs.readFileSync(path.join(loose, 'mine.txt'), 'utf8'), 'kept')
  assert.ok(!fs.existsSync(fine), 'an ordinary ticket worktree goes as before')
  assert.doesNotMatch(sh(dir, 'worktree', 'list'), /T-04/, 'and git forgets it')
  const notice = one<{ detail: string }>('SELECT detail FROM needs_attention WHERE kind = ?', `repo_cleared_left:${p.repo}`)!.detail
  assert.match(notice, /These worktrees couldn't be removed .*T-03: HQ won't delete .*T-03: git doesn't list it as a worktree of this repo/)
  assert.equal(sh(dir, 'log', '--format=%s', 'main'), 'base')
  const q = project(dir, 'b580l'); stored('b580-launch', q.feature, 'T-03') // Launch finds the folder on another branch than the ticket's: replaced only if git's
  await assert.rejects(launchEngineer('b580-launch', { synced: true }), /git doesn't list it as a worktree of this repo/)
  assert.equal(fs.readFileSync(path.join(loose, 'mine.txt'), 'utf8'), 'kept')
})
