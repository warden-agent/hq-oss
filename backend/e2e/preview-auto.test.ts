// Bug 495: the preview runs the user's app on their machine, outside HQ's sandbox, with HQ's environment and the project's settings and data. After a merge auto
// mode made (code nobody may have read) it used to restart on main 3 s later by itself, and an app that reads its files (a dev server's watcher, this test's
// server) ran the merged code at once. Now HQ stops it before auto mode's merge and holds the merge by the tickets' keys; the user's Start runs main and
// clears it. A merge that doesn't go through starts it again as it was. The setting preview_after_auto: 'restart' brings back restarting by itself. A merge
// the user makes still restarts it (e2e/try.test.ts).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHq, waitFor, sh, exitPlanMode, type Hq } from './harness.ts'

let hq: Hq
before(async () => { hq = await startHq({ env: { HQ_AUTO_SOON_MS: '100', HQ_AUTO_TICK_MS: '500', HQ_LOOK_RUNNER: path.join(import.meta.dirname, 'fake-look.mjs') } }) })
after(async () => { await hq?.stop() })

const PASS = "require('node:test').test('ok',()=>{})\n"
const preview = async (repoId: string) => (await hq.state()).previews.find((p: any) => p.id === repoId)
const page = async (url: string) => (await fetch(url)).text()
const tk = async (t: any) => (await hq.state()).tickets.find((x: any) => x.id === t.id)
const until = (t: any, status: string) => waitFor(`${t.key} to be ${status}`, async () => (await tk(t))?.status === status, 30_000)
const running = (repoId: string, after: number) => waitFor('the preview to run', async () => {
  const p = await preview(repoId); return p?.status === 'running' && (p.started_at ?? 0) > after ? p : null }, 20_000)

test('Bug 495: HQ stops the preview before auto mode merges and holds the merge; Start runs main; a refused merge gives the app back; the setting restarts it', async () => {
  const dir = hq.repo('b495prev')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'b495prev', private: true, scripts: { start: 'node server.js', test: 'node --test' } }))
  fs.mkdirSync(path.join(dir, 'test')); fs.writeFileSync(path.join(dir, 'test', 'ok.test.js'), PASS); sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'tests')
  const repo = (await hq.api('repos', { path: dir })).json
  const f = (await hq.api('features', { repoId: repo.id, title: 'b495prev', request: 'Build it' })).json
  const tpm = await waitFor('the TPM', async () => (await hq.state()).agents.find((a: any) => a.id === f.tpm_agent_id && a.status === 'working'))
  assert.equal((await hq.api('settings', { key: 'tester', value: 'off' })).status, 200) // no UI tester at the run's end: not what this is about
  assert.equal((await hq.api(`previews/${repo.id}/command`, { command: 'node server.js' })).status, 200)
  assert.equal((await hq.api(`previews/${repo.id}/start`, {})).status, 200)
  const first = await running(repo.id, 0); assert.equal(await page(first.url), 'v1\n'); assert.equal(first.held, null)
  assert.equal((await hq.api(`repos/${repo.id}/auto`, { on: true })).status, 200)

  /** A ticket on auto: its engineer plans (HQ approves), writes version.txt, commits and finishes; HQ tests and merges it. */
  const build = async (title: string, version: string, to = 'merged') => {
    const t = (await hq.api('tickets', { featureId: f.id, title, size: 'S', spec: `${title}.` })).json
    await hq.hook(tpm.id, { hook_event_name: 'Stop', last_assistant_message: 'Split done.' })
    const e = await waitFor(`an engineer on ${t.key}`, async () => (await hq.state()).agents.find((a: any) => a.role === 'engineer' && a.ticket_id === t.id && a.status === 'working'))
    assert.equal((await hq.hook(e.id, exitPlanMode(`Plan for ${t.key}`))).hookSpecificOutput.decision.behavior, 'allow')
    const wt = path.join(dir, '.claude', 'worktrees', t.key); fs.writeFileSync(path.join(wt, 'version.txt'), version); sh(wt, 'add', '.'); sh(wt, 'commit', '-qm', title)
    await hq.hook(e.id, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: `toolu_${e.id}` })
    await hq.mcp(e.id, 'update_handoff', { kind: 'before_pr', text: 'done' })
    const r = await hq.mcp(e.id, 'open_pr', { title, body: `${title}.\n\n## Deviations from approved plan\nNone`, feature_map_unchanged: true }); assert.equal(r.isError, false, r.text)
    if (to === 'merged') await until(t, 'merged'); return t
  }

  // auto mode merges: HQ stopped the app first (it would have served v2 at once), and the pane holds the merge by its key
  const t1 = await build('Two', 'v2\n')
  const held = await waitFor('the merge held', async () => { const p = await preview(repo.id); return p?.held ? p : null })
  assert.deepEqual(held.held, { keys: [t1.key], at: held.held.at, ran: true }); assert.equal(held.status, 'stopped'); assert.equal(held.url, null)
  assert.match(held.detail, new RegExp(`^Stopped for auto mode's merge of ${t1.key}\\. Start runs main\\.$`))
  assert.equal(await page(first.url).catch(() => 'nothing answers'), 'nothing answers')
  const ev = (await hq.api('events?limit=300')).json.filter((x: any) => x.kind === 'preview.held').map((x: any) => JSON.parse(x.payload))
  assert.deepEqual(ev.map((x: any) => x.keys), [[t1.key]])
  const merged = (await hq.api('events?limit=300')).json.find((x: any) => x.kind === 'ticket.merged'); assert.equal(JSON.parse(merged.payload).auto, true)

  // Start on main, the user's own press: main runs, and nothing is held any more
  assert.equal((await hq.api(`previews/${repo.id}/start`, { ticket: null })).status, 200)
  const second = await running(repo.id, first.started_at); assert.equal(second.held, null); assert.equal(await page(second.url), 'v2\n')
  const starts = (await hq.api('events?limit=300')).json.filter((x: any) => x.kind === 'preview.started').map((x: any) => JSON.parse(x.payload).why)
  assert.deepEqual(starts.reverse(), [null, null], 'the user\'s two starts, and no restart of HQ\'s own after the merge')

  // a merge that doesn't go through (the checkout has the user's uncommitted change): main is as it was, so the app runs again as it was
  fs.writeFileSync(path.join(dir, 'version.txt'), 'my own edit\n')
  const bad = await build('Refused', 'v9\n', 'none')
  const back = await running(repo.id, second.started_at); assert.equal(back.held, null); assert.equal(await page(back.url), 'my own edit\n')
  assert.match((await hq.api('events?limit=300')).json.find((x: any) => x.kind === 'preview.started').payload, new RegExp(`auto mode's merge of ${bad.key} didn't go through`))
  assert.notEqual((await tk(bad)).status, 'merged')
  sh(dir, 'checkout', '--', 'version.txt'); await hq.api(`repos/${repo.id}/auto-resume`, {}); await until(bad, 'merged')
  const fourth = await waitFor('the merge held', async () => { const p = await preview(repo.id); return p?.held?.keys.includes(bad.key) ? p : null }); assert.equal(fourth.status, 'stopped')
  assert.equal((await hq.api(`previews/${repo.id}/start`, { ticket: null })).status, 200)
  const fifth = await running(repo.id, back.started_at); assert.equal(await page(fifth.url), 'v9\n')

  // the user's setting: restart by itself after auto mode's merges, as after their own
  assert.equal((await hq.api('settings', { key: 'preview_after_auto', value: 'restart' })).status, 200)
  assert.equal((await hq.api('settings', { key: 'preview_after_auto', value: 'sometimes' })).status, 400)
  await build('Three', 'v3\n')
  const third = await running(repo.id, fifth.started_at); assert.equal(third.held, null); assert.equal(await page(third.url), 'v3\n')
  assert.equal((await hq.api(`previews/${repo.id}/stop`, {})).status, 200)
})
