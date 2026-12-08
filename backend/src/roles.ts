// Role definitions: models, permission mode, tools, settings generator. Mirrors the plan §2.3/§2.4 and the M0-validated spike settings.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PATHS, PORTS, DEFAULTS, MODES, modeOr, ENGINEER_CACHE, TURN_WAIT_S, HQ_AWAY_WAIT_S, type Mode, type ModelKey } from './config.ts'
import { getSetting, one } from './db.ts'
import { ghFolders } from './ghaccount.ts'
import { asPort, real, shq } from './util.ts'
import { BROWSER_TOOLS } from './uitesterrules.ts'
import { REGISTRIES, usableHosts } from './downloads.ts'
import { keeps, SANDBOX_HIDDEN } from './agentenv.ts'
import { GIT_DIR_RULE, protectedParents, shutKinds, type ProtectedKind } from './protectedrules.ts'
import { folderRules, heldFiles, MAX_RULES, worktreeListing } from './projectfolders.ts'
import { gitExecSync } from './gitsafe.ts'
import { plainFolder, plainUnder, plainWay } from './safefs.mjs'
import { ownLockDirs, projectCache } from './cachedirs.ts'
import { socketPath } from './tmux.ts'

export type Role = 'tpm' | 'architect' | 'engineer' | 'launcher' | 'tester'
const HOME = os.homedir()
const MAC = process.platform === 'darwin'
/** Bug 87: an agent's token goes in a header, never in the hook's URL. With HQ down, Claude Code prints a failed http hook's URL on the
 *  agent's screen ("HTTP 502 from <url>"), where the model reads it; it never prints the headers. */
const HOOK_URL = () => `http://127.0.0.1:${PORTS.hooks}/hooks`
export const TOKEN_HEADER = 'X-HQ-Token'
/** The SessionStart hook is a command (curl): the header comes from this file in the agent's folder, so the command holds no token either. */
export const HOOK_HEADER_FILE = 'hook-header'
export const hookHeaderLine = (token: string) => `${TOKEN_HEADER}: ${token}\n`
const hook = (token: string, timeout: number, extra: Record<string, unknown> = {}) => ({ type: 'http', url: HOOK_URL(), headers: { [TOKEN_HEADER]: token }, timeout, ...extra })

/** Bug 555: TaskStop, Claude Code's own stop for a background task, so an engineer can stop the dev server it started with run_in_background. A later
 *  command's `kill` can't: on a Mac each command is a sandbox of its own, which may signal only its own processes ("operation not permitted"), and the
 *  server held the engineer's port until a Fresh start. TaskStop acts only on the session's own tasks. */
export const ENGINEER_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'LSP', 'ToolSearch', 'EnterPlanMode', 'ExitPlanMode', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate',
  'TaskStop', 'Agent']
export const ENGINEER_DISALLOWED = ['EnterWorktree', 'ExitWorktree', 'WebFetch', 'WebSearch', 'SendMessage', 'ListAgents', 'AskUserQuestion', 'Monitor', 'Skill']
/** Where engineers may download packages from: npm, PyPI and crates.io (each index + files; Bug 71), and Go's module mirror and checksum database
 *  (Bug 415: the mirror serves the modules' zips itself, so `go mod download` needs no other host; real 2.1.322, 2026-11-26). Bug 494: each only for a
 *  project whose files call for it (projectRegistries). Any other host is refused, and HQ tells the user which one (downloads.ts). On a Mac, Go also
 *  needs `sandbox_system_certs` (systemCerts below). */
export const PACKAGE_REGISTRIES = REGISTRIES.flatMap((r) => r.hosts)
/** Bug 536: an engineer never publishes a package or logs in to a registry. An allowed registry can be written to as well as read: the proxy sees only a
 *  host (https is one tunnel to it, any method; real 2.1.322, 2026-12-03: a PUT and a whole `npm publish` went through to an allowed host), so npm's can
 *  take a package published with a token an engineer was handed. Like the other Bash(...) rules a convenience, not a boundary (a script can still do
 *  it): it stops the plain command, by mistake or on a hostile text's say-so. PyPI's and crates.io's upload hosts aren't on any list. */
export const PUBLISH_DENIED = ['npm publish*', 'npm unpublish*', 'npm login*', 'npm adduser*', 'npm token*', 'pnpm publish*', 'yarn publish*',
  'yarn npm publish*', 'yarn npm login*', 'bun publish*', 'cargo publish*', 'cargo login*', 'twine upload*', 'uv publish*', 'poetry publish*',
  'flit publish*', 'hatch publish*'].map((c) => `Bash(${c})`)
/** Folders never looked in for a project's package files: installed packages, build output, environments. Hidden folders neither (.git, .venv, and
 *  .claude, which holds the engineers' worktrees: a worktree is looked in by itself). */
const NOT_THE_PROJECT = new Set(['node_modules', 'vendor', 'target', 'dist', 'build', 'out', '__pycache__', 'site-packages', 'venv', 'env', 'Pods'])
/** Package files of languages none of the registries serves: a project with only these gets no registry. */
const OTHER_LANGUAGE = new RegExp(String.raw`^(?:Gemfile|composer\.json|pom\.xml|(?:build|settings)\.gradle(?:\.kts)?|mix\.exs|Package\.swift|pubspec\.yaml|`
  + String.raw`.+\.(?:csproj|fsproj|sln|cabal)|stack\.yaml|dune-project|CMakeLists\.txt|meson\.build|build\.zig|deps\.edn|project\.clj|Project\.toml)$`)
/** Bug 494: the registry hosts a project's agents get, from the package files in `roots` (the main checkout, and the agent's worktree when it has one:
 *  a ticket that added the first go.mod gets Go's mirror at its next start), in each folder down to 4 below the top (a monorepo's `api/go.mod` and
 *  `web/package.json`). Read when a session starts: Claude Code reads its sandbox's list once. A project with no package files at all gets every
 *  registry: its first ticket picks the language. At most 5,000 folders are looked in. */
export function projectRegistries(roots: (string | null | undefined)[]): string[] {
  const found = new Set<number>(); let other = false, seen = 0
  const look = (dir: string, depth: number): void => {
    if (found.size === REGISTRIES.length || ++seen > 5000) return
    let entries: fs.Dirent[] = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (!e.isFile()) continue
      REGISTRIES.forEach((r, i) => { if (r.is(e.name, path.basename(dir))) found.add(i) })
      if (OTHER_LANGUAGE.test(e.name)) other = true
    }
    if (depth < 4) for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && !NOT_THE_PROJECT.has(e.name)) look(path.join(dir, e.name), depth + 1)
  }
  for (const r of new Set(roots.filter((x): x is string => !!x))) look(r, 0)
  if (!found.size && !other) return PACKAGE_REGISTRIES
  return REGISTRIES.filter((_, i) => found.has(i)).flatMap((r) => r.hosts)
}
/** The hosts an agent's sandbox was given when it started (its settings file): what a "Download refused" notice says it had. Empty when unreadable. */
export function agentHosts(agentDir: string): string[] {
  try { return (JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8'))?.sandbox?.network?.allowedDomains ?? []).filter((h: unknown) => typeof h === 'string') } catch { return [] }
}
export { REGISTRY_WORDS } from './downloads.ts' // PACKAGE_REGISTRIES in a user's words (there, so the page can say them too)
/** Bugs 412, 415: whether agents' sandbox may use macOS's certificate checker (trustd). Claude Code's sandbox blocks it, and pip (24.2 and later) and Go
 *  check every download with it, so both fail there with "OSStatus -26276" (not the proxy's doing: it doesn't decrypt anything, and uv, npm and cargo,
 *  which carry their own list of certificates, download through it fine). The user's setting, off unless they turn it on: trustd fetches what a
 *  certificate names (its issuer, revocation lists) from any host, and a sandboxed command can hand it a certificate of its own. Linux has no trustd. */
export const systemCerts = (): boolean => process.platform === 'darwin' && getSetting('sandbox_system_certs', DEFAULTS.sandbox_system_certs) === 'on'
/** Bug 71: rustup puts `cargo` and `rustc` in ~/.cargo/bin and the toolchains in ~/.rustup, and an engineer's sandbox reads nothing in home
 *  (blockReadsOutsideWorkingDirectories), so its `cargo` was "operation not permitted". The sandbox may read those two folders and nothing
 *  else of home: not the rest of ~/.cargo (its credentials; crates download to the engineers' CARGO_HOME, cacheEnv). Both spellings of a
 *  linked folder, as the sandbox compares real paths (Bug 59). None when rustup isn't installed. */
export function rustReads(): string[] {
  const dirs = [path.join(process.env.CARGO_HOME || path.join(HOME, '.cargo'), 'bin'), process.env.RUSTUP_HOME || path.join(HOME, '.rustup')]
  return [...new Set(dirs.filter((d) => fs.existsSync(d)).flatMap((d) => [d, real(d)]))]
}
/** Bug 562: the folder where Go (1.23 and later) keeps its own usage counters, os.UserConfigDir()/go/telemetry, which every `go` command reads. Go has no
 *  environment switch for it (GOTELEMETRY is read-only; only `go telemetry off` turns it off, in a file in that folder). */
export const goTelemetryDir = (platform: NodeJS.Platform = process.platform, home: string = os.homedir(), xdg = process.env.XDG_CONFIG_HOME): string =>
  path.join(platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.config'), 'go', 'telemetry')
/** Bug 562: unreadable in an engineer's sandbox (real 2.1.322 on a Mac, 2026-12-04), so every `go` command printed "error acquiring upload taken: statting
 *  token file: ... operation not permitted" first. Readable, never writable: Go then finds its last upload mark, counts nothing and says nothing. Go's own
 *  counts of its own commands, nothing of the user's. Both spellings of a linked folder; none when Go never ran here. */
export function goReads(): string[] { const d = goTelemetryDir(); return fs.existsSync(d) ? [...new Set([d, real(d)])] : [] }
/** Bug 562: Go stamps a build with its checkout's commit (-buildvcs), and takes only a `.git` folder for a checkout, so in a ticket's worktree (whose
 *  `.git` is a file) it runs git in the user's own checkout above it: refused in an engineer's sandbox ("error obtaining VCS status: exit status 128",
 *  so `go build` failed), and the wrong commit outside it. Off for engineers; a GOFLAGS the user passes on (HQ_AGENT_ENV) is kept, first. */
export const goEnv = (env: NodeJS.ProcessEnv = process.env): Record<string, string> =>
  ({ GOFLAGS: [keeps('GOFLAGS', env) ? env.GOFLAGS?.trim() : '', '-buildvcs=false'].filter(Boolean).join(' ') })
/** Places in home that hold credentials or HQ's and Claude's own files: nothing a sandboxed run does may read them (testrun.ts), and no folder
 *  that holds one is ever opened to an agent (toolReads). */
export const HOME_SECRETS = ['.claude', '.claude.json', '.ssh', '.aws', '.config/gh', '.config/gcloud', '.netrc', '.git-credentials', '.npmrc', '.pypirc',
  '.docker', '.kube', '.gnupg', '.cargo/credentials.toml', '.cargo/credentials']
/** Bug 413: the package tools and language runtimes an engineer runs, which their installers often put in home (uv in ~/.local/bin, Poetry
 *  in a venv under ~/Library or ~/.local/share, pnpm and Yarn from npm's global folder or Corepack, node from nvm). */
export const HOME_TOOLS = ['node', 'npm', 'npx', 'corepack', 'pnpm', 'yarn', 'bun', 'deno', 'uv', 'uvx', 'poetry', 'pdm', 'pipenv', 'hatch',
  'python', 'python3', 'pip', 'pip3', 'go']
/** Folders of home many programs share: never opened whole, only a tool's own folder inside them. */
const SHARED = ['', '.local', '.local/share', '.local/lib', '.local/state', '.config', '.cache', 'Library', 'Library/Application Support',
  'Library/Caches', 'Library/Preferences', 'bin', 'Documents', 'Desktop', 'Downloads']
/** Bug 413: an agent's sandbox reads nothing in home (blockReadsOutsideWorkingDirectories), so a package tool installed there was unseen
 *  (`which uv`: not found, and `sh -c uv` too) or couldn't run at all (Poetry, a script in its own venv). For each of HOME_TOOLS that HQ's
 *  PATH finds in home: the program (both spellings: the link on PATH and its real file) and the folder it belongs to, and nothing else of
 *  home: a node package's folder (npm's global pnpm and Yarn, Corepack's shims), else the folder holding a `bin` or `shims` folder (a venv,
 *  nvm's node, pyenv), and the Python a venv was made from when that is in home too. Never a folder many programs share (~/.local), nor
 *  one that holds a HOME_SECRETS place (~/.cargo): a lone program (uv in ~/.local/bin) is opened by itself. */
export function toolReads(PATH: string = process.env.PATH ?? '', home: string = HOME): string[] {
  const homes = [...new Set([home, real(home)])]
  const inHome = (p: string) => homes.some((h) => { const r = path.relative(h, p); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r) })
  const secrets = [...homes.flatMap((h) => HOME_SECRETS.map((s) => path.join(h, s))), PATHS.home, real(PATHS.home), ...ghFolders()]
  const shared = new Set(homes.flatMap((h) => SHARED.map((s) => path.join(h, s))))
  const within = (a: string, b: string) => a === b || a.startsWith(b + path.sep)
  const safe = (d: string) => inHome(d) && !shared.has(d) && !secrets.some((s) => within(s, d) || within(d, s))
  const reads: string[] = []
  const at = (p: string) => path.join(real(path.dirname(p)), path.basename(p)) // a link's own place by its real path
  const add = (p: string) => { for (const q of [p, at(p), real(p)]) if (inHome(q) && safe(q)) reads.push(q) }
  const ownFolder = (file: string): string | null => { // a node package, or the folder a bin/ or shims/ folder belongs to
    for (let d = path.dirname(file); inHome(d); d = path.dirname(d)) {
      const up = path.dirname(d)
      if (path.basename(up) === 'node_modules' || (path.basename(up).startsWith('@') && path.basename(path.dirname(up)) === 'node_modules')) return d
    }
    const d = path.dirname(file)
    return ['bin', 'shims'].includes(path.basename(d)) && safe(path.dirname(d)) ? path.dirname(d) : null
  }
  const dirs = PATH.split(path.delimiter).filter(Boolean)
  for (const tool of HOME_TOOLS) {
    const found = dirs.map((d) => path.join(d, tool)).find((f) => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile() } catch { return false } })
    if (!found) continue
    const file = real(found)
    if (!inHome(found) && !inHome(file)) continue
    add(found); add(file)
    const own = ownFolder(file); if (!own) continue
    add(own)
    let base = '' // a venv's Python: `home = <its bin folder>` in pyvenv.cfg
    try { base = /^home\s*=\s*(.+?)\s*$/m.exec(fs.readFileSync(path.join(own, 'pyvenv.cfg'), 'utf8'))?.[1] ?? '' } catch { /* not a venv */ }
    if (path.basename(base) === 'bin') add(path.dirname(base)) // uv's own Pythons live in ~/.local/share/uv/python/<one>/bin
  }
  // A file in a folder that's opened anyway: once. Its folder by its real path (the sandbox compares those), but a link on PATH stays itself.
  const all = [...new Set(reads)]
  return all.filter((p) => !all.some((o) => o !== p && real(o) !== at(p) && within(at(p), real(o))))
}
/** Bug 423: config files that tools look for in the folder they run in and every folder above it until one counts: pytest's (a pyproject.toml,
 *  setup.cfg or tox.ini counts only with a pytest section), uv's settings and workspace search, ruff's. */
export const PARENT_CONFIGS = ['pyproject.toml', 'setup.cfg', 'tox.ini', 'pytest.ini', '.pytest.ini', 'pytest.toml', '.pytest.toml', 'setup.py', 'uv.toml',
  'ruff.toml', '.ruff.toml']
/** Bug 423: an agent's worktree sits in <repo>/.claude/worktrees/<name>, so those searches walk up out of it into the main checkout, which
 *  the sandbox refuses even to stat ("Operation not permitted"): uv stopped there, and so did pytest on Python 3.12 and 3.13 (pathlib's
 *  is_file raises on it), when the project's pyproject.toml has no pytest or uv section. The sandbox may read those few files of the main
 *  checkout and of the two folders in between, as they are now (a regular file, not a link, by both spellings), and nothing else there.
 *  No setting stops the searches at the worktree without changing which config the project gets: pytest's `--rootdir` doesn't end its
 *  search, only `-c <file>` does, and uv's `--no-config` drops the project's own [tool.uv] settings too. */
export function checkoutReads(repo: string | undefined): string[] {
  if (!repo) return []
  const dirs = [repo, path.join(repo, '.claude'), path.join(repo, '.claude', 'worktrees')]
  const file = (p: string) => { try { return fs.lstatSync(p).isFile() } catch { return false } }
  const found = dirs.flatMap((d) => PARENT_CONFIGS.map((n) => path.join(d, n))).filter(file)
  return [...new Set(found.flatMap((p) => [p, path.join(real(path.dirname(p)), path.basename(p))]))]
}
/** The Launch helper looks around and tries things in its sandbox; it never changes the project (launchhelper.ts). */
export const LAUNCHER_TOOLS = ['Bash', 'Read', 'Glob', 'Grep', 'ToolSearch']
export const LAUNCHER_DISALLOWED = ['Edit', 'Write', 'NotebookEdit', 'Agent', ...ENGINEER_DISALLOWED]
export const PLANNER_DISALLOWED = ['Edit', 'Write', 'NotebookEdit', 'Bash', 'Monitor', 'EnterWorktree', 'ExitWorktree', 'WebFetch', 'WebSearch', 'SendMessage', 'ListAgents', 'AskUserQuestion', 'Skill']
/** Bug 111: an agent's session stays in the folder HQ started it in. Claude Code's `/cd <path>` moves a session to another folder
 *  (typed into a TPM's or Architect's terminal it really does), and `Cd` is the permission rule for that command, not a tool. A deny
 *  rule `Cd` turns it off, but 2.1.322 then keeps "⚠ Deny rule Cd matches no tool · check for typos" on every agent's start screen:
 *  its check knows tool names only. An allow rule limits `/cd` to the folders it matches and gets no such check, and nothing can be
 *  a folder under /dev/null, so this one leaves nowhere to go. The rest of the path is for whoever tries: Claude Code answers "/cd is
 *  limited to directories matching <this>". No role has `/cd` at all now (`--disable-slash-commands`: the TPM and Architect since Bug 511); they
 *  all get the rule too, in case that flag ever goes. Checked on the real 2.1.300 and 2.1.322, 2026-11-15. */
export const STAY_IN_FOLDER = 'Cd(//dev/null/hq-keeps-agents-in-their-own-folder)'

/** This project's mode (the Models menu; migration 49). No project (a call that belongs to none), or one saved before modes: Default. */
export const modeOf = (repoId: string | null | undefined): Mode =>
  modeOr(repoId ? one<{ model_mode: string }>('SELECT model_mode FROM repos WHERE id = ?', repoId)?.model_mode : null)
/** The models HQ's jobs in this project run on: its mode's whole table (config.ts MODES). On Default it is the user's saved `models` setting, as before
 *  modes: a job that setting doesn't name falls back at the place that asks, as it always did. */
export function modelsOf(repoId: string | null | undefined): Partial<Record<ModelKey, string>> {
  const mode = modeOf(repoId)
  return mode === 'default' ? getSetting('models', DEFAULTS.models) : MODES[mode]
}
/** The model a new session of `role` starts on in this project (an engineer's by its ticket's size). Read at each start: a session keeps the model it
 *  started on, so a change of mode reaches a running agent only through a fresh start (the Models menu offers it). */
export function modelFor(role: Role, repoId: string | null | undefined, size?: string): string {
  const m = modelsOf(repoId), d = DEFAULTS.models
  if (role === 'tpm') return m.tpm ?? d.tpm
  if (role === 'architect') return m.architect ?? d.architect
  if (role === 'launcher') return m.launcher ?? m.engineer_s ?? d.engineer_s // saved before the helper existed: the S engineer's
  if (role === 'tester') return m.tester ?? d.tester // saved before the tester existed
  return (size === 'S' ? m.engineer_s : m.engineer_ml) ?? (size === 'S' ? d.engineer_s : d.engineer_ml)
}

const NODE = (): string => fs.existsSync(process.execPath) ? process.execPath : 'node'
const HOOKWAIT = path.join(import.meta.dirname, 'hookwait.mjs')
/** Bug 85: a PermissionRequest goes through hookwait.mjs, which waits for a backend that's down (a restart) instead of refusing. HQ's
 *  own answer may take up to `answerS` (the plan gate holds); the wait for HQ comes on top, and Claude Code's limit a little after that. */
function permissionHook(agentDir: string, answerS: number) {
  const limit = answerS + HQ_AWAY_WAIT_S
  const command = [NODE(), HOOKWAIT, `http://127.0.0.1:${PORTS.hooks}/hooks`, path.join(agentDir, 'token'), String(limit)].map(shq).join(' ')
  return { type: 'command', command, timeout: limit + 15 }
}

const TURNWAIT = path.join(import.meta.dirname, 'turnwait.mjs')
/** A build or test run can be held at this hook until its turn comes (heavy.ts). Bug 112: it goes through turnwait.mjs, which keeps asking a backend that's
 *  down (a restart) when the command is one that takes turns; called straight from Claude Code, a backend that was down meant "no answer", and every build
 *  and test run began at once. The script stops by itself after the longest wait for HQ plus the longest wait for a turn, and Claude Code's own limit comes
 *  a little after that. Past either, the command runs anyway (spike 2026-11-09: a hook that times out counts as no answer). */
function bashHook(agentDir: string, repoId: string | undefined) {
  const limit = HQ_AWAY_WAIT_S + TURN_WAIT_S + 45
  const args = [HOOK_URL(), path.join(agentDir, 'token'), String(HQ_AWAY_WAIT_S), String(limit), PATHS.testCmds, repoId ?? '']
  return { type: 'command', command: [NODE(), TURNWAIT, ...args].map(shq).join(' '), timeout: limit + 15 }
}

function hookGroup(token: string) { return [{ hooks: [hook(token, 10)] }] }

/** Bug 511: a project's files that hold secrets, which no agent's file tools read (gitignore-style, at any depth): `.env` files, and everything in a folder
 *  named `secrets`. `.env.example` and `.env.sample` too: Claude Code's deny rules can't leave one name out of a glob, and a deny rule wins over any allow.
 *  A source file such as `secrets.py` is no folder, and stays readable. For the sandbox's `denyRead` too (Bugs 518, 531). */
export const PROJECT_SECRET_GLOBS = ['**/.env', '**/.env.*', '**/secrets/**']
/** Bug 511: the Read rules every agent gets (the engineer's since the start, now the TPM's and the Architect's too): Claude Code's and HQ's own files and the
 *  home's keys, and a project's secret files, both from the session's own folder and in each folder it works in (`dirs`: its folder, its --add-dir, its
 *  project), by both spellings of a linked folder. Real 2.1.322, 2026-12-03: a rule with no leading `/`, such as `Read(.env)`, never refused a file of an
 *  --add-dir folder (a TPM read its project's `.env`), while one by its absolute path (`//` and the path) did; Grep and Glob left the files out either way.
 *  HQ's own folder is left out when the session works in it (the TPM's workspace is HQ_HOME/projects/<id>): a deny rule would shut its workspace too,
 *  and blockReadsOutsideWorkingDirectories keeps the rest of HQ's folder from it. `relative` false (Bug 558): an engineer's or the Launch helper's, whose
 *  own folder is its worktree, named in `dirs`: the relative rules said the same of it, but as sandbox rules a sandbox `allowRead` can't open again. */
export function secretReadRules(dirs: (string | null | undefined)[], relative = true): string[] {
  const roots = [...new Set(dirs.filter((d): d is string => !!d).flatMap((d) => [path.resolve(d), real(d)]))]
  const hq = [...new Set([path.join(HOME, '.hq'), path.resolve(PATHS.home), real(PATHS.home)])]
  const inHq = roots.some((r) => hq.some((h) => r === h || r.startsWith(h + path.sep)))
  const homeRules = ['Read(~/.claude/**)', 'Read(~/.claude.json)', ...(inHq ? [] : hq.map((h) => `Read(//${h}/**)`)), 'Read(~/.ssh/**)', 'Read(~/.aws/**)']
  const own = relative ? ['Read(.env)', 'Read(.env.*)', 'Read(**/secrets/**)'] : []
  return [...new Set([...homeRules, ...own, ...roots.flatMap((r) => PROJECT_SECRET_GLOBS.map((g) => `Read(//${r}/${g})`))])]
}
/** Bugs 518, 531: a project's secret files for the sandbox's own `denyRead`, so no command an engineer or the Launch helper runs reads them: in the main
 *  checkout and everything under it (the agent's worktree is <repo>/.claude/worktrees/<name>), by both spellings of a linked folder. Real 2.1.322 on a Mac,
 *  2026-12-03: the Read rules above already shut them to Bash too (`cat`, python, node, `git diff --no-index`, cp, tar, `grep -r`: "Operation not
 *  permitted", a file made after the start as well), and the rest of the main checkout is shut by blockReadsOutsideWorkingDirectories; this says it in the
 *  sandbox's own words, so it doesn't hang on Claude Code deriving it. */
export const secretDenyReads = (repo: string | undefined): string[] =>
  repo ? [...new Set([path.resolve(repo), real(repo)].flatMap((r) => PROJECT_SECRET_GLOBS.map((g) => `${r}/${g}`)))] : []
/** Bug 518: the files of the worktree's own branch that match PROJECT_SECRET_GLOBS (a `.env.example`, a `.env.test`), as they are at the start, by both
 *  spellings: the sandbox may read these. git holds them anyway (`git show HEAD:.env.example`), and shut they broke the engineer's git: `git add -A` and
 *  `git commit -a` stopped with "unable to stat '.env.example': Operation not permitted" (real 2.1.322, 2026-12-03). Never a file git doesn't track,
 *  nor a link. HQ's Try it puts no copy of the user's own over one by then (preview.ts leaveTry). */
export function trackedSecrets(wt: string | null): string[] {
  if (!wt) return []
  let out = ''
  try { out = gitExecSync(['-C', wt, 'ls-files', '-z', '--', ...PROJECT_SECRET_GLOBS.map((g) => `:(glob)${g}`)], { timeout: 10_000, maxBuffer: 4 << 20 }) } catch { return [] }
  const plain = (f: string) => { try { return fs.lstatSync(f).isFile() } catch { return false } }
  const files = out.split('\0').filter(Boolean).map((f) => path.join(wt, f)).filter((f) => plainUnder(wt, f) && plain(f))
  return [...new Set(files.flatMap((f) => [f, path.join(real(path.dirname(f)), path.basename(f))]))]
}

/** Bug 558: the allowRead globs that open the secret-named files in the session's own worktree (Claude Code's sandbox on a Mac turns a glob in allowRead
 *  into a rule after the denyRead ones). A deny glob that ends in `/**` shuts the folder and all in it, an allow glob only what it names, hence both. */
const OWN_SECRET_GLOBS = ['**/.env', '**/.env/**/*', '**/.env.*', '**/.env.*/**/*', '**/secrets', '**/secrets/**/*']
/** Bug 558: the secret-named files in the session's own worktree, which its sandbox may read: what the engineer makes there itself, such as a `.env.test`
 *  for its tests or a project's first `.env.example`. Shut, it could write one but never read, stat or remove it again, and `git add -A` stopped on it for
 *  the rest of the session ("unable to stat '.env.new': Operation not permitted", real 2.1.322 on a Mac, 2026-12-04). Only that one worktree, by both
 *  spellings: the main checkout's, other worktrees' (HQ's test checkouts too) and the home's stay shut, and the Read, Write and Edit tools still refuse
 *  them all (Bug 511's Read rules, by absolute path). No copy of the user's own is there while an agent works (Bug 518: preview.ts leaveTry, tryGate). */
export function ownSecretReads(repo: string | undefined, worktreeName: string | undefined): string[] {
  if (!repo || !worktreeName) return []
  const wt = sessionWorktree(repo, worktreeName)
  return [...new Set([wt, path.join(path.resolve(repo), '.claude', 'worktrees', worktreeName)].flatMap((r) => OWN_SECRET_GLOBS.map((g) => `${r}/${g}`)))]
}

/** Bug 528: the parts of the repo's shared git folder that the Bash of a --worktree session may not write. git keeps every worktree's commits and branches
 *  there, so the sandbox lets it write the whole folder, and on real 2.1.322 (a Mac, 2026-12-03) an engineer moved `main` (`git update-ref`, or a plain
 *  write to its file), pointed the user's checkout at another branch, rewrote its index, tags, origin's branches, packed-refs, replace refs and info/
 *  (grafts, attributes, exclude). With these shut, its own commits, `git merge main`, stash, rebase and amend still worked; deleting a branch didn't (git
 *  rewrites packed-refs for that). `branches`: the repo's default branch and the one the user's checkout is on. Bug 527: Claude Code shuts `<wt>/.git`,
 *  the worktree's commondir and config.worktree, .git/config and .git/hooks itself (the same run, HQ's own `Edit(.git/**)` taken out), so HQ's git in a
 *  worktree reads only config it can't write; they are named here as well, and the worktree's gitdir (`git worktree list` reads its path from it). By
 *  real path (the sandbox compares those). Linux: only what exists now, since its sandbox puts /dev/null where a denied path is missing, and git reads an
 *  empty refs/heads/main as a broken branch (a `main` kept only in packed-refs then rests on packed-refs being shut). Other tickets' branches aren't
 *  shut: whatever lands on one goes through that ticket's own review. */
export function gitDirDenies(repoPath: string, wt: string, branches: string[], platform: NodeJS.Platform = process.platform): string[] {
  const dir = (cwd: string, which: string): string | null => {
    try { return real(gitExecSync(['rev-parse', '--path-format=absolute', which], { cwd, timeout: 10_000 }).trim()) } catch { return null }
  }
  const common = dir(repoPath, '--git-common-dir'); if (!common) return []
  const own = fs.existsSync(wt) ? dir(wt, '--git-dir') : null, user = dir(repoPath, '--git-dir') // the user's checkout's own (a linked one keeps it apart)
  const ok = (b: string) => !!b && !b.split('/').some((p) => p === '' || p === '.' || p === '..')
  const shut = [...new Set(branches.filter(ok))].map((b) => path.join(common, 'refs', 'heads', b))
  shut.push(...['refs/remotes', 'refs/tags', 'refs/replace', 'packed-refs', 'HEAD', 'index', 'info', 'shallow', 'config', 'hooks', 'objects/info/alternates']
    .map((p) => path.join(common, p)), ...(user && user !== common ? ['HEAD', 'index'].map((p) => path.join(user, p)) : []), path.join(wt, '.git'),
  ...(own && own !== common ? ['commondir', 'gitdir'].map((p) => path.join(own, p)) : []))
  // Bug 589: each checkout's own config (git reads it once the repo turns on extensions.worktreeConfig, as a sparse checkout does): this worktree's and
  // the user's checkout's. Claude Code 2.1.322 shuts both itself (read from its code; on Linux it first makes an empty one), and HQ names them as well.
  // On Linux HQ makes the empty one too where there is none, so it is mounted read-only (an empty file is an empty config to git); named even when that
  // fails (a link there): the sandbox then mounts /dev/null on it
  const configs = [...new Set([common, user ?? common, ...(own ? [own] : [])])].map((d) => path.join(d, 'config.worktree'))
  if (platform === 'linux') for (const c of configs) emptyFile(c)
  shut.push(...configs)
  return [...new Set(platform === 'linux' ? shut.filter((p) => fs.existsSync(p) || configs.includes(p)) : shut)]
}
/** Makes `p` as an empty file if nothing is there, never over or through anything that is (a link included). */
function emptyFile(p: string): void {
  try { fs.closeSync(fs.openSync(p, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o644)) } catch { /* there already, or no folder */ }
}
/** The branches gitDirDenies keeps an engineer from moving: the repo's default (as HQ knows it) and whatever the user's checkout is on now. */
function userBranches(repoId: string | undefined, repoPath: string): string[] {
  const known = repoId ? one<{ default_branch: string }>('SELECT default_branch FROM repos WHERE id = ?', repoId)?.default_branch : undefined
  let head = ''
  try { head = gitExecSync(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: repoPath, timeout: 10_000 }).trim() } catch { /* a detached HEAD, or no repo */ }
  return [known ?? 'main', head].filter(Boolean)
}

/** Bug 520: this machine's own addresses, as a session's sandbox list names them: each only with one of `ports`, the session's own (an engineer's block,
 *  the Launch helper's test ports), never bare. A bare one let the sandbox's proxy carry a command to every port on the machine: HQ's own, another
 *  project's preview, a database. What that closes, and what it can't (on a Mac a command connects to this machine's ports directly, past the proxy,
 *  and only `allowLocalBinding` decides that, for every port at once): README, "What an engineer's commands can reach on this computer". */
export const ownLoopback = (ports: number[] = []): string[] =>
  [...new Set(ports)].filter((p) => Number.isInteger(p) && p > 0 && p < 65536).flatMap((p) => ['127.0.0.1', 'localhost', '[::1]'].map((h) => `${h}:${p}`))
/** Bug 520: with the sandbox on, Claude Code sends its http hooks through the sandbox's proxy too ("via sandbox proxy" in 2.1.322's own code), so HQ's
 *  hook address must be on the list: off it, every http hook got the proxy's 403 and HQ lost the agent's turns and acks (real engineer, 2026-12-03).
 *  Only that address (HOOK_URL's host and port): a command sent there gets nothing without the agent's token, which its sandbox can't read. */
export const hookHost = (): string => new URL(HOOK_URL()).host

/** Bug 561: the folders where a session's commands may use Unix socket files: its own worktree and its own temp folder (`tmp`, HQ's per-agent
 *  CLAUDE_CODE_TMPDIR, where its commands' TMPDIR is), by their real paths. Claude Code 2.1.322 turns each into `subpath` rules of the macOS sandbox,
 *  for bind and connect (real engineer, 2026-12-04: its own sockets there worked; a link or `..` out of them, a hard link, HQ's tmux server and other
 *  programs' sockets were still refused). On Linux it ignores the list (its seccomp filter can't tell paths apart), so every socket stays shut there.
 *  A folder that holds HQ's own tmux socket is never one of them: through that server a command could type into the TPM (Bug 529). */
export function ownSocketDirs(wt: string | null, tmp: string | undefined): string[] {
  const tmuxDir = real(path.dirname(socketPath())), holds = (d: string) => tmuxDir === d || tmuxDir.startsWith(d + path.sep)
  return [...new Set([wt, tmp].filter((d): d is string => !!d && path.isAbsolute(d)).map(real))].filter((d) => d !== '/' && !holds(d))
}

/** `worktreeName`: the session's --worktree, which Claude Code (and HQ, for a ticket) keeps at <repo>/.claude/worktrees/<name>. `addDirs`: the folders the
 *  session gets with --add-dir (the TPM's project). `localPorts`: the ports its own servers use (ownLoopback). `tmpDir`: the agent's own temp folder
 *  (agents.ts agentTmp), left out when it has none (its commands then share Claude Code's /tmp/claude-<uid>). */
type SettingsOpts = { agentDir: string; repoId?: string; repoPath?: string; worktreeName?: string; repoAllowlist?: string[]; editOverrides?: string[]; localOnly?: boolean
  addDirs?: string[]; localPorts?: number[]; tmpDir?: string }
export function buildSettings(role: Role, token: string, opts: SettingsOpts): Record<string, unknown> {
  const gateTimeout = getSetting('gate_timeout_s', DEFAULTS.gate_timeout_s)
  const sessionStartCmd = `curl -s -m 5 --noproxy 127.0.0.1 -X POST -H 'Content-Type: application/json' -H @${shq(path.join(opts.agentDir, HOOK_HEADER_FILE))} `
    + `--data-binary @- ${HOOK_URL()}` // Bug 557: never through the user's proxy
  const hooks: Record<string, unknown> = {
    SessionStart: [{ hooks: [{ type: 'command', command: sessionStartCmd, timeout: 10 }] }],
    UserPromptSubmit: hookGroup(token),
    PermissionRequest: [
      { matcher: 'ExitPlanMode', hooks: [permissionHook(opts.agentDir, gateTimeout)] },
      { matcher: '^(?!ExitPlanMode$).*', hooks: [permissionHook(opts.agentDir, 30)] },
    ],
    PreToolUse: hookGroup(token), PostToolUse: hookGroup(token), PostToolUseFailure: hookGroup(token),
    Stop: hookGroup(token), StopFailure: hookGroup(token), Notification: hookGroup(token),
    PreModelSwitch: hookGroup(token), PostModelSwitch: hookGroup(token), PreCompact: hookGroup(token), PostCompact: hookGroup(token),
    ConfigChange: hookGroup(token), SubagentStart: hookGroup(token), SubagentStop: hookGroup(token), TaskCreated: hookGroup(token), TaskCompleted: hookGroup(token),
    SessionEnd: [{ hooks: [hook(token, 5)] }],
  }
  const base: Record<string, unknown> = {
    permissions: { disableAutoMode: 'disable', disableBypassPermissionsMode: 'disable', allow: [STAY_IN_FOLDER] },
    switchModelsOnFlag: false,
    crossSessionInbound: 'refuse',
    hooks,
  }
  if (role !== 'engineer' && role !== 'launcher') { // the TPM and the Architect: no Bash, so no sandbox; their file tools read only their folders, never a secret
    // Bug 511: reads outside its folder and project were a prompt HQ refused (hooks.ts), and an allow rule in the user's own settings skipped that prompt
    return { ...base, permissions: { ...(base.permissions as object), blockReadsOutsideWorkingDirectories: true,
      deny: secretReadRules([opts.repoPath, ...(opts.addDirs ?? [])]) } }
  }
  hooks.PreToolUse = [{ matcher: 'Bash', hooks: [bashHook(opts.agentDir, opts.repoId)] }, { matcher: '^(?!Bash$).*', hooks: hookGroup(token)[0]!.hooks }]
  // Bug 487: the files that run or steer code outside the sandbox (protectedrules.ts), unless the user allowed that kind for this ticket. Claude Code
  // 2.1.322 turns these Edit rules into sandbox write rules too (a real engineer's Bash got "Operation not permitted" on each, 2026-12-03); the
  // denyWrite below adds the same files by the worktree's own path, for Linux, whose sandbox applies a glob only to files that exist already.
  // What holds in the end is HQ refusing to push or merge them (mergewatch.ts): git can commit a file without writing it to disk. Bug 564: CLAUDE.md
  // files and plugins by the project's own folders (shutRules), so packages installed into it keep theirs.
  const shut = shutKinds(opts.editOverrides)
  // Bug 517: the project's own package caches, checked as they go into the rules: never another project's, never a folder that isn't HQ's own
  const cache = projectCache(opts.repoPath ?? opts.agentDir)
  const wt = opts.repoPath && opts.worktreeName ? sessionWorktree(opts.repoPath, opts.worktreeName) : null
  const rules = shutRules(shut, wt)
  const deny = [
    ...secretReadRules([opts.repoPath, wt], !wt), // its project and worktree (Bug 511); by their paths only when it has one (Bug 558: ownSecretReads)
    ...rules.flatMap((k) => k.edit.map((r) => `Edit(${r})`)), GIT_DIR_RULE,
    // The Bash(...) prefixes below are a convenience (they stop the obvious command), not a boundary: `env git push`, `git -C`
    // and friends get past them. What holds is the sandbox (no github.com on the network allowlist, ~/.hq and gh config unreadable,
    // the main repo's .git/config and .git/hooks unwritable: spike S1, 2026-10-25) and engineers holding no credentials.
    ...(role === 'launcher' ? ['Bash(git commit*)', 'Bash(git add*)'] : []),
    'Bash(claude *)', 'Bash(tmux *)', 'Bash(sudo *)', 'Bash(gh *)', 'Bash(git push*)', 'Bash(git config core.hooksPath*)', 'Bash(open *)', 'Bash(osascript *)',
    ...PUBLISH_DENIED,
  ]
  return {
    ...base,
    permissions: { ...(base.permissions as object), blockReadsOutsideWorkingDirectories: true, allow: [STAY_IN_FOLDER, 'mcp__hq__*'], deny },
    plansDirectory: '.hq-plans',
    // Every package cache sits in the project's own folder of ENGINEER_CACHE (Bug 517: projectCache), outside home: npm's (with the log npm writes on every run), Go's (spike S5), Rust's and
    // Python's. Spike 2026-10-31 (`-p` runs with these settings): `npm test` passed with and without npm_config_cache, so the old
    // "exit 255 in the spike HQ" isn't explained by the npm cache; with it set, nothing is written under ~/.npm at all.
    // Python venvs live in the worktree; uv uses the machine's Python, since downloading one needs github.com, which stays off HQ's
    // own list (spike 2026-10-29: uv sync + pytest pass in this sandbox). Bug 412: on a Mac, pip can't download here (systemCerts), uv can.
    env: { ...cacheEnv(cache), ...installCaches(cache, usesPnpm(opts.repoPath)), ...goEnv() }, // Bug 455: Yarn's, pnpm's and Bun's too; Bug 562: Go's
    sandbox: {
      enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, failIfUnavailable: true,
      // Bug 425: the project's own hosts as checked (only the user sets them, allowhosts.ts); Bug 503: saved ones that break today's rules are left out
      // Bug 494: the registries its project's files call for. Bug 520: this machine only on HQ's hook address (hookHost) and the session's own ports.
      // allowLocalBinding stays: without it nothing the session runs may listen on a port, its own dev and test servers included (listen EPERM), and it
      // is the one switch for direct local connections on a Mac (every port, or none)
      network: { allowedDomains: [hookHost(), ...ownLoopback(opts.localPorts),
        ...(opts.localOnly ? [] : [...new Set([...projectRegistries([opts.repoPath, wt]), ...usableHosts(opts.repoAllowlist)])])],
        strictAllowlist: true, allowLocalBinding: true,
        // Bug 529: no Unix socket outside the sandbox, whatever the user's own settings say (Claude Code takes this one from them, and these settings win):
        // HQ's tmux server is one, and a command that reached it could type into the TPM. Off is Claude Code's default (real 2.1.322, 2026-12-03)
        allowAllUnixSockets: false,
        // Bug 561: but its own, in its worktree and temp folder (a project whose tests listen on a socket got "listen EPERM"). A Mac only (ownSocketDirs)
        allowUnixSockets: ownSocketDirs(wt, opts.tmpDir) },
      ...(systemCerts() && !opts.localOnly ? { enableWeakerNetworkIsolation: true } : {}), // only the macOS certificate checker (trustd), nothing else
      // On a Linux with no keyring, gh keeps its token in a file in its config folder: gh's own and HQ's account's (Bug 492), by their real paths, which the sandbox compares (Bug 59).
      // Bug 517: on a Mac no other project's caches are read either: the cache folder shut, the project's own given back (real 2.1.322 on a Mac, 2026-12-03:
      // npm and pnpm 12 installed into it, another project's folder and the list of them were refused). Not yet checked on Linux, so not there
      filesystem: { allowWrite: [cache, ...ownLockDirs()],
        // Bugs 71, 413, 562, 423, 518, 558: rustup's, package tools in home, Go's counters, the main checkout's config files, the branch's own .env.example,
        // and the secret-named files the session makes in its own worktree
        allowRead: [...new Set([...rustReads(), ...toolReads(), ...goReads(), ...checkoutReads(opts.repoPath), ...trackedSecrets(wt),
          ...ownSecretReads(opts.repoPath, opts.worktreeName), ...(MAC ? [cache] : [])])],
        ...(wt ? { denyWrite: [...rules.flatMap((k) => k.write.map((w) => path.join(wt, w))), // Bugs 527, 528: and the parts of the shared .git
          ...gitDirDenies(opts.repoPath!, wt, userBranches(opts.repoId, opts.repoPath!))] } : {}),
        denyRead: [...new Set([`${HOME}/.claude`, `${HOME}/.claude.json`, real(PATHS.home), `${HOME}/.ssh`, `${HOME}/.aws`, `${HOME}/.config/gh`, ...ghFolders().map(real),
          ...secretDenyReads(opts.repoPath), ...(MAC ? [ENGINEER_CACHE] : [])])] }, // Bug 518: the project's secret files
      // Bug 494: a second layer under the clean start (agentenv.ts): what Claude Code itself must have (its login, HQ's ids) its commands never see
      credentials: { envVars: SANDBOX_HIDDEN.map((name) => ({ name, mode: 'deny' })) },
    },
  }
}

/** The worktree of a --worktree session, by its real path (what the sandbox compares). */
/** Bug 564: the shut kinds' Edit rules and sandbox paths (relative to the worktree). A kind found in any folder (CLAUDE.md files, plugins) gets sandbox
 *  rules for the project's own folders, read from the worktree now (projectfolders.ts), so packages installed into it keep theirs, and its bare names as
 *  Edit rules (any depth for the Write and Edit tools, the top only in the sandbox); with no worktree, or a list HQ can't turn into rules, its rules
 *  for every depth, as before. Bug 588: either way, each such file the project has now is named by its own path too, which keeps the folders that
 *  hold it from being moved out and back with the file changed. */
export function shutRules(shut: ProtectedKind[], wt: string | null): { edit: string[]; write: string[] }[] {
  const listing = wt && shut.some((k) => k.anyDepth) ? worktreeListing(wt) : null
  return shut.map((k) => {
    if (!listing || !k.anyDepth) return k
    const own = folderRules(listing, k.anyDepth, true); if (own) return { edit: k.anyDepth, write: own }
    const held = heldFiles(listing, k.anyDepth) // Bug 588: with the rules for every depth too, the folders holding the project's own stay put
    return held.length && held.length <= MAX_RULES ? { ...k, write: [...k.write, ...held] } : k
  })
}
export const sessionWorktree = (repoPath: string, worktreeName: string): string => path.join(real(repoPath), '.claude', 'worktrees', worktreeName)
/** Bug 563: makes the folders above the protected ones the session's sandbox shuts (`.github`), as real folders in its worktree, before it starts: Claude
 *  Code's sandbox refuses to create them (protectedrules.ts protectedParents). Only in a worktree that is a real folder already, never through a link; a
 *  project's own `.github` that is a file or a link is left as it is. Returns what it couldn't make, for the caller to note; never throws. */
export function makeProtectedParents(repoPath: string, worktreeName: string, overrides: string[] | undefined): string[] {
  const wt = sessionWorktree(repoPath, worktreeName)
  if (!plainFolder(wt)) return []
  return protectedParents(shutKinds(overrides)).filter((rel) => { try { return plainWay(wt, rel) !== null } catch { return true } })
}

/** Where package tools keep their caches, for anything that runs sandboxed (engineers, and HQ's test runs): in `dir`, the project's own folder of HQ's
 *  caches (cachedirs.ts projectCache, Bug 517). */
export const cacheEnv = (dir: string): Record<string, string> => ({
  npm_config_cache: path.join(dir, 'npm'),
  GOCACHE: path.join(dir, 'go-build'), GOMODCACHE: path.join(dir, 'gomod'), GOPATH: path.join(dir, 'gopath'),
  CARGO_HOME: path.join(dir, 'cargo'), // where crates download to; cargo itself is still found on PATH (~/.cargo/bin, readable: rustReads), and rustup's toolchains stay put
  UV_CACHE_DIR: path.join(dir, 'uv'), PIP_CACHE_DIR: path.join(dir, 'pip'),
  UV_PYTHON_INSTALL_DIR: path.join(dir, 'python'), UV_PYTHON_DOWNLOADS: 'never',
  // Bug 411: Poetry, Pipenv and PDM, when a project's test steps use them: their caches out of the home (a sandboxed run can't write there: Poetry's
  // install failed on `mkdir` in a real run, 2026-11-25), and the environments they make inside the project's folder, where the run can write and HQ's
  // throwaway checkout takes them with it
  POETRY_CACHE_DIR: path.join(dir, 'poetry'), POETRY_VIRTUALENVS_IN_PROJECT: 'true', PIPENV_CACHE_DIR: path.join(dir, 'pipenv'), PIPENV_VENV_IN_PROJECT: '1',
  PDM_CACHE_DIR: path.join(dir, 'pdm'),
  // Bug 413: the pnpm and Yarn that Corepack downloads, kept with the other caches: its own folder is in home (~/.cache/node/corepack), where a
  // sandboxed run can neither read nor write. A registry named makes it fetch Yarn 2+ from npm's (allowed), not repo.yarnpkg.com (2.1.322, corepack 0.34)
  COREPACK_HOME: path.join(dir, 'corepack'), COREPACK_NPM_REGISTRY: process.env.COREPACK_NPM_REGISTRY || 'https://registry.npmjs.org',
})
/** Bug 455: where an engineer's (and the Launch helper's) Yarn, pnpm and Bun keep what they download: the same folders as HQ's own installs in the project
 *  (testrun.ts), so a second ticket reuses the first one's downloads. Their own folders are in the home, which the sandbox can't write. Real engineers on
 *  2.1.322, 2026-11-27: pnpm 12 failed outright when a store was already in the home (ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK, "Operation not permitted"),
 *  and pnpm 10 made a store of its own in the worktree (`.pnpm-store/`, untracked, downloading everything again). Bug 450: pnpm 11 and 12 read
 *  pnpm_config_store_dir, pnpm 10 and older npm_config_store_dir only (spike 2026-11-27, pnpm 9.15, 10.34, 11.29, 12.23; with the wrong one pnpm 12 put a
 *  store in the checkout's node_modules/.pnpm-store). npm 11 warns about that one on every command ("Unknown env config store-dir"), so it goes only where
 *  pnpm is used (`pnpm`: usesPnpm, or a pnpm install). Bug 392: Yarn 1.22, Yarn 4.19, pnpm 10.34 and Bun 1.4 each fell back to a folder of the one run. */
export const installCaches = (dir: string, pnpm: boolean): Record<string, string> => ({
  YARN_CACHE_FOLDER: path.join(dir, 'yarn'), YARN_GLOBAL_FOLDER: path.join(dir, 'yarn-berry'),
  BUN_INSTALL_CACHE_DIR: path.join(dir, 'bun'), pnpm_config_store_dir: path.join(dir, 'pnpm-store'), ...(pnpm ? { npm_config_store_dir: path.join(dir, 'pnpm-store') } : {}),
})
export { pnpmLockDirs } from './cachedirs.ts' // Bug 455: pnpm 12's lock folders in /tmp
/** Whether the project in `repo` (the main checkout) uses pnpm: a pnpm-lock.yaml or pnpm-workspace.yaml, or a package.json whose `packageManager` is
 *  pnpm, in its top folder or a folder right inside it (a `web/` part). Not node_modules or hidden folders. */
export function usesPnpm(repo: string | undefined): boolean {
  if (!repo) return false
  const says = (dir: string): boolean => {
    if (['pnpm-lock.yaml', 'pnpm-workspace.yaml'].some((f) => fs.existsSync(path.join(dir, f)))) return true
    try { return /^pnpm@/.test(String(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))?.packageManager ?? '')) } catch { return false }
  }
  if (says(repo)) return true
  let dirs: fs.Dirent[] = []
  try { dirs = fs.readdirSync(repo, { withFileTypes: true }) } catch { return false }
  return dirs.some((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules' && says(path.join(repo, d.name)))
}

const RELAY = path.join(import.meta.dirname, 'mcprelay.mjs')
/** The UI tester's hook script (Bug 551). */
const TESTER_HOOK = path.join(import.meta.dirname, 'uitesthook.mjs')
/** An agent's "hq" MCP server: the relay (mcprelay.mjs), which Claude Code starts itself and which passes each call on to the backend.
 *  Bug 78: connected to the backend directly, an agent lost HQ's tools for good once the backend had been down for 15 s. The relay
 *  reads the agent's token from its file; the backend's own node runs it, or the one on PATH when that binary has since been replaced. */
export function buildMcp(tokenFile: string): Record<string, unknown> {
  return { mcpServers: { hq: { type: 'stdio', command: NODE(), args: [RELAY], env: { HQ_MCP_URL: `http://127.0.0.1:${PORTS.mcp}/mcp`, HQ_TOKEN_FILE: tokenFile } } } }
}

/** CLI flags per role (excluding the common ones the launcher adds). Engineers start in plan mode; one fixing a merge conflict on
 *  finished work starts in acceptEdits (no plan to review; spike 2026-10-26: no gate, and Bash git merge runs sandboxed). */
export function roleFlags(role: Role, opts: { worktreeName?: string; model: string; permissionMode?: 'plan' | 'acceptEdits' }): string[] {
  if (role === 'engineer') {
    return ['--worktree', opts.worktreeName!, '--restricted', '--tools', ENGINEER_TOOLS.join(','), '--setting-sources', 'user', '--disable-slash-commands',
      '--disallowedTools', ...ENGINEER_DISALLOWED, '--permission-mode', opts.permissionMode ?? 'plan', '--model', opts.model]
  }
  if (role === 'launcher') {
    return ['--worktree', opts.worktreeName!, '--restricted', '--tools', LAUNCHER_TOOLS.join(','), '--setting-sources', 'user', '--disable-slash-commands',
      '--disallowedTools', ...LAUNCHER_DISALLOWED, '--permission-mode', 'default', '--model', opts.model]
  }
  return ['--setting-sources', PLANNER_SETTING_SOURCES, '--disable-slash-commands', '--disallowedTools', ...PLANNER_DISALLOWED, '--permission-mode', 'default', '--model', opts.model]
}
/** Bug 511: the settings files the TPM and the Architect read besides HQ's own (--settings): none. Real 2.1.322, 2026-12-03: with none named they read the
 *  user's ~/.claude/settings.json (its allow rules, hooks and commands) and ~/.claude/CLAUDE.md, and the project settings of their folder; with `user`, the
 *  user's still; with '' nothing but HQ's, and the login still works (the Keychain's, or the ANTHROPIC_* names agentenv.ts keeps). Engineers read none
 *  either (`--restricted`). --add-dir never brought in the project's .claude/settings.json, CLAUDE.md or .mcp.json, but did bring its .claude/commands
 *  and skills, as "project" ones (Bug 533): '' leaves those out too. */
export const PLANNER_SETTING_SOURCES = ''
/** The UI tester (uitester.ts) never sees code. Claude Code gives it a browser (Playwright MCP, as `browser`) and HQ's two scenario tools (`uitest`), and
 *  nothing else: no Bash, Read, Edit or Write (`--tools ''`), no MCP server but those two (`--strict-mcp-config`), and of the browser's tools only what a
 *  person does with a page. Running JavaScript in the page, uploading files, the network and console logs (HQ records those itself), other tabs: refused,
 *  which in 2.1.322 takes them off the tester's list altogether (spike 2026-11-17). Its browser runs in HQ's sandbox, which lets it reach the app's port and
 *  nothing else and can't read the project (testrun.ts browserProfile); it starts in an empty folder and is told only the app's address. */
export const TESTER_TOOLS = [...BROWSER_TOOLS.map((t) => `mcp__browser__browser_${t}`), 'mcp__uitest__start_scenario', 'mcp__uitest__finish_scenario']
export const TESTER_DENIED = ['evaluate', 'run_code_unsafe', 'file_upload', 'network_request', 'network_requests', 'console_messages', 'tabs', 'close', 'resize',
  'emulate_media', 'drag', 'drop', 'find', 'install', 'pdf_save', 'generate_locator', 'start_tracing', 'stop_tracing'].map((t) => `mcp__browser__browser_${t}`)
/** The tester's hooks: before and after each browser tool, Claude Code tells the tester's host (uitesthost.mjs, on `ctrl`), which stamps it on HQ's clock and
 *  refuses a step past the scenario's budget. A command hook, since the host isn't HQ's hooks server. Claude Code waits for each answer, so a step's record
 *  is complete before the next step begins. Bug 516: each call shows the run's control token, which the hook reads from the file `header` (uitester.ts
 *  controlHeader): the command holds its path, never the token, as sandboxed code can read a command line. Bug 551: the hook is HQ's script
 *  (uitesthook.mjs), which sends the token only to a host that proved it is this run's, and takes no step when none does. */
export function testerSettings(ctrl: number, header: string): Record<string, unknown> {
  const at = asPort(ctrl, 'the tester\'s host') // Bug 486: the hook runs in a shell outside any sandbox, so only a number goes into it
  if (!path.isAbsolute(header) || /[\0-\x1f\x7f]/.test(header)) throw new Error('the tester\'s control header isn\'t a plain full path')
  const to = (what: string, timeout: number) => [{ matcher: '^mcp__browser__', hooks: [{ type: 'command', timeout,
    command: [process.execPath, TESTER_HOOK, what, String(at), header, String((timeout - 5) * 1000)].map(shq).join(' ') }] }]
  return { permissions: { disableBypassPermissionsMode: 'disable', disableAutoMode: 'disable', allow: TESTER_TOOLS, deny: TESTER_DENIED },
    hooks: { PreToolUse: to('pre', 15), PostToolUse: to('post', 65), PostToolUseFailure: to('post-failed', 15) } }
}
/** The tester's flags (Claude Code's `-p` call, checker.ts `call`, adds its own): the lockdown above, its MCP servers, its hooks. */
export function testerFlags(o: { model: string; mcp: Record<string, unknown>; ctrl: number; header: string }): string[] {
  return ['--model', o.model, '--tools', '', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: o.mcp }), '--allowedTools', TESTER_TOOLS.join(','),
    '--disallowedTools', ...TESTER_DENIED, '--settings', JSON.stringify(testerSettings(o.ctrl, o.header))]
}
export function rolePromptPath(role: Role): string { return path.join(PATHS.roles, `${role}.prompt.md`) }
