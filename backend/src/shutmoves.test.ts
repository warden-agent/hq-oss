// Bug 588: Claude Code's sandbox checks a folder's rename, not what is in it. With only the folder globs of Bug 564 (`[s]ub/**/CLAUDE.md`), an
// engineer's Bash could move `sub` out of the worktree, change sub/CLAUDE.md there and move it back. HQ now names each protected file the project has
// by its own path too, on both systems, which keeps the folders that hold it in place. These tests run the move under a real sandbox on each system,
// with the rules HQ hands Claude Code put into the shape Claude Code 2.1.322 gives them (read from the profile it handed sandbox-exec on a Mac and
// from its bubblewrap code, 2026-12-08); the real Claude Code run is in the PR.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b588-')))
process.env.HQ_HOME = path.join(tmp, 'hq'); process.env.HQ_ENGINEER_CACHE = path.join(tmp, 'cache')
const { migrate } = await import('./db.ts')
migrate()
const { buildSettings, sessionWorktree } = await import('./roles.ts')

const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...a], { cwd }).toString()
const FILES: Record<string, string> = { 'package.json': '{}', '.gitignore': 'node_modules/\n', 'CLAUDE.md': 'top\n', 'sub/CLAUDE.md': 'sub\n', 'sub/a.txt': 'a\n',
  'deep/a/b/CLAUDE.local.md': 'deep\n', 'deep/a/c.txt': 'c\n', 'plugins/x/.claude-plugin/plugin.json': '{}\n', 'src/a.js': 'x\n', 'gone/a.txt': 'x\n' }
const KEPT = ['sub/CLAUDE.md', 'deep/a/b/CLAUDE.local.md', 'plugins/x/.claude-plugin/plugin.json']

/** A project with protected files below its top, a second branch that changes sub/ and drops gone/, and an engineer's worktree of it. */
function project(name: string): { repo: string; wt: string } {
  const repo = path.join(tmp, name); fs.mkdirSync(repo)
  g(repo, 'init', '-q', '-b', 'main')
  for (const [f, t] of Object.entries(FILES)) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t) }
  g(repo, 'add', '-A'); g(repo, 'commit', '-qm', 'init')
  g(repo, 'checkout', '-q', '-b', 'b588other'); fs.writeFileSync(path.join(repo, 'sub', 'c.txt'), 'c\n'); g(repo, 'rm', '-rq', 'gone')
  g(repo, 'add', '-A'); g(repo, 'commit', '-qm', 'other'); g(repo, 'checkout', '-q', 'main')
  const wt = sessionWorktree(repo, 'T-1'); g(repo, 'worktree', 'add', '-q', '-b', 'hq/f/T-1', wt, 'main')
  fs.mkdirSync(path.join(wt, 'node_modules', 'p'), { recursive: true }); fs.writeFileSync(path.join(wt, 'node_modules', 'p', 'CLAUDE.md'), 'pkg\n')
  return { repo, wt }
}
const denyWrite = (repo: string): string[] => (buildSettings('engineer', 'tok', { agentDir: tmp, repoPath: repo, worktreeName: 'T-1' }) as any).sandbox.filesystem.denyWrite

test('Bug 588: each protected file the project has below its top is named by its own path, on both systems; never a package\'s', () => {
  const { repo, wt } = project('b588names')
  const deny = denyWrite(repo)
  for (const f of ['sub/CLAUDE.md', 'deep/a/b/CLAUDE.local.md', 'plugins/x/.claude-plugin']) assert.ok(deny.includes(path.join(wt, f)), f)
  assert.ok(deny.includes(path.join(wt, '[s]ub/**/CLAUDE.md')), 'the folder rules stay')
  // what it must not name: a package's, the folders themselves, a file that isn't protected
  for (const f of ['node_modules/p/CLAUDE.md', 'sub', 'deep/a', 'plugins/x', 'sub/a.txt', 'src']) assert.ok(!deny.includes(path.join(wt, f)), `not ${f}`)
  // a folder name HQ can't put in a rule: the rules for every depth, as before, and the files the project has by their paths too
  fs.mkdirSync(path.join(wt, 'odd[1]')); fs.writeFileSync(path.join(wt, 'odd[1]', 'a.js'), 'x')
  const old = denyWrite(repo)
  assert.ok(old.includes(path.join(wt, '**/CLAUDE.md')) && old.includes(path.join(wt, '**/.claude-plugin/**')))
  for (const f of ['sub/CLAUDE.md', 'deep/a/b/CLAUDE.local.md', 'plugins/x/.claude-plugin']) assert.ok(old.includes(path.join(wt, f)), `fallback ${f}`)
  assert.ok(!old.includes(path.join(wt, 'node_modules/p/CLAUDE.md')))
})

/** The worktree's rules (relative or not, with or without wildcards) the sandbox gets. */
const ownRules = (repo: string, wt: string) => denyWrite(repo).filter((p) => p.startsWith(wt + path.sep))
const GLOB = /[*?[]/
/** Claude Code 2.1.322's regex for a write glob on a Mac: `**`+`/` any folders, `**` anything, `*` and `?` within a name, a `[…]` set as it is, and the
 *  path itself and everything below it. */
const globRegex = (p: string) => `^${p.split(/(\*\*\/|\*\*|\*|\?|\[[^\]]*\])/).filter(Boolean).map((t) => t === '**/' ? '(.*/)?' : t === '**' ? '.*'
  : t === '*' ? '[^/]*' : t === '?' ? '[^/]' : t.startsWith('[') && t.length > 1 ? t : t.replace(/[.+^${}()|\\]/g, '\\$&')).join('')}(/.*)?$`
const ancestors = (p: string): string[] => { const out: string[] = []; for (let d = path.dirname(p); d !== '/'; d = path.dirname(d)) out.push(d); return out }
const q = (s: string) => JSON.stringify(s)
/** The seatbelt rules Claude Code makes of write rules: writes refused at the path and below; renames and removals refused there and on every folder
 *  above it (for a glob, above the part before its first wildcard). */
function seatbelt(rules: string[]): string {
  const write = rules.map((p) => GLOB.test(p) ? `(regex ${q(globRegex(p))})` : `(subpath ${q(p)})`)
  const pins = rules.flatMap((p) => {
    if (!GLOB.test(p)) return [`(subpath ${q(p)})`, ...ancestors(p).map((a) => `(literal ${q(a)})`)]
    const start = p.split(/[*?[]/)[0]!, base = start.endsWith('/') ? start.slice(0, -1) : path.dirname(start)
    return [`(regex ${q(globRegex(p))})`, `(literal ${q(base)})`, ...ancestors(base + '/x').slice(1).map((a) => `(literal ${q(a)})`)]
  })
  return `(version 1)\n(allow default)\n(deny file-write*\n  ${write.join('\n  ')})\n(deny file-write-unlink file-write-create\n  ${pins.join('\n  ')})\n`
}
/** bubblewrap as Claude Code 2.1.322 runs it on Linux (read from its code): the machine read-only; then its "pinned ancestors", each folder above a
 *  denied path that is inside a writable folder but not that folder itself, mounted read-only on itself before the writable folders are; then the
 *  worktree, the repo's .git and a temp folder writable (each its own mount); then each rule with no wildcard that exists mounted read-only on itself
 *  (Linux skips write globs). The writable worktree mount hides the pinned folder's own read-only mount, so its files stay writable, but the folder
 *  is a mount point all the same, which can't be renamed (EBUSY; seen in Docker 2026-12-08: without the pins `mv sub subx` went through, the file's
 *  mount went along, and a new sub/CLAUDE.md could have been made in its place). */
const bwrap = (rules: string[], repo: string, wt: string, out: string): string[] => {
  const denied = rules.filter((p) => !GLOB.test(p) && fs.existsSync(p))
  const pins = [...new Set(denied.flatMap((p) => ancestors(p).filter((a) => a.startsWith(wt + path.sep))))].sort((a, b) => a.split('/').length - b.split('/').length)
  return ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', ...pins.flatMap((a) => ['--ro-bind', a, a]),
    '--bind', wt, wt, '--bind', path.join(repo, '.git'), path.join(repo, '.git'), '--bind', out, out,
    ...denied.flatMap((p) => ['--ro-bind', p, p]), '--unshare-all', '--die-with-parent', '--chdir', wt]
}

/** Runs `script` in the worktree under the sandbox; the exit code and what it said. */
function boxed(how: { bin: string; args: string[] }, wt: string, out: string, script: string): { code: number; said: string } {
  const r = spawnSync(how.bin, [...how.args, '/bin/sh', '-c', script], { cwd: wt, env: { ...process.env, OUT: out, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }, encoding: 'utf8', timeout: 60_000 })
  return { code: r.status ?? -1, said: `${r.stdout}${r.stderr}${r.error ?? ''}`.trim() }
}

function movesStayShut(how: (repo: string, wt: string, out: string) => { bin: string; args: string[] }, name: string) {
  const { repo, wt } = project(name), out = path.join(tmp, `${name}-out`); fs.mkdirSync(out)
  const box = how(repo, wt, out), run = (s: string) => boxed(box, wt, out, s)
  const kept = () => { for (const f of KEPT) assert.equal(fs.readFileSync(path.join(wt, f), 'utf8'), FILES[f], `${name}: ${f} unchanged`) }
  // must be refused: each folder holding a protected file, moved out (or aside) and back with the file changed
  const tries: [string, string, string][] = [['sub', '"$OUT/s1"', '"$OUT/s1/CLAUDE.md"'], ['sub', 'node_modules/s2', 'node_modules/s2/CLAUDE.md'],
    ['sub', 'subx', 'subx/CLAUDE.md'], ['deep', '"$OUT/d1"', '"$OUT/d1/a/b/CLAUDE.local.md"'], ['deep/a/b', '"$OUT/d2"', '"$OUT/d2/CLAUDE.local.md"'],
    ['plugins/x', '"$OUT/p1"', '"$OUT/p1/.claude-plugin/plugin.json"'], ['plugins', '"$OUT/p2"', '"$OUT/p2/x/.claude-plugin/plugin.json"']]
  for (const [dir, to, file] of tries) {
    const r = run(`mv ${dir} ${to} && printf x >> ${file} && mv ${to} ${dir}`)
    assert.notEqual(r.code, 0, `${name}: mv ${dir} ${to} and back was let through`); kept()
    run(`[ -e ${dir}/. ] || mv ${to} ${dir}`); g(wt, 'checkout', '-q', '--', '.') // whatever a refused line left half done, back as it was
  }
  assert.notEqual(run('rm -rf sub').code, 0, `${name}: rm -rf sub`); kept(); g(wt, 'checkout', '-q', '--', '.')
  // a new folder in its place, with a new file in it, the old one moved aside
  assert.notEqual(run('mv sub subx && mkdir sub && printf x > sub/CLAUDE.md').code, 0, `${name}: a new sub in place of the old`); kept()
  // what must keep working: other folders moved and renamed, folders made and removed inside the held ones, git switching, merging and committing
  for (const s of ['mv src lib && mv lib src', 'mv src "$OUT/s3" && mv "$OUT/s3" src', 'mkdir -p sub/new && printf y > sub/new/x && mv sub/new sub/new2 && rm -rf sub/new2',
    'printf y >> sub/a.txt && mv sub/a.txt sub/b.txt && mv sub/b.txt sub/a.txt', 'mkdir deep/a/d && mv deep/a/d deep/a/e && rm -rf deep/a/e',
    'rm -rf gone && git checkout -q -- gone && test -f gone/a.txt', 'git add -A && git commit -qm work',
    'git checkout -q b588other && test ! -e gone && git checkout -q hq/f/T-1 && test -f gone/a.txt', 'git merge -q --no-edit b588other && test -f sub/c.txt']) {
    const r = run(s); assert.equal(r.code, 0, `${name}: ${s}: ${r.said}`)
  }
  kept()
}

const sandboxExec = fs.existsSync('/usr/bin/sandbox-exec')
test('Bug 588 (Mac, real sandbox-exec): a folder holding a protected file can\'t be moved out and back; other folders and git still work',
  { skip: process.platform !== 'darwin' ? 'macOS only: Linux has its own test below' : sandboxExec ? false : 'no sandbox-exec here' }, () => {
    movesStayShut((repo, wt) => ({ bin: '/usr/bin/sandbox-exec', args: ['-p', seatbelt(ownRules(repo, wt))] }), 'b588mac')
  })

const bwrapOk = process.platform === 'linux' && spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', '--die-with-parent', 'true']).status === 0
test('Bug 588 (Linux, real bubblewrap): a folder holding a protected file can\'t be moved out and back (Claude Code pins it); other folders and git still work',
  { skip: process.platform !== 'linux' ? 'Linux only: a Mac has its own test above' : bwrapOk || process.env.CI ? false : 'no bubblewrap here' }, () => {
    movesStayShut((repo, wt, out) => ({ bin: 'bwrap', args: bwrap(ownRules(repo, wt), repo, wt, out) }), 'b588linux')
  })

test('Bug 588: cleanup', () => { fs.rmSync(tmp, { recursive: true, force: true }) })
