// Bug 45: on a GitHub repo, a finished ticket waits for the user's choice (no PR yet). Merge opens a PR and merges it on
// GitHub, then it's handled like any merge (engineer stops, what's ready now, local main fast-forwards); Merge also works on
// an open PR; Make PR only opens one; GitHub's refusal and a conflict with main leave the ticket as it was. No network: the
// fake gh (fake-gh.mjs) answers and makes the merge commit in a local bare repo that git's url.insteadOf points github.com at.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startHq, waitFor, sh, type Hq } from './harness.ts'

let hq: Hq, bin: string, state: string
before(async () => {
  bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-e2e-ghm-'))); state = path.join(bin, 'gh-state.json')
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(import.meta.dirname, 'fake-gh.mjs'))} "$@"\n`, { mode: 0o755 })
  hq = await startHq({ env: { PATH: `${bin}:${process.env.PATH}`, FAKE_GH_STATE: state, HQ_GITHUB_ACCOUNT: 'hq-e2e-bot' } })
})
after(async () => { await hq?.stop(); fs.rmSync(bin, { recursive: true, force: true }) })

const gh = { read: () => JSON.parse(fs.readFileSync(state, 'utf8')), write: (s: unknown) => fs.writeFileSync(state, JSON.stringify(s)) }
const calls = () => fs.readFileSync(`${state}.log`, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])

test('Bug 45: Merge from HQ opens and merges the PR on GitHub; Make PR only opens one; refusals change nothing', async () => {
  const dir = hq.repo('ghm'), bare = path.join(hq.root, 'bare', 'ghm.git')
  sh(hq.root, 'clone', '-q', '--bare', dir, bare)
  gh.write({ prs: {}, next: 1, bares: { 'e2e/ghm': bare } })
  sh(dir, 'remote', 'add', 'origin', 'git@github.com:e2e/ghm.git')
  fs.writeFileSync(path.join(hq.home, '.gitconfig'), `[url "file://${bare}"]\n\tinsteadOf = https://github.com/e2e/ghm.git\n`)
  const repo = (await hq.api('repos', { path: dir })).json; assert.equal(repo.kind, 'github')
  const f = (await hq.api('features', { repoId: repo.id, title: 'ghm', request: 'Build ghm' })).json
  const ticket = async (title: string, deps: string[] = []) => (await hq.api('tickets', { featureId: f.id, title, size: 'S', spec: `${title}.`, depends_on: deps })).json
  const tk = async (t: any) => (await hq.state()).tickets.find((x: any) => x.id === t.id)
  const wt = (t: any) => path.join(dir, '.claude', 'worktrees', t.key)
  const finish = async (t: any, file: string) => {
    await hq.api(`tickets/${t.id}/launch`, {})
    const e = await waitFor(`an engineer on ${t.key}`, async () => (await hq.state()).agents.find((a: any) => a.role === 'engineer' && a.ticket_id === t.id && a.status === 'working'))
    fs.writeFileSync(path.join(wt(t), file), `${t.key}\n`); sh(wt(t), 'add', '.'); sh(wt(t), 'commit', '-qm', t.title)
    await hq.mcp(e.id, 'update_handoff', { kind: 'before_pr', text: 'done' })
    const r = await hq.mcp(e.id, 'open_pr', { title: t.title, body: `${t.title}.\n\n## Deviations from approved plan\nNone` }); assert.equal(r.isError, false, r.text)
    return e
  }
  const t1 = await ticket('Orders'), t2 = await ticket('Invoices'); await ticket('Billing', ['T-01'])

  // Finished: pushed, no PR, waiting for the user's choice
  const e1 = await finish(t1, 'orders.txt'), e2 = await finish(t2, 'orders.txt') // both add orders.txt: T-02 conflicts once T-01 is in
  assert.ok(e2)
  let x = await tk(t1); assert.deepEqual([x.status, x.pr_state, x.pr_number], ['pr_ready', 'waiting', null])
  assert.ok(!calls().some((c) => c.includes('POST')), 'no PR opened on finish')
  assert.equal(sh(bare, 'rev-parse', `refs/heads/${x.branch}`), sh(dir, 'rev-parse', `refs/heads/${x.branch}`)) // pushed

  // Make PR only opens one (nothing is merged)
  let r = await hq.api(`tickets/${t2.id}/make-pr`, {}); assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.deepEqual([(await tk(t2)).status, (await tk(t2)).pr_number, gh.read().merged], ['pr_open', 1, undefined])

  // GitHub refuses the merge: the reason comes back and the ticket isn't merged (its new PR stays open)
  gh.write({ ...gh.read(), refuseMerge: 'Required status check "ci" is expected' })
  r = await hq.api(`tickets/${t1.id}/merge`, {}); assert.equal(r.status, 409)
  assert.match(r.json.error, /GitHub won't merge PR #2: Required status check "ci" is expected\. A required check, a review rule or a conflict is in the way/)
  x = await tk(t1); assert.deepEqual([x.status, x.pr_number], ['pr_open', 2])

  // Merge: the open PR is merged on GitHub; the engineer stops, T-03 is ready, local main has the merge
  gh.write({ ...gh.read(), refuseMerge: undefined })
  r = await hq.api(`tickets/${t1.id}/merge`, {}); assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.deepEqual(gh.read().merged, [2]); assert.equal(calls().filter((c) => c.includes('POST')).length, 2, 'T-01\'s PR opened once, not again')
  x = await tk(t1); assert.deepEqual([x.status, x.pr_state, x.pr_number], ['merged', 'merged', 2])
  await waitFor('the engineer to stop', async () => (await hq.state()).agents.find((a: any) => a.id === e1.id)?.status === 'exited')
  assert.ok((await hq.state()).attention.some((a: any) => a.kind === 'merged' && /Ready now: T-03/.test(a.detail)))
  await waitFor('local main to have the merge', () => sh(dir, 'rev-parse', 'refs/heads/main') === sh(bare, 'rev-parse', 'refs/heads/main'))
  assert.ok(fs.existsSync(path.join(dir, 'orders.txt')))

  // A ticket that conflicts with GitHub's main now is refused and flagged (by Merge itself, or already by the watcher)
  r = await hq.api(`tickets/${t2.id}/merge`, {}); assert.equal(r.status, 409); assert.match(r.json.error, /T-02 conflicts with (origin\/)?main/)
  x = await tk(t2); assert.deepEqual([x.status, x.conflict_files, gh.read().merged], ['pr_open', '["orders.txt"]', [2]])
  assert.equal((await hq.api(`tickets/${t2.id}/make-pr`, {})).status, 409) // it has a PR already
})

// Bug 587: a push that failed as the engineer finished had no retry: the user had to get the engineer, or the TPM, to call open_pr again. Push again on the
// notice pushes what the engineer handed in, and the ticket goes on; a push that fails again says why; a ticket that moved on since isn't pushed.
test('Bug 587: Push again on a failed push: says why while GitHub still refuses, then pushes and the ticket goes on; not once the branch moved on', async () => {
  const dir = hq.repo('b587p'), bare = path.join(hq.root, 'bare', 'b587p.git')
  sh(hq.root, 'clone', '-q', '--bare', dir, bare)
  gh.write({ ...gh.read(), bares: { ...gh.read().bares, 'e2e/b587p': bare } })
  sh(dir, 'remote', 'add', 'origin', 'git@github.com:e2e/b587p.git')
  fs.appendFileSync(path.join(hq.home, '.gitconfig'), `[url "file://${bare}"]\n\tinsteadOf = https://github.com/e2e/b587p.git\n`)
  const repo = (await hq.api('repos', { path: dir })).json; assert.equal(repo.kind, 'github')
  const f = (await hq.api('features', { repoId: repo.id, title: 'b587p', request: 'Build b587p' })).json
  const tk = async (id: string) => (await hq.state()).tickets.find((x: any) => x.id === id)
  const notice = async (id: string) => (await hq.state()).attention.find((a: any) => a.ticket_id === id && a.kind === 'push_failed' && !a.resolved_at)
  const hook = path.join(bare, 'hooks', 'pre-receive') // GitHub refusing the push, as for an account without Write access
  fs.writeFileSync(hook, '#!/bin/sh\necho "remote: Permission to e2e/b587p.git denied to hq-e2e-bot." >&2\nexit 1\n', { mode: 0o755 })
  const finish = async (title: string) => {
    const t = (await hq.api('tickets', { featureId: f.id, title, size: 'S', spec: `${title}.` })).json
    assert.equal((await hq.api(`tickets/${t.id}/launch`, {})).status, 200)
    const e = await waitFor(`an engineer on ${t.key}`, async () => (await hq.state()).agents.find((a: any) => a.role === 'engineer' && a.ticket_id === t.id && a.status === 'working'))
    const wt = path.join(dir, '.claude', 'worktrees', t.key)
    fs.writeFileSync(path.join(wt, `${title}.txt`), 'x\n'); sh(wt, 'add', '.'); sh(wt, 'commit', '-qm', title)
    await hq.mcp(e.id, 'update_handoff', { kind: 'before_pr', text: 'done' })
    const r = await hq.mcp(e.id, 'open_pr', { title, body: `${title}.\n\n## Deviations from approved plan\nNone` })
    assert.equal(r.isError, true); assert.match(r.text, /HQ could not push .*Stop and wait\.$/s)
    await hq.hook(e.id, { hook_event_name: 'Stop', last_assistant_message: 'waiting' }) // it stops and waits, as told
    return { t: await tk(t.id), e, wt }
  }
  const a = await finish('Cart')
  const n1 = await notice(a.t.id); assert.match(n1.detail, /hq-e2e-bot can't push to e2e\/b587p/); assert.ok(!['pr_ready', 'pr_open'].includes(a.t.status))

  // Still refused: the reason comes back, the notice stays (the same one: nothing new pops up), nothing is pushed, the ticket is as it was
  let r = await hq.api(`tickets/${a.t.id}/push-again`, {}); assert.equal(r.status, 409)
  assert.match(r.json.error, /HQ couldn't push \S+ this time either: hq-e2e-bot can't push to e2e\/b587p/)
  assert.equal((await notice(a.t.id))?.id, n1.id); assert.equal(sh(bare, 'for-each-ref', `refs/heads/${a.t.branch}`), '')
  assert.equal((await tk(a.t.id)).status, a.t.status)

  // The account can push now: Push again pushes the commit handed in; the ticket is ready, the notice gone, the waiting engineer stopped
  fs.rmSync(hook)
  r = await hq.api(`tickets/${a.t.id}/push-again`, {}); assert.equal(r.status, 200, JSON.stringify(r.json))
  const x = await tk(a.t.id); assert.deepEqual([x.status, x.pr_state], ['pr_ready', 'waiting'])
  assert.equal(sh(bare, 'rev-parse', `refs/heads/${x.branch}`), x.finished_sha)
  assert.equal(await notice(a.t.id), undefined, 'the notice goes with the good push')
  await waitFor('the finished engineer to stop', async () => (await hq.state()).agents.find((g: any) => g.id === a.e.id)?.status === 'exited')
  r = await hq.api(`tickets/${a.t.id}/push-again`, {}); assert.equal(r.status, 409); assert.match(r.json.error, /has no failed push to try again/)

  // The engineer went on working after the failed push: HQ won't push its newer commits for it (its next open_pr hands them in)
  fs.writeFileSync(hook, '#!/bin/sh\necho "remote: Permission to e2e/b587p.git denied to hq-e2e-bot." >&2\nexit 1\n', { mode: 0o755 })
  const b = await finish('Till'); fs.rmSync(hook)
  fs.writeFileSync(path.join(b.wt, 'more.txt'), 'y\n'); sh(b.wt, 'add', '.'); sh(b.wt, 'commit', '-qm', 'more')
  r = await hq.api(`tickets/${b.t.id}/push-again`, {}); assert.equal(r.status, 409)
  assert.match(r.json.error, /has commits after the ones its engineer handed in, so HQ won't push it on its own/)
  assert.equal(sh(bare, 'for-each-ref', `refs/heads/${b.t.branch}`), ''); assert.equal((await tk(b.t.id)).status, b.t.status)
  // its next open_pr hands them in, and that good push takes the notice down too
  const ok = await hq.mcp(b.e.id, 'open_pr', { title: 'Till', body: 'Till.\n\n## Deviations from approved plan\nNone' }); assert.equal(ok.isError, false, ok.text)
  assert.equal(await notice(b.t.id), undefined)
  for (const g of [a.e, b.e]) await hq.api(`agents/${g.id}/stop`, {}).catch(() => {})
})
