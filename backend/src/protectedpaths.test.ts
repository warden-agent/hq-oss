// Bug 487: the files a branch changes, as HQ reads them before it pushes or merges: its own changes since it left main, a move under both names, a
// deletion too; not what main got meanwhile, nor what merging main in brought.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b487-'))
const { migrate } = await import('./db.ts'); migrate()
const { changedFiles, touchedBy } = await import('./protectedpaths.ts')
type Touched = import('./protectedrules.ts').Touched
const sh = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

test('Bug 487: changedFiles is the branch\'s own changes since it left main, moves and deletions included', async () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b487-git-'))), put = (f: string, s: string) => {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), s) }
  sh(d, 'init', '-q', '-b', 'main'); put('CLAUDE.md', 'n\n'); put('.github/workflows/ci.yml', 'on: push\n'); put('a.js', 'a\n'); sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'base')
  sh(d, 'checkout', '-qb', 'hq/t1'); put('b.js', 'b\n'); sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'b')
  sh(d, 'checkout', '-q', 'main'); put('CLAUDE.md', 'main changed it\n'); put('.github/workflows/ci.yml', 'on: [push]\n'); sh(d, 'commit', '-qam', 'main moves on')
  assert.deepEqual(await changedFiles(d, 'refs/heads/main', 'refs/heads/hq/t1'), ['b.js'], 'what main got meanwhile is not the branch\'s')
  sh(d, 'checkout', '-q', 'hq/t1'); sh(d, 'merge', '-q', '--no-edit', 'main')
  assert.deepEqual(await changedFiles(d, 'refs/heads/main', 'refs/heads/hq/t1'), ['b.js'], 'nor what merging main in brought')
  const t = { id: 'none', edit_overrides: '[]', branch: 'hq/t1' }, main = { name: 'main', ref: 'refs/heads/main' }
  assert.deepEqual(await touchedBy(t, d, main, 'refs/heads/hq/t1'), [])
  sh(d, 'mv', '.github/workflows/ci.yml', 'ci.yml'); sh(d, 'rm', '-q', 'CLAUDE.md'); sh(d, 'commit', '-qm', 'move and delete')
  assert.deepEqual(await changedFiles(d, 'refs/heads/main', 'refs/heads/hq/t1'), ['.github/workflows/ci.yml', 'CLAUDE.md', 'b.js', 'ci.yml'])
  assert.deepEqual((await touchedBy(t, d, main, 'refs/heads/hq/t1') as Touched[]).map((x) => x.file), ['.github/workflows/ci.yml', 'CLAUDE.md'])
  assert.deepEqual((await touchedBy({ ...t, edit_overrides: '["CLAUDE.md"]' }, d, main, 'refs/heads/hq/t1') as Touched[]).map((x) => x.file), ['.github/workflows/ci.yml'])
  // a name git would quote, and one with a newline: read whole
  put('odd ñame\n.md', 'x\n'); put('web/CLAUDE.md', 'x\n'); sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'odd')
  const files = (await changedFiles(d, 'refs/heads/main', 'refs/heads/hq/t1'))!
  assert.ok(files.includes('odd ñame\n.md') && files.includes('web/CLAUDE.md'), JSON.stringify(files))
  assert.equal(await changedFiles(d, 'refs/heads/main', 'refs/heads/gone'), null, 'git can\'t tell: null (a refusal for the callers)')
  // git can't tell: the reason the user can act on (a branch or folder that's gone), not "git couldn't list"
  assert.equal(await touchedBy({ ...t, branch: 'hq/gone' }, d, main, 'refs/heads/hq/gone'), 'its branch hq/gone is gone')
  assert.equal(await touchedBy(t, d, { name: 'origin/main', ref: 'refs/remotes/origin/main' }, 'refs/heads/hq/t1'), "origin/main isn't in the project's git")
  assert.equal(await touchedBy(t, path.join(d, 'nope'), main, 'refs/heads/hq/t1'), `the project's folder ${path.join(d, 'nope')} is gone`)
  fs.rmSync(d, { recursive: true, force: true })
})
