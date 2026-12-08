// Bug 589: once a repo turns on extensions.worktreeConfig (a sparse checkout does), git reads each checkout's own config.worktree too: the engineer's
// worktree's (in the repo's git folder) and the user's checkout's. HQ names both in an engineer's sandbox rules, so HQ's git reads only config the
// engineer can't write. On Linux HQ names only what exists (its sandbox mounts /dev/null where a missing path is denied, and an empty branch file
// reads as a broken branch), so a missing config.worktree wasn't named: now HQ makes it, empty (an empty config to git), and names it. These tests run
// writes to it under a real sandbox on each system, with the rules put into the shape Claude Code 2.1.322 gives them (as in shutmoves.test.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b589-')))
process.env.HQ_HOME = path.join(tmp, 'hq'); process.env.HQ_ENGINEER_CACHE = path.join(tmp, 'cache')
const { migrate } = await import('./db.ts')
migrate()
const { buildSettings, gitDirDenies, sessionWorktree } = await import('./roles.ts')

const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...a], { cwd }).toString()

/** A repo with a sparse checkout (which turns on extensions.worktreeConfig) and an engineer's worktree with no config.worktree of its own yet. */
function project(name: string): { repo: string; wt: string; git: string; own: string } {
  const repo = path.join(tmp, name); fs.mkdirSync(repo)
  g(repo, 'init', '-q', '-b', 'main')
  for (const f of ['a.txt', 'docs/b.txt', '.gitignore']) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), `${f}\n`) }
  fs.writeFileSync(path.join(repo, '.gitignore'), '.claude/\n')
  g(repo, 'add', '-A'); g(repo, 'commit', '-qm', 'init')
  g(repo, 'sparse-checkout', 'set', '--no-cone', '/*', '!/docs/')
  assert.equal(g(repo, 'config', '--get', 'extensions.worktreeConfig').trim(), 'true', 'a sparse checkout turns it on')
  const wt = sessionWorktree(repo, 'T-1'); g(repo, 'worktree', 'add', '-q', '--no-checkout', '-b', 'hq/f/T-1', wt, 'main'); g(wt, 'checkout', '-q')
  const git = path.join(repo, '.git'), own = path.join(git, 'worktrees', 'T-1')
  fs.rmSync(path.join(own, 'config.worktree'), { force: true }) // git may copy the main checkout's in (2.39 and later); a repo may also turn it on later
  fs.rmSync(path.join(git, 'config.worktree'), { force: true })
  return { repo, wt, git, own }
}
const denyWrite = (repo: string): string[] => (buildSettings('engineer', 'tok', { agentDir: tmp, repoPath: repo, worktreeName: 'T-1' }) as any).sandbox.filesystem.denyWrite

test('Bug 589: both checkouts\' config.worktree are named on both systems; on Linux an empty one is made first; nothing else changes', () => {
  const { repo, wt, git, own } = project('b589names'), cfg = [path.join(own, 'config.worktree'), path.join(git, 'config.worktree')]
  const mac = gitDirDenies(repo, wt, ['main'], 'darwin')
  for (const c of cfg) { assert.ok(mac.includes(c), `darwin ${c}`); assert.ok(!fs.existsSync(c), `darwin makes nothing: ${c}`) }
  const linux = gitDirDenies(repo, wt, ['main'], 'linux')
  for (const c of cfg) { assert.ok(linux.includes(c), `linux ${c}`); assert.equal(fs.readFileSync(c, 'utf8'), '', `linux: empty ${c}`) }
  // an empty one changes nothing for git: the sparse checkout, the branch, status and the worktree's own settings all as before
  assert.equal(g(wt, 'config', '--worktree', '--list'), ''); assert.ok(!fs.existsSync(path.join(wt, 'docs')), 'still sparse')
  assert.equal(g(wt, 'status', '--porcelain'), ''); assert.equal(g(wt, 'branch', '--show-current').trim(), 'hq/f/T-1')
  // what it must not catch: one already there keeps what it says; a link there isn't followed; the folders above stay the engineer's
  fs.writeFileSync(cfg[0]!, '[core]\n\tsparseCheckout = true\n'); fs.rmSync(cfg[1]!); const target = path.join(tmp, 'b589-target'); fs.symlinkSync(target, cfg[1]!)
  const again = gitDirDenies(repo, wt, ['main'], 'linux')
  assert.equal(fs.readFileSync(cfg[0]!, 'utf8'), '[core]\n\tsparseCheckout = true\n'); assert.ok(!fs.existsSync(target), 'nothing made through a link')
  assert.ok(again.includes(cfg[0]!) && again.includes(cfg[1]!))
  for (const d of [git, path.join(git, 'worktrees'), own, path.join(own, 'HEAD'), path.join(own, 'index')]) assert.ok(!again.includes(d), `not ${d}`)
  // the settings an engineer gets carry them
  fs.rmSync(cfg[1]!); const deny = denyWrite(repo)
  for (const c of cfg) assert.ok(process.platform === 'linux' ? deny.includes(c) && fs.existsSync(c) : deny.includes(c), `settings ${c}`)
})

/** The rules without wildcards, the only kind these tests need (Linux skips write globs; a Mac's regexes are shutmoves.test.ts's). */
const plain = (rules: string[]) => rules.filter((p) => !/[*?[]/.test(p))
const ancestors = (p: string): string[] => { const out: string[] = []; for (let d = path.dirname(p); d !== '/'; d = path.dirname(d)) out.push(d); return out }
const q = (s: string) => JSON.stringify(s)
/** The seatbelt rules Claude Code makes of write rules on a Mac: writes refused at the path and below; renames and removals there and on every folder above. */
const seatbelt = (rules: string[]) => `(version 1)\n(allow default)\n(deny file-write*\n  ${plain(rules).map((p) => `(subpath ${q(p)})`).join('\n  ')})\n`
  + `(deny file-write-unlink file-write-create\n  ${[...new Set(plain(rules).flatMap((p) => [`(subpath ${q(p)})`, ...ancestors(p).map((a) => `(literal ${q(a)})`)]))].join('\n  ')})\n`
/** bubblewrap as Claude Code 2.1.322 runs it on Linux (read from its code, as in shutmoves.test.ts): the machine read-only; its "pinned ancestors",
 *  each folder above a denied path inside a writable folder (but not that folder), read-only on itself, which makes it a mount point that can't be
 *  renamed; then the worktree, the repo's .git and a temp folder writable; then each rule with no wildcard that exists, read-only on itself. Without the
 *  pins, `mv .git/worktrees/T-1 aside` and a new T-1 with a config.worktree of its own went through, and HQ's git read it (Docker, 2026-12-08). */
const bwrap = (rules: string[], repo: string, wt: string, out: string): string[] => {
  const denied = plain(rules).filter((p) => fs.existsSync(p)), git = path.join(repo, '.git'), roots = [wt, git, out]
  const inside = (a: string) => roots.some((r) => a.startsWith(r + path.sep))
  const pins = [...new Set(denied.flatMap((p) => ancestors(p).filter(inside)))].sort((a, b) => a.split('/').length - b.split('/').length)
  return ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', ...pins.flatMap((a) => ['--ro-bind', a, a]), ...roots.flatMap((r) => ['--bind', r, r]),
    ...denied.flatMap((p) => ['--ro-bind', p, p]), '--unshare-all', '--die-with-parent', '--chdir', wt]
}

function boxed(how: { bin: string; args: string[] }, wt: string, out: string, script: string): { code: number; said: string } {
  const r = spawnSync(how.bin, [...how.args, '/bin/sh', '-c', script], { cwd: wt, env: { ...process.env, OUT: out, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }, encoding: 'utf8', timeout: 60_000 })
  return { code: r.status ?? -1, said: `${r.stdout}${r.stderr}${r.error ?? ''}`.trim() }
}

function configStaysShut(how: (rules: string[], repo: string, wt: string, out: string) => { bin: string; args: string[] }, name: string) {
  const { repo, wt, git, own } = project(name), out = path.join(tmp, `${name}-out`); fs.mkdirSync(out)
  const box = how(denyWrite(repo), repo, wt, out), run = (s: string) => boxed(box, wt, out, s)
  const cfg = [path.join(own, 'config.worktree'), path.join(git, 'config.worktree')], was = () => cfg.map((c) => fs.existsSync(c) ? fs.readFileSync(c, 'utf8') : null)
  const before = was()
  // must be refused: writing either, through git or not, or putting another file in its place
  for (const c of cfg) {
    for (const s of [`printf '[core]\\n\\tfsmonitor = x\\n' >> ${q(c)}`, `printf '[core]\\n\\tfsmonitor = x\\n' > "$OUT/c" && mv -f "$OUT/c" ${q(c)}`,
      `printf '[core]\\n' > ${q(c + '.new')} && mv -f ${q(c + '.new')} ${q(c)}`, `rm -f ${q(c)} && printf '[core]\\n' > ${q(c)}`]) {
      const r = run(s); assert.notEqual(r.code, 0, `${name}: ${s} was let through`); assert.deepEqual(was(), before, `${name}: ${s}`)
      run(`rm -f ${q(c + '.new')}`)
    }
  }
  for (const s of ['git config --worktree core.fsmonitor x', 'git -C "$PWD" config --worktree core.pager x']) {
    assert.notEqual(run(s).code, 0, `${name}: ${s}`); assert.deepEqual(was(), before, `${name}: ${s}`)
  }
  // nor moving the worktree's git folder (or all of worktrees/) aside and putting one of its own in its place (Claude Code's own pins, on both systems)
  const W = path.join(git, 'worktrees'), mine = `mkdir -p ${q(own)} && cp ${q(own + 'x')}/HEAD ${q(own + 'x')}/commondir ${q(own + 'x')}/gitdir ${q(own)}/`
    + ` && printf '[core]\\n\\tfsmonitor = x\\n' > ${q(own)}/config.worktree`
  for (const [s, aside] of [[`mv ${q(own)} ${q(own + 'x')} && ${mine}`, own + 'x'], [`mv ${q(W)} ${q(W + 'x')} && mkdir ${q(W)} && cp -R ${q(W + 'x')}/T-1 ${q(own + 'x')} && ${mine}`, W + 'x']]) {
    const r = run(s), moved = fs.existsSync(aside)
    const back = aside === own + 'x' ? own : W // put back whatever a line let through, before saying so
    if (moved) { fs.rmSync(back, { recursive: true, force: true }); fs.renameSync(aside, back); fs.rmSync(own + 'x', { recursive: true, force: true }) }
    assert.ok(r.code !== 0 && !moved, `${name}: ${s} was let through`); assert.deepEqual(was(), before, `${name}: ${s}`)
  }
  // HQ's git, outside the sandbox, reads no setting from either
  assert.equal(g(wt, 'config', '--default', 'none', '--get', 'core.fsmonitor').trim(), 'none')
  // what must keep working: its own work, the sparse checkout, reading its own settings, and git's own records of the worktree
  for (const s of ['printf y >> a.txt && git add -A && git commit -qm work', 'git config --list', 'git status --porcelain', 'git log -1 --format=%s',
    'git checkout -q -b hq/f/T-1-b && git checkout -q hq/f/T-1', 'git stash list', 'test ! -e docs', 'git worktree list']) {
    const r = run(s); assert.equal(r.code, 0, `${name}: ${s}: ${r.said}`)
  }
  assert.equal(g(wt, 'log', '-1', '--format=%s').trim(), 'work')
}

const sandboxExec = fs.existsSync('/usr/bin/sandbox-exec')
test('Bug 589 (Mac, real sandbox-exec): an engineer can\'t write either config.worktree, there or not; its own git work goes on',
  { skip: process.platform !== 'darwin' ? 'macOS only: Linux has its own test below' : sandboxExec ? false : 'no sandbox-exec here' }, () => {
    configStaysShut((rules) => ({ bin: '/usr/bin/sandbox-exec', args: ['-p', seatbelt(rules)] }), 'b589mac')
  })

const bwrapOk = process.platform === 'linux' && spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', '--die-with-parent', 'true']).status === 0
test('Bug 589 (Linux, real bubblewrap): HQ makes the missing config.worktree files, so each is mounted read-only; its own git work goes on',
  { skip: process.platform !== 'linux' ? 'Linux only: a Mac has its own test above' : bwrapOk || process.env.CI ? false : 'no bubblewrap here' }, () => {
    configStaysShut((rules, repo, wt, out) => ({ bin: 'bwrap', args: bwrap(rules, repo, wt, out) }), 'b589linux')
  })

test('Bug 589: cleanup', () => { fs.rmSync(tmp, { recursive: true, force: true }) })
