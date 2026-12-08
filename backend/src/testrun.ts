// Auto mode's check before a merge (Bug 54): the tests run on what main would become with this ticket, in a throwaway worktree, so a
// mismatch between two tickets that each pass alone is caught. Nobody looks at this code before it runs, so it runs sandboxed, with the
// engineers' rules and none of the user's credentials: sandbox-exec on macOS, bubblewrap on Linux (spikes 2026-11-03: `npm test` passes;
// ~/.ssh, ~/.hq, writes outside the worktree and github.com are refused). Neither can filter by host, so installing packages is its own
// step with the network on and the test step has it off. Sockets are shut too: a test that reaches Docker's or tmux's is out of the box.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { outputBlock } from './fence.ts'
import { createRequire } from 'node:module'
import { gitExec, gitExecSync } from './gitsafe.ts'
import { DEFAULTS, ENGINEER_CACHE, PATHS, PORTS } from './config.ts'
import { ghFolders } from './ghaccount.ts'
import { getSetting, now } from './db.ts'
import { emit, patch } from './events.ts'
import { withTurn } from './heavy.ts'
import { combinedCommit } from './localmerge.ts'
import { endMarked, killUnder, newRunMark, RUN_MARK, sweepMarked } from './procs.ts'
import { runPorts } from './runports.ts'
import { cacheEnv, checkoutReads, goTelemetryDir, HOME_SECRETS, installCaches, rustReads, toolReads } from './roles.ts'
import { ownLockDirs, projectCache, runProject, testCheckoutOf } from './cachedirs.ts'
import { git } from './reposync.ts'
import { asPort, id, real } from './util.ts'
import { ownFolder, plainFolder, readPlain, writePlain } from './safefs.mjs'
import { deleteWorktree, seedPackages } from './worktrees.ts'
import { installsPackages, npmLock, npmWorkspace, onPath, ownInstall, packageManager } from './apprun.ts'
import { heldWords, partAsks } from './stepsok.ts'
import { countWords, shownLine, summaryLines, testCounts, type Counts } from './testcounts.ts'
import { mergeWatched, nameWatch, type Watch, type Watched } from './criteria.ts'
import { browsersDir, lookIn, type LookPlan } from './smoke.ts'
import { notRun, ruleParts, type NotRun } from './testcensus.ts'
import { chain, partsHere, type SavedPart } from './teststepsstore.ts'
import { CONTROL, folderWords, oddName, partCmd } from './cmdfolder.ts'
import type { Seen } from './smokerules.ts'
import { releaseCopy } from './copyports.ts'
import { socketPath } from './tmux.ts'
import { runProxy } from './runproxy.ts'
import { HQ_FOLDERS, plainName, quoted } from './names.ts'

/** `stop`: HQ can't install the packages the project's own way (its package manager isn't installed, say), in words for the user: nothing runs (Bug 392).
 *  `noTool` (Bug 403): the tool `test` names isn't on HQ's PATH, so HQ can't run that command itself; a command of the user's own doesn't need it. */
export type TestPlan = { install: string | null; test: string; stop?: string; noTool?: string }
const has = (root: string, ...p: string[]) => fs.existsSync(path.join(root, ...p))
const npmTest = (root: string): boolean => {
  try {
    const t = String((JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }).scripts?.test ?? '')
    return !!t.trim() && !/no test specified/i.test(t) // npm init's placeholder always fails
  } catch { return false }
}
/** The packages the package.json in `d` lists to install (dependencies, devDependencies), by name; none when it can't be read. */
const listed = (d: string): string[] => {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')) as Record<string, unknown> | null
    return ['dependencies', 'devDependencies'].flatMap((k) => { const v = p?.[k]; return v && typeof v === 'object' ? Object.keys(v) : [] })
  } catch { return [] }
}
/** npm's install for the folder `rel` of the checkout, as the preview's installStep reads it. Bug 430: an npm workspace root that lists no packages itself
 *  still installs (its members list theirs), and a member with no lockfile of its own follows its workspace root's: `npm ci` there, where npm puts the
 *  packages (and seedPackages copies the main checkout's). Bug 456: a member with no lockfile anywhere installs at its root too (`npm install` there),
 *  where npm puts them all the same, so a root node_modules already there isn't installed again on every run. */
const nodeInstall = (root: string, rel: string): Installs => {
  const dir = path.join(root, rel); if (!installsPackages(dir, root)) return { install: null } // Bug 446: a member that lists none still gets its root's
  const lock = npmLock(dir, root), home = lock ? path.dirname(lock) : npmWorkspace(dir, root) ?? dir, at = path.relative(root, home) || '.'
  if (installed(home, dir)) return { install: null }
  return installIn(at, lock ? 'npm ci' : 'npm install')
}
/** An install, or why HQ can't run one (`stop`). */
type Installs = { install: string | null; stop?: string }
/** Bug 502: the install `run` in the folder `at` of the checkout as one line (partCmd), or, for a folder whose name the shell would change, none and why. */
const installIn = (at: string, run: string): Installs => {
  const odd = at === '.' ? null : oddName(at)
  return odd ? { install: null, stop: `HQ can't install the packages in ${folderWords(at)}: ${odd}, so HQ puts it in no command.` } : { install: partCmd(at, run) }
}
/** Are the packages of the folder `dir` installed already, at `home` (where its tool puts them: its workspace root, or `dir` itself)? seedPackages copied
 *  the main checkout's. Bug 456: unless a package the checkout lists isn't among them (one the ticket adds): such a member installed on every run before,
 *  which hid it. */
const installed = (home: string, dir: string): boolean => {
  const there = (n: string) => [home, dir].some((d) => fs.existsSync(path.join(d, 'node_modules', n)))
  return has(home, 'node_modules') && [...new Set([home, dir])].every((d) => listed(d).every(there))
}
/** How each package manager runs a package.json's test script (`bun test` is Bun's own test runner, not the script). */
const TEST_SCRIPT = { npm: 'npm test', yarn: 'yarn test', pnpm: 'pnpm test', bun: 'bun run test' } as const
/** Bug 392: how a Node folder of the checkout installs its packages and runs its test script: with its own package manager, by the preview's rule
 *  (apprun.ts packageManager, ownInstall: the lockfile followed, never written). npm's as before. Its tool missing: `stop`, never npm instead, which ignores
 *  the others' lockfiles; packages already there (seedPackages copied the main checkout's) need no install. Bug 403: the test script runs with the project's
 *  own tool whatever HQ's PATH holds (engineers run the same command, and npm in its place made it depend on HQ's PATH); with that tool missing, `noTool`.
 *  `again`: what the user does once the tool is installed, in the words of whoever shows it (auto's red bar has Resume, a ticket's test Test again). */
function nodePart(root: string, rel: string, again: string): Omit<TestPlan, 'install'> & { install: string | null } {
  const dir = path.join(root, rel), pm = packageManager(dir), test = TEST_SCRIPT[pm.tool], at = (s: string) => rel === '.' ? s : `${rel}: ${s}`
  if (pm.tool === 'npm') { const i = nodeInstall(root, rel); return { install: i.install, test, ...(i.stop ? { stop: at(i.stop) } : {}) } }
  // Bug 472: Yarn and Bun (hoisted) put a member's packages at the workspace root that lists it (`workspaces`, as npm's), and install the whole workspace
  // from either folder (checked on Yarn 1.22.22 and Bun 1.4.5): looked for at the member only, the root's copied from main never stopped an install.
  // A root that says another tool than the member's own (its packageManager) is left out: as before
  const up = pm.tool === 'pnpm' ? null : npmWorkspace(dir, root), ws = up && packageManager(up, root).tool === pm.tool ? up : null
  const home = ws ?? dir, where = path.relative(root, home) || '.'
  const own = (ws ? installed(home, dir) : has(dir, 'node_modules')) ? {} : ownInstall(home, onPath, again)
  const placed: Installs = own.install ? installIn(where, own.install) : { install: null }, install = placed.install, stop = own.stop ?? placed.stop
  const name = TOOL_NAME[pm.tool], noTool = onPath(pm.tool) ? null : `it uses ${name} (${pm.why}), and ${pm.tool} isn't installed on this computer (HQ looked in its PATH), `
    + `so HQ can't run its tests (${test}). Install ${name}, then ${again}.`
  return { install, test, ...(stop ? { stop: at(stop) } : {}), ...(noTool ? { noTool: at(noTool) } : {}) }
}
/** Bug 479: the install HQ's test run gives the Node folder `rel` of the checkout `root` (nodePart), a command to run in `root`: a workspace member's is at
 *  its root. Null when it needs none, or HQ can't install it. */
export const testInstall = (root: string, rel: string): string | null => nodePart(root, rel, '').install
const TOOL_NAME = { yarn: 'Yarn', pnpm: 'pnpm', bun: 'Bun' } as const
/** One part of a test command HQ builds for a repo split into folders: the folder, and what runs in it. */
export type TestPart = { dir: string; run: string; install?: string | null }
/** Bug 411: the parts of a test command, when it is the chain HQ builds for a repo split into folders (detectTests: `(cd "web" && npm test) && …`, also when
 *  the user saved it as theirs). HQ runs such a command one part at a time and judges each part's output on its own (runParts). null for any other command:
 *  HQ can't take the user's own command apart, so it runs whole, as before. */
export function testParts(cmd: string): TestPart[] | null {
  const c = cmd.trim(), ms = [...c.matchAll(/\(cd ("[^"\\$`/]+") && (npm test|yarn test|pnpm test|bun run test)\)/g)]
  const ds = ms.map((m) => { try { return JSON.parse(m[1]!) as string } catch { return '' } }) // a control character as typed: no JSON
  // Bug 502: a folder HQ would never put in a command (cmdfolder.ts oddName) makes it none of HQ's: it runs whole, as the user's own
  return ds.length && !ds.some((d) => d === '.' || d === '..' || oddName(d)) && ms.map((m, i) => partCmd(ds[i]!, m[2]!)).join(' && ') === c // that command exactly, or none
    ? ds.map((dir, i) => ({ dir, run: ms[i]![2]! })) : null
}
/** Bug 376: the folders a test command starts its runners in, when it is the command HQ builds for a repo split into folders (testParts). A runner prints
 *  its files from the folder it starts in, so a file line in its output counts only for a file in one of these (criteria.ts namesFile). null for any other
 *  command: HQ can't tell where the user's own command starts its runners (`npm test` at the root may run each workspace's), so a file line counts for every
 *  file whose path ends the same, as before. */
export const testFolders = (cmd: string): string[] | null => testParts(cmd)?.map((p) => p.dir) ?? null
/** Bug 424: how a requirements.txt project's packages go into a .venv of its own, the way engineers are told to (engineer.prompt.md): with uv when it is
 *  installed. pip works in HQ's own sandbox, but on a Mac it can't download in an engineer's (Bug 412: it checks certificates through macOS's trustd, which
 *  that sandbox blocks), so an engineer given HQ's install to run got a certificate error; uv carries its own list. pip when there is no uv, as before.
 *  `--allow-existing`: an engineer may run it again in its worktree, and uv 0.12 refuses a .venv that is already there. */
const reqsInstall = (): string => onPath('uv') ? 'uv venv -q --allow-existing .venv && uv pip install -q -r requirements.txt'
  : 'python3 -m venv .venv && .venv/bin/pip install -q -r requirements.txt'
/** How to test the checkout at `root`, worked out from its files with no model and no tokens; null when it has no tests HQ can find.
 *  The root's own test script wins; a repo split into folders (server/, web/) runs each folder's. `again`: see nodePart. */
export function detectTests(root: string, again = 'test again'): TestPlan | null {
  try {
    if (has(root, 'package.json') && npmTest(root)) return nodePart(root, '.', again)
    const parts = suiteFolders(root).filter((p) => !oddName(p)) // Bug 502: a name the shell would change goes in no command (oddFolders says so)
    if (parts.length) {
      const each = parts.map((p) => ({ p, ...nodePart(root, p, again) })), stop = each.find((e) => e.stop)?.stop, noTool = each.find((e) => e.noTool)?.noTool
      // two members of one workspace: its install once (Bug 430)
      return { install: [...new Set(each.flatMap((e) => e.install ?? []))].join(' && ') || null, test: each.map((e) => partCmd(e.p, e.test)).join(' && '), ...(stop ? { stop } : {}),
        ...(noTool ? { noTool } : {}) }
    }
  } catch { return null }
  if (has(root, 'pyproject.toml') || has(root, 'pytest.ini') || has(root, 'requirements.txt')) {
    if (has(root, 'pyproject.toml') && !has(root, 'requirements.txt')) return { install: 'uv sync', test: 'uv run pytest -q' }
    if (has(root, 'requirements.txt')) return { install: reqsInstall(), test: '.venv/bin/python -m pytest -q' }
  }
  if (has(root, 'Cargo.toml')) return { install: 'cargo fetch', test: 'cargo test' }
  if (has(root, 'go.mod')) return { install: 'go mod download', test: 'go test ./...' }
  if (has(root, 'Makefile') && /^test:/m.test(fs.readFileSync(path.join(root, 'Makefile'), 'utf8'))) return { install: null, test: 'make test' }
  return null
}

/** The folders at the top of the checkout `root` with a test script of their own in their package.json, by name: those HQ's rules run, when the root has
 *  none. Read from the files on disk, so a name is whatever a branch made it. */
const suiteFolders = (root: string): string[] => fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')
  && d.name !== 'node_modules' && has(root, d.name, 'package.json') && npmTest(path.join(root, d.name))).map((d) => d.name).sort()
/** Bug 502: the folders with tests that HQ's rules leave out of their command for their names (cmdfolder.ts oddName: `$(…)`, a backtick, a control
 *  character), each with why, for the user: the Auto box and the run's summary name them. [] when the root's own test script runs (the rules never look
 *  at the folders then), or the checkout can't be read. */
export function oddFolders(root: string): { dir: string; why: string }[] {
  try {
    if (has(root, 'package.json') && npmTest(root)) return []
    return suiteFolders(root).flatMap((dir) => { const why = oddName(dir); return why ? [{ dir, why }] : [] })
  } catch { return [] }
}
/** Bug 411: the test files of commit `ref` in this checkout that the rules' command (detectTests) runs nothing of: a backend/ full of pytest tests beside
 *  a frontend/ whose `npm test` is all the rules found. Read from git's list of the commit's files and the checkout's manifests; no tokens. [] when there are
 *  none, and when git can't say (a folder that is no repo): the page then says nothing, which is what it said before. */
export async function rulesSkip(checkout: string, ref = 'HEAD'): Promise<NotRun[]> {
  try {
    const files = await filesAt(checkout, ref), set = new Set(files), plan = detectTests(checkout)
    // Bug 509: never through a link in the checkout, which a run may have written
    return notRun(files, plan ? ruleParts(plan.test) : [], (p) => set.has(p), (p) => { try { return readPlain(path.join(checkout, p), { under: checkout }) } catch { return '' } })
  } catch { return [] }
}
/** The files of commit `ref`, as git lists them (so nothing installed or ignored), from any checkout of the repo. A big repo's list is long: its own buffer. */
export const filesAt = (checkout: string, ref = 'HEAD'): Promise<string[]> => new Promise((resolve, reject) => gitExec(['--no-optional-locks', '-c', 'core.quotepath=off',
  'ls-tree', '-r', '--name-only', ref], { cwd: checkout, maxBuffer: 256 << 20, timeout: 30_000 }, (e, o) => e ? reject(e) : resolve(o.split('\n').filter(Boolean))))

/** A path in macOS's sandbox rules. Bug 502: one with a control character is refused, never escaped: the rules read `\u0001` as other letters, so a rule
 *  would name another path (CONTROL). Whatever builds the rules leaves such a path out where that is safe (a path given back), else the run is refused. */
const q = (s: string): string => {
  if (CONTROL.test(s)) throw new Error(`HQ won't name ${JSON.stringify(s)} in its sandbox's rules: it has a control character in its name, so HQ ran nothing`)
  return JSON.stringify(s)
}
/** What a test run can't read: HQ's and Claude's own files and the user's credentials. The install step has the network on, so a
 *  package's install script could send what it reads. */
const hiddenPaths = (): string[] => [PATHS.home, ...ghFolders(), ...HOME_SECRETS.map((p) => path.join(os.homedir(), p))].map(real)
/** The project's main checkout, for a run in a test checkout of it (`<repo>/.claude/worktrees/hq-test-*`, as testWorktree makes them), from the path alone.
 *  Bug 540: at the checkout's top or in any folder under it (a workspace member's install runs in `<checkout>/web`): such a run hid only the home, so for a
 *  project kept outside it, an install with the network on could read the main checkout's .env. */
const repoOf = (wt: string): string | null => testCheckoutOf(wt)?.repo ?? null
const within = (p: string, d: string): boolean => p === d || p.startsWith(d + path.sep)
/** Bug 485: what no run reads beyond readsBack: the home (other logins, browser data, shell history, other projects' .env files), and the project's main
 *  checkout when it is outside the home (its .env and data). No home when it is the root folder or not a full path: hiding it would hide everything. */
export function hiddenRoots(wt: string): string[] {
  const h = os.homedir(), home = path.isAbsolute(h) && path.resolve(h) !== '/' ? real(h) : null, repo = repoOf(wt)
  return [...new Set([home, repo && !(home && within(real(repo), home)) ? real(repo) : null].filter((p): p is string => !!p))]
}
const req = createRequire(import.meta.url)
/** HQ's own code a run starts (smokerun.mjs and the other scripts beside this file) and the node_modules folders of the packages they import by path
 *  (playwright-core, the MCP SDK, zod): HQ's, so readable wherever HQ is installed. */
const hqCode = (): string[] => [import.meta.dirname, ...['playwright-core/package.json', '@modelcontextprotocol/sdk/server/mcp.js', 'zod'].flatMap((m) => {
  try { const p = req.resolve(m), i = p.lastIndexOf(`${path.sep}node_modules${path.sep}`); return i < 0 ? [] : [p.slice(0, i + '/node_modules'.length)] } catch { return [] }
})]
/** Bug 489: where no git folder a run is given back may be, nor hold: the root, the temp folders and /run (other programs' sockets: tmux's, HQ's own), the
 *  home, HQ's folder and the user's credentials. A later mount wins on Linux, so one of those would undo the run's own /tmp, /run and empty home. */
const gitDirOk = (d: string): boolean => {
  const keep = ['/', '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', os.tmpdir(), os.homedir(), ENGINEER_CACHE, ...hiddenPaths()].map(real)
  const never = ['/run', '/var/run', '/private/var/run', '/proc', '/sys', '/dev', ...hiddenPaths()].map(real)
  try { return path.isAbsolute(d) && !keep.some((k) => within(k, d)) && !never.some((n) => within(d, n)) && fs.statSync(d).isDirectory() } catch { return false }
}
/** The main checkout's git folder: git in a test, or an install that asks git (setuptools-scm, husky). From the checkout's path, never from what is in it
 *  (the run can write there: Bug 489, a test checkout's .git file named /tmp for the next run to mount). When the main checkout is a linked worktree itself,
 *  its .git file names the folder, which counts only when git's own record of that worktree there names it back, and gitDirOk passes it. */
const gitDirOf = (repo: string): string[] => {
  const g = path.join(repo, '.git'), ok = (d: string) => gitDirOk(d) ? [d] : []
  try { const k = fs.lstatSync(g); if (k.isDirectory()) return ok(real(g)).flatMap((r) => [...new Set([g, r])]); if (!k.isFile()) return [] } catch { return [] }
  try {
    const m = /^gitdir: (.+)\/worktrees\/([^/\n]+)$/m.exec(fs.readFileSync(g, 'utf8')); if (!m) return []
    const common = real(path.resolve(repo, m[1]!)), rec = path.join(common, 'worktrees', m[2]!)
    return real(path.resolve(rec, fs.readFileSync(path.join(rec, 'gitdir'), 'utf8').trim())) === real(g) ? ok(common) : []
  } catch { return [] }
}
/** The main checkout's files and folders git doesn't track, ignored or not (its .env, databases, logs, installs, HQ's own .claude/), a folder with nothing
 *  tracked in it whole: what a run may not read there. The rest is the project's code, which the run has anyway, and tools read it as they look in the
 *  folders above the one they run in: npm and Yarn a workspace root's package.json and then its members', Yarn 4 each .yarnrc.yml, cargo a workspace
 *  root's Cargo.toml and its targets, pytest and uv their settings; one they can't read stops them ("EPERM", "Parse error when loading", "no targets").
 *  Read as the run starts: a file made later isn't on it. `hide`: their paths. Bug 559: past MAX_UNTRACKED (macOS takes ever longer to read its rules: 0.1 s
 *  for 500, 1.7 s for 2,000, 12 s for 5,000, and refuses 10,000) the whole main checkout was hidden, and a tool that reads its files from the test checkout
 *  inside it (Yarn 4's workspaces: "EPERM ... .yarnrc.yml") failed with no word why. Now folders that hold many of them are hidden whole instead (foldUntracked;
 *  `whole`: those, which hold files git tracks too), and a run they make fail says so (hidWords). `hide: null`: the whole main checkout stays hidden, `why`. */
const MAX_UNTRACKED = 500
export type MainHidden = { hide: string[]; whole: string[]; odd: string[] } | { hide: null; why: 'many' | 'name' | 'git' }
export function untrackedIn(repo: string): MainHidden {
  let got: string[]
  try {
    got = gitExecSync(['--no-optional-locks', 'ls-files', '-z', '--others', '--directory'], { cwd: repo, timeout: 10_000, maxBuffer: 64 << 20 })
      .split('\0').filter(Boolean).map((f) => f.replace(/\/$/, ''))
  } catch { return { hide: null, why: 'git' } }
  if (CONTROL.test(repo)) return { hide: null, why: 'name' }
  const f = foldUntracked(got, MAX_UNTRACKED)
  const at = (ps: string[]): string[] => ps.map((p) => path.join(repo, p))
  return 'why' in f ? { hide: null, why: f.why } : { hide: at(f.hide), whole: at(f.whole), odd: at(f.odd) }
}
const reEsc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** Bug 559: HQ's words, after what failed, when it hid more of the main checkout (`repo`) than what git doesn't track (untrackedIn) and what the run printed
 *  (`output`) names a path in that: what it hid, why, and what the user can do. '' otherwise: most failures have nothing to do with it. */
export function hidWords(repo: string, main: MainHidden, output: string): string {
  const spell = [...new Set([repo, real(repo)])], name = (p: string) => `\`${path.relative(repo, p).replace(/`/g, "'").slice(0, 80)}\``
  const named = (p: string, not?: string) => spell.some((r) => new RegExp(`${reEsc(path.join(r, path.relative(repo, p)))}(?=$|[/'"\\s:,;)\\]])${not ? `(?!/${reEsc(not)})` : ''}`, 'm').test(output))
  const at = `the project's main checkout (\`${repo.replace(/`/g, "'")}\`)`, hides = 'HQ hides what git doesn\'t track there from its test runs (.env files, data)'
  const clean = ' Remove what git doesn\'t track there that the project doesn\'t need (build leftovers, logs), then test again.'
  if (main.hide === null) {
    if (!named(repo, '.claude/worktrees/')) return ''
    return ` HQ hid ${at} whole from this run, the files git tracks too, and what failed reads it. ${main.why === 'git' ? 'Git couldn\'t say what it doesn\'t track there.'
      : `${hides}, and ${main.why === 'many' ? `there are more of those at its top than HQ's sandbox rules can name one by one (over ${MAX_UNTRACKED}).${clean}`
        : 'one of those at its top has a name HQ\'s sandbox rules can\'t hold (a control character). Rename or remove it, then test again.'}`}`
  }
  const hit = main.whole.filter((w) => named(w)); if (!hit.length) return ''
  const list = hit.slice(0, 3).map(name).join(', ') + (hit.length > 3 ? ` and ${hit.length - 3} more` : ''), one = hit.length === 1, odd = hit.some((h) => main.odd.includes(h))
  return ` HQ hid ${one ? 'the folder' : 'the folders'} ${list} of ${at} whole from this run, the files git tracks in ${one ? 'it' : 'them'} too, and what failed reads`
    + ` ${one ? 'it' : 'them'}. ${hides}, and ${one ? 'that folder holds' : 'those folders hold'} ${odd ? 'a name HQ\'s sandbox rules can\'t hold (a control character) or '
      : ''}more of those than ${odd ? 'they' : 'its sandbox rules'} can name one by one (over ${MAX_UNTRACKED} in all).${clean}`
}
/** Bug 559: what git doesn't track (`rel`: paths in the main checkout, '/' between folders) in at most `max` rules: a name the rules can't hold (Bug 502:
 *  a control character, q) is hidden by the folder above it; then, from the deepest folders up, the folders holding the most of them are hidden whole in
 *  their place, as few as it takes (`whole`), never the checkout's top: the files tools look for there stay readable. `why` when the top itself has too
 *  many, or such a name. */
export function foldUntracked(rel: string[], max: number): { hide: string[]; whole: string[]; odd: string[] } | { why: 'many' | 'name' } {
  const whole = new Set<string>(), odd = new Set<string>(), all = new Set<string>()
  for (const p of rel) {
    const parts = p.split('/'), i = parts.findIndex((s) => CONTROL.test(s))
    if (i === 0) return { why: 'name' }
    if (i > 0) { whole.add(parts.slice(0, i).join('/')); odd.add(parts.slice(0, i).join('/')) }
    all.add(i > 0 ? parts.slice(0, i).join('/') : p)
  }
  const under = (p: string): boolean => { for (let i = p.indexOf('/'); i > 0; i = p.indexOf('/', i + 1)) if (all.has(p.slice(0, i))) return true; return false }
  let hide = [...all].filter((p) => !under(p))
  const depth = (p: string): number => p.split('/').length
  for (let level = Math.max(1, ...hide.map(depth)) - 1; hide.length > max && level >= 1; level--) {
    const groups = new Map<string, number>()
    for (const p of hide) if (depth(p) > level) { const a = p.split('/').slice(0, level).join('/'); groups.set(a, (groups.get(a) ?? 0) + 1) }
    const fold = new Set<string>(); let left = hide.length
    for (const [a, n] of [...groups].sort((x, y) => y[1] - x[1])) { if (left <= max || n < 2) break; fold.add(a); left -= n - 1 }
    if (!fold.size) continue
    hide = [...hide.filter((p) => !(depth(p) > level && fold.has(p.split('/').slice(0, level).join('/')))), ...fold]; for (const a of fold) whole.add(a)
  }
  if (hide.length > max) return { why: 'many' }
  const kept = new Set(hide); return { hide, whole: [...whole].filter((w) => kept.has(w)), odd: [...odd].filter((w) => kept.has(w)) }
}
/** The scripts HQ's own tests run in place of the browser runners (HQ_LOOK_RUNNER, HQ_SCENARIO_RUNNER: e2e/fake-look.mjs, fake-scenario.mjs), which are
 *  not beside this file: with HQ's code in the home they were unreadable, and every scenario in those tests "ended with no result". */
const standIns = (): string[] => [process.env.HQ_LOOK_RUNNER, process.env.HQ_SCENARIO_RUNNER].filter((p): p is string => !!p && path.isAbsolute(p))
/** Go's own usage counters on a Mac (~/Library/Application Support/go/telemetry): unreadable, every `go` command printed "error acquiring upload token"
 *  first, which HQ then took for the failure of a Go test run. Counts of Go's own commands, nothing of the user's. */
const goTelemetry = (): string[] => process.platform === 'darwin' ? [goTelemetryDir('darwin')] : [] // engineers' too: roles.ts goReads (Bug 562)
/** Bug 485: what a run may read of hiddenRoots: the checkout (Bug 540: all of it, for a run in a folder of it: npm, Yarn and cargo read the workspace root's
 *  files above a member; it writes only its own folder), what it may write (the package caches, its temp folder), the main checkout's git folder and
 *  the config files tools look for above it (Bug 423: for when the main checkout stays hidden whole), the package tools and runtimes installed in the
 *  home (Bugs 71, 413: what an engineer's sandbox opens), the Node HQ runs, HQ's own scripts and packages, and HQ's browser. Both spellings of a linked
 *  path; only those in `roots`. */
export function readsBack(wt: string, roots: string[], writes: string[] = []): string[] {
  const repo = repoOf(wt), node = path.dirname(process.execPath)
  const PATH = [process.env.PATH ?? '', node, path.dirname(real(process.execPath))].join(path.delimiter)
  const all = [testCheckoutOf(wt)?.top ?? wt, wt, ...writes, ...(repo ? gitDirOf(repo) : []), ...checkoutReads(repo ?? undefined), ...toolReads(PATH, os.homedir()), ...rustReads(),
    ...hqCode(), ...standIns(), browsersDir(), ...goTelemetry()]
  return [...new Set(all.flatMap((p) => [p, real(p)]))].filter((p) => roots.some((r) => within(p, r)) && !CONTROL.test(p)) // Bug 502: not given back (q)
}
/** The rules that give a run in a test checkout the main checkout's code back (untrackedIn): all of it, then what git doesn't track hidden again. On Linux
 *  an untracked link is left as it is: a mount over it would land on what it points to, which the rest of the rules already decide. */
function code(wt: string, main?: MainHidden): { mac: string; linux: string[] }[] {
  const repo = repoOf(wt), others = repo ? (main ?? untrackedIn(repo)).hide : null; if (!repo || !others) return []
  const r = real(repo), sub = (p: string) => `(subpath ${q(p)})`, kind = (p: string) => { try { return fs.lstatSync(p) } catch { return null } }
  return [{ mac: `(allow file-read* ${sub(r)})`, linux: ['--ro-bind', r, r] }, ...others.map((o) => path.join(r, path.relative(repo, o))).flatMap((o) => {
    const k = kind(o); if (!k) return []
    return [{ mac: `(deny file-read* ${sub(o)})`, linux: k.isSymbolicLink() ? [] : k.isDirectory() ? ['--tmpfs', o] : ['--ro-bind', '/dev/null', o] }]
  })]
}
/** Bug 498: the macOS services no sandboxed program of HQ's may ask for. LaunchServices: `open` hands a program to launchd, outside the sandbox (spike
 *  2026-11-03: it ran one that wrote where the profile refuses). The clipboard (`pbpaste`). The Keychain's servers (`security`, git's osxkeychain helper,
 *  any program's own Keychain calls: the user's saved logins, gh's token). Apple events (another app driven by `osascript`). Certificate checks are
 *  trustd's, a service of its own, which stays: pip, Go and uv check their downloads through it (Bugs 412, 415). */
export const MACH_DENIED = '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd" "com.apple.coreservices.quarantine-resolver" '
  + '"com.apple.pasteboard.1" "com.apple.pboard" "com.apple.SecurityServer" "com.apple.security.agent" "com.apple.security.keychain" '
  + '"com.apple.keychainsharingmessagingd" "com.apple.coreservices.appleevents") (global-name-prefix "com.apple.lsd") (global-name-prefix "com.apple.securityd"))'
/** Bug 560: a run may open terminals of its own (tmux, `script`, node-pty: macOS's /dev/ptmx), and no other: the terminals the user's shells and HQ's agents
 *  are in (/dev/ttys*) are neither read (what is typed there) nor written. macOS marks the one a program opened through /dev/ptmx as that program's
 *  ("com.apple.sandbox.pty", as Apple's own app profile does). Later rules win, so the allow for its own comes after the deny. Both of HQ's Mac sandboxes
 *  take them, after their write rules: a test run's (sandboxProfile) and the UI tester's browser's (browserProfile, Bug 583). */
export const TERMINALS = ['(allow pseudo-tty)', '(allow file-read* file-write* file-ioctl (literal "/dev/ptmx"))',
  '(deny file-read* file-write* (regex #"^/dev/ttys[0-9]+$"))',
  '(allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))']
/** Bug 498: what a run may write on a Mac: its checkout and its own temp folder (`tmp`), and its package caches (cacheWrites). Never the rest of /tmp or the
 *  user's temp folders, where other programs keep what they trust: HQ's tmux socket, its agents' folders, the UI tester's browser folder. */
const runWrites = (wt: string, tmp: string | null | undefined): string[] => [wt, ...(tmp ? [real(tmp)] : [])]
/** Where a run keeps the packages it downloads (Bug 517). `dir`: the project's own folder of HQ's caches (projectCache) when the run is in one of its test
 *  checkouts (`shared`), else a folder of the run's own (in its temp folder; on Linux its private /tmp), gone with it. `write`: whether the run may add to
 *  `dir`: an install may (the network on), a run with the network off (the tests, the app, a browser) may only read it, so nothing such a run read (the
 *  copied .env and data, Bug 485) is left where the project's next install, which has the internet, reads it. `off`: what the tools of a run with the
 *  network off write each time they run (Go's build cache, uv's), in a folder of the project's that only such runs see (readOnlyVars): never a run with
 *  the internet, nor an engineer. */
export type RunCache = { dir: string; shared: boolean; write: boolean; off: string | null }
/** The cache of a run in `cwd`, checked (projectCache throws, in words for the user, when its folder isn't a private one of HQ's own). */
export function runCache(cwd: string, tmp: string | null | undefined, network: boolean): RunCache {
  const project = runProject(cwd)
  if (project) return { dir: projectCache(project), shared: true, write: network, off: network ? null : projectCache(project, 'off') }
  return { dir: tmp ? path.join(real(tmp), 'cache') : '/tmp/hq-cache', shared: false, write: true, off: null }
}
/** Bug 517: what a run may write of the shared caches (an install: the project's cache folder and pnpm 12's lock folders; a run with the network off: its
 *  `off` folder), all that is in them, but never the folders themselves away (unlinkKept): no run can swap one for a link to a place the next run's rules,
 *  or the user's own pnpm, would then write (as Bug 489's checkout). pnpm 12 writes to its lock folder itself, so writes below it alone aren't enough
 *  (real run, pnpm 12.26). */
const cacheWrites = (c: RunCache): string[] => !c.shared ? [] : c.write ? [c.dir, ...ownLockDirs()] : c.off ? [c.off] : []
const unlinkKept = (keep: string[]): string[] => keep.length ? [`(deny file-write-unlink ${keep.map((p) => `(literal ${q(p)})`).join(' ')})`] : []
/** Bug 498: HQ's own ports, which no run may call or listen on, network on or off: nothing a test does needs HQ, and a server there while HQ restarts would
 *  get what HQ's page and agents send it (Bug 491). */
const hqPorts = (): number[] => [PORTS.ui, PORTS.hooks, PORTS.mcp].filter((p) => Number.isInteger(p) && p > 0 && p < 65536)
/** macOS's sandbox for a test run. `network`: outside access for installing packages, else this machine only. `block` (Bug 374): localhost ports the run may
 *  neither call nor listen on: the ones HQ moved its copy of the app off (testports.ts), where somebody else's server answers (the user's preview). A place
 *  that still names one fails there; it never reaches that server. Later rules win, so these come last. `tmp`: the run's own temp folder (runWrites).
 *  Listening: macOS's rules can't tell a server on 127.0.0.1 from one on every address ("localhost" in a rule for the run's own address matches any address
 *  of the machine, 0.0.0.0 too; spike 2026-12-03, macOS 15.6), and most dev servers listen on every address, so the run may listen on any port but HQ's. */
export function sandboxProfile(wt: string, o: { network: boolean; block?: number[]; tmp?: string | null; cache?: RunCache; main?: MainHidden }): string {
  const block = (o.block ?? []).filter((p) => Number.isInteger(p) && p > 0 && p < 65536), cache = o.cache ?? runCache(wt, o.tmp, o.network)
  const writable = runWrites(wt, o.tmp), sub = (p: string) => `(subpath ${q(p)})`
  const kept = cacheWrites(cache), writes = [...writable, ...kept].map(sub).join(' ')
  const hidden = hiddenPaths().map(sub).join(' '), roots = hiddenRoots(wt)
  return ['(version 1)', '(allow default)', '(deny file-write*)',
    `(allow file-write* ${writes} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/tty") (regex #"^/dev/fd/"))`,
    ...unlinkKept(kept),
    ...TERMINALS,
    // Bug 485: nothing of the home but readsBack and the main checkout's code, whichever step: a test could leave what it read in the checkout for the next
    // install to send. A folder's details (not its list of files) stay readable, as in an engineer's sandbox: a program that finds its own path (Node) checks
    // each folder on it
    ...(roots.length ? [`(deny file-read* ${roots.map(sub).join(' ')})`, '(allow file-read-metadata (vnode-type DIRECTORY))', ...code(wt, o.main).map((c) => c.mac),
      `(allow file-read* ${readsBack(wt, roots, [...writable, ...(cache.shared ? [cache.dir, ...kept] : [])]).map(sub).join(' ')})`] : []),
    // Bug 517: no project's caches but the run's own project's (the folder itself may be looked at: a program that finds its own path checks each folder)
    `(deny file-read* ${sub(ENGINEER_CACHE)})`, `(allow file-read-metadata (literal ${q(ENGINEER_CACHE)}))`,
    ...(cache.shared ? [`(allow file-read* ${[cache.dir, ...kept].map(sub).join(' ')})`] : []),
    `(deny file-read* ${hidden})`,
    MACH_DENIED,
    // The only sockets a run can reach are its own (in its checkout or its temp folder), and the one macOS looks names up through (spike 2026-11-03: DNS
    // fails without it). "localhost" in a rule for the address called is any address of this machine
    ...(o.network ? ['(deny network-outbound (remote unix-socket))', '(allow network-outbound (remote unix-socket (literal "/private/var/run/mDNSResponder")))']
      : ['(deny network-outbound)', '(allow network-outbound (remote ip "localhost:*"))']),
    `(allow network-outbound ${[wt, ...(o.tmp ? [real(o.tmp)] : [])].map((p) => `(remote unix-socket (subpath ${q(p)}))`).join(' ')})`,
    ...[...(o.network ? [] : block), ...hqPorts()].flatMap((p) => [`(deny network-outbound (remote ip "localhost:${p}"))`, `(deny network-bind (local ip "*:${p}"))`]),
  ].join('\n')
}
/** macOS's sandbox for the UI tester's browser (uitester.ts): it writes only in `dir` (its own temp folder) and reaches only the app, on localhost `port`.
 *  It can't read the project (`project`: the user's checkout, and with it every throwaway checkout under it) nor anything a test run can't. Playwright MCP
 *  blocks file:// pages itself; this holds whatever gets past that. Spike 2026-11-17: HQ's own page on another port answers net::ERR_ACCESS_DENIED. */
export function browserProfile(dir: string, port: number, project: string): string {
  const hidden = [...hiddenPaths(), real(project)].map((p) => `(subpath ${q(p)})`).join(' '), d = q(real(dir)), at = asPort(port, 'the app') // Bug 486
  return ['(version 1)', '(allow default)', '(deny file-write*)',
    `(allow file-write* (subpath ${d}) (literal "/dev/null") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr") (regex #"^/dev/fd/"))`,
    ...TERMINALS, // Bug 583: under (allow default) it could read the user's terminals, what is typed in them
    `(deny file-read* ${hidden})`, MACH_DENIED,
    '(deny network-outbound)', `(allow network-outbound (remote ip "localhost:${at}") (remote unix-socket (subpath ${d})))`,
    ...hqPorts().map((p) => `(deny network-bind (local ip "*:${p}"))`),
  ].join('\n')
}
/** Bug 529: the folder of HQ's tmux socket (TMUX_TMPDIR, or the tmux HQ runs in) when the run's own /tmp, /run and home don't hide it already: Linux lets a
 *  program connect to a socket it may only read (as `docker.sock:ro`), and through HQ's tmux server it could type into the TPM. Not one that holds the run's
 *  own folders (a mount over it would hide them). */
function tmuxFolder(wt: string, roots: string[]): string[] {
  const dir = path.dirname(socketPath()); if (!path.isAbsolute(dir) || !fs.existsSync(dir)) return []
  const own = ['/tmp', '/run', ...roots].flatMap((p) => [p, real(p)])
  return [...new Set([dir, real(dir)])].filter((d) => !own.some((o) => within(d, o)) && !within(wt, d) && !within(ENGINEER_CACHE, d) && d !== '/')
}
/** Bug 548: where a Linux install step finds HQ's proxy (runproxy.ts), its one way out of a network of its own, and what offers it there (netbridge.mjs). */
export const NET_SOCK = '/run/hq-net.sock'
const NET_BRIDGE = path.join(import.meta.dirname, 'netbridge.mjs')
/** Linux's sandbox for a test run, the same rules with bubblewrap: the whole machine read-only, then what's writable, then what's hidden.
 *  /tmp and /run are the run's own, which takes tmux's, Docker's and ssh-agent's sockets out of reach; a read-only mount alone doesn't.
 *  Every run has a network of its own (Bug 548: never the machine's, whose 127.0.0.1 has HQ's ports and whose abstract sockets are reachable from any
 *  folder). `network` with `proxy` (runSandboxed's runProxy socket): the install step reaches the internet through it, mounted at NET_SOCK; with no
 *  proxy it reaches nothing. */
export function bwrapArgs(wt: string, o: { network: boolean; gitConfig?: string | null; cache?: RunCache; main?: MainHidden; proxy?: string | null }): string[] {
  const roots = hiddenRoots(wt), repo = repoOf(wt), back = readsBack(wt, roots).filter((p) => fs.existsSync(p)), cache = o.cache ?? runCache(wt, null, o.network)
  // Bug 489: the repo's history for a test that runs git, when its own /tmp hides it (a repo under /tmp, or the main checkout a linked worktree of one there);
  // in the home or the main checkout readsBack has it already. gitDirOf: from the main checkout's path, never from the checkout's .git, which the run can write
  const git = (repo ? gitDirOf(repo) : []).filter((p) => !back.includes(p))
  return ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run', '--ro-bind-try', '/run/systemd/resolve', '/run/systemd/resolve',
    // Bug 485: an empty home, with the main checkout's code and readsBack in it read-only
    ...roots.flatMap((r) => ['--tmpfs', r]), ...code(wt, o.main).flatMap((c) => c.linux), ...back.flatMap((p) => ['--ro-bind-try', p, p]),
    ...git.flatMap((p) => ['--ro-bind', p, p]),
    '--bind', wt, wt, ...(o.gitConfig ? ['--ro-bind', o.gitConfig, o.gitConfig] : []), // gitIdentity's
    // Bug 517: no project's caches but the run's own project's, which only an install may write; a run with no project keeps its downloads in its own /tmp
    ...(fs.existsSync(ENGINEER_CACHE) ? ['--tmpfs', ENGINEER_CACHE] : []), ...(cache.shared ? [cache.write ? '--bind' : '--ro-bind', cache.dir, cache.dir] : []),
    ...(cache.shared && cache.off ? ['--bind', cache.off, cache.off] : []),
    ...hiddenPaths().filter((p) => fs.existsSync(p)).flatMap((p) => fs.statSync(p).isDirectory() ? ['--perms', '0000', '--tmpfs', p] : ['--ro-bind', '/dev/null', p]),
    ...tmuxFolder(wt, roots).flatMap((d) => ['--perms', '0000', '--tmpfs', d]),
    // the home stays read-only, as the machine's was, and as on a Mac: what is mounted in it (the checkout, the caches) keeps its own (not recursive)
    ...roots.flatMap((r) => ['--remount-ro', r]),
    ...(o.network && o.proxy ? ['--ro-bind', o.proxy, NET_SOCK] : []), // a connect works through a read-only mount (Bug 529)
    '--unshare-all', '--die-with-parent', '--new-session', '--chdir', wt]
}
/** The folder a run is in, by the path HQ made it at: the folder above it by its real path (the sandbox compares those), the folder itself never followed.
 *  A run on a Mac may write its checkout and so swap the folder itself for a link: followed, the next run's rules would name where it points (the home) as the
 *  folder that run may write. On Linux it is a mount the run can't move. Null when it isn't a plain folder now. */
export function runFolder(cwd: string): string | null {
  try { return fs.lstatSync(cwd).isDirectory() ? path.join(real(path.dirname(path.resolve(cwd))), path.basename(path.resolve(cwd))) : null } catch { return null }
}
const sandboxBin = (): string => process.env.HQ_SANDBOX_BIN ?? (process.platform === 'darwin' ? '/usr/bin/sandbox-exec' : 'bwrap')
/** How to run `cmd` sandboxed on this machine. `block`: see sandboxProfile (Linux gives the run a network of its own, with nothing of the machine's in it).
 *  `proxy`: on Linux, the install step's way out (bwrapArgs), which netbridge.mjs offers the command.
 *  `gitConfig`: the run's own git settings (gitIdentity), which Linux's sandbox mounts read-only (on a Mac it is in the run's temp folder already). `tmp`:
 *  the run's own temp folder on a Mac (ownTmp), the one temp folder it may write (Linux gives it a /tmp of its own). */
export function sandboxCommand(cwd: string, cmd: string, o: { network: boolean; block?: number[]; gitConfig?: string | null; tmp?: string | null; cache?: RunCache
  main?: MainHidden; proxy?: string | null }):
  { bin: string; args: string[] } {
  const wt = runFolder(cwd), sh = ['/bin/sh', '-c', cmd]
  if (!wt) throw new Error(`the test checkout isn't the folder HQ made any more (something run in it replaced it with a link, or removed it), so HQ ran nothing more there`)
  o = { ...o, cache: o.cache ?? runCache(wt, o.tmp, o.network) } // Bug 517: checked here, as it goes into the rules
  if (process.platform === 'darwin') return { bin: sandboxBin(), args: ['-p', sandboxProfile(wt, o), ...sh] }
  return { bin: sandboxBin(), args: [...bwrapArgs(wt, o), ...bridged(sh, o)] }
}
/** Bug 548: the command of a Linux run, behind netbridge.mjs when it has HQ's proxy to offer. */
export const bridged = (sh: string[], o: { network: boolean; proxy?: string | null }): string[] =>
  o.network && o.proxy ? [process.execPath, NET_BRIDGE, NET_SOCK, ...sh] : sh
let worked: string | null = null // the sandbox last seen working; a failure is looked at again each time, the user may have just fixed it
/** Why this machine can't run auto mode, in words for the user with the fix, or null when it can. It runs the sandbox for real: a Linux
 *  can have bubblewrap and still refuse it (Ubuntu can block what it needs). Engineers' sandbox on Linux needs bubblewrap and socat too. */
export async function sandboxProblem(): Promise<string | null> {
  const bin = sandboxBin(), mac = process.platform === 'darwin'
  if (!mac && process.platform !== 'linux') return 'Auto mode runs on macOS and Linux only: it won\'t test unread code without a sandbox, and HQ has none here.'
  if (!mac && ((!bin.includes('/') && !onPath(bin)) || !onPath('socat'))) {
    return 'On Linux, auto mode needs bubblewrap and socat to sandbox code nobody has read. Install them with `sudo apt install bubblewrap socat` (or your system\'s package manager), then try again.'
  }
  if (worked === bin) return null
  const d = runTmp(), r = await runSandboxed(d, 'exit 0', { network: false, timeoutMs: 15_000 }).finally(() => fs.rmSync(d, { recursive: true, force: true }))
  if (r.code === 0) { worked = bin; return null }
  const why = r.output.split('\n')[0]?.slice(0, 200) || 'it stopped with no message'
  return mac ? `HQ couldn't start macOS's sandbox: ${why}` : `bubblewrap is installed but can't run here: ${why} Some systems and containers block it; HQ's README says what to change.`
}
/** `output`: the last TAIL characters. `earlier`: the lines before those that named a failure or an error, '' when none did (Bug 82). `summary`: the test runners'
 *  summary lines from anywhere in the output, null when there were too many to keep (testcounts.ts, Bug 126). */
export type RunResult = { code: number | null; output: string; earlier: string; timedOut: boolean; sandboxFailed: boolean; summary?: string[] | null; names?: Watched
  cmd?: string; ran?: PartRan[]; hid?: string } // cmd (Bug 411): of a command run part by part, the part this result is of (the one that failed or was stopped); ran: when all passed, each part
// hid (Bug 559): of a failed run, hidWords
/** One part of a run that passed: its folder, its command, and the count its runner's summary gave (null: none HQ could read). */
export type PartRan = { dir: string; cmd: string; counts: Counts | null }
const TAIL = 8000, EARLIER = 4000
/** How long a run past its time limit gets after Ctrl+C before it's killed: node's test runner names the tests still running when it
 *  gets one, and prints nothing when it's killed outright (Bug 82: one engineer got 3,000 characters of passing tests). Seen on
 *  macOS; on Linux bubblewrap doesn't pass the signal on, so the run goes at once, as it always did. */
const GRACE_MS = 10_000
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g
// A line that names a failure, as node, pytest, go, cargo, jest and mocha (`2 failing`, its list of failures follows) print them, and one that names an error
const FAILED = /^(✖|×|---\s*FAIL\b|FAIL(ED)?\b|not ok\b|E\s|Traceback\b|thread '.*' panicked|\d+ failing$)/i, ERRORED = /^\w*(error|exception)\b/i
const PASSED = /^(✔|✓|▶|ok\b|PASS(ED)?\b|---\s*PASS\b)/ // a test that passed, or the next one starting: what failed has been told
/** The lines of a run's output that name a failure (and up to 10 after it) or an error (up to 3), wherever they come. node
 *  prints why a test file crashed where it happens, and its summary at the end only says "test failed" (Bug 82). The first
 *  ones are kept: a later failure is often the first one's knock-on. An error on its own gets half the room: passing tests log errors
 *  too, and a dozen of them mustn't crowd out the failure. `before(at)`: those that start before `at`, the start of the tail. */
export function failureLines(): { take: (chunk: string) => void; before: (at: number) => string } {
  const kept: { n: number; at: number; text: string }[] = []
  let rest = '', seen = 0, n = 0, left = 0, used = 0, strong = false
  const line = (raw: string, at: number) => {
    const text = shownLine(raw).replace(ANSI, '').trimEnd().slice(0, 300), s = text.trim()
    if (FAILED.test(s)) { left = 11; strong = true } else if (ERRORED.test(s)) { strong &&= left > 0; left = Math.max(left, 4) } else if (PASSED.test(s)) left = 0
    if (left > 0 && used < (strong ? EARLIER : EARLIER / 2)) { kept.push({ n, at, text }); used += text.length + 1 }
    left = Math.max(0, left - 1); n++
  }
  return {
    take: (chunk) => {
      const s = rest + chunk; let from = 0
      for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', from)) { line(s.slice(from, i), seen + from); from = i + 1 }
      seen += from; rest = s.slice(from)
      if (rest.length > TAIL) { line(rest, seen); seen += rest.length; rest = '' } // a line with no end in sight
    },
    before: (at) => kept.filter((k) => k.at < at).map((k, i, a) => (i && k.n !== a[i - 1]!.n + 1 ? `…\n${k.text}` : k.text)).join('\n').trim(),
  }
}
const running = new Map<number, string>() // the process groups of the runs under way, and the folder each runs in
/** The backend is going down. A run's time limit is a timer in this process, so a run left behind would never end (Bug 69). */
export function killTestRuns(): void { for (const g of running.keys()) { try { process.kill(-g, 'SIGKILL') } catch { /* gone */ } } sweepMarked({ all: true }) }
/** The folders test runs are under way in: their servers are the run's, not leftovers (Bug 75). */
export const testRunDirs = (): string[] => [...running.values()]
/** A run's own temp folder on a Mac, gone when the run ends, however it ends: a run that's killed never deletes its own temp files, and
 *  in the shared one nothing knew whose they were (Bug 81: 15 GB of coverage records). Named by the backend's pid, so a later backend can
 *  tell a dead one's from a live one's (an isolated HQ shares the folder). On Linux bubblewrap gives each run its own /tmp already: there the folder holds
 *  only the run's git settings (gitIdentity), mounted read-only. */
const RUN_TMP = 'hq-run-tmp-'
/** Bug 498: where a run's own temp folder is made. On a Mac in /tmp, the one temp folder it may write: a short path, as the /tmp a test used to make its
 *  unix sockets in had (a socket's path may be 104 bytes at most; pytest's tmp_path in the user's temp folder is past that already). HQ's own tests give
 *  theirs (HQ_SHORT_TMPDIR, scripts/own-tmp.mjs). On Linux the folder only holds the run's git settings. */
const runTmpRoot = (): string => real(process.platform === 'darwin' ? process.env.HQ_SHORT_TMPDIR || '/tmp' : os.tmpdir())
/** Bug 498: macOS's own mktemp makes its file in the user's temp folder (/var/folders/…/T) whatever TMPDIR says, and a run may not write there: a script's
 *  `mktemp` or `mktemp -d -t name` failed. A run whose PATH gives it that mktemp gets one before it, in its own folder, that asks it for one in TMPDIR (`-p`)
 *  when no template is given (with one, a path is as the script wrote it). GNU's mktemp follows TMPDIR itself, and is left alone. */
const MKTEMP = `#!/bin/sh
skip=; for a in "$@"; do
  if [ -n "$skip" ]; then skip=; continue; fi
  case $a in --) break ;; -*[tp]) skip=1 ;; -*) ;; *) exec /usr/bin/mktemp "$@" ;; esac
done
exec /usr/bin/mktemp -p "$TMPDIR" "$@"
`
const firstOnPath = (tool: string): string | undefined => (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, tool)).find((f) => {
  try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile() } catch { return false }
})
function runTmp(): string {
  const d = fs.mkdtempSync(path.join(runTmpRoot(), `${RUN_TMP}${process.pid}-`)), shim = path.join(d, 'bin', 'mktemp')
  if (process.platform === 'darwin' && firstOnPath('mktemp') === '/usr/bin/mktemp') { fs.mkdirSync(path.dirname(shim)); writePlain(shim, MKTEMP); fs.chmodSync(shim, 0o755) }
  return d
}
const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }
/** Removes the temp folders of runs whose backend is gone: one that died mid-run never got to. In the user's temp folder too, where they were made before. */
export function sweepRunTmp(): string[] {
  const gone: string[] = []
  for (const dir of new Set([runTmpRoot(), real(os.tmpdir())])) for (const d of fs.readdirSync(dir)) {
    const pid = Number(/^hq-run-tmp-(\d+)-/.exec(d)?.[1])
    if (!pid || pid === process.pid || pidAlive(pid) || !ownFolder(path.join(dir, d))) continue // Bug 526: /tmp is everyone's
    try { fs.rmSync(path.join(dir, d), { recursive: true, force: true }); gone.push(d) } catch { /* someone else's, or busy: next start */ }
  }
  return gone
}
/** Bug 547: a mark for every process of one sandboxed run (procs.ts RUN_MARK), on a Mac; null on Linux, where bubblewrap ends them all with the run. */
export const runMark = (): string | null => process.platform === 'darwin' ? newRunMark() : null
/** Runs `cmd` in `cwd` in the sandbox with a clean environment: no tokens, no agent ids, nothing of the backend's but PATH and HOME.
 *  With no sandbox nothing runs: HQ never runs this code bare. `env`: added to that (a test run's own ports, Bug 273). `folders`: where the command starts
 *  its runners, when the caller knows (a part of a command run part by part); else read from the command (testFolders). */
export function runSandboxed(cwd: string, cmd: string, o: { network: boolean; timeoutMs: number; signal?: AbortSignal; watch?: Watch; env?: Record<string, string>
  block?: number[]; folders?: string[] | null
  /** Each piece of what the command writes to its own stdout, as it comes (stderr isn't in it). */
  onStdout?: (s: string) => void
  /** What the command reads on its stdin (else it has none): a run's key for HQ's own scripts (resultline.mjs, Bug 501), which nothing else in the sandbox
   *  can read once they have read it. Never on the command line or in the environment, which other processes there can read. */
  input?: string }):
  Promise<RunResult> {
  return new Promise((resolve) => {
    if (o.signal?.aborted) return resolve({ code: null, output: '', earlier: '', timedOut: false, sandboxFailed: false }) // stopped before it began: nothing runs
    const own = runTmp(), tmp = process.platform === 'darwin' ? own : null, gitConfig = gitIdentity(own) // on Linux `own` holds only the git settings
    const mark = runMark() // Bug 547: what every process of this run carries, found and ended when it ends
    let box: { bin: string; args: string[] }, env: Record<string, string>, main: MainHidden | undefined, proxy: ReturnType<typeof runProxy> | null = null
    // Bug 559: what of the main checkout it hides, read once: the rules are made from it, and a failure that reads more of it than git doesn't track says so
    const repo = repoOf(runFolder(cwd) ?? cwd)
    try { // Bug 489: nothing runs in a folder that isn't the one HQ made any more (runFolder); Bug 517: nor with a cache folder that isn't HQ's own
      const cache = runCache(runFolder(cwd) ?? cwd, tmp, o.network); main = repo ? untrackedIn(repo) : undefined
      // Bug 548: a Linux install step's one way out, which ends with the run (on a Mac the sandbox's rules keep it off this machine's servers)
      if (o.network && process.platform !== 'darwin') proxy = runProxy(path.join(own, 'net.sock'))
      box = sandboxCommand(cwd, cmd, { ...o, gitConfig, tmp, cache, main, proxy: proxy?.sock })
      env = { ...cleanEnv(tmp, gitConfig, cache, cmd), ...(o.network ? {} : NO_NETWORK_ENV), ...o.env, ...(mark ? { [RUN_MARK]: mark } : {}) }
    } catch (e) {
      void proxy?.close()
      void fs.promises.rm(own, { recursive: true, force: true }).catch(() => {}).then(() => resolve({ code: null, output: (e as Error).message, earlier: '', timedOut: false,
        sandboxFailed: true })); return
    }
    const { bin, args } = box
    // No stdin, as ever, unless there is something to give it: a test or an install that finds a pipe there may read it
    const p = o.input === undefined ? spawn(bin, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(bin, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }); if (p.pid) running.set(p.pid, cwd)
    if (p.stdin) { p.stdin.on('error', () => {}); p.stdin.end(o.input) } // a command that never reads it, or is gone first: nothing to tell
    let output = '', total = 0, timedOut = false, hard: NodeJS.Timeout | undefined
    const fails = failureLines(), sums = summaryLines(), names = nameWatch(o.watch ?? { names: [], files: [] }, o.folders !== undefined ? o.folders : testFolders(cmd))
    const take = (s: string) => { total += s.length; output = (output + s).slice(-TAIL); fails.take(s); sums.take(s); names.take(s) }
    p.stdout.setEncoding('utf8').on('data', (s: string) => { take(s); o.onStdout?.(s) }); p.stderr.setEncoding('utf8').on('data', take)
    const signal = (s: NodeJS.Signals) => { try { process.kill(-p.pid!, s) } catch { /* gone */ } }, kill = () => signal('SIGKILL')
    const timer = setTimeout(() => { timedOut = true; signal('SIGINT'); hard = setTimeout(kill, GRACE_MS) }, o.timeoutMs)
    o.signal?.addEventListener('abort', kill) // nobody will read what it says, so no grace for its last words (Bug 89)
    let result: RunResult | null = null // the first word wins: a program that won't start sends 'error' and then 'close'
    const done = (r: RunResult) => { clearTimeout(timer); clearTimeout(hard); o.signal?.removeEventListener('abort', kill); if (result) return; result = r
      void Promise.resolve(proxy?.close()).then(() => fs.promises.rm(own, { recursive: true, force: true })).catch(() => {}).then(() => resolve(r)) }
    p.on('error', (e) => done({ code: null, output: `${bin} wouldn't start, and HQ won't run the tests without it: ${(e as Error).message}`, earlier: '', timedOut,
      sandboxFailed: true }))
    // Bug 547: and on a Mac whatever it started that left its process group, before anyone reads what the run left: such a program could still write there
    p.on('close', (code) => { kill(); running.delete(p.pid!); clearTimeout(timer); clearTimeout(hard)
      const earlier = fails.before(total - output.length), hid = code !== 0 && !timedOut && repo && main ? hidWords(repo, main, `${earlier}\n${output}`) : ''
      const r: RunResult = { code, output: output.trim(), earlier, timedOut, sandboxFailed: /^(sandbox-exec|bwrap): /m.test(output), summary: sums.lines(),
        names: names.seen(), ...(hid ? { hid } : {}) }
      void (mark ? endMarked(mark).catch(() => 0) : Promise.resolve(0)).then(() => done(r)) })
  })
}

/** Bug 411: a test command made of several folders' suites (testParts, or a project's saved test steps), one part after another, as its `&&` would: the first
 *  part that fails ends it, and the result is that part's (its own command in `cmd`, its own output). They share one time limit. A part with an `install`
 *  installs first, in its folder, with the network on (`installed: false` when that is what failed); its tests run with it off. Each part's output is
 *  watched on its own, in its own folder, for the tests a ticket named (criteria.ts mergeWatched): one suite's output says nothing about another's tests.
 *  When all pass, what they printed comes back in order, each under its command. */
export async function runParts(cwd: string, parts: TestPart[], o: { timeoutMs: number; signal?: AbortSignal; watch?: Watch; env?: Record<string, string> }):
  Promise<RunResult & { installed?: false }> {
  const began = Date.now(), seen: { dir: string; seen: Watched }[] = [], out: string[] = [], ran: PartRan[] = []; let summary: string[] | null = []
  const left = (): number => o.timeoutMs - (Date.now() - began)
  const late = (cmd: string): RunResult => ({ code: null, output: 'The parts before it used up the time limit, so this one never started.', earlier: '', timedOut: true, sandboxFailed: false, cmd })
  for (const p of parts) {
    if (p.install) {
      const cmd = partCmd(p.dir, p.install); if (left() <= 0) return late(cmd)
      const i = await runSandboxed(cwd, cmd, { network: true, timeoutMs: left(), signal: o.signal, env: o.env })
      if (o.signal?.aborted || i.sandboxFailed || i.code !== 0) return { ...i, cmd, installed: false }
    }
    const cmd = partCmd(p.dir, p.run); if (left() <= 0) return late(cmd)
    const r = await runSandboxed(cwd, cmd, { network: false, timeoutMs: left(), signal: o.signal, watch: o.watch, env: o.env, folders: p.dir === '.' ? null : [p.dir] })
    if (o.signal?.aborted || r.sandboxFailed || r.code !== 0 || failedAnyway(r)) return { ...r, cmd } // Bug 426: a part that hid its failure ends it too
    seen.push({ dir: p.dir, seen: r.names ?? { prints: false, passed: [], skipped: [], unsure: [] } }); out.push(`$ ${cmd}\n${r.output}`)
    ran.push({ dir: p.dir, cmd, counts: testCounts(r.summary ?? null) })
    summary = summary && r.summary ? [...summary, ...r.summary] : null // one part with too many to keep: no count for the whole
  }
  return { code: 0, output: out.join('\n\n').slice(-TAIL), earlier: '', timedOut: false, sandboxFailed: false, summary, names: mergeWatched(seen), ran }
}
/** Bug 426: a run that exited 0 although its output says a test failed (`mocha || true`, a script that hides its runner's exit code): the counts, read from
 *  the runners' summary lines (testcounts.ts), with at least one failed. null for any other run. HQ goes by the counts then: the run failed. Only a failed
 *  count does it (failing, fail, failed, error, cancelled); pending, skipped, todo, pytest's xfailed and vitest's "expected fail" are no failure. */
export function failedAnyway(r: Pick<RunResult, 'code' | 'summary'>): Counts | null {
  const c = r.code === 0 ? testCounts(r.summary ?? null) : null
  return c && c.failed > 0 ? c : null
}
/** Bug 426: what HQ adds after what failed, for such a run: why it says failed when the command said all was well. '' for any other. */
export const exitedAnyway = (r: Pick<Failed, 'test' | 'exit0'>): string =>
  r.exit0 ? ` (\`${r.test}\` exited 0 all the same, but its output says ${countWords(r.exit0)})` : ''

/** Bug 515: the folder is named after a ticket's key (or a run's id), and dropWorktree removes it: a name that would be a path is refused, never joined. */
export function testWorktree(repoPath: string, key: string): string {
  if (!plainName(`${HQ_FOLDERS.test}${key}`)) throw new Error(`HQ won't make a test checkout named after ${quoted(key)}: it isn't a plain folder name`)
  return path.join(repoPath, '.claude', 'worktrees', `${HQ_FOLDERS.test}${key}`)
}
async function dropWorktree(repoPath: string, wt: string): Promise<void> {
  // Bug 509: a run on a Mac may have replaced its checkout with a link: the link goes, never what it leads to (`git worktree remove` empties a folder whose
  // .git names this worktree)
  if (!plainFolder(wt)) fs.rmSync(wt, { force: true })
  if (fs.existsSync(wt)) await killUnder(wt).catch(() => []) // a run that outlived its backend: on a Mac its working folder is all that still names it (Bug 69)
  await deleteWorktree(repoPath, wt) // Bug 580: never through a folder swapped for a link as it goes
  releaseCopy(wt) // Bug 410: what its app was given is free again, once nothing runs there
}
/** What a backend that stopped mid-test left behind. */
export async function sweepTestWorktrees(repoPath: string): Promise<void> {
  const dir = path.join(repoPath, '.claude', 'worktrees')
  for (const d of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (d.startsWith(HQ_FOLDERS.test)) await dropWorktree(repoPath, path.join(dir, d))
}

/** `hung`: it never finished, and HQ stopped it at the time limit. `unproven`: the run passed, but it skipped or never ran a test the ticket named for one of
 *  its criteria (criteria.ts); `output` is then HQ's own list of those, not the run's, and `missing` how many they are (Bug 373); `outside` (Bug 411): how many
 *  of those are in a folder the test command runs nothing in, which is the command's gap and not the ticket's. `names`: what a passing run printed about the tests it was asked to
 *  watch for. `output` and `earlier` are a run's (RunResult). `stopped`: auto mode went off
 *  or stopped the project during the run, which HQ ended there; it says nothing about the code, and nothing may follow from it (Bugs 89, 115).
 *  `seen`: what HQ's look at the app showed, when the run was asked to look once the tests had passed (smoke.ts). `looked`: a look with no tests before it
 *  (main alone, to tell what a ticket changed). `look` on a failure: it's HQ's look that failed, not the tests, and `output` is HQ's report of it. `review`:
 *  likewise for what a fresh reader of the ticket's changes found (diffcheck.ts). `exit0` (Bug 426): the command exited 0, but these counts from its output
 *  have a failed test in them, so HQ calls it a failure (failedAnyway). */
export type TestResult = { kind: 'pass'; test: string; output: string; counts: Counts | null; ms: number; names: Watched; seen?: Seen; parts?: PartRan[] }
  | { kind: 'fail'; test: string; output: string; earlier: string; hung?: boolean; unproven?: boolean; missing?: number; outside?: number; look?: boolean; review?: boolean
    asked?: boolean; tester?: boolean; basePassed?: boolean; rulesInstall?: boolean; exit0?: Counts; hid?: string } | { kind: 'no_tests' } // asked: the user's check found it
  // (hqcheck.ts), not auto mode; tester: the UI tester's findings (with look); basePassed (Bug 405): HQ ran main alone too, and its tests passed (or it has none),
  // so the failure is the ticket's; rulesInstall (Bug 416): it was the install step of HQ's own rules (detectTests) that failed, with no saved test steps;
  // hid (Bug 559): HQ's words on what it hid of the main checkout that the run read (hidWords), to go after what failed
  | { kind: 'conflicts'; files: string[] } | { kind: 'error'; why: string } | { kind: 'stopped' } | { kind: 'looked'; seen: Seen }
/** Auto mode's own runs under way, by project folder (Bug 89). A repair's try of a test command isn't one: with auto off its result goes to the user. */
const autoRuns = new Map<string, Set<AbortController>>(), stops = new Map<string, number>()
/** How many times auto mode's runs were stopped in this project. Auto reads it before it looks at anything, and a run started with an older
 *  count is stopped as it starts: auto may go off while HQ is still at the git steps before the run, with nothing yet to stop. */
export const autoGen = (repoPath: string): number => stops.get(repoPath) ?? 0
/** Auto mode went off or stopped the project (Bug 115): its runs in this project end now, a run still waiting for its turn never starts, and each one says `stopped`. */
export function stopAutoTests(repoPath: string): number {
  stops.set(repoPath, autoGen(repoPath) + 1); const s = autoRuns.get(repoPath); for (const c of s ?? []) c.abort(); return s?.size ?? 0
}
/** Who can stop a run: auto mode (its count, autoGen), a stop signal of its own (a ticket's check), or nobody (null). */
export type Owner = number | AbortSignal | null
const ownedBy = (repoPath: string, gen: Owner): { signal: AbortSignal; done: () => void } => {
  const c = new AbortController(); if (gen === null) return { signal: c.signal, done: () => {} }
  if (typeof gen !== 'number') { // its own stop: fired already, or later
    const stop = () => c.abort(); if (gen.aborted) c.abort(); else gen.addEventListener('abort', stop, { once: true })
    return { signal: c.signal, done: () => gen.removeEventListener('abort', stop) }
  }
  if (gen !== autoGen(repoPath)) c.abort()
  const s = autoRuns.get(repoPath) ?? new Set(); autoRuns.set(repoPath, s.add(c))
  return { signal: c.signal, done: () => { s.delete(c); if (!s.size && autoRuns.get(repoPath) === s) autoRuns.delete(repoPath) } }
}
export type Failed = Extract<TestResult, { kind: 'fail' }>
/** Bug 559: a failed run's hidWords, for its result. */
const hidOf = (r: Pick<RunResult, 'hid'>): { hid?: string } => r.hid ? { hid: r.hid } : {}
/** Bug 106: HQ's own test runs under way, for the page. While HQ tests a finished ticket every agent can be idle or gone, for minutes, and the board said the same
 *  words before, during and after. `what`: a ticket merged into main; main alone (as a run starts, or after a ticket failed: was main already broken?); a repair's
 *  try of a test command. `state`: in line for its turn (heavy.ts), or running; `since`: when that began. Kept in memory, like the runs themselves: a backend that
 *  stops takes its runs with it, and the next snapshot a page gets has none. */
export type Shown = { repoId: string; ticketId: string | null; what: 'ticket' | 'main' | 'command' | 'look' | 'look_main' | 'review' | 'tester' | 'map' | 'scenario'
  | 'setup_check' | 'checker' | 'replay' | 'steps_check' }
/** `behind`: while it waits, who holds the turns it waits for (heavy.ts; Bug 289: the board says behind whom). */
export type TestRunView = { id: string; repo_id: string; ticket_id: string | null; what: Shown['what']; state: 'waiting' | 'running'; since: number; behind: string[] }
const views = new Map<string, TestRunView>()
export const testRunViews = (): TestRunView[] => [...views.values()].map((v) => ({ ...v }))
/** Puts a run on the page until `over`, however it ends. `state` moves it between waiting and running. Nothing to show: both do nothing. */
function onPage(s: Shown | null): { state: (to: TestRunView['state'], behind?: string[]) => void; what: (to: Shown['what']) => void; over: () => void } {
  if (!s) return { state: () => {}, what: () => {}, over: () => {} }
  const v: TestRunView = { id: id('test'), repo_id: s.repoId, ticket_id: s.ticketId, what: s.what, state: 'running', since: now(), behind: [] }
  views.set(v.id, v); patch('test_run', v.id, { ...v })
  return {
    // still waiting, behind someone else now: the same wait, so its clock goes on
    state: (to, behind = []) => { const b = to === 'waiting' ? behind : [], moved = v.state !== to
      if ((!moved && b.join('\n') === v.behind.join('\n')) || !views.has(v.id)) return
      if (moved) { v.state = to; v.since = now() }
      v.behind = b; patch('test_run', v.id, { state: to, since: v.since, behind: b }) },
    // the tests are over and the look has begun: the same run, saying what it's doing now
    what: (to) => { if (v.what === to || !views.has(v.id)) return; v.what = to; v.since = now(); patch('test_run', v.id, { what: to, since: v.since }) },
    over: () => { if (views.delete(v.id)) patch('test_run', v.id, null) },
  }
}
/** Bug 431: what a run with the network off (the tests, HQ's look at the app) tells package managers, so none goes looking for the network on its own.
 *  pnpm 12 does before a script: `verifyDepsBeforeRun` installs when node_modules is missing or is the copy seedPackages made (to pnpm a moved folder is
 *  out of date), and a v12 `packageManager` pin not yet in pnpm-lock.yaml fetches pnpm's own details. Offline, each retried for 70 s, then failed, and the
 *  install had emptied the copy first, so tests that pass failed too. `false`, not `error`: `error` fails every run with a copied node_modules. Spelled
 *  pnpm_config_: pnpm 12 reads no npm_config_ settings, and npm warns about any it doesn't know. Spike 2026-11-26 (pnpm 12.23.0, Yarn 4.19.0, Bun
 *  1.4.5): Yarn and Bun install nothing before a script, and a missing install fails in a second either way. */
const NO_NETWORK_ENV = { pnpm_config_verify_deps_before_run: 'false', pnpm_config_pm_on_fail: 'ignore' }
/** The user's git name and email, from their global git settings (includes followed); '' for one not set, or one that won't fit on a line. */
const globalGit = (key: string): string => {
  try {
    const v = gitExecSync(['config', '--global', '--includes', '--get', key], { cwd: os.homedir(), timeout: 5_000 })
      .replace(/\n$/, '')
    return /[\n\r\0]/.test(v) ? '' : v
  } catch { return '' }
}
/** Bug 485: the run's own global git settings, in its own folder `dir` (which HQ just made): only the user's git name and email, so a test that commits in a
 *  scratch repo works as it does in an engineer's session, and nothing else of theirs (no credential helper, no `insteadOf` rewrites, no aliases or
 *  includes). They are in the repo's own commits already. Null when the user has none: the run gets none either (as CI). */
export function gitIdentity(dir: string): string | null {
  const name = globalGit('user.name'), email = globalGit('user.email'); if (!name && !email) return null
  const val = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`, file = path.join(dir, 'gitconfig')
  writePlain(file, `[user]\n${name ? `\tname = ${val(name)}\n` : ''}${email ? `\temail = ${val(email)}\n` : ''}`)
  return file
}
/** Bug 485: the run can't read the home (readsBack; on Linux it is an empty folder), and git stops on a ~/.gitconfig it can't read ("fatal: unable to
 *  access"), even for `git --version`: its global settings are gitIdentity's file, else none. On a Mac a folder of its own in the run's temp folder is where
 *  tools that follow XDG look for their settings (git's global ignore file, uv's), so none trips over a file in the home it can't read. */
const noHomeConfig = (tmp: string | null, gitConfig: string | null): Record<string, string> => ({ GIT_CONFIG_GLOBAL: gitConfig ?? '/dev/null',
  ...(tmp ? { XDG_CONFIG_HOME: path.join(tmp, '.config') } : {}) })
/** Bug 498: on a Mac, the places in the user's temp and cache folders (/var/folders) a run's tools would write, which it can't: its own temp folder instead.
 *  clang's module cache (an Objective-C `@import`, Swift's C modules), which the user's own builds share: a run could put what it liked in it before. The
 *  mktemp that makes its files in TMPDIR (runTmp). */
const ownPlaces = (tmp: string | null): Record<string, string> => {
  if (!tmp) return {}
  const shim = path.join(tmp, 'bin'), PATH = process.env.PATH ?? '/usr/bin:/bin'
  return { CLANG_MODULE_CACHE_PATH: path.join(tmp, 'clang-modules'), ...(fs.existsSync(path.join(shim, 'mktemp')) ? { PATH: `${shim}${path.delimiter}${PATH}` } : {}) }
}
/** The clean environment everything in the sandbox runs with: no tokens, no agent ids, nothing of the backend's but PATH and HOME. `tmp`: its own temp folder.
 *  `gitConfig`: its own global git settings (gitIdentity). `cache`: where its package tools keep what they download (runCache), and `cmd` the command, for
 *  pnpm's second name for its store (installCaches); none (a run of HQ's own with no project): its own temp folder's. */
export const cleanEnv = (tmp: string | null, gitConfig: string | null = null, cache: RunCache | null = null, cmd = ''): Record<string, string> => ({ HOME: os.homedir(),
  PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmp ?? '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8', CI: '1', ...cacheVars(cache ?? runCache('/', tmp, false), tmp, cmd),
  ...noHomeConfig(tmp, gitConfig), ...ownPlaces(tmp),
  ...(process.env.RUSTUP_HOME ? { RUSTUP_HOME: process.env.RUSTUP_HOME } : {}) }) // rustup's toolchains, if they aren't in ~/.rustup
/** Bug 517: what a run that may only read its project's caches (the network off: runCache) is told instead, for what its tools write each time they run:
 *  npm's log of each command (in its own temp folder, gone with it); Go's build cache, which `go test` fills, and uv's, which `uv run` can't start without
 *  writing (real runs, Go 1.26, uv 0.12): in the project's folder for such runs (`off`), so the next test run builds warm. Its outputs are what later
 *  builds run, so never one a run with the internet, or another project, reads. Read-only, npm, pnpm 9 to 12, Yarn 1 and 4 (through Corepack), Bun, pip
 *  and cargo ran their tests as before (real runs, 2026-12-03). */
const readOnlyVars = (tmp: string, off: string | null): Record<string, string> => ({ npm_config_logs_dir: path.join(tmp, 'npm-logs'),
  npm_config_update_notifier: 'false', GOCACHE: path.join(off ?? tmp, 'go-build'), UV_CACHE_DIR: path.join(off ?? tmp, 'uv') })
/** Where a run's package tools keep what they download (cacheEnv, installCaches), in its cache (runCache); pnpm's second name for its store only for a
 *  pnpm install (npm warns about it). */
export const cacheVars = (c: RunCache, tmp: string | null, cmd: string): Record<string, string> => ({ ...cacheEnv(c.dir), ...installCaches(c.dir, /\bpnpm install\b/.test(cmd)),
  ...(c.write ? {} : readOnlyVars(tmp ?? '/tmp', c.off)) })
/** A temp folder of its own for something HQ runs sandboxed on a Mac (null on Linux, where bubblewrap gives each run its own /tmp), and what removes it. */
export function ownTmp(): { tmp: string | null; done: () => Promise<void> } {
  const tmp = process.platform === 'darwin' ? runTmp() : null
  return { tmp, done: () => (tmp ? fs.promises.rm(tmp, { recursive: true, force: true }) : Promise.resolve()).catch(() => {}) }
}
/** A throwaway checkout of `sha` for work of auto mode's that isn't a test run (the tester, tester.ts): made, handed to `fn` with the signal that auto mode
 *  going off or stopping fires, and removed with everything still running in it, however `fn` ends. In turn with builds and test runs, and on the page
 *  (`show`) meanwhile. `stopped`: the signal fired before `fn` began. `key`: the checkout's folder (hq-test-<key>), and the name the line of turns gives it;
 *  `{ dir, name }` when they differ (Bug 460: a folder of each run's own, under the same name for the user). */
export async function inCheckout<T>(repoPath: string, sha: string, key: string | { dir: string; name: string }, auto: Owner, show: Shown | null,
  fn: (wt: string, signal: AbortSignal) => Promise<T>): Promise<T | 'stopped'> {
  const { dir, name } = typeof key === 'string' ? { dir: key, name: key } : key
  const wt = testWorktree(repoPath, dir), { signal, done } = ownedBy(repoPath, auto); let page = onPage(null)
  try {
    if (signal.aborted) return 'stopped'
    await dropWorktree(repoPath, wt); fs.mkdirSync(path.dirname(wt), { recursive: true })
    await git(repoPath, ['worktree', 'add', '--detach', '--quiet', wt, sha]); await seedPackages(repoPath, wt)
    page = onPage(signal.aborted ? null : show)
    return await withTurn(`HQ's tester (${name})`, 'tests', async () => { if (signal.aborted) return 'stopped' as const; page.state('running'); return fn(wt, signal) },
      (b) => page.state('waiting', b), { ticket: show?.ticketId, place: repoPath })
  } finally { done(); await dropWorktree(repoPath, wt).finally(page.over) }
}
/** On the page while auto mode does something for a ticket that isn't a run of this module's: a reader on its changes (diffcheck.ts), say. */
export const showing = (s: Shown): { over: () => void } => onPage(s)
/** A signal that auto mode going off or stopping the project fires, for work of auto mode's that isn't a test run (Bugs 89, 115): `gen` is autoGen's count as
 *  auto read it, and `done` gives the signal up. */
export const autoWork = (repoPath: string, gen: Owner): { signal: AbortSignal; done: () => void } => ownedBy(repoPath, gen)
/** What failed, for the user: the first line that names it, never a stack trace. The engineer gets the whole output. */
export function failedLine(output: string): string {
  const lines = output.split('\n').map((l) => shownLine(l).replace(ANSI, '').trim()).filter(Boolean)
  let hit: string | undefined
  for (const [i, l] of lines.entries()) {
    hit = /^FAIL\s+\S+$/.test(l) ? jestFailure(lines, i + 1) ?? l // Bug 395: jest's `FAIL ./a.test.js` names the file; the test comes after it
      : /^(✖|×|---\s*FAIL\b|FAIL\b|FAILED\b|not ok\b|error\b|E\s|thread '.+' panicked\b)/i.test(l) && !/^✖ failing tests/i.test(l) ? l
      : /^test .+ \.\.\. FAILED$/.test(l) ? l : /^\d+ failing$/.test(l) ? mochaFailure(lines, i + 1) : undefined // cargo's: its own, then its panic
    if (hit) break
  }
  hit ??= lines.find((l) => /\berror\b|\bfailed?\b/i.test(l) && !/^(at |ℹ|#)/.test(l)) ?? lines.find((l) => /^\w+(Error|Exception)\b/.test(l)) ?? lines.at(-1) ?? ''
  // node's `(1.2ms)`, jest's `(1 ms)`; vitest's bare `3ms` after a failed test (Bug 395)
  return hit.replace(/^(×.*?)\s+\d+ms$/, '$1').replace(/\s*\(\d[\d.]* ?ms\)$/, '').slice(0, 140)
}
/** Bug 395: the first test jest says failed after its `FAIL <file>` line: its `● suite › test` heading (`● Console` is what a test logged), else
 *  its `✕ test` line in the file's list. */
function jestFailure(lines: string[], at: number): string | undefined {
  const rest = lines.slice(at)
  return rest.find((l) => /^● /.test(l) && l !== '● Console') ?? rest.find((l) => /^✕ /.test(l))
}
/** Bug 391: the first test in the list mocha prints after `2 failing`, its suites and title on lines of their own, the last one ending in ":":
 *  `1) book list` / `marks a book due soon:` reads `1) book list marks a book due soon`, as mocha's `list` reporter names it. */
function mochaFailure(lines: string[], at: number): string | undefined {
  if (!/^\d+\) /.test(lines[at] ?? '')) return undefined
  const end = lines.slice(at, at + 8).findIndex((l) => l.endsWith(':'))
  return end < 0 ? lines[at] : lines.slice(at, at + end + 1).join(' ').slice(0, -1)
}
// At most `max` characters of the start or the end, cut between lines
const firstChars = (s: string, max: number): string => { if (s.length <= max) return s; const i = s.lastIndexOf('\n', max); return `${s.slice(0, i > 0 ? i : max)}\n…` }
const lastChars = (s: string, max: number): string => s.length <= max ? s : `…\n${s.slice(s.indexOf('\n', s.length - max) + 1 || s.length - max)}`
/** What a failed run printed, for an engineer, in about `max` characters: the lines that named a failure early on, then the end
 *  (Bug 82: the end alone can be thousands of passing tests, and HQ used to send only that). */
export function failReport(r: Pick<Failed, 'output' | 'earlier'>, max: number): string {
  if (!r.earlier) return lastChars(r.output, max)
  const head = `Lines that named a failure or an error, from earlier in the output:\n${firstChars(r.earlier, Math.max(max / 2, max - r.output.length - 100))}`
  return `${head}\n\nThe end of the output:\n${lastChars(r.output, Math.max(500, max - head.length))}`
}
/** Bug 500: what a run printed, in an agent's text, as a block of output that no line of it can end: fenced with more backticks than any run of them
 *  inside, and said to be output. A failing test's output is anyone's words (a test, a dependency), and the repair engineer read it as part of HQ's. */
export const printed = (output: string): string => outputBlock('What the run printed', output) // Bug 552: fence.ts, for every prompt
/** The tests on commit `sha`. `custom`: the user's own command (it replaces the test step; the install step still comes from the files).
 *  `auto`: auto mode's own run, which turning it off or a stop ends: autoGen's count as auto read it. `show`: whose run the page says this is (Bug 106),
 *  from when HQ knows there are tests to run; a run stopped before that is never shown. */
/** `watch`: test names and files to look for in what the run prints (a ticket's map of its criteria's tests). `look`: once the tests pass, start the app in the
 *  same checkout and open its pages (smoke.ts). `only`: the look alone, with no tests before it. `steps` (Bug 411): the project's saved test steps
 *  (teststepsstore.ts). With no command of the user's own they are what runs, part by part, each part installing first; with one, their installs still run
 *  before it (the user's command says what to test, not what it needs installed). */
export type RunOpts = { watch?: Watch; look?: LookPlan | null; only?: 'look'; steps?: { parts: SavedPart[] } | null; again?: string } // again: see nodePart
async function runAt(repoPath: string, sha: string, key: string, custom: string | null, auto: Owner, show: Shown | null, o: RunOpts = {}): Promise<TestResult> {
  let wt: string; try { wt = testWorktree(repoPath, key) } catch (e) { return { kind: 'error', why: (e as Error).message } } // Bug 515
  const { signal, done } = ownedBy(repoPath, auto), stopped = { kind: 'stopped' } as const
  let page = onPage(null)
  /** The look, in the checkout as the tests left it: the same turn, sandbox and end as the tests (auto off, a stop, the time limit, the backend going down). */
  const look = async (plan: LookPlan): Promise<Seen | null> => { const s = await lookIn(wt, plan, { signal, run: runSandboxed }); return s.kind === 'stopped' ? null : s }
  try {
    if (signal.aborted) return stopped
    await dropWorktree(repoPath, wt)
    fs.mkdirSync(path.dirname(wt), { recursive: true })
    await git(repoPath, ['worktree', 'add', '--detach', '--quiet', wt, sha])
    await seedPackages(repoPath, wt)
    if (o.only === 'look' && o.look) {
      const plan = o.look; page = onPage(signal.aborted ? null : show)
      return await withTurn(`HQ's look at ${key}`, 'tests', async (): Promise<TestResult> => {
        if (signal.aborted) return stopped
        page.state('running'); const seen = await look(plan); return seen ? { kind: 'looked', seen } : stopped
      }, (b) => page.state('waiting', b), { ticket: show?.ticketId, place: repoPath })
    }
    const found = detectTests(wt, o.again)
    // Bug 411: saved steps come before the rules. A part whose folder has no tests on this commit is left out; with none left, the rules decide as before
    const here = o.steps ? partsHere(o.steps.parts, await filesAt(wt).catch(() => [])) : []
    // Bug 499: a command of the steps that HQ doesn't run by itself (not only a package manager's install, not a plain run of a program) runs only once the
    // user has OK'd it word for word, however the steps got here (saved before HQ asked, edited on disk). With the user's own command, only the installs run
    const held = partAsks(here, wt, { installsOnly: !!custom }); if (held.length) return { kind: 'error', why: heldWords(held) }
    const mine = here.map((p): TestPart => ({ dir: p.dir, run: p.test, install: p.install ?? null }))
    const plan: TestPlan | null = custom ? (mine.length ? { install: null, test: custom } : { install: found?.install ?? null, test: custom, stop: found?.stop })
      : mine.length ? { install: null, test: chain(mine.map((p) => ({ dir: p.dir, test: p.run }))) } : found
    if (!plan) return { kind: 'no_tests' }
    if (plan.stop || plan.noTool) return { kind: 'error', why: (plan.stop || plan.noTool)! } // Bug 392: never npm in its place; Bug 403: nor for the test script
    const timeoutMs = getSetting('test_timeout_min', DEFAULTS.test_timeout_min) * 60_000
    page = onPage(signal.aborted ? null : show)
    return await withTurn(`HQ's test of ${key}`, 'tests', async (): Promise<TestResult> => { // in line with engineers' own builds and test runs (Bug 76); the time limit starts with the run
      if (signal.aborted) return stopped // it waited for its turn and auto went off or stopped meanwhile
      page.state('running')
      // Bug 273: ports of its own while it has its turn, as an engineer has (runports.ts): a test that starts a server on `$PORT || 3000` clashed with
      // another HQ's run or the user's app. Given back however the run ends; a backend that goes down kills the run and forgets the block with it
      const ports = await runPorts().catch(() => null), env = ports?.env
      if (!ports) emit({ agentId: null, source: 'system', kind: 'testrun.no_ports', payload: { key } })
      try {
        if (signal.aborted) return stopped
        if (plan.install) {
          const i = await runSandboxed(wt, plan.install, { network: true, timeoutMs, signal, env })
          if (signal.aborted) return stopped
          if (i.sandboxFailed) return { kind: 'error', why: `HQ couldn't start its sandbox: ${i.output.slice(0, 400)}` }
          if (i.code !== 0) {
            return { kind: 'fail', test: plan.install, output: i.timedOut ? `Installing packages took over ${timeoutMs / 60_000} minutes.` : i.output, earlier: i.earlier, rulesInstall: true,
              ...hidOf(i) }
          }
        }
        // Bug 411: a command HQ built from several folders' suites runs one part at a time, each judged on its own output; any other runs whole
        const late = (): string => `Installing packages took over ${timeoutMs / 60_000} minutes.`
        if (custom && mine.length) { // the user's own command, after the saved steps' installs (each in its folder)
          for (const p of mine.filter((x) => x.install)) {
            const cmd = partCmd(p.dir, p.install!), i = await runSandboxed(wt, cmd, { network: true, timeoutMs, signal, env })
            if (signal.aborted) return stopped
            if (i.sandboxFailed) return { kind: 'error', why: `HQ couldn't start its sandbox: ${i.output.slice(0, 400)}` }
            if (i.code !== 0) return { kind: 'fail', test: cmd, output: i.timedOut ? late() : i.output, earlier: i.earlier, ...hidOf(i) }
          }
        }
        const parts = custom ? testParts(plan.test) : mine.length ? mine : testParts(plan.test), began = Date.now()
        const r = parts ? await runParts(wt, parts, { timeoutMs, signal, watch: o.watch, env }) : await runSandboxed(wt, plan.test, { network: false, timeoutMs, signal, watch: o.watch, env })
        if (signal.aborted) return stopped
        if (r.sandboxFailed) return { kind: 'error', why: `HQ couldn't start its sandbox: ${r.output.slice(0, 400)}` }
        const anyway = failedAnyway(r) // Bug 426: exited 0, but its output says a test failed
        if (r.code === 0 && !anyway) {
          const pass: TestResult = { kind: 'pass', test: plan.test, output: r.output.replace(ANSI, ''), counts: testCounts(r.summary ?? null), ms: Date.now() - began, // Bug 126
            names: r.names ?? { prints: false, passed: [], skipped: [], unsure: [] }, ...(r.ran ? { parts: r.ran } : {}) }
          if (!o.look) return pass
          page.what(show?.what === 'main' ? 'look_main' : 'look'); const seen = await look(o.look) // the tests passed: now, does the app open?
          return seen ? { ...pass, seen } : stopped
        }
        if ('installed' in r && r.installed === false) return { kind: 'fail', test: r.cmd ?? plan.test, output: r.timedOut ? late() : r.output, earlier: r.earlier, ...hidOf(r) } // a part's install
        // a run that hung: whoever reads it says so; the part that failed, by its own command
        return { kind: 'fail', test: r.cmd ?? plan.test, hung: r.timedOut, output: r.output, earlier: r.earlier, ...(anyway ? { exit0: anyway } : {}), ...hidOf(r) }
      } finally { ports?.done() }
    }, (b) => page.state('waiting', b), { ticket: show?.ticketId, place: repoPath }) // Bugs 309, 312
  } catch (e) { return { kind: 'error', why: (e as Error).message.split('\n')[0] ?? 'unknown error' } }
  finally { done(); await dropWorktree(repoPath, wt).finally(page.over) } // off the page once its checkout has gone: only then does whoever asked hear the result
}
/** The tests on `branch` merged into `base` (a ref): main isn't touched, and the commit tested goes away unused. */
export async function testCombined(repoPath: string, base: string, branch: string, key: string, custom: string | null, auto: Owner = null,
  show: Shown | null = null, o: RunOpts = {}): Promise<TestResult> {
  const c = await combinedCommit(repoPath, base, branch)
  if ('conflicts' in c) return { kind: 'conflicts', files: c.conflicts }
  if ('error' in c) return { kind: 'error', why: c.error }
  return runAt(repoPath, c.sha, key, custom, auto, show, o)
}
/** HQ's look at the app on `base` alone, no tests: when a ticket's look showed something wrong, was it already like that? */
export const lookAtBase = (repoPath: string, base: string, key: string, plan: LookPlan, auto: Owner = null, show: Shown | null = null): Promise<TestResult> =>
  runAt(repoPath, base, `${key}-main`, null, auto, show, { look: plan, only: 'look' })
/** The tests on `base` alone: when a ticket fails, is it the ticket, or was main already broken? */
export const testBase = (repoPath: string, base: string, key: string, custom: string | null, auto: Owner = null, show: Shown | null = null, o: RunOpts = {}): Promise<TestResult> =>
  runAt(repoPath, base, `${key}-main`, custom, auto, show, o)
