// Bug 496: what `npm pack` (and a publish) runs first, as the root package's prepack: builds what the published package runs, which a checkout
// runs from source. `node scripts/pack-build.mjs`: the page into frontend/dist, the backend into backend/dist (plain JS: Node won't strip types
// under node_modules), and npm-shrinkwrap.json (the lockfile's versions for the package's own dependencies: npm leaves package-lock.json out of a
// package). `--clean` (the postpack) removes the shrinkwrap again: in a checkout npm would install from it instead of package-lock.json.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const root = path.resolve(import.meta.dirname, '..'), SHRINKWRAP = path.join(root, 'npm-shrinkwrap.json')

/** The lockfile cut down to the root package and what its `dependencies` need, through every level (optional and peer ones included), as npm
 *  laid them out: no workspace, no dev tool, nothing only the page's build or the tests use. */
export function shrinkwrap(lock) {
  const all = lock.packages ?? {}, rootPkg = all[''] ?? {}, kept = new Map()
  /** Where Node finds `name` from the package at `loc`: its own node_modules, then each one above it (npm's layout in the lockfile's keys). */
  const find = (loc, name) => {
    for (let at = loc; ; at = at.lastIndexOf('node_modules/') > 0 ? at.slice(0, at.lastIndexOf('node_modules/') - 1) : '') {
      const key = `${at ? `${at}/` : ''}node_modules/${name}`
      if (all[key] && !all[key].link) return key
      if (!at) return null
    }
  }
  const needs = (p) => [...Object.keys(p.dependencies ?? {}), ...Object.keys(p.optionalDependencies ?? {}),
    ...Object.keys(p.peerDependencies ?? {}).filter((n) => !p.peerDependenciesMeta?.[n]?.optional)]
  const todo = needs(rootPkg).map((n) => ['', n]), missing = []
  while (todo.length) {
    const [from, name] = todo.pop(), key = find(from, name)
    if (!key) { if (!(all[from]?.optionalDependencies ?? {})[name]) missing.push(`${name} (from ${from || 'the root'})`); continue }
    if (kept.has(key)) continue
    kept.set(key, all[key]); for (const n of needs(all[key])) todo.push([key, n])
  }
  if (missing.length) throw new Error(`package-lock.json has no entry for ${missing.join(', ')}: run npm install`)
  const dev = [...kept].filter(([, p]) => p.dev).map(([k]) => k)
  if (dev.length) throw new Error(`package-lock.json marks as dev-only what the package needs to run: ${dev.join(', ')}`)
  const { workspaces: _w, devDependencies: _d, ...top } = rootPkg
  const packages = { '': top }; for (const k of [...kept.keys()].sort()) packages[k] = kept.get(k)
  return { name: lock.name, version: lock.version, lockfileVersion: lock.lockfileVersion, requires: true, packages }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === import.meta.filename) { // run, not imported (by its real path: a temp folder can be a link)
  if (process.argv[2] === '--clean') { fs.rmSync(SHRINKWRAP, { force: true }); process.exit(0) }
  const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, stdio: ['ignore', 'inherit', 'inherit'] })
  run('npm', ['run', 'build'], path.join(root, 'frontend')) // by its folder, not its workspace name
  const backend = path.join(root, 'backend'), dist = path.join(backend, 'dist')
  fs.rmSync(dist, { recursive: true, force: true }) // nothing left from an older build, a deleted file or a test
  run(process.execPath, [createRequire(path.join(backend, 'noop.js')).resolve('typescript/bin/tsc'), '-p', 'tsconfig.build.json'], backend)
  // the plain-Node scripts HQ starts by path (hooks, the MCP relay, the sandboxed runners) sit beside the code that names them, as in src/
  for (const f of fs.readdirSync(path.join(backend, 'src'))) if (f.endsWith('.mjs') && !/\.test\./.test(f)) fs.copyFileSync(path.join(backend, 'src', f), path.join(dist, f))
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'))
  fs.writeFileSync(SHRINKWRAP, `${JSON.stringify(shrinkwrap(lock), null, 2)}\n`)
}
