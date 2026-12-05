// Bug 97: HQ knows which Claude Code its agents run, and says so when it isn't the version HQ was checked on, or when a newer one is installed.
// Each "Claude Code" here answers --version itself and is the fake for everything else; an update is what it is on a real machine: the link moves.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { startHq, waitFor, type Hq } from './harness.ts'
import { CHECKED_VERSION, FAR_RELEASES } from '../src/claudeversion.ts'

const FAKE = path.join(import.meta.dirname, 'fake-claude.mjs'), BACKEND = path.resolve(import.meta.dirname, '..')
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-cv-')))
const hqs: Hq[] = []
after(async () => { for (const h of hqs) await h.stop(); fs.rmSync(dir, { recursive: true, force: true }) })
async function start(env: NodeJS.ProcessEnv = {}): Promise<Hq> { const h = await startHq({ env }); hqs.push(h); return h }
let n = 0
/** One Claude Code of `version`. */
function claude(version: string): string {
  const f = path.join(dir, `claude-${version}-${++n}`)
  fs.writeFileSync(f, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version} (Claude Code)"; exit 0; fi\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 }); return f
}
/** The link people run, pointed at one version: an update moves it. */
function point(link: string, to: string): string { fs.rmSync(link, { force: true }); fs.symlinkSync(to, link); return link }
/** Launches an agent (a new project's TPM) and returns it once its session has started. */
async function launch(hq: Hq): Promise<any> {
  const repo = (await hq.api('repos', { path: hq.repo(`v${++n}`) })).json, a = (await hq.api(`repos/${repo.id}/message`, { body: 'hello' })).json.agent
  return waitFor('the TPM', async () => (await hq.state()).agents.find((x: any) => x.id === a.id && x.status === 'working'))
}
const open = async (hq: Hq, kind: string): Promise<any[]> => (await hq.state()).attention.filter((x: any) => x.kind === kind)
const events = async (hq: Hq, kind: string): Promise<any[]> => (await hq.api('events?limit=500')).json.filter((e: any) => e.kind === kind).map((e: any) => ({ ...e, payload: JSON.parse(e.payload) }))
const [MAJOR, MINOR, PATCH] = CHECKED_VERSION.split('.').map(Number) // Bug 523: a few releases on, not far ahead (that is claude_behind's)
const NEWER = `${MAJOR}.${MINOR}.${PATCH! + 1}`, NEWEST = `${MAJOR}.${MINOR}.${PATCH! + 2}`

test('Bug 97: on the version HQ was checked on there is nothing to tell, and the page, the start and each launch say which one runs', async () => {
  const hq = await start()
  assert.deepEqual((await hq.state()).claude, { checked: CHECKED_VERSION, runs: CHECKED_VERSION, installed: null })
  assert.deepEqual((await hq.state()).attention, [])
  const a = await launch(hq)
  assert.equal((await events(hq, 'agent.launched')).find((e) => e.agent_id === a.id).payload.claude, CHECKED_VERSION)
  assert.equal((await events(hq, 'backend.started'))[0].payload.claude.runs, CHECKED_VERSION)
  assert.deepEqual((await hq.state()).attention, [])
})

test('Bug 97: Claude Code updated under HQ: the next launch says so once, a tick stays ticked, and going back clears it', async () => {
  const link = point(path.join(dir, 'claude-agents'), claude(CHECKED_VERSION))
  const hq = await start({ HQ_CLAUDE_BIN: link, HQ_CLAUDE_CHECK_S: '3600' }) // no timer here: the launch is what looks
  await launch(hq); assert.deepEqual(await open(hq, 'claude_unchecked'), [])
  point(link, claude(NEWER))
  const a = await launch(hq), [told] = await open(hq, 'claude_unchecked')
  assert.match(told.detail, new RegExp(`now run Claude Code ${NEWER}, but HQ has only been checked on ${CHECKED_VERSION}`))
  assert.equal((await hq.state()).claude.runs, NEWER)
  assert.equal((await events(hq, 'agent.launched')).find((e) => e.agent_id === a.id).payload.claude, NEWER)
  await launch(hq); assert.equal((await open(hq, 'claude_unchecked')).length, 1) // the same version again: not said twice
  await hq.api(`attention/${told.id}/resolve`, {})
  await launch(hq); assert.deepEqual(await open(hq, 'claude_unchecked'), []) // ticked away: it stays away
  await hq.restart(); await launch(hq); assert.deepEqual(await open(hq, 'claude_unchecked'), []) // also over a restart
  point(link, claude(NEWEST))
  await launch(hq); assert.match((await open(hq, 'claude_unchecked'))[0].detail, new RegExp(NEWEST.replaceAll('.', '\\.'))) // another version is news
  point(link, claude(CHECKED_VERSION))
  await launch(hq); assert.deepEqual(await open(hq, 'claude_unchecked'), []); assert.equal((await hq.state()).claude.runs, CHECKED_VERSION)
})

test("Bug 97: a newer Claude Code installed on this computer is told without any launch, once, and HQ's agents stay where they are", async () => {
  const mine = point(path.join(dir, 'claude-mine'), claude(CHECKED_VERSION))
  const hq = await start({ HQ_INSTALLED_CLAUDE: mine, HQ_CLAUDE_CHECK_S: '1' })
  assert.deepEqual((await hq.state()).claude, { checked: CHECKED_VERSION, runs: CHECKED_VERSION, installed: CHECKED_VERSION }); assert.deepEqual((await hq.state()).attention, [])
  point(mine, claude(NEWER))
  const [told] = await waitFor('the notice', async () => { const o = await open(hq, 'claude_newer'); return o.length ? o : null })
  assert.match(told.detail, new RegExp(`Claude Code ${NEWER} is installed on this computer\\. HQ's agents stay on ${CHECKED_VERSION}`))
  assert.deepEqual((await hq.state()).claude, { checked: CHECKED_VERSION, runs: CHECKED_VERSION, installed: NEWER })
  assert.deepEqual(await open(hq, 'claude_unchecked'), []) // nothing is wrong with what the agents run
  assert.equal((await events(hq, 'agent.launched')).length, 0); const a = await launch(hq)
  assert.equal((await events(hq, 'agent.launched')).find((e) => e.agent_id === a.id).payload.claude, CHECKED_VERSION)
  await hq.api(`attention/${told.id}/resolve`, {})
  point(mine, claude(NEWEST)) // the next update is news again, and the ticked one hasn't come back with it
  const again = await waitFor('the next notice', async () => { const o = await open(hq, 'claude_newer'); return o.length ? o : null })
  assert.equal(again.length, 1); assert.match(again[0].detail, new RegExp(NEWEST.replaceAll('.', '\\.')))
  point(mine, claude(CHECKED_VERSION))
  await waitFor('the notice to go', async () => !(await open(hq, 'claude_newer')).length)
})

test("Bug 523: a Claude Code installed far ahead of HQ's is said more strongly, in the plain notice's place, and goes like it", async () => {
  const far = `${MAJOR}.${MINOR}.${PATCH! + FAR_RELEASES}`
  const mine = point(path.join(dir, 'claude-far'), claude(far))
  const hq = await start({ HQ_INSTALLED_CLAUDE: mine, HQ_CLAUDE_CHECK_S: '1' })
  const [told] = await waitFor('the notice', async () => { const o = await open(hq, 'claude_behind'); return o.length ? o : null })
  assert.match(told.detail, new RegExp(`^Claude Code ${far.replaceAll('.', '\\.')} is installed on this computer, ${FAR_RELEASES} releases after `
    + `${CHECKED_VERSION.replaceAll('.', '\\.')}, the version HQ's agents still run\\. Fixes made in Claude Code since then, security fixes among them, `))
  assert.match(told.detail, new RegExp(`HQ_CLAUDE_VERSION=${far.replaceAll('.', '\\.')}: its agents then run your version`))
  assert.deepEqual(await open(hq, 'claude_newer'), []); assert.deepEqual(await open(hq, 'claude_unchecked'), []) // one notice, and nothing wrong with the agents
  const ag = await launch(hq) // it stops nothing: an agent starts, on the checked version
  assert.equal((await events(hq, 'agent.launched')).find((e) => e.agent_id === ag.id).payload.claude, CHECKED_VERSION)
  point(mine, claude(NEWER)) // the user went back to one just past HQ's: the plain notice takes its place
  await waitFor('the plain notice', async () => (await open(hq, 'claude_newer')).length === 1 && !(await open(hq, 'claude_behind')).length)
  point(mine, claude(CHECKED_VERSION))
  await waitFor('both to go', async () => !(await open(hq, 'claude_newer')).length && !(await open(hq, 'claude_behind')).length)
})

test("Bug 523: HQ sets none of Claude Code's switches for sending less, and hands every agent the ones HQ was started with", async () => {
  const plain = await start({ HQ_CLAUDE_CHECK_S: '3600' }), quiet = await start({ HQ_CLAUDE_CHECK_S: '3600', DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' })
  const script = async (hq: Hq) => { const x = await launch(hq); return fs.readFileSync(path.join(hq.hqHome, 'agents', x.id, 'launch.sh'), 'utf8') }
  const p = await script(plain)
  assert.doesNotMatch(p, /^export (DISABLE_TELEMETRY|CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC|DO_NOT_TRACK|DISABLE_ERROR_REPORTING)=/m)
  assert.match(p, /^export DISABLE_AUTOUPDATER='?1'?$/m)
  // HQ's own settings in launch.sh, so they reach the agent whatever tmux server it runs on (the live HQ's is the user's own, started before HQ)
  const q = await script(quiet)
  assert.match(q, /^export DISABLE_TELEMETRY='?1'?$/m); assert.match(q, /^export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='?1'?$/m)
  assert.doesNotMatch(q, /^export (DO_NOT_TRACK|DISABLE_ERROR_REPORTING)=/m) // only what the user set
})

test("Bug 97: HQ takes its own copy of the checked version from this computer's Claude Code, and its agents run the copy", async () => {
  const mine = point(path.join(dir, 'claude-first'), claude(CHECKED_VERSION))
  const hq = await start({ HQ_CLAUDE_BIN: '', HQ_INSTALLED_CLAUDE: mine })
  const own = path.join(hq.hqHome, 'bin', `claude-${CHECKED_VERSION}`)
  assert.equal(fs.lstatSync(own).isFile(), true)
  assert.deepEqual((await events(hq, 'claude.copied')).map((e) => e.payload), [{ version: CHECKED_VERSION, from: mine, to: own }])
  fs.rmSync(mine) // the user's Claude Code moves on: HQ's copy is its own
  const a = await launch(hq) // Bug 494: through a clean start
  assert.match(fs.readFileSync(path.join(hq.hqHome, 'agents', a.id, 'launch.sh'), 'utf8'), new RegExp(`^exec /usr/bin/env -i .* '?${own.replaceAll('.', '\\.')}'? `, 'm'))
  await hq.restart(); assert.equal((await events(hq, 'claude.copied')).length, 1) // there already: not copied again
  assert.deepEqual(await open(hq, 'claude_unchecked'), [])
})

test("Bug 97: with no copy and no such version on this computer, HQ doesn't start and says what to do", () => {
  const home = fs.mkdtempSync(path.join(dir, 'home-'))
  // Its own home, ports and tmux folder, like every test HQ: if it ever did start, it must not be on the live HQ's
  const base: NodeJS.ProcessEnv = { ...process.env, HOME: home, HQ_HOME: path.join(home, 'hq'), HQ_UI_PORT: '0', HQ_HOOKS_PORT: '0', HQ_MCP_PORT: '0', TMUX_TMPDIR: home,
    HQ_INSTALLED_CLAUDE: '' }
  delete base.TMUX; delete base.TMUX_PANE
  const run = (bin: string) => spawnSync(process.execPath, ['--experimental-strip-types', 'src/index.ts'], { cwd: BACKEND, encoding: 'utf8', timeout: 30_000, env: { ...base, HQ_CLAUDE_BIN: bin } })
  const r = run('')
  assert.equal(r.status, 1, r.stderr)
  assert.match(r.stderr, new RegExp(`its own copy of Claude Code ${CHECKED_VERSION.replaceAll('.', '\\.')}, and this computer doesn't have that version`))
  assert.match(r.stderr, /HQ_CLAUDE_BIN=<path to a claude binary>/)
  assert.doesNotMatch(r.stdout, /HQ backend up/)
  const gone = run(path.join(home, 'no-such-claude')) // a typo in the setting
  assert.equal(gone.status, 1, gone.stderr); assert.match(gone.stderr, /HQ_CLAUDE_BIN names a Claude Code binary that isn't there: .*no-such-claude/)
})

