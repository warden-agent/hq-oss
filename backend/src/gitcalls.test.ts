// scripts/git-calls.mjs (Bug 493): what counts as running git directly, what it leaves alone, and when the check fails.
import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error a plain script, no types
import { gitCalls, verdict, codeFiles, WRAPPER } from '../../scripts/git-calls.mjs'

test('a child-process call whose program is git is found, however it is written', () => {
  assert.deepEqual(gitCalls("execFile('git', ['status'], cb)"), [1])
  assert.deepEqual(gitCalls('x()\nexecFileSync("git", ["ls-files"])'), [2])
  assert.deepEqual(gitCalls('spawn(\n  `git`,\n  args)'), [1])
  assert.deepEqual(gitCalls("spawnSync('git', a); exec('git status', cb); execSync(\"git log\")"), [1, 1, 1])
})
test('left alone: other programs, the word in text or comments, calls through the wrapper', () => {
  assert.deepEqual(gitCalls("execFile('gh', ['pr'])\nexecFile('gitk', [])\nconst s = 'git status'"), [])
  assert.deepEqual(gitCalls("// execFile('git', ['status'])\n/* spawn('git', []) */"), [])
  assert.deepEqual(gitCalls("gitExec(['status'], { cwd }, cb)\ngitExecSync(['ls-files'])\ngit(cwd, 'status')"), [])
})
test('the check fails on a direct call outside the wrapper, and when it sees none in the wrapper', () => {
  assert.deepEqual(verdict([{ f: WRAPPER, line: 3 }]).fails, [])
  assert.match(verdict([{ f: WRAPPER, line: 3 }, { f: 'backend/src/x.ts', line: 9 }]).fails.join('\n'), /x\.ts:9 {2}runs git directly/)
  assert.match(verdict([]).fails.join('\n'), /No git call seen/)
})
test('it reads the backend and the plugin, not tests', () => {
  const files: string[] = codeFiles()
  assert.ok(files.includes(WRAPPER) && files.includes('backend/src/repos.ts') && files.includes('plugin/hooks/register.js'))
  assert.ok(!files.some((f) => /\.test\.ts$/.test(f) || f.startsWith('backend/e2e/')))
})
