// Bug 487: files in a project that steer or run code on the user's machine or in their CI, outside any sandbox, by themselves: Claude Code's
// settings, hooks and plugins, its MCP servers, git hooks, CI workflows and the CLAUDE.md instructions every agent reads. Engineers can't
// write them (roles.ts: Edit deny rules and the sandbox's denyWrite), but git can put them in a commit without writing them to disk, so HQ also
// refuses to push or merge a branch whose changes touch them (open_pr, Make PR, the user's Merge, auto mode's merge), unless the user allowed that
// kind of file for the ticket (tickets.edit_overrides, set only from HQ's page). One table, read by both, and by the page. No I/O here (the page imports
// it): git and the notices are in protectedpaths.ts.

export type ProtectedKind = {
  /** The ticket's edit_overrides entry that allows it (the first two are the names HQ has always used). */
  allowAs: string
  /** In the user's words, for the page and the notices. */
  name: string
  /** What it does on the user's machine, said when HQ refuses. */
  why: string
  /** Does this changed path (from the repo's root, `/`-separated) fall under it. Case doesn't matter: a Mac's disk finds `.Claude/` for `.claude/`. */
  has: (parts: string[]) => boolean
  /** Engineers' permission rules (`Edit(<rule>)`, relative to the worktree) and sandbox paths (`<worktree>/<path>`): a literal path for Linux, whose
   *  sandbox doesn't apply glob patterns to files that don't exist yet, and a glob for the same files deeper down (macOS). */
  edit: string[]; write: string[]
  /** Bug 564: names it has in any folder (a file, or a folder when `edit` ends in `/**`). With the worktree's list of folders, an engineer's rules name
   *  the project's own folders instead of `edit`/`write`'s every-depth ones (projectfolders.ts), so installed packages may ship them. */
  anyDepth?: string[]
}
const low = (s: string) => s.toLowerCase()
const anyPart = (name: string) => (parts: string[]) => parts.slice(0, -1).some((p) => low(p) === name)
const fileNamed = (...names: string[]) => (parts: string[]) => names.includes(low(parts.at(-1) ?? ''))

export const PROTECTED: ProtectedKind[] = [
  { allowAs: '.claude/**', name: 'Claude Code settings (.claude/)', why: "Claude Code runs the hooks and commands in them on the user's machine, outside any sandbox",
    has: anyPart('.claude'), edit: ['.claude/**'], write: ['.claude'] }, // engineers: the root only (packages can ship a .claude/ folder: pip would fail on it)
  { allowAs: '**/.claude-plugin/**', name: 'Claude Code plugins (.claude-plugin/)', why: 'a plugin can run hooks and servers on the user\'s machine',
    has: anyPart('.claude-plugin'), edit: ['**/.claude-plugin/**'], write: ['.claude-plugin', '**/.claude-plugin/**'], anyDepth: ['.claude-plugin'] },
  { allowAs: '.mcp.json', name: 'MCP server lists (.mcp.json)', why: "Claude Code starts the servers it lists on the user's machine",
    has: fileNamed('.mcp.json'), edit: ['.mcp.json'], write: ['.mcp.json'] }, // Claude Code keeps every .mcp.json from its sandbox's writes itself
  { allowAs: '.githooks/**', name: 'git hooks (.githooks/)', why: 'git runs them on the user\'s machine as they commit',
    has: (p) => p.length > 1 && low(p[0]!) === '.githooks', edit: ['.githooks/**'], write: ['.githooks'] },
  { allowAs: '.github/workflows/**', name: 'CI workflows (.github/workflows/)', why: "GitHub runs them with the repo's secrets as soon as the branch is pushed",
    has: (p) => p.length > 2 && low(p[0]!) === '.github' && low(p[1]!) === 'workflows', edit: ['.github/workflows/**'], write: ['.github/workflows'] },
  { allowAs: 'CLAUDE.md', name: 'CLAUDE.md files', why: 'every Claude Code session in the project, HQ\'s agents too, follows what they say',
    has: fileNamed('claude.md', 'claude.local.md'), edit: ['**/CLAUDE.md', '**/CLAUDE.local.md'],
    write: ['CLAUDE.md', 'CLAUDE.local.md', '**/CLAUDE.md', '**/CLAUDE.local.md'], anyDepth: ['CLAUDE.md', 'CLAUDE.local.md'] },
]
/** Bug 563: the folders above a protected one that a project may not have yet (`.github`, above `.github/workflows`). Claude Code's sandbox refuses to
 *  create any folder above a path it shuts (real 2.1.322 on a Mac: `mkdir .github` "Operation not permitted" when the project had none; its Linux sandbox
 *  puts a stand-in at the first missing part of the path), so an engineer couldn't add `.github/dependabot.yml` or an issue template. HQ makes them in
 *  the worktree before the agent starts (roles.ts makeProtectedParents): an empty folder, which git doesn't see. The protected folder itself stays shut. */
export const protectedParents = (kinds: ProtectedKind[]): string[] =>
  [...new Set(kinds.flatMap((k) => k.write).filter((w) => !/[*?[\]{}]/.test(w) && w.includes('/')).map((w) => w.slice(0, w.lastIndexOf('/'))))]
/** `.git` inside a repo's files can't be committed (git refuses the name), so it is no kind the user can allow: engineers' rule stays as it always was. */
export const GIT_DIR_RULE = 'Edit(.git/**)'

/** The kinds a ticket's edit_overrides allow (entries HQ doesn't know are ignored). */
export const allowedKinds = (overrides: string | string[] | null | undefined): Set<string> => {
  let list: unknown = overrides ?? []
  if (typeof list === 'string') try { list = JSON.parse(list) } catch { list = [] }
  if (!Array.isArray(list)) return new Set()
  return new Set(list.filter((x): x is string => typeof x === 'string' && PROTECTED.some((k) => k.allowAs === x)))
}
/** The kinds an engineer of this ticket may not write. */
export const shutKinds = (overrides: string[] | undefined): ProtectedKind[] => { const ok = allowedKinds(overrides); return PROTECTED.filter((k) => !ok.has(k.allowAs)) }

export type Touched = { file: string; kind: ProtectedKind }
/** Which of these changed files are protected and not allowed. A file under two kinds (.claude/CLAUDE.md) needs both allowed; it counts once. */
export function notAllowed(files: string[], overrides: string | string[] | null | undefined): Touched[] {
  const ok = allowedKinds(overrides), out: Touched[] = []
  for (const file of files) {
    const parts = file.split('/').filter(Boolean)
    const kind = PROTECTED.find((k) => !ok.has(k.allowAs) && k.has(parts)); if (kind) out.push({ file, kind })
  }
  return out
}

/** Why HQ won't push or merge it: the files, then what each kind does, in plain words. `files` at most 5 by name. */
export function touchedWords(touched: Touched[]): string {
  const names = touched.slice(0, 5).map((x) => x.file).join(', ') + (touched.length > 5 ? ` and ${touched.length - 5} more` : '')
  const kinds = [...new Set(touched.map((x) => x.kind))]
  return `${names} (${kinds.map((k) => `${k.name}: ${k.why}`).join('; ')})`
}

/** The kinds a notice's words name (the page's Allow buttons). */
export const kindsNamed = (detail: string): ProtectedKind[] => PROTECTED.filter((k) => detail.includes(k.name))
