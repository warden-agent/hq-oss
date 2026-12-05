// Bug 9 for a GitHub repo, with no network: git's url.insteadOf points github.com at a local bare repo, and a fake gh
// (fake-gh.mjs) answers HQ's PR calls from a JSON file this test edits. A PR whose sibling merged first is flagged
// (GitHub's "conflicting" plus HQ's own check for the files), Fix conflicts names origin/main, the watcher leaves the
// resolving ticket alone, and open_pr pushes the merge onto the same PR.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startHq, waitFor, sh, type Hq } from './harness.ts'

let hq: Hq, bin: string, state: string
before(async () => {
  bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-e2e-gh-'))); state = path.join(bin, 'gh-state.json')
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(import.meta.dirname, 'fake-gh.mjs'))} "$@"\n`, { mode: 0o755 })
  hq = await startHq({ env: { PATH: `${bin}:${process.env.PATH}`, FAKE_GH_STATE: state, HQ_GITHUB_ACCOUNT: 'hq-e2e-bot' } })
})
after(async () => { await hq?.stop(); fs.rmSync(bin, { recursive: true, force: true }) })

const gh = { read: () => JSON.parse(fs.readFileSync(state, 'utf8')), write: (s: unknown) => fs.writeFileSync(state, JSON.stringify(s)) }
const setPr = (branch: string, p: Record<string, unknown>) => { const s = gh.read(); s.prs[branch] = s.prs[branch].map((x: any) => ({ ...x, ...p })); gh.write(s) }

test('Bug 9 on GitHub: flagged, fixed against origin/main, pushed onto the same PR, and never flipped back to pr_open early', async () => {
  gh.write({ prs: {}, next: 1 })
  const dir = hq.repo('gh9'), bare = path.join(hq.root, 'bare', 'gh9.git')
  sh(hq.root, 'clone', '-q', '--bare', dir, bare)
  sh(dir, 'remote', 'add', 'origin', 'git@github.com:e2e/gh9.git') // the ssh form: insteadOf below only rewrites the https URL HQ fetches and pushes
  fs.writeFileSync(path.join(hq.home, '.gitconfig'), `[url "file://${bare}"]\n\tinsteadOf = https://github.com/e2e/gh9.git\n`)
  const repo = (await hq.api('repos', { path: dir })).json
  assert.deepEqual([repo.kind, repo.sync_ok], ['github', 1], JSON.stringify(repo))
  const f = (await hq.api('features', { repoId: repo.id, title: 'gh9', request: 'Build gh9' })).json
  const ticket = async (title: string) => (await hq.api('tickets', { featureId: f.id, title, size: 'S', spec: `${title}.` })).json
  const tk = async (t: any) => (await hq.state()).tickets.find((x: any) => x.id === t.id)
  const eng = (t: any) => waitFor(`an engineer on ${t.key}`, async () =>
    (await hq.state()).agents.find((a: any) => a.role === 'engineer' && a.ticket_id === t.id && a.status === 'working'))
  const wt = (t: any) => path.join(dir, '.claude', 'worktrees', t.key)
  const openPr = async (e: any) => {
    await hq.mcp(e.id, 'update_handoff', { kind: 'before_pr', text: 'done' })
    return hq.mcp(e.id, 'open_pr', { title: 'Add a line', body: 'Adds a line.\n\n## Deviations from approved plan\nNone' })
  }
  const commit = (t: any, text: string) => { fs.writeFileSync(path.join(wt(t), 'version.txt'), text); sh(wt(t), 'add', '.'); sh(wt(t), 'commit', '-qm', 'line') }
  const t1 = await ticket('Orders'), t2 = await ticket('Invoices')
  await hq.api(`tickets/${t1.id}/launch`, {}); await hq.api(`tickets/${t2.id}/launch`, {})
  const e1 = await eng(t1), e2 = await eng(t2)
  commit(t1, 'v1\norders\n'); assert.match((await openPr(e1)).text, /^Pushed hq\/gh9\/T-01-orders\. The user tries it/)
  commit(t2, 'v1\ninvoices\n'); assert.match((await openPr(e2)).text, /^Pushed hq\/gh9\/T-02-invoices\. The user tries it/)
  assert.deepEqual([(await tk(t1)).pr_state, gh.read().next], ['waiting', 1]) // Bug 45: no PR until the user asks for one
  for (const t of [t1, t2]) { const m = await hq.api(`tickets/${t.id}/make-pr`, {}); assert.equal(m.status, 200, JSON.stringify(m.json)) }
  assert.deepEqual([(await tk(t1)).pr_number, (await tk(t2)).pr_number], [1, 2])
  // T-01 is merged on GitHub; GitHub now calls PR #2 conflicting.
  const gc = path.join(hq.root, 'gh-clone'); sh(hq.root, 'clone', '-q', bare, gc)
  sh(gc, 'merge', '-q', '--no-ff', '--no-edit', 'origin/hq/gh9/T-01-orders'); sh(gc, 'push', '-q', 'origin', 'main')
  setPr('hq/gh9/T-01-orders', { state: 'MERGED' }); setPr('hq/gh9/T-02-invoices', { mergeable: 'CONFLICTING' })
  await hq.api(`repos/${repo.id}/sync`, {}) // what the 2-minute watcher would see
  await waitFor('T-01 merged', async () => (await tk(t1)).status === 'merged')
  await waitFor('T-02 flagged', async () => (await tk(t2)).conflict_files === '["version.txt"]')
  assert.equal((await tk(t2)).conflict_with, '["T-01"]')
  const flagged = (await hq.state()).attention.find((a: any) => a.ticket_id === t2.id && a.kind === 'merge_conflict')
  assert.match(flagged?.detail ?? '', /^T-02 conflicts with origin\/main in version\.txt \(T-01 merged first\)\./)
  // Fix conflicts: the engineer is told to merge origin/main (it can't fetch; HQ just did).
  const r = await hq.api(`tickets/${t2.id}/fix-conflicts`, {}); assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.via, 'message')
  const msg = (await hq.state()).messages.find((m: any) => m.from_id === 'hq' && m.to_id === e2.id)
  assert.match(msg.body, /conflicts with origin\/main in version\.txt\. Fix it now, in your worktree:\n1\. git merge --no-edit origin\/main /)
  // The watcher sees PR #2 still open while the engineer works: the ticket stays resolving.
  const looked = await hq.beat('merges'); await hq.api(`repos/${repo.id}/sync`, {}); await hq.api(`repos/${repo.id}/sync`, {})
  await hq.beats('merges', 2, { from: looked }) // a sync sets the watcher off: it has looked again since the first
  assert.equal((await tk(t2)).status, 'resolving')
  try { sh(wt(t2), 'merge', '--no-edit', 'origin/main') } catch { /* the conflict */ }
  fs.writeFileSync(path.join(wt(t2), 'version.txt'), 'v1\norders\ninvoices\n'); sh(wt(t2), 'add', 'version.txt'); sh(wt(t2), 'commit', '--no-edit', '-q')
  const pr = await openPr(e2); assert.equal(pr.isError, false, pr.text)
  assert.match(pr.text, /^Pushed hq\/gh9\/T-02-invoices\./) // onto the same open PR
  const done = await tk(t2); assert.deepEqual([done.status, done.pr_number, done.conflict_files], ['pr_open', 2, null])
  assert.equal(sh(bare, 'rev-parse', 'refs/heads/hq/gh9/T-02-invoices'), sh(dir, 'rev-parse', 'refs/heads/hq/gh9/T-02-invoices')) // pushed, fast-forward
  assert.ok((await hq.state()).attention.some((a: any) => a.ticket_id === t2.id && a.kind === 'conflicts_fixed' && /Ready to merge again/.test(a.detail)))
  assert.equal(gh.read().prs['hq/gh9/T-02-invoices'].length, 1)
})

test('Bug 441 on GitHub: a sent-back ticket whose engineer asked the user a question keeps waiting while its PR is open, and is merged once the PR is', async () => {
  const dir = hq.repo('gh441'), bare = path.join(hq.root, 'bare', 'gh441.git')
  sh(hq.root, 'clone', '-q', '--bare', dir, bare)
  sh(dir, 'remote', 'add', 'origin', 'git@github.com:e2e/gh441.git')
  fs.appendFileSync(path.join(hq.home, '.gitconfig'), `[url "file://${bare}"]\n\tinsteadOf = https://github.com/e2e/gh441.git\n`)
  const repo = (await hq.api('repos', { path: dir })).json; assert.deepEqual([repo.kind, repo.sync_ok], ['github', 1], JSON.stringify(repo))
  const f = (await hq.api('features', { repoId: repo.id, title: 'gh441', request: 'Build gh441' })).json
  const ticket = async (title: string) => (await hq.api('tickets', { featureId: f.id, title, size: 'S', spec: `${title}.` })).json
  const tk = async (t: any) => (await hq.state()).tickets.find((x: any) => x.id === t.id)
  const eng = (t: any) => waitFor(`an engineer on ${t.key}`, async () =>
    (await hq.state()).agents.find((a: any) => a.role === 'engineer' && a.ticket_id === t.id && a.status === 'working'))
  const wt = (t: any) => path.join(dir, '.claude', 'worktrees', t.key)
  const finish = async (t: any, e: any, text: string) => {
    fs.writeFileSync(path.join(wt(t), 'version.txt'), text); sh(wt(t), 'add', '.'); sh(wt(t), 'commit', '-qm', 'line')
    await hq.mcp(e.id, 'update_handoff', { kind: 'before_pr', text: 'done' })
    const r = await hq.mcp(e.id, 'open_pr', { title: 'Add a line', body: 'Adds a line.\n\n## Deviations from approved plan\nNone' }); assert.equal(r.isError, false, r.text)
    const m = await hq.api(`tickets/${t.id}/make-pr`, {}); assert.equal(m.status, 200, JSON.stringify(m.json))
  }
  const t1 = await ticket('Orders'), t2 = await ticket('Invoices')
  await hq.api(`tickets/${t1.id}/launch`, {}); await hq.api(`tickets/${t2.id}/launch`, {})
  const e1 = await eng(t1), e2 = await eng(t2)
  await finish(t1, e1, 'v1\norders\n'); await finish(t2, e2, 'v1\ninvoices\n')
  const b1 = 'hq/gh441/T-01-orders', b2 = 'hq/gh441/T-02-invoices', pr2 = (await tk(t2)).pr_number
  const gc = path.join(hq.root, 'gh441-clone'); sh(hq.root, 'clone', '-q', bare, gc)
  sh(gc, 'merge', '-q', '--no-ff', '--no-edit', `origin/${b1}`); sh(gc, 'push', '-q', 'origin', 'main')
  setPr(b1, { state: 'MERGED' }); setPr(b2, { mergeable: 'CONFLICTING' })
  await hq.api(`repos/${repo.id}/sync`, {})
  await waitFor('T-02 flagged', async () => (await tk(t2)).conflict_files === '["version.txt"]')
  const r = await hq.api(`tickets/${t2.id}/fix-conflicts`, {}); assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.via, 'message')
  // Fixing them, its engineer asks the user something: the ticket waits on the answer, and the user sees the question.
  assert.equal((await hq.mcp(e2.id, 'send_message', { to: 'user', reason: 'question', body: 'Keep both lines? (Q-441g)' })).isError, false)
  const asked = async () => (await hq.state()).attention.filter((a: any) => a.agent_id === e2.id && a.kind === 'message_for_user')
  assert.deepEqual([(await tk(t2)).status, (await tk(t2)).prior_status, (await asked()).length], ['awaiting_answer', 'resolving', 1])
  // The watcher looks at it now, and its open PR changes nothing: it still waits on the answer (not flipped to pr_open).
  const looked = await hq.beat('merges'); await hq.api(`repos/${repo.id}/sync`, {}); await hq.api(`repos/${repo.id}/sync`, {})
  await hq.beats('merges', 2, { from: looked })
  assert.deepEqual([(await tk(t2)).status, (await tk(t2)).prior_status, (await tk(t2)).pr_number], ['awaiting_answer', 'resolving', pr2])
  // The user fixes the conflict and merges PR #2 on GitHub themselves.
  try { sh(gc, 'merge', '--no-edit', `origin/${b2}`) } catch { /* the conflict */ }
  fs.writeFileSync(path.join(gc, 'version.txt'), 'v1\norders\ninvoices\n'); sh(gc, 'add', 'version.txt'); sh(gc, 'commit', '--no-edit', '-q'); sh(gc, 'push', '-q', 'origin', 'main')
  setPr(b2, { state: 'MERGED' })
  await hq.api(`repos/${repo.id}/sync`, {})
  await waitFor('T-02 merged', async () => (await tk(t2)).status === 'merged')
  await waitFor('its engineer stopped', async () => (await hq.state()).agents.find((a: any) => a.id === e2.id)?.status === 'exited')
  const s = await hq.state()
  assert.deepEqual(s.questions.filter((x: any) => x.ticket_id === t2.id), [])
  assert.deepEqual((await asked()).filter((a: any) => !a.resolved_at), []) // its "Message for you" went with the question
  const n = s.attention.filter((a: any) => a.ticket_id === t2.id && a.kind === 'merged' && !a.resolved_at)
  assert.deepEqual(n.map((a: any) => a.detail), [`T-02 merged (PR #${pr2}). Its engineer was waiting on an answer and has stopped, as its work is in main: `
    + 'its question to you ("Keep both lines? (Q-441g)") is closed unanswered.'])
})
