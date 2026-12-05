// Bug 107: telling "Claude Code refused the project's test command" from everything that looks like it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { afterTestCmd, commands, isRefusal, ranPart, ranTestCmd, refusedTestCmd, testCmdParts } from './refused.ts'

const WT = '/Users/me/my app/.claude/worktrees/T-01'
// The hook's `error` for `node --test $(git ls-files test)` on Claude Code 2.1.322, and for `node --test $(ls test/*.test.js)` on 2.1.300
const GIT = `This session is isolated in the worktree ${WT}, but this command names git in a form too complex to verify that it stays inside the worktree. `
  + "Refusing to run it — a worktree-isolated session's git operations must target its own worktree. Split it into plain, separate commands and run them from " + WT + '.'
const COMPUTED = `This session is isolated in the worktree ${WT}, but this command runs node with a value computed at runtime (command output)`

test('a refusal is Claude Code\'s own words about the worktree, on both versions HQ has run', () => {
  assert.equal(isRefusal(GIT), true); assert.equal(isRefusal(COMPUTED), true)
})
test('a command that ran and failed, was interrupted, or was turned down by HQ is not a refusal', () => {
  for (const e of ['Exit code 1\n✖ adds (1.2ms)', 'Exit code 127\n(eval):1: command not found: python', '', 'Command timed out after 2m 0s',
    "HQ: 'npm test' is not allowed during planning; run it after plan approval.", '[Request interrupted by user for tool use]',
    'Exit code 1\nThis session is isolated in the worktree']) assert.equal(isRefusal(e), false, e)
})

test('a line is split into its simple commands, never inside quotes, $( ) or backticks', () => {
  assert.deepEqual(commands(`cd "/a b/c" && (npm run build 2>&1 | tail -5; echo "x && y") || node --test $(git ls-files 'test/*.js' | sort) &\necho \`a; b\` &>/dev/null`),
    ['cd "/a b/c"', 'npm run build 2>&1', 'tail -5', 'echo "x && y"', "node --test $(git ls-files 'test/*.js' | sort)", 'echo `a; b` &>/dev/null'])
  assert.deepEqual(commands("echo 'it''s; fine' ; echo \\; x"), ["echo 'it''s; fine'", 'echo \\; x']); assert.deepEqual(commands('  '), [])
})

// The first real engineer of this fix (2026-11-15, Claude Code 2.1.322): the saved command, and what it typed
const JOT = "node --test $(git ls-files 'test/*.test.js')"
test('the saved command with the options HQ tells engineers to add is still the test command', () => {
  for (const c of [JOT, `  ${JOT}\n`, `node --test --test-force-exit --test-timeout=120000 $(git ls-files 'test/*.test.js')`, `CI=1 timeout 300 ${JOT} 2>&1 | tail -40`,
    `cd "${WT}" && ${JOT}`, `cd '${WT}' && ${JOT} 2>&1 | head -n 100`, `${JOT}; echo exit=$?`, `npm run build && ${JOT}`]) {
    assert.equal(refusedTestCmd(c, JOT, WT), true, c); assert.equal(ranTestCmd(c, JOT, WT), true, c)
  }
  assert.equal(refusedTestCmd('cd /x/app/.claude/worktrees/T-01/ && npm   test', 'npm test', '/x/app/.claude/worktrees/T-01'), true, 'a bare path with its last slash; spacing aside')
})

// A two-part command (a build, then the tests) and the ways engineers typed it in a real session (none typed it to the letter)
const SECOND = "APP_SKIP_SLOW_CHECKS=1 TEST_SERVER=1 node --import=tsx --import=./test/setup.ts --test --test-force-exit --test-timeout=120000 "
  + "--test-skip-pattern='sends a reminder before the plan ends' $(grep -rL --include='*.ts' --include='*.js' needs-docker test/server-test test/client-test)"
const TWO_PART = `npm run build && ${SECOND}`
test('the ways real engineers ran a two-part command all count: output cut down, a time limit in front, the second half alone, brackets', () => {
  for (const c of [`npm run build 2>&1 | tail -5 && ${SECOND}`, `npm run build >/dev/null 2>&1; echo build=$?; ${SECOND}`, `npm run build >/dev/null 2>&1 && ${SECOND}`, SECOND,
    `npm run build 2>&1 | tail -5 && ${SECOND.replace(' node ', ' timeout 540 node ')}`, `cd "${WT}" && (npm run build && ${SECOND.replace(' node ', ' timeout 540 node ')})`]) {
    assert.equal(refusedTestCmd(c, TWO_PART, WT), true, c); assert.equal(ranTestCmd(c, TWO_PART, WT), true, c)
  }
  assert.deepEqual(testCmdParts(TWO_PART, TWO_PART, WT), { whole: true, hard: 1, hardInCmd: 1, need: 1, needInCmd: 1 })
  assert.deepEqual(testCmdParts(SECOND, TWO_PART, WT), { whole: false, hard: 1, hardInCmd: 1, need: 1, needInCmd: 1 })
})
test('the plain half of a command says nothing either way: Claude Code never refuses it, and it running doesn\'t show the other half can', () => {
  assert.deepEqual(testCmdParts('npm run build 2>&1 | tail -5', TWO_PART, WT), { whole: false, hard: 0, hardInCmd: 1, need: 0, needInCmd: 1 })
  assert.equal(refusedTestCmd('npm run build', TWO_PART, WT), false); assert.equal(ranTestCmd('npm run build', TWO_PART, WT), false)
})
test('anything else in the line could be what was refused, and a narrowed run is another command: neither counts', () => {
  for (const c of [
    `cat >> test/a.test.js <<'EOF'\ntest('x', () => {})\nEOF\n${JOT}`, // a here-document is refused by itself
    `git stash && ${JOT}`, `${JOT} && git stash pop`, `${JOT} > "$TMPDIR/out.log" 2>&1`, `${JOT} | tee /tmp/out.log`, `python3 scripts/prep.py && ${JOT}`,
    `cd /somewhere/else && ${JOT}`, `cd "${WT}/sub" && ${JOT}`, `echo $HOME && ${JOT}`, `F=$(mktemp) && ${JOT}`,
    `${JOT} test/extra.test.js`, // one more file: another command
    "node --test $(git ls-files 'test/a.test.js')", 'node --test test/a.test.js test/b.test.js', "node $(git ls-files 'test/*.test.js')", 'npm test', '',
  ]) { assert.equal(refusedTestCmd(c, JOT, WT), false, c); assert.equal(ranTestCmd(c, JOT, WT), false, c) }
  for (const c of [SECOND.replace(/\$\(grep.*$/, '$(ls test/server-test/test-*report*.ts)'), // some of the files
    `cat "$TMPDIR/files.txt" | ${SECOND.replace(' node ', ' xargs node ').replace(/ \$\(grep.*$/, '')}`]) assert.equal(refusedTestCmd(c, TWO_PART, WT), false, c)
  assert.equal(refusedTestCmd(`cd "${WT}" && npm test`, 'npm test', null), false, 'no worktree known: a cd could go anywhere')
  assert.equal(refusedTestCmd('npm test', '  ', WT), false, 'no saved command'); assert.equal(refusedTestCmd('npm test:unit', 'npm test', WT), false, 'a longer script name')
})

// Bug 411: HQ writes the folders of a command it builds in quotes (`(cd "backend" && …)`); engineers mostly type them without, and their run of the project's
// tests didn't count, so open_pr kept asking for it. Checked on a real engineer session (Claude Code 2.1.322, 2026-11-25): the unquoted line runs.
const SPLIT = '(cd "backend" && uv run pytest -v) && (cd "web app" && npm test)'
test('Bug 411: a folder typed with or without quotes is the same folder', () => {
  for (const c of [SPLIT, "(cd backend && uv run pytest -v) && (cd 'web app' && npm test)", `(cd backend && uv run pytest -v -x) && (cd "web app" && npm test) 2>&1 | tail -40`,
    `cd "${WT}" && (cd backend && uv run pytest -v) && (cd "web app" && npm test)`]) assert.equal(ranTestCmd(c, SPLIT, WT), true, c)
  assert.equal(ranTestCmd('(cd "api" && npm test)', '(cd api && npm test)', WT), true) // and a saved command typed without them
})
test('Bug 411, what the quotes rule must not catch: another folder, a folder worked out as it runs, half the command', () => {
  for (const c of ['(cd backend && uv run pytest -v) && (cd web && npm test)', '(cd "$HOME" && uv run pytest -v) && (cd "web app" && npm test)',
    '(cd backend/ && uv run pytest -v) && (cd "web app" && npm test)', '(cd "back""end" && uv run pytest -v) && (cd "web app" && npm test)']) assert.equal(ranTestCmd(c, SPLIT, WT), false, c)
  assert.equal(ranTestCmd('(cd backend && uv run pytest -v)', SPLIT, WT), false) // one part only: the other suite never ran
  assert.equal(testCmdParts("cd 'web app' && npm test", SPLIT, WT)?.whole, false)
})

// Bug 404: the `cd "web"` of HQ's command for a split project counted as the command's hard part by itself, so `(cd "web" && echo hi)` was "the
// project's test command ran" for open_pr (Bug 162), and `(cd "web" && pnpm test)` read as the command with `pnpm test` after it.
const WEB = '(cd "web" && npm test)'
test('Bug 404: a `cd` runs no tests: the folder of the test command with something else in it is none of the command', () => {
  for (const c of ['(cd "web" && echo hi)', '(cd "web" && pnpm test)', '(cd web && npm run lint)', 'cd web && echo hi', '(cd "web") && npm test',
    '(cd "web" && echo hi) && npm test', '(cd web && cd "' + WT + '" && npm test)', 'cd "' + WT + '" && npm test']) { // npm test, but not in web/
    assert.equal(ranTestCmd(c, WEB, WT), false, c); assert.equal(refusedTestCmd(c, WEB, WT), false, c)
  }
  assert.deepEqual(afterTestCmd('(cd "web" && pnpm test)', WEB), [], 'no part of the command, so nothing comes after it')
  assert.deepEqual(afterTestCmd('(cd "web" && echo hi) && npm test && git commit -qam x', WEB), [], 'npm test in the wrong folder is no part either')
})
test('Bug 404, what it must not catch: the command in its folder, however engineers type it', () => {
  for (const c of [WEB, 'cd web && npm test', '(cd web && npm test --silent) 2>&1 | tail -40', `cd "${WT}" && cd web && npm test; echo exit=$?`,
    `cd '${WT}' && (cd "web" && CI=1 npm test)`]) { assert.equal(ranTestCmd(c, WEB, WT), true, c); assert.equal(refusedTestCmd(c, WEB, WT), true, c) }
  assert.deepEqual(afterTestCmd('(cd "web" && npm test) 2>&1 | tail -40', WEB), ['tail -40'], 'the 2>&1 after the bracket is no command')
  assert.deepEqual(afterTestCmd("(cd web && npm test) && sed -i 's/a/b/' web/x.js", WEB), ["sed -i 's/a/b/' web/x.js"])
  assert.deepEqual(afterTestCmd(`cd "${WT}" && (cd web && npm test) && npm test && git merge main`, WEB), ['npm test', 'git merge main'], 'npm test at the top is not the command')
})
test('Bug 404: a split command needs each folder\'s tests, a plain one too; a build before the tests may still be left out', () => {
  assert.equal(ranTestCmd('(cd "web app" && npm test)', SPLIT, WT), false) // npm test is plain, but backend's tests never ran
  assert.deepEqual(testCmdParts('(cd "web app" && npm test)', SPLIT, WT), { whole: false, hard: 0, hardInCmd: 1, need: 1, needInCmd: 2 })
  assert.equal(ranTestCmd('(cd web && npm run build && npm test)', '(cd web && npm run build && npm test)', WT), true)
  assert.equal(ranTestCmd('(cd web && npm test)', '(cd web && npm run build && npm test)', WT), false, 'in a folder: each part counts')
  assert.equal(ranTestCmd(SECOND, TWO_PART, WT), true, 'at the top: the build may be left out, as before')
})

test('Bug 502: a helper\'s line never counts for a part whose folder HQ would put in no command; an ordinary folder\'s as before', () => {
  const H = '/scratch/repo/.claude/worktrees/teststeps-x'
  for (const dir of ['$(touch M)', '`x`', 'a\u0001b', '-P']) assert.equal(ranPart(`(cd ${JSON.stringify(dir)} && npm test)`, dir, 'npm test', H), false, JSON.stringify(dir))
  for (const dir of ['my app', 'café', 'web-ui']) assert.equal(ranPart(`(cd ${JSON.stringify(dir)} && npm test)`, dir, 'npm test', H), true, dir)
})
test('Bug 499: a test steps helper ran a part when its line runs that command, in that folder or alone; a mention of it is no run', () => {
  const H = '/scratch/repo/.claude/worktrees/teststeps-x', ran = (line: string, dir = 'backend', cmd = 'uv run pytest -v') => ranPart(line, dir, cmd, H)
  for (const line of ['uv run pytest -v', 'uv run pytest -v\n', '  uv   run pytest   -v ', 'cd backend && uv run pytest -v', 'cd "backend" && uv run pytest -v 2>&1 | tail -30',
    '(cd backend && uv run pytest -v)', `cd ${H}/backend && uv run pytest -v`, 'uv run pytest -v --tb=short', 'cd backend\nuv run pytest -v', 'CI=1 uv run pytest -v'])
    assert.equal(ran(line), true, line)
  // real helpers' lines (2026-12-03): other commands around the part, or its session already in the folder
  for (const line of ['cd backend && uv venv .venv -q && uv pip install -q -r requirements.txt --python .venv/bin/python && .venv/bin/python -m pytest -v 2>&1 | tail -8; git status --short',
    'cd backend 2>/dev/null; (uv venv .venv && uv pip install -p .venv -r requirements.txt && .venv/bin/python -m pytest -v) 2>&1 | tail -20',
    'python3 scripts/fetch_fixtures.py && .venv/bin/python -m pytest -v 2>&1 | tail -5'])
    assert.equal(ran(line, 'backend', '.venv/bin/python -m pytest -v'), true, line)
  assert.equal(ran('npm test', '.', 'npm test'), true); assert.equal(ran('npm test 2>&1 | tail -5', '.', 'npm test'), true)
  for (const line of ['echo "uv run pytest -v"', '# uv run pytest -v', 'git commit -m "uv run pytest -v"', 'uv run pytest', 'cd /elsewhere && uv run pytest -v',
    'cd frontend && uv run pytest -v', 'uv run pytest -vx', 'cat <<EOF\nuv run pytest -v\nEOF', 'uv run pytest -v $(git ls-files)'])
    assert.equal(ran(line), false, line)
})
