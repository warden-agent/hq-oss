// Bug 494: the environment an agent starts with. Agents run under HQ's tmux server, whose environment is the user's whole shell (package tokens, cloud
// keys, database addresses), and an engineer's Bash could print all of it. So every agent starts with `env -i` and only the names below, each with its
// reason. An allow-list fails safe; a list of secret-looking names always misses one. A name left out that a tool needs breaks that tool, so the names
// held back are told, never values: the agent has them in HQ_ENV_HELD, and its Events tab lists them. The user passes more with HQ_AGENT_ENV.
// The values come from the agent's terminal (tmux's own environment, as before), never written to a file: launch.sh picks them when it runs.

/** One group of names an agent keeps. A name ending in `*` keeps every name it starts. `secret`: Claude Code needs it for its own login, and its
 *  sandbox hides it from the agent's commands (roles.ts credentials). `when`: kept only while that variable is set (Bedrock's and Vertex's logins). */
type Row = { names: string[]; why: string; secret?: true; when?: string }
/** Bug 523: Claude Code's own switches for sending less to Anthropic. HQ sets none by default: on 2.1.322 DISABLE_TELEMETRY and DO_NOT_TRACK also turn
 *  off its feature flags, and CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC more, so agents would run with fewer tools and another prompt than HQ was checked
 *  with (README, "What Claude Code sends"). The user who wants them starts HQ with them, and HQ hands each one on (quietEnv). 2.1.322 reads no
 *  DISABLE_NON_ESSENTIAL_MODEL_CALLS; it is passed on for a later version. */
export const QUIET = ['DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'DISABLE_BUG_COMMAND', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_NON_ESSENTIAL_MODEL_CALLS',
  'DO_NOT_TRACK']
/** The ones of QUIET set in HQ's own environment (`env`), as they are. HQ sets them for every agent and every one-off Claude Code call itself: an agent's
 *  terminal has the environment its tmux server was started with, which needn't be HQ's (the live HQ runs in the user's own tmux server). */
export const quietEnv = (env: NodeJS.ProcessEnv = process.env): Record<string, string> =>
  Object.fromEntries(QUIET.flatMap((n) => env[n] ? [[n, env[n]!]] : []))
export const AGENT_ENV: Row[] = [
  { names: ['HOME', 'USER', 'LOGNAME'], why: 'who the user is and where their home is: Claude Code finds its login there (a Mac\'s Keychain, ~/.claude), tools their own settings' },
  { names: ['PATH'], why: 'where programs are: Homebrew, rustup, and the shims of nvm, fnm, Volta, pyenv, asdf' },
  { names: ['SHELL'], why: 'the shell Claude Code runs commands in' },
  { names: ['TMPDIR'], why: 'the Mac\'s temp folder of the user\'s own (the agent\'s own temp folder is CLAUDE_CODE_TMPDIR, which HQ sets: Bug 81)' },
  { names: ['LANG', 'LANGUAGE', 'LC_*', 'TZ'], why: 'language, text encoding and time zone' },
  { names: ['TERM', 'COLORTERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'TMUX', 'TMUX_PANE'], why: 'the terminal tmux gives the agent, which Claude Code draws for' },
  { names: ['EDITOR', 'VISUAL'], why: 'the editor Claude Code opens when the user writes a long prompt in the agent\'s terminal' },
  { names: ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy'],
    why: 'a company proxy: Claude Code reaches its API through it (its sandbox gives commands its own proxy in their place). HQ adds this machine\'s own '
      + 'addresses to NO_PROXY and no_proxy (LOCAL_HOSTS)' },
  { names: ['SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE'], why: 'a company\'s own certificates, for Claude Code and the package tools' },
  { names: ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_DIRS', 'XDG_DATA_DIRS'],
    why: 'where tools keep settings and data, mostly on Linux' },
  { names: ['RUSTUP_HOME', 'RUSTUP_TOOLCHAIN', 'CARGO_HOME', 'GOROOT', 'GOPATH', 'GOTOOLCHAIN', 'NVM_DIR', 'NVM_BIN', 'NVM_INC', 'FNM_DIR', 'FNM_MULTISHELL_PATH',
    'VOLTA_HOME', 'PNPM_HOME', 'BUN_INSTALL', 'DENO_INSTALL', 'DENO_DIR', 'PYENV_ROOT', 'PYENV_VERSION', 'ASDF_DIR', 'ASDF_DATA_DIR', 'MISE_DATA_DIR', 'JAVA_HOME',
    'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'ANDROID_NDK_HOME', 'HOMEBREW_PREFIX', 'HOMEBREW_CELLAR', 'HOMEBREW_REPOSITORY'],
    why: 'where installed toolchains are (an engineer\'s package caches are HQ\'s own, roles.ts cacheEnv, which its settings set over these)' },
  { names: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE'], secret: true,
    why: 'Claude Code\'s login when the user signs in with a key or a token instead of the Keychain' },
  { names: ['ANTHROPIC_*', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_SKIP_BEDROCK_AUTH', 'CLAUDE_CODE_SKIP_VERTEX_AUTH',
    'CLAUDE_CODE_CLIENT_CERT', 'CLAUDE_CODE_CLIENT_KEY', 'CLOUD_ML_REGION', 'VERTEX_REGION_*'],
    why: 'how Claude Code reaches its API (a gateway, Amazon Bedrock, Google Vertex), its model names, where its own files are' },
  { names: ['AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK',
    'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE'], secret: true, when: 'CLAUDE_CODE_USE_BEDROCK', why: 'Amazon Bedrock\'s login, only when Claude Code uses Bedrock' },
  { names: ['GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'CLOUDSDK_CONFIG'], secret: true, when: 'CLAUDE_CODE_USE_VERTEX',
    why: 'Google Vertex\'s login, only when Claude Code uses Vertex' },
  { names: QUIET, why: 'the user\'s own choice to have Claude Code send less (HQ sets none of them itself, and hands on the ones HQ was started with: quietEnv)' },
]
/** Bug 557: this machine's own addresses, which no proxy may carry. HQ's hooks, the mod, HQ's tools relay and hook scripts, and tmux's attach hooks all
 *  call HQ at 127.0.0.1; behind a company proxy (HTTP_PROXY with no NO_PROXY for them) Claude Code sent its http hooks and the mod its calls to the
 *  proxy, which can't reach this machine (real 2.1.322, 2026-12-04: axios, Bun's fetch and curl all honour NO_PROXY, `[::1]` included; with the sandbox
 *  on, the hooks went to the sandbox's own proxy on 127.0.0.1 through the company's). Both spellings of ::1, as tools read one or the other. */
export const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]']
/** `value` (a NO_PROXY list) with the LOCAL_HOSTS it lacks added at its end: the user's own entries stay as they are, first. */
export function withLocalHosts(value: string | undefined): string {
  const v = value ?? '', have = new Set(v.split(',').map((e) => e.replace(/ /g, '')))
  return [v, ...LOCAL_HOSTS.filter((h) => !have.has(h))].filter(Boolean).join(',')
}
/** NO_PROXY and no_proxy for something HQ starts, from `env`: each its own value, else the other spelling's (tools read one or the other first), plus
 *  LOCAL_HOSTS. The proxy itself stays as the user set it, for everything else. launch.sh does the same in bash (cleanStart), from the terminal's values. */
export const localNoProxy = (env: Record<string, string | undefined> = process.env): { NO_PROXY: string; no_proxy: string } =>
  ({ NO_PROXY: withLocalHosts(env.NO_PROXY || env.no_proxy), no_proxy: withLocalHosts(env.no_proxy || env.NO_PROXY) })
const NO_PROXY_NAMES = ['NO_PROXY', 'no_proxy']

/** What a shell sets for itself: never "held back", it's not the user's. */
const SHELL_OWN = ['PWD', 'OLDPWD', 'SHLVL', '_']
const NAME = /^[A-Za-z_][A-Za-z0-9_]*\*?$/

/** The names the user passes on purpose: HQ_AGENT_ENV, names (or `PREFIX_*`) split by commas or spaces. Throws on one that isn't a name: a typo there
 *  would leave a build broken with nothing said (HQ stops at start-up instead, index.ts). */
export function userNames(value: string | undefined = process.env.HQ_AGENT_ENV): string[] {
  const names = (value ?? '').split(/[\s,]+/).filter(Boolean)
  const bad = names.filter((n) => !NAME.test(n))
  if (bad.length) {
    throw new Error(`HQ_AGENT_ENV: ${bad.map((b) => JSON.stringify(b)).join(', ')} ${bad.length > 1 ? 'aren\'t names' : 'isn\'t a name'} of an environment variable. `
      + 'List names (or NAME_*) split by commas, like HQ_AGENT_ENV=NPM_TOKEN,MY_*')
  }
  return [...new Set(names)]
}
const matches = (pattern: string, name: string): boolean => pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern

/** Whether an agent keeps `name` from its terminal's environment, `env` being that environment (for a `when` row). */
export function keeps(name: string, env: Record<string, string | undefined>, extra: string[] = userNames()): boolean {
  if (extra.some((p) => matches(p, name))) return true
  return AGENT_ENV.some((r) => r.names.some((p) => matches(p, name)) && (!r.when || !!env[r.when]))
}
/** The names of `env` an agent doesn't get, sorted: what its Events tab and HQ_ENV_HELD say. `own`: what HQ sets itself (never held back). */
export function heldNames(env: Record<string, string | undefined>, own: string[] = [], extra: string[] = userNames()): string[] {
  return Object.keys(env).filter((n) => NAME.test(n) && !n.endsWith('*') && !SHELL_OWN.includes(n) && !own.includes(n) && !keeps(n, env, extra)).sort()
}
/** The names Claude Code's sandbox hides from an agent's commands (roles.ts): the logins above, and HQ's own (the agent's id, HQ's address). */
export const SANDBOX_HIDDEN = ['HQ_AGENT_ID', 'HQ_BACKEND', 'HQ_TOKEN_FILE', 'GH_TOKEN', 'GITHUB_TOKEN', ...AGENT_ENV.filter((r) => r.secret).flatMap((r) => r.names)]

/** The lines of launch.sh, after it exports HQ's own settings (`own`: their names), that start `command` (already quoted) with those and the kept names
 *  of the terminal's environment only, plus HQ_ENV_HELD: the names left out, split by commas, and NO_PROXY and no_proxy with LOCAL_HOSTS (Bug 557).
 *  Bash 3.2 (a Mac's /bin/bash) and later. A value is read where it is (`${!n}`), so it goes on whole, line breaks and all, and is never written to the file. */
export function cleanStart(own: string[], command: string, extra: string[] = userNames()): string[] {
  const keep = (names: string[]) => `    ${names.join('|')}) keep+=("$n=\${!n}") ;;`
  return [
    'keep=() held=()',
    // Bug 557: withLocalHosts, in bash 3.2 (a quoted part of a case pattern is matched as it is, so `[::1]` is no bracket expression)
    `hq_local() { local v="$1" h; for h in ${LOCAL_HOSTS.map((h) => `'${h}'`).join(' ')}; do case ",\${v// /}," in *",$h,"*) ;; *) v="\${v:+$v,}$h" ;; esac; done; printf '%s' "$v"; }`,
    'for n in $(compgen -e); do',
    '  case "$n" in',
    `    ${SHELL_OWN.join('|')}) ;;`,
    `    ${NO_PROXY_NAMES.join('|')}) ;;`, // set below, from both spellings
    ...(own.length ? [keep(own)] : []),
    keep([...AGENT_ENV.filter((r) => !r.when).flatMap((r) => r.names), ...extra]),
    ...AGENT_ENV.filter((r) => r.when).map((r) => `    ${r.names.join('|')}) if [ -n "\${${r.when}:-}" ]; then keep+=("$n=\${!n}"); else held+=("$n"); fi ;;`),
    '    *) held+=("$n") ;;',
    '  esac',
    'done',
    'keep+=("NO_PROXY=$(hq_local "${NO_PROXY:-${no_proxy:-}}")" "no_proxy=$(hq_local "${no_proxy:-${NO_PROXY:-}}")")',
    `exec /usr/bin/env -i "\${keep[@]}" HQ_ENV_HELD="$(IFS=,; echo "\${held[*]}")" ${command}`,
  ]
}
