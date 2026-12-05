// Bug 517: HQ's package caches: a folder of HQ's own, checked every time, with one folder per project in it.
import { after, test } from 'node:test'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-cachedirs-')))
after(() => { execFileSync('chmod', ['-R', 'u+w', tmp]); fs.rmSync(tmp, { recursive: true, force: true }) }) // Go's folders below are read-only
process.env.HQ_HOME = path.join(tmp, 'hq'); process.env.HQ_ENGINEER_CACHE = path.join(tmp, 'cache')
const { ENGINEER_CACHE } = await import('./config.ts')
const { cacheRootProblem, folderProblem, projectCache, projectKey, runProject, sweepProjectCaches, dropProjectCache, ownLockDirs, testCheckoutOf } = await import('./cachedirs.ts')
const away = path.join(tmp, 'cache-away')
/** `fn` with ENGINEER_CACHE replaced by `put` (a link, a file), then the folder as it was. */
const instead = (put: () => void, fn: () => void) => {
  if (fs.existsSync(ENGINEER_CACHE)) fs.renameSync(ENGINEER_CACHE, away)
  try { put(); fn() } finally { fs.rmSync(ENGINEER_CACHE, { recursive: true, force: true }); if (fs.existsSync(away)) fs.renameSync(away, ENGINEER_CACHE) }
}

test('Bug 517: the cache folder is HQ\'s own: made private at start-up; a link, a file or another user\'s is refused in words that name it', () => {
  assert.equal(path.basename(ENGINEER_CACHE), 'cache'); assert.equal(path.dirname(ENGINEER_CACHE), tmp)
  assert.equal(cacheRootProblem(), null); const s = fs.lstatSync(ENGINEER_CACHE); assert.ok(s.isDirectory()); assert.equal(s.mode & 0o777, 0o700)
  fs.chmodSync(ENGINEER_CACHE, 0o755); assert.equal(cacheRootProblem(), null); assert.equal(fs.statSync(ENGINEER_CACHE).mode & 0o777, 0o700, 'ours, open to others: private again')
  const decoy = fs.mkdtempSync(path.join(tmp, 'decoy-'))
  instead(() => fs.symlinkSync(decoy, ENGINEER_CACHE), () => {
    assert.equal(cacheRootProblem(), `HQ's package cache folder ${ENGINEER_CACHE} isn't one HQ can use: it is a link to another place, not a folder HQ made. Remove `
      + 'it (or set HQ_ENGINEER_CACHE to a new folder) and start HQ again: every sandboxed install and test run would read what is in it.')
    assert.throws(() => projectCache(path.join(tmp, 'p')), /it is a link to another place/); assert.deepEqual(fs.readdirSync(decoy), [], 'nothing made where it points')
  })
  instead(() => fs.writeFileSync(ENGINEER_CACHE, ''), () => assert.match(cacheRootProblem()!, /isn't one HQ can use: it is a file, not a folder\./))
  // another user's folder (Linux: someone made it in /tmp first): only root can make one, so a folder of the machine's own stands in, looked at, never changed
  const theirs = ['/var/empty', '/usr/share', '/usr'].find((d) => { try { return fs.lstatSync(d).isDirectory() && fs.lstatSync(d).uid !== process.getuid!() } catch { return false } })
  if (theirs) assert.match(folderProblem(theirs)!, /^it belongs to another user \(user id \d+\), who could put programs in it for HQ's runs to start$/)
})
test('Bug 517: each project gets a folder of its own (and one for its runs with the network off), checked at each use; a link in its place is put back, never followed', () => {
  const a = path.join(tmp, 'proj-a'), b = path.join(tmp, 'proj-b'); fs.mkdirSync(a); fs.mkdirSync(b); fs.symlinkSync(a, path.join(tmp, 'link-a'))
  const A = projectCache(a), B = projectCache(b)
  assert.notEqual(A, B); assert.equal(path.dirname(A), ENGINEER_CACHE); assert.equal(path.basename(A), projectKey(a)); assert.match(path.basename(A), /^[0-9a-f]{8}$/)
  assert.equal(projectCache(path.join(tmp, 'link-a')), A, 'a project reached through a link: its real path\'s')
  assert.equal(projectCache(a, 'off'), `${A}-off`); assert.equal(fs.statSync(A).mode & 0o777, 0o700)
  fs.writeFileSync(path.join(A, 'a.txt'), 'A\'s'); fs.rmSync(B, { recursive: true }); fs.symlinkSync(A, B) // an engineer of B swapped its folder for a link to A's
  assert.equal(projectCache(b), B); assert.ok(fs.lstatSync(B).isDirectory()); assert.deepEqual(fs.readdirSync(B), [], 'a folder of its own again')
  assert.deepEqual(fs.readdirSync(A), ['a.txt'], 'where the link pointed is untouched')
  fs.rmSync(B, { recursive: true }); fs.writeFileSync(B, ''); assert.equal(projectCache(b), B); assert.ok(fs.lstatSync(B).isDirectory(), 'a file there too')
})
test('Bug 517: a run\'s project is the one whose test checkout it runs in, or a folder inside one; any other folder has none', () => {
  const r = path.join(tmp, 'my repo')
  assert.equal(runProject(path.join(r, '.claude', 'worktrees', 'hq-test-T1-main')), r)
  assert.equal(runProject(path.join(r, '.claude', 'worktrees', 'hq-test-T1', 'web', 'app')), r, 'a workspace member\'s install')
  for (const no of [r, path.join(r, '.claude', 'worktrees', 'T-01'), path.join(r, 'hq-test-x'), path.join(r, 'worktrees', 'hq-test-x'), '/', tmp]) assert.equal(runProject(no), null, no)
})
// Bug 540: the sandbox's rules hid the main checkout only for a run at a test checkout's top; one in a folder of it (a workspace member's install) hid the
// home alone. The checkout and its main checkout are now read the same way from any folder in it, and HQ's own folder outermost: below the top, names are
// the branch's
test('Bug 540: a run\'s test checkout and main checkout, from its top or any folder in it; the outermost of HQ\'s; none for other folders', () => {
  const r = path.join(tmp, 'my repo'), top = path.join(r, '.claude', 'worktrees', 'hq-test-B540')
  for (const at of [top, path.join(top, 'web'), path.join(top, 'apps', 'web', 'src'), `${top}/web/`]) assert.deepEqual(testCheckoutOf(at), { top, repo: r }, at)
  assert.deepEqual(testCheckoutOf(path.join(top, 'x', '.claude', 'worktrees', 'hq-test-y', 'web')), { top, repo: r }, 'a folder of the branch\'s named like HQ\'s')
  const ticket = path.join(r, '.claude', 'worktrees', 'T-01'), inner = path.join(ticket, '.claude', 'worktrees', 'hq-test-B540') // a project kept in a ticket's worktree
  assert.deepEqual(testCheckoutOf(path.join(inner, 'web')), { top: inner, repo: ticket })
  for (const no of [r, ticket, path.join(r, '.claude', 'worktrees'), path.join(r, 'hq-test-x'), '/.claude/worktrees/hq-test-x', '/.claude/worktrees/hq-test-x/web', '/', tmp])
    assert.equal(testCheckoutOf(no), null, no)
})
test('Bug 517: a removed project\'s caches go (Go\'s read-only ones too), at start-up and when it is removed; the projects HQ has, and anything else there, stay', async () => {
  const keep = path.join(tmp, 'keep'), gone = path.join(tmp, 'gone'), later = path.join(tmp, 'later'); for (const d of [keep, gone, later]) fs.mkdirSync(d)
  for (const p of [keep, gone, later]) for (const part of ['', 'off'] as const) {
    const d = path.join(projectCache(p, part), 'gomod', 'x@v1'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'f.go'), ''); fs.chmodSync(path.join(d, 'f.go'), 0o444)
    fs.chmodSync(d, 0o555)
  }
  fs.mkdirSync(path.join(ENGINEER_CACHE, 'not-a-project'))
  const names = sweepProjectCaches([keep, later]) // the other tests' projects go too: HQ doesn't have them
  for (const n of [projectKey(gone), `${projectKey(gone)}-off`]) assert.ok(names.includes(n), n)
  for (const n of [projectKey(keep), `${projectKey(keep)}-off`, projectKey(later), 'not-a-project']) assert.ok(!names.includes(n), n)
  const until = async (ok: () => boolean) => { const t0 = Date.now(); while (!ok()) { assert.ok(Date.now() - t0 < 10_000, 'removed in the background'); await new Promise((r) => setTimeout(r, 20)) } }
  await until(() => names.every((n) => !fs.existsSync(path.join(ENGINEER_CACHE, n))))
  for (const d of [projectKey(keep), `${projectKey(keep)}-off`, projectKey(later), 'not-a-project']) assert.ok(fs.existsSync(path.join(ENGINEER_CACHE, d)), d)
  await dropProjectCache(later)
  for (const d of [projectKey(later), `${projectKey(later)}-off`]) assert.equal(fs.existsSync(path.join(ENGINEER_CACHE, d)), false, d)
  assert.ok(fs.existsSync(path.join(ENGINEER_CACHE, projectKey(keep))))
})
test('Bug 517: pnpm\'s lock folders are given only as private folders of the user\'s own: a link or a file there is put back as a folder', () => {
  const d = fs.mkdtempSync(path.join(tmp, 'locks-')), [made, linked, kept, filed] = ['a', 'b', 'c', 'd'].map((n) => path.join(d, n)) as [string, string, string, string]
  const decoy = fs.mkdtempSync(path.join(tmp, 'decoy-')); fs.symlinkSync(decoy, linked); fs.mkdirSync(kept, { mode: 0o755 }); fs.writeFileSync(path.join(kept, 'x.lock'), '')
  fs.writeFileSync(filed, '')
  assert.deepEqual(ownLockDirs([made, linked, kept, filed]), [made, linked, kept, filed])
  for (const f of [made, linked, kept, filed]) { const s = fs.lstatSync(f); assert.ok(s.isDirectory(), f); assert.equal(s.mode & 0o777, 0o700, f) }
  assert.deepEqual(fs.readdirSync(kept), ['x.lock'], 'what pnpm keeps there stays'); assert.deepEqual(fs.readdirSync(decoy), [])
})
