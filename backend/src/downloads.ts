// Bugs 412, 415: a download an agent's sandbox stopped, read from what one of its Bash commands printed, so HQ can tell the user which host it
// was. On 2.1.322 Claude Code adds the hosts its proxy refused after a command's output (the hook's `tool_response.stderr` when the command
// exited 0, its `error` when it didn't; real runs, 2026-11-26):
//   <sandbox_violations>
//   deny network-outbound proxy.golang.org:443 (host is not on the allow list)
//   </sandbox_violations>
// Bug 504: and only there. Real 2.1.322 again (2026-12-03, a throwaway probe script: curl, git over https, npm, a command that printed
// such a block itself): a command's own stdout AND stderr both arrive in `tool_response.stdout`, so `tool_response.stderr` holds Claude Code's
// block alone; a failed command's `error` is "Exit code N", the command's output, a blank line, then the block, last. So HQ reads the block from
// those two places only, whole (opened and closed, nothing after it), and never what a command printed (a README, a test's log).
// A download that reached its host but failed macOS's certificate check (pip, Go: roles.ts systemCerts) says "OSStatus -26276" instead.
// Pure, so it's unit-tested (downloads.test.ts); hooks.ts raises the notice.

/** The package registries agents may download from, each with its hosts (index and files: Bugs 71, 415; Go's mirror serves the modules' zips itself)
 *  and the files that say a project uses it. Bug 494: a project's agents get a registry only when the project has one of its files, anywhere in it
 *  (roles.ts projectRegistries), or none at all yet (a new project's first ticket picks the language). Every registry open to every project made Go's
 *  module mirror, which fetches whatever module path it is asked for from that path's own host, a way out for any project. */
export const REGISTRIES: { name: string; hosts: string[]; files: string; is: (file: string, dir: string) => boolean }[] = [
  { name: 'npm', hosts: ['registry.npmjs.org', 'registry.yarnpkg.com'], files: 'a package.json',
    is: (f) => ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'bun.lock', 'bun.lockb',
      'deno.json', 'deno.jsonc'].includes(f) },
  { name: 'PyPI', hosts: ['pypi.org', 'files.pythonhosted.org'], files: 'a pyproject.toml or a requirements file',
    is: (f, dir) => ['pyproject.toml', 'setup.py', 'setup.cfg', 'Pipfile', 'Pipfile.lock', 'poetry.lock', 'uv.lock', 'pdm.lock'].includes(f)
      || /^(?:.*[-_.])?requirements(?:[-_.].*)?\.(?:txt|in)$/i.test(f) || (dir === 'requirements' && /\.(?:txt|in)$/.test(f)) },
  { name: 'crates.io', hosts: ['index.crates.io', 'static.crates.io'], files: 'a Cargo.toml', is: (f) => f === 'Cargo.toml' || f === 'Cargo.lock' },
  { name: "Go's module mirror", hosts: ['proxy.golang.org', 'sum.golang.org'], files: 'a go.mod', is: (f) => ['go.mod', 'go.sum', 'go.work'].includes(f) },
]
const list0 = (xs: string[]): string => xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`
/** Every registry, in a user's words. */
export const REGISTRY_WORDS = list0(REGISTRIES.map((r) => r.name))
/** Bug 494: which registry a project gets for which files, in a user's words (the page and the TPM say it). */
export const REGISTRY_RULE = `${REGISTRIES.map((r) => `${r.name} for ${r.files}`).join(', ')}; a project with none of those yet gets them all`
/** Bug 494: the registries one agent's sandbox let it download from, in a user's words (the hosts it was given). */
export function registryWords(hosts: string[]): string {
  const on = REGISTRIES.filter((r) => r.hosts.some((h) => hosts.includes(h))).map((r) => r.name)
  return on.length ? `${list0(on)} (the package ${on.length > 1 ? 'registries' : 'registry'} for this project's files)` : 'no package registry'
}
/** Bug 494: a registry's hosts go together (an index is no use without its files host): every host of each registry `host` belongs to, else `host` alone. */
export const withRegistry = (host: string): string[] => REGISTRIES.find((r) => r.hosts.includes(host))?.hosts ?? [host]

/** `more`: how many other refused hosts the notice leaves out (MAX_OFFERED). */
export type Stopped = { hosts: string[]; cert: boolean; more?: number }
const OPEN = '<sandbox_violations>'
/** One whole block: its tags alone on their lines, no tag between them. */
const WHOLE = /^<sandbox_violations>\n((?:(?!<\/?sandbox_violations>)[^])*)\n<\/sandbox_violations>$/
const REFUSED = /^deny network-outbound (\S{1,300}):\d{1,5} \(host is not on the allow list\)$/gm
/** Bug 504: the lines of Claude Code's own block in a Bash hook's body, or '' when it has none. A command that exited 0: the block is the whole of
 *  `tool_response.stderr` (the command's own stderr went to stdout). One that failed: the block ends `error`, after a blank line; the command's
 *  output comes before it in the same text, so a block it printed earlier, or opened and never closed, is not this one. */
export function violations(body: Record<string, unknown>): string {
  if (typeof body.error === 'string') {
    const e = body.error.trimEnd(), at = e.lastIndexOf(`\n\n${OPEN}\n`)
    return at < 0 ? '' : WHOLE.exec(e.slice(at + 2))?.[1] ?? ''
  }
  const r = body.tool_response, err = r && typeof r === 'object' ? (r as Record<string, unknown>).stderr : undefined
  return typeof err === 'string' ? WHOLE.exec(err.trim())?.[1] ?? '' : ''
}
/** The hosts the sandbox refused one Bash command (`body`: its PostToolUse or PostToolUseFailure hook), and whether a download failed macOS's
 *  certificate check (`mac`: only a Mac has that checker; read from the command's output, as pip and Go print it). Null when neither happened:
 *  nearly every command. */
export function stoppedDownloads(body: Record<string, unknown>, mac: boolean): Stopped | null {
  const hosts = new Set<string>()
  for (const m of violations(body).matchAll(REFUSED)) hosts.add(normalHost(m[1]!.replace(/^\[(.*)\]$/, '$1')))
  const cert = mac && /\bOSStatus -26276\b/.test(hookText(body))
  return hosts.size || cert ? { hosts: [...hosts].sort(), cert } : null
}
/** Bug 504: how many refused hosts one notice names (each with its Allow): a command is refused one or a few; more is no download to allow. */
export const MAX_OFFERED = 5
/** Bug 504: the refused hosts HQ may put in front of the user, each with Allow: only one HQ would allow (hostProblem: no address, local name or
 *  odd spelling), and only one the agent's sandbox didn't have (`had`: its list as it started, roles.ts agentHosts; a host on it can't have been
 *  refused, so a block naming it is stale or not Claude Code's). At most MAX_OFFERED; `more` counts the rest. */
export function offered(s: Stopped, had: string[]): Stopped {
  const known = new Set(had.map(normalHost)), ok = [...new Set(s.hosts.map(normalHost))].filter((h) => !hostProblem(h) && !known.has(h))
  return { hosts: ok.slice(0, MAX_OFFERED), cert: s.cert, more: Math.max(0, ok.length - MAX_OFFERED) }
}
/** Everything a hook says a Bash command printed: its output when it ended normally, the error when it didn't. */
export function hookText(body: Record<string, unknown>): string {
  const r = body.tool_response
  const out = r && typeof r === 'object' ? ['stdout', 'stderr'].map((k) => (r as Record<string, unknown>)[k]).filter((v) => typeof v === 'string') : []
  return [...out, ...(typeof body.error === 'string' ? [body.error] : [])].join('\n')
}
const list = (xs: string[]): string => xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`
const them = (xs: string[]): string => xs.length > 1 ? 'them' : 'it'
/** The notice's words. `registries`: where agents may download from, in words; `own`: the project's own extra hosts (Bug 425: the user allows
 *  them on the notice or in + Project → Downloads). A refused host already on `own` was allowed after the agent started: Claude Code reads its
 *  sandbox's list once, at the start (real 2.1.322, 2026-11-26: a host added to a running session's settings file stays refused), so it gets it
 *  at its next start. */
export function stoppedWords(who: string, s: Stopped, registries: string, own: string[]): string {
  const out: string[] = [], fresh = s.hosts.filter((h) => !own.includes(h)), late = s.hosts.filter((h) => own.includes(h))
  const others = own.filter((h) => !s.hosts.includes(h))
  if (fresh.length) {
    // Bug 504: the name is what the agent's command asked for (Claude Code's report on it), not a host HQ knows the project needs
    out.push(`${who} was refused a download from ${list(fresh)} (${fresh.length > 1 ? 'hosts' : 'a host'} its command asked for, as Claude Code reported it)`
      + `: agents' sandbox lets them download only from ${registries}`
      + `${others.length ? `, and ${list(others)} for this project` : ''}. If the project needs ${them(fresh)}, allow ${them(fresh)} for this project here.`)
  }
  if (late.length) {
    out.push(`${fresh.length ? 'It was also' : `${who} was`} refused ${list(late)}, allowed for this project after it started: it gets ${them(late)} at its next start.`)
  }
  if (s.more) out.push(`It was refused ${s.more} more ${s.more > 1 ? 'hosts' : 'host'} too, not named here: a notice names ${MAX_OFFERED} at most.`)
  if (s.cert) {
    out.push(`${s.hosts.length ? 'Also, a' : `${who}: a`} download failed the Mac's certificate check, which agents' sandbox blocks: `
      + "pip and Go can't download there (uv, npm and cargo can).")
  }
  return out.join(' ')
}
/** Bug 425: the hosts a notice's words name as refused (stoppedWords wrote them), so the page can offer Allow for each and HQ can tell when
 *  every one is allowed. */
export function refusedHosts(words: string): string[] {
  const hosts = new Set<string>()
  const said = /(?:was refused a download from|was also refused|was refused) (.+?)(?: \((?:a host|hosts) its command asked for|: agents' sandbox|, allowed for this project after it started)/g
  for (const m of words.matchAll(said)) {
    for (const h of m[1]!.split(/, | and /)) if (h && !/\s/.test(h)) hosts.add(h)
  }
  return [...hosts].sort()
}
/** Whether the notice also says a download failed the Mac's certificate check: allowing hosts doesn't help with that. */
export const certIn = (words: string): boolean => words.includes("failed the Mac's certificate check")

// Bug 463: agents' sandbox keeps them off the project's own git host (github.com) on purpose: HQ fetches the default branch and pushes
// branches itself. So an engineer's `git fetch` refused there is no download the project needs, and offering to allow the host would
// open that boundary. These say which refused hosts were only git reaching the project's own remote.
/** A git remote URL's host (https://, ssh://, git://, or scp-like user@host:path), or null for a local path or file://. */
export function remoteHost(url: string): string | null {
  const u = url.trim(), m = /^(?:https?|ssh|git|git\+ssh|ssh\+git):\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^/:?#]+)/i.exec(u) ?? /^(?:[^@/:\s]+@)?([^/:\s]+):(?!\/)/.exec(u)
  return m && m[1]!.includes('.') ? normalHost(m[1]!.replace(/^\[(.*)\]$/, '$1')) : null
}
/** A remote URL as one key per repository: `github.com/octo/app` for its https, ssh and scp-like forms alike. */
const repoKey = (url: string): string | null => {
  const host = remoteHost(url); if (!host) return null
  const rest = url.trim().replace(/^[a-z+]+:\/\/(?:[^@/]*@)?[^/]+\//i, '').replace(/^(?:[^@/:\s]+@)?[^/:\s]+:/, '')
  return `${host}/${rest.toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '')}`
}
/** One step of a shell command that reaches the network through git: `git fetch`, `pull`, `push`, `ls-remote`, `clone`, `remote update`,
 *  with any git options (`-C dir`, `-c k=v`) and env settings before it. */
const ENV = String.raw`(?:[A-Za-z_]\w*=\S*\s+)*`, OPT = String.raw`\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--?[\w-]+(?:=\S+)?)`
const GIT_NET = new RegExp(String.raw`^${ENV}(?:env\s+${ENV}|command\s+)?git(?:${OPT})*\s+(?:fetch|pull|push|ls-remote|clone|remote\s+update)\b`)
const URL_ARG = /^(?:[a-z+]+:\/\/\S+|[^@/:\s]+@[^/:\s]+:\S+)$/i
/** The hosts among `refused` that `command` reached only as git talking to the project's own remotes (`remotes`: their URLs). A host counts
 *  when the command has a git network step, every step that names the host is such a step, and each URL a git step names is one of the
 *  project's own (`git clone https://github.com/someone/lib` is a download, the project may need it). A plain `curl github.com/…` beside a
 *  `git fetch` keeps the host refused, as do hosts that aren't the project's remote. */
export function gitOwnHosts(command: string, refused: string[], remotes: string[]): string[] {
  const own = new Set(remotes.map(remoteHost).filter((h): h is string => !!h)), keys = new Set(remotes.map(repoKey).filter(Boolean))
  const steps = command.split(/&&|\|\||[;|&\n]/).map((s) => s.trim().replace(/^[({]\s*/, '').replace(/^(?:then|do|else)\s+/, ''))
  const git = steps.filter((s) => GIT_NET.test(s))
  if (!git.length || git.some((s) => s.split(/\s+/).some((w) => URL_ARG.test(w.replace(/^["']|["']$/g, '')) && !keys.has(repoKey(w.replace(/^["']|["']$/g, '')))))) return []
  return refused.filter((h) => own.has(h) && steps.every((s) => git.includes(s) || !s.toLowerCase().includes(h)))
}

/** Bug 504: a host with an internationalised part (punycode, `xn--`). The page shows it as it is, never in the letters it stands for (which can look
 *  like another site's name), and says what it is. */
export const isIdn = (host: string): boolean => host.split('.').some((l) => l.startsWith('xn--'))
export const IDN_WORDS = "is an internationalised name, shown as it's sent (punycode), not in the letters it stands for: check it's the site you mean."
/** Bug 425: a host as the user typed it, as HQ keeps it. */
export const normalHost = (host: string): string => host.trim().toLowerCase().replace(/\.$/, '')
/** Names on the user's own network (and the Mac itself): agents stay off them whatever the user types. `test` too: local development tools
 *  (Laravel Valet, dnsmasq set-ups) point every *.test name at the Mac. A company host under a real domain (npm.corp.example.com) passes by its name;
 *  Bug 535: allowing one also looks it up, and one that points at a private address is refused there (hostaddr.ts). */
const LOCAL_SUFFIXES = ['localhost', 'local', 'lan', 'home', 'internal', 'intranet', 'corp', 'localdomain', 'arpa', 'home.arpa', 'test']
/** Bug 503: one part of an IPv4 address as resolvers read it (inet_aton: decimal, octal with a leading 0, hex with 0x), so `169.254.169.0xfe`,
 *  `127.1` and `2130706433` are addresses too. Claude Code's proxy reads them as the address and matches its list against the dotted form (real
 *  2.1.322, 2026-12-03: with 127.0.0.1 on the list, `CONNECT 127.0.0.0x1` reached it; with only `127.0.0.0x1` on it, refused). */
const IPV4_PART = /^(?:0x[0-9a-f]*|\d+)$/
/** Bug 503: the shape of a real top-level domain: letters, or an internationalised one in punycode (xn--p1ai). Never digits. */
const TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/
/** Bug 425: why HQ won't allow `host` for a project's agents, in the user's words, or null when it may. Only a plain host name with a dot
 *  (`github.com`, `codeload.github.com`): Claude Code matches it exactly, so it never covers other hosts. No wildcards (`*.com` would open a whole
 *  top-level domain), no IP addresses in any spelling (Bug 503), no ports or paths, and no names on the local network (`nas`, `printer.local`). */
export function hostProblem(host0: string): string | null {
  const host = normalHost(host0)
  if (!host) return 'Type a host name, like github.com.'
  if (host.includes('*')) return 'HQ allows one host at a time, by its full name (like github.com): no wildcards.'
  const labels = host.split('.')
  if (labels.every((l) => IPV4_PART.test(l)) || /^\[?[0-9a-f.]*:[0-9a-f:.]*\]?$/.test(host)) return 'HQ allows host names, not IP addresses.'
  if (/[/:@\s]/.test(host)) return 'Only the host\'s name, like github.com: no https://, path or port.'
  if (host.length > 253) return 'That host name is too long.'
  if (labels.some((l) => l.length > 63)) return 'That host name is too long: each part between dots has 63 characters at most.'
  if (labels.some((l) => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return `${host} isn't a host name: use letters, digits, dots and dashes, like github.com.`
  if (labels.length < 2) return `${host} is a name on your local network (a full host name has a dot, like github.com): HQ keeps agents off your network.`
  if (!TLD.test(labels.at(-1)!)) return `${host} isn't a host name on the internet: it must end in a real domain ending, like .com or .org.`
  if (LOCAL_SUFFIXES.some((x) => host === x || host.endsWith(`.${x}`))) return `${host} is a name on your local network: HQ keeps agents off your network.`
  return null
}
/** Bug 503: the hosts HQ uses from a project's saved list, whatever was saved (by HQ, by hand, before a rule existed): only strings, as HQ keeps
 *  them (normalHost), that pass hostProblem, each once. Settings for agents (roles.ts) and the page both read the list through this. */
export function usableHosts(saved: unknown): string[] {
  return Array.isArray(saved) ? [...new Set(saved.filter((h): h is string => typeof h === 'string' && !hostProblem(h)).map(normalHost))] : []
}
/** Bug 425: a project's extra hosts (repos.network_allowlist, JSON) as HQ uses them: anything saved some other way that breaks the rules is left out. */
export function ownHosts(json: string | null | undefined): string[] {
  try { return usableHosts(JSON.parse(json || '[]')) } catch { return [] }
}
