// Try it's data copy (Bug 22) against a throwaway repo: main's ignored data replaces the worktree's; packages, HQ's folders and
// build output stay put; tracked files are never touched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { copyMainData, notCopied, removeCopies, sameAsMain } from './trydata.ts'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim()
const put = (p: string, text: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text) }

test('copyMainData: main\'s data/ and .env replace the worktree\'s; the worktree\'s packages and main\'s build output are left alone', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-try-')))
  sh(dir, 'init', '-q', '-b', 'main'); put(path.join(dir, '.gitignore'), 'node_modules/\ndata/\ndist/\n.env\nlogs/*.log\n'); put(path.join(dir, 'app.js'), 'main')
  sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'base')
  const wt = path.join(dir, '.claude', 'worktrees', 'T1'); sh(dir, 'worktree', 'add', '-q', '-b', 'hq/f/T1', wt)
  put(path.join(dir, 'data', 'stock.json'), '["apples","pears"]'); put(path.join(dir, '.env'), 'X=1'); put(path.join(dir, 'node_modules', 'p.js'), 'main pkg')
  put(path.join(dir, 'dist', 'app.js'), 'built from main'); put(path.join(dir, 'logs', 'a.log'), 'nested')
  put(path.join(wt, 'data', 'stock.json'), '["test item"]'); put(path.join(wt, 'data', 'old.json'), 'engineer only'); put(path.join(wt, 'node_modules', 'p.js'), 'wt pkg')
  put(path.join(wt, 'app.js'), 'ticket')
  assert.deepEqual((await copyMainData(dir, wt)).copied.sort(), ['.env', 'data', 'logs']) // logs/ holds only ignored files: git lists it whole
  assert.equal(fs.readFileSync(path.join(wt, 'data', 'stock.json'), 'utf8'), '["apples","pears"]')
  assert.ok(!fs.existsSync(path.join(wt, 'data', 'old.json')), "the worktree's own data is replaced, not merged")
  assert.equal(fs.readFileSync(path.join(wt, '.env'), 'utf8'), 'X=1')
  assert.equal(fs.readFileSync(path.join(wt, 'node_modules', 'p.js'), 'utf8'), 'wt pkg', 'its own packages are kept')
  fs.rmSync(path.join(wt, 'node_modules'), { recursive: true }); assert.deepEqual((await copyMainData(dir, wt)).copied.sort(), ['.env', 'data', 'logs'],
    'Bug 393: no finished install in main (npm\'s record is missing: npm ci is filling it): not copied, the preview installs its own')
  put(path.join(dir, 'node_modules', '.package-lock.json'), '{}'); assert.deepEqual((await copyMainData(dir, wt)).copied.sort(), ['.env', 'data', 'logs', 'node_modules'])
  assert.equal(fs.readFileSync(path.join(wt, 'node_modules', 'p.js'), 'utf8'), 'main pkg', 'none: main\'s are copied, so the preview needs no install')
  assert.ok(!fs.existsSync(path.join(wt, 'dist')), 'build output belongs to the code it was built from')
  assert.equal(fs.readFileSync(path.join(wt, 'app.js'), 'utf8'), 'ticket')
  put(path.join(wt, 'data', 'stock.json'), '["changed while trying"]')
  assert.equal(fs.readFileSync(path.join(dir, 'data', 'stock.json'), 'utf8'), '["apples","pears"]', "main's copy never changes")
})

test('copyMainData: the recipe\'s deeper files (an app in subfolders, Bug 38) come too, only when git ignores them', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-try-')))
  sh(dir, 'init', '-q', '-b', 'main'); put(path.join(dir, '.gitignore'), 'backend/.env\nbackend/*.db\nfrontend/node_modules/\n')
  put(path.join(dir, 'backend', 'app.py'), 'main'); put(path.join(dir, 'backend', 'config.toml'), 'tracked'); put(path.join(dir, 'frontend', 'index.html'), 'x')
  sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'base')
  const wt = path.join(dir, '.claude', 'worktrees', 'T1'); sh(dir, 'worktree', 'add', '-q', '-b', 'hq/f/T1', wt)
  put(path.join(dir, 'backend', '.env'), 'KEY=secret'); put(path.join(dir, 'backend', 'chats.db'), 'my chats')
  put(path.join(dir, 'backend', 'config.toml'), 'edited in main'); put(path.join(wt, 'backend', 'chats.db'), 'test chats')
  const got = await copyMainData(dir, wt, ['backend/.env', 'backend/chats.db', 'backend/config.toml', 'backend/missing.db'])
  assert.deepEqual(got.copied.sort(), ['backend/.env', 'backend/chats.db'])
  assert.equal(fs.readFileSync(path.join(wt, 'backend', '.env'), 'utf8'), 'KEY=secret')
  assert.equal(fs.readFileSync(path.join(wt, 'backend', 'chats.db'), 'utf8'), 'my chats')
  assert.equal(fs.readFileSync(path.join(wt, 'backend', 'config.toml'), 'utf8'), 'tracked') // tracked: never copied over
  assert.equal(sh(wt, 'status', '--porcelain'), '')
})

// Bug 485: HQ's test copy of an app (smoke.ts prepareApp) takes main's installed packages before its installs, which may start from them, and main's own
// settings and data only after them, so no install script sees them
test('Bug 485: copyMainData copies only the installed packages, or only the rest, when asked; all of it when not', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-try-')))
  sh(dir, 'init', '-q', '-b', 'main'); put(path.join(dir, '.gitignore'), '.claude/\nnode_modules/\n.venv/\nvenv/\ndata/\n.env\napi/.env\n')
  put(path.join(dir, 'app.js'), 'main'); put(path.join(dir, 'api', 'app.js'), 'main'); sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'base')
  const wt = () => { fs.mkdirSync(path.join(dir, '.claude'), { recursive: true }); return fs.mkdtempSync(path.join(dir, '.claude', 'wt-')) }
  put(path.join(dir, 'node_modules', '.package-lock.json'), '{}'); put(path.join(dir, '.venv', 'pyvenv.cfg'), 'home = /usr/bin'); put(path.join(dir, 'venv', 'x'), 'no pyvenv.cfg')
  put(path.join(dir, '.env'), 'X=1'); put(path.join(dir, 'data', 'a.json'), '[]'); put(path.join(dir, 'api', '.env'), 'Y=2')
  const a = wt(); assert.deepEqual((await copyMainData(dir, a, ['api/.env'], 'packages')).copied.sort(), ['.venv', 'node_modules'])
  assert.deepEqual(fs.readdirSync(a).sort(), ['.venv', 'node_modules'], 'no .env, data or api/.env yet')
  assert.deepEqual((await copyMainData(dir, a, ['api/.env'], 'data')).copied.sort(), ['.env', 'api/.env', 'data', 'venv'], 'a folder that is no venv is data')
  assert.equal(fs.readFileSync(path.join(a, '.env'), 'utf8'), 'X=1')
  const b = wt(); assert.deepEqual((await copyMainData(dir, b, ['api/.env'])).copied.sort(), ['.env', '.venv', 'api/.env', 'data', 'node_modules', 'venv'], 'Try it: all, as before')
})

// Bug 509: main is the user's own checkout; the checkout HQ copies into is a ticket's or a test run's, which a branch or a run in it controls. A folder of
// main's that the branch made a link (here to a dummy folder of this test's) must never take a copy, or its removal first, somewhere else.
const linked = async (o: { link: string; to: (dir: string) => string; ignore: string; files: Record<string, string> }) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-try509-')))
  sh(dir, 'init', '-q', '-b', 'main'); put(path.join(dir, '.gitignore'), o.ignore)
  for (const [f, text] of Object.entries(o.files)) put(path.join(dir, f), text)
  sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'base')
  const wt = path.join(dir, '.claude', 'worktrees', 'T1'); sh(dir, 'worktree', 'add', '-q', '-b', 'hq/f/T1', wt)
  const dummy = path.join(dir, '..', `${path.basename(dir)}-dummy`); put(path.join(dummy, '.env'), 'DUMMY'); put(path.join(dummy, 'web', '.env'), 'DUMMY')
  put(path.join(dummy, 'data', 'keep.json'), 'DUMMY')
  sh(wt, 'rm', '-rq', o.link); fs.rmSync(path.join(wt, o.link), { recursive: true, force: true }); fs.symlinkSync(o.to(dummy), path.join(wt, o.link))
  sh(wt, 'add', '-A'); sh(wt, 'commit', '-qm', `${o.link} as a link`)
  const before = fs.readdirSync(dummy, { recursive: true }).sort().join('\n')
  const untouched = () => {
    assert.equal(fs.readdirSync(dummy, { recursive: true }).sort().join('\n'), before, 'nothing made or removed in the dummy')
    for (const f of ['.env', 'web/.env', 'data/keep.json']) assert.equal(fs.readFileSync(path.join(dummy, f), 'utf8'), 'DUMMY', `dummy ${f} untouched`)
  }
  return { dir, wt, dummy, untouched }
}

test('Bug 509: a recipe file under a folder the ticket made a link is not copied, and nothing where the link points is removed or written', async () => {
  const { dir, wt, untouched } = await linked({ link: 'server', to: (d) => d, ignore: 'server/.env\nserver/data/\n', files: { 'server/app.js': 'x' } })
  put(path.join(dir, 'server', '.env'), 'MAIN'); put(path.join(dir, 'server', 'data', 'keep.json'), 'MAIN')
  const got = await copyMainData(dir, wt, ['server/.env', 'server/data'])
  assert.deepEqual(got, { copied: [], refused: [{ name: 'server/.env', link: 'server' }, { name: 'server/data', link: 'server' }] })
  untouched()
  assert.equal(notCopied(got.refused, wt, 'its checkout', "T1's version"), "HQ didn't copy server/.env and server/data into its checkout, because in T1's version server is a"
    + " link to somewhere else (HQ copies your settings and data only into the checkout's own folders, never through a link)")
  // the same deeper down, a link to the folder above the dummy: apps/web/.env goes through apps
  const two = await linked({ link: 'apps', to: (d) => d, ignore: 'apps/web/.env\n', files: { 'apps/web/app.js': 'x' } })
  put(path.join(two.dir, 'apps', 'web', '.env'), 'MAIN')
  assert.deepEqual(await copyMainData(two.dir, two.wt, ['apps/web/.env']), { copied: [], refused: [{ name: 'apps/web/.env', link: 'apps' }] }); two.untouched()
})

test('Bug 509: a checkout replaced by a link takes nothing; a link at a name itself is replaced by the copy, never written through', async () => {
  const { dir, wt, dummy, untouched } = await linked({ link: 'server', to: (d) => d, ignore: '.env\ndata/\n', files: { 'server/app.js': 'x', 'app.js': 'x' } })
  put(path.join(dir, '.env'), 'MAIN'); put(path.join(dir, 'data', 'keep.json'), 'MAIN')
  fs.renameSync(wt, `${wt}-real`); fs.symlinkSync(dummy, wt) // what a run on a Mac could do to its own checkout
  const got = await copyMainData(dir, wt)
  assert.deepEqual(got, { copied: [], refused: [{ name: '.env', link: '.' }, { name: 'data', link: '.' }] }); untouched()
  assert.match(notCopied(got.refused, wt, 'x', 'y'), /because in y the checkout folder itself has been replaced/)
  fs.rmSync(wt); fs.renameSync(`${wt}-real`, wt)
  fs.symlinkSync(path.join(dummy, '.env'), path.join(wt, '.env')); fs.symlinkSync(path.join(dummy, 'data'), path.join(wt, 'data'))
  assert.deepEqual(await copyMainData(dir, wt), { copied: ['.env', 'data'], refused: [] })
  untouched(); assert.ok(fs.lstatSync(path.join(wt, '.env')).isFile()); assert.equal(fs.readFileSync(path.join(wt, 'data', 'keep.json'), 'utf8'), 'MAIN')
})

// What the rule must not catch: installed packages are links inside (npm's .bin and a file: dependency, pnpm's whole node_modules, a venv's python) and
// are copied link for link; a link the repo itself commits inside its tree is no reason to refuse anything
test('Bug 509: honest links still copy: npm and pnpm node_modules, a real venv, and a committed link inside the tree', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-try509-')))
  sh(dir, 'init', '-q', '-b', 'main'); put(path.join(dir, '.gitignore'), 'node_modules/\n.venv/\nweb/node_modules/\nweb/.env\nshared/.env\n')
  put(path.join(dir, 'package.json'), JSON.stringify({ name: 'b509', version: '1.0.0', dependencies: { dep: 'file:./dep' } }))
  put(path.join(dir, 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '1.0.0', bin: { depbin: 'bin.js' } }))
  put(path.join(dir, 'dep', 'bin.js'), '#!/usr/bin/env node\nconsole.log("dep ran")\n')
  fs.chmodSync(path.join(dir, 'dep', 'bin.js'), 0o755)
  put(path.join(dir, 'web', 'package.json'), '{"name":"web"}'); put(path.join(dir, 'shared', 'docs', 'a.md'), 'x'); fs.symlinkSync('shared/docs', path.join(dir, 'docs'))
  sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'base')
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--offline', '--no-package-lock'], { cwd: dir, stdio: 'ignore' })
  const venv = (() => { try { execFileSync('python3', ['-m', 'venv', '--without-pip', path.join(dir, '.venv')], { stdio: 'ignore' }); return true } catch { return false } })()
  // pnpm's layout, as pnpm 9-12 leave it: every package a link into .pnpm, and .modules.yaml written last
  const pn = path.join(dir, 'web', 'node_modules'); put(path.join(pn, '.pnpm', 'left-pad@1.3.0', 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1')
  fs.symlinkSync('.pnpm/left-pad@1.3.0/node_modules/left-pad', path.join(pn, 'left-pad')); put(path.join(pn, '.modules.yaml'), 'layoutVersion: 5')
  put(path.join(dir, 'web', '.env'), 'WEB'); put(path.join(dir, 'shared', '.env'), 'SHARED')
  const wt = path.join(dir, '.claude', 'worktrees', 'T1'); sh(dir, 'worktree', 'add', '-q', '-b', 'hq/f/T1', wt)
  const got = await copyMainData(dir, wt, ['web/.env', 'web/node_modules', 'shared/.env'])
  assert.deepEqual(got.refused, []); assert.deepEqual(got.copied.sort(), [...(venv ? ['.venv'] : []), 'node_modules', 'shared/.env', 'web/.env', 'web/node_modules'])
  assert.ok(fs.lstatSync(path.join(wt, 'node_modules', 'dep')).isSymbolicLink(), "npm's file: dependency stays a link")
  assert.equal(execFileSync(path.join(wt, 'node_modules', '.bin', 'depbin'), { encoding: 'utf8' }).trim(), 'dep ran', 'its .bin link still runs')
  assert.ok(fs.lstatSync(path.join(wt, 'web', 'node_modules', 'left-pad')).isSymbolicLink())
  assert.equal(fs.readFileSync(path.join(wt, 'web', 'node_modules', 'left-pad', 'index.js'), 'utf8'), 'module.exports = 1', "pnpm's links lead into the copy's own .pnpm")
  if (venv) {
    assert.ok(fs.lstatSync(path.join(wt, '.venv', 'bin', 'python')).isSymbolicLink(), "the venv's python stays a link to the system's")
    assert.equal(execFileSync(path.join(wt, '.venv', 'bin', 'python'), ['-c', 'print(1)'], { encoding: 'utf8' }).trim(), '1')
  }
  assert.equal(fs.readFileSync(path.join(wt, 'web', '.env'), 'utf8'), 'WEB'); assert.ok(fs.lstatSync(path.join(wt, 'docs')).isSymbolicLink(), 'the committed link is the checkout\'s own')
})

test('Bug 518: removeCopies takes what Try it copied out again: packages stay, a tracked file comes back as git has it, never through a link', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-try-')))
  sh(dir, 'init', '-q', '-b', 'main'); put(path.join(dir, '.gitignore'), '.claude/\nnode_modules/\n.venv/\ndata/\n.env\n.npmrc\napi/.env\nsrv\n')
  put(path.join(dir, 'app.js'), 'main'); put(path.join(dir, 'api', 'app.js'), 'main'); sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'base')
  const wt = path.join(dir, '.claude', 'worktrees', 'T1'); sh(dir, 'worktree', 'add', '-q', '-b', 'hq/f/T1', wt)
  put(path.join(wt, 'conf.env'), 'tracked'); sh(wt, 'add', '-f', 'conf.env'); sh(wt, 'commit', '-qm', 'the branch tracks one')
  put(path.join(dir, 'node_modules', '.package-lock.json'), '{}'); put(path.join(dir, '.venv', 'pyvenv.cfg'), 'home = /usr/bin')
  for (const f of ['.env', '.npmrc', 'data/a.json', 'api/.env']) put(path.join(dir, f), `main's ${f}`)
  const { copied } = await copyMainData(dir, wt, ['api/.env'])
  assert.deepEqual([...copied].sort(), ['.env', '.npmrc', '.venv', 'api/.env', 'data', 'node_modules'])
  put(path.join(wt, 'conf.env'), 'a copy over a tracked file')
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-try-out-'))); put(path.join(outside, '.env'), 'not the worktree\'s')
  fs.symlinkSync(outside, path.join(wt, 'srv')) // a folder link on the way: nothing behind it is removed
  const gone = await removeCopies(wt, [...copied, 'conf.env', 'srv/.env', '../outside', '/etc/hosts', 'missing.db'])
  assert.deepEqual(gone.sort(), ['.env', '.npmrc', 'api/.env', 'conf.env', 'data'])
  for (const f of ['.env', '.npmrc', 'data', 'api/.env']) assert.ok(!fs.existsSync(path.join(wt, f)), f)
  assert.ok(fs.existsSync(path.join(wt, 'node_modules', '.package-lock.json')) && fs.existsSync(path.join(wt, '.venv', 'pyvenv.cfg')), 'packages stay')
  assert.equal(fs.readFileSync(path.join(wt, 'conf.env'), 'utf8'), 'tracked', 'a file the branch tracks comes back as git has it')
  assert.equal(fs.readFileSync(path.join(outside, '.env'), 'utf8'), 'not the worktree\'s')
  assert.equal(fs.readFileSync(path.join(wt, 'api', 'app.js'), 'utf8'), 'main'); assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'main\'s .env')
  fs.rmSync(path.join(wt, 'srv')); fs.symlinkSync(path.join(dir, '.env'), path.join(wt, '.env')) // a link at the name itself: the link goes, not main's file
  assert.deepEqual(await removeCopies(wt, ['.env']), ['.env']); assert.ok(fs.existsSync(path.join(dir, '.env')))
  const moved = `${wt}-moved`; fs.renameSync(wt, moved); fs.symlinkSync(moved, wt); put(path.join(moved, '.env'), 'kept') // the checkout itself replaced by a link
  assert.deepEqual(await removeCopies(wt, ['.env']), []); assert.equal(fs.readFileSync(path.join(moved, '.env'), 'utf8'), 'kept')
  assert.deepEqual(sameAsMain(dir, wt, ['.env']), [])
})

test('Bug 518: sameAsMain finds a copy an older HQ left (byte for byte main\'s file), never the worktree\'s own nor a link', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-try-'))), wt = path.join(dir, 'wt')
  put(path.join(dir, '.npmrc'), 'token'); put(path.join(wt, '.npmrc'), 'token')
  put(path.join(dir, '.env'), 'A=1'); put(path.join(wt, '.env'), 'A=2') // the engineer's own
  put(path.join(dir, 'db.sqlite'), 'rows'); fs.symlinkSync(path.join(dir, 'db.sqlite'), path.join(wt, 'db.sqlite'))
  put(path.join(dir, 'data', 'x'), 'x'); put(path.join(wt, 'data', 'x'), 'x') // a folder: compared never
  assert.deepEqual(sameAsMain(dir, wt, ['.npmrc', '.env', 'db.sqlite', 'data', 'missing']), ['.npmrc'])
})
