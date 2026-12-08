// Bug 564: an engineer's sandbox rules for the protected files a project can have in any folder (CLAUDE.md files, Claude Code plugins), folder by
// folder, so that they cover the project's own folders and not the packages installed into it. With one `**/CLAUDE.md` rule the sandbox refused a
// package's CLAUDE.md inside node_modules, and npm only warned (real 2.1.322 on a Mac, 2026-12-04: "npm warn tar TAR_ENTRY_ERROR EPERM …
// node_modules/<pkg>/CLAUDE.md", exit 0, the file left out).
// Claude Code's rules can't say "except under node_modules": a deny rule always wins over an allow rule, for writes and Edit rules alike, and its
// globs have `*`, `**`, `?` and `[…]` only, so no pattern means "a path with no node_modules part". So the rules name the project's folders instead,
// from git's list of the worktree when the session starts:
//   - the top, each folder that holds a package file (package.json, pyproject.toml, …) or a package folder, and the folders above those: the file in
//     the folder itself (`CLAUDE.md`, `[w]eb/CLAUDE.md`). Packages are installed into these folders, so no rule may cover what is below them;
//   - every other folder right inside one of those: that folder and everything below it, new folders too (`[s]rc/**/CLAUDE.md`);
//   - package folders (node_modules, .venv, vendor, …), anywhere, get nothing.
// The Edit rules stay the bare names (roles.ts shutRules): Claude Code matches them like .gitignore lines, at any depth, for its Write and Edit tools,
// and makes a sandbox rule of them for the top only (real 2.1.322: the Write tool refused node_modules/<pkg>/CLAUDE.md and a new newdir/CLAUDE.md,
// while npm installed the package's). What the sandbox leaves to HQ's push and merge check (protectedpaths.ts, unchanged, which holds in the end anyway:
// git can commit a file without writing it): a folder made by Bash during the session right inside the top or a package's folder (`newdir/CLAUDE.md`),
// until the engineer's next start, and a folder moved in whole (`mv $TMPDIR/x src/x`), as before.
// One character of the first folder name is a one-character set (`[s]rc`): Claude Code shuts the folder a sandbox rule starts from (the part before
// its first wildcard) and every folder above it against being made, renamed or removed (real 2.1.322: with `src/**/CLAUDE.md` `mv src lib` and
// `rm -rf olddocs` were refused), and `[s]rc/**` starts from the worktree, which it shuts already. (An Edit rule's one-character set is read as the
// character itself, so this works only here.) Anything HQ can't put into a rule plainly (a wildcard or a bracket in a folder name a rule names, a list
// too long, no git list) gives back null: the caller then keeps the rule for every depth, as before.
// `existing`: each such file (or plugin folder) the project has now, below the top, is named by its own path too, as the top's are, on both systems.
//   - Linux's sandbox may skip a glob for writes (2.1.322 logs "Skipping glob write pattern on Linux"); a path that exists is mounted read-only there.
//   - Bug 588: a rule checks a folder's rename, not what is in it: with the globs alone, `mv sub $TMPDIR/x`, a write to x/CLAUDE.md and a move back
//     changed sub/CLAUDE.md (real 2.1.322 on a Mac, 2026-12-08). Claude Code shuts a rule's own path and every folder above it against being renamed
//     or removed, so a path here keeps the folders that hold the file in place (a Mac: `mv sub x` "Operation not permitted"; Linux: the file is
//     mounted read-only, and each folder above it inside the worktree is a mount point of its own, which can't be renamed: "Device or resource busy",
//     Docker 2026-12-08; its files stay writable). Renaming such a folder would change a protected file anyway, which HQ's
//     push/merge check refuses; other folders still move freely. A folder with no such file in it can still be moved out and back with a new one in it
//     (as a folder moved in whole can), which only that check catches.
import { gitExecSync } from './gitsafe.ts'

/** Folders packages are installed into (any depth, any case: a Mac's disk finds `Node_Modules` for `node_modules`). Never the project's own files. */
export const PACKAGE_FOLDERS = new Set(['node_modules', 'bower_components', 'jspm_packages', '.yarn', '.pnpm-store', '.venv', 'venv', 'site-packages',
  '__pypackages__', '.tox', '.nox', 'vendor', 'pods'])
/** Files that make a folder one that packages are installed into (npm, Yarn, pnpm, Bun, Deno, pip, uv, Poetry, Pipenv, Composer, Bundler, Go, CocoaPods). */
const MANIFEST = /^(?:package\.json|deno\.jsonc?|bower\.json|pyproject\.toml|setup\.py|setup\.cfg|requirements[\w.-]*\.txt|pipfile|tox\.ini|noxfile\.py|composer\.json|gemfile|go\.mod|podfile)$/i
/** Folder names that go into a rule as they are: no wildcard, bracket, backslash, parenthesis or brace, no control character, no space at either end. */
const PLAIN = /^(?! )[\p{L}\p{N}\p{M} ._@+=,~'&%$-]+(?<! )$/u
/** At most this many rules (each folder gives one per name): beyond it, the rule for every depth. */
export const MAX_RULES = 400

/** `a/b/c` with one character of `a` as a one-character set (`[a]/b/c`), or null when `a` has none HQ can write so, or a name in it can't go into a
 *  rule as it is (only the folders a rule names: `app/[slug]/` deep in a folder's `**` is fine). */
const fromTop = (dir: string): string | null => {
  if (!dir.split('/').every((p) => PLAIN.test(p))) return null
  const cut = dir.indexOf('/'), first = cut < 0 ? dir : dir.slice(0, cut), i = first.search(/[A-Za-z0-9_.@]/)
  return i < 0 ? null : `${first.slice(0, i)}[${first[i]}]${first.slice(i + 1)}${cut < 0 ? '' : dir.slice(cut)}`
}

/** The sandbox's rules, relative to the worktree, for files (or folders) named `names` in the project's own folders, from `listing`: the worktree's
 *  files and folders as `git ls-files` gives them (`/`-separated, a folder with a `/` at its end). null: keep the rule for every depth. */
export function folderRules(listing: string[], names: string[], existing = false): string[] | null {
  const dirs = new Set<string>(), open = new Set<string>([''])
  const opens = (parts: string[]) => { for (let i = 1; i <= parts.length; i++) open.add(parts.slice(0, i).join('/')) }
  for (const entry of listing) {
    const parts = entry.split('/').filter(Boolean); if (!parts.length) continue
    const pkg = parts.findIndex((p) => PACKAGE_FOLDERS.has(p.toLowerCase()))
    if (pkg >= 0) { opens(parts.slice(0, pkg)); continue } // what is in it is never looked at; the folder it is in takes packages
    const own = entry.endsWith('/') ? parts : parts.slice(0, -1)
    for (let i = 1; i <= own.length; i++) dirs.add(own.slice(0, i).join('/'))
    if (!entry.endsWith('/') && MANIFEST.test(parts.at(-1)!)) opens(own)
  }
  const rules = [...names] // the top, by its own path
  for (const d of [...open].filter(Boolean).sort()) {
    const at = fromTop(d); if (at === null) return null
    rules.push(...names.map((n) => `${at}/${n}`))
  }
  for (const d of [...dirs].sort()) {
    if (open.has(d) || !open.has(d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '')) continue
    const at = fromTop(d); if (at === null) return null
    rules.push(...names.map((n) => `${at}/**/${n}`))
  }
  if (existing) rules.push(...heldFiles(listing, names)) // each such file the project has now, below the top, by its own path (above)
  return rules.length > MAX_RULES ? null : rules
}

/** Each file (or folder) named `names` the project has now below its top, by its path (the part up to that name), from `listing` as for
 *  folderRules; never one in a package folder. A sandbox rule for each keeps the folders that hold it from being renamed or removed (Bug 588). */
export function heldFiles(listing: string[], names: string[]): string[] {
  const lower = names.map((n) => n.toLowerCase()), held = new Set<string>()
  for (const entry of listing) {
    const parts = entry.split('/').filter(Boolean)
    if (parts.some((p) => PACKAGE_FOLDERS.has(p.toLowerCase()))) continue
    const named = parts.findIndex((p) => lower.includes(p.toLowerCase()))
    if (named > 0) held.add(parts.slice(0, named + 1).join('/'))
  }
  return [...held].sort()
}

/** The worktree's files and folders, for folderRules: what git tracks there, and every other file or folder in it (a folder git doesn't track at all
 *  comes as one entry; ignored ones too, so the project's own .gitignore can't take a folder out of the rules). null when git can't say. */
export function worktreeListing(wt: string): string[] | null {
  try {
    const out = gitExecSync(['ls-files', '-z', '--cached', '--others', '--directory'], { cwd: wt, timeout: 15_000, maxBuffer: 64 << 20 })
    return out.split('\0').filter(Boolean)
  } catch { return null }
}
