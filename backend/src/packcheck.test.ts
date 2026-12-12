// Bug 496: scripts/pack-check.mjs (what the published package may and must hold) and scripts/pack-build.mjs's shrinkwrap (the lockfile cut down to
// what the package runs). The real tarball is checked by running pack-check itself (CI's check job); these are its rules, both ways.
import { test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error a plain script, no types
import { PRIVATE, bareImports, hash, needed, packProblems, pathProblem, relativeImports, textProblems } from '../../scripts/pack-check.mjs'
// @ts-expect-error a plain script, no types
import { shrinkwrap } from '../../scripts/pack-build.mjs'

test('what may not ship, by path: tests, captures, the local rules file, notes, CI, dev scripts, source, anything outside the shape', () => {
  for (const f of ['backend/dist/heavy.test.js', 'backend/dist/e2e/harness.js', 'backend/dist/testdata/bug372/a.txt', 'backend/dist/CLAUDE.md', 'plugin/CLAUDE.md',
    'backend/dist/docs/PROGRESS.md', 'plugin/.github/workflows/ci.yml', 'backend/dist/x.ts', 'frontend/dist/a.tsx',
    'CLAUDE.md', 'docs/PROGRESS.md', '.github/workflows/ci.yml', 'scripts/long-lines.mjs', 'scripts/pack-check.mjs', 'backend/src/index.ts',
    'backend/e2e/fake-claude.mjs', 'backend/package.json', 'frontend/src/App.tsx', 'package-lock.json']) assert.ok(pathProblem(f), f)
})
test('left alone by path: the built backend (testrun.js and testermcp.mjs are not tests), the page, the mod, the prompts, the command, the install step', () => {
  for (const f of ['backend/dist/index.js', 'backend/dist/testrun.js', 'backend/dist/testermcp.mjs', 'backend/dist/smoketest.js', 'frontend/dist/assets/index-x.js',
    'plugin/.claude-plugin/plugin.json', 'plugin/hooks/register.js', 'backend/roles/tpm.prompt.md', 'bin/start.mjs', 'scripts/fix-pty-helper.mjs',
    'npm-shrinkwrap.json', 'package.json', 'README.md', 'LICENSE', 'backend/dist/types.d.ts']) assert.equal(pathProblem(f), null, f)
})
test('what may not ship, by content: a path in a home folder, a private word; and what isn\'t one', () => {
  assert.match(textProblems('const p = "/Users/someone/projects/x"').join(), /home folder/)
  assert.match(textProblems("cwd: '/home/runner/work/hq'").join(), /home folder/)
  // the criteria rules' own pattern and their prose about such paths are not a path
  assert.deepEqual(textProblems("/** A path on disk (./, ~/, a Mac's /Users/, C:\\\\) */ const DISK = /\\/(?:Users|private)\\/[\\w./-]*/g; '/home/feed'"), [])
  PRIVATE.add(hash('zzplanted'))
  try {
    assert.match(textProblems('by Zzplanted-bot').join(), /private name/)
    assert.match(textProblems('{"author":"zzplanted"}').join(), /private name \(.*"zz…"\)/) // the word itself is never printed
    assert.deepEqual(textProblems('zzplantedx xzzplanted zz planted'), []) // whole words only
    // the package's own name may hold the word (an npm scope); only that exact name, never the word on its own or in another name
    assert.deepEqual(textProblems('npx @zzplanted/hq, "name": "@zzplanted/hq"', '@zzplanted/hq'), [])
    assert.match(textProblems('npx @zzplanted/hq, by Zzplanted', '@zzplanted/hq').join(), /private name/)
    assert.match(textProblems('@zzplanted/other', '@zzplanted/hq').join(), /private name/)
  } finally { PRIVATE.delete(hash('zzplanted')) }
  assert.deepEqual(textProblems('HQ agent engineer tpm hq-backend github gh warn'), [])
})
test('the packages a built file imports by name, Node\'s own and relative ones left out, comments too', () => {
  const text = "import fs from 'node:fs'\nimport path from 'path'\nimport { WebSocketServer } from 'ws'\nimport './x.js'\n" +
    "const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')\nreq.resolve('playwright-core/package.json')\n" +
    "// import nope from 'commented'\nconst s = 'from here'\nimport { a } from \"../b.js\"\n"
  assert.deepEqual([...bareImports(text)].sort(), ['@modelcontextprotocol/sdk', 'playwright-core', 'ws'])
  assert.deepEqual(relativeImports(text), ['./x.js', '../b.js'])
})

const pkg = { bin: 'bin/start.mjs', scripts: { postinstall: 'node scripts/fix-pty-helper.mjs' }, dependencies: { ws: '^8', zod: '^3' } }
const good = (): Record<string, string> => ({
  'package.json': '{}', 'bin/start.mjs': "await import('../backend/dist/tmux.js')", 'scripts/fix-pty-helper.mjs': '', 'npm-shrinkwrap.json': '{}',
  'backend/dist/index.js': "import { x } from './tmux.js'\nimport ws from 'ws'", 'backend/dist/tmux.js': "import fs from 'node:fs'",
  'backend/dist/hookwait.mjs': '', 'frontend/dist/index.html': '<script src="/assets/a.js">',
})
const check = (files: Record<string, string>, o: { need?: string[]; pkg?: object; shrinkwrap?: object | null } = {}) => packProblems({
  files: Object.keys(files), read: (f: string) => files[f] ?? null, need: o.need ?? ['backend/dist/index.js', 'backend/dist/hookwait.mjs'], pkg: o.pkg ?? pkg,
  shrinkwrap: o.shrinkwrap === undefined ? { packages: { '': { dependencies: { zod: '^3', ws: '^8' } } } } : o.shrinkwrap,
}) as string[]

test('a package with all it needs, and nothing else, passes', () => { assert.deepEqual(check(good()), []) })
test('package.json may name its repository (npm matches it to the one that built a package with provenance): that exact URL, there only', () => {
  PRIVATE.add(hash('zzplanted'))
  try {
    const url = 'git+https://github.com/zzplanted-bot/hq-oss.git', withRepo = { ...pkg, name: '@x/hq', repository: { type: 'git', url } }
    const json = (o: object) => JSON.stringify(o)
    assert.deepEqual(check({ ...good(), 'package.json': json(withRepo) }, { pkg: withRepo }), [])
    assert.deepEqual(check({ ...good(), 'package.json': json({ ...withRepo, repository: url }) }, { pkg: { ...withRepo, repository: url } }), []) // npm's short form
    // the same URL in another file, another URL in package.json, the word on its own there: each still fails
    assert.match(check({ ...good(), 'package.json': json(withRepo), 'README.md': `Source: ${url}` }, { pkg: withRepo }).join('\n'), /^README\.md holds a private name/m)
    const other = { ...withRepo, homepage: 'https://github.com/zzplanted-bot/other' }
    assert.match(check({ ...good(), 'package.json': json(other) }, { pkg: other }).join('\n'), /^package\.json holds a private name/m)
    const author = { ...withRepo, author: 'zzplanted' }
    assert.match(check({ ...good(), 'package.json': json(author) }, { pkg: author }).join('\n'), /^package\.json holds a private name/m)
  } finally { PRIVATE.delete(hash('zzplanted')) }
})
test('what HQ needs to run, missing: a needed file, the command, the install step, an import, a dependency, the shrinkwrap', () => {
  const drop = (f: string) => { const g = good(); delete g[f]; return g }
  assert.match(check(drop('backend/dist/hookwait.mjs')).join('\n'), /hookwait\.mjs is missing: HQ needs it/)
  assert.match(check(drop('bin/start.mjs')).join('\n'), /bin\/start\.mjs \(package.json "bin"\) is missing/)
  assert.match(check(good(), { pkg: { ...pkg, bin: undefined } }).join('\n'), /no "bin"/)
  assert.match(check(drop('scripts/fix-pty-helper.mjs')).join('\n'), /the "postinstall" script\) is missing/)
  assert.match(check(drop('backend/dist/tmux.js')).join('\n'), /index\.js imports \.\/tmux\.js, which isn't in the package/)
  assert.match(check({ ...good(), 'backend/dist/heavy.js': "import { x } from './heavykind.ts'" }).join('\n'), /imports \.\/heavykind\.ts, which isn't/)
  assert.match(check({ ...good(), 'backend/dist/a.js': "import pty from 'node-pty'" }).join('\n'), /imports node-pty, which package.json "dependencies" doesn't list/)
  assert.match(check(good(), { shrinkwrap: null }).join('\n'), /npm-shrinkwrap\.json is missing/)
  assert.match(check(good(), { shrinkwrap: { packages: { '': { dependencies: { ws: '^8' } } } } }).join('\n'), /not for these dependencies/)
})
test('what it needs is read from the checkout: each source file\'s build and each script of backend/src, the prompts, the mod, the page and its files', () => {
  const need: string[] = needed('<script type="module" crossorigin src="/assets/index-a.js"></script><link rel="stylesheet" href="/assets/index-b.css">')
  for (const f of ['backend/dist/index.js', 'backend/dist/featuremap.js', 'backend/dist/heavykind.js', 'backend/dist/turnwait.mjs', 'backend/dist/safefs.mjs',
    'backend/roles/tpm.prompt.md', 'plugin/hooks/register.js', 'plugin/.claude-plugin/plugin.json', 'frontend/dist/index.html',
    'frontend/dist/assets/index-a.js', 'frontend/dist/assets/index-b.css']) assert.ok(need.includes(f), f)
  assert.ok(!need.some((f) => /\.test\.|\.ts$|testdata|\.d\.mts/.test(f)), need.filter((f) => /\.test\.|\.ts$|testdata|\.d\.mts/.test(f)).join())
})

test('the shrinkwrap holds the root\'s dependencies through every level as npm laid them out, and nothing for workspaces, dev tools or the page', () => {
  const lock = { name: 'pkg', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
    '': { name: 'pkg', version: '1.0.0', workspaces: ['backend', 'frontend'], dependencies: { a: '^1', '@s/p': '^2' }, devDependencies: { t: '^1' } },
    backend: { name: '@x/backend', devDependencies: { t: '^1' } }, 'node_modules/@x/backend': { resolved: 'backend', link: true },
    frontend: { name: 'frontend', dependencies: { react: '^19' } }, 'node_modules/frontend': { resolved: 'frontend', link: true },
    'node_modules/a': { version: '1.0.0', dependencies: { b: '^2', c: '^1' }, optionalDependencies: { gone: '^1' }, peerDependencies: { p: '*', q: '*' },
      peerDependenciesMeta: { q: { optional: true } } },
    'node_modules/a/node_modules/b': { version: '2.0.0' }, 'node_modules/b': { version: '1.0.0', dev: true },
    'node_modules/c': { version: '1.0.0', dependencies: { b: '^1' } }, // c's own b is the hoisted 1.0.0: dev-flagged in this lock, so it must fail
    'node_modules/p': { version: '1.0.0' }, 'node_modules/q': { version: '1.0.0', dev: true },
    'node_modules/@s/p': { version: '2.0.0' }, 'node_modules/react': { version: '19.0.0' }, 'node_modules/t': { version: '1.0.0', dev: true },
  } }
  assert.throws(() => shrinkwrap(lock), /dev-only what the package needs to run: node_modules\/b/)
  delete (lock.packages['node_modules/c'] as { dependencies?: object }).dependencies
  const sw = shrinkwrap(lock)
  assert.deepEqual(Object.keys(sw.packages), ['', 'node_modules/@s/p', 'node_modules/a', 'node_modules/a/node_modules/b', 'node_modules/c', 'node_modules/p'])
  assert.deepEqual(sw.packages[''], { name: 'pkg', version: '1.0.0', dependencies: { a: '^1', '@s/p': '^2' } })
  assert.deepEqual([sw.name, sw.lockfileVersion], ['pkg', 3])
  ;(lock.packages[''] as { dependencies: Record<string, string> }).dependencies = { a: '^1', missing: '^1' }
  assert.throws(() => shrinkwrap(lock), /no entry for missing \(from the root\)/)
})
