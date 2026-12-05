// Bug 499: which commands of a project's test steps HQ runs without asking the user. The test steps helper (teststeps.ts) reads text a stranger may have
// written (the README, the CI files, a Makefile) and saves an install and a test command per folder; HQ ran them at once in its sandbox, the install with
// the network on. Now an install runs by itself only when it is nothing but package managers' own installs of what that folder lists (the manifests it
// really has, options that keep the tool on its own registry and folder), and a test command only when it is a plain run of a program: no shell tricks, no
// inline code, no command that passes whatever happens. Anything else waits for the user's OK in the Auto box, in every mode (teststeps.ts answerSteps), and
// HQ's test runs refuse it until then (testrun.ts), also in steps saved before this check. A project's own scripts (an npm `preinstall`, a requirements
// file's contents) are the project's code: what they may reach is the sandbox's business (Bug 485), not this file's.
// Bug 500: the same rule judges a repair's proposed test command (proposalWhy), with what HQ's run of it counted: auto mode takes one by itself only then.
// Lines are read with HQ's shell reader (npminstalls.ts shellLine), never by their start or a substring. Pure, but for looking at the checkout's files.
import fs from 'node:fs'
import path from 'node:path'
import { shellLine, type Word } from './npminstalls.ts'
import { plainUnder } from './safefs.mjs'
import { ranCount, type Counts } from './testcounts.ts'

/** A command of a part that waits for the user's OK, and why, in words for the user and the helper. */
export type Ask = { dir: string; what: 'install' | 'test'; cmd: string; why: string }
/** A part as HQ checks it: `ok`, the commands of it the user OK'd, word for word. */
export type OkPart = { dir: string; install?: string; test: string; ok?: string[] }

const code = (s: string): string => `\`${s.replace(/`/g, "'")}\``
const OPS: Record<string, string> = { ';': '`;`', '||': '`||`', '|': 'a pipe (`|`)', '&': '`&`', '\n': 'a line break', '(': 'brackets or `$( )`', ')': 'brackets or `$( )`' }
/** Why a line's operators keep it from running by itself (only `&&` joins commands), or null. */
function opWhy(ops: string[]): string | null {
  const bad = ops.find((o) => o !== '&&')
  return bad ? `it uses ${OPS[bad] ?? code(bad)} (HQ only runs commands joined with \`&&\` by itself)` : null
}
/** `2>&1`: the errors into the same output, which changes nothing about what runs (the only redirection HQ lets through). */
const merged = (w: Word): boolean => w.text !== '2>&1'
/** A word whose text isn't what the shell passes: worked out as it runs, a glob, a redirection. */
const oddWhy = (w: Word): string => `${code(w.text)} is worked out by the shell as it runs or sends output somewhere (\`$\`, a backtick, \`*\`, \`~\`, \`{}\`, \`<\`, \`>\`)`

// ---- installs ----

const INSTALL_ENV = new Set(['CI', 'NODE_ENV', 'NO_COLOR', 'FORCE_COLOR', 'POETRY_VIRTUALENVS_IN_PROJECT', 'POETRY_VIRTUALENVS_CREATE', 'PIPENV_VENV_IN_PROJECT',
  'PIP_DISABLE_PIP_VERSION_CHECK', 'PYTHONDONTWRITEBYTECODE', 'UV_LOCKED', 'UV_FROZEN', 'YARN_ENABLE_IMMUTABLE_INSTALLS', 'BUN_CONFIG_SKIP_SAVE_LOCKFILE',
  'CARGO_TERM_COLOR'])
type Check = (v: string) => boolean
const NAME: Check = (v) => /^@?[\w][\w.@/-]*$/.test(v) && !v.split('/').includes('..') // a workspace member, a package of the project, a group
const WORD: Check = (v) => /^[\w][\w.,-]*$/.test(v)
const NUM: Check = (v) => /^\d+$/.test(v)
const PY: Check = (v) => /^(?:(?:cpython|python)-?)?3(?:\.\d+){0,2}$/.test(v) // a Python version, never a path to a program
/** pip's and uv pip's interpreter: a version, or a virtualenv inside the part's folder (`.venv`, `.venv/bin/python`: a real helper's, 2026-12-03), as the
 *  virtualenv's own pip and python run by themselves */
const VENV_PY: Check = (v) => PY(v) || (relPath(v) && !/\/bin\/(?!python3?(?:\.\d+)?$)/.test(v)) // a folder, or its bin/python; no other program
const one = (...vs: string[]): Check => (v) => vs.includes(v)
/** A folder or file inside the part's folder, by a relative path with nothing the shell works out and no way up and out. */
const relPath = (v: string): boolean => /^[\w.][\w./-]*$/.test(v) && !path.isAbsolute(v) && !v.split('/').includes('..') && !v.startsWith('-')

/** A local package to install from (`.`, `./lib`, `.[dev]`): a folder of the part with a Python project in it. */
const LOCAL = /^(\.|\.\/[\w./-]+|[\w.-]+\/[\w./-]*)(\[[\w,.-]+\])?$/
/** Each tool's install: its subcommands, the options it may have (`valued`: with a value, checked), the manifest the folder needs, and what it takes as
 *  arguments (none: a name would install a package of the helper's choosing). */
type Spec = { flags: string[]; valued?: Record<string, Check>; needs?: string[]; args?: 'none' | 'venv' | 'pip' | 'files' | 'gobuild' }
const NPM: Spec = { needs: ['package.json'], flags: ['--no-audit', '--audit=false', '--no-fund', '--fund=false', '--prefer-offline', '--offline', '--no-package-lock',
  '--package-lock=false', '--ignore-scripts', '--legacy-peer-deps', '--strict-peer-deps', '--no-save', '--silent', '-s', '-q', '--quiet', '--no-progress',
  '--progress=false', '--workspaces', '-ws', '--include-workspace-root', '--foreground-scripts', '--no-optional', '--production', '--no-update-notifier',
  '--prefer-dedupe'],
valued: { '--loglevel': WORD, '--include': one('dev', 'prod', 'optional', 'peer'), '--omit': one('dev', 'optional', 'peer'), '--workspace': NAME, '-w': NAME,
  '--install-strategy': one('hoisted', 'nested', 'shallow', 'linked') } }
const PNPM: Spec = { needs: ['package.json'], flags: ['--frozen-lockfile', '--no-frozen-lockfile', '--prefer-frozen-lockfile', '--no-lockfile', '--prefer-offline',
  '--offline', '--ignore-scripts', '--silent', '-s', '--recursive', '-r', '--prod', '-P', '--dev', '-D', '--no-optional', '--shamefully-hoist',
  '--strict-peer-dependencies', '--no-strict-peer-dependencies'],
valued: { '--reporter': WORD, '--loglevel': WORD, '--filter': NAME, '-F': NAME } }
const YARN: Spec = { needs: ['package.json'], flags: ['--frozen-lockfile', '--immutable', '--immutable-cache', '--pure-lockfile', '--no-lockfile', '--prefer-offline',
  '--offline', '--non-interactive', '--silent', '-s', '--ignore-scripts', '--ignore-engines', '--ignore-optional', '--production', '--prod', '--check-cache',
  '--check-files', '--inline-builds'],
valued: { '--network-timeout': NUM, '--mode': one('skip-build', 'update-lockfile') } }
const BUN: Spec = { needs: ['package.json'], flags: ['--frozen-lockfile', '--no-save', '--ignore-scripts', '--silent', '--production', '-p', '--no-progress',
  '--no-summary', '--verbose'], valued: { '--linker': one('isolated', 'hoisted'), '--omit': one('dev', 'optional', 'peer') } }
const UV_SYNC: Spec = { needs: ['pyproject.toml'], flags: ['--locked', '--frozen', '-q', '--quiet', '--all-extras', '--all-groups', '--all-packages', '--dev',
  '--no-dev', '--only-dev', '--no-install-project', '--no-editable', '--inexact', '--offline', '--no-progress'],
valued: { '--extra': WORD, '--group': WORD, '--package': NAME, '--python': PY, '-p': PY } }
const UV_VENV: Spec = { args: 'venv', flags: ['-q', '--quiet', '--allow-existing', '--seed', '--clear'], valued: { '--python': PY, '-p': PY } }
const PIP: Spec = { args: 'pip', flags: ['-q', '-qq', '--quiet', '-U', '--upgrade', '--no-deps', '--compile-bytecode', '--strict', '--disable-pip-version-check',
  '--no-input', '--prefer-binary', '--no-cache-dir', '--use-pep517', '--no-build-isolation', '--require-hashes', '--no-warn-script-location'],
valued: { '-r': relPath, '--requirement': relPath, '-c': relPath, '--constraint': relPath, '-e': (v) => LOCAL.test(v), '--editable': (v) => LOCAL.test(v), '--python': VENV_PY, '-p': VENV_PY,
  '--use-deprecated': one('legacy-certs', 'legacy-resolver'), '--progress-bar': one('off', 'on'), '--upgrade-strategy': one('eager', 'only-if-needed') } }
const UV_PIP_SYNC: Spec = { args: 'files', flags: ['-q', '--quiet', '--strict'], valued: { '--python': VENV_PY, '-p': VENV_PY } }
const VENV: Spec = { args: 'venv', flags: ['--clear', '--upgrade-deps', '--copies', '--symlinks', '--without-pip', '--system-site-packages'] }
const VIRTUALENV: Spec = { args: 'venv', flags: ['-q', '--quiet', '--clear'], valued: { '-p': PY, '--python': PY } }
const POETRY: Spec = { needs: ['pyproject.toml'], flags: ['--no-root', '--no-interaction', '-n', '--sync', '--no-ansi', '-q', '--quiet', '--only-root', '--all-extras',
  '--all-groups', '--no-directory', '--compile'], valued: { '--with': WORD, '--without': WORD, '--only': WORD, '-E': WORD, '--extras': WORD } }
const PDM: Spec = { needs: ['pyproject.toml'], flags: ['--frozen-lockfile', '--prod', '--production', '--dev', '-d', '--no-self', '--no-editable', '-q', '--quiet'],
  valued: { '-G': WORD, '--group': WORD } }
const PIPENV: Spec = { needs: ['Pipfile'], flags: ['--dev', '-d', '--deploy', '--ignore-pipfile', '--skip-lock'] }
const CARGO: Spec = { needs: ['Cargo.toml'], flags: ['--locked', '--frozen', '--offline', '-q', '--quiet', '--tests', '--all-targets', '--workspace', '--all',
  '--release', '--all-features', '--no-default-features', '--lib'], valued: { '--features': (v) => /^[\w,/ -]+$/.test(v), '-p': NAME, '--package': NAME } }
const GO_MOD: Spec = { needs: ['go.mod'], flags: ['-x'] }
const GO_BUILD: Spec = { needs: ['go.mod'], args: 'gobuild', flags: ['-v'] }
const BUNDLE: Spec = { needs: ['Gemfile'], flags: ['--quiet', '--frozen'], valued: { '--jobs': NUM, '-j': NUM, '--retry': NUM } }
const COMPOSER: Spec = { needs: ['composer.json'], flags: ['--no-interaction', '-n', '--no-progress', '--prefer-dist', '--no-scripts', '--no-dev', '--quiet', '-q',
  '--no-ansi', '--optimize-autoloader', '-o'] }
const MIX: Spec = { needs: ['mix.exs'], flags: [], valued: { '--only': WORD } }

/** Python packages a part may install by name with pip or uv pip: the test runner and pip's own tools (one helper installed only pytest, for a backend that
 *  has no dependencies: spike 2026-11-25). Any other name is a package of the helper's choosing, from a public registry: the user OKs that. */
const KNOWN_PY = /^(?:pip|setuptools|wheel|pytest)(?:(?:===?|!=|~=|<=?|>=?)[\w.*+!-]+(?:,(?:===?|!=|~=|<=?|>=?)[\w.*+!-]+)*)?$/i

type Ctx = { root: string; dir: string }
/** A file or folder at `rel` from the part's folder: inside the checkout, with no link on the way (safefs.mjs). */
function at(c: Ctx, rel: string, kind: 'file' | 'dir'): boolean {
  const p = path.join(c.root, c.dir, rel)
  if (!plainUnder(c.root, p)) return false
  try { const st = fs.lstatSync(p); return kind === 'file' ? st.isFile() : st.isDirectory() } catch { return false }
}
const inFolder = (c: Ctx): string => c.dir === '.' ? 'the top folder' : `${c.dir}/`

/** The options and arguments of one tool's install, by its spec. Null when HQ runs it by itself, else why not. */
function bySpec(tool: string, args: string[], spec: Spec, c: Ctx): string | null {
  const pos: string[] = [], valued = spec.valued ?? {}
  const checkValue = (name: string, v: string | undefined): string | null => {
    if (v === undefined) return `${code(name)} has no value`
    if (!valued[name]!(v)) return `${code(`${name} ${v}`)} isn't a value HQ knows to be safe for ${tool}`
    if ((name === '-r' || name === '--requirement' || name === '-c' || name === '--constraint') && !at(c, v, 'file')) return `there is no file ${code(v)} in ${inFolder(c)}`
    if ((name === '-e' || name === '--editable') && !local(v, c)) return `${code(v)} isn't a Python project in ${inFolder(c)}`
    return null
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--') return `${code('--')} hands what follows to something else`
    if (!a.startsWith('-')) { pos.push(a); continue }
    if (spec.flags.includes(a)) continue
    const eq = /^(--?[\w.-]+)=(.*)$/s.exec(a)
    if (eq && eq[1]! in valued) { const why = checkValue(eq[1]!, eq[2]!); if (why) return why; continue }
    if (a in valued) { const why = checkValue(a, args[++i]); if (why) return why; continue }
    return `${tool} is given ${code(a)}, which isn't an option HQ knows to be safe (some point a tool at another registry or folder, or run a program)`
  }
  for (const m of spec.needs ?? []) if (!at(c, m, 'file')) return `${tool}'s install needs a ${m}, and there is none in ${inFolder(c)}`
  const kind = spec.args ?? 'none'
  if (kind === 'none' && pos.length) return `it installs ${code(pos[0]!)} by name, not what ${inFolder(c)} lists`
  if (kind === 'venv' && (pos.length > 1 || (pos[0] !== undefined && !relPath(pos[0])))) return `${code(pos.join(' '))} isn't a folder inside ${inFolder(c)} for a virtualenv`
  if (kind === 'files') for (const f of pos) if (!relPath(f) || !at(c, f, 'file')) return `there is no file ${code(f)} in ${inFolder(c)}`
  if (kind === 'gobuild') for (const p of pos) if (!/^\.(\/[\w.-]+)*(\/\.\.\.)?$/.test(p) || p.split('/').includes('..')) return `${code(p)} isn't a package path of this module`
  if (kind === 'pip') for (const p of pos) if (!KNOWN_PY.test(p) && !local(p, c)) return `it installs ${code(p)} by name, not what ${inFolder(c)} lists`
  return null
}
/** `.`, `./lib`, `.[dev]`: a folder of the part with a Python project in it (pyproject.toml, setup.py or setup.cfg). */
function local(v: string, c: Ctx): boolean {
  const m = LOCAL.exec(v); if (!m || !relPath(m[1]!)) return false
  return ['pyproject.toml', 'setup.py', 'setup.cfg'].some((f) => at(c, path.join(m[1]!, f), 'file'))
}

/** The options each tool's installs take with a value as the next word, so `npm --loglevel warn ci` finds `ci` as its subcommand, not `warn`. */
const VALUED: Record<string, Set<string>> = Object.fromEntries(Object.entries({ npm: [NPM], pnpm: [PNPM], yarn: [YARN], bun: [BUN], uv: [UV_SYNC, UV_VENV],
  poetry: [POETRY], pdm: [PDM], cargo: [CARGO], bundle: [BUNDLE], mix: [MIX] }).map(([t, specs]) => [t, new Set(specs.flatMap((s) => Object.keys(s.valued ?? {})))]))
/** Where a tool's subcommand is among its words: the first that is neither an option nor an option's value. -1: none. */
function subAt(words: string[], tool: string): number {
  const valued = VALUED[tool] ?? new Set<string>()
  for (let k = 0; k < words.length; k++) { if (!words[k]!.startsWith('-')) return k; if (valued.has(words[k]!)) k++ }
  return -1
}
/** pip's and Python's own names for the program: `pip`, `pip3`, `python3`, `python3.12`. */
const PIP_NAME = /^pip3?(?:\.\d+)?$/, PY_NAME = /^python3?(?:\.\d+)?$/
/** One simple command of an install line: null when it is a package manager's own install of what the folder lists, else why not. */
function oneInstall(words: Word[], c: Ctx): string | null {
  let i = 0
  for (; i < words.length && /^[A-Za-z_]\w*=/.test(words[i]!.text); i++) {
    const w = words[i]!, [name, value] = [w.text.slice(0, w.text.indexOf('=')), w.text.slice(w.text.indexOf('=') + 1)]
    if (!w.plain || !INSTALL_ENV.has(name) || !/^[\w.-]*$/.test(value)) return `it sets ${code(name)} first, which HQ doesn't run without asking`
  }
  const rest = words.slice(i); if (!rest.length) return 'it only sets a variable'
  for (const w of rest) if (!w.plain && !LOCAL.test(w.text)) return oddWhy(w)
  const [head, ...more] = rest.map((w) => w.text) as [string, ...string[]]
  // a virtualenv's own pip or python (`.venv/bin/pip`): the folder, inside the part's. Any other path is a program the folder holds, or one elsewhere
  const venv = /^(?:\.\/)?([\w.][\w./-]*)\/bin\/(pip3?(?:\.\d+)?|python3?(?:\.\d+)?)$/.exec(head)
  if (head.includes('/') && (!venv || !relPath(venv[1]!))) return `${code(head)} isn't a package manager: HQ runs a virtualenv's own pip or python by itself, nothing else by its path`
  const tool = venv ? venv[2]! : head
  const sub = subAt(more, tool), subWord = more[sub], without = (n: number): string[] => more.filter((_, k) => k < sub || k >= sub + n)
  const fromSub = (subs: Record<string, Spec>, name = tool): string | null => {
    const spec = subWord !== undefined ? subs[subWord] : undefined
    return spec ? bySpec(name, without(1), spec, c) : `${code(`${name} ${subWord ?? ''}`.trim())} isn't an install HQ knows`
  }
  if (tool === 'npm') return fromSub({ install: NPM, i: NPM, ci: NPM, 'clean-install': NPM, ic: NPM, 'install-clean': NPM })
  if (tool === 'pnpm') return fromSub({ install: PNPM, i: PNPM })
  if (tool === 'yarn') return subWord === undefined ? bySpec('yarn', more, YARN, c) : fromSub({ install: YARN })
  if (tool === 'bun') return fromSub({ install: BUN, i: BUN, ci: BUN })
  if (tool === 'uv') {
    if (subWord !== 'pip') return fromSub({ sync: UV_SYNC, venv: UV_VENV })
    const rest2 = without(1), sub2 = rest2.findIndex((a) => !a.startsWith('-')), w2 = rest2[sub2]
    const spec = w2 === 'install' ? PIP : w2 === 'sync' ? UV_PIP_SYNC : undefined
    return spec ? bySpec('uv pip', rest2.filter((_, k) => k !== sub2), spec, c) : `${code(`uv pip ${w2 ?? ''}`.trim())} isn't an install HQ knows`
  }
  if (PIP_NAME.test(tool)) return fromSub({ install: PIP }, 'pip')
  if (PY_NAME.test(tool)) { // python -m pip install …, python -m venv .venv
    if (more[0] !== '-m') return `${code([head, ...more].join(' '))} isn't an install HQ knows (HQ runs \`python -m pip install\` and \`python -m venv\` by itself)`
    const mod = more[1], after = more.slice(2), s = after.findIndex((a) => !a.startsWith('-'))
    if (mod === 'venv') return bySpec('venv', after, VENV, c)
    if (mod === 'pip' && after[s] === 'install') return bySpec('pip', after.filter((_, k) => k !== s), PIP, c)
    return `${code([head, ...more].join(' '))} isn't an install HQ knows (HQ runs \`python -m pip install\` and \`python -m venv\` by itself)`
  }
  if (tool === 'virtualenv') return bySpec('virtualenv', more, VIRTUALENV, c)
  if (tool === 'poetry') return fromSub({ install: POETRY, sync: POETRY })
  if (tool === 'pdm') return fromSub({ install: PDM, sync: PDM })
  if (tool === 'pipenv') return fromSub({ install: PIPENV, sync: PIPENV })
  if (tool === 'cargo') return fromSub({ fetch: CARGO, build: CARGO })
  if (tool === 'go') {
    if (subWord === 'mod') { const r = without(1), s = r.findIndex((a) => !a.startsWith('-'))
      return r[s] === 'download' || r[s] === 'verify' ? bySpec('go mod', r.filter((_, k) => k !== s), GO_MOD, c) : `${code(`go mod ${r[s] ?? ''}`.trim())} isn't an install HQ knows` }
    return fromSub({ build: GO_BUILD })
  }
  if (tool === 'bundle') return fromSub({ install: BUNDLE })
  if (tool === 'composer') return fromSub({ install: COMPOSER })
  if (tool === 'mix') return fromSub({ 'deps.get': MIX })
  return `${code(head)} isn't a package manager's install`
}
/** Why HQ asks the user before it runs this install of the part in `dir` of the checkout `root`, or null when it is nothing but package managers' own
 *  installs of what that folder lists (npm ci, uv sync, poetry install, a .venv then pip install -r a file of the folder's, go mod download, cargo fetch…),
 *  joined with `&&`. */
export function installWhy(install: string, root: string, dir: string): string | null {
  const { cmds, ops } = shellLine(install)
  const op = opWhy(ops); if (op) return op
  if (!cmds.length) return 'it runs nothing'
  for (const words of cmds) { const why = oneInstall(words.filter(merged), { root, dir }); if (why) return why }
  return null
}

// ---- test commands ----

/** Programs that run no tests: a test command made of them passes whatever happens, changes the shell, or runs whatever it is handed. */
const NO_TESTS = new Set(['true', 'false', ':', 'echo', 'printf', 'exit', 'return', 'test', '[', '[[', 'yes', 'sleep', 'cat', 'tee', 'eval', 'source', '.',
  'export', 'set', 'unset', 'alias', 'cd', 'pushd', 'popd', 'exec', 'env', 'command', 'builtin', 'xargs', 'nohup', 'time', 'timeout', '!', '{', '}', 'then',
  'do', 'done', 'else', 'elif', 'fi', 'if', 'while', 'until', 'for', 'case', 'esac', 'function', 'trap', 'wait', 'kill', 'read', 'awk', 'gawk', 'sed', 'tr',
  'touch', 'mkdir', 'rm', 'cp', 'mv', 'ln', 'chmod', 'curl', 'wget', 'nc', 'ssh', 'scp', 'git', 'open', 'osascript', 'sudo'])
/** Variables a test command may not set: they change which program runs, or run code of their own as a shell starts. */
const TEST_ENV_BAD = /^(?:PATH|BASH_ENV|ENV|IFS|SHELLOPTS|PS4|LD_\w+|DYLD_\w+)$/
/** Interpreters, and the options with which they run code given on the command line instead of a file. */
const INLINE: [RegExp, RegExp][] = [
  [/^(?:sh|bash|zsh|dash|ksh|fish)$/, /^-[A-Za-z]*c[A-Za-z]*$|^--command$/],
  [/^(?:node|nodejs|bun|deno)$/, /^(?:-e|--eval|-p|--print)(?:=.*)?$/],
  [/^(?:python|pypy)[\d.]*$/, /^-[A-Za-z]*c$/],
  [/^(?:perl|ruby)$/, /^-[A-Za-z]*[eE]$/],
  [/^php$/, /^-r$/],
]
/** Why HQ asks the user before it runs this test command by itself, or null when it is a plain run of a program (or several, with `&&`): every word as
 *  typed, no `;`, `||` or pipe that hides a failure, no `cd` (the part's folder says where), no program that passes whatever happens, no inline code. */
export function testWhy(test: string): string | null {
  const { cmds, ops } = shellLine(test)
  const op = opWhy(ops); if (op) return op
  if (!cmds.length) return 'it runs nothing'
  for (const words0 of cmds) {
    const words = words0.filter(merged); let i = 0
    for (; i < words.length && /^[A-Za-z_]\w*=/.test(words[i]!.text); i++) {
      const name = words[i]!.text.slice(0, words[i]!.text.indexOf('='))
      if (!words[i]!.plain) return oddWhy(words[i]!)
      if (TEST_ENV_BAD.test(name)) return `it sets ${code(name)} first, which changes what runs`
    }
    const rest = words.slice(i); if (!rest.length) return 'it only sets a variable'
    for (const w of rest) if (!w.plain) return oddWhy(w)
    const head = rest[0]!.text, base = path.basename(head)
    if (path.isAbsolute(head)) return `it runs ${code(head)} by its full path`
    if (base === 'deno' && rest[1]?.text === 'eval') return `it runs code written into the command (${code('deno eval')}), not the project's tests`
    if (NO_TESTS.has(base)) return base === 'cd' ? 'it changes folder (`cd`): the part\'s dir says where its tests run' : `${code(base)} runs no tests`
    for (let k = 0; k < rest.length; k++) { // an interpreter anywhere in it (`uv run python -c …`), and the options it is given before its script or module
      const name = path.basename(rest[k]!.text), inline = INLINE.find(([n]) => n.test(name))?.[1]; if (!inline) continue
      for (let m = k + 1; m < rest.length && rest[m]!.text.startsWith('-') && rest[m]!.text !== '-m'; m++) {
        if (inline.test(rest[m]!.text)) return `it runs code written into the command (${code(`${name} ${rest[m]!.text}`)}), not the project's tests`
      }
    }
  }
  return null
}

// ---- a repair's test command (Bug 500) ----

/** HQ's own way of writing a command for a project split into folders (teststepsstore.ts chain): `(cd "web" && npm test) && …`. */
const GROUP = /\(cd ("[^"\\$`]+"|'[^'\\$`]+'|[\w./-]+) && ([^()]+)\)/g
/** Bug 500: testWhy for a whole test command, as a repair proposes one: also the shape HQ writes itself, each folder's part `(cd "dir" && test)` joined
 *  with `&&`, when each folder is one inside the project. Any other `cd` or bracket is judged by testWhy. */
export function cmdWhy(cmd: string): string | null {
  let bad: string | null = null
  const flat = cmd.replace(GROUP, (whole, d: string, test: string) => {
    const dir = /^["']/.test(d) ? d.slice(1, -1) : d
    if (relPath(dir) && dir !== '.') return test
    bad ??= `it changes folder to ${code(dir)}, which isn't a folder inside the project`; return whole
  })
  return bad ?? testWhy(flat)
}
/** Bug 500: below this share of the tests the command it replaces ran, a repair's command goes to the user, whatever it says it leaves out. An honest
 *  repair leaves out what can't run in HQ's sandbox (tests that need the internet or Docker), rarely most of the suite. */
export const MIN_SHARE = 0.5
/** A repair's test command after HQ's own run of it passed. `counts`: what that run counted (`parts`: each part's, when HQ ran it part by part);
 *  `leftNothing`: the repair says it leaves nothing out; `before`: what the command it replaces counted the last time a ticket merged with it (null:
 *  HQ has no such count). */
export type Proposal = { cmd: string; counts: Counts | null; parts?: { cmd: string; counts: Counts | null }[]; leftNothing: boolean; before: Counts | null }
/** Bug 500: what HQ does with a repair's test command that passed in its sandbox. `refuse`: it ran no tests, which no mode takes. `ask`: the user decides,
 *  even on auto, because HQ can't tell it runs the project's tests: it isn't a plain run of a program (cmdWhy), HQ couldn't count the tests it ran, or it
 *  runs fewer than the command it replaces while saying it leaves nothing out, or under MIN_SHARE of them. null: auto mode takes it by itself. */
export function proposalWhy(p: Proposal): { refuse: string } | { ask: string } | null {
  const none = (p.parts ?? []).find((x) => x.counts && ranCount(x.counts) === 0)
  if (none) return { refuse: `${code(none.cmd)} ran no tests (HQ counted 0 in its output)` }
  if (p.counts && ranCount(p.counts) === 0) return { refuse: 'it ran no tests (HQ counted 0 in its output)' }
  const why = cmdWhy(p.cmd); if (why) return { ask: `it isn't a plain run of the tests: ${why}` }
  if (!p.counts) return { ask: 'HQ couldn\'t read from its output how many tests it ran, so it can\'t tell that it ran any' }
  const now = ranCount(p.counts), was = p.before ? ranCount(p.before) : 0
  if (was && now < was * MIN_SHARE) return { ask: `it runs under half the tests of the command it replaces (${was} before, ${now} now)` }
  if (was && now < was && p.leftNothing) return { ask: `it runs fewer tests than the command it replaces (${was} before, ${now} now), though it says it leaves nothing out` }
  return null
}

// ---- parts ----

/** The commands of these parts that wait for the user's OK: each install (not with `installsOnly`: a run of the user's own command uses only the parts'
 *  installs) and test command that HQ doesn't run by itself and the user hasn't OK'd word for word. `root`: the checkout the parts run in. */
export function partAsks(parts: OkPart[], root: string, o: { installsOnly?: boolean } = {}): Ask[] {
  return parts.flatMap((p): Ask[] => {
    const ok = new Set(p.ok ?? []), out: Ask[] = []
    const iw = p.install && !ok.has(p.install) ? installWhy(p.install, root, p.dir) : null
    if (iw) out.push({ dir: p.dir, what: 'install', cmd: p.install!, why: iw })
    const tw = !o.installsOnly && !ok.has(p.test) ? testWhy(p.test) : null
    if (tw) out.push({ dir: p.dir, what: 'test', cmd: p.test, why: tw })
    return out
  })
}
/** An ask in a line: what runs where, and why HQ asks. */
export const askWords = (a: Ask): string => `${a.what === 'install' ? 'the install' : 'the test command'} ${code(a.cmd)} in ${a.dir === '.' ? 'the top folder' : `${a.dir}/`}: ${a.why}`
/** Why one of HQ's test runs didn't run the project's test steps: they hold commands the user hasn't OK'd. In words for the user (auto's red bar, a check). */
export const heldWords = (asks: Ask[]): string => `the project's test steps hold ${asks.length === 1 ? 'a command' : 'commands'} HQ runs only once you OK `
  + `${asks.length === 1 ? 'it' : 'them'} in the Auto box: ${asks.map(askWords).join('; ')}`
