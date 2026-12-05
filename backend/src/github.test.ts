// GitHub plumbing: body cutting, opening a PR (with its link fallback), the "Create PR" link, PR-list parsing, and pushing (a local bare repo stands in for GitHub).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { compareUrl, createPr, decidingPr, fitBody, LOGIN_OK_MS, LoginChanged, mergePr, openOrLink, parsePrs, PR_BODY_MAX, prsForBranch, pushBranch } from './github.ts'

// A stand-in gh first on PATH (the real one is never run): `api user` answers with the login in FAKE/login (none: logged out); the writes answer as
// GitHub would. Every call is logged with its GH_CONFIG_DIR.
const FAKE = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-gh-fake-'))
fs.writeFileSync(path.join(FAKE, 'gh'), `#!/bin/sh\necho "$GH_CONFIG_DIR|$*" >> "${FAKE}/calls"\ncase "$1 $2" in\n`
  + `"api user") [ -s "${FAKE}/login" ] || { echo 'gh: Bad credentials (HTTP 401)' >&2; exit 1; }; cat "${FAKE}/login";;\n`
  + `"pr list") echo '[]';;\n*) case "$*" in *"/merge "*) echo ${'f'.repeat(40)};; *) echo '{"number":3,"url":"https://github.com/o/r/pull/3"}';; esac;;\nesac\n`, { mode: 0o755 })
process.env.PATH = `${FAKE}:${process.env.PATH}`
const loginIs = (l: string): void => fs.writeFileSync(path.join(FAKE, 'login'), l)
const calls = (): string[] => fs.existsSync(path.join(FAKE, 'calls')) ? fs.readFileSync(path.join(FAKE, 'calls'), 'utf8').split('\n').filter(Boolean) : []
loginIs('hq-e2e-bot')

const sh = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'hq-gh-'))

test('compareUrl: pre-filled, branch slashes kept, long bodies cut to fit', () => {
  const u = compareUrl('o/r', 'main', 'hq/ui-switch-up/UI-1-x', 'UI-1: tokens & fonts', 'Body\n## Deviations from approved plan\nNone')
  assert.ok(u.startsWith('https://github.com/o/r/compare/main...hq/ui-switch-up/UI-1-x?expand=1&title=UI-1%3A%20tokens%20%26%20fonts&body='))
  assert.match(decodeURIComponent(u.split('&body=')[1]!), /## Deviations from approved plan\nNone$/)
  const long = compareUrl('o/r', 'main', 'b', 't', 'x'.repeat(20_000))
  assert.ok(long.length <= 7000); assert.match(decodeURIComponent(long), /cut to fit/)
})

test('fitBody: bodies that fit are untouched; long ones are cut under the cap with a note', () => {
  const under = (s: string) => s.length <= PR_BODY_MAX
  assert.equal(fitBody('short\n## Deviations from approved plan\nNone', under), 'short\n## Deviations from approved plan\nNone')
  const cut = fitBody('y'.repeat(200_000), under)
  assert.ok(cut.length <= PR_BODY_MAX); assert.match(cut, /cut to fit; the full text is in the ticket handoff\)$/)
  assert.equal(fitBody('z'.repeat(50), (s) => s.length <= 5), '')
})

test('openOrLink: an opened PR is returned; a refusal falls back to the pre-filled link and the reason', async () => {
  const o = { ghConfigDir: '/nonexistent', account: 'hq-e2e-bot' }
  const ok = await openOrLink('o/r', 'main', 'hq/f/T-1-x', 'T-1: x', 'body', o, async () => ({ number: 7, url: 'https://github.com/o/r/pull/7', state: 'OPEN' }))
  assert.deepEqual(ok, { pr: { number: 7, url: 'https://github.com/o/r/pull/7', state: 'OPEN' } })
  const no = await openOrLink('o/r', 'main', 'hq/f/T-1-x', 'T-1: x', 'body', o, async () => { throw new Error("hq-e2e-bot can't open PRs on o/r: give it Write access") })
  assert.ok('link' in no && no.link.startsWith('https://github.com/o/r/compare/main...hq/f/T-1-x?expand=1&title=T-1%3A%20x&body=body'))
  assert.ok('error' in no && /can't open PRs/.test(no.error))
})

test('parsePrs / decidingPr: merged beats open beats closed', () => {
  assert.deepEqual(parsePrs(''), [])
  const prs = parsePrs(JSON.stringify([{ number: 3, url: 'u3', state: 'CLOSED' }, { number: 5, url: 'u5', state: 'OPEN' }, { number: 4, url: 'u4', state: 'MERGED' }, { bogus: 1 }]))
  assert.deepEqual(prs.map((p) => p.number), [5, 4, 3])
  assert.equal(decidingPr(prs)?.number, 4)
  assert.equal(decidingPr(prs.filter((p) => p.state !== 'MERGED'))?.number, 5)
  assert.equal(decidingPr([{ number: 3, url: 'u3', state: 'CLOSED' }])?.state, 'CLOSED')
  assert.equal(decidingPr([]), null)
  assert.equal(parsePrs(JSON.stringify([{ number: 7, url: 'u7', state: 'OPEN', mergeable: 'CONFLICTING' }]))[0]!.mergeable, 'CONFLICTING') // the early warning reads it
})

test('pushBranch pushes the ticket branch and never overwrites a different one', async () => {
  const root = tmp(); const bare = path.join(root, 'r.git'); const repo = path.join(root, 'repo')
  sh(root, 'init', '--bare', '-b', 'main', bare); sh(root, 'init', '-b', 'main', repo)
  fs.writeFileSync(path.join(repo, 'a'), '1'); sh(repo, 'add', '.'); sh(repo, 'commit', '-m', 'one'); sh(repo, 'checkout', '-b', 'hq/f/T-1-x')
  fs.writeFileSync(path.join(repo, 'a'), '2'); sh(repo, 'commit', '-am', 'two')
  const o = { ghConfigDir: '/nonexistent', account: 'hq-e2e-bot', pushUrl: bare }
  await pushBranch(repo, 'o/r', 'hq/f/T-1-x', o)
  assert.equal(sh(bare, 'rev-parse', 'refs/heads/hq/f/T-1-x'), sh(repo, 'rev-parse', 'HEAD'))
  sh(repo, 'commit', '--amend', '-m', 'rewritten')
  await assert.rejects(pushBranch(repo, 'o/r', 'hq/f/T-1-x', o), /won't overwrite/)
})

/** A repo with a ticket branch one commit ahead, and a bare repo standing in for GitHub. */
function pushable(): { repo: string; bare: string } {
  const root = tmp(); const bare = path.join(root, 'r.git'); const repo = path.join(root, 'repo')
  sh(root, 'init', '--bare', '-b', 'main', bare); sh(root, 'init', '-b', 'main', repo)
  fs.writeFileSync(path.join(repo, 'a'), '1'); sh(repo, 'add', '.'); sh(repo, 'commit', '-m', 'one'); sh(repo, 'checkout', '-b', 'hq/f/T-2-y')
  fs.writeFileSync(path.join(repo, 'a'), '2'); sh(repo, 'commit', '-am', 'two')
  return { repo, bare }
}
const writes = (from: number): string[] => calls().slice(from).filter((c) => !c.includes('|api user'))

test('Bug 549: when gh\'s login is no longer the chosen account, HQ pushes, opens and merges nothing, and says what changed and what to do', async () => {
  const dir = tmp(), o = { ghConfigDir: dir, account: 'b549-a' }, { repo, bare } = pushable()
  loginIs('b549-b') // a gh auth switch in the account's folder
  const at = calls().length
  const changed = (what: string) => (e: Error) => e instanceof LoginChanged && e.message === `gh's login in ${dir} is now b549-b, not b549-a, the account HQ was set to act as, `
    + `so HQ didn't ${what} as b549-b. To go on as b549-a: GH_CONFIG_DIR=${dir} gh auth switch --user b549-a in a terminal, then try again. `
    + 'To act as b549-b instead: choose it in + Project → GitHub account… (or in HQ_GITHUB_ACCOUNT, if HQ\'s start command sets it).'
  await assert.rejects(pushBranch(repo, 'o/r', 'hq/f/T-2-y', { ...o, pushUrl: bare }), changed('push hq/f/T-2-y to o/r'))
  assert.equal(sh(bare, 'for-each-ref', 'refs/heads'), '', 'nothing pushed')
  await assert.rejects(createPr('o/r', 'main', 'hq/f/T-2-y', 'T-2', 'body', o), changed('open a PR for hq/f/T-2-y on o/r'))
  await assert.rejects(openOrLink('o/r', 'main', 'hq/f/T-2-y', 'T-2', 'body', o), LoginChanged, 'no "Create PR" link: GitHub\'s form is not what is wrong')
  await assert.rejects(mergePr('o/r', 3, o), changed('merge PR #3 on o/r'))
  assert.deepEqual(writes(at), [], 'gh was asked who it is, nothing else')
  assert.ok(calls().slice(at).every((c) => c.startsWith(`${dir}|`)), 'asked in the chosen account\'s folder')

  fs.rmSync(path.join(FAKE, 'login')) // logged out there
  await assert.rejects(pushBranch(repo, 'o/r', 'hq/f/T-2-y', { ...o, pushUrl: bare }), (e: Error) => e instanceof LoginChanged
    && e.message === `gh can't say which account it's logged in as in ${dir} (logged out, or GitHub can't be reached), so HQ didn't push hq/f/T-2-y to o/r as b549-a. `
    + `Check in a terminal: GH_CONFIG_DIR=${dir} gh auth status. Once gh is logged in as b549-a again, try again.`)
  // the user's own login (gh's own folder): no folder named, no GH_CONFIG_DIR in the command
  loginIs('b549-b')
  await assert.rejects(mergePr('o/r', 3, { ghConfigDir: null, account: 'b549-a' }),
    (e: Error) => /^gh's login is now b549-b, not b549-a, .* To go on as b549-a: gh auth switch --user b549-a in a terminal/.test(e.message))
  assert.equal(sh(bare, 'for-each-ref', 'refs/heads'), '', 'still nothing pushed')
})

test('Bug 549: the right login still pushes, opens and merges; GitHub logins ignore case; reads don\'t ask; a match is kept a few seconds only', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const dir = tmp(), o = { ghConfigDir: dir, account: 'B549-A' }, { repo, bare } = pushable()
  loginIs('b549-a')
  const at = calls().length
  await pushBranch(repo, 'o/r', 'hq/f/T-2-y', { ...o, pushUrl: bare })
  assert.equal(sh(bare, 'rev-parse', 'refs/heads/hq/f/T-2-y'), sh(repo, 'rev-parse', 'HEAD'))
  assert.deepEqual(await createPr('o/r', 'main', 'hq/f/T-2-y', 'T-2', 'body', o), { number: 3, url: 'https://github.com/o/r/pull/3', state: 'OPEN' })
  assert.equal(await mergePr('o/r', 3, o), 'f'.repeat(40))
  assert.equal(calls().slice(at).filter((c) => c.includes('|api user')).length, 1, 'push, PR and merge in a row ask gh once')
  const read = calls().length; await prsForBranch('o/r', 'hq/f/T-2-y', o)
  assert.deepEqual(calls().slice(read).map((c) => c.split('|')[1]!.split(' ').slice(0, 2).join(' ')), ['pr list'], 'a read asks nothing more')

  loginIs('b549-b') // switched just after: within the few seconds the match is kept, then asked again
  t.mock.timers.tick(LOGIN_OK_MS - 1); assert.equal(await mergePr('o/r', 3, o), 'f'.repeat(40))
  t.mock.timers.tick(2); await assert.rejects(mergePr('o/r', 3, o), LoginChanged)
  loginIs('b549-a'); assert.equal(await mergePr('o/r', 3, o), 'f'.repeat(40), 'switched back: works again')
})
