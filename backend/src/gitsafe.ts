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
import { execFile, execFileSync, type ExecFileException } from 'node:child_process'

export const FIXED = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never', '-c', 'protocol.git.allow=never',
  '-c', 'log.showSignature=false', '--no-pager']
const NO_DIFF_PROGRAMS = ['--no-ext-diff', '--no-textconv']
export const PER_COMMAND: Record<string, string[]> = {
  diff: NO_DIFF_PROGRAMS, log: NO_DIFF_PROGRAMS, show: NO_DIFF_PROGRAMS,
  fetch: ['--upload-pack=git-upload-pack', '--no-recurse-submodules'], 'ls-remote': ['--upload-pack=git-upload-pack'],
  push: ['--receive-pack=git-receive-pack', '--recurse-submodules=no'],
  'hash-object': ['--no-filters'],
}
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

/** The `-c` settings that take back what the repo's own config set to run a program (see RULES), in order. Throws when a key can't be put on
 *  git's command line (an `=` in its name): HQ then runs nothing there. And for `push` (`cmd`) when the repo's config rewrites addresses
 *  (url.*.insteadOf): a push to a folder runs that repository's hooks, and git has no switch to ignore a rewrite. */
export function overrides(entries: ConfigEntry[], cmd: string | null = null): string[] {
  if (cmd === 'push' && entries.some((e) => UNTRUSTED.has(e.scope) && /^url\..+\.(push)?insteadof$/.test(e.key))) {
    throw new Error("HQ won't push from here: the repo's own config rewrites where git sends things (url.*.insteadOf). Move that setting to your own ~/.gitconfig")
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

/** Bug 528: HQ reads and merges a repo's real commits, never what a replace ref (refs/replace/*) swaps in for one: an engineer's sandbox could make one
 *  where its own isn't shut (Linux, before the folder exists: roles.ts gitDirDenies), and HQ's merge would then build on the engineer's files. */
const NO_REPLACE = { GIT_NO_REPLACE_OBJECTS: '1' }
/** The environment git runs with: no editor, no prompt. An empty GIT_ASKPASS turns off every asking program, core.askPass in the repo's config
 *  and an editor's own (VS Code's terminal sets one, and HQ's git then waited on it until its time limit). */
export const gitEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv =>
  ({ ...env, GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', ...NO_REPLACE })

/** The whole command line for `args`, given the folder's config listing. */
export function hardened(args: readonly string[], listing: string): string[] {
  const { pre, cmd, rest } = split(args)
  return [...FIXED, ...overrides(parseConfigList(listing), cmd), ...pre, ...(cmd === null ? [] : [cmd, ...(PER_COMMAND[cmd] ?? [])]), ...rest]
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
    try { full = hardened(args, String(listing)) } catch (e) { return done(failed((e as Error).message), '', (e as Error).message) }
    const p = execFile('git', full, { ...base, maxBuffer: o.maxBuffer ?? 1 << 20, timeout: o.timeout ?? 0 }, (err, out, errOut) => done(err, String(out), String(errOut)))
    if (o.input !== undefined) p.stdin?.end(o.input)
  })
}
/** The same, waiting: stdout, or it throws as execFileSync does. */
export function gitExecSync(args: readonly string[], o: GitOpts = {}): string {
  const env = gitEnv(o.env), base = { cwd: o.cwd, env, encoding: 'utf8' as const, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'] }
  const listing = execFileSync('git', listArgs(args), { ...base, maxBuffer: 16 << 20, timeout: o.timeout ?? 30_000 })
  return execFileSync('git', hardened(args, listing), { ...base, maxBuffer: o.maxBuffer ?? 1 << 20, timeout: o.timeout, input: o.input })
}
