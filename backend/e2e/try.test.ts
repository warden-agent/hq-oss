// Try it before merging (Bug 22), end to end with fake agents (see harness.ts): the preview runs a finished ticket's worktree
// with a copy of main's data, Back to main returns to main, and merging the tried ticket puts the preview back on main (now with
// the ticket in it) while the merged worktree is still removed.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHq, waitFor, sh, type Hq } from './harness.ts'

let hq: Hq
before(async () => { hq = await startHq() })
after(async () => { await hq?.stop() })

/** The engineer's turn ends (Claude Code's Stop hook): idle on its finished ticket. */
const turnEnds = (id: string) => hq.hook(id, { hook_event_name: 'Stop', last_assistant_message: 'Done.' })
const preview = async (repoId: string) => (await hq.state()).previews.find((p: any) => p.id === repoId)
const page = async (url: string) => (await fetch(url)).text()
/** The preview restarted (a new start time), answers, and serves `text`. */
const serving = (repoId: string, after: number, text: string) => waitFor(`the preview to serve ${text.trim()}`, async () => {
  const p = await preview(repoId); if (p?.status !== 'running' || (p.started_at ?? 0) <= after) return null
  return (await page(p.url).catch(() => '')) === text ? p : null
}, 20_000)

test('Bug 22: Try it runs a finished ticket with main\'s data; Back to main; merging it ends the try', async () => {
  const dir = hq.repo('try')
  const repo = (await hq.api('repos', { path: dir })).json
  const f = (await hq.api('features', { repoId: repo.id, title: 'try', request: 'Build try' })).json
  await waitFor('the TPM', async () => (await hq.state()).agents.find((a: any) => a.id === f.tpm_agent_id && a.status === 'working'))
  fs.mkdirSync(path.join(dir, 'data')); fs.writeFileSync(path.join(dir, 'data', 'stock.json'), '["apples"]') // the user's own data (git-ignored)
  await hq.api(`previews/${repo.id}/command`, { command: 'npm start' }) // the user's own command: no Launch helper, no OK
  assert.equal((await hq.api(`previews/${repo.id}/start`, {})).status, 200)
  let p = await serving(repo.id, 0, 'v1\n')
  const t1 = (await hq.api('tickets', { featureId: f.id, title: 'Version two', size: 'S', spec: 'v2.' })).json
  assert.match((await hq.api(`previews/${repo.id}/start`, { ticket: t1.id })).json.error, /can't be tried: only a finished ticket/) // not built yet
  const errs = (await hq.api('events?limit=50')).json.filter((e: any) => e.kind === 'preview.error').map((e: any) => JSON.parse(e.payload))
  assert.deepEqual(errs.map((p: any) => [p.ticket, /can't be tried/.test(p.error)]), [[t1.key, true]]) // Bug 39: the refused start is on record
  const eng = (await hq.api(`tickets/${t1.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id && a.status === 'working'))
  const wt = path.join(dir, '.claude', 'worktrees', t1.key)
  fs.writeFileSync(path.join(wt, 'version.txt'), 'v2\n'); sh(wt, 'add', '.'); sh(wt, 'commit', '-qm', 'v2')
  fs.mkdirSync(path.join(wt, 'data')); fs.writeFileSync(path.join(wt, 'data', 'stock.json'), '["test item"]') // the engineer's test data
  assert.equal((await hq.mcp(eng.id, 'update_handoff', { kind: 'before_pr', text: 'v2' })).isError, false)
  assert.equal((await hq.mcp(eng.id, 'open_pr', { title: 'v2', body: 'v2\n\n## Deviations from approved plan\nNone' })).isError, false)
  await turnEnds(eng.id) // Bug 518: its last turn ends; Try it stops it (as HQ would a moment later), so no copy of the user's data meets an agent

  // Try it: the ticket's code, the user's data
  const r = await hq.api(`previews/${repo.id}/start`, { ticket: t1.id }); assert.equal(r.status, 200, JSON.stringify(r.json))
  p = await serving(repo.id, p.started_at, 'v2\n')
  assert.equal(p.ticket_id, t1.id); assert.equal(p.path, wt); assert.match(p.branch, /^hq\/try\/T-01-/)
  assert.equal(fs.readFileSync(path.join(wt, 'data', 'stock.json'), 'utf8'), '["apples"]')
  assert.equal(sh(wt, 'status', '--porcelain'), '') // ignored: nothing new for the engineer to commit
  // Back to main
  assert.equal((await hq.api(`previews/${repo.id}/start`, { ticket: null })).status, 200)
  p = await serving(repo.id, p.started_at, 'v1\n'); assert.equal(p.ticket_id, null); assert.equal(p.path, dir)
  // Try again, then merge: back on main, which now has v2, and the worktree goes as usual
  await hq.api(`previews/${repo.id}/start`, { ticket: t1.id }); p = await serving(repo.id, p.started_at, 'v2\n')
  const m = await hq.api(`tickets/${t1.id}/merge`, {}); assert.equal(m.status, 200, JSON.stringify(m.json))
  p = await waitFor('the preview back on main', async () => {
    const x = await preview(repo.id); return x.ticket_id === null && x.status === 'running' && m.json.sha.startsWith(x.head) ? x : null
  }, 20_000)
  assert.equal(await page(p.url), 'v2\n'); assert.equal(p.path, dir)
  await waitFor('the merged worktree to go', () => !fs.existsSync(wt))
  assert.equal(fs.readFileSync(path.join(dir, 'data', 'stock.json'), 'utf8'), '["apples"]')
})

test('Bug 518: the try\'s copy of the user\'s settings and data is in the worktree only while the app runs it, and never where an engineer works', async () => {
  const dir = hq.repo('b518t')
  fs.appendFileSync(path.join(dir, '.gitignore'), '.env\n.npmrc\n*.db\n'); sh(dir, 'commit', '-qam', 'settings stay out of git')
  const repo = (await hq.api('repos', { path: dir })).json
  const f = (await hq.api('features', { repoId: repo.id, title: 'b518', request: 'Build b518' })).json
  await waitFor('the TPM', async () => (await hq.state()).agents.find((a: any) => a.id === f.tpm_agent_id && a.status === 'working'))
  fs.writeFileSync(path.join(dir, '.env'), 'API_KEY=made-up-518\n'); fs.writeFileSync(path.join(dir, '.npmrc'), '//registry.example/:_authToken=made-up-518\n') // made up
  fs.mkdirSync(path.join(dir, 'data')); fs.writeFileSync(path.join(dir, 'data', 'stock.json'), '["apples"]')
  await hq.api(`previews/${repo.id}/command`, { command: 'npm start' })
  const t1 = (await hq.api('tickets', { featureId: f.id, title: 'Version two', size: 'S', spec: 'v2.' })).json, eng = (await hq.api(`tickets/${t1.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id && a.status === 'working'))
  const wt = path.join(dir, '.claude', 'worktrees', t1.key)
  fs.writeFileSync(path.join(wt, 'version.txt'), 'v2\n')
  fs.writeFileSync(path.join(wt, 'server.js'), "require('http').createServer((q, s) => { if (q.url === '/crash') process.exit(3); s.end(require('fs')"
    + ".readFileSync(__dirname + '/version.txt', 'utf8')) }).listen(process.env.PORT)\n")
  sh(wt, 'add', '.'); sh(wt, 'commit', '-qm', 'v2')
  assert.equal((await hq.mcp(eng.id, 'update_handoff', { kind: 'before_pr', text: 'v2' })).isError, false)
  assert.equal((await hq.mcp(eng.id, 'open_pr', { title: 'v2', body: 'v2\n\n## Deviations from approved plan\nNone' })).isError, false)
  // its engineer is still in its turn, in that folder: no try
  assert.match((await hq.api(`previews/${repo.id}/start`, { ticket: t1.id })).json.error, /can't be tried right now: an engineer is working in its folder/)
  await turnEnds(eng.id)
  const copies = ['.env', '.npmrc', 'data'], has = () => copies.filter((c) => fs.existsSync(path.join(wt, c)))
  const gone = (how: string) => waitFor(`the copy to leave the worktree (${how})`, () => has().length === 0 || null)
  const trying = async (body: Record<string, unknown>, after: number) => {
    const r = await hq.api(`previews/${repo.id}/start`, body); assert.equal(r.status, 200, JSON.stringify(r.json))
    const x = await serving(repo.id, after, 'v2\n'); assert.deepEqual(has(), copies); return x
  }
  let p = await trying({ ticket: t1.id }, 0) // the finished engineer was stopped first
  assert.equal((await hq.state()).agents.find((a: any) => a.id === eng.id).status, 'exited')
  assert.equal(sh(wt, 'status', '--porcelain'), '')
  await hq.api(`previews/${repo.id}/start`, { ticket: null }); p = await serving(repo.id, p.started_at, 'v1\n'); await gone('Back to main')
  p = await trying({ ticket: t1.id }, p.started_at)
  await hq.api(`previews/${repo.id}/stop`, {}); await gone('Stop')
  p = await trying({ ticket: t1.id }, p.started_at) // tried again: a fresh copy
  await fetch(`${p.url}crash`).catch(() => {})
  await waitFor('the app to crash', async () => (await preview(repo.id)).status === 'crashed' || null); await gone('a crash')
  p = await trying({ ticket: t1.id }, p.started_at)
  await hq.down(); hq.tmux('kill-session', '-t', `hq-preview-${repo.id}`); await hq.up(); await gone('a restart with the app gone')
  p = await trying({ ticket: t1.id }, p.started_at)
  // a copy an older HQ left with no record (byte for byte main's) goes too; the engineer's own file of the same kind stays
  fs.writeFileSync(path.join(dir, 'old.db'), 'main 1'); fs.writeFileSync(path.join(wt, 'old.db'), 'main 1')
  fs.writeFileSync(path.join(dir, 'own.db'), 'main 2'); fs.writeFileSync(path.join(wt, 'own.db'), 'the engineer\'s')
  // the ticket goes back to an engineer while it is tried: back on main, the copy out, then the engineer starts
  const back = await hq.mcp(f.tpm_agent_id, 'update_ticket_spec', { key: t1.key, spec: 'v2, and say hello.', user_asked: true })
  assert.equal(back.isError, false, back.text)
  const eng2 = await waitFor('a new engineer', async () => (await hq.state()).agents.find((a: any) => a.ticket_id === t1.id && a.id !== eng.id))
  await gone('a send-back'); assert.ok(!fs.existsSync(path.join(wt, 'old.db'))); assert.equal(fs.readFileSync(path.join(wt, 'own.db'), 'utf8'), 'the engineer\'s')
  p = await preview(repo.id); assert.equal(p.ticket_id, null)
  const ev = (await hq.api('events?limit=300')).json.reverse() // oldest first
  const removed = ev.filter((e: any) => e.kind === 'preview.copy_removed' && JSON.parse(e.payload).repo === 'b518t').map((e: any) => e.id)
  const launched = ev.find((e: any) => e.kind === 'agent.launched' && e.agent_id === eng2.id)?.id
  assert.ok(removed.length >= 6 && launched && removed.at(-1) < launched, `removals ${removed} before the launch ${launched}`)
  assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'API_KEY=made-up-518\n') // main's own stay as they were
  await hq.api(`previews/${repo.id}/stop`, {}); await hq.api(`agents/${eng2.id}/stop`, {})
})

// Bug 509: the ticket's checkout is the engineer's to change. One that is no longer a plain folder (replaced by a link, here to the folder it was moved to)
// takes no copy of the user's data: Try it is refused with words that say why, nothing is written where the link leads, and once it is a folder again it works
test('Bug 509: Try it copies nothing into a ticket checkout that was replaced by a link, says why on the pane, and works once it is a folder again', async () => {
  const dir = hq.repo('b509try'), repo = (await hq.api('repos', { path: dir })).json
  const f = (await hq.api('features', { repoId: repo.id, title: 'b509', request: 'Build b509' })).json
  await waitFor('the TPM', async () => (await hq.state()).agents.find((a: any) => a.id === f.tpm_agent_id && a.status === 'working'))
  fs.mkdirSync(path.join(dir, 'data')); fs.writeFileSync(path.join(dir, 'data', 'stock.json'), '["apples"]')
  await hq.api(`previews/${repo.id}/command`, { command: 'npm start' }); assert.equal((await hq.api(`previews/${repo.id}/start`, {})).status, 200)
  const p = await serving(repo.id, 0, 'v1\n')
  const t = (await hq.api('tickets', { featureId: f.id, title: 'Version two', size: 'S', spec: 'v2.' })).json, eng = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id && a.status === 'working'))
  const wt = path.join(dir, '.claude', 'worktrees', t.key), moved = `${wt}-moved`
  fs.writeFileSync(path.join(wt, 'version.txt'), 'v2\n'); sh(wt, 'add', '.'); sh(wt, 'commit', '-qm', 'v2')
  assert.equal((await hq.mcp(eng.id, 'update_handoff', { kind: 'before_pr', text: 'v2' })).isError, false)
  assert.equal((await hq.mcp(eng.id, 'open_pr', { title: 'v2', body: 'v2\n\n## Deviations from approved plan\nNone' })).isError, false)
  await turnEnds(eng.id) // Bug 518: Try it stops the finished engineer first
  fs.renameSync(wt, moved); fs.symlinkSync(moved, wt); fs.mkdirSync(path.join(moved, 'data')); fs.writeFileSync(path.join(moved, 'data', 'stock.json'), '["kept"]')
  const r = await hq.api(`previews/${repo.id}/start`, { ticket: t.id })
  const words = `Can't try ${t.key}. HQ didn't copy data and node_modules into its checkout, because in ${t.key}'s version the checkout folder itself has been replaced (HQ copies your`
    + " settings and data only into the checkout's own folders, never through a link)."
  assert.notEqual(r.status, 200); assert.equal(r.json.error, words)
  await waitFor('the pane to say why', async () => { const x = await preview(repo.id); return x.status === 'stopped' && x.detail === words ? x : null })
  assert.equal(fs.readFileSync(path.join(moved, 'data', 'stock.json'), 'utf8'), '["kept"]', 'nothing written where the link leads')
  // a folder again: Try it runs the ticket with the user's data
  fs.rmSync(wt); fs.renameSync(moved, wt)
  assert.equal((await hq.api(`previews/${repo.id}/start`, { ticket: t.id })).status, 200); await serving(repo.id, p.started_at, 'v2\n')
  assert.equal(fs.readFileSync(path.join(wt, 'data', 'stock.json'), 'utf8'), '["apples"]')
  await hq.api(`previews/${repo.id}/stop`, {}); await hq.api(`agents/${eng.id}/stop`, {}).catch(() => null)
})

/** The mod hands the helper its next batch and Claude Code submits it. */
async function nextBatch(agentId: string): Promise<string> {
  const b = await waitFor('a batch for the helper', async () => (await hq.modNext(agentId)).batch)
  await hq.modEvent(agentId, { kind: 'batch_received', id: b.id }); await hq.hook(agentId, { hook_event_name: 'UserPromptSubmit', prompt: b.text })
  return b.text
}

test('Bug 46: Try it on a new project with no start steps: Claude works them out from the ticket, OK runs the ticket, main uses them after the merge', async () => {
  const dir = hq.repo('fresh')
  for (const f of ['package.json', 'server.js', 'version.txt']) fs.rmSync(path.join(dir, f))
  sh(dir, 'commit', '-qam', 'a new project: nothing to run on main yet')
  const repo = (await hq.api('repos', { path: dir })).json
  const f = (await hq.api('features', { repoId: repo.id, title: 'hello', request: 'A hello page' })).json
  await waitFor('the TPM', async () => (await hq.state()).agents.find((a: any) => a.id === f.tpm_agent_id && a.status === 'working'))
  const t1 = (await hq.api('tickets', { featureId: f.id, title: 'Hello page', size: 'S', spec: 'A page that says hello.' })).json
  const eng = (await hq.api(`tickets/${t1.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id && a.status === 'working'))
  const wt = path.join(dir, '.claude', 'worktrees', t1.key)
  fs.writeFileSync(path.join(wt, 'package.json'), JSON.stringify({ name: 'fresh', private: true, scripts: { start: 'node server.js' } }))
  fs.writeFileSync(path.join(wt, 'server.js'), "require('http').createServer((q, s) => s.end('hello page\\n')).listen(process.env.PORT)\n")
  sh(wt, 'add', '.'); sh(wt, 'commit', '-qm', 'hello page')
  assert.equal((await hq.mcp(eng.id, 'update_handoff', { kind: 'before_pr', text: 'hello' })).isError, false)
  assert.equal((await hq.mcp(eng.id, 'open_pr', { title: 'hello', body: 'hello\n\n## Deviations from approved plan\nNone' })).isError, false)
  await turnEnds(eng.id)

  // Try it: no 409; a helper starts on the ticket's code (main is empty)
  const r = await hq.api(`previews/${repo.id}/start`, { ticket: t1.id }); assert.equal(r.status, 200, JSON.stringify(r.json))
  const h = r.json.helper_agent_id; assert.match(h, /^launch-/)
  assert.equal(r.json.helper_ticket_id, t1.id); assert.equal(r.json.helper_ticket_key, t1.key)
  assert.ok(fs.existsSync(path.join(r.json.helper_worktree, 'server.js')), "the helper sees the ticket's files")
  const errs = (await hq.api('events?limit=100')).json.filter((e: any) => e.kind === 'preview.error' && JSON.parse(e.payload).repo === 'fresh')
  assert.deepEqual(errs, []) // a hand-over, not a failure
  await waitFor('the helper', async () => (await hq.state()).agents.find((a: any) => a.id === h && a.status !== 'launching'))
  const brief = await nextBatch(h)
  assert.match(brief, new RegExp(`ticket ${t1.key}'s version \\("Hello page"\\)`)); assert.match(brief, /`npm start`/)

  // Its steps, the user's OK: the ticket runs
  const steps = { parts: [{ name: 'app', dir: '.', run: 'npm start', port: 'auto' }], show: 'app', worktree_files: [], notes: '' }
  assert.equal((await hq.mcp(h, 'save_launch', steps)).isError, false)
  assert.equal((await preview(repo.id)).helper_ticket_key, t1.key) // the OK card says "from T…'s version"
  assert.equal((await hq.api(`previews/${repo.id}/approve`, {})).status, 200)
  let p = await serving(repo.id, 0, 'hello page\n')
  assert.equal(p.ticket_id, t1.id); assert.equal(p.path, wt)
  const heard = new RegExp(`Real run on ${t1.key}'s version: the page answered`)
  await waitFor('the helper to hear how it went', async () => (await hq.state()).messages.find((m: any) => m.to_id === h && heard.test(m.body)))
  assert.equal((await hq.mcp(h, 'launch_ok')).isError, false)
  p = await waitFor('the helper to go', async () => { const x = await preview(repo.id); return x.helper_agent_id === null ? x : null })
  assert.equal(p.helper_ticket_id, null); assert.equal(p.ticket_id, t1.id); assert.equal(p.status, 'running')

  // Merged: main has the app now and runs with the same steps
  const m = await hq.api(`tickets/${t1.id}/merge`, {}); assert.equal(m.status, 200, JSON.stringify(m.json))
  p = await waitFor('the preview on main', async () => {
    const x = await preview(repo.id); return x.ticket_id === null && x.status === 'running' && m.json.sha.startsWith(x.head) ? x : null
  }, 20_000)
  assert.equal(await page(p.url), 'hello page\n'); assert.equal(p.path, dir); assert.equal(p.recipe.parts[0].run, 'npm start')
})

test('Bug 67: Try it on a main with no files at all still gets a helper: the ticket has them', async () => {
  const parent = path.join(hq.root, 'new-projects'); fs.mkdirSync(parent, { recursive: true })
  const repo = (await hq.api('repos/new', { name: 'truly empty', parent, github: false })).json; assert.equal(repo.empty, 1)
  const f = (await hq.api('features', { repoId: repo.id, title: 'hello', request: 'A hello page' })).json
  await waitFor('the TPM', async () => (await hq.state()).agents.find((a: any) => a.id === f.tpm_agent_id && a.status === 'working'))
  const t = (await hq.api('tickets', { featureId: f.id, title: 'Hello page', size: 'S', spec: 'A page.' })).json, eng = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id && a.status === 'working'))
  const wt = path.join(repo.path, '.claude', 'worktrees', t.key)
  fs.writeFileSync(path.join(wt, 'package.json'), JSON.stringify({ name: 'empty', private: true, scripts: { start: 'node server.js' } }))
  fs.writeFileSync(path.join(wt, 'server.js'), "require('http').createServer((q, s) => s.end('hello\\n')).listen(process.env.PORT)\n")
  sh(wt, 'add', '.'); sh(wt, 'commit', '-qm', 'hello page')
  assert.equal((await hq.mcp(eng.id, 'update_handoff', { kind: 'before_pr', text: 'hello' })).isError, false)
  assert.equal((await hq.mcp(eng.id, 'open_pr', { title: 'hello', body: 'hello\n\n## Deviations from approved plan\nNone' })).isError, false)
  await turnEnds(eng.id)
  const r = await hq.api(`previews/${repo.id}/start`, { ticket: t.id }); assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.match(r.json.helper_agent_id, /^launch-/); assert.equal(r.json.helper_ticket_id, t.id); assert.ok(fs.existsSync(path.join(r.json.helper_worktree, 'server.js')))
  await hq.api(`previews/${repo.id}/dismiss`, {})
})
