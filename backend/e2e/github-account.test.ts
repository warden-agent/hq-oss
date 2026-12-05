// Bug 492: HQ has no GitHub account of its own. Started with none, it works on local projects as ever and refuses every GitHub step in plain
// words, asking gh nothing; the user chooses one in the page (their own gh login, read from gh, or another account and its gh folder), and HQ
// then works on GitHub as that one, by that name. No network: the fake gh (fake-gh.mjs) and git's url.insteadOf to a local bare repo.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startHq, waitFor, sh, type Hq } from './harness.ts'

let hq: Hq, bin: string, state: string
before(async () => {
  bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-e2e-b492-'))); state = path.join(bin, 'gh-state.json')
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(import.meta.dirname, 'fake-gh.mjs'))} "$@"\n`, { mode: 0o755 })
  fs.writeFileSync(state, JSON.stringify({ prs: {}, next: 1, login: 'b492-me' })) // gh's own login on this "Mac"
  hq = await startHq({ env: { PATH: `${bin}:${process.env.PATH}`, FAKE_GH_STATE: state, HQ_GH_LOGIN_OK_MS: '0' } }) // no HQ_GITHUB_ACCOUNT; gh asked at each write (Bug 549)
})
after(async () => { await hq?.stop(); fs.rmSync(bin, { recursive: true, force: true }) })

const gh = { read: () => JSON.parse(fs.readFileSync(state, 'utf8')), write: (s: unknown) => fs.writeFileSync(state, JSON.stringify(s)) }
const lines = (f: string) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').slice(0, -1) : []
const calls = () => lines(`${state}.log`).map((l) => JSON.parse(l) as string[])
const dirs = () => lines(`${state}.dirs`) // the GH_CONFIG_DIR each gh call had ('' for gh's own)
const NONE = /No GitHub account is set for HQ, so it can't [^:]+: choose one in \+ Project → GitHub account…, or start HQ with HQ_GITHUB_ACCOUNT set\./

test('Bug 492: with no account, local projects work and every GitHub step is refused in plain words; choosing one in the page makes it all work', async () => {
  // Local: as ever
  const local = (await hq.api('repos', { path: hq.repo('b492l') })).json
  assert.deepEqual([local.kind, local.sync_ok], ['local', 1])

  // A GitHub project: added, not fetched, and says why
  const dir = hq.repo('b492g'), bare = path.join(hq.root, 'bare', 'b492g.git')
  sh(hq.root, 'clone', '-q', '--bare', dir, bare); sh(dir, 'remote', 'add', 'origin', 'git@github.com:e2e/b492g.git')
  fs.writeFileSync(path.join(hq.home, '.gitconfig'), `[url "file://${bare}"]\n\tinsteadOf = https://github.com/e2e/b492g.git\n`)
  let repo = (await hq.api('repos', { path: dir })).json
  assert.deepEqual([repo.kind, repo.sync_ok], ['github', 0]); assert.match(repo.sync_detail, NONE); assert.match(repo.sync_detail, /can't reach b492g on GitHub/)
  assert.equal(sh(dir, 'for-each-ref', 'refs/remotes'), '', 'nothing fetched')
  let s = await hq.state()
  assert.ok(s.attention.some((a: any) => !a.resolved_at && a.kind === `repo_sync:${repo.id}` && NONE.test(a.detail)), 'a notice says what to do')
  assert.equal(s.defaults.github_env, null); assert.equal(s.settings.github_account, undefined)
  let r = await hq.api('features', { repoId: repo.id, title: 'b492', request: 'Build b492' }) // no work starts on it
  assert.notEqual(r.status, 200); assert.match(r.json.error, /b492g could not be brought up to date: No GitHub account is set for HQ/); assert.match(r.json.error, NONE)

  // New project: GitHub is refused (nothing made), a local one is made
  const setup = (await hq.api('repos/new-setup', {})).json; assert.deepEqual([setup.account, setup.githubReady], [null, false])
  const parent = path.join(hq.root, 'np'); fs.mkdirSync(parent)
  r = await hq.api('repos/new', { name: 'B492 shop', parent, github: true }); assert.equal(r.status, 400); assert.match(r.json.error, /so it can't make a GitHub repo/)
  assert.deepEqual(fs.readdirSync(parent), [])
  r = await hq.api('repos/new', { name: 'B492 notes', parent, github: false }); assert.equal(r.json.kind, 'local')
  assert.deepEqual(calls(), [], 'gh was never run')

  // The page: gh's own login, read from gh, then chosen. GitHub works as it, with gh's own folder
  assert.deepEqual((await hq.api('github-account', { look: true })).json, { own: 'b492-me' })
  r = await hq.api('github-account', { own: true, login: 'someone-else' }); assert.equal(r.status, 400); assert.match(r.json.error, /logged in as b492-me now, not someone-else/)
  r = await hq.api('github-account', { own: true, login: 'b492-me' }); assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.deepEqual((await hq.state()).settings.github_account, { account: 'b492-me', folder: null })
  repo = await waitFor('the repo fetched as the chosen account', async () => (await hq.state()).repos.find((x: any) => x.id === repo.id && x.sync_ok === 1))
  assert.match(repo.sync_detail, /up to date with GitHub/)
  assert.ok(dirs().every((d) => d === ''), 'gh\'s own folder: HQ set no GH_CONFIG_DIR')

  // A finished ticket is pushed as it
  const fr = await hq.api('features', { repoId: repo.id, title: 'b492', request: 'Build b492' }); assert.equal(fr.status, 200, JSON.stringify(fr.json))
  const t1 = (await hq.api('tickets', { featureId: fr.json.id, title: 'Orders', size: 'S', spec: 'Orders.' })).json
  r = await hq.api(`tickets/${t1.id}/launch`, {}); assert.equal(r.status, 200, JSON.stringify(r.json))
  const e = await waitFor('an engineer', async () => (await hq.state()).agents.find((a: any) => a.role === 'engineer' && a.ticket_id === t1.id && a.status === 'working'))
  const wt = path.join(dir, '.claude', 'worktrees', t1.key)
  fs.writeFileSync(path.join(wt, 'orders.txt'), 'x\n'); sh(wt, 'add', '.'); sh(wt, 'commit', '-qm', 'Orders')
  await hq.mcp(e.id, 'update_handoff', { kind: 'before_pr', text: 'done' })
  const done = await hq.mcp(e.id, 'open_pr', { title: 'Orders', body: 'Orders.\n\n## Deviations from approved plan\nNone' }); assert.equal(done.isError, false, done.text)
  const tk = async () => (await hq.state()).tickets.find((x: any) => x.id === t1.id)
  assert.deepEqual([(await tk()).status, (await tk()).pr_state], ['pr_ready', 'waiting'])
  assert.equal(sh(bare, 'rev-parse', `refs/heads/${(await tk()).branch}`), sh(dir, 'rev-parse', `refs/heads/${(await tk()).branch}`))

  // Stop using it: Make PR and Merge are refused in plain words, the watcher says it isn't looking, and gh isn't asked
  r = await hq.api('github-account', { forget: true }); assert.equal(r.status, 200)
  const before = calls().length
  r = await hq.api(`tickets/${t1.id}/make-pr`, {}); assert.notEqual(r.status, 200); assert.match(r.json.error, NONE); assert.match(r.json.error, /can't open a PR for T-01/)
  r = await hq.api(`tickets/${t1.id}/merge`, {}); assert.notEqual(r.status, 200); assert.match(r.json.error, NONE)
  const watch = await waitFor('the watcher\'s notice', async () => (await hq.state()).attention.find((a: any) => !a.resolved_at && a.kind === 'github_account'))
  assert.match(watch.detail, /so it can't check GitHub for the PRs of b492g: choose one/)
  assert.equal(calls().length, before, 'nothing asked of GitHub with no account')
  assert.deepEqual([(await tk()).status, (await tk()).pr_state], ['pr_ready', 'waiting'], 'the ticket is as it was')

  // Another account, in a gh folder of its own: checked with gh there, then used there and named
  const folder = path.join(hq.root, 'gh-b492-bot'); fs.mkdirSync(folder)
  gh.write({ ...gh.read(), logins: { [folder]: 'b492-bot' } })
  r = await hq.api('github-account', { account: 'other-bot', folder }); assert.equal(r.status, 400); assert.match(r.json.error, /logged in as b492-bot, not other-bot/)
  r = await hq.api('github-account', { account: 'b492-bot', folder }); assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.deepEqual(r.json.account, { account: 'b492-bot', folder, from: 'page' })
  await waitFor('the watcher\'s notice to go', async () => !(await hq.state()).attention.some((a: any) => !a.resolved_at && a.kind === 'github_account'))
  const at = dirs().length
  r = await hq.api(`tickets/${t1.id}/make-pr`, {}); assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal((await tk()).status, 'pr_open')
  assert.ok(dirs().slice(at).length && dirs().slice(at).every((d) => d === folder), 'gh ran with the chosen account\'s folder')
  await hq.api(`agents/${e.id}/stop`, {}).catch(() => {})
})

test('Bug 549: when gh\'s login in the chosen folder changes, HQ pushes and merges nothing and says so; switched back, it all works again', async () => {
  const folder = path.join(hq.root, 'gh-b549'); fs.mkdirSync(folder)
  gh.write({ ...gh.read(), logins: { ...gh.read().logins, [folder]: 'b549-a' } })
  let r = await hq.api('github-account', { account: 'b549-a', folder }); assert.equal(r.status, 200, JSON.stringify(r.json))
  const dir = hq.repo('b549g'), bare = path.join(hq.root, 'bare', 'b549g.git')
  sh(hq.root, 'clone', '-q', '--bare', dir, bare); sh(dir, 'remote', 'add', 'origin', 'git@github.com:e2e/b549g.git')
  fs.appendFileSync(path.join(hq.home, '.gitconfig'), `[url "file://${bare}"]\n\tinsteadOf = https://github.com/e2e/b549g.git\n`)
  const repo = (await hq.api('repos', { path: dir })).json; assert.equal(repo.sync_ok, 1, repo.sync_detail)
  const fr = await hq.api('features', { repoId: repo.id, title: 'b549', request: 'Build b549' }); assert.equal(fr.status, 200, JSON.stringify(fr.json))
  const tk = async (id: string) => (await hq.state()).tickets.find((x: any) => x.id === id)
  const finish = async (title: string) => {
    const t = (await hq.api('tickets', { featureId: fr.json.id, title, size: 'S', spec: `${title}.` })).json
    r = await hq.api(`tickets/${t.id}/launch`, {}); assert.equal(r.status, 200, JSON.stringify(r.json))
    const e = await waitFor(`an engineer on ${t.key}`, async () => (await hq.state()).agents.find((a: any) => a.role === 'engineer' && a.ticket_id === t.id && a.status === 'working'))
    const wt = path.join(dir, '.claude', 'worktrees', t.key)
    fs.writeFileSync(path.join(wt, `${t.key}.txt`), 'x\n'); sh(wt, 'add', '.'); sh(wt, 'commit', '-qm', title)
    await hq.mcp(e.id, 'update_handoff', { kind: 'before_pr', text: 'done' })
    return { t, e, done: await hq.mcp(e.id, 'open_pr', { title, body: `${title}.\n\n## Deviations from approved plan\nNone` }) }
  }
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const CHANGED = (what: string) => new RegExp(esc(`gh's login in ${folder} is now b549-b, not b549-a, the account HQ was set to act as, so HQ didn't ${what} as b549-b. `
    + `To go on as b549-a: GH_CONFIG_DIR=${folder} gh auth switch --user b549-a in a terminal, then try again.`).replace('BRANCH', 'hq/\\S+'))

  const a = await finish('Basket'); assert.equal(a.done.isError, false, a.done.text) // as b549-a: pushed
  const branch = (await tk(a.t.id)).branch; assert.equal(sh(bare, 'rev-parse', `refs/heads/${branch}`), sh(dir, 'rev-parse', `refs/heads/${branch}`))

  gh.write({ ...gh.read(), logins: { ...gh.read().logins, [folder]: 'b549-b' } }) // a gh auth switch in that folder
  const prsBefore = JSON.stringify(gh.read().prs), mainBefore = sh(bare, 'rev-parse', 'refs/heads/main')
  r = await hq.api(`tickets/${a.t.id}/merge`, {}); assert.notEqual(r.status, 200); assert.match(r.json.error, CHANGED(`push ${branch} to e2e/b549g`))
  r = await hq.api(`tickets/${a.t.id}/make-pr`, {}); assert.notEqual(r.status, 200); assert.match(r.json.error, CHANGED(`open a PR for ${branch} on e2e/b549g`))
  assert.equal(JSON.stringify(gh.read().prs), prsBefore, 'no PR opened'); assert.equal(gh.read().merged, undefined, 'nothing merged')
  assert.equal(sh(bare, 'rev-parse', 'refs/heads/main'), mainBefore)
  assert.deepEqual([(await tk(a.t.id)).status, (await tk(a.t.id)).pr_state], ['pr_ready', 'waiting'], 'the ticket is as it was')

  const b = await finish('Checkout'); assert.equal(b.done.isError, true); assert.match(b.done.text, /HQ could not push/) // the engineer is told to wait
  const note = await waitFor('the push notice', async () => (await hq.state()).attention.find((x: any) => !x.resolved_at && x.kind === 'push_failed' && x.ticket_id === b.t.id))
  assert.match(note.detail, CHANGED('push BRANCH to e2e/b549g')); assert.match(note.detail, /choose it in \+ Project → GitHub account…/)
  assert.equal(sh(bare, 'for-each-ref', `refs/heads/${(await tk(b.t.id)).branch}`), '', 'not pushed')

  gh.write({ ...gh.read(), logins: { ...gh.read().logins, [folder]: 'b549-a' } }) // switched back
  r = await hq.api(`tickets/${a.t.id}/merge`, {}); assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.equal((await tk(a.t.id)).status, 'merged'); assert.equal(gh.read().merged?.length, 1)
  for (const x of [a, b]) await hq.api(`agents/${x.e.id}/stop`, {}).catch(() => {})
})
