// Try it (Bug 22): the preview can run a finished ticket's worktree before the user merges it. The tried app gets a copy of the
// main checkout's own data (git-ignored files such as a data/ folder), so the user sees their own data, not the engineer's test
// items; what they do while trying never touches main's copy.
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { git } from './reposync.ts'
import { copyPackages } from './worktrees.ts'
import { plainFolder, plainUnder, plainWay } from './safefs.mjs'
import type { Ticket } from './records.ts'

/** A ticket whose work is finished and waiting for the merge, with its worktree still on disk and nothing to fix first. */
export const tryable = (t: Ticket | undefined): t is Ticket & { worktree_path: string } =>
  !!t && (t.status === 'pr_ready' || t.status === 'pr_open') && t.conflict_files == null && !!t.worktree_path && fs.existsSync(t.worktree_path)

/** Never copied: HQ's and git's folders, and build output or caches, which belong to the code they were built from. Installed
 *  packages are copied only when the worktree has none: an install there would leave new files behind (a fresh lockfile) that
 *  block the worktree's removal after the merge, or end up committed. */
const SKIP = new Set(['.git', '.claude', '.hq-plans', 'dist', 'build', 'out', '.next', '.nuxt', '.vite', '.turbo', '.cache', '.parcel-cache', 'coverage'])
const cp = (args: string[]): Promise<void> => new Promise((resolve, reject) => execFile('cp', args, (err) => err ? reject(err) : resolve()))

/** Bug 485: installed packages (a node_modules, a Python venv), which an install may start from, as against the user's own settings and data (.env, a
 *  database), which nothing that runs with the network on may see. */
const packages = (from: string, name: string): boolean => path.basename(name) === 'node_modules' || fs.existsSync(path.join(from, 'pyvenv.cfg'))
/** What copyMainData did: the names it copied, and those it wouldn't copy (Bug 509), each with the part of the way there that isn't a real folder in the
 *  checkout (`link`, from the checkout's top; '.' for the checkout itself). */
export type Copied = { copied: string[]; refused: { name: string; link: string }[] }
/** Copies the main checkout's top-level git-ignored files and folders (SKIP aside) over the worktree's own (node_modules only
 *  when missing), plus `files`: the deeper ones the launch recipe names (an app in a subfolder keeps its .env and database
 *  there: Bug 38), each only if git ignores it, so a tracked file is never overwritten. APFS clone on macOS (`cp -c`), plain
 *  copy elsewhere (cp -R copies a link inside a copied folder as a link, never what it points to). `only` (Bug 485): just the installed packages, or just
 *  the rest (HQ's test copy of the app copies the packages before its installs and the settings and data after them).
 *  Bug 509: main is the user's own checkout, but `wtPath` is a ticket's or a test run's, which a branch or a run in it controls: a `server` folder there
 *  made a link to somewhere else took `server/.env` (and its removal first) there. So each name goes only into real folders of the checkout, made one by
 *  one, never through a link (`refused` names the others); a link at the name itself is removed, never followed. Git never lists a name under a link in
 *  main, so only a checkout that turned a folder of main's into a link has refusals. */
export async function copyMainData(repoPath: string, wtPath: string, files: string[] = [], only?: 'packages' | 'data'): Promise<Copied> {
  const done: Copied = { copied: [], refused: [] }
  for (const name of await mainDataNames(repoPath, files)) {
    const from = path.join(repoPath, name), to = path.join(wtPath, name)
    if (!fs.existsSync(from) || (path.basename(name) === 'node_modules' && fs.existsSync(to))) continue
    if (only && packages(from, name) !== (only === 'packages')) continue
    const link = plainWay(wtPath, path.dirname(name)); if (link !== null) { done.refused.push({ name, link }); continue }
    fs.rmSync(to, { recursive: true, force: true })
    if (path.basename(name) === 'node_modules') { if (await copyPackages(repoPath, path.dirname(name), to)) done.copied.push(name); continue } // Bug 393: never half an install

    try { await cp(['-cRp', from, to]) } catch { fs.rmSync(to, { recursive: true, force: true }); await cp(['-Rp', from, to]) }
    done.copied.push(name)
  }
  return done
}
/** What copyMainData would copy from the main checkout (`files`: the recipe's deeper ones), by name in the checkout, packages and all. */
export async function mainDataNames(repoPath: string, files: string[] = []): Promise<string[]> {
  const out = await git(repoPath, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory']).catch(() => '')
  const top = [...new Set(out.split('\n').map((l) => l.trim()).filter((l) => l && !l.replace(/\/$/, '').includes('/')).map((l) => l.replace(/\/$/, '')))]
  const ignored = (f: string) => git(repoPath, ['check-ignore', '-q', '--', f]).then(() => true, () => false)
  const inRepo = (f: string) => !path.isAbsolute(f) && f !== '..' && !f.startsWith('../') // Bug 509: a recipe path stays inside the repo
  const deeper: string[] = []
  for (const f of files.map((x) => path.normalize(x).replace(/\/$/, ''))) if (f.includes('/') && inRepo(f) && !top.includes(f) && await ignored(f)) deeper.push(f)
  return [...top.filter((n) => !SKIP.has(n)), ...deeper]
}
/** Bug 518: installed packages Try it copied (node_modules, a venv) stay: they hold no settings, and an engineer gets main's anyway (seedPackages). */
const isPackages = (p: string): boolean => path.basename(p) === 'node_modules' || fs.existsSync(path.join(p, 'pyvenv.cfg'))
/** Bug 518: takes what Try it copied (`names`, as copyMainData returned them) out of the worktree again: the user's settings and data (.env, .npmrc, a
 *  database) never stay where an agent works. Never through a link on the way (Bug 509: a branch can commit a folder as a link), never `..`; a name the
 *  branch tracks itself comes back as git has it. Nothing when the checkout folder itself is no longer a folder (a link to elsewhere). Returns what it removed. */
export async function removeCopies(wtPath: string, names: string[]): Promise<string[]> {
  const gone: string[] = []; if (!plainFolder(wtPath)) return gone
  for (const name of new Set(names.map((x) => path.normalize(x).replace(/\/$/, '')))) {
    const to = path.join(wtPath, name)
    if (!name || name === '.' || name.startsWith('..') || path.isAbsolute(name) || !plainUnder(wtPath, path.dirname(to))) continue
    let there = false; try { fs.lstatSync(to); there = true } catch { /* not there */ }
    if (!there || isPackages(to)) continue
    fs.rmSync(to, { recursive: true, force: true }); gone.push(name) // a link at the name itself goes, never what it points at
  }
  const tracked = gone.length ? (await git(wtPath, ['ls-files', '-z', '--', ...gone]).catch(() => '')).split('\0').filter(Boolean) : []
  if (tracked.length) await git(wtPath, ['checkout', '--', ...tracked]).catch(() => {})
  return gone
}
const SAME_MAX = 64 << 20 // a bigger file isn't read twice at an engineer's start: a database the try used has changed anyway
/** Bug 518: of main's data (`names`), the plain files in the worktree that are byte for byte main's own: a copy Try it left before HQ kept a record of them. */
export function sameAsMain(repoPath: string, wtPath: string, names: string[]): string[] {
  const plain = (p: string, root: string): fs.Stats | null => { try { const st = fs.lstatSync(p); return st.isFile() && plainUnder(root, p) ? st : null } catch { return null } }
  return !plainFolder(wtPath) ? [] : names.filter((n) => {
    const a = path.join(repoPath, n), b = path.join(wtPath, n), sa = plain(a, repoPath), sb = plain(b, wtPath)
    if (!sa || !sb || sa.size !== sb.size || sa.size > SAME_MAX) return false
    try { return fs.readFileSync(a).equals(fs.readFileSync(b)) } catch { return false }
  })
}
const list = (xs: string[]): string => xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`
/** Bug 509: why HQ didn't copy these, in words for the user: what each was to go through in the checkout `wtPath` (`into`: its name for the user, `version`:
 *  whose code it holds). */
export function notCopied(refused: Copied['refused'], wtPath: string, into: string, version: string): string {
  const links = [...new Set(refused.map((r) => r.link))], what = (l: string): string => {
    if (l === '.') return 'the checkout folder itself has been replaced'
    let st: fs.Stats | null = null; try { st = fs.lstatSync(path.join(wtPath, l)) } catch { /* gone since */ }
    return `${l} is ${st?.isSymbolicLink() ? 'a link to somewhere else' : 'not a folder'}`
  }
  return `HQ didn't copy ${list(refused.map((r) => r.name))} into ${into}, because in ${version} ${list(links.map(what))} (HQ copies your settings and data only into`
    + ' the checkout\'s own folders, never through a link)'
}
