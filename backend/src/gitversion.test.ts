// Bug 567: HQ checks git's version at start-up and says plainly which version it needs, which it found and how to update. The old git here is a
// stand-in first on PATH: it says it is 2.25.1 and refuses `config --show-scope` as git before 2.26 does (no such old git on the test machines).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { gitExecSync } from './gitsafe.ts'
import { GIT_MIN, gitAtStart, gitOnPath, gitProblem, parseGitVersion } from './gitversion.ts'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-gitversion-')))
test.after(() => fs.rmSync(root, { recursive: true, force: true }))
const realGit = gitOnPath()
/** A folder holding a `git` that answers --version with `version` and fails `--show-scope` the way git before 2.26 does; anything else goes to the real one. */
function oldGit(name: string, version: string): string {
  const dir = path.join(root, name); fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh
case " $* " in *" --version "*) echo "git version ${version}"; exit 0;; *" --show-scope "*) echo "error: unknown option \\\`show-scope'" >&2
  echo "usage: git config [<options>]" >&2; exit 129;; esac
exec '${realGit}' "$@"
`, { mode: 0o755 })
  return dir
}

test('parseGitVersion: the lines git prints on a Mac, on Linux and on Windows, and nothing else', () => {
  assert.deepEqual(parseGitVersion('git version 2.39.5 (Apple Git-154)\n'), [2, 39, 5])
  assert.deepEqual(parseGitVersion('git version 2.34.1'), [2, 34, 1])
  assert.deepEqual(parseGitVersion('git version 2.43.0.windows.1'), [2, 43, 0])
  assert.deepEqual(parseGitVersion('git version 2.38'), [2, 38, 0])
  for (const s of ['', 'hub version 2.14.2', 'git: command not found', 'version 2.40.0']) assert.equal(parseGitVersion(s), null, s)
})

test('gitProblem: older than 2.38 stops HQ, saying what it needs, what it found and where, and how to update on a Mac and on Linux', () => {
  assert.deepEqual(GIT_MIN, [2, 38])
  for (const v of ['2.25.1', '2.37.1', '1.9.5']) {
    const p = gitProblem({ line: `git version ${v}` }, '/usr/local/bin/git')
    assert.equal(p?.stop, true, v)
    assert.ok(p.text.startsWith(`HQ can't start: it needs git 2.38 or later, and the git it found (/usr/local/bin/git) is ${v}.\n`), p.text)
    assert.match(p.text, /git merge-tree --write-tree/)
    assert.match(p.text, /^ {2}macOS: brew install git/m); assert.match(p.text, /^ {2}Linux: /m); assert.match(p.text, /ppa:git-core\/ppa/)
  }
})

test('gitProblem: what it must not stop: 2.38 and every later git, Apple\'s and Windows\' builds too', () => {
  for (const l of ['git version 2.38.0', 'git version 2.39.5 (Apple Git-154)', 'git version 2.43.0.windows.1', 'git version 2.100.0', 'git version 3.0.0']) {
    assert.equal(gitProblem({ line: l }, '/usr/bin/git'), null, l)
  }
})

test('gitProblem: no git at all, and a git that won\'t run, stop HQ too; a version it can\'t read is said, and HQ starts', () => {
  const none = gitProblem({ code: 'ENOENT', error: 'spawnSync git ENOENT' }, null)
  assert.equal(none?.stop, true); assert.ok(none.text.startsWith("HQ can't start: it needs git 2.38 or later, and there is no git on its PATH.\n"), none.text)
  assert.match(none.text, /^To install git:$/m)
  const xcrun = gitProblem({ error: 'xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun\nCommand failed: git --version' }, '/usr/bin/git')
  assert.equal(xcrun?.stop, true)
  assert.match(xcrun.text, /^HQ can't start: it needs git 2\.38 or later, and `git --version` \(\/usr\/bin\/git\) failed: xcrun: error: invalid active developer path/)
  const odd = gitProblem({ line: 'git version unknown' }, '/opt/git/bin/git')
  assert.equal(odd?.stop, false); assert.match(odd.text, /couldn't tell git's version .*\/opt\/git\/bin\/git.*needs git 2\.38 or later/)
})

test('an old git first on PATH: every git call HQ makes fails with git\'s own words, and the start-up check says why instead', () => {
  const bin = oldGit('old', '2.25.1'), env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` }
  const repo = path.join(root, 'repo'); fs.mkdirSync(repo); execFileSync(realGit!, ['init', '-q', repo])
  // the bug: git's own error, which never says the version is the problem
  assert.throws(() => gitExecSync(['status', '--porcelain'], { cwd: repo, env }), (e: Error) => /unknown option `show-scope'/.test(String((e as { stderr?: string }).stderr)))
  const p = gitAtStart(env)
  assert.equal(p?.stop, true)
  assert.ok(p.text.startsWith(`HQ can't start: it needs git 2.38 or later, and the git it found (${path.join(bin, 'git')}) is 2.25.1.\n`), p.text)
})

test('no git on PATH stops HQ with the install lines; the git installed here starts it', () => {
  const empty = path.join(root, 'empty'); fs.mkdirSync(empty)
  const none = gitAtStart({ ...process.env, PATH: empty })
  assert.equal(none?.stop, true); assert.match(none.text, /there is no git on its PATH/)
  assert.ok(realGit, 'git is installed here'); assert.equal(gitAtStart(), null, execFileSync('git', ['--version'], { encoding: 'utf8' }))
})
