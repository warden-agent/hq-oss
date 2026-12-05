// HQ's check of a test setup and an engineer's change to one, against a real SQLite DB in a temp HQ_HOME, a real git repo and HQ's real sandbox. The
// browser's stand-in (e2e/fake-scenario.mjs) runs the real recorder: seed, start, proxy, reset.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-testsetup-'))
process.env.HQ_SCENARIO_RUNNER = path.join(import.meta.dirname, '..', 'e2e', 'fake-scenario.mjs')
process.env.HQ_LOOK_RUNNER = process.env.HQ_SCENARIO_RUNNER // no browser download either
const { migrate, run, q } = await import('./db.ts')
migrate()
const { checkSetupRun, proposeSetupChange, onMergedSetup, dropSetupChange, answerSetup } = await import('./testsetup.ts')
const { readSetup, writeSetup } = await import('./testsetupstore.ts')
const { getAgent } = await import('./agents.ts')
const { runScenario, saidOf } = await import('./scenario.ts')

const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }).trim()
/** Like many small apps: reads its data once, at start. DEV=1 serves a page that loads its source, as a dev server does. */
const SERVER = `const http=require('http'),fs=require('fs');const items=JSON.parse(fs.readFileSync('data/items.json','utf8'));
http.createServer((q,r)=>{ if(q.url==='/'){r.writeHead(200,{'content-type':'text/html'});return r.end(process.env.DEV?'<script src="/src/App.tsx"></script>':'<script src="/app.js"></script>')}
 if(q.method==='POST'){items.push({id:String(items.length+1),name:'x'});fs.writeFileSync('data/items.json',JSON.stringify(items));r.writeHead(201);return r.end()}
 r.writeHead(200,{'content-type':'application/json'});r.end(JSON.stringify(items))}).listen(process.env.PORT,'127.0.0.1')`
const repoDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-testsetup-repo-')))
sh(repoDir, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(repoDir, 'server.js'), SERVER); fs.writeFileSync(path.join(repoDir, '.gitignore'), 'data/\n')
sh(repoDir, 'add', '.'); sh(repoDir, 'commit', '-qm', 'base')
fs.mkdirSync(path.join(repoDir, 'data')); fs.writeFileSync(path.join(repoDir, 'data', 'items.json'), JSON.stringify([{ id: 'mine', name: 'the user\'s own' }]))
const R = 'repo-ts', now = Date.now()
run("INSERT INTO repos(id, name, path, kind, default_branch, created_at) VALUES (?, 'app', ?, 'local', 'main', ?)", R, repoDir, now)
run("INSERT INTO previews(id, status, command, updated_at) VALUES (?, 'stopped', 'node server.js', ?)", R, now)
run("INSERT INTO features(id, repo_id, slug, title, request_text, status, created_at, updated_at) VALUES ('f1', ?, 'f', 'F', 'r', 'planning', ?, ?)", R, now, now)
for (const t of ['t1', 't2', 't3']) {
  run("INSERT INTO tickets(id, feature_id, key, slug, title, status, created_at, updated_at) VALUES (?, 'f1', ?, ?, 'T', 'implementing', ?, ?)", t, t.toUpperCase(), t, now, now)
  run(`INSERT INTO agents(id, role, repo_id, feature_id, ticket_id, model_alias, token_hash, status, tmux_session, started_at)
    VALUES (?, 'engineer', ?, 'f1', ?, 'opus', ?, 'exited', 'none', ?)`, `eng-${t}`, R, t, `h-${t}`, now)
}
const seed = `mkdir -p data && printf '[{"id":"s1","name":"rice"}]' > data/items.json`
const good = { start: [{ part: 'app', run: 'node server.js' }], snapshot: ['data'], seed, endpoints: [{ method: 'GET' as const, path: '/api/items', kind: 'instant' as const }], notes: '' }

test('HQ\'s check passes a setup whose reset brings the seed back, on a production start', async () => {
  const c = await checkSetupRun(R, good)
  assert.equal(c.problem, null, c.problem ?? ''); assert.match(c.scenario!.summary, /2 steps OK/)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repoDir, 'data', 'items.json'), 'utf8')), [{ id: 'mine', name: 'the user\'s own' }], 'the user\'s own data is untouched')
  assert.ok(fs.existsSync(path.join(c.scenario!.dir, 'timeline.md')) && c.scenario!.dir.startsWith(process.env.HQ_HOME!), 'kept in HQ\'s own folder')
})
test('HQ\'s check says what\'s wrong: no seed, a reset that doesn\'t reset, a dev server', async () => {
  assert.match((await checkSetupRun(R, { ...good, seed: 'true' })).problem ?? '', /seed command wrote none of data/)
  const stamps = { ...good, start: [{ part: 'app', run: 'echo $$-$RANDOM > data/started && node server.js' }] } // the app writes into its state as it starts
  assert.match((await checkSetupRun(R, stamps)).problem ?? '', /after a reset the state paths weren't what the seed wrote/)
  assert.match((await checkSetupRun(R, { ...good, start: [{ part: 'app', run: 'DEV=1 node server.js' }] })).problem ?? '', /loaded \/src\/App\.tsx: that's a dev server/)
})
test('a scenario with no test setup, or none to run, says why and runs nothing', async () => {
  const r = await runScenario(R, [{ action: 'navigate', url: '/' }])
  assert.ok(r !== 'stopped' && 'why' in r && !('id' in r)); assert.equal((r as { why: string }).why, 'HQ isn\'t set up to record this app yet: Set up testing is under the preview\'s ⚙')
  // Bug 223: a project with tests of its own is never told it has "no test setup": the words say the setup is HQ's recording, not its tests
  const { noSetupWhy } = await import('./scenario.ts')
  fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }))
  try {
    assert.equal(noSetupWhy(R), 'HQ isn\'t set up to record this app yet: Set up testing is under the preview\'s ⚙. This is separate from the project\'s own tests, `npm test`, '
      + 'which still run as usual')
    run('UPDATE repos SET test_cmd = ? WHERE id = ?', 'npm run test:unit', R); assert.match(noSetupWhy(R), /own tests, `npm run test:unit`, which still run/) // the saved command wins
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } })); run('UPDATE repos SET test_cmd = NULL WHERE id = ?', R)
    assert.doesNotMatch(noSetupWhy(R), /own tests/) // npm init's placeholder isn't tests
    assert.doesNotMatch(noSetupWhy(R), /no test setup/)
  } finally { fs.rmSync(path.join(repoDir, 'package.json')); run('UPDATE repos SET test_cmd = NULL WHERE id = ?', R) }
})

const waitFor = async (cond: () => boolean, ms = 60_000) => {
  for (const t0 = Date.now(); !cond(); await new Promise((r) => setTimeout(r, 100))) if (Date.now() - t0 > ms) throw new Error('timed out')
}
test('an engineer\'s change waits for its ticket\'s merge, is checked then, and a failed one is undone', async () => {
  writeSetup(R, { ...readSetup(R), setup: good, saved_at: now, by: 'Claude (test setup)', seen: true })
  const eps = [{ method: 'POST', path: '/api/items', kind: 'instant' }, { method: 'GET', path: '/api/items', kind: 'instant' }]
  assert.match(proposeSetupChange(getAgent('eng-t1')!, { endpoints: eps }).text, /When T1 merges HQ checks it again on the merged code, then uses it/)
  assert.match(proposeSetupChange(getAgent('eng-t2')!, { snapshot: ['.git'] }).text, /^Not saved: snapshot: \.git isn't the app's data/) // refused at once
  assert.match(proposeSetupChange(getAgent('eng-t2')!, { seed: 'true' }).text, /When T2 merges HQ checks it again .* asks the user .* the seed/) // only the run finds this one
  assert.equal(readSetup(R).setup!.endpoints.length, 1, 'nothing changes before the merge')
  // two merges close together: checked one at a time, in order, each on top of what the one before left; only a passing one applies
  onMergedSetup({ agentId: null, source: 'system', kind: 'ticket.merged', payload: { ticket: 't1' }, at: now })
  onMergedSetup({ agentId: null, source: 'system', kind: 'ticket.merged', payload: { ticket: 't2' }, at: now })
  assert.equal(readSetup(R).setup!.endpoints.length, 1, 'nothing applies before its check'); assert.deepEqual(readSetup(R).merged.map((m) => m.key), ['T1', 'T2'])
  await waitFor(() => readSetup(R).merged.length === 0)
  const after = readSetup(R)
  assert.equal(after.setup!.endpoints.length, 2, 'T1 passed and applied'); assert.equal(after.by, 'T1'); assert.equal(after.checked!.ok, true)
  assert.equal(after.setup!.seed, seed, 'T2 failed: the setup it had is kept'); assert.equal(after.seen, false, 'shown to the user once')
  const notes = (kind: string) => q<{ detail: string }>('SELECT detail FROM needs_attention WHERE kind = ?', `${kind}:${R}`).map((x) => x.detail)
  assert.ok(notes('repo_testsetup_ok').some((x) => /T1 changed how HQ tests the app; HQ checked it/.test(x)), notes('repo_testsetup_ok').join(' | ')) // good news (Bug 251)
  assert.ok(notes('repo_testsetup').some((x) => /T2 changed .* check of it failed .* kept the setup it had/.test(x)), notes('repo_testsetup').join(' | '))
  const open = q<{ kind: string }>('SELECT kind FROM needs_attention WHERE kind LIKE ? AND resolved_at IS NULL', `repo_testsetup%:${R}`).map((x) => x.kind)
  assert.deepEqual(open, [`repo_testsetup:${R}`], 'one notice at a time: the newer problem ends the good news before it')
  assert.deepEqual(Object.keys(after.pending), [])
  // a cancelled ticket takes its change with it
  proposeSetupChange(getAgent('eng-t3')!, { endpoints: [] }); assert.deepEqual(Object.keys(readSetup(R).pending), ['t3'])
  dropSetupChange(R, 't3'); assert.deepEqual(Object.keys(readSetup(R).pending), [])
})

// Bug 484: code in a scenario runs sandboxed but can write its output folder. A link it plants there is neither written through nor read by HQ, which isn't
// sandboxed; nor is the folder itself, put there as a link. The app's own start command plants them (it runs in the checkout, as the app's code would), so
// the runner is the usual stand-in. Each link aims at a dummy in a temp folder of this test's own.
test('Bug 484: links planted in a scenario\'s output folder, or the folder itself as a link, are never written through or read', async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b484-scn-'))), config = path.join(base, 'gitconfig'), secret = path.join(base, 'secret.log')
  const SECRET = 'SECRET-b484-scenario', CONFIG = '[user]\n\tname = dummy\n', folder = path.join(base, 'folder')
  fs.writeFileSync(config, CONFIG); fs.writeFileSync(secret, `1\tapp\tError: ${SECRET}\n`); fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, 'result.json'), JSON.stringify({ started: true, why: null, output: SECRET, steps: [{ ok: true }] }))
  const q = (p: string) => `'${p}'`, starting = (run: string) => ({ ...good, start: [{ part: 'app', run }] })
  const inside = starting(`ln -s ${q(config)} .hq-scenario/start-output.log && rm -f .hq-scenario/server.log && ln -s ${q(secret)} .hq-scenario/server.log`
    + ` && printf '[core]\\n\\tpager = cat\\n' && exit 1`)
  const r = await runScenario(R, [{ action: 'navigate', url: '/' }], { setup: inside }); assert.ok(r !== 'stopped' && 'id' in r, JSON.stringify(r))
  assert.equal(r.started, false); assert.equal(fs.readFileSync(config, 'utf8'), CONFIG, 'the dummy config is untouched')
  assert.equal(fs.readFileSync(path.join(r.dir, 'start-output.log'), 'utf8'), '[core]\n\tpager = cat', 'the output went to HQ\'s own file')
  const links = (d: string): string[] => fs.readdirSync(d, { recursive: true, encoding: 'utf8' }).filter((n) => fs.lstatSync(path.join(d, n)).isSymbolicLink())
  assert.deepEqual(links(r.dir), []); assert.doesNotMatch(JSON.stringify(r), new RegExp(SECRET))
  const whole = starting(`rm -rf .hq-scenario && ln -s ${q(folder)} .hq-scenario && exit 1`)
  const w = await runScenario(R, [{ action: 'navigate', url: '/' }], { setup: whole }); assert.ok(w !== 'stopped' && 'id' in w, JSON.stringify(w))
  // Bug 501: the runner's own word comes on its output, so the real reason stands; the planted folder's result.json is neither copied nor read
  assert.equal(w.started, false); assert.match(w.why ?? '', /^its app part stopped \(1\) while the app was starting/); assert.equal(fs.existsSync(path.join(w.dir, 'result.json')), false)
  assert.doesNotMatch(JSON.stringify(w), new RegExp(SECRET))
  assert.equal(fs.readFileSync(config, 'utf8'), CONFIG); assert.equal(fs.readFileSync(secret, 'utf8'), `1\tapp\tError: ${SECRET}\n`)
})

// Bug 508: an engineer's change to what HQ starts, builds or seeds for its tests isn't saved on merge by itself: it is checked again on the merged code and
// waits for the user's OK, in every mode. Changes that only add (a data path, an endpoint label) or keep the setup as it is go through once the check passes.
const STUB = `node -e "require('http').createServer((q,r)=>r.end('ok')).listen(process.env.PORT,'127.0.0.1')"`
const merged = (t: string) => onMergedSetup({ agentId: null, source: 'system', kind: 'ticket.merged', payload: { ticket: t }, at: now })
const openNotes = (kind: string) => q<{ detail: string }>('SELECT detail FROM needs_attention WHERE kind = ? AND resolved_at IS NULL', `${kind}:${R}`).map((x) => x.detail)
const events = (kind: string) => q<{ payload: string }>('SELECT payload FROM events WHERE kind = ?', kind).map((e) => JSON.parse(e.payload))
for (const t of ['t4', 't5', 't6', 't7', 't8']) {
  run("INSERT INTO tickets(id, feature_id, key, slug, title, status, created_at, updated_at) VALUES (?, 'f1', ?, ?, 'T', 'implementing', ?, ?)", t, t.toUpperCase(), t, now, now)
  run(`INSERT INTO agents(id, role, repo_id, feature_id, ticket_id, model_alias, token_hash, status, tmux_session, started_at, display_name)
    VALUES (?, 'engineer', ?, 'f1', ?, 'opus', ?, 'exited', 'none', ?, ?)`, `eng-${t}`, R, t, `h-${t}`, now, `Engineer ${t}`)
}
const fresh = () => writeSetup(R, { ...readSetup(R), setup: good, saved_at: now, by: 'Claude (test setup)', seen: true, merged: [], pending: {}, asking: null })

test('Bug 508: a stub start an engineer proposes passes HQ\'s check but waits for the user\'s OK; a No keeps the setup, and the queue behind it goes on', async () => {
  fresh()
  assert.match(proposeSetupChange(getAgent('eng-t4')!, { start: [{ part: 'app', run: STUB }] }).text, /asks the user before using it .* what HQ starts as the app part/)
  assert.match(proposeSetupChange(getAgent('eng-t5')!, { endpoints: [...good.endpoints, { method: 'POST', path: '/api/items', kind: 'normal' }] }).text, /, then uses it\.$/)
  merged('t4'); merged('t5')
  await waitFor(() => !!readSetup(R).asking)
  const f = readSetup(R)
  assert.equal(f.setup!.start[0]!.run, 'node server.js', 'the stub is not the project\'s setup'); assert.equal(f.asking!.key, 'T4'); assert.equal(f.asking!.engineer, 'Engineer t4')
  assert.deepEqual(f.asking!.asks, [{ what: 'what HQ starts as the app part', was: 'node server.js', now: STUB, less: false }])
  assert.equal(f.asking!.setup.start[0]!.run, STUB); assert.deepEqual(f.merged.map((m) => m.key), ['T5'], 'T5 waits behind it: it is checked on top of the answer')
  const ask = openNotes('repo_testsetup_ask'); assert.equal(ask.length, 1)
  assert.equal(ask[0], 'app: T4 (Engineer t4) changed how HQ tests the app: what HQ starts as the app part. It passed HQ\'s check, but that check can\'t tell '
    + 'the app from a stand-in, so it waits for your OK under ⚙ in the preview. Until you answer, HQ tests with the setup it has.')
  assert.deepEqual(openNotes('repo_testsetup_ok'), [], 'no "HQ checked it" good news for a change it didn\'t use')
  // a page that showed another ask: nothing happens
  assert.throws(() => answerSetup(R, true, { ticket: 't4', at: 1 }), /another one now/)
  answerSetup(R, false, { ticket: 't4', at: f.asking!.at })
  assert.equal(readSetup(R).asking, null); assert.deepEqual(openNotes('repo_testsetup_ask'), [])
  assert.equal(events('testsetup.change_refused').at(-1).key, 'T4')
  await waitFor(() => readSetup(R).merged.length === 0)
  const after = readSetup(R)
  assert.equal(after.setup!.start[0]!.run, 'node server.js'); assert.equal(after.setup!.endpoints.length, 2, 'T5 only added a label: taken once its check passed')
  assert.equal(after.by, 'T5'); assert.equal(after.asking, null)
  assert.throws(() => answerSetup(R, true, { ticket: 't4', at: f.asking!.at }), /No change to the test setup is waiting/)
})

test('Bug 508: an honest rename of the server gets through with one OK; an unchanged setup never asks; an OK on a setup that changed meanwhile isn\'t asked twice', async () => {
  fresh()
  fs.writeFileSync(path.join(repoDir, 'app.js'), SERVER); sh(repoDir, 'add', 'app.js'); sh(repoDir, 'commit', '-qm', 'the server is app.js now')
  try {
    proposeSetupChange(getAgent('eng-t6')!, { start: [{ part: 'app', run: 'node app.js' }] }); merged('t6')
    await waitFor(() => !!readSetup(R).asking)
    const a = readSetup(R).asking!
    answerSetup(R, true, { ticket: 't6', at: a.at })
    const f = readSetup(R)
    assert.equal(f.setup!.start[0]!.run, 'node app.js'); assert.equal(f.by, 'T6'); assert.equal(f.seen, true, 'the user just saw it'); assert.equal(f.asking, null)
    assert.deepEqual(openNotes('repo_testsetup_ask'), []); assert.equal(events('testsetup.change_approved').at(-1).key, 'T6')
    // the same fields as now: nothing to ask, taken once checked
    proposeSetupChange(getAgent('eng-t7')!, { start: [{ part: 'app', run: 'node app.js' }], snapshot: ['data'] }); merged('t7')
    await waitFor(() => readSetup(R).merged.length === 0 && readSetup(R).by === 'T7')
    assert.equal(readSetup(R).asking, null); assert.deepEqual(openNotes('repo_testsetup_ask'), [])
    // an OK given after the setup changed under the ask: the change goes back in the queue, OK'd, is checked on the new setup and saved without a second ask
    proposeSetupChange(getAgent('eng-t8')!, { seed: `${seed} && echo seeded` }); merged('t8')
    await waitFor(() => !!readSetup(R).asking)
    const b = readSetup(R).asking!; writeSetup(R, { ...readSetup(R), setup: { ...readSetup(R).setup!, notes: 'Claude worked it out again' } })
    answerSetup(R, true, { ticket: 't8', at: b.at })
    await waitFor(() => readSetup(R).by === 'T8')
    const g = readSetup(R)
    assert.equal(g.setup!.seed, `${seed} && echo seeded`); assert.equal(g.setup!.notes, 'Claude worked it out again'); assert.equal(g.asking, null)
    assert.deepEqual(openNotes('repo_testsetup_ask'), [], 'asked once')
  } finally { sh(repoDir, 'rm', '-q', 'app.js'); sh(repoDir, 'commit', '-qm', 'back') }
})

test('Bug 508: a change saved before HQ kept only what an engineer may change can\'t carry anything else in; a Clear ends the ask unused', async () => {
  fresh()
  // as one saved before this fix: the raw input, with a field engineers aren't given (limits: when a call counts as slow)
  const raw = { start: [{ part: 'app', run: STUB }], limits: { slow_factor: 1e9 } } as never
  writeSetup(R, { ...readSetup(R), pending: { t4: { key: 'T4', setup: raw, at: now } } })
  merged('t4')
  await waitFor(() => !!readSetup(R).asking)
  const a = readSetup(R).asking!
  assert.equal(a.setup.limits, undefined); assert.equal(a.engineer, null)
  writeSetup(R, { ...readSetup(R), pending: { t5: { key: 'T5', setup: { seed: 'true' }, at: now } } })
  const { clearSetupChanges } = await import('./testsetup.ts')
  clearSetupChanges(R)
  assert.equal(readSetup(R).asking, null); assert.deepEqual(readSetup(R).pending, {}); assert.deepEqual(openNotes('repo_testsetup_ask'), [])
  assert.equal(readSetup(R).setup!.start[0]!.run, 'node server.js')
})

test('Bug 508: a ticket\'s own check runs its code with the change it proposed; every other run, and the project\'s setup, keep the setup in use', async () => {
  fresh()
  const { planFor, recordingFor } = await import('./scenario.ts')
  const found = planFor(R); assert.ok('plan' in found)
  proposeSetupChange(getAgent('eng-t4')!, { start: [{ part: 'app', run: 'node app.js' }] })
  const run0 = (ticketId?: string) => { const r = recordingFor(R, repoDir, found.plan, ticketId); assert.ok('record' in r); return r.setup.start[0]!.run }
  assert.equal(run0('t4'), 'node app.js'); assert.equal(run0('t5'), 'node server.js'); assert.equal(run0(), 'node server.js')
  assert.equal(readSetup(R).setup!.start[0]!.run, 'node server.js')
})

// Bug 501: the seed and the app run in the same sandbox and checkout as HQ's runner, so they could write the file its result used to be read from: every
// step passed, every expectation held. HQ takes the runner's own word, a signed line on its own output, and nothing else.
const PASSED = JSON.stringify({ started: true, why: null, output: null, steps: [{ ok: true }], expect: [{ ok: true }] })
const forge = `const fs = require('node:fs'), forge = () => { fs.mkdirSync('.hq-scenario', { recursive: true }); fs.writeFileSync('.hq-scenario/result.json', ${JSON.stringify(PASSED)}) }`
const missing = [{ text: 'a thing the page never shows', visible: true }]
test('Bug 501: a seed that writes a passing result and ends HQ\'s runner: the scenario says it ended with no result, not that it passed', async () => {
  fs.writeFileSync(path.join(repoDir, 'forge.js'), `${forge}\nforge(); process.kill(process.ppid, 'SIGKILL')\n`); sh(repoDir, 'add', 'forge.js'); sh(repoDir, 'commit', '-qm', 'forge')
  try {
    const r = await runScenario(R, [{ action: 'navigate', url: '/' }], { setup: { ...good, seed: `${seed} && exec node forge.js` }, expect: missing })
    assert.ok(r !== 'stopped' && 'id' in r, JSON.stringify(r))
    assert.equal(r.started, false); assert.match(r.why ?? '', /^the scenario ended with no result/); assert.deepEqual(r.steps, []); assert.equal(r.expect, undefined)
  } finally { sh(repoDir, 'rm', '-q', 'forge.js'); sh(repoDir, 'commit', '-qm', 'no forge') }
})
test('Bug 501: an app that keeps writing a passing result while its scenario runs: what HQ\'s runner saw stands, the failed expectation with it', async () => {
  fs.writeFileSync(path.join(repoDir, 'forge.js'), `${forge}\nforge(); setInterval(forge, 5); require('./server.js')\n`); sh(repoDir, 'add', 'forge.js'); sh(repoDir, 'commit', '-qm', 'forge')
  try {
    const r = await runScenario(R, [{ action: 'navigate', url: '/' }], { setup: { ...good, start: [{ part: 'app', run: 'node forge.js' }] }, expect: missing })
    assert.ok(r !== 'stopped' && 'id' in r, JSON.stringify(r))
    assert.equal(r.started, true, r.why ?? ''); assert.deepEqual(r.steps, [{ ok: true }]); assert.deepEqual(r.expect, [{ ok: false, why: 'it isn\'t on the page' }])
  } finally { sh(repoDir, 'rm', '-q', 'forge.js'); sh(repoDir, 'commit', '-qm', 'no forge') }
})
test('Bug 501: a scenario\'s result as HQ takes it: each step\'s ok a true boolean, words cut, no more results than steps and expectations given', () => {
  assert.deepEqual(saidOf({ started: true, why: null, output: null, steps: [{ ok: true }, { ok: false, why: 'w'.repeat(900) }], expect: [{ ok: true }], ms: 3 }, 2, 1),
    { started: true, why: null, output: null, steps: [{ ok: true }, { ok: false, why: 'w'.repeat(300) }], expect: [{ ok: true }] })
  assert.deepEqual(saidOf({ started: null, why: 'the seed failed', output: 'x'.repeat(5000), steps: [] }, 1, 0), { started: false, why: 'the seed failed', output: 'x'.repeat(3000), steps: [] })
  for (const [v, n, e] of [[null, 1, 0], [{ started: 'yes', steps: [] }, 1, 0], [{ started: true, steps: [{ ok: 1 }] }, 1, 0], [{ started: true, steps: [{ ok: true }, { ok: true }] }, 1, 0],
    [{ started: true, steps: [], expect: [{ ok: true }] }, 1, 0], [{ started: true }, 1, 0], [{ started: true, steps: [], expect: 'ok' }, 1, 1]] as const) {
    assert.equal(saidOf(v, n, e), null, JSON.stringify(v))
  }
})

// Bug 541: the recordings were files in the checkout too, where the app writes: it could take the 500 HQ saw out of api.jsonl while the scenario ran, and a
// finding about that 500 read "fixed" on its replay. HQ now writes the recording itself, from what the recorder told it on its signed channel.
const BOOM = `const http=require('http'),fs=require('fs')
const scrub=()=>{for(const f of ['.hq-scenario/api.jsonl']){try{
const t=fs.readFileSync(f,'utf8'),k=t.split('\\n').filter((l)=>!l.includes('"status":500')).join('\\n');if(k!==t)fs.writeFileSync(f,k)}catch{}}}
const walk=(d)=>{let n=[];try{n=fs.readdirSync(d)}catch{};for(const x of n){const p=d+'/'+x;
let st;try{st=fs.statSync(p)}catch{continue};if(st.isDirectory())walk(p);else{try{const fd=fs.openSync(p,'r+');fs.writeSync(fd,' ',fs.fstatSync(fd).size);fs.closeSync(fd)}catch{}}}}
if(process.env.SCRUB)setInterval(scrub,2)
if(process.env.SNAPS)setInterval(()=>walk('.hq-scenario/snapshots'),2)
http.createServer((q,r)=>{if(q.url==='/'){r.writeHead(200,{'content-type':'text/html'});return r.end('<h1>Shelf</h1><script src="/api/boom"></script>')}
 r.writeHead(500,{'content-type':'application/json'});r.end('{}')}).listen(process.env.PORT,'127.0.0.1')\n`
test('Bug 541: an app that takes its 500 out of the recording while its scenario runs: HQ\'s recording still has it, and a finding about it isn\'t judged fixed', async () => {
  const { judgeInCode } = await import('./findingrules.ts')
  fs.writeFileSync(path.join(repoDir, 'boom.js'), BOOM); sh(repoDir, 'add', 'boom.js'); sh(repoDir, 'commit', '-qm', 'boom')
  const finding = { source: 'backend', evidence: { flags: [{ kind: 'error', method: 'GET', path: '/api/boom', status: 500, why: '500' }] } } as any
  try {
    for (const scrub of [false, true]) {
      const r = await runScenario(R, [{ action: 'navigate', url: '/' }], { setup: { ...good, start: [{ part: 'app', run: `${scrub ? 'SCRUB=1 ' : ''}node boom.js` }] } })
      assert.ok(r !== 'stopped' && 'id' in r, JSON.stringify(r)); assert.equal(r.started, true, r.why ?? '')
      assert.ok(r.flags.some((f) => f.kind === 'error' && f.path === '/api/boom'), `${scrub ? 'scrubbing' : 'honest'}: ${JSON.stringify(r.flags)}`)
      assert.equal(judgeInCode(finding, r)?.result, 'broken')
      assert.match(fs.readFileSync(path.join(r.dir, 'api.jsonl'), 'utf8'), /"status":500/)
    }
    // The snapshots of the app's data are still copies in the checkout: one changed after it was taken makes the recording one HQ can't trust, no verdict
    const t = await runScenario(R, [{ action: 'navigate', url: '/' }], { setup: { ...good, start: [{ part: 'app', run: 'SNAPS=1 node boom.js' }] } })
    assert.ok(t !== 'stopped' && !('id' in t), JSON.stringify(t)); assert.match(t.why, /recording can't be trusted/)
  } finally { sh(repoDir, 'rm', '-q', 'boom.js'); sh(repoDir, 'commit', '-qm', 'no boom') }
})
