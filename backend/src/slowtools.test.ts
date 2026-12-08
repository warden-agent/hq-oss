// Bug 584: HQ's ps and lsof calls have a time limit, and what HQ does when one doesn't answer is "couldn't tell", never "nothing there".
// A stand-in ps or lsof that never answers goes first on PATH for one test at a time; the real ones are used everywhere else.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-slowtools-')))
process.env.HQ_HOME = path.join(tmp, 'hq'); process.env.HQ_AGENT_TMP = path.join(tmp, 'a-')
const LIMIT = 400; process.env.HQ_PROCS_LIMIT_MS = String(LIMIT)
const pids = path.join(tmp, 'pids'); fs.mkdirSync(pids)
// HQ's tmux calls go to a stand-in: every agent's pane is a do-nothing program in a process group of its own, as a real pane is. Not this test process:
// under `node --test` its group is the runner's, shared with the other test files, whose detached children would read as the pane's runs
const pane = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' }); pane.unref()
const tmuxBin = path.join(tmp, 'tmuxbin'); fs.mkdirSync(tmuxBin)
fs.writeFileSync(path.join(tmuxBin, 'tmux'), `#!/bin/sh\n[ "$1" = -S ] || exit 9\nshift 2\n[ "$1" = display-message ] && echo ${pane.pid}\nexit 0\n`, { mode: 0o755 })
const realPath = `${tmuxBin}:${process.env.PATH}`; process.env.PATH = realPath
const { migrate, run, q } = await import('./db.ts'); migrate()
const { CantTell, allProcs, endMarked, groupPids, killUnder, listenersUnder, pgidOf, portHolder, portHolders, runTool, sweepMarked } = await import('./procs.ts')
const { claudeRunning } = await import('./worktrees.ts')
const { addRun, hasRuns, lookAtRuns, ps, runsOf } = await import('./bgruns.ts')
const { stopLeftovers } = await import('./leftovers.ts')
const { heldBy } = await import('./testports.ts')
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
process.on('exit', () => {
  try { process.kill(pane.pid!, 'SIGKILL') } catch { /* gone */ }
  for (const f of fs.readdirSync(pids)) { try { process.kill(Number(f), 'SIGKILL') } catch { /* gone */ } }
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** For this test only: `tools` never answer (each run's pid is kept, to be stopped by it). `held`: the program exits at once but leaves a child holding
 *  its output open, which keeps an execFile with no time limit waiting. */
function slow(t: TestContext, tools: string[], how: 'hang' | 'held' = 'hang'): void {
  const bin = fs.mkdtempSync(path.join(tmp, 'bin-'))
  const body = how === 'hang' ? `echo $$ > "${pids}/$$"\nexec sleep 60\n` : `sleep 60 &\necho $! > "${pids}/$!"\necho partial\nexit 0\n`
  for (const tool of tools) fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\n${body}`, { mode: 0o755 })
  process.env.PATH = `${bin}:${realPath}`; t.after(() => { process.env.PATH = realPath })
}
/** How long `p` took, and what it gave or threw. */
async function timed<T>(p: Promise<T>): Promise<{ ms: number; value?: T; error?: unknown }> {
  const t0 = Date.now()
  try { const value = await p; return { ms: Date.now() - t0, value } } catch (error) { return { ms: Date.now() - t0, error } }
}
const inTime = (ms: number) => assert.ok(ms < LIMIT + 3000, `answered after ${ms} ms, limit ${LIMIT}`)
const cantTell = (r: { error?: unknown }, tool: string) => {
  assert.ok(r.error instanceof CantTell, `${tool}: CantTell, not ${String(r.error)}`)
  assert.match((r.error as Error).message, new RegExp(`^HQ couldn't check which programs are running: \`${tool}\` didn't answer within 400 ms\\. Try again\\.$`))
}

test('runTool: a ps or lsof that never answers is given up on at the limit, with no output; one that answers is read as before', async (t) => {
  slow(t, ['lsof'])
  const r = await timed(runTool('lsof', ['-nP', '-iTCP:1']))
  inTime(r.ms); assert.ok(r.ms >= LIMIT - 50, `not before the limit: ${r.ms} ms`)
  assert.deepEqual(r.value, { ok: false, out: '', missing: false, cant: "didn't answer within 400 ms" })
  const own = await runTool('ps', ['-o', 'pid=', '-p', String(process.pid)]) // not stood in for: the real ps
  assert.equal(own.cant, null); assert.equal(own.ok, true); assert.equal(Number(own.out.trim()), process.pid)
  const gone = await runTool('ps', ['-o', 'pid=', '-p', '999999']) // ps exits 1 when the pid is gone: an answer, not "couldn't tell"
  assert.equal(gone.cant, null); assert.equal(gone.ok, false)
  const none = await runTool('no-such-tool-584', [])
  assert.equal(none.missing, true); assert.equal(none.cant, null)
})

test('runTool: a program that ends but leaves a child holding its output open is given up on at the limit too', async (t) => {
  slow(t, ['lsof'], 'held')
  const r = await timed(runTool('lsof', []))
  inTime(r.ms); assert.equal(r.value?.cant, "didn't answer within 400 ms"); assert.equal(r.value?.out, '', 'a cut-off listing is not read')
})

test('portHolders, portHolder, listenersUnder: an lsof that never answers is "couldn\'t tell", never "nobody holds the port"', async (t) => {
  slow(t, ['lsof'])
  for (const p of [portHolders(4999), portHolders(4999, 'listening'), portHolder(4999), listenersUnder(tmp)]) {
    const r = await timed(p as Promise<unknown>); inTime(r.ms); cantTell(r, 'lsof')
  }
  const named = await timed(heldBy(4999, null)) // a test run's busy port: lsof couldn't say who, so "another program" (its words before lsof could)
  inTime(named.ms); assert.deepEqual(named.value, { who: 'another program', fix: 'Stop it, then test again' })
})

test('pgidOf, groupPids, allProcs, bgruns ps: a ps that never answers is "couldn\'t tell", never "the process is gone"', async (t) => {
  slow(t, ['ps'])
  for (const p of [pgidOf(process.pid), groupPids(process.pid), allProcs(), ps()]) { const r = await timed(p as Promise<unknown>); inTime(r.ms); cantTell(r, 'ps') }
})

test('the real ps and lsof still answer: a listener is named, this process has a group (what the time limit must not catch)', async (t) => {
  const k = spawn(process.execPath, ['-e', "const s = require('net').createServer(); s.listen(0, '127.0.0.1', () => console.log(s.address().port))"],
    { stdio: ['ignore', 'pipe', 'ignore'] })
  t.after(() => { try { k.kill('SIGKILL') } catch { /* gone */ } })
  const port = Number(await new Promise<string>((resolve) => k.stdout!.once('data', (d) => resolve(String(d).trim()))))
  assert.deepEqual((await portHolders(port, 'listening')).map((h) => h.pid), [k.pid])
  assert.ok((await pgidOf(process.pid))! > 0); assert.equal(await pgidOf(999999), null, 'a pid that is gone has no group')
  assert.ok((await allProcs()).some((p) => p.pid === process.pid))
})

test('for real: killUnder stops nothing when lsof or ps can\'t tell, and stops the leftover once they can', async (t) => {
  const dir = fs.mkdtempSync(path.join(tmp, 'wt-'))
  const left = spawn('sleep', ['60'], { cwd: dir, detached: true, stdio: 'ignore' })
  t.after(() => { try { process.kill(-left.pid!, 'SIGKILL') } catch { /* gone */ } })
  await t.test('lsof never answers', async (t) => { slow(t, ['lsof']); const r = await timed(killUnder(dir)); inTime(r.ms); cantTell(r, 'lsof') })
  await t.test('ps never answers', async (t) => { slow(t, ['ps']); const r = await timed(killUnder(dir)); inTime(r.ms); cantTell(r, 'ps') })
  assert.ok(alive(left.pid!), 'the leftover is still there: HQ couldn\'t tell it was one')
  for (const end = Date.now() + 10_000; !(await killUnder(dir)).includes(left.pid!);) {
    assert.ok(Date.now() < end, 'killUnder never found the leftover'); await new Promise((r) => setTimeout(r, 50)) // lsof may not show it at once
  }
  for (const end = Date.now() + 5000; alive(left.pid!) && Date.now() < end;) await new Promise((r) => setTimeout(r, 50))
  assert.ok(!alive(left.pid!), 'stopped once ps and lsof answered')
})

test('endMarked and sweepMarked (Bug 547): a ps that never answers ends nothing, and they return', {
  skip: process.platform !== 'darwin' && 'macOS only (they do nothing on Linux)' }, async (t) => {
  slow(t, ['ps'])
  const r = await timed(endMarked('1-0123456789abcdef')); inTime(r.ms); assert.equal(r.value, 0)
  const t0 = Date.now(); assert.equal(sweepMarked(), 0); inTime(Date.now() - t0)
})

test('claudeRunning: a ps that never answers keeps the worktree locked (the session may still run); the real ps tells another program from claude', async (t) => {
  const other = spawn('sleep', ['60'], { stdio: 'ignore' }); t.after(() => { try { other.kill('SIGKILL') } catch { /* gone */ } })
  await t.test('ps never answers', async (t) => { slow(t, ['ps']); const r = await timed(claudeRunning(other.pid!)); inTime(r.ms); assert.equal(r.value, true) })
  assert.equal(await claudeRunning(other.pid!), false, 'with the real ps: sleep is not a claude session')
})

test('lookAtRuns: a ps that never answers is a look that counts for nothing; the real ps still ends a run whose process is gone, on two looks', async (t) => {
  run(`INSERT INTO agents(id, role, model_alias, claude_session_id, tmux_session, cwd, token_hash, status, in_plan_mode, started_at)
    VALUES ('eng-584', 'engineer', 'sonnet', 's', 'hq-eng-584', '/r', 'x', 'idle', 0, ?)`, Date.now())
  addRun('eng-584', { task: 'b584', use: 'u584', command: 'npm test', at: Date.now() })
  const agent = q<Parameters<typeof lookAtRuns>[0]>("SELECT * FROM agents WHERE id = 'eng-584'")[0]!
  await t.test('ps never answers', async (t) => {
    slow(t, ['ps'])
    for (let i = 0; i < 3; i++) { const r = await timed(lookAtRuns(agent)); inTime(r.ms); assert.equal(r.value, null) }
    assert.equal(hasRuns('eng-584'), true, 'three looks that couldn\'t tell: the run is still waited on')
    assert.equal(runsOf('eng-584')[0]!.missed, 0)
  })
  assert.deepEqual(await lookAtRuns(agent), []); assert.equal(hasRuns('eng-584'), true, 'gone on one look: not yet')
  assert.deepEqual(await lookAtRuns(agent), []); assert.equal(hasRuns('eng-584'), false, 'gone on two looks in a row: it ended')
})

test('the leftovers look: a ps or lsof that never answers raises "HQ can\'t look", saying which and why', async (t) => {
  const said = () => q<{ detail: string }>("SELECT detail FROM needs_attention WHERE kind = 'leftovers_cant_check' AND resolved_at IS NULL").map((x) => x.detail)
  for (const tool of ['ps', 'lsof']) {
    await t.test(`${tool} never answers`, async (t) => {
      slow(t, [tool]); const r = await timed(stopLeftovers()); inTime(r.ms)
      assert.deepEqual(r.value, { stopped: [], stuck: [] })
      assert.deepEqual(said(), [`HQ can't look for programs that agents' commands left running: \`${tool}\` didn't answer within 400 ms. It tries again every minute.`])
    })
    await stopLeftovers(); assert.deepEqual(said(), [], 'the real tools answer: the alert clears')
  }
})

test('HQ refusing to start on a taken port: an lsof that never answers is named as the reason HQ can\'t say who holds it', async (t) => {
  slow(t, ['lsof'])
  const code = "import('./ports.ts').then((m) => m.stop([{ name: 'ui', port: 4999, code: 'EADDRINUSE' }]))"
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '-e', code], { cwd: import.meta.dirname, encoding: 'utf8', timeout: 20_000 })
  assert.equal(r.status, 3, r.stderr)
  assert.match(r.stderr, /port 4999 \(the page and its API, HQ_UI_PORT\) is in use by another program \(`lsof` didn't answer within 400 ms, so HQ couldn't say which\)/)
})
