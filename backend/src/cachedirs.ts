// Bug 517: where HQ's sandboxed runs and engineers keep the packages they download. One folder of HQ's own (ENGINEER_CACHE, config.ts), checked every time
// a path in it goes into a sandbox's rules, with one folder per project in it: what an engineer or a test run of one project leaves there (a cargo
// config.toml, a Corepack shim, a Go build output) is never read by another project's. Kept out of the home: an engineer's sandbox ignores a place to
// write under a place it may not read (spike 2026-10-29).
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { ENGINEER_CACHE } from './config.ts'
import { HQ_FOLDERS } from './names.ts'
import { real } from './util.ts'

const myUid = (): number => process.getuid?.() ?? 0
/** Why `d` isn't a folder of HQ's own, made by it and private to it: a link, a file, another user's. null when it is (a folder of ours others may look in
 *  is made private again). Never followed: a link put there is refused, never taken for where it points. */
function notOurs(d: string): string | null {
  let s: fs.Stats
  try { s = fs.lstatSync(d) } catch (e) { return `HQ can't look at it (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})` }
  if (s.isSymbolicLink()) return 'it is a link to another place, not a folder HQ made'
  if (!s.isDirectory()) return 'it is a file, not a folder'
  if (s.uid !== myUid()) return `it belongs to another user (user id ${s.uid}), who could put programs in it for HQ's runs to start`
  if (s.mode & 0o077) try { fs.chmodSync(d, 0o700) } catch (e) { return `HQ couldn't make it private (${(e as Error).message})` }
  return null
}
/** Makes `d` (its parent must be there) unless it is there already, then notOurs. `heal`: a link or a file of the user's own in its place is removed (never
 *  followed) and the folder made again: in a folder of HQ's own only a sandboxed run of the user's could have put it there (an engineer may write its project's
 *  cache folder, so it can replace it). */
function ownFolder(d: string, heal = false): string | null {
  try { fs.mkdirSync(d, { mode: 0o700 }) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return `HQ couldn't make it (${(e as Error).message})` }
  if (heal) {
    try { const s = fs.lstatSync(d); if (!s.isDirectory() && s.uid === myUid()) { fs.unlinkSync(d); fs.mkdirSync(d, { mode: 0o700 }) } } catch { /* notOurs says why */ }
  }
  return notOurs(d)
}
/** Why the folder `d`, there already, can't hold HQ's caches (notOurs), for tests. */
export const folderProblem = (d: string): string | null => notOurs(d)
const words = (d: string, why: string): string => `HQ's package cache folder ${d} isn't one HQ can use: ${why}. Remove it (or set HQ_ENGINEER_CACHE to `
  + 'a new folder) and start HQ again: every sandboxed install and test run would read what is in it.'
/** Why HQ can't keep its package caches in ENGINEER_CACHE, in words for the user, or null when it can (made now when it isn't there). At start-up: HQ
 *  never runs half-started, and on Linux another user can make that folder in /tmp before HQ does. */
export function cacheRootProblem(): string | null {
  try { fs.mkdirSync(path.dirname(ENGINEER_CACHE), { recursive: true }) } catch { /* ownFolder says why */ }
  const why = ownFolder(ENGINEER_CACHE); return why ? words(ENGINEER_CACHE, why) : null
}
/** The name of a project's folder in ENGINEER_CACHE: from its main checkout's real path, short (a cache's paths go into tools' own long ones). */
export const projectKey = (repoPath: string): string => createHash('sha256').update(real(path.resolve(repoPath))).digest('hex').slice(0, 8)
/** The project's own cache folder (`off`: the one only its runs with the network off see, testrun.ts runCache), checked: made (and ENGINEER_CACHE with
 *  it) if it isn't there, put back as a folder when a link or a file of the user's took its place (ownFolder `heal`), refused (an Error in words for the
 *  user) when ENGINEER_CACHE isn't a private folder of HQ's own, or it isn't and can't be made one. Checked again at each use: an engineer of the project
 *  can write its folder, and so replace it with a link meanwhile, which the next run's rules would otherwise name as where it may write (Bug 489's handoff). */
export function projectCache(repoPath: string, part: '' | 'off' = ''): string {
  const top = ownFolder(ENGINEER_CACHE); if (top) throw new Error(words(ENGINEER_CACHE, top))
  const d = path.join(ENGINEER_CACHE, `${projectKey(repoPath)}${part && `-${part}`}`), why = ownFolder(d, true)
  if (why) throw new Error(words(d, why))
  return d
}
/** The test checkout HQ made that a sandboxed run is in (`<repo>/.claude/worktrees/hq-test-*`, testrun.ts testWorktree), at its top or in any folder under it
 *  (a workspace member's install, `<top>/web`), and the project's main checkout (`repo`), from the path alone. Bug 540: the outermost such folder on the
 *  path: below the checkout's top every name is the branch's (a part's folder could be `x/.claude/worktrees/hq-test-y`), and the rules built on this hide
 *  the main checkout. null for any other folder, and for a main checkout that would be the root folder. */
export function testCheckoutOf(cwd: string): { top: string; repo: string } | null {
  const parts = path.resolve(cwd).split(path.sep)
  for (let i = 2; i + 2 < parts.length; i++) {
    if (parts[i] === '.claude' && parts[i + 1] === 'worktrees' && parts[i + 2]!.startsWith(HQ_FOLDERS.test)) {
      return { top: parts.slice(0, i + 3).join(path.sep), repo: parts.slice(0, i).join(path.sep) }
    }
  }
  return null
}
/** The project a sandboxed run belongs to, from the folder HQ starts it in (testCheckoutOf): null for any other folder: such a run gets no shared cache. */
export const runProject = (cwd: string): string | null => testCheckoutOf(cwd)?.repo ?? null
/** Removes a cache folder, in the background: it can be large, and Go makes what it downloads read-only, which a plain rm can't remove. Each folder in it is
 *  made writable first, by itself (lstat: never through a link). */
async function removeCache(d: string): Promise<void> {
  const open = async (p: string): Promise<void> => {
    const s = await fs.promises.lstat(p).catch(() => null); if (!s?.isDirectory()) return
    if ((s.mode & 0o700) !== 0o700) await fs.promises.chmod(p, s.mode | 0o700).catch(() => {})
    for (const n of await fs.promises.readdir(p).catch(() => [] as string[])) await open(path.join(p, n))
  }
  await open(d); await fs.promises.rm(d, { recursive: true, force: true })
}
const KEY = /^([0-9a-f]{8})(-off)?$/
/** Removes the cache folders of projects HQ no longer has (`keep`: the main checkouts of those it has), in the background. Only folders named as
 *  projectCache names them; ENGINEER_CACHE is this HQ's own (named by its home, config.ts), so no other HQ's project is among them. What it removes. */
export function sweepProjectCaches(keep: string[]): string[] {
  if (notOurs(ENGINEER_CACHE)) return []
  const mine = new Set(keep.map(projectKey)), gone = fs.readdirSync(ENGINEER_CACHE).filter((n) => { const m = KEY.exec(n); return m && !mine.has(m[1]!) })
  for (const n of gone) void removeCache(path.join(ENGINEER_CACHE, n)).catch(() => { /* the next start */ })
  return gone
}
/** A removed project's cache folders go with it (in the background). */
export function dropProjectCache(repoPath: string): Promise<void> {
  if (notOurs(ENGINEER_CACHE)) return Promise.resolve()
  const k = projectKey(repoPath)
  return Promise.all([k, `${k}-off`].map((n) => removeCache(path.join(ENGINEER_CACHE, n)))).then(() => {}, () => { /* swept at the next start */ })
}
/** Bug 455: pnpm 12 keeps its lock files in these folders of /tmp, by that fixed name (not $TMPDIR, nor next to the store), shared by every pnpm 12 of the
 *  user, which is what makes two installs into one store safe. An agent's sandbox writes only its own temp folder there, so every install failed with
 *  ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK "Operation not permitted", whatever the store (real engineer on 2.1.322; pnpm 10 and 11 keep no locks
 *  there). By the real path, which the sandbox compares (Bug 59). */
export const pnpmLockDirs = (): string[] => ['pnpm-store-operation-locks', 'pnpm-dir-locks', 'pnpm-verify-deps-install-locks']
  .map((n) => path.join(real('/tmp'), `${n}-${myUid()}`))
/** Bug 517: pnpm's lock folders as a sandboxed install or engineer may be given them: each a private folder of the user's own, made now when it isn't there.
 *  A run that may write in one could swap it for a link, and the user's own pnpm would then put its lock files where that points: a link or a file of the
 *  user's there is put back as a folder; one of another user's is left out (pnpm 12 then can't lock there, and says so). */
export function ownLockDirs(dirs: string[] = pnpmLockDirs()): string[] {
  return dirs.filter((d) => !ownFolder(d, true))
}
