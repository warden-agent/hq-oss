// Bug 496: what the published package would hold, checked. `node scripts/pack-check.mjs` runs the package's own prepack (the page and the backend
// built, npm-shrinkwrap.json written), asks npm what a pack would put in the tarball (`npm pack --dry-run --json`, offline, nothing written), runs
// the postpack, and fails when the tarball:
//   holds what is not meant to ship: anything outside the package's shape (SHAPE), a test (*.test.*, e2e/, testdata/ captures), CLAUDE.md, docs/,
//     .github/, a dev script, TypeScript source (Node won't run it under node_modules), a path in someone's home folder, or one of the words in
//     PRIVATE (the owner's names and the bot account's, kept as hashes so the tree that goes public doesn't spell them out);
//   lacks what HQ needs to run: the command (package.json "bin"), the install step's script, the built backend (every source file and plain-Node
//     script of backend/src, every file its code imports by a relative path), the role prompts, the mod, the built page and what it loads, the
//     shrinkwrap, and a "dependencies" entry for every package the backend imports.
// `--list` prints the tarball's files as well.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { runDirectly } from './run-directly.mjs'
import { withoutComments } from './tmux-socket.mjs'

const root = path.resolve(import.meta.dirname, '..')

/** Where every shipped file may be: folders (ending in /) and single files. npm adds package.json, README.md and LICENSE itself. */
export const SHAPE = ['bin/', 'backend/dist/', 'backend/roles/', 'plugin/', 'frontend/dist/', 'scripts/fix-pty-helper.mjs', 'npm-shrinkwrap.json',
  'package.json', 'README.md', 'LICENSE']
/** sha256 of lower-case words that must never ship: the owner's first and last name, and the bot account's name (each part, as split by `words`). */
export const PRIVATE = new Set(['c3de210a2a5765086c81a424cb99e2d518bca2b481bed099ac5222c5bd7671a0',
  '719a5441dcd8fbb876eecb8085487387012ca5fe686a251c6917cc98894f55b2', '8bdb247a2a76e166450e193f185f0deeceedee6550589de2cd964e7ce36c9de6'])
export const hash = (w) => createHash('sha256').update(w).digest('hex')
/** The words of a text as PRIVATE is checked: runs of letters and digits, lower case. */
export const words = (text) => new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
/** A path inside someone's home folder: /Users/<name>/ or /home/<name>/ (a pattern that matches such paths, written as a regex, doesn't count). */
const HOME_PATH = /\/(?:Users|home)\/[^/\s'"`)\\,*[\]{}]+\//

/** What may not ship, by path: a reason, or null. */
export function pathProblem(f) {
  if (!SHAPE.some((s) => (s.endsWith('/') ? f.startsWith(s) : f === s))) return 'is outside the package\'s shape (SHAPE in scripts/pack-check.mjs)'
  if (/(^|\/)CLAUDE\.md$/i.test(f)) return 'is the local-only rules file'
  if (/\.test\.[a-z]+$/.test(f) || /(^|\/)(e2e|testdata|__tests__)\//.test(f)) return 'is a test or a test\'s capture'
  if (/(^|\/)(docs|\.github)\//.test(f)) return 'is the project\'s own notes or CI'
  if (/\.(ts|tsx|mts|cts)$/.test(f) && !/\.d\.[mc]?ts$/.test(f)) return 'is TypeScript source, which Node won\'t run under node_modules'
  return null
}
/** What may not ship, by content: reasons. `own`: the package's own npm name, and in package.json its repository's URL, which may hold such a word (the
 *  scope is the owner's npm account; npm refuses a package with provenance unless that URL is the repository that built it, the bot's). Only those exact
 *  strings are let through, the word anywhere else still fails. */
export function textProblems(text, own = []) {
  const out = [], home = HOME_PATH.exec(text)
  if (home) out.push(`names a path in a home folder (${home[0]})`)
  let rest = text; for (const o of [own].flat()) if (o) rest = rest.split(o).join(' ')
  for (const w of words(rest)) if (PRIVATE.has(hash(w))) out.push(`holds a private name (a word whose hash is in PRIVATE: "${w.slice(0, 2)}…")`)
  return out
}
/** Packages a JS file imports by name (static, dynamic, or createRequire's resolve), Node's own left out. */
export function bareImports(text) {
  const code = withoutComments(text), out = new Set()
  // `.resolve(`: createRequire's, never Promise.resolve('a word')
  for (const m of code.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|(?<!\bPromise)\.resolve\(\s*)(['"])([^'"\s]+)\1/g)) {
    const spec = m[2]; if (/^(\.|\/|node:)/.test(spec) || builtinModules.includes(spec)) continue
    out.add(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0])
  }
  return out
}
/** Relative imports of a JS file, as written. */
export const relativeImports = (text) => [...withoutComments(text).matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"\s]+)\1/g)].map((m) => m[2])

const sorted = (o) => JSON.stringify(Object.entries(o ?? {}).sort(([a], [b]) => a.localeCompare(b)))
/** Every problem with a would-be tarball. `files`: its paths; `read(f)`: a file's text; `need`: paths it must hold; `pkg`, `shrinkwrap`: parsed. */
export function packProblems({ files, read, need, pkg, shrinkwrap }) {
  const have = new Set(files), out = []
  for (const f of files) { const p = pathProblem(f); if (p) out.push(`${f} ${p}`) }
  const repoUrl = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url, own = (f) => f === 'package.json' ? [pkg.name, repoUrl] : [pkg.name]
  for (const f of files) if (/\.(m?js|cjs|json|md|html|css|svg|txt)$/.test(f)) for (const p of textProblems(read(f) ?? '', own(f))) out.push(`${f} ${p}`)
  for (const f of need) if (!have.has(f)) out.push(`${f} is missing: HQ needs it to run`)
  const bin = typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin ?? {})
  if (!bin.length) out.push('package.json has no "bin": nothing to start HQ with')
  for (const b of bin) if (!have.has(path.normalize(b))) out.push(`${b} (package.json "bin") is missing`)
  for (const s of ['preinstall', 'install', 'postinstall']) {
    for (const m of (pkg.scripts?.[s] ?? '').matchAll(/\bnode\s+(\S+)/g)) if (!have.has(path.normalize(m[1]))) out.push(`${m[1]} (the "${s}" script) is missing`)
  }
  const deps = new Set(Object.keys(pkg.dependencies ?? {}))
  for (const f of files) {
    if (!/^(backend\/dist|bin)\/.*\.m?js$/.test(f)) continue
    const text = read(f) ?? ''
    for (const d of bareImports(text)) if (!deps.has(d)) out.push(`${f} imports ${d}, which package.json "dependencies" doesn't list`)
    for (const r of relativeImports(text)) { const to = path.posix.normalize(path.posix.join(path.posix.dirname(f), r)); if (!have.has(to)) out.push(`${f} imports ${r}, which isn't in the package`) }
  }
  if (!shrinkwrap) out.push('npm-shrinkwrap.json is missing: the install would not get the tested versions')
  else if (sorted(shrinkwrap.packages?.['']?.dependencies) !== sorted(pkg.dependencies)) out.push('npm-shrinkwrap.json is not for these dependencies')
  return out
}

/** What the package must hold, from the checkout: the built form of each source file and script in backend/src, the role prompts, the mod, the page. */
export function needed(page) {
  const tracked = (dir) => execFileSync('git', ['ls-files', dir], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean)
  const src = tracked('backend/src').filter((f) => /^backend\/src\/[^/]+\.(ts|mjs)$/.test(f) && !/\.test\.|\.d\.mts$/.test(f))
  const assets = [...(page ?? '').matchAll(/(?:src|href)="\/([^"]+)"/g)].map((m) => `frontend/dist/${m[1]}`)
  return [...src.map((f) => f.replace('backend/src/', 'backend/dist/').replace(/\.ts$/, '.js')), ...tracked('backend/roles'), ...tracked('plugin'),
    'frontend/dist/index.html', ...assets]
}

if (runDirectly(import.meta)) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const npm = (args, opts = {}) => execFileSync('npm', [...args, '--offline'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20, ...opts })
  const sw = path.join(root, 'npm-shrinkwrap.json')
  let listed, shrinkwrap = null
  try { // the package's own prepack and postpack, as a real pack runs them; their output on stderr, so npm's JSON stays readable
    npm(['run', 'prepack'], { stdio: ['ignore', process.stderr, 'inherit'] })
    listed = JSON.parse(npm(['pack', '--dry-run', '--json', '--ignore-scripts'], { stdio: ['ignore', 'pipe', 'inherit'] }))[0]
    if (fs.existsSync(sw)) shrinkwrap = JSON.parse(fs.readFileSync(sw, 'utf8'))
  } finally { npm(['run', 'postpack'], { stdio: ['ignore', process.stderr, 'inherit'] }) }
  const files = listed.files.map((f) => f.path).sort(), read = (f) => { try { return fs.readFileSync(path.join(root, f), 'utf8') } catch { return null } }
  if (process.argv.includes('--list')) console.log(files.join('\n'))
  const problems = packProblems({ files, read, need: needed(read('frontend/dist/index.html')), pkg, shrinkwrap })
  console.log(`${listed.name}@${listed.version}: ${files.length} files, ${(listed.size / 1e6).toFixed(1)} MB packed, ${(listed.unpackedSize / 1e6).toFixed(1)} MB unpacked`)
  if (problems.length) { console.error(`\n${problems.join('\n')}`); process.exit(1) }
}
