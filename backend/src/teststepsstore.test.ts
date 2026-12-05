// A project's saved test steps (teststepsstore.ts, Bug 411): what a helper may save, the one command the parts make, which parts apply to a commit, which
// test files the steps still leave out, and what the turn gate and engineers are told.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-steps-')))
process.env.HQ_HOME = path.join(tmp, 'hq')
const { chain, checkSteps, gapKey, gateCmds, hasTests, okKey, partCmd, partsHere, readSteps, savedCmd, stepsFile, stepsOf, stepsSkip, stepsView, withOks, writeSteps } =
  await import('./teststepsstore.ts')

const root = path.join(tmp, 'repo'); for (const d of ['backend/tests', 'frontend', 'packages/core', 'my app']) fs.mkdirSync(path.join(root, d), { recursive: true })
const ok = (input: unknown) => { const r = checkSteps(input, root); assert.ok('steps' in r, 'error' in r ? r.error : ''); return r.steps }
const bad = (input: unknown): string => { const r = checkSteps(input, root); assert.ok('error' in r, 'it was taken'); return r.error }
const BOTH = { parts: [{ dir: 'backend', install: 'uv sync', test: 'uv run pytest -v' }, { dir: 'frontend', install: 'npm ci', test: 'npm test' }] }

test('steps a helper may save: one part a folder, tidied, with what is left out and why', () => {
  assert.deepEqual(ok(BOTH), { ...BOTH, left_out: [], notes: '' })
  const s = ok({ parts: [{ dir: './packages/core/', test: ' npm test ' }, { dir: '.', test: 'go test -v ./...', install: ' go mod download ' }, { dir: 'my app', test: 'npm test' }],
    left_out: [{ path: 'backend/tests/', why: ' It needs a database server. ' }], notes: 'x' })
  assert.deepEqual(s.parts, [{ dir: 'packages/core', test: 'npm test' }, { dir: '.', test: 'go test -v ./...', install: 'go mod download' }, { dir: 'my app', test: 'npm test' }])
  assert.deepEqual(s.left_out, [{ path: 'backend/tests', why: 'It needs a database server.' }])
  assert.deepEqual(ok({ parts: [{ dir: '.', test: 'npm test' }, { dir: '.', test: '.venv/bin/python -m pytest -v' }] }).parts.length, 2) // two kinds of tests in one folder
})
test('steps HQ can\'t run are refused, with what to change', () => {
  assert.match(bad({ parts: [] }), /^parts: /); assert.match(bad({}), /^parts: /); assert.match(bad({ parts: [{ dir: 'backend' }] }), /^parts\.0\.test: /)
  assert.match(bad({ parts: [{ dir: 'backend', test: 'x'.repeat(301) }] }), /^parts\.0\.test: /)
  assert.match(bad({ parts: [{ dir: 'mobile', test: 'npm test' }] }), /^parts: there is no folder "mobile" in the project$/)
  for (const dir of ['../other', '/etc', 'backend/../..', 'a"b', 'a$b', 'a`b`']) {
    assert.match(bad({ parts: [{ dir, test: 'npm test' }] }), /^parts: ".*" must be a plain folder inside the project/, dir) // a name the shell would read as more than a name
  }
  assert.match(bad({ parts: [{ dir: 'back\\end', test: 'npm test' }] }), /^parts: there is no folder "back\/end" in the project$/) // a backslash is read as a slash
  assert.match(bad({ parts: [{ dir: 'backend', test: 'npm test' }, { dir: 'backend/', test: 'npm test' }] }), /^parts: "npm test" in "backend" is listed twice$/)
  assert.match(bad({ ...BOTH, left_out: [{ path: '../x', why: 'y' }] }), /^left_out: "\.\.\/x" must be a path inside the project/)
  assert.match(bad({ ...BOTH, left_out: [{ path: 'docs' }] }), /^left_out\.0\.why: /)
})
test('Bug 521: a capped list sent far over its cap is refused at once, in one line: no line (and no memory) for each of its items', () => {
  // zod 3 checked every item before the cap: this body (about 1 MiB, what an agent's tool call may be) made 500,000 issues and ~300 MB (GHSA-mrhx-c7xc-m3w5)
  const before = process.memoryUsage().heapUsed, why = bad({ ...BOTH, left_out: Array(500_000).fill(0) })
  assert.match(why, /^left_out: .*20/); assert.ok(why.length < 200, why.slice(0, 300))
  assert.ok(process.memoryUsage().heapUsed - before < 50e6, 'it held on to memory for each item')
})

test('the parts as one command, in the shape HQ\'s rules build: a folder in brackets, the root bare', () => {
  assert.equal(partCmd('backend', 'uv run pytest -v'), '(cd "backend" && uv run pytest -v)'); assert.equal(partCmd('.', 'npm test'), 'npm test')
  assert.equal(partCmd('my app', 'npm test'), '(cd "my app" && npm test)')
  assert.equal(chain([{ dir: '.', test: 'go test -v ./...' }, ...BOTH.parts]), 'go test -v ./... && (cd "backend" && uv run pytest -v) && (cd "frontend" && npm test)')
})
const saved = (parts: { dir: string; test: string; tests?: boolean; engineers?: boolean }[], left: string[] = []) => ({ notes: '', left_out: left.map((p) => ({ path: p, why: 'w' })),
  parts: parts.map((p) => ({ tests: true, engineers: true, ...p })) })
test('a part whose folder has no test files on a commit is left out there, unless it had none when HQ checked it', () => {
  const files = ['frontend/src/a.test.ts', 'backend/app/main.py', 'backend/pyproject.toml', 'README.md'], s = saved([{ dir: 'backend', test: 'p' }, { dir: 'frontend', test: 'f' }])
  assert.deepEqual(partsHere(s.parts, files).map((p) => p.dir), ['frontend']) // the backend's tests arrive with another ticket
  assert.deepEqual(partsHere(s.parts, [...files, 'backend/tests/test_app.py']).map((p) => p.dir), ['backend', 'frontend'])
  assert.deepEqual(partsHere(saved([{ dir: 'backend', test: 'p', tests: false }]).parts, files).map((p) => p.dir), ['backend']) // HQ saw no test files there, and it ran: it runs
  assert.deepEqual(partsHere(saved([{ dir: '.', test: 'r' }]).parts, files).map((p) => p.dir), ['.']); assert.deepEqual(partsHere(saved([{ dir: '.', test: 'r' }]).parts, ['README.md']), [])
  assert.equal(hasTests(files, 'frontend'), true); assert.equal(hasTests(files, 'backend'), false); assert.equal(hasTests(['shop/tests.py'], 'shop'), true)
  assert.equal(hasTests(['frontend/node_modules/x/x.test.js', 'frontendish/a.test.ts'], 'frontend'), false)
})
test('what saved steps still leave out: test files under no part and not left out on purpose', () => {
  const files = ['frontend/src/a.test.ts', 'backend/tests/test_app.py', 'backend/tests/integration/test_db.py', 'mobile/app/b.test.ts', 'e2e/login.spec.ts']
  const skip = (parts: string[], left: string[] = []) => stepsSkip(files, saved(parts.map((dir) => ({ dir, test: 't' })), left), (p) => files.includes(p), () => '')
  assert.deepEqual(skip(['backend', 'frontend']).map((g) => `${g.dir}:${g.kind}:${g.count}`), ['e2e:js:1', 'mobile:js:1'])
  assert.deepEqual(skip(['backend', 'frontend'], ['mobile', 'e2e/login.spec.ts']), []); assert.deepEqual(skip(['.']), []) // a part at the root answers for everything
  assert.deepEqual(skip(['frontend'], ['backend/tests/integration']).map((g) => `${g.dir}:${g.kind}:${g.count}`), ['backend:python:1', 'e2e:js:1', 'mobile:js:1'])
  assert.equal(gapKey(skip(['backend', 'frontend'])), 'e2e:js,mobile:js'); assert.equal(gapKey([]), '')
})
test('what the turn gate knows as the project\'s test runs, and the saved command whoever wrote it', () => {
  const s = saved([{ dir: 'backend', test: 'uv run pytest -v' }, { dir: 'frontend', test: 'npm test' }, { dir: 'admin', test: 'npm test' }])
  assert.deepEqual(gateCmds(null, s), ['uv run pytest -v', 'npm test']); assert.deepEqual(gateCmds(' make check ', s), ['make check']); assert.deepEqual(gateCmds(null, null), [])
  assert.equal(savedCmd(null, s), '(cd "backend" && uv run pytest -v) && (cd "frontend" && npm test) && (cd "admin" && npm test)')
  assert.equal(savedCmd('make check', s), 'make check'); assert.equal(savedCmd('  ', null), null)
})
test('the file HQ keeps per project: nothing at first, written whole, and what the page is shown', () => {
  assert.equal(stepsOf('repo-1'), null); assert.deepEqual(readSteps('repo-1').looked, [])
  const s = saved([{ dir: 'backend', test: 'uv run pytest -v', engineers: false }])
  writeSteps('repo-1', { ...readSteps('repo-1'), steps: s, by: 'Claude (test steps)', saved_at: 5, checked: { sha: 'abc', at: 6 },
    job: { agent_id: 'launch-1', worktree: '/w', saves: 2, state: 'checking', started_at: 1, sha: 'abc', why: 'first', ticket_id: null, gap: 'backend:python' } })
  assert.deepEqual(stepsOf('repo-1'), s); assert.ok(fs.existsSync(stepsFile('repo-1'))); assert.equal(fs.readdirSync(path.dirname(stepsFile('repo-1'))).some((f) => f.endsWith('.tmp')), false)
  const v = stepsView('repo-1', '/w')
  assert.deepEqual([v.working, v.state, v.saves, v.helper_agent_id, v.by, v.seen, v.asks, v.held], [true, 'checking', 2, 'launch-1', 'Claude (test steps)', false, [], []])
  writeSteps('repo-1', { ...readSteps('repo-1'), job: null, ended: { state: 'cant', note: 'It needs Docker.', at: 9 } })
  const w = stepsView('repo-1', '/w'); assert.deepEqual([w.working, w.state, w.note], [false, 'cant', 'It needs Docker.'])
})

test('Bug 502: a folder name the shell would change, a control character or a leading "-" is refused; ordinary names as before', () => {
  for (const dir of ['a\rb', 'a\tb', 'a\u0001b', '-P', 'x$(y)', 'x`y`']) {
    assert.match(bad({ parts: [{ dir, test: 'npm test' }] }), /^parts: ".*" must be a plain folder inside the project, from its root \("\." for the root\): its name /s, JSON.stringify(dir))
  }
  for (const d of ['web-ui', 'pkg.v2', 'café', 'a!b']) fs.mkdirSync(path.join(root, d), { recursive: true })
  assert.deepEqual(ok({ parts: ['my app', 'web-ui', 'pkg.v2', 'café', 'a!b'].map((dir) => ({ dir, test: 'npm test' })) }).parts.map((p) => partCmd(p.dir, p.test)),
    ['(cd "my app" && npm test)', '(cd "web-ui" && npm test)', '(cd "pkg.v2" && npm test)', '(cd "café" && npm test)', '(cd "a!b" && npm test)'])
})
test('Bug 502: saved steps with a part HQ would put in no command (an old save, a hand edit) leave it out and say why; with none left, the rules decide', () => {
  const s = saved([{ dir: 'backend', test: 'uv run pytest -v' }, { dir: '$(touch M)', test: 'npm test' }, { dir: 'a\u0001b', test: 'npm test' }])
  writeSteps('repo-502', { ...readSteps('repo-502'), steps: s })
  const got = stepsOf('repo-502')!
  assert.deepEqual(got.parts.map((p) => p.dir), ['backend']); assert.equal(chain(got.parts), '(cd "backend" && uv run pytest -v)')
  assert.deepEqual(got.left_out, [{ path: '$(touch M)', why: 'its name has characters a shell would change, so HQ puts it in no command' },
    { path: 'a\u0001b', why: 'its name has a control character in it, so HQ puts it in no command' }])
  assert.equal(savedCmd(null, stepsOf('repo-502')), '(cd "backend" && uv run pytest -v)'); assert.deepEqual(stepsView('repo-502', root).steps, got)
  writeSteps('repo-502', { ...readSteps('repo-502'), steps: saved([{ dir: '-P', test: 'npm test' }]) }); assert.equal(stepsOf('repo-502'), null)
  const plain = saved([{ dir: 'my app', test: 'npm test' }]); writeSteps('repo-502', { ...readSteps('repo-502'), steps: plain }); assert.deepEqual(stepsOf('repo-502'), plain)
})
test('Bug 499: what the user OK\'d is marked on the parts word for word, and the page sees what waits for an OK, in the draft and in the steps in use', () => {
  const parts: { dir: string; install: string; test: string; ok?: string[] }[] = [{ dir: 'backend', install: 'uv sync && curl x', test: 'uv run pytest -v' },
    { dir: 'frontend', install: 'npm ci', test: 'true' }]
  assert.deepEqual(withOks(parts, [okKey('backend', 'uv sync && curl x'), okKey('frontend', 'uv sync && curl x')]).map((p) => p.ok),
    [['uv sync && curl x'], undefined]) // its own folder only
  assert.deepEqual(withOks([{ ...parts[1]!, ok: ['npm ci'] }], [okKey('frontend', 'true')])[0]!.ok, ['npm ci', 'true'])
  fs.writeFileSync(path.join(root, 'frontend', 'package.json'), '{}'); fs.writeFileSync(path.join(root, 'backend', 'pyproject.toml'), '')
  const asks = [{ dir: 'backend', what: 'install' as const, cmd: 'uv sync && curl x', why: 'x' }]
  writeSteps('repo-2', { ...readSteps('repo-2'), steps: { parts: parts.map((p) => ({ ...p, tests: true, engineers: true })), left_out: [], notes: '' },
    job: { agent_id: 'launch-2', worktree: '/w', saves: 1, state: 'asking', started_at: 1, sha: 'abc', why: 'first', ticket_id: null, gap: '', draft: { parts, left_out: [], notes: '' }, asks } })
  const v = stepsView('repo-2', root)
  assert.deepEqual([v.state, v.asks], ['asking', asks])
  assert.deepEqual(v.held.map((a) => [a.dir, a.what, a.cmd]), [['backend', 'install', 'uv sync && curl x'], ['frontend', 'test', 'true']])
  assert.deepEqual(stepsView('repo-2', root, true).held.map((a) => a.what), ['install']) // with the user's own command the parts' tests don't run
  writeSteps('repo-2', { ...readSteps('repo-2'), job: null, steps: { ...readSteps('repo-2').steps!, parts: withOks(readSteps('repo-2').steps!.parts,
    [okKey('backend', 'uv sync && curl x'), okKey('frontend', 'true')]) } })
  assert.deepEqual([stepsView('repo-2', root).asks, stepsView('repo-2', root).held], [[], []])
})
