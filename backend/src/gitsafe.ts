// Bug 493: every git command the backend runs goes through here (scripts/git-calls.mjs fails CI on any other). HQ runs git unsandboxed, as the
// user, in folders other code can write: a repo the user added, an engineer's worktree, a throwaway checkout a sandboxed test run just used.
// git reads that folder's own config (`.git/config`, and whatever `<worktree>/.git` points at), and some settings there are commands git runs:
// core.fsmonitor on every `git status`, filters on checkout and status, merge drivers, gpg, ssh, credential helpers, upload-pack. So:
//   - fixed settings on every call (FIXED): hooks, fsmonitor and the ext:: and git:// transports off, no pager;
//   - per command (PER_COMMAND): no external diff or textconv for diff/log/show, git's own upload-pack/receive-pack, no filters for hash-object;
//   - the folder's own config is read first (`git config --show-scope --list`, which runs nothing), and each command-running setting the repo
//     or worktree config sets (`local`, `worktree` scope) is put back to the user's own value (system/global config) or a harmless one
//     (RULES). The user's own config is theirs and stays: identity, credential helpers, url.*.insteadOf, git-lfs.
//   - editors are `true` (HQ never opens one), and nothing prompts or asks (GIT_ASKPASS empty).
//   - Bug 542: a command that reaches another machine (NETWORK) is refused when the repo's or worktree's own config changes where git connects
//     or which servers it trusts (`redirects`): a proxy, TLS checks off, its own CA file, an address rewrite, a remote named after an address.
//     HQ's GitHub login rides on those calls, and git has no `-c` value that means "unset" for most of them, so HQ refuses instead of overriding.
//   - Bug 553: the read and the command are two git processes, about 10 ms apart, and each reads the config files again. The settings with one fixed
//     name (PINS) go on every command line whatever the read found, so a change in between can't bring one in. The rest (filters, merge drivers,
//     upload-pack and credential helpers by remote or address, lfs transfer agents, Bug 542's traffic settings) have names of the repo's choosing,
//     which only the read can learn. Those hold because nothing sandboxed can write a config file git reads where HQ runs those commands, while it
//     runs: an engineer's sandbox shuts `.git/config`, the worktree's `.git` file, `commondir` and `config.worktree` (roles.ts gitDirDenies, and
//     Claude Code itself); a test run can't write the repo's git folder at all (testrun.ts sandboxProfile/bwrapArgs) and may write only its own
//     checkout, where HQ reads (ls-tree, grep) and runs none of them; the preview runs outside any sandbox as the user's own app (preview.ts).
//     gitsafe.test.ts and testrun.test.ts make the change land in that gap on purpose.
import { execFile, execFileSync, type ExecFileException } from 'node:child_process'

export const FIXED = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never', '-c', 'protocol.git.allow=never',
  '-c', 'log.showSignature=false', '--no-pager']
// Bug 582: a submodule's own config (its `.git` file sits in the worktree; its git folder in `<git dir>/modules`) is out of HQ's read, and git runs
// a second git in the submodule for some commands: status and a worktree diff ask it whether its files changed (and that one runs the submodule's
// clean filters), and `--submodule=diff` diffs it there (with its own external diff and textconv). `dirty` still shows a submodule moved to another
// commit (read from its HEAD, nothing run) and hides only changes inside it; `short` is git's default submodule line. `git add -A`: clear.ts.
const NO_SUB_PROGRAMS = ['--submodule=short'], NO_SUB_STATUS = '--ignore-submodules=dirty'
const NO_DIFF_PROGRAMS = ['--no-ext-diff', '--no-textconv', ...NO_SUB_PROGRAMS]
export const PER_COMMAND: Record<string, string[]> = {
  diff: [...NO_DIFF_PROGRAMS, NO_SUB_STATUS], log: NO_DIFF_PROGRAMS, show: NO_DIFF_PROGRAMS, status: [NO_SUB_STATUS],
  fetch: ['--upload-pack=git-upload-pack', '--no-recurse-submodules'], 'ls-remote': ['--upload-pack=git-upload-pack'],
  push: ['--receive-pack=git-receive-pack', '--recurse-submodules=no'],
  'hash-object': ['--no-filters'],
}
/** Bug 582: `git add -A` has no switch for it, and asks each submodule about its files the same way: the pathspec for everything in the worktree but
 *  its submodules, from `git ls-files -s -z` (mode 160000: a submodule's commit). A submodule moved to another commit isn't staged either. */
export const allButSubmodules = (lsFilesStage: string): string[] => ['.', ...new Set(lsFilesStage.split('\0').filter((l) => l.startsWith('160000 '))
  .map((l) => `:(top,literal,exclude)${l.slice(l.indexOf('\t') + 1)}`))]
/** git's options before the command word that take a value as the next argument. */
const TAKES_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env'])

/** `args` split at git's command word: the options before it, the word, the rest. */
function split(args: readonly string[]): { pre: string[]; cmd: string | null; rest: string[] } {
  let i = 0
  while (i < args.length && args[i]!.startsWith('-')) i += TAKES_VALUE.has(args[i]!) ? 2 : 1
  return { pre: args.slice(0, i), cmd: args[i] ?? null, rest: args.slice(i + 1) }
}

export type ConfigEntry = { scope: string; key: string; value: string | null }
/** `git config --show-scope -z --list`: scope NUL key (NL value) NUL, for each setting. Keys as git prints them: section and name lower case. */
export function parseConfigList(out: string): ConfigEntry[] {
  const parts = out.split('\0'), found: ConfigEntry[] = []
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const kv = parts[i + 1]!, nl = kv.indexOf('\n')
    found.push({ scope: parts[i]!, key: nl < 0 ? kv : kv.slice(0, nl), value: nl < 0 ? null : kv.slice(nl + 1) })
  }
  return found
}

/** The repo's or worktree's own config: anyone who can write the folder can write it. The rest (system, global, -c) is the user's. */
const UNTRUSTED = new Set(['local', 'worktree'])
const LFS_SAFE = new Set(['git-lfs clean -- %f', 'git-lfs smudge -- %f', 'git-lfs filter-process', 'git-lfs smudge --skip -- %f', 'git-lfs filter-process --skip'])
/** Settings that run a program, with the value HQ puts in place of the repo's own when the user's config has none. `safe`: values left alone
 *  (git-lfs's own filter lines, a merge driver of `true`, as `merge.ours.driver true` is set). Matched on the key as git prints it. */
type Rule = { re: RegExp; neutral: string; safe?: (v: string) => boolean }
export const RULES: Rule[] = [
  { re: /^core\.sshcommand$/, neutral: 'ssh' },
  { re: /^core\.alternaterefscommand$/, neutral: '' },
  { re: /^remote\..+\.uploadpack$/, neutral: 'git-upload-pack' },
  { re: /^remote\..+\.receivepack$/, neutral: 'git-receive-pack' },
  { re: /^filter\..+\.(clean|smudge|process)$/, neutral: '', safe: (v) => LFS_SAFE.has(v.trim()) },
  // git's own three-way merge, so a file with a driver HQ won't run still merges (or conflicts) as it would with none
  { re: /^merge\..+\.driver$/, neutral: 'git merge-file --marker-size=%L %A %O %B', safe: (v) => v === 'true' || v === 'false' },
  { re: /^gpg\.(openpgp\.)?program$/, neutral: 'gpg' },
  { re: /^gpg\.x509\.program$/, neutral: 'gpgsm' },
  { re: /^gpg\.ssh\.program$/, neutral: 'ssh-keygen' },
  { re: /^gpg\.ssh\.defaultkeycommand$/, neutral: '' },
  { re: /^lfs\.customtransfer\..+\.path$/, neutral: '' },
  { re: /^lfs\.standalonetransferagent$/, neutral: '' },
  { re: /^lfs\.extension\..+\.(clean|smudge)$/, neutral: '' },
  { re: /^submodule\.recurse$/, neutral: 'false' },
]
const HELPER = /^credential\.(.+\.)?helper$/

/** Bug 542: the git commands that can talk to another machine (and carry HQ's GitHub login there). `remote` is left out: HQ only asks it for
 *  `get-url`, which connects nowhere. */
export const NETWORK = new Set(['fetch', 'pull', 'push', 'ls-remote', 'clone'])
/** `http.*` settings (also as `http.<url>.<name>`) that change neither where git connects nor which servers it trusts: sizes, time limits,
 *  connection counts, the HTTP version. Every other one (proxy, sslVerify, sslCAInfo, sslCAPath, curloptResolve, pinnedPubkey, cookieFile,
 *  extraHeader, ...) counts as a redirect, so one git adds later is refused until it is put on this list. */
const HTTP_HARMLESS = new Set(['postbuffer', 'lowspeedlimit', 'lowspeedtime', 'maxrequests', 'minsessions', 'version', 'noepsv',
  'keepaliveidle', 'keepaliveinterval', 'keepalivecount'])
/** A remote whose name is itself an address (`[remote "https://github.com/o/r.git"]`, a path, `.`): git takes its `url`, `pushurl` and `proxy`
 *  when HQ fetches from or pushes to that address. `git remote add` can't make such a name (no `:`, leading `/` or `.` in one). */
const ADDRESS_REMOTE = /^remote\.([^:]*:|[/.]).*\.[^.]+$/
const REWRITE = /^url\..+\.(push)?insteadof$/
/** The repo's or worktree's own settings that change where git connects or which servers it trusts (Bug 542), keys as git prints them. */
export function redirects(entries: ConfigEntry[]): string[] {
  const moves = (k: string) => REWRITE.test(k) || ADDRESS_REMOTE.test(k) || (k.startsWith('http.') && !HTTP_HARMLESS.has(k.slice(k.lastIndexOf('.') + 1)))
  return [...new Set(entries.filter((e) => UNTRUSTED.has(e.scope) && moves(e.key)).map((e) => e.key))]
}
const shortKey = (k: string): string => (k.length > 80 ? `${k.slice(0, 77)}...` : k)

/** The `-c` settings that take back what the repo's own config set to run a program (see RULES), in order. Throws when a key can't be put on
 *  git's command line (an `=` in its name): HQ then runs nothing there. And for a NETWORK `cmd` when the repo's own config redirects git's
 *  traffic (`redirects`): HQ's GitHub login would go where the repo says, and a push to a folder would run that repository's hooks (Bug 493). */
export function overrides(entries: ConfigEntry[], cmd: string | null = null): string[] {
  const moved = cmd !== null && NETWORK.has(cmd) ? redirects(entries) : []
  if (moved.length) {
    const named = moved.slice(0, 3).map(shortKey).join(', ') + (moved.length > 3 ? ` and ${moved.length - 3} more` : '')
    throw new Error(`HQ won't ${cmd === 'push' ? 'push' : 'fetch'} from here: this repo's own git config changes where git connects or which servers it trusts (${named}), `
      + "and HQ's GitHub login would go along. Take that out of the repo's .git/config, or put it in your own ~/.gitconfig if you need it")
  }
  const trusted = entries.filter((e) => !UNTRUSTED.has(e.scope)), out: string[] = [], done = new Set<string>()
  const pair = (key: string, value: string) => {
    if (key.includes('=') || key.includes('\n')) throw new Error(`HQ won't run git here: the repo's config has a setting it can't override (${JSON.stringify(key)})`)
    out.push('-c', `${key}=${value}`)
  }
  const blanked = new Set<string>() // filter drivers whose program HQ took away: not required either, or git fails the checkout
  for (const e of entries) {
    if (!UNTRUSTED.has(e.scope) || done.has(e.key)) continue
    const rule = RULES.find((r) => r.re.test(e.key))
    if (!rule || (rule.safe && e.value !== null && rule.safe(e.value))) continue
    done.add(e.key)
    const own = trusted.filter((t) => t.key === e.key).at(-1)
    const value = own?.value ?? rule.neutral
    pair(e.key, value)
    if (e.key.startsWith('filter.') && value === '') blanked.add(e.key.replace(/\.[a-z]+$/, ''))
  }
  for (const d of blanked) if (entries.some((e) => UNTRUSTED.has(e.scope) && e.key === `${d}.required`)) pair(`${d}.required`, 'false')
  if (entries.some((e) => UNTRUSTED.has(e.scope) && HELPER.test(e.key))) { // one list across every helper key: empty clears it, then the user's again
    pair('credential.helper', '')
    for (const t of trusted) if (HELPER.test(t.key) && t.value) pair(t.key, t.value)
  }
  return out
}

/** Bug 553: RULES settings with one fixed name, which HQ puts on every command line, read or no read: the user's own value (system, global, -c: config
 *  nothing sandboxed can write) or git's own default, so a repo that sets none runs as it would with none (the same as overrides() for one that does).
 *  `keys`: names git reads as one setting (the last one set wins). Not here: ones whose default `-c` can't say (core.alternateRefsCommand,
 *  gpg.ssh.defaultKeyCommand: unset isn't empty), and git-lfs's, untried here. */
const PINS: { keys: string[]; neutral: string }[] = [
  { keys: ['core.sshcommand'], neutral: 'ssh' },
  { keys: ['gpg.program', 'gpg.openpgp.program'], neutral: 'gpg' },
  { keys: ['gpg.x509.program'], neutral: 'gpgsm' },
  { keys: ['gpg.ssh.program'], neutral: 'ssh-keygen' },
  { keys: ['submodule.recurse'], neutral: 'false' },
]
/** The `-c` settings of PINS, for a git run with `env`. core.sshCommand is left to overrides() when the environment names ssh: GIT_SSH_COMMAND beats
 *  any config (so the repo's can't count), and GIT_SSH loses to one (so a pin would drop the user's). */
export function pins(entries: ConfigEntry[], env: NodeJS.ProcessEnv = {}): string[] {
  const trusted = entries.filter((e) => !UNTRUSTED.has(e.scope)), out: string[] = []
  for (const p of PINS) {
    if (p.keys[0] === 'core.sshcommand' && (env.GIT_SSH_COMMAND || env.GIT_SSH)) continue
    const own = trusted.filter((t) => p.keys.includes(t.key)).at(-1), value = own ? own.value ?? 'true' : p.neutral // no `=`: a boolean's true
    for (const k of p.keys) out.push('-c', `${k}=${value}`)
  }
  return out
}

/** Bug 528: HQ reads and merges a repo's real commits, never what a replace ref (refs/replace/*) swaps in for one: an engineer's sandbox could make one
 *  where its own isn't shut (Linux, before the folder exists: roles.ts gitDirDenies), and HQ's merge would then build on the engineer's files. */
const NO_REPLACE = { GIT_NO_REPLACE_OBJECTS: '1' }
/** The environment git runs with: no editor, no prompt. An empty GIT_ASKPASS turns off every asking program, core.askPass in the repo's config
 *  and an editor's own (VS Code's terminal sets one, and HQ's git then waited on it until its time limit). */
export const gitEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv =>
  ({ ...env, GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', ...NO_REPLACE })

/** The whole command line for `args`, given the folder's config listing and the environment git runs with (pins). */
export function hardened(args: readonly string[], listing: string, env: NodeJS.ProcessEnv = {}): string[] {
  const { pre, cmd, rest } = split(args), entries = parseConfigList(listing)
  return [...FIXED, ...overrides(entries, cmd), ...pins(entries, env), ...pre, ...(cmd === null ? [] : [cmd, ...(PER_COMMAND[cmd] ?? [])]), ...rest]
}
/** How the folder's config is read: the caller's own options before the command word (`-C dir`) say which folder. */
const listArgs = (args: readonly string[]): string[] => [...FIXED, ...split(args).pre, 'config', '--show-scope', '-z', '--list']

export type GitOpts = { cwd?: string; env?: NodeJS.ProcessEnv; maxBuffer?: number; timeout?: number; input?: string }
type Done = (err: ExecFileException | null, stdout: string, stderr: string) => void
const failed = (why: string): ExecFileException => Object.assign(new Error(`Command failed: git\n${why}`), { code: 128 }) as ExecFileException

/** `execFile('git', args, …)` with the hardening above: same callback, same error (`code`, `killed`, stderr). `input` goes to stdin. */
export function gitExec(args: readonly string[], o: GitOpts, done: Done): void {
  const env = gitEnv(o.env), base = { cwd: o.cwd, env, encoding: 'utf8' as const }
  execFile('git', listArgs(args), { ...base, maxBuffer: 16 << 20, timeout: o.timeout ?? 30_000 }, (lerr, listing, lstderr) => {
    if (lerr) return done(Object.assign(lerr, { message: `${lerr.message}\n${lstderr}` }), '', String(lstderr))
    let full: string[]
    try { full = hardened(args, String(listing), env) } catch (e) { return done(failed((e as Error).message), '', (e as Error).message) }
    const p = execFile('git', full, { ...base, maxBuffer: o.maxBuffer ?? 1 << 20, timeout: o.timeout ?? 0 }, (err, out, errOut) => done(err, String(out), String(errOut)))
    if (o.input !== undefined) p.stdin?.end(o.input)
  })
}
/** Bug 567: what `git --version` prints, for HQ's start-up check (gitversion.ts). Asked without the config read above: that read is itself what
 *  an old git can't do (`--show-scope`, 2.26), and `--version` reads no folder's config and runs no other program. Throws as execFileSync does
 *  (ENOENT: no git on PATH). */
export const gitVersionLine = (env: NodeJS.ProcessEnv = process.env): string =>
  execFileSync('git', ['--version'], { env: gitEnv(env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 }).trim()
/** The same, waiting: stdout, or it throws as execFileSync does. */
export function gitExecSync(args: readonly string[], o: GitOpts = {}): string {
  const env = gitEnv(o.env), base = { cwd: o.cwd, env, encoding: 'utf8' as const, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'] }
  const listing = execFileSync('git', listArgs(args), { ...base, maxBuffer: 16 << 20, timeout: o.timeout ?? 30_000 })
  return execFileSync('git', hardened(args, listing, env), { ...base, maxBuffer: o.maxBuffer ?? 1 << 20, timeout: o.timeout, input: o.input })
}
