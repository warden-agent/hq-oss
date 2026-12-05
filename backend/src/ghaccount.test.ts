// Bug 492: HQ has no GitHub account of its own. Until the user chooses one (HQ_GITHUB_ACCOUNT, or the page), it does nothing on GitHub and
// says so; a chosen one is checked with gh (a stand-in here: nothing runs gh) and named in HQ's words. Temp HQ_HOME and fake HOME.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b492-')))
process.env.HQ_HOME = path.join(scratch, 'hq')
process.env.HOME = path.join(scratch, 'home'); fs.mkdirSync(process.env.HOME)
for (const k of ['HQ_GITHUB_ACCOUNT', 'HQ_GH_CONFIG_DIR', 'GH_CONFIG_DIR', 'XDG_CONFIG_HOME']) delete process.env[k]
const { migrate, setSetting } = await import('./db.ts')
migrate()
const g = await import('./ghaccount.ts')
const { syncCheckout } = await import('./reposync.ts')
const { createProject } = await import('./newproject.ts')
const { addRepo } = await import('./repos.ts')

beforeEach(() => { delete process.env.HQ_GITHUB_ACCOUNT; delete process.env.HQ_GH_CONFIG_DIR; setSetting('github_account', null) })
/** gh as a stand-in: the login it has in each folder (null: gh's own), and every folder it was asked about. */
const fakeGh = (logins: Record<string, string | null>) => {
  const asked: (string | null)[] = []
  return { asked, login: async (o: { ghConfigDir: string | null }) => { asked.push(o.ghConfigDir); return logins[o.ghConfigDir ?? 'own'] ?? null } }
}

test('Bug 492: no account by default: GitHub work is refused in plain words, and no name is made up', () => {
  assert.equal(g.githubAccount(), null); assert.equal(g.ghOptsOrNull(), null)
  assert.throws(() => g.ghOpts('push T-2\'s branch'), (e: Error) => e instanceof g.NoGithubAccount
    && e.message === "No GitHub account is set for HQ, so it can't push T-2's branch: choose one in + Project → GitHub account…, or start HQ with HQ_GITHUB_ACCOUNT set.")
  assert.match(g.noAccount(), /^No GitHub account is set for HQ, so it can't work on GitHub: /)
})

test('Bug 492: HQ_GITHUB_ACCOUNT sets it, with its gh folder or gh\'s own, and wins over the page\'s', () => {
  setSetting('github_account', { account: 'page-pick', folder: null })
  assert.deepEqual(g.githubAccount(), { account: 'page-pick', folder: null, from: 'page' })
  process.env.HQ_GITHUB_ACCOUNT = 'env-bot'
  assert.deepEqual(g.githubAccount(), { account: 'env-bot', folder: null, from: 'env' })
  process.env.HQ_GH_CONFIG_DIR = '~/.config/gh-env-bot'
  assert.deepEqual(g.ghOpts(), { account: 'env-bot', ghConfigDir: path.join(process.env.HOME!, '.config', 'gh-env-bot') })
  process.env.HQ_GITHUB_ACCOUNT = '  '; assert.equal(g.githubAccount()?.from, 'page', 'a blank one is no account')
})

test('Bug 492: the page chooses the user\'s own gh login, read from gh: never one gh didn\'t give', async () => {
  const gh = fakeGh({ own: 'Me-Myself' })
  assert.equal(await g.ownLogin(gh.login), 'Me-Myself')
  await assert.rejects(g.chooseAccount({ own: true, login: 'someone-else' }, gh.login), /gh is logged in as Me-Myself now, not someone-else/)
  assert.equal(g.githubAccount(), null)
  assert.deepEqual(await g.chooseAccount({ own: true, login: 'me-myself' }, gh.login), { account: 'Me-Myself', folder: null, from: 'page' })
  assert.deepEqual(g.ghOpts(), { account: 'Me-Myself', ghConfigDir: null }) // null: gh's own folder, so HQ sets no GH_CONFIG_DIR
  assert.deepEqual(gh.asked, [null, null, null])
  await assert.rejects(g.chooseAccount({ own: true }, fakeGh({}).login), /gh can't say which account it's logged in as/)
  assert.equal(g.githubAccount()?.account, 'Me-Myself', 'a refused choice keeps the one before')
})

test('Bug 492: another account: its login and gh folder, checked with gh in that folder before it is saved', async () => {
  const dir = path.join(scratch, 'gh-made-up-bot'); fs.mkdirSync(dir)
  const gh = fakeGh({ [dir]: 'made-up-bot' })
  await assert.rejects(g.chooseAccount({ account: 'bad name!', folder: dir }, gh.login), /GitHub login/)
  await assert.rejects(g.chooseAccount({ account: '-x', folder: dir }, gh.login), /GitHub login/)
  await assert.rejects(g.chooseAccount({ account: 'made-up-bot', folder: '' }, gh.login), /Give the folder/)
  await assert.rejects(g.chooseAccount({ account: 'made-up-bot', folder: path.join(scratch, 'nope') }, gh.login), /isn't a folder/)
  await assert.rejects(g.chooseAccount({ account: 'other-bot', folder: dir }, gh.login), /logged in as made-up-bot, not other-bot/)
  await assert.rejects(g.chooseAccount({ account: 'made-up-bot', folder: scratch }, gh.login), /gh isn't logged in in/)
  assert.equal(g.githubAccount(), null, 'nothing refused was saved')
  assert.deepEqual(await g.chooseAccount({ account: '@Made-Up-Bot', folder: dir }, gh.login), { account: 'made-up-bot', folder: dir, from: 'page' })
  assert.ok(g.ghFolders().includes(dir), 'its folder is hidden from agents and test runs')
  g.forgetAccount(); assert.equal(g.githubAccount(), null)
  assert.ok(!g.ghFolders().includes(dir))
})

test('Bug 492: while HQ_GITHUB_ACCOUNT sets it, the page can\'t change it', async () => {
  process.env.HQ_GITHUB_ACCOUNT = 'env-bot'
  await assert.rejects(g.chooseAccount({ own: true }, fakeGh({ own: 'me' }).login), /HQ_GITHUB_ACCOUNT in HQ's start command/)
  assert.throws(() => g.forgetAccount(), /HQ_GITHUB_ACCOUNT/)
})

test('Bug 492: gh\'s own folder is always hidden, wherever gh keeps it, whichever account HQ uses (and with none)', () => {
  const home = '/h'
  assert.deepEqual(g.ownGhFolders({}, home), ['/h/.config/gh'])
  assert.deepEqual(g.ownGhFolders({ GH_CONFIG_DIR: '/x/gh', XDG_CONFIG_HOME: '/y' }, home), ['/x/gh', '/y/gh', '/h/.config/gh'])
  assert.deepEqual(g.ownGhFolders({ GH_CONFIG_DIR: 'relative' }, home), ['/h/.config/gh'])
  assert.ok(g.ghFolders().includes(path.join(process.env.HOME!, '.config', 'gh')))
})

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
test('Bug 492: with no account a GitHub repo isn\'t fetched (no network call) and says why; a local repo syncs as ever', async () => {
  const bare = path.join(scratch, 'b492s.git'), dir = path.join(scratch, 'b492s')
  git(scratch, 'init', '-q', '--bare', '-b', 'main', bare); fs.mkdirSync(dir); git(dir, 'init', '-q', '-b', 'main')
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one'); git(dir, 'push', '-q', bare, 'main')
  const local = await syncCheckout(dir, null); assert.deepEqual([local.kind, local.ok], ['local', true])
  git(dir, 'remote', 'add', 'origin', 'https://github.com/made-up/b492s.git')
  // If HQ fetched, git would go to this bare repo instead of github.com, and origin/main would appear
  const r = await syncCheckout(dir, null, g.noAccount('reach b492s on GitHub'))
  assert.deepEqual([r.kind, r.ok, r.status, r.slug], ['github', false, 'error', 'made-up/b492s'])
  assert.match(r.detail, /^No GitHub account is set for HQ, so it can't reach b492s on GitHub: choose one in \+ Project → GitHub account…/)
  assert.equal(git(dir, 'for-each-ref', 'refs/remotes'), '', 'nothing was fetched')
  const repo = await addRepo(dir)
  assert.deepEqual([repo.kind, repo.sync_ok, repo.can_push], ['github', 0, null])
  assert.match(repo.sync_detail ?? '', /No GitHub account is set for HQ, so it can't reach b492s on GitHub/)
})

test('Bug 492: New project on GitHub with no account is refused before anything is made; a local one is made as ever', async () => {
  const parent = fs.mkdtempSync(path.join(scratch, 'np-')), calls: string[] = []
  const d = { createRepo: async (n: string) => { calls.push(n); return { slug: `x/${n}`, ownerId: 1 } }, deleteRepo: async () => '', push: async () => {}, add: addRepo }
  await assert.rejects(createProject('Shop', parent, true, d), /^Error: No GitHub account is set for HQ, so it can't make a GitHub repo: /)
  assert.deepEqual([calls, fs.readdirSync(parent)], [[], []])
  assert.equal((await createProject('Shop', parent, false, d)).kind, 'local'); assert.deepEqual(calls, [])
})
