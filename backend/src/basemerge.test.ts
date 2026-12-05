// Bug 556: HQ merges main into a ticket's worktree for its engineer when main changed protected files (the engineer's sandbox can't replace them), and
// only then: not for ordinary changes, not when the branch itself changes protected files, not over uncommitted work or someone else's merge.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b556-'))
// No git identity of the user's own (as on CI): HQ's merge commit must still be made
const noConfig = path.join(process.env.HQ_HOME, 'gitconfig'); fs.writeFileSync(noConfig, '')
process.env.GIT_CONFIG_GLOBAL = noConfig; process.env.GIT_CONFIG_NOSYSTEM = '1'
const { migrate } = await import('./db.ts'); migrate()
const { mergeBaseFor } = await import('./basemerge.ts')
const { mergeStep, fixConflictsText, fixTestsText } = await import('./conflicts.ts')
const { eventLine } = await import('./eventtext.ts')
type Ticket = import('./records.ts').Ticket

const sh = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const main = { name: 'main', ref: 'refs/heads/main' }

/** A repo whose ticket branch hq/t1 (worktree `wt`) made one commit, then main moved on with `onMain`. `branch`: the branch's own files. */
function setup(onMain: Record<string, string>, branch: Record<string, string> = { 'b.js': 'b\n' }): { d: string; wt: string } {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b556-git-'))), wt = path.join(d, '.claude', 'worktrees', 'T-01')
  const put = (root: string, files: Record<string, string>) => { for (const [f, s] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), s) } }
  sh(d, 'init', '-q', '-b', 'main'); put(d, { 'CLAUDE.md': 'n\n', '.github/workflows/ci.yml': 'on: push\n', 'a.js': 'a\n', '.gitignore': '.claude/worktrees/\n' })
  sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'base')
  sh(d, 'worktree', 'add', '-q', '-b', 'hq/t1', wt, 'main'); put(wt, branch); sh(wt, 'add', '.'); sh(wt, 'commit', '-qm', 'ticket work')
  put(d, onMain); sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'main moves on')
  return { d, wt }
}
const run = (wt: string, overrides: string | null = '[]') => mergeBaseFor({ wt, branch: 'hq/t1', base: main, overrides })
const head = (wt: string) => sh(wt, 'rev-parse', 'HEAD')

test('Bug 556: main changed CLAUDE.md and a workflow: HQ merges main in, with main\'s versions on disk, even with no git identity', async () => {
  const { d, wt } = setup({ 'CLAUDE.md': 'main changed it\n', '.github/workflows/ci.yml': 'on: [push]\n', 'a.js': 'a2\n' })
  const r = await run(wt)
  assert.deepEqual(r, { done: 'merged', files: ['.github/workflows/ci.yml', 'CLAUDE.md'] })
  assert.equal(fs.readFileSync(path.join(wt, 'CLAUDE.md'), 'utf8'), 'main changed it\n')
  assert.equal(fs.readFileSync(path.join(wt, 'a.js'), 'utf8'), 'a2\n')
  assert.equal(sh(wt, 'rev-list', '--parents', '-n1', 'HEAD').split(' ').length, 3, 'a merge commit')
  assert.equal(sh(wt, 'log', '-1', '--format=%an <%ae> %s'), 'HQ <hq@localhost> Merge main into hq/t1')
  assert.equal(sh(wt, 'status', '--porcelain'), '')
  assert.deepEqual(await run(wt), { done: 'none' }, 'main is in now: nothing more')
  fs.rmSync(d, { recursive: true, force: true })
})

test('Bug 556: a conflict elsewhere is left in progress for the engineer, with main\'s CLAUDE.md already in', async () => {
  const { d, wt } = setup({ 'CLAUDE.md': 'main changed it\n', 'b.js': 'main b\n' })
  const r = await run(wt)
  assert.deepEqual(r, { done: 'started', files: ['CLAUDE.md'], conflicts: ['b.js'] })
  assert.ok(fs.existsSync(sh(wt, 'rev-parse', '--git-path', 'MERGE_HEAD')))
  assert.equal(fs.readFileSync(path.join(wt, 'CLAUDE.md'), 'utf8'), 'main changed it\n')
  assert.deepEqual(await run(wt), { done: 'none' }, 'a merge under way is the engineer\'s to finish')
  fs.rmSync(d, { recursive: true, force: true })
})

test('Bug 556: what HQ leaves to the engineer: ordinary changes on main, main already in, another branch checked out', async () => {
  const { d, wt } = setup({ 'a.js': 'a2\n', 'docs/readme.md': 'x\n', '.github/dependabot.yml': 'v: 2\n', 'CLAUDE.md.bak': 'x\n' })
  const before = head(wt)
  assert.deepEqual(await run(wt), { done: 'none' }, 'nothing protected changed on main: the engineer merges as before')
  assert.equal(head(wt), before); assert.equal(fs.readFileSync(path.join(wt, 'a.js'), 'utf8'), 'a\n')
  const b = setup({ 'CLAUDE.md': 'main changed it\n' })
  sh(b.wt, 'checkout', '-qb', 'other')
  assert.deepEqual(await run(b.wt), { done: 'none' }, 'not on the ticket\'s branch: HQ leaves it')
  assert.deepEqual(await mergeBaseFor({ wt: path.join(b.d, 'gone'), branch: 'hq/t1', base: main, overrides: null }), { done: 'none' })
  for (const x of [d, b.d]) fs.rmSync(x, { recursive: true, force: true })
})

test('Bug 556: HQ refuses (nothing changed) when the branch itself changes a protected file it isn\'t allowed, or has uncommitted work', async () => {
  const { d, wt } = setup({ 'CLAUDE.md': 'main changed it\n' }, { '.github/workflows/x.yml': 'on: push\n' })
  const before = head(wt)
  const r = await run(wt)
  assert.equal(r.done, 'refused'); assert.match((r as { why: string }).why, /hq\/t1 itself changes protected files \(\.github\/workflows\/x\.yml\)/)
  assert.equal(head(wt), before); assert.equal(fs.readFileSync(path.join(wt, 'CLAUDE.md'), 'utf8'), 'n\n')
  assert.equal((await run(wt, '[".github/workflows/**"]')).done, 'merged', 'allowed for the ticket: HQ merges')
  const b = setup({ 'CLAUDE.md': 'main changed it\n' })
  fs.writeFileSync(path.join(b.wt, 'a.js'), 'half done\n'); const at = head(b.wt)
  const r2 = await run(b.wt)
  assert.deepEqual(r2, { done: 'refused', files: ['CLAUDE.md'], why: 'your worktree has uncommitted changes (a.js)' })
  assert.equal(head(b.wt), at); assert.equal(fs.readFileSync(path.join(b.wt, 'a.js'), 'utf8'), 'half done\n')
  fs.writeFileSync(path.join(b.wt, 'new.txt'), 'untracked\n'); sh(b.wt, 'checkout', '--', 'a.js')
  assert.equal((await run(b.wt)).done, 'merged', 'an untracked file of its own doesn\'t stop it')
  for (const x of [d, b.d]) fs.rmSync(x, { recursive: true, force: true })
})

test('Bug 556: the engineer is told what HQ did, and the Events tab says it', () => {
  const plain = 'git merge --no-edit main (merge, never rebase, never push).'
  assert.equal(mergeStep('main', false), plain)
  assert.equal(mergeStep('main', false, { done: 'none' }), plain)
  assert.match(mergeStep('main', true), /^A merge is already in progress/)
  assert.equal(mergeStep('main', false, { done: 'merged', files: ['CLAUDE.md'] }),
    "HQ has already merged main into your branch for you, because main changed CLAUDE.md, which your sandbox can't write. Leave those files and the merge as they are.")
  assert.match(mergeStep('origin/main', false, { done: 'started', files: ['CLAUDE.md'], conflicts: ['b.js'] }),
    /^HQ started merging origin\/main into your branch for you, .* It stopped at conflicts in b\.js: finish it \(git status shows what is left\) and don't abort it\.$/)
  assert.match(mergeStep('main', false, { done: 'refused', files: ['CLAUDE.md'], why: 'your worktree has uncommitted changes (a.js)' }),
    /^git merge --no-edit main .*HQ couldn't merge it for you: your worktree has uncommitted changes \(a\.js\)\. If git can't replace those files, call report_blocked/)
  const t = { key: 'T-01', size: 'S', title: 'x', branch: 'hq/t1', criteria: null } as unknown as Ticket
  const c = fixConflictsText({ t, base: 'main', files: ['b.js'], merged: [], inProgress: false, hq: { done: 'started', files: ['CLAUDE.md'], conflicts: ['b.js'] } })
  assert.match(c, /\n1\. HQ started merging main/); assert.doesNotMatch(c, /git merge --no-edit/)
  const f = fixTestsText({ t, base: 'main', failed: { kind: 'fail', test: 'npm test', output: 'boom', earlier: '' } as never, hq: { done: 'merged', files: ['CLAUDE.md'] } })
  assert.match(f, /\n1\. HQ has already merged main/); assert.doesNotMatch(f, /git merge --no-edit/)
  assert.match(fixTestsText({ t, base: 'main', failed: { kind: 'fail', test: 'npm test', output: 'boom', earlier: '' } as never }), /\n1\. git merge --no-edit main/)
  assert.equal(eventLine('ticket.base_merged', { key: 'T-01', base: 'main', done: 'merged', files: ['CLAUDE.md'] }),
    "HQ merged main into T-01's branch for its engineer (main changed CLAUDE.md, which engineers can't write)")
  assert.equal(eventLine('ticket.base_merged', { key: 'T-01', base: 'main', done: 'started', files: ['CLAUDE.md'], conflicts: ['b.js'] }),
    "HQ started merging main into T-01's branch for its engineer (main changed CLAUDE.md, which engineers can't write); it finishes the conflicts in b.js")
  assert.match(eventLine('ticket.base_merged', { key: 'T-01', base: 'main', done: 'refused', files: ['CLAUDE.md'], why: 'x' })!, /^HQ couldn't merge main into T-01's branch/)
})
