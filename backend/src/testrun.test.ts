// Auto mode's test of a finished ticket, against throwaway repos and this machine's real sandbox: two branches that each pass alone can
// fail together with no git conflict, the sandbox holds, and nothing is left behind.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-testrun-')))
// A made-up home with secrets to go after. Not under the temp folder: Linux's runs get their own /tmp, which hides it whatever the rules say.
// Bug 378: nor under a folder the Mac sandbox lets every run write to (/private/tmp, /private/var/folders), or a write to it isn't refused.
// So a checkout there (a scratch worktree) makes it in the real home instead, under a name of its own, removed after.
const anyRunWrites = (p: string) => /^\/(private\/)?(tmp|var\/folders)\//.test(`${fs.realpathSync(p)}/`)
const home = fs.mkdtempSync(path.join(anyRunWrites(import.meta.dirname) ? os.homedir() : path.join(import.meta.dirname, '..'), '.test-home-'))
after(() => fs.rmSync(home, { recursive: true, force: true }))
const SECRETS = ['.ssh/id_rsa', '.netrc', '.npmrc', '.git-credentials', '.config/gh/hosts.yml', '.config/gcloud/creds.json', '.docker/config.json', '.gnupg/key', '.kube/config', '.claude.json',
  '.cargo/credentials.toml', '.cargo/credentials']
for (const f of SECRETS) { fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true }); fs.writeFileSync(path.join(home, f), 'secret') }
process.env.RUSTUP_HOME ??= path.join(os.homedir(), '.rustup') // the toolchain stays where it's installed, whatever HOME says
process.env.HOME = home; process.env.HQ_HOME = path.join(tmp, 'hq'); process.env.HQ_ENGINEER_CACHE = path.join(tmp, 'cache')
process.env.HQ_LOOK_RUNNER = '/usr/bin/true' // Bug 454's test gets an app ready to look at (smoke.ts prepareApp): no browser download for it
const { bwrapArgs, detectTests, testFolders, testParts, runParts, rulesSkip, failReport, failedLine, failureLines, sandboxProblem, runSandboxed, autoGen, stopAutoTests, sweepRunTmp, testBase,
  testCombined, sweepTestWorktrees, testRunViews, testWorktree, failedAnyway, exitedAnyway } = await import('./testrun.ts')
const { confirm, outsideParts } = await import('./criteria.ts')
const { prepareApp } = await import('./smoke.ts')
const { db, migrate } = await import('./db.ts'); migrate(); void db
const { bus } = await import('./events.ts')

const sh = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...args], { cwd,
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const write = (d: string, files: Record<string, string>) => { for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
  fs.writeFileSync(path.join(d, f), text) } }
const dir = (files: Record<string, string>) => { const d = fs.mkdtempSync(path.join(tmp, 'd-')); write(d, files); return d }
const TEST = "const t=require('node:test'),a=require('node:assert');"
const problem = await sandboxProblem()
const boxed = { skip: problem ? `no sandbox here: ${problem}` : false }

test('detectTests: reads the project\'s files, and skips npm\'s placeholder', () => {
  assert.deepEqual(detectTests(dir({ 'package.json': '{"scripts":{"test":"node --test"}}' })), { install: null, test: 'npm test' })
  assert.deepEqual(detectTests(dir({ 'package.json': '{"scripts":{"test":"node --test"},"dependencies":{"x":"1"}}', 'package-lock.json': '{}' })), { install: 'npm ci', test: 'npm test' })
  assert.equal(detectTests(dir({ 'package.json': '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}' })), null)
  assert.deepEqual(detectTests(dir({ 'server/package.json': '{"scripts":{"test":"x"}}', 'web/package.json': '{"scripts":{"test":"y"}}', 'docs/package.json': '{}' })),
    { install: null, test: '(cd "server" && npm test) && (cd "web" && npm test)' })
  assert.deepEqual(detectTests(dir({ 'pyproject.toml': '' })), { install: 'uv sync', test: 'uv run pytest -q' })
  assert.equal(detectTests(dir({ 'go.mod': '' }))?.test, 'go test ./...')
  assert.equal(detectTests(dir({ 'Cargo.toml': '' }))?.test, 'cargo test')
  assert.equal(detectTests(dir({ Makefile: 'build:\n\tcc\ntest:\n\t./t\n' }))?.test, 'make test')
  assert.equal(detectTests(dir({ 'README.md': 'hi' })), null)
})
test('Bug 424: a requirements.txt project installs with uv when uv is on the PATH (engineers can run that on a Mac), with pip when it isn\'t', () => {
  const bin = dir({}), PATH = process.env.PATH, py = dir({ 'requirements.txt': 'pytest\n', 'test_a.py': '' })
  try {
    fs.writeFileSync(path.join(bin, 'uv'), '#!/bin/sh\n', { mode: 0o755 }); fs.mkdirSync(path.join(bin, 'sub', 'uv'), { recursive: true }) // a folder named uv is no uv
    process.env.PATH = `${bin}/sub:/usr/bin:/bin`
    assert.deepEqual(detectTests(py), { install: 'python3 -m venv .venv && .venv/bin/pip install -q -r requirements.txt', test: '.venv/bin/python -m pytest -q' })
    process.env.PATH = `${bin}/sub:${bin}:/usr/bin:/bin`
    assert.deepEqual(detectTests(py), { install: 'uv venv -q --allow-existing .venv && uv pip install -q -r requirements.txt', test: '.venv/bin/python -m pytest -q' })
    assert.deepEqual(detectTests(dir({ 'pyproject.toml': '' })), { install: 'uv sync', test: 'uv run pytest -q' }) // a uv project: as before
  } finally { process.env.PATH = PATH }
})
test('Bug 376: testFolders reads the folders back from the command detectTests builds, and from no other', () => {
  const two = detectTests(dir({ 'admin/package.json': '{"scripts":{"test":"x"}}', 'web/package.json': '{"scripts":{"test":"y"}}' }))!.test
  assert.deepEqual(testFolders(two), ['admin', 'web']); assert.deepEqual(testFolders(' (cd "web" && npm test) '), ['web']); assert.deepEqual(testFolders('(cd "my app" && npm test)'), ['my app'])
  for (const c of ['npm test', 'cd web && npm test', '(cd web && npm test)', '(cd "web" && npm test) && npm run lint', '(cd "web" && npm test) || (cd "admin" && npm test)',
    '(cd "web/app" && npm test)', '(cd ".." && npm test)', '(cd "$HOME" && npm test)', '(cd "web" && npm test -- src/api.test.ts)', '(cd "web" && npm test)(cd "admin" && npm test)', ''])
    assert.equal(testFolders(c), null, c)
})

/** Bug 392: stand-ins for Yarn, pnpm and Bun on PATH, each logging what it was asked to do (and where pnpm was told to keep its store, by both names, Bug 450:
 *  pnpm 10 reads npm's, pnpm 11 and 12 their own); `pnpm test` runs node's tests. */
// In the engineer cache, which Linux's sandbox binds in: its runs get a /tmp of their own, where a stand-in under the temp folder isn't there
fs.mkdirSync(path.join(tmp, 'cache'), { recursive: true })
const toolBin = fs.mkdtempSync(path.join(tmp, 'cache', 'bin-')), noTools = fs.mkdtempSync(path.join(tmp, 'cache', 'none-')), pmLog = path.join(tmp, 'cache', 'pm.log')
for (const t of ['pnpm', 'yarn', 'bun']) {
  const script = [`echo "${t} $* store=$npm_config_store_dir pnpm_store=$pnpm_config_store_dir" >> "${pmLog}"`,
    '[ "$1" = install ] && mkdir -p node_modules', '[ "$1" = test ] && exec node --test', 'exit 0']
  fs.writeFileSync(path.join(toolBin, t), `#!/bin/sh\n${script.join('\n')}\n`, { mode: 0o755 })
}
/** `fn` with PATH set to `dirs`, until it has ended (a run reads PATH after its git steps). */
const withPath = <T>(dirs: string, fn: () => T): T => {
  const was = process.env.PATH, back = () => { process.env.PATH = was }; process.env.PATH = dirs
  try { const r = fn(); if (r instanceof Promise) return r.finally(back) as T; back(); return r } catch (e) { back(); throw e }
}
const DEPS = '{"scripts":{"test":"node --test"},"dependencies":{"ms":"2.1.3"}}'
test('Bug 392: a Yarn, pnpm or Bun project installs by its lockfile and runs its test script with its own tool, as the preview would; npm\'s as before', () => {
  withPath(`${toolBin}${path.delimiter}${process.env.PATH}`, () => {
    const plan = (files: Record<string, string>) => detectTests(dir({ 'package.json': DEPS, ...files }))
    assert.deepEqual(plan({ 'pnpm-lock.yaml': '' }), { install: 'pnpm install --frozen-lockfile', test: 'pnpm test' })
    assert.deepEqual(plan({ 'yarn.lock': '' }), { install: 'yarn install --frozen-lockfile', test: 'yarn test' })
    assert.deepEqual(plan({ 'yarn.lock': '__metadata:\n  version: 8\n', '.yarnrc.yml': 'nodeLinker: node-modules\n' }), { install: 'yarn install --immutable', test: 'yarn test' })
    assert.deepEqual(plan({ 'bun.lock': '{}' }), { install: 'bun install --frozen-lockfile', test: 'bun run test' }) // `bun test` is Bun's own runner, not the script
    assert.deepEqual(plan({ 'bun.lockb': '' }), { install: 'bun install --frozen-lockfile', test: 'bun run test' })
    assert.deepEqual(detectTests(dir({ 'package.json': DEPS.replace('{', '{"packageManager":"pnpm@10.4.0",') })), { install: 'pnpm install --no-lockfile', test: 'pnpm test' })
    assert.deepEqual(plan({ 'pnpm-lock.yaml': '', 'node_modules/ms/index.js': '' }), { install: null, test: 'pnpm test' }) // the main checkout's, copied
    assert.deepEqual(plan({ 'package-lock.json': '{}' }), { install: 'npm ci', test: 'npm test' }) // npm's own: as before, other tools or not
    assert.deepEqual(plan({}), { install: 'npm install', test: 'npm test' })
    const two = detectTests(dir({ 'api/package.json': DEPS, 'api/package-lock.json': '{}', 'web/package.json': DEPS, 'web/pnpm-lock.yaml': '' }))!
    assert.deepEqual(two, { install: '(cd "api" && npm ci) && (cd "web" && pnpm install --frozen-lockfile)', test: '(cd "api" && npm test) && (cd "web" && pnpm test)' })
    assert.deepEqual(testFolders(two.test), ['api', 'web']); assert.deepEqual(testFolders('(cd "web" && bun run test) && (cd "x" && yarn test)'), ['web', 'x'])
    assert.equal(testFolders('(cd "web" && bun test)'), null)
    const berry = detectTests(dir({ 'package.json': DEPS.replace('{', '{"packageManager":"yarn@4.5.0",') }))! // Yarn 2+ with no yarn.lock would write one
    assert.equal(berry.install, null); assert.match(berry.stop!, /no yarn\.lock.*then test again\.$/)
  })
})
test('Bug 392: its tool not installed, HQ says so in the preview\'s words and never installs with npm instead', () => {
  withPath(noTools, () => {
    const lone = detectTests(dir({ 'package.json': DEPS, 'pnpm-lock.yaml': '' }))!
    assert.equal(lone.install, null); assert.equal(lone.test, 'pnpm test')
    assert.match(lone.stop!, /^it uses pnpm \(it has a pnpm-lock\.yaml\), and pnpm isn't installed on this computer .*npm ignores the pnpm-lock\.yaml .*Install pnpm, then test again\.$/)
    const two = detectTests(dir({ 'api/package.json': DEPS, 'api/package-lock.json': '{}', 'web/package.json': DEPS, 'web/yarn.lock': '' }))!
    assert.equal(two.install, '(cd "api" && npm ci)'); assert.match(two.stop!, /^web: it uses Yarn \(it has a yarn\.lock\), and yarn isn't installed/)
    assert.equal(two.test, '(cd "api" && npm test) && (cd "web" && yarn test)')
  })
})
// Bug 403: with the tool missing, HQ's command was `npm test`, so it depended on HQ's PATH: the Auto box offered `(cd "web" && npm test)`, engineers were
// asked to run npm in a pnpm project, and a project whose packages were there ran its script with npm. The command names the project's tool whatever PATH holds
test('Bug 403: the test command names the project\'s own tool whatever HQ\'s PATH holds; with that tool missing HQ says so (noTool), in the words of whoever shows it', () => {
  const NO_TOOL = (tool: string, name: string, why: string, run: string, again = 'test again') => new RegExp(`^it uses ${name} \\(${why}\\), and ${tool} isn't installed on this `
    + `computer \\(HQ looked in its PATH\\), so HQ can't run its tests \\(${run}\\)\\. Install ${name}, then ${again}\\.$`)
  const cases: [Record<string, string>, string, string, string, string][] = [
    [{ 'package.json': DEPS, 'bun.lock': '{}', 'node_modules/ms/index.js': '' }, 'bun', 'Bun', 'it has a bun\\.lock', 'bun run test'], // packages there: nothing to install
    [{ 'package.json': '{"scripts":{"test":"node --test"}}', 'yarn.lock': '' }, 'yarn', 'Yarn', 'it has a yarn\\.lock', 'yarn test'], // no packages: nothing to install
    [{ 'package.json': DEPS, 'pnpm-lock.yaml': '', 'node_modules/ms/index.js': '' }, 'pnpm', 'pnpm', 'it has a pnpm-lock\\.yaml', 'pnpm test']]
  for (const [files, tool, name, why, run] of cases) {
    const d = dir(files), missing = withPath(noTools, () => detectTests(d))!, there = withPath(`${toolBin}${path.delimiter}${process.env.PATH}`, () => detectTests(d))!
    assert.deepEqual(there, { install: null, test: run }, `${tool} on PATH`)
    assert.equal(missing.test, run, `${tool} missing: the same command, never npm's`); assert.equal(missing.install, null); assert.equal(missing.stop, undefined)
    assert.match(missing.noTool!, NO_TOOL(tool, name, why, run))
    assert.match(withPath(noTools, () => detectTests(d, 'press Resume'))!.noTool!, NO_TOOL(tool, name, why, run, 'press Resume'))
  }
  // a missing tool can't install either: both are said, the install first; a folder of a split repo says which one
  const both = withPath(noTools, () => detectTests(dir({ 'package.json': DEPS, 'pnpm-lock.yaml': '' }), 'press Resume'))!
  assert.match(both.stop!, /can't install its packages.*then press Resume\.$/); assert.match(both.noTool!, /^it uses pnpm .*then press Resume\.$/)
  const split = withPath(noTools, () => detectTests(dir({ 'api/package.json': DEPS, 'api/node_modules/ms/index.js': '', 'web/package.json': DEPS, 'web/pnpm-lock.yaml': '',
    'web/node_modules/ms/index.js': '' })))!
  assert.equal(split.test, '(cd "api" && npm test) && (cd "web" && pnpm test)'); assert.equal(split.stop, undefined); assert.match(split.noTool!, /^web: it uses pnpm /)
  // npm's own project never asks for anything: HQ runs on node, so npm is there
  assert.deepEqual(withPath(noTools, () => detectTests(dir({ 'package.json': DEPS, 'node_modules/ms/index.js': '' }))), { install: null, test: 'npm test' })
})
// Bug 430, the npm twin of Bugs 399/400: an npm workspace member looked for a package-lock.json only in its own folder, so it got `npm install`, not `npm ci`
// by its workspace root's lockfile; and a workspace root whose package.json lists no packages itself (its members do) got no install at all
test('Bug 430: an npm workspace member installs with npm ci by its root\'s lockfile, there; a root that lists no packages itself still installs', () => {
  const WS = '{"name":"ws","private":true,"workspaces":["web","api"]}', WEB = '{"name":"web","scripts":{"test":"node --test"},"dependencies":{"ms":"2.1.3"}}'
  const ws = (files: Record<string, string>) => detectTests(dir({ '.git/HEAD': '', 'package.json': WS, 'package-lock.json': '{}', 'web/package.json': WEB, ...files }))
  assert.deepEqual(ws({}), { install: 'npm ci', test: '(cd "web" && npm test)' })
  assert.deepEqual(ws({ 'api/package.json': WEB.replace('"web"', '"api"') }), { install: 'npm ci', test: '(cd "api" && npm test) && (cd "web" && npm test)' }) // once
  assert.deepEqual(ws({ 'node_modules/ms/index.js': '' }), { install: null, test: '(cd "web" && npm test)' }) // the main checkout's, copied where npm puts them
  const root = '{"name":"ws","private":true,"workspaces":["web"],"scripts":{"test":"npm test --workspaces"}}' // the root's own test script, and no packages
  assert.deepEqual(ws({ 'package.json': root }), { install: 'npm ci', test: 'npm test' })
  assert.deepEqual(detectTests(dir({ 'package.json': root, 'web/package.json': WEB })), { install: 'npm install', test: 'npm test' }) // no lockfile: as before
  // what it must not catch: a member's own lockfile, a folder the root doesn't list, a package with nothing to install
  assert.deepEqual(ws({ 'web/package-lock.json': '{}' }), { install: '(cd "web" && npm ci)', test: '(cd "web" && npm test)' })
  assert.deepEqual(ws({ 'package.json': WS.replace('"web",', '') }), { install: '(cd "web" && npm install)', test: '(cd "web" && npm test)' })
  assert.deepEqual(ws({ 'web/package.json': '{"scripts":{"test":"node --test"},"dependencies":{}}' }), { install: 'npm ci', test: '(cd "web" && npm test)' }) // a member: Bug 446
  assert.deepEqual(detectTests(dir({ 'package.json': '{"scripts":{"test":"node --test"}}', 'package-lock.json': '{}' })), { install: null, test: 'npm test' })
  // Yarn and Bun (PR #402's rules, through ownInstall): the same two cases already follow the root
  withPath(`${toolBin}${path.delimiter}${process.env.PATH}`, () => {
    for (const [lock, install, run] of [['yarn.lock', 'yarn install --frozen-lockfile', 'yarn test'], ['bun.lock', 'bun install --frozen-lockfile', 'bun run test']]) {
      const yb = (files: Record<string, string>) => detectTests(dir({ '.git/HEAD': '', 'package.json': WS, [lock!]: '', 'web/package.json': WEB, ...files }))
      assert.deepEqual(yb({}), { install, test: `(cd "web" && ${run})` }, lock) // at the root, where they put it (Bug 472)
      assert.deepEqual(yb({ 'package.json': root }), { install, test: run }, lock)
    }
  })
})
// Bug 446: a workspace member whose package.json lists no packages, only `"test": "jest"`, with jest in the root's devDependencies, got no install at all
test('Bug 446: a workspace member that lists no packages of its own gets its root\'s install (npm, Yarn, Bun, pnpm)', () => {
  const ROOT = '{"name":"b446ws","private":true,"workspaces":["web"],"devDependencies":{"jest":"29.7.0"}}', WEB = '{"name":"web","scripts":{"test":"jest"}}'
  const ws = (files: Record<string, string>) => detectTests(dir({ '.git/HEAD': '', 'package.json': ROOT, 'web/package.json': WEB, ...files }))
  assert.deepEqual(ws({ 'package-lock.json': '{}' }), { install: 'npm ci', test: '(cd "web" && npm test)' }) // the entry's case: it was no install
  assert.deepEqual(ws({ 'package-lock.json': '{}', 'node_modules/jest/index.js': '' }), { install: null, test: '(cd "web" && npm test)' }) // seeded already
  assert.deepEqual(ws({ 'package-lock.json': '{}', 'api/package.json': WEB.replace('"web"', '"api"'), 'package.json': ROOT.replace('["web"]', '["web","api"]') }),
    { install: 'npm ci', test: '(cd "api" && npm test) && (cd "web" && npm test)' }) // two such members: one install
  assert.deepEqual(ws({}), { install: 'npm install', test: '(cd "web" && npm test)' }) // no lockfile: at its root, as a member that lists packages (Bug 456)
  withPath(`${toolBin}${path.delimiter}${process.env.PATH}`, () => {
    for (const [lock, install, run] of [['yarn.lock', 'yarn install --frozen-lockfile', 'yarn test'], ['bun.lock', 'bun install --frozen-lockfile', 'bun run test']]) {
      assert.deepEqual(ws({ [lock!]: '' }), { install, test: `(cd "web" && ${run})` }, lock) // at its root (Bug 472)
    }
    const pnpm = { 'package.json': ROOT.replace(',"workspaces":["web"]', ''), 'pnpm-workspace.yaml': 'packages:\n  - web\n', 'pnpm-lock.yaml': '' }
    assert.deepEqual(ws(pnpm), { install: '(cd "web" && pnpm install --frozen-lockfile)', test: '(cd "web" && pnpm test)' })
    // what it must not catch: a folder its root doesn't list, a pnpm-workspace.yaml of settings alone, a workspace root above the checkout
    assert.deepEqual(ws({ ...pnpm, 'pnpm-workspace.yaml': 'onlyBuiltDependencies:\n  - esbuild\n' }), { install: null, test: '(cd "web" && pnpm test)' })
  })
  assert.deepEqual(ws({ 'package-lock.json': '{}', 'package.json': ROOT.replace('["web"]', '["api"]') }), { install: null, test: '(cd "web" && npm test)' })
  const above = dir({ 'package.json': ROOT.replace('["web"]', '["app/web"]'), 'package-lock.json': '{}', 'app/.git/HEAD': '', 'app/web/package.json': WEB })
  assert.deepEqual(detectTests(path.join(above, 'app')), { install: null, test: '(cd "web" && npm test)' })
})
// Bug 456: a member with no lockfile anywhere got `(cd "web" && npm install)`, looked for at web/node_modules, but npm puts its packages at the root:
// a root node_modules copied from the main checkout never stopped the install, so every test run installed again
test('Bug 456: an npm workspace member with no lockfile installs at its root, and not again when the root has its packages', () => {
  const WS = '{"name":"b456ws","private":true,"workspaces":["web","api"]}', WEB = '{"name":"web","scripts":{"test":"node --test"},"dependencies":{"ms":"2.1.3"}}'
  const ws = (files: Record<string, string>) => detectTests(dir({ '.git/HEAD': '', 'package.json': WS, 'web/package.json': WEB, ...files }))
  assert.deepEqual(ws({ 'node_modules/ms/index.js': '' }), { install: null, test: '(cd "web" && npm test)' }) // the entry's case: it installed every run
  assert.deepEqual(ws({}), { install: 'npm install', test: '(cd "web" && npm test)' }) // nothing there yet: installed where npm puts them
  assert.deepEqual(ws({ 'api/package.json': WEB.replace('"web"', '"api"') }), { install: 'npm install', test: '(cd "api" && npm test) && (cd "web" && npm test)' }) // once
  assert.deepEqual(ws({ 'web/node_modules/ms/index.js': '' }), { install: 'npm install', test: '(cd "web" && npm test)' }) // the root's packages are missing
  // what it must not catch: a folder in no workspace, one the root doesn't list, a lockfile at the root or in the member, a root above the checkout
  const plain = { install: '(cd "web" && npm install)', test: '(cd "web" && npm test)' }
  assert.deepEqual(detectTests(dir({ '.git/HEAD': '', 'web/package.json': WEB })), plain)
  assert.deepEqual(detectTests(dir({ '.git/HEAD': '', 'web/package.json': WEB, 'web/node_modules/ms/index.js': '' })), { ...plain, install: null })
  assert.deepEqual(detectTests(dir({ '.git/HEAD': '', 'package.json': '{"name":"r"}', 'web/package.json': WEB, 'node_modules/ms/index.js': '' })), plain)
  assert.deepEqual(ws({ 'package.json': WS.replace('"web",', ''), 'node_modules/ms/index.js': '' }), plain)
  assert.deepEqual(ws({ 'package-lock.json': '{}' }), { ...plain, install: 'npm ci' })
  assert.deepEqual(ws({ 'package-lock.json': '{}', 'node_modules/ms/index.js': '' }), { ...plain, install: null })
  assert.deepEqual(ws({ 'web/package-lock.json': '{}', 'node_modules/ms/index.js': '' }), { ...plain, install: '(cd "web" && npm ci)' })
  const above = dir({ 'package.json': WS.replace('"web"', '"app/web"'), 'node_modules/ms/index.js': '', 'app/.git/HEAD': '', 'app/web/package.json': WEB })
  assert.deepEqual(detectTests(path.join(above, 'app')), plain)
  // a package the checkout lists that the copy from main lacks (the ticket adds it): installed, as when nothing was copied, in every shape
  const LEFT = WEB.replace('"ms":"2.1.3"', '"ms":"2.1.3","left-pad":"1.3.0"')
  assert.deepEqual(ws({ 'node_modules/ms/index.js': '', 'web/package.json': LEFT }), { ...plain, install: 'npm install' })
  assert.deepEqual(ws({ 'node_modules/ms/index.js': '', 'web/node_modules/left-pad/index.js': '', 'web/package.json': LEFT }), { ...plain, install: null }) // nested
  assert.deepEqual(ws({ 'node_modules/ms/index.js': '', 'package.json': WS.replace('{', '{"devDependencies":{"jest":"29.7.0"},') }), { ...plain, install: 'npm install' })
  assert.deepEqual(ws({ 'package-lock.json': '{}', 'node_modules/ms/index.js': '', 'web/package.json': LEFT }), { ...plain, install: 'npm ci' })
  const one = (files: Record<string, string>) => detectTests(dir({ 'package.json': '{"scripts":{"test":"node --test"},"devDependencies":{"ms":"2.1.3"}}', ...files }))
  assert.deepEqual(one({ 'node_modules/ms/index.js': '' }), { install: null, test: 'npm test' })
  assert.deepEqual(one({ 'node_modules/other/index.js': '' }), { install: 'npm install', test: 'npm test' })
  assert.deepEqual(one({ 'package-lock.json': '{}', 'node_modules/other/index.js': '' }), { install: 'npm ci', test: 'npm test' })
})
// Bug 472, the Yarn and Bun twin of Bug 456: a member was looked for at web/node_modules, but Yarn 1 and Bun's hoisted layout put its packages at the root
// (watched on Yarn 1.22.22 and Bun 1.4.5): the root's copied from the main checkout never stopped `(cd "web" && yarn install …)`, so every test run installed
test('Bug 472: a Yarn or Bun workspace member installs at its root, and not again when the root has its packages', () => {
  const WS = '{"name":"b472ws","private":true,"workspaces":["web","api"]}', WEB = '{"name":"web","scripts":{"test":"node --test"},"dependencies":{"ms":"2.1.3"}}'
  withPath(`${toolBin}${path.delimiter}${process.env.PATH}`, () => {
    for (const [lock, install, run] of [['yarn.lock', 'yarn install --frozen-lockfile', 'yarn test'], ['bun.lock', 'bun install --frozen-lockfile', 'bun run test'],
      ['', 'yarn install --pure-lockfile', 'yarn test']]) {
      const yb = (files: Record<string, string>) => detectTests(dir({ '.git/HEAD': '', 'package.json': lock ? WS : WS.replace('{', '{"packageManager":"yarn@1.22.22",'),
        ...(lock ? { [lock]: '' } : {}), 'web/package.json': WEB, ...files }))
      const plain = { install: null, test: `(cd "web" && ${run})` }
      assert.deepEqual(yb({ 'node_modules/ms/index.js': '' }), plain, `${lock}: the entry's case, it installed every run`)
      assert.deepEqual(yb({}), { ...plain, install }, `${lock}: nothing there yet, installed at the root`)
      assert.deepEqual(yb({ 'api/package.json': WEB.replace('"web"', '"api"') }), { install, test: `(cd "api" && ${run}) && (cd "web" && ${run})` }, `${lock}: once`)
      assert.deepEqual(yb({ 'web/node_modules/ms/index.js': '' }), { ...plain, install }, `${lock}: the root's packages are missing`)
      assert.deepEqual(yb({ 'node_modules/.bun/x': '', 'web/node_modules/ms/index.js': '' }), plain, `${lock}: Bun's isolated layout, the member's links there`)
      assert.deepEqual(yb({ 'node_modules/ms/index.js': '', 'web/package.json': WEB.replace('}}', ',"b472-new":"1.0.0"}}') }), { ...plain, install },
        `${lock}: a package the ticket adds isn't among the copied ones`)
      // what it must not catch: a folder the root doesn't list, the workspace root's own test script, a root above the checkout
      const own = WEB.replace('{', `{"packageManager":"${run.split(' ')[0]}@1.2.0",`) // not a member: its own node_modules, as before
      assert.deepEqual(yb({ 'package.json': WS.replace('"web",', ''), 'web/package.json': own, 'web/node_modules/x': '' }), plain, `${lock}: not a member`)
      const above = dir({ 'package.json': WS.replace('"web"', '"app/web"'), ...(lock ? { [lock]: '' } : {}), 'node_modules/ms/index.js': '', 'app/.git/HEAD': '',
        'app/web/package.json': WEB.replace('{', '{"packageManager":"yarn@1.22.22",'), 'app/web/node_modules/ms/index.js': '' })
      assert.equal(detectTests(path.join(above, 'app'))!.install, null, `${lock}: a root above the checkout`)
    }
    // a member whose own packageManager says Yarn in a root that says nothing (npm's, to HQ): in the member, as before
    assert.deepEqual(detectTests(dir({ '.git/HEAD': '', 'package.json': WS, 'node_modules/ms/index.js': '', 'web/package.json': WEB.replace('{', '{"packageManager":"yarn@1.22.22",') })),
      { install: '(cd "web" && yarn install --pure-lockfile)', test: '(cd "web" && yarn test)' })
    // pnpm keeps a member's packages in the member (links into the root's store), so it is left as it was
    const pnpm = (files: Record<string, string>) => detectTests(dir({ '.git/HEAD': '', 'package.json': '{"name":"r"}', 'pnpm-workspace.yaml': 'packages:\n  - web\n',
      'pnpm-lock.yaml': '', 'web/package.json': WEB, ...files }))
    assert.deepEqual(pnpm({ 'node_modules/ms/index.js': '' }), { install: '(cd "web" && pnpm install --frozen-lockfile)', test: '(cd "web" && pnpm test)' })
    assert.deepEqual(pnpm({ 'web/node_modules/x': '' }), { install: null, test: '(cd "web" && pnpm test)' })
  })
})
/** Bug 430: an npm workspace whose web/ needs its sibling b430-shared (a link npm ci makes from the root's lockfile; no registry), committed with no node_modules. */
function npmWorkspace(rootTest?: string): string {
  const d = fs.mkdtempSync(path.join(tmp, 'r-')); sh(d, 'init', '-q', '-b', 'main')
  write(d, { '.gitignore': 'node_modules/\n.claude/\n', '.npmrc': 'audit=false\nfund=false\n',
    'package.json': JSON.stringify({ name: 'b430ws', private: true, workspaces: ['shared', 'web'], ...(rootTest ? { scripts: { test: rootTest } } : {}) }),
    'shared/package.json': '{"name":"b430-shared","version":"1.0.0"}', 'shared/index.js': 'module.exports = 42\n',
    'web/package.json': '{"name":"web","version":"1.0.0","scripts":{"test":"node --test"},"dependencies":{"b430-shared":"*"}}',
    'web/a.test.js': `${TEST}t.test('shared',()=>a.equal(require('b430-shared'),42))\n` })
  execFileSync('npm', ['install', '--offline', '--no-audit', '--no-fund'], { cwd: d, stdio: 'ignore' }); fs.rmSync(path.join(d, 'node_modules'), { recursive: true })
  sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'base'); return d
}
test('Bug 430: in the sandbox, an npm workspace installs by its root\'s lockfile and its tests pass, from a member\'s test script or the root\'s', boxed, async () => {
  for (const [rootTest, test] of [[undefined, '(cd "web" && npm test)'], ['npm test --workspace web', 'npm test']] as const) {
    const d = npmWorkspace(rootTest), r = await testBase(d, 'main', 'W1', null)
    assert.equal(r.kind, 'pass', JSON.stringify(r)); assert.equal((r as { test: string }).test, test)
    assert.equal(sh(d, 'status', '--porcelain'), ''); assert.equal(fs.existsSync(path.join(d, 'node_modules')), false) // nothing left in the project
  }
})
test('Bug 446: in the sandbox, a member that lists no packages runs the tool its workspace root\'s devDependencies give it', boxed, async () => {
  const d = fs.mkdtempSync(path.join(tmp, 'r-')); sh(d, 'init', '-q', '-b', 'main')
  write(d, { '.gitignore': 'node_modules/\n.claude/\n', '.npmrc': 'audit=false\nfund=false\n',
    'package.json': JSON.stringify({ name: 'b446ws', private: true, workspaces: ['web'], devDependencies: { 'b446-tool': 'file:tool' } }),
    'tool/package.json': '{"name":"b446-tool","version":"1.0.0","bin":{"b446check":"cli.js"}}', 'tool/cli.js': '#!/usr/bin/env node\nconsole.log("b446 tool ran")\n',
    'web/package.json': '{"name":"web","version":"1.0.0","scripts":{"test":"b446check"}}' })
  fs.chmodSync(path.join(d, 'tool/cli.js'), 0o755)
  execFileSync('npm', ['install', '--offline', '--no-audit', '--no-fund'], { cwd: d, stdio: 'ignore' }); fs.rmSync(path.join(d, 'node_modules'), { recursive: true })
  sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'base')
  const r = await testBase(d, 'main', 'W1', null) // on main: no install, and `b446check: command not found`
  assert.equal(r.kind, 'pass', JSON.stringify(r)); assert.equal((r as { test: string }).test, '(cd "web" && npm test)')
  assert.equal(sh(d, 'status', '--porcelain'), ''); assert.equal(fs.existsSync(path.join(d, 'node_modules')), false) // nothing left in the project
})
test('Bug 456: in the sandbox, a member with no lockfile runs its tests on the root packages copied from main, with no install', boxed, async () => {
  // the root's postinstall fails, so an install in the test run (from web/ or the root: npm runs it either way) fails the run
  const d = fs.mkdtempSync(path.join(tmp, 'r-')); sh(d, 'init', '-q', '-b', 'main')
  write(d, { '.gitignore': 'node_modules/\n.claude/\n', '.npmrc': 'audit=false\nfund=false\npackage-lock=false\n',
    'package.json': JSON.stringify({ name: 'b456ws', private: true, workspaces: ['web'], scripts: { postinstall: 'echo b456 installed again && exit 1' } }),
    'dep/package.json': '{"name":"b456-dep","version":"1.0.0"}', 'dep/index.js': 'module.exports = 456\n',
    'web/package.json': '{"name":"web","version":"1.0.0","scripts":{"test":"node --test"},"dependencies":{"b456-dep":"file:../dep"}}',
    'web/a.test.js': `${TEST}t.test('dep',()=>a.equal(require('b456-dep'),456))\n` })
  sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'base')
  const plain = await testBase(d, 'main', 'W1', null) // nothing installed on main yet: the run installs, and the postinstall says so
  assert.equal(plain.kind, 'fail', JSON.stringify(plain)); assert.equal((plain as { test: string }).test, 'npm install')
  assert.match((plain as { output: string }).output, /b456 installed again/)
  execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: d, stdio: 'ignore' }) // the user's own install, at the root
  assert.equal(fs.existsSync(path.join(d, 'web', 'node_modules')), false)
  const r = await testBase(d, 'main', 'W1', null) // on main: `(cd "web" && npm install)` ran again and failed
  assert.equal(r.kind, 'pass', JSON.stringify(r)); assert.equal((r as { test: string }).test, '(cd "web" && npm test)')
  assert.equal(sh(d, 'status', '--porcelain'), '') // nothing left in the project
})
test('Bug 456: in the sandbox, a ticket that adds a package to such a member gets it installed though main\'s packages were copied', boxed, async () => {
  const d = fs.mkdtempSync(path.join(tmp, 'r-')); sh(d, 'init', '-q', '-b', 'main')
  write(d, { '.gitignore': 'node_modules/\n.claude/\n', '.npmrc': 'audit=false\nfund=false\npackage-lock=false\n',
    'package.json': JSON.stringify({ name: 'b456add', private: true, workspaces: ['web'] }),
    'dep/package.json': '{"name":"b456-dep","version":"1.0.0"}', 'dep/index.js': 'module.exports = 456\n',
    'extra/package.json': '{"name":"b456-extra","version":"1.0.0"}', 'extra/index.js': 'module.exports = 7\n',
    'web/package.json': '{"name":"web","version":"1.0.0","scripts":{"test":"node --test"},"dependencies":{"b456-dep":"file:../dep"}}',
    'web/a.test.js': `${TEST}t.test('dep',()=>a.equal(require('b456-dep'),456))\n` })
  sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'base')
  execFileSync('npm', ['install', '--offline', '--no-audit', '--no-fund'], { cwd: d, stdio: 'ignore' }) // main's packages, which the run copies
  sh(d, 'checkout', '-qb', 'adds'); write(d, { 'web/package.json': '{"name":"web","version":"1.0.0","scripts":{"test":"node --test"},'
    + '"dependencies":{"b456-dep":"file:../dep","b456-extra":"file:../extra"}}', 'web/b.test.js': `${TEST}t.test('extra',()=>a.equal(require('b456-extra'),7))\n` })
  sh(d, 'commit', '-qam', 'extra'); sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'extra test'); sh(d, 'checkout', '-q', 'main')
  const r = await testCombined(d, 'main', 'adds', 'W2', null) // with only the copy, `Cannot find module 'b456-extra'`
  assert.equal(r.kind, 'pass', JSON.stringify(r)); assert.equal(sh(d, 'status', '--porcelain'), '')
})
test('CI really has the sandbox: these tests can\'t quietly go back to being skipped', { skip: process.env.CI ? false : 'only matters in CI' }, () => assert.equal(problem, null))

test('runSandboxed: the tests can use their own folder and localhost, and nothing of the user\'s', boxed, async () => {
  const d = dir({}), run = (cmd: string, network = false) => runSandboxed(d, cmd, { network, timeoutMs: 20_000 })
  assert.equal((await run('echo hi > own.txt && cat own.txt')).output, 'hi')
  assert.notEqual((await run('echo x > "$HOME/hq-sandbox-probe"')).code, 0)
  assert.equal(fs.existsSync(path.join(os.homedir(), 'hq-sandbox-probe')), false)
  const secrets = await run('ls "$HOME/.ssh"'); assert.notEqual(secrets.code, 0); assert.match(secrets.output, /not permitted|permission denied/i)
  for (const f of SECRETS) for (const network of [false, true]) assert.doesNotMatch((await run(`cat "$HOME/${f}"`, network)).output, /secret/, f)
  assert.equal((await run('env | grep -c -E "GH_TOKEN|ANTHROPIC|HQ_|TMUX"')).output, '0')
  assert.notEqual((await run('curl -sS -m 3 https://github.com')).code, 0)
  assert.equal((await run(`node -e "const s=require('net').createServer((c)=>c.end('here')).listen(0,'127.0.0.1',()=>require('net').connect(s.address().port,'127.0.0.1')
    .on('data',(b)=>{console.log(String(b));s.close()}))"`)).output, 'here')
  const t = await runSandboxed(d, 'sleep 30', { network: false, timeoutMs: 300 }); assert.equal(t.timedOut, true); assert.notEqual(t.code, 0)
})

// Bug 150: a listen that fails rejects, and the servers close whatever the checks do: one left open kept the test file, and the run, from ever ending.
// What failed was the made-up home's socket: from a checkout in a deep folder its path was longer than a socket's can be (104 bytes on macOS).
const listen = (file: string): Promise<net.Server> => new Promise((resolve, reject) => { fs.mkdirSync(path.dirname(file), { recursive: true })
  const s = net.createServer((c) => c.end('reached')).once('error', (e: NodeJS.ErrnoException) => reject(e.code !== 'EINVAL' ? e
    : new Error(`can't listen on ${file}: its ${Buffer.byteLength(file)} bytes are likely too long for a socket's path (104 on macOS); run from a shorter folder`, { cause: e })))
  s.listen(file, () => resolve(s)) })
// Bug 317: so on a Mac a socket whose path is too long is listened on and dialled through a short link to its folder (under /tmp, where the sandbox
// has no rule of its own for sockets); the socket itself stays where it was. Not on Linux: a run there has its own /tmp, which would hide the link,
// so the test would pass for the wrong reason. A deep checkout still fails there, saying why (Linux allows 108 bytes).
const links: string[] = []; after(() => { for (const l of links) fs.rmSync(l, { recursive: true, force: true }) })
const shortPath = (file: string): string => {
  if (Buffer.byteLength(file) < 104 || process.platform !== 'darwin') return file
  const l = fs.mkdtempSync(path.join(process.env.HQ_SHORT_TMPDIR ?? '/tmp', 'hq-sock-')); links.push(l)
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.symlinkSync(path.dirname(file), path.join(l, 'to')); return path.join(l, 'to', path.basename(file))
}
/** What a socket answers outside the sandbox: each one the sandbox holds must be one a program could otherwise reach. */
const reach = (file: string): Promise<string> => new Promise((resolve) => { let out = ''
  net.connect(file).on('data', (b) => { out += String(b) }).on('end', () => resolve(out)).on('error', (e) => resolve(String(e))) })
test('runSandboxed: another program\'s socket is out of reach, network on or off; the run\'s own works', boxed, async () => {
  const d = dir({}), tmux = shortPath(path.join(tmp, 'tmux.sock')), docker = shortPath(path.join(home, '.docker', 'd.sock')), servers: net.Server[] = []
  const dial = (file: string, network: boolean) => runSandboxed(d, `node -e "require('net').connect(${JSON.stringify(JSON.stringify(file)).slice(1, -1)})
    .on('data',(b)=>console.log(String(b)))"`, { network, timeoutMs: 10_000 })
  try {
    for (const file of [tmux, docker]) { servers.push(await listen(file)); assert.equal(await reach(file), 'reached', file) }
    for (const file of [tmux, docker]) for (const network of [false, true]) assert.doesNotMatch((await dial(file, network)).output, /reached/, `${file} network ${network}`)
  } finally { servers.forEach((s) => s.close()) }
  const own = await runSandboxed(d, `node -e "const s=require('net').createServer((c)=>c.end('here')).listen('own.sock',()=>require('net').connect('own.sock')
    .on('data',(b)=>{console.log(String(b));s.close()}))"`, { network: false, timeoutMs: 10_000 })
  assert.equal(own.output, 'here')
})

// Bug 374: HQ runs its copy of an app on another port when the project's hard-wired one is in use (testports.ts), and the run is refused the old one, where
// somebody else's server answers (the user's preview, with their data). Linux: a run has a network of its own, with nothing of the machine's on it.
const PROBE = `const net = require('net'), port = Number(process.argv[2])
const call = (host, p) => new Promise((r) => { let out = ''; const c = net.connect({ host, port: p }); c.on('data', (b) => { out += b }); c.on('end', () => r(out)); c.on('error', (e) => r(e.code)) })
const listen = (host) => new Promise((r) => { const s = net.createServer(); s.on('error', (e) => r(e.code)); s.listen(port, host, () => s.close(() => r('listening'))) })
;(async () => {
  console.log('call 127.0.0.1:', await call('127.0.0.1', port))
  for (const h of ['127.0.0.1', '0.0.0.0', '::1', '::']) console.log('listen ' + h + ':', await listen(h))
  const own = net.createServer((c) => c.end('here')); own.listen(0, '127.0.0.1', async () => { console.log('own:', await call('127.0.0.1', own.address().port)); own.close() })
})()
`
test('Bug 374: a run is refused the port HQ moved its copy of the app off, to call or to listen on, and every other localhost port still works',
  { skip: boxed.skip || (process.platform === 'darwin' ? false : 'macOS only: on Linux a run has a network of its own') }, async () => {
    const held = net.createServer((c) => c.end('the preview')); await new Promise<void>((r) => held.listen(0, '127.0.0.1', r))
    const port = (held.address() as net.AddressInfo).port, d = dir({ 'probe.js': PROBE })
    const probe = async (block?: number[]) => (await runSandboxed(d, `node probe.js ${port}`, { network: false, timeoutMs: 20_000, block })).output.split('\n')
    try {
      const open = await probe()
      assert.equal(open[0], 'call 127.0.0.1: the preview'); assert.equal(open.at(-1), 'own: here') // with no block the run reaches whoever has the port
      assert.deepEqual(await probe([port]), ['call 127.0.0.1: EPERM', 'listen 127.0.0.1: EPERM', 'listen 0.0.0.0: EPERM', 'listen ::1: EPERM', 'listen ::: EPERM', 'own: here'])
      assert.equal((await probe([port + 1]))[0], 'call 127.0.0.1: the preview', 'only the ports named')
      // the install step has the whole network, and runs no app: nothing is blocked there
      assert.equal((await runSandboxed(d, `node probe.js ${port}`, { network: true, timeoutMs: 20_000, block: [port] })).output.split('\n')[0], 'call 127.0.0.1: the preview')
    } finally { held.close() }
  })

test('runSandboxed: `open` can\'t start a program outside the sandbox', { skip: boxed.skip || (process.platform === 'darwin' ? false : 'macOS only') }, async () => {
  const app = path.join(tmp, 'Probe.app'), marker = path.join(home, 'escaped'); fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true })
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>run</string><key>CFBundleIdentifier</key><string>hq.test.probe</string>'
    + '<key>CFBundlePackageType</key><string>APPL</string><key>LSBackgroundOnly</key><true/></dict></plist>')
  fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'run'), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`, { mode: 0o755 })
  const r = await runSandboxed(dir({}), `open -g ${JSON.stringify(app)}`, { network: false, timeoutMs: 10_000 })
  await new Promise((f) => setTimeout(f, 1500)) // real-time: macOS starts an app some time after `open` has returned, and nothing shows that it won't
  assert.equal(fs.existsSync(marker), false, `open: ${r.code} ${r.output}`)
})

// Bug 431: pnpm 12 installed before `pnpm test` by itself, and with the network off it retried for 70 s and failed (an install it started emptied the
// node_modules HQ copied in). Runs with the network off tell it not to; the install step, with the network on, is left as it was.
test('Bug 431: a run with the network off tells pnpm not to install or fetch pnpm before a script; the install step isn\'t told', boxed, async () => {
  const say = 'echo "verify=$pnpm_config_verify_deps_before_run pm=$pnpm_config_pm_on_fail"', d = dir({})
  assert.equal((await runSandboxed(d, say, { network: false, timeoutMs: 20_000 })).output, 'verify=false pm=ignore')
  assert.equal((await runSandboxed(d, say, { network: true, timeoutMs: 20_000 })).output, 'verify= pm=')
  assert.equal((await runSandboxed(d, 'env | grep -c "^npm_config_verify\\|^npm_config_pm"', { network: false, timeoutMs: 20_000 })).output, '0') // npm warns about those
  const bin = fs.mkdtempSync(path.join(tmp, 'cache', 'pn12-')), log = path.join(bin, 'log') // a stand-in for pnpm 12 that installs before a script unless told not to
  fs.writeFileSync(path.join(bin, 'pnpm'), `#!/bin/sh\necho "$1 verify=$pnpm_config_verify_deps_before_run" >> "${log}"\n[ "$1" = install ] && mkdir -p node_modules && exit 0\n`
    + '[ "$pnpm_config_verify_deps_before_run" = false ] || { echo "WARN GET https://registry.npmjs.org/ms error (ENOTFOUND)"; exit 1; }\nexec node --test\n', { mode: 0o755 })
  const r0 = fs.mkdtempSync(path.join(tmp, 'r-')); sh(r0, 'init', '-q', '-b', 'main')
  write(r0, { '.gitignore': 'node_modules/\n.claude/\n', 'package.json': DEPS, 'pnpm-lock.yaml': '', 'a.test.js': `${TEST}t.test('one',()=>a.ok(1))` })
  sh(r0, 'add', '.'); sh(r0, 'commit', '-qm', 'base')
  const r = await withPath(`${bin}${path.delimiter}${process.env.PATH}`, () => testBase(r0, 'main', 'B431', null))
  assert.equal(r.kind, 'pass', JSON.stringify(r)); assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['install verify=', 'test verify=false'])
})

test('bwrapArgs: what\'s hidden is mounted after what\'s writable, and only the install step has the network', () => {
  const a = bwrapArgs(tmp, { network: false }), hideAt = a.indexOf(path.join(fs.realpathSync(home), '.ssh'))
  assert.ok(a.indexOf('--ro-bind') === 0 && a.indexOf('--tmpfs') < a.indexOf('--bind') && a.indexOf('--bind') < hideAt)
  assert.equal(a.includes('--share-net'), false); assert.equal(bwrapArgs(tmp, { network: true }).includes('--share-net'), true)
  assert.equal(a.at(-2), '--chdir'); assert.ok(a.includes('--die-with-parent') && a.includes('--unshare-all'))
})
test('sandboxProblem: says what to do, in words, when the sandbox won\'t start, and looks again next time', async () => {
  process.env.HQ_SANDBOX_BIN = 'hq-no-such-sandbox'
  try { assert.match((await sandboxProblem()) ?? '', /bubblewrap|sandbox/) } finally { delete process.env.HQ_SANDBOX_BIN }
  assert.equal(await sandboxProblem(), problem)
})

function mismatch(): string {
  const d = fs.mkdtempSync(path.join(tmp, 'r-')); sh(d, 'init', '-q', '-b', 'main')
  write(d, { 'package.json': '{"scripts":{"test":"node --test"}}', '.gitignore': '.claude/\n', 'server.js': "exports.item=()=>({name:'apples'})\n", 'screen.js': 'exports.label=(i)=>i.name\n',
    'test/join.test.js': `${TEST}t.test('join',()=>{const {item}=require('../server'),{label}=require('../screen');a.ok(!label(item()).includes('undefined'))})\n` })
  sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'base')
  sh(d, 'switch', '-qc', 'a'); write(d, { 'server.js': "exports.item=()=>({name:'apples',dueDate:'2027'})\n" }); sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'server sends dueDate')
  sh(d, 'switch', '-q', 'main'); sh(d, 'switch', '-qc', 'b'); write(d, { 'screen.js': "exports.label=(i)=>i.name+' '+(i.expiresOn??(i.dueDate?undefined:''))\n" }); sh(d,
    'add', '.'); sh(d, 'commit', '-qm', 'screen reads expiresOn')
  sh(d, 'switch', '-q', 'main'); return d
}
test('testCombined: passes alone, fails together with no git conflict, and leaves main and the checkout alone', boxed, async () => {
  const d = mismatch(), tip = sh(d, 'rev-parse', 'main')
  assert.equal((await testCombined(d, 'main', 'a', 'T1', null)).kind, 'pass')
  assert.equal((await testCombined(d, 'main', 'b', 'T2', null)).kind, 'pass')
  sh(d, 'merge', '-q', '--no-edit', 'a') // T1 merged; T2 hasn't moved, but main has
  const r = await testCombined(d, 'main', 'b', 'T2', null)
  assert.equal(r.kind, 'fail'); assert.match((r as { output: string }).output, /join/)
  assert.equal((await testBase(d, 'main', 'T2', null)).kind, 'pass') // the ticket's fault, not main's
  assert.notEqual(sh(d, 'rev-parse', 'main'), tip); assert.equal(sh(d, 'status', '--porcelain'), '')
  assert.equal(sh(d, 'worktree', 'list').split('\n').length, 1); assert.equal(fs.existsSync(testWorktree(d, 'T2')), false)
})

/** main (a.txt) and branch b changing it. */
function oneFile(): string {
  const d = fs.mkdtempSync(path.join(tmp, 'r-')); sh(d, 'init', '-q', '-b', 'main'); write(d, { 'a.txt': '1\n' }); sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'base')
  sh(d, 'switch', '-qc', 'b'); write(d, { 'a.txt': '2\n' }); sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'two'); return d
}
test('testCombined: no tests at all, and a conflict; neither gets as far as running anything', async () => {
  const d = oneFile(); assert.deepEqual(await testCombined(d, 'main', 'b', 'T1', null), { kind: 'no_tests' })
  sh(d, 'switch', '-q', 'main'); write(d, { 'a.txt': '3\n' }); sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'three')
  assert.deepEqual(await testCombined(d, 'main', 'b', 'T1', null), { kind: 'conflicts', files: ['a.txt'] })
})
test('testCombined: the user\'s own command', boxed, async () => {
  const d = oneFile()
  assert.equal((await testCombined(d, 'main', 'b', 'T1', 'grep -q 2 a.txt')).kind, 'pass')
  assert.equal((await testCombined(d, 'main', 'b', 'T1', 'grep -q 3 a.txt')).kind, 'fail')
})
test('Bug 392: a pnpm project\'s run installs and tests with pnpm in the sandbox, its store in the cache; with no pnpm nothing runs, the user\'s command neither', boxed, async () => {
  const d = fs.mkdtempSync(path.join(tmp, 'r-')); sh(d, 'init', '-q', '-b', 'main')
  write(d, { '.gitignore': 'node_modules/\n.claude/\n', 'package.json': DEPS, 'pnpm-lock.yaml': '', 'a.test.js': `${TEST}t.test('one',()=>a.ok(1))` })
  sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'base'); fs.rmSync(pmLog, { force: true })
  const r = await withPath(`${toolBin}${path.delimiter}${process.env.PATH}`, () => testBase(d, 'main', 'P1', null)), store = path.join(tmp, 'cache', 'pnpm-store')
  assert.equal(r.kind, 'pass', JSON.stringify(r)); assert.equal((r as { test: string }).test, 'pnpm test')
  assert.deepEqual(fs.readFileSync(pmLog, 'utf8').trim().split('\n'), [`pnpm install --frozen-lockfile store=${store} pnpm_store=${store}`,
    'pnpm test store= pnpm_store='])
  for (const custom of [null, 'touch "$HOME/../ran.txt"']) {
    const x = await withPath(`${noTools}${path.delimiter}${process.env.PATH!.split(path.delimiter).filter((p) => !fs.existsSync(path.join(p, 'pnpm'))).join(path.delimiter)}`,
      () => testBase(d, 'main', 'P2', custom))
    assert.equal(x.kind, 'error'); assert.match((x as { why: string }).why, /^it uses pnpm .*Install pnpm, then test again\.$/)
  }
  assert.equal(fs.readFileSync(pmLog, 'utf8').trim().split('\n').length, 2); assert.equal(fs.existsSync(testWorktree(d, 'P2-main')), false)
  // Bug 403: the packages there (the main checkout's, copied) and pnpm missing: HQ's own command is `pnpm test`, so nothing runs, never npm in its place, and
  // the words say what the user presses; the user's own command doesn't need pnpm, so it runs
  fs.mkdirSync(path.join(d, 'node_modules'), { recursive: true }); fs.writeFileSync(path.join(d, 'node_modules', '.modules.yaml'), '') // a finished pnpm install (Bug 393)
  const off = `${noTools}${path.delimiter}${process.env.PATH!.split(path.delimiter).filter((p) => !fs.existsSync(path.join(p, 'pnpm'))).join(path.delimiter)}`
  const y = await withPath(off, () => testBase(d, 'main', 'P3', null, null, null, { again: 'press Resume' }))
  assert.equal(y.kind, 'error'); assert.match((y as { why: string }).why, /^it uses pnpm .*so HQ can't run its tests \(pnpm test\)\. Install pnpm, then press Resume\.$/)
  assert.equal((await withPath(off, () => testBase(d, 'main', 'P4', 'node --test'))).kind, 'pass')
  assert.equal(fs.readFileSync(pmLog, 'utf8').trim().split('\n').length, 2)
})
// Bug 454: HQ's look at the app (and the UI tester, the feature map, scenarios, the tester) installed a part with none of the caches a test run gets, so
// Yarn, pnpm and Bun each downloaded everything into a folder of the one run, and pnpm 11/12 put its store in the checkout (node_modules/.pnpm-store)
test('Bug 454: an app made ready to look at installs with the same package caches as a test run, pnpm\'s store by both names', boxed, async () => {
  const wt = dir({ 'web/package.json': DEPS, 'web/pnpm-lock.yaml': '', 'api/package.json': DEPS, 'api/yarn.lock': '' }), store = path.join(tmp, 'cache', 'pnpm-store')
  const part = (name: string, install: string) => ({ name, dir: name, install, run: 'node x.js', port: 'auto' as const })
  const recipe = { parts: [part('web', 'pnpm install --frozen-lockfile'), part('api', 'yarn install --frozen-lockfile')], show: 'web', worktree_files: [], notes: '' }
  fs.rmSync(pmLog, { force: true })
  const got = await withPath(`${toolBin}${path.delimiter}${process.env.PATH}`, () => prepareApp(wt, { recipe, repoPath: wt, how: 'x' }, { signal: new AbortController().signal, run: runSandboxed }))
  assert.equal(got.kind, 'ready', JSON.stringify(got))
  assert.deepEqual(fs.readFileSync(pmLog, 'utf8').trim().split('\n'), [`pnpm install --frozen-lockfile store=${store} pnpm_store=${store}`,
    `yarn install --frozen-lockfile store= pnpm_store=${store}`]) // npm's spelling for a pnpm install only (Bug 450)
})
// Bug 471: a workspace member part (web/) was installed again at every look, as its packages were looked for in web/node_modules, but npm (and Yarn 1,
// Bun) put them in its root's, which HQ copies from the main checkout (worktrees.ts seedPackages)
test('Bug 471: an app made ready to look at skips a workspace member\'s install when its root has the packages; not one outside it, nor with none', async () => {
  const ran: string[] = [], run = async (cwd: string, cmd: string) => { ran.push(`${path.relative(wt, cwd) || '.'}: ${cmd}`); return { code: 0, output: '', timedOut: false } }
  const wt = dir({ 'package.json': '{"workspaces":["web","packages/*"]}', 'package-lock.json': '{}', 'web/package.json': DEPS, 'packages/ui/package.json': DEPS, 'packages/pn/package.json': DEPS,
    'api/package.json': DEPS, 'api/package-lock.json': '{}', 'py/pyproject.toml': '' })
  const part = (name: string, d: string, install: string) => ({ name, dir: d, install, run: 'node x.js', port: 'auto' as const })
  const recipe = { parts: [part('web', 'web', 'npm ci'), part('ui', 'packages/ui', 'yarn install --frozen-lockfile'), part('pn', 'packages/pn', 'pnpm install'),
    part('api', 'api', 'npm ci'), part('py', 'py', 'uv sync')], show: 'web', worktree_files: [], notes: '' }
  const ready = async () => { ran.length = 0; const got = await prepareApp(wt, { recipe, repoPath: wt, how: 'x' }, { signal: new AbortController().signal, run })
    assert.equal(got.kind, 'ready', JSON.stringify(got)); return [...ran] }
  // nothing installed at the root yet: every part installs; the npm member at its root (Bug 479); the Yarn member keeps its own, its root says npm
  const all = ['web: npm ci', 'packages/ui: yarn install --frozen-lockfile', 'packages/pn: pnpm install', 'api: npm ci', 'py: uv sync']
  assert.deepEqual(await ready(), ['.: npm ci', ...all.slice(1)])
  // the root's packages, copied from main: the npm and Yarn members have theirs; pnpm keeps a member's in its own folder; api isn't a member; uv always runs
  fs.mkdirSync(path.join(wt, 'node_modules'))
  assert.deepEqual(await ready(), all.slice(2))
  assert.deepEqual(await ready(), all.slice(2)) // and again at the next look
  fs.mkdirSync(path.join(wt, 'packages/pn/node_modules')); assert.deepEqual(await ready(), all.slice(3)) // pnpm's own, as before
  fs.writeFileSync(path.join(wt, 'package.json'), '{"workspaces":["web"]}') // packages/ui no longer listed: it installs again
  assert.deepEqual(await ready(), [all[1], ...all.slice(3)])
})
// Bug 479: a member whose root had nothing installed yet ran its own install in its folder, where HQ's sandbox let it write; npm writes at the root, so it
// failed with EPERM (the UI tester, the feature map, the tester or scenarios in a checkout of a main with no node_modules). It now gets the install HQ's own
// test run gives it, run from the checkout: the root's, once for all its members. A part that isn't a member, or whose tool isn't its root's, keeps its own
test('Bug 479: a workspace member with nothing installed at its root installs there, as HQ\'s test run does; once for two members; others keep theirs', async () => {
  const ran: string[] = [], wt = dir({ 'package.json': '{"workspaces":["web","admin"]}', 'package-lock.json': '{}', 'web/package.json': DEPS, 'admin/package.json': DEPS,
    'api/package.json': DEPS, 'api/package-lock.json': '{}', 'apps/package.json': '{"workspaces":["site"]}', 'apps/site/package.json': DEPS,
    'y/package.json': '{"workspaces":["app"]}', 'y/yarn.lock': '', 'y/app/package.json': DEPS, 'b/package.json': '{"workspaces":["app"]}', 'b/bun.lock': '',
    'b/app/package.json': DEPS }); sh(wt, 'init', '-q') // a checkout, as HQ's are: a member's tool is read up to it (apprun.ts checkoutOf)
  let fail = false
  const run = async (cwd: string, cmd: string) => { // the install makes node_modules where its tool would: the folder it changes to, else where it starts
    ran.push(`${path.relative(wt, cwd) || '.'}: ${cmd}`); fs.mkdirSync(path.join(cwd, /^\(cd "([^"]+)"/.exec(cmd)?.[1] ?? '.', 'node_modules'), { recursive: true })
    return { code: fail ? 1 : 0, output: '', timedOut: false }
  }
  const part = (d: string, install: string) => ({ name: d, dir: d, install, run: 'node x.js', port: 'auto' as const })
  const ready = (parts: ReturnType<typeof part>[]) => withPath(`${toolBin}${path.delimiter}${process.env.PATH}`, async () => { ran.length = 0
    const got = await prepareApp(wt, { recipe: { parts, show: parts[0]!.name, worktree_files: [], notes: '' }, repoPath: wt, how: 'x' }, { signal: new AbortController().signal, run })
    return { got, ran: [...ran] } })
  // two npm members: the root's `npm ci` (its lockfile), once; api isn't a member: its own, in its folder
  assert.deepEqual((await ready([part('web', 'npm ci'), part('admin', 'npm ci'), part('api', 'npm ci')])).ran, ['.: npm ci', 'api: npm ci'])
  // a root inside the checkout with no lockfile: `npm install` there; Yarn's and Bun's members: their root's install
  assert.deepEqual((await ready([part('apps/site', 'npm install --no-package-lock')])).ran, ['.: (cd "apps" && npm install)'])
  assert.deepEqual((await ready([part('y/app', 'yarn install --frozen-lockfile'), part('b/app', 'bun install --frozen-lockfile')])).ran,
    ['.: (cd "y" && yarn install --frozen-lockfile)', '.: (cd "b" && bun install --frozen-lockfile)'])
  // the recipe names another tool than the root's: its own command, as before. A failed install names the command HQ ran
  for (const d of ['node_modules', 'y/node_modules']) fs.rmSync(path.join(wt, d), { recursive: true })
  assert.deepEqual((await ready([part('y/app', 'npm install')])).ran, ['y/app: npm install'])
  fs.rmSync(path.join(wt, 'y/app/node_modules'), { recursive: true }); fail = true
  const { got } = await ready([part('web', 'npm ci')])
  assert.equal(got.kind, 'no_start'); assert.equal((got as { why: string }).why, 'installing its web part failed (`npm ci`)')
})
// Bug 479 in HQ's real sandbox, with real npm: the root's install works there. (The member's own failed with EPERM in a checkout of the user's project; on
// macOS this test's temp folder is one the sandbox lets every run write, so only the test above tells the two apart there.)
test('Bug 479: a workspace member\'s packages install in HQ\'s sandbox with nothing installed at its root (real npm)', boxed, async () => {
  const wt = dir({ 'package.json': '{"name":"b479shop","private":true,"workspaces":["web"]}', '.npmrc': 'audit=false\nfund=false\n', 'dep/package.json': '{"name":"b479-dep","version":"1.0.0"}',
    'dep/index.js': 'module.exports = 1\n', 'web/package.json': '{"name":"web","version":"1.0.0","dependencies":{"b479-dep":"file:../dep"}}' })
  execFileSync('npm', ['install', '--package-lock-only', '--offline', '--no-audit', '--no-fund'], { cwd: wt, stdio: 'ignore' })
  const recipe = { parts: [{ name: 'web', dir: 'web', install: 'npm ci', run: 'node x.js', port: 'auto' as const }], show: 'web', worktree_files: [], notes: '' }
  const got = await prepareApp(wt, { recipe, repoPath: wt, how: 'x' }, { signal: new AbortController().signal, run: runSandboxed })
  assert.equal(got.kind, 'ready', JSON.stringify(got)); assert.ok(fs.existsSync(path.join(wt, 'node_modules', 'b479-dep', 'index.js')))
})
// A rule with no check gets broken: every sandboxed run with the network on is an install, and each one gets the caches
test('Bug 454: every sandboxed run with the network on is given toolCaches', () => {
  const src = import.meta.dirname, files = fs.readdirSync(src).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  const runs = files.flatMap((f) => fs.readFileSync(path.join(src, f), 'utf8').split('\n').filter((l) => /network: true\b/.test(l)).map((l) => `${f}: ${l.trim()}`))
  assert.ok(runs.length >= 4 && runs.some((r) => r.startsWith('smoke.ts')), runs.join('\n'))
  assert.deepEqual(runs.filter((r) => !/\btoolCaches\(/.test(r)), [])
})
// Bug 411: a repo split into folders ran as one command, and one suite's output was read as the whole run's. HQ takes the command it builds apart again
// and runs each folder's suite as a part of its own.
test('Bug 411: testParts reads the parts back from the command detectTests builds, and from no other', () => {
  const two = detectTests(dir({ 'admin/package.json': '{"scripts":{"test":"x"}}', 'web/package.json': '{"scripts":{"test":"y"}}' }))!.test
  assert.deepEqual(testParts(two), [{ dir: 'admin', run: 'npm test' }, { dir: 'web', run: 'npm test' }])
  assert.deepEqual(testParts(' (cd "my app" && bun run test) && (cd "x" && yarn test) '), [{ dir: 'my app', run: 'bun run test' }, { dir: 'x', run: 'yarn test' }])
  for (const c of ['npm test', 'cd web && npm test', '(cd web && npm test)', '(cd "web" && npm test) && npm run lint', '(cd "web" && npm test) || (cd "admin" && npm test)',
    '(cd "web/app" && npm test)', '(cd ".." && npm test)', '(cd "$HOME" && npm test)', '(cd "web" && npm test -- src/api.test.ts)', '(cd "web" && uv run pytest -v)', ''])
    assert.equal(testParts(c), null, c)
})
const PKG = '{"scripts":{"test":"node --test"}}'
const splitRepo = (files: Record<string, string>): string => { const d = fs.mkdtempSync(path.join(tmp, 'r-')); sh(d, 'init', '-q', '-b', 'main')
  write(d, { '.gitignore': 'node_modules/\n.claude/\n', ...files }); sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'base'); return d }
const API = { 'api/package.json': PKG, 'api/users.test.js': `${TEST}t.test('lists the users',()=>a.ok(1))` }
const WEB = { 'web/package.json': PKG, 'web/list.test.js': `${TEST}t.test('shows the list',()=>a.ok(1))` }
const named = (name: string, file: string) => ({ criterion: 'A1', name, file })
test('Bug 411: a repo split into folders runs one part at a time, and each part\'s output answers for its own folder\'s tests', boxed, async () => {
  const d = splitRepo({ ...API, ...WEB }), CMD = '(cd "api" && npm test) && (cd "web" && npm test)'
  const tests = [named('lists the users', 'api/users.test.js'), named('shows the list', 'web/list.test.js'), named('removes a user', 'api/users.test.js'), named('opens the app', 'mobile/app.test.js')]
  const watch = { names: tests.map((t) => t.name), files: tests.map((t) => t.file) }
  for (const custom of [null, CMD]) { // the command HQ builds, and the same one saved by the user as theirs
    const r = await testCombined(d, 'main', 'main', 'S1', custom, null, null, { watch })
    assert.equal(r.kind, 'pass', JSON.stringify(r)); if (r.kind !== 'pass') return
    assert.equal(r.test, CMD); assert.deepEqual(r.counts, { passed: 2, failed: 0, skipped: 0 }) // both parts' counts
    assert.deepEqual(r.names.parts, [{ dir: 'api', prints: true }, { dir: 'web', prints: true }])
    assert.match(r.output, /^\$ \(cd "api" && npm test\)\n[^]*lists the users[^]*\n\n\$ \(cd "web" && npm test\)\n[^]*shows the list/)
    assert.deepEqual(tests.map((t) => confirm(t, r.names)), ['passed', 'passed', 'not_run', 'not_run'])
    assert.deepEqual(tests.map((t) => outsideParts(t, r.names.parts)), [false, false, false, true]) // mobile/ is in no part's folder
  }
  // the user's own command, which HQ can't take apart, runs whole as before
  const own = await testCombined(d, 'main', 'main', 'S2', 'cd api && npm test && cd ../web && npm test', null, null, { watch })
  assert.equal(own.kind, 'pass', JSON.stringify(own)); assert.equal((own as { names: { parts?: unknown } }).names.parts, undefined)
})
test('Bug 411: the first part that fails ends the run and is named by its own command; a quiet part\'s tests don\'t read "never ran"', boxed, async () => {
  const bad = splitRepo({ 'api/package.json': PKG, 'api/users.test.js': `${TEST}t.test('lists the users',()=>a.equal(1,2))`, ...WEB })
  const f = await testBase(bad, 'main', 'S3', null)
  assert.equal(f.kind, 'fail', JSON.stringify(f)); if (f.kind !== 'fail') return
  assert.equal(f.test, '(cd "api" && npm test)'); assert.match(`${f.earlier}\n${f.output}`, /lists the users/); assert.doesNotMatch(`${f.earlier}\n${f.output}`, /shows the list/) // web/ never ran
  // web/ prints no test names at all; api/ lists its own. Each is judged by its own output
  const quiet = splitRepo({ ...API, 'web/package.json': '{"scripts":{"test":"node check.js"}}', 'web/check.js': 'console.log("all good")' })
  const tests = [named('removes a user', 'api/users.test.js'), named('shows the list', 'web/list.test.js')]
  const r = await testCombined(quiet, 'main', 'main', 'S4', null, null, null, { watch: { names: tests.map((t) => t.name), files: tests.map((t) => t.file) } })
  assert.equal(r.kind, 'pass', JSON.stringify(r)); if (r.kind !== 'pass') return
  assert.deepEqual(r.names.parts, [{ dir: 'api', prints: true }, { dir: 'web', prints: false }]); assert.deepEqual(tests.map((t) => confirm(t, r.names)), ['not_run', 'unconfirmed'])
})
test('Bug 411: the parts share one time limit, and the part it runs out in says so', boxed, async () => {
  const d = dir({ 'a/t.js': 'setTimeout(() => console.log("a done"), 1500)', 'b/t.js': 'setTimeout(() => console.log("b done"), 30000)' })
  const t0 = Date.now(), r = await runParts(d, [{ dir: 'a', run: 'node t.js' }, { dir: 'b', run: 'node t.js' }], { timeoutMs: 4000 })
  assert.equal(r.timedOut, true); assert.equal(r.cmd, '(cd "b" && node t.js)'); assert.ok(Date.now() - t0 < 25_000, 'b was stopped when the shared limit ran out')
  const none = await runParts(d, [{ dir: 'a', run: 'node t.js' }, { dir: 'a', run: 'node t.js' }], { timeoutMs: 1 }) // nothing left before the first part: it never starts
  assert.equal(none.timedOut, true); assert.equal(none.code, null)
})
// Bug 426: a test command that exits 0 though a test failed (`mocha || true`) passed HQ's check: "`npm test` passed: 1 passed, 1 failed". HQ goes by the
// counts its output gives then. Real runners' output (testdata/bug426) printed by a command that exits 0, as `|| true` makes it
const cap426 = (name: string): string => fs.readFileSync(path.join(import.meta.dirname, 'testdata', 'bug426', `${name}.txt`), 'utf8')
const RUNNERS_426 = ['mocha-11.8.0', 'jest-30.1.2', 'vitest-4.1.11', 'pytest-9.2.0', 'node-25.4.0', 'unittest-3.14']
test('Bug 426: failedAnyway: only a run that exited 0 with a failed test in its counts; skipped, pending, todo and expected failures are none', () => {
  assert.deepEqual(failedAnyway({ code: 0, summary: ['1 passing (2ms)', '1 failing'] }), { passed: 1, failed: 1, skipped: 0 })
  assert.deepEqual(failedAnyway({ code: 0, summary: ['ℹ pass 2', 'ℹ fail 0', 'ℹ cancelled 1'] }), { passed: 2, failed: 1, skipped: 0 }, 'node: a test cancelled')
  for (const summary of [['2 passing (2ms)', '1 pending'], ['2 passed, 1 skipped, 1 xfailed, 1 xpassed in 0.01s'], ['Tests:       1 skipped, 1 todo, 3 passed, 5 total'],
    ['Ran 4 tests in 0.000s', 'OK (skipped=1, expected failures=1)'], ['test result: ok. 3 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.00s'], [], null])
    assert.equal(failedAnyway({ code: 0, summary }), null, JSON.stringify(summary))
  assert.equal(failedAnyway({ code: 1, summary: ['1 failing'] }), null, 'a run that failed anyway is a plain failure')
  assert.equal(failedAnyway({ code: null, summary: ['1 failing'] }), null, 'nor a run that was stopped')
  assert.equal(exitedAnyway({ test: 'npm test', exit0: { passed: 1, failed: 1, skipped: 1 } }), ' (`npm test` exited 0 all the same, but its output says 1 passed, 1 failed, 1 skipped)')
  assert.equal(exitedAnyway({ test: 'npm test' }), '')
})
test('Bug 426: a command that exits 0 but prints a failed test fails, and says it exited 0; the same runner with none failed passes', boxed, async () => {
  const files = Object.fromEntries(RUNNERS_426.flatMap((r) => ['fail', 'pass'].map((k) => [`out/${r}-${k}.txt`, cap426(`${r}-${k}`)])))
  const d = splitRepo(files)
  for (const r of RUNNERS_426) {
    const f = await testBase(d, 'main', `X-${r}`, `cat out/${r}-fail.txt; true`)
    assert.equal(f.kind, 'fail', `${r}: ${JSON.stringify(f)}`); if (f.kind !== 'fail') return
    assert.equal(f.exit0?.failed, 1, r); assert.equal(f.hung, false); assert.equal(f.test, `cat out/${r}-fail.txt; true`)
    assert.match(exitedAnyway(f), /^ \(`cat out\/.*` exited 0 all the same, but its output says \d+ passed, 1 failed/)
    const p = await testBase(d, 'main', `Y-${r}`, `cat out/${r}-pass.txt; true`)
    assert.equal(p.kind, 'pass', `${r}: ${JSON.stringify(p)}`); assert.equal((p as { counts: { failed: number } }).counts.failed, 0)
  }
  const plain = await testBase(d, 'main', 'Z1', 'cat out/mocha-11.8.0-fail.txt; exit 1') // a failure HQ always saw: no exit0 on it
  assert.equal(plain.kind, 'fail'); assert.equal((plain as { exit0?: unknown }).exit0, undefined)
})
test('Bug 426: a part that exits 0 with a failed test ends a run made of parts, named by its own command; the next part never runs', boxed, async () => {
  const d = splitRepo({ 'api/package.json': '{"scripts":{"test":"node --test || true"}}', 'api/users.test.js': `${TEST}t.test('lists the users',()=>a.equal(1,2))`, ...WEB })
  const f = await testBase(d, 'main', 'S9', null)
  assert.equal(f.kind, 'fail', JSON.stringify(f)); if (f.kind !== 'fail') return
  assert.equal(f.test, '(cd "api" && npm test)'); assert.deepEqual(f.exit0, { passed: 0, failed: 1, skipped: 0 })
  assert.match(`${f.earlier}\n${f.output}`, /lists the users/); assert.doesNotMatch(`${f.earlier}\n${f.output}`, /shows the list/)
})
test('Bug 411: rulesSkip lists the test files the found command runs nothing of, from git\'s own list', async () => {
  const d = splitRepo({ ...WEB, 'backend/pyproject.toml': '[project]\nname = "x"\n', 'backend/tests/test_app.py': 'def test_a(): pass\n', 'backend/tests/test_b.py': '',
    'web/node_modules/x/x.test.js': '', 'notes/todo.md': '' })
  assert.equal(detectTests(d)!.test, '(cd "web" && npm test)') // the rules stop at the folder with a test script
  assert.deepEqual(await rulesSkip(d), [{ dir: 'backend', kind: 'python', count: 2, example: 'backend/tests/test_app.py' }])
  assert.deepEqual(await rulesSkip(splitRepo({ ...API, ...WEB })), []); assert.deepEqual(await rulesSkip(dir({ 'a.test.js': '' })), []) // all run; and a folder that is no repo
})

// Bug 411: a project's saved test steps (teststepsstore.ts): what a helper worked out and HQ checked. They come before the rules.
test('Bug 411: saved test steps run part by part, each part installing first; a part with no tests on the commit is left out, and a failed install is named', boxed, async () => {
  const d = splitRepo({ ...WEB, 'api/app.js': '', 'api/tests/api.test.js': `${TEST}t.test('answers',()=>a.ok(require('node:fs').existsSync('installed.txt')))`, 'tools/README.md': '' })
  const part = (dir: string, test: string, more: { install?: string; tests?: boolean } = {}) => ({ dir, test, tests: true, engineers: true, ...more })
  const steps = { parts: [part('api', 'node --test', { install: 'echo ok > installed.txt' }), part('web', 'npm test'), part('tools', 'node --test')] }
  const r = await testBase(d, 'main', 'K1', null, null, null, { steps })
  assert.equal(r.kind, 'pass', JSON.stringify(r)); if (r.kind !== 'pass') return
  assert.equal(r.test, '(cd "api" && node --test) && (cd "web" && npm test)') // tools/ has no test files on this commit: its part is left out
  assert.deepEqual(r.parts, [{ dir: 'api', cmd: '(cd "api" && node --test)', counts: { passed: 1, failed: 0, skipped: 0 } },
    { dir: 'web', cmd: '(cd "web" && npm test)', counts: { passed: 1, failed: 0, skipped: 0 } }])
  assert.deepEqual(r.names.parts, [{ dir: 'api', prints: true }, { dir: 'web', prints: true }]); assert.deepEqual(r.counts, { passed: 2, failed: 0, skipped: 0 })
  // a part HQ saw no test files under when it checked the steps always runs; a part at the project's root runs bare
  const root = await testBase(d, 'main', 'K2', null, null, null, { steps: { parts: [part('.', 'node --test web/list.test.js'), part('tools', 'echo "✔ ok (1ms)"', { tests: false })] } })
  assert.equal(root.kind, 'pass', JSON.stringify(root)); assert.equal((root as { test: string }).test, 'node --test web/list.test.js && (cd "tools" && echo "✔ ok (1ms)")')
  // an install that fails ends the run, by its own command
  const bad = await testBase(d, 'main', 'K3', null, null, null, { steps: { parts: [part('web', 'npm test'), part('api', 'node --test', { install: 'echo "no such package" >&2; exit 3' })] } })
  assert.equal(bad.kind, 'fail', JSON.stringify(bad)); if (bad.kind !== 'fail') return
  assert.equal(bad.test, '(cd "api" && echo "no such package" >&2; exit 3)'); assert.match(bad.output, /no such package/); assert.equal(bad.hung, undefined)
  // the user's own command says what to test; the saved steps still install what it needs first, and it runs whole
  const own = await testBase(d, 'main', 'K4', 'cd api && node --test', null, null, { steps })
  assert.equal(own.kind, 'pass', JSON.stringify(own)); assert.equal((own as { names: { parts?: unknown } }).names.parts, undefined)
  assert.equal((await testBase(d, 'main', 'K5', 'cd api && node --test', null, null)).kind, 'fail') // without the steps nothing installs it
  // steps with no part that applies here: the rules decide, as before
  const none = await testBase(d, 'main', 'K6', null, null, null, { steps: { parts: [part('tools', 'node --test')] } })
  assert.equal(none.kind, 'pass', JSON.stringify(none)); assert.equal((none as { test: string }).test, '(cd "web" && npm test)')
})

const noCargo = (() => { try { execFileSync('cargo', ['--version'], { stdio: 'ignore' }); return false } catch { return 'no cargo here' } })()
test('Bug 58: a Rust project with a dependency installs and tests in the sandbox, and nothing lands in ~/.cargo', { skip: boxed.skip || noCargo }, async () => {
  const d = fs.mkdtempSync(path.join(tmp, 'r-')); sh(d, 'init', '-q', '-b', 'main')
  write(d, { '.gitignore': '.claude/\ntarget/\n', 'Cargo.toml': '[package]\nname = "t"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nitoa = "1"\n',
    'src/lib.rs': '#[test]\nfn formats() { assert_eq!(itoa::Buffer::new().format(7), "7"); }\n' })
  sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'base')
  const r = await testBase(d, 'main', 'R1', null) // cargo fetch with the network, cargo test without it
  assert.equal(r.kind, 'pass', JSON.stringify(r))
  assert.equal(fs.existsSync(path.join(home, '.cargo', 'registry')), false)
  assert.ok(fs.existsSync(path.join(tmp, 'cache', 'cargo', 'registry')))
})
test('with no sandbox on the machine nothing runs: HQ says so instead of running the tests bare', async () => {
  process.env.HQ_SANDBOX_BIN = 'hq-no-such-sandbox'
  try {
    const d = oneFile(), r = await testCombined(d, 'main', 'b', 'T1', 'touch ran.txt')
    assert.equal(r.kind, 'error'); assert.match((r as { why: string }).why, /wouldn't start/)
    assert.equal((await runSandboxed(d, 'touch ran.txt', { network: false, timeoutMs: 1000 })).sandboxFailed, true); assert.equal(fs.existsSync(path.join(d, 'ran.txt')), false)
  } finally { delete process.env.HQ_SANDBOX_BIN }
})

test('Bug 69: a test run that outlived its backend goes with its folder; its command line doesn\'t name it', async () => {
  const d = mismatch(); const wt = testWorktree(d, 'T8'); fs.mkdirSync(path.dirname(wt), { recursive: true }); sh(d, 'worktree', 'add', '-q', '--detach', wt, 'main')
  const left = spawn('sleep', ['61.8'], { cwd: wt, detached: true, stdio: 'ignore' }), gone = new Promise((r) => left.once('exit', r))
  await sweepTestWorktrees(d)
  assert.equal(await Promise.race([gone.then(() => true), new Promise((r) => setTimeout(() => r(false), 3000))]), true); assert.equal(fs.existsSync(wt), false)
})

test('sweepTestWorktrees: what a stopped backend left behind goes', async () => {
  const d = mismatch(); const wt = testWorktree(d, 'T9'); fs.mkdirSync(path.dirname(wt), { recursive: true }); sh(d, 'worktree', 'add', '-q', '--detach', wt, 'main')
  await sweepTestWorktrees(d); assert.equal(fs.existsSync(wt), false); assert.equal(sh(d, 'worktree', 'list').split('\n').length, 1)
})

test('Bug 81: each run has its own temp folder, and it goes when the run ends, a killed run\'s too', { skip: boxed.skip || (process.platform === 'darwin' ? false : 'macOS only') }, async () => {
  const d = dir({}), mine = path.join(fs.realpathSync(os.tmpdir()), `hq-run-tmp-${process.pid}-`)
  const runs = await Promise.all([runSandboxed(d, 'echo "$TMPDIR" && head -c 1000000 /dev/zero > "$TMPDIR/coverage"', { network: false, timeoutMs: 20_000 }),
    runSandboxed(d, 'echo "$TMPDIR" && touch "$TMPDIR/coverage" && sleep 30', { network: false, timeoutMs: 1500 })])
  assert.equal(runs[0].code, 0, runs[0].output); assert.equal(runs[1].timedOut, true)
  const dirs = runs.map((r) => r.output.split('\n')[0]!)
  assert.notEqual(dirs[0], dirs[1])
  for (const t of dirs) { assert.ok(t.startsWith(mine), t); assert.equal(fs.existsSync(t), false, t) }
})

test('Bug 81: a start-up sweep takes the temp folders of runs whose backend died, and nothing else', async () => {
  const root = fs.realpathSync(os.tmpdir()), dead = spawn('true'); await new Promise((r) => dead.once('exit', r))
  const make = (name: string) => { const f = path.join(root, name); fs.mkdirSync(f, { recursive: true }); fs.writeFileSync(path.join(f, 'coverage'), 'x'); return f }
  const gone = make(`hq-run-tmp-${dead.pid}-x1`), kept = [make(`hq-run-tmp-${process.pid}-x2`), make('hq-run-tmp-1-x3'), make(`hq-run-tmpish-${dead.pid}-x4`)]
  after(() => { for (const f of kept) fs.rmSync(f, { recursive: true, force: true }) })
  assert.ok(sweepRunTmp().includes(path.basename(gone)))
  assert.equal(fs.existsSync(gone), false); for (const f of kept) assert.equal(fs.existsSync(f), true, f)
})

const passing = (n: number, from = 0): string[] => Array.from({ length: n }, (_, i) => `  ✔ case ${from + i} checks a thing (1ms)`)
test('Bug 82: failureLines keeps what names a failure or an error and a few lines after, however the output comes in, and only what\'s before the tail', () => {
  const crash = ["Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'jsdom'", '    at a', '    at b', '    at c']
  const text = `${['▶ list', ...passing(2), ...crash, '    at d', '    at e', ...passing(30)].join('\n')}\n\x1b[31m✖ shows who has it (2ms)\x1b[39m\n${['  AssertionError: 1 == 2',
    ...passing(30, 100)].join('\n')}\n`
  const f = failureLines(); for (let i = 0; i < text.length; i += 7) f.take(text.slice(i, i + 7))
  assert.equal(f.before(text.length), [...crash, '…', '✖ shows who has it (2ms)', '  AssertionError: 1 == 2'].join('\n')) // a pass ends it
  assert.equal(f.before(text.indexOf('\x1b[31m')), crash.join('\n')) // the tail starts at the ✖: it's in there already
  assert.equal(f.before(text.indexOf('Error')), '')
  const logged = Array.from({ length: 30 }, (_, i) => [`Error: connect ECONNREFUSED 127.0.0.1:${3000 + i}`, ...['a', 'b', 'c'].map((x) =>
    `    at ${x} (/app/server/check-a-monitor-that-is-meant-to-be-down.js:1:1)`), ...passing(1, i)].join('\n')).join('\n')
  const g = failureLines(); g.take(`${logged}\n✖ shows the outage (3ms)\n  AssertionError: 1 == 2\n✔ next\n`); const kept = g.before(Infinity)
  assert.match(kept, /✖ shows the outage \(3ms\)\n {2}AssertionError: 1 == 2$/); assert.ok(kept.length < 3000, String(kept.length)) // errors alone: half the room
})
test('Bug 383: failureLines and failedLine read a line as a terminal shows it (mocha --reporter list draws a test over its title)', () => {
  const f = failureLines(); f.take('✖ one fails\n  AssertionError: 1 == 2\n    two: \r  ✔ two: 0ms\n    after a pass\n'); f.take('x\n')
  assert.equal(f.before(Infinity), '✖ one fails\n  AssertionError: 1 == 2')
  assert.equal(failedLine('  one: \r  ✖ one fails (2ms)\n  two: \r  ✔ two: 0ms\n'), '✖ one fails') // the line a user names, as a terminal shows it
})
// Failing runs captured through HQ's own sandbox (bug372capture.mts) on 2026-11-24: mocha 11.8 (spec, list, dot, spec with --color), node 25 --test, vitest 3.2,
// jest 30, go 1.26, cargo 1.88; the project paths renamed /tmp/b391. In testdata/bug391.
const cap391 = (name: string): string => fs.readFileSync(new URL(`./testdata/bug391/${name}.txt`, import.meta.url), 'utf8')
test('Bug 391: failedLine names the first test mocha lists as failing, whatever the reporter, and node\'s and go\'s lines stay as they were', () => {
  for (const r of ['', '-list', '-dot', '-color']) assert.equal(failedLine(cap391(`mocha-11.8.0${r}`)), '1) book list marks a book due soon', r)
  assert.equal(failedLine(cap391('node-25.4.0')), '✖ shows who has the book'); assert.equal(failedLine(cap391('go-1.26.4')), '--- FAIL: TestList (0.00s)')
  // a hook's failure; a title with no ":" line in reach is its first line alone; what comes first in the output wins
  assert.equal(failedLine('  1 failing\n\n  1) shelf\n       "before each" hook for "lends a book":\n     Error: no db\n'), '1) shelf "before each" hook for "lends a book"')
  assert.equal(failedLine('1 failing\n1) shelf\na\nb\nc\nd\ne\nf\ng\nh:\n'), '1) shelf')
  assert.equal(failedLine('✖ first (1ms)\n1 failing\n1) later:\n'), '✖ first')
})
test('Bug 395: failedLine names the first failing test for jest and cargo, and drops vitest\'s time after it', () => {
  assert.equal(failedLine(cap391('jest-30.1.3')), '● book list › marks a book due soon') // was the file: FAIL ./j.jest.js
  assert.equal(failedLine(cap391('cargo-1.88.0')), 'test tests::it_lists ... FAILED') // was error: test failed, to rerun pass `--lib`
  assert.equal(failedLine(cap391('vitest-3.2.4')), '× book list > marks a book due soon') // was … 3ms; its colours went in Bug 391
  // jest: what a test logged isn't a failure; with no heading in reach its ✕ line, timing cut; a suite that didn't run says so; neither: the file
  assert.equal(failedLine('FAIL ./a.test.js\n  ● Console\n    console.log\n      hi\n  ● shelf › lends a book\n    expect(1).toBe(2)'), '● shelf › lends a book')
  assert.equal(failedLine('FAIL ./a.test.js\n  shelf\n    ✓ ok (2 ms)\n    ✕ lends a book (1 ms)\n'), '✕ lends a book')
  assert.equal(failedLine('FAIL ./a.test.js\n  ● Test suite failed to run\n    SyntaxError: x'), '● Test suite failed to run')
  assert.equal(failedLine('FAIL ./a.test.js\nTests: 1 failed'), 'FAIL ./a.test.js')
  // cargo: only its tail kept (the long run's test lines gone): the panic names the test
  const tail = cap391('cargo-1.88.0').split('failures:\n')[1]
  assert.equal(failedLine(tail), "thread 'tests::it_lists' panicked at src/lib.rs:2:37:")
})
test('Bug 395: what the jest, cargo and vitest readings must not catch', () => {
  assert.equal(failedLine('--- FAIL: TestList (0.00s)\nFAIL\tcarp\t0.003s'), '--- FAIL: TestList (0.00s)') // go's FAIL lines aren't jest's
  assert.equal(failedLine('FAILED tests/test_a.py::test_x - assert 1 == 2'), 'FAILED tests/test_a.py::test_x - assert 1 == 2') // pytest's
  assert.equal(failedLine(' FAIL  v.test.mjs > shelf > lends a book\n● not jest'), 'FAIL  v.test.mjs > shelf > lends a book') // vitest's names its test
  assert.equal(failedLine('test tests::ok ... ok\ntest result: ok.'), 'test result: ok.') // a passing cargo test isn't a failure: the last line
  assert.equal(failedLine('✖ times out after 200ms'), '✖ times out after 200ms') // a name's own "ms": only vitest's × time goes
  assert.equal(failedLine('× waits 200ms (3ms)'), '× waits 200ms')
})
test('Bug 391: what failedLine must not read as mocha\'s, and an error\'s name before a stack frame', () => {
  assert.equal(failedLine('1) step one\n2) step two\n  at x (a.js:1:1)'), 'at x (a.js:1:1)') // a numbered line with no "N failing" over it
  assert.equal(failedLine('2 failing\n  AssertionError: 1 == 2\n  at y (b.js:1:1)'), 'AssertionError: 1 == 2') // the list cut off
  assert.equal(failedLine('  TypeError: list.map is not a function\n      at Context.<anonymous> (test/a.js:3:9)'), 'TypeError: list.map is not a function')
})
test('Bug 391: a long mocha run whose failure list starts before the tail keeps its first failure in `earlier`, and failedLine names it', () => {
  const diff = Array.from({ length: 12 }, (_, i) => `      +  "a line of the expected value, number ${i}, long enough to fill the tail"`).join('\n')
  const fail = (n: number) => `  ${n}) book list\n       case ${n}:\n\n      AssertionError [ERR_ASSERTION]: values differ\n${diff}\n      at Context.<anonymous> (test/a.js:${n}:1)\n`
  const text = `${passing(5).join('\n')}\n\n  5 passing (9ms)\n  30 failing\n\n${Array.from({ length: 30 }, (_, i) => fail(i + 1)).join('\n')}`
  const f = failureLines(); for (let i = 0; i < text.length; i += 500) f.take(text.slice(i, i + 500))
  const at = text.length - 8000, tail = text.slice(at)
  assert.ok(!tail.includes('30 failing') && !tail.includes('  1) book list'))
  assert.match(f.before(at), /^30 failing\n\n {2}1\) book list\n {7}case 1:/)
  assert.equal(failedLine(`${f.before(at)}\n${tail}`), '1) book list case 1')
})
test('Bug 82: failReport puts the early failures first, then the end of the output, cut between lines, in about the size asked', () => {
  const output = passing(200).join('\n'), earlier = 'Error: boom\n    at x'
  assert.equal(failReport({ output: 'short', earlier: '' }, 100), 'short'); assert.equal(failReport({ output, earlier: '' }, 50).split('\n')[0], '…')
  const r = failReport({ output, earlier }, 1000)
  assert.ok(r.startsWith('Lines that named a failure or an error, from earlier in the output:\nError: boom\n    at x\n\nThe end of the output:\n…\n  ✔ case'), r)
  assert.ok(r.endsWith('case 199 checks a thing (1ms)')); assert.ok(r.length <= 1100, String(r.length))
  const many = failReport({ output: 'ℹ fail 9', earlier: Array.from({ length: 500 }, (_, i) => `Error: ${i}`).join('\n') }, 1000)
  assert.match(many, /output:\nError: 0\n/); assert.match(many, /\n…\n\nThe end of the output:\nℹ fail 9$/); assert.ok(many.length <= 1100, String(many.length))
})
/** A node project whose tests print about 50 KB of passes, plus `extra` files. */
function bigSuite(extra: Record<string, string>): string {
  const files: Record<string, string> = { 'package.json': '{"scripts":{"test":"node --test"}}', ...extra }
  for (let i = 10; i < 50; i++) files[`test/f${i}.test.js`] = `${TEST}for(let k=0;k<15;k++)t.test('case ${i}-'+k+' checks a thing with a fairly long name to fill the output',()=>{})\n`
  return dir(files)
}
test('Bug 82: a test file that crashes early says why, though 50 KB of passing tests come after it', boxed, async () => {
  const r = await runSandboxed(bigSuite({ 'test/f03.test.js': `require('no-such-package-82')\n${TEST}t.test('never runs',()=>{})\n` }), 'node --test', { network: false, timeoutMs: 60_000 })
  assert.notEqual(r.code, 0); assert.match(r.output, /ℹ fail 1/); assert.doesNotMatch(r.output, /Cannot find module/) // node's summary only says the file failed
  assert.match(r.earlier, /Cannot find module 'no-such-package-82'/)
  const report = failReport(r, 4000); assert.match(report, /Cannot find module 'no-such-package-82'/); assert.match(report, /ℹ fail 1/); assert.ok(report.length < 4600)
})
test('Bug 82: a run past its time limit gets Ctrl+C first, so node names the test that never finished',
  { skip: boxed.skip || (process.platform === 'darwin' ? false : 'macOS only: bubblewrap doesn\'t pass Ctrl+C on') }, async () => {
  const d = bigSuite({ 'test/f99.test.js': `${TEST}t.test('waits for a server that never answers',()=>new Promise(()=>setInterval(()=>{},1000)))\n` })
  const r = await runSandboxed(d, 'node --test', { network: false, timeoutMs: 3000 })
  // node 25.4 prints its summary (`ℹ cancelled 1`, `✖ test/f99.test.js`), 25.9 `Interrupted while running: ⚠ test/f99.test.js`; killed outright, neither names it
  assert.equal(r.timedOut, true); assert.match(r.output, /[✖⚠] test\/f99\.test\.js/)
})
test('Bug 82: a run that ignores Ctrl+C is still stopped, a little later', boxed, async () => {
  const t0 = Date.now(), r = await runSandboxed(dir({}), "trap '' INT; echo waiting; sleep 60", { network: false, timeoutMs: 500 })
  assert.equal(r.timedOut, true); assert.equal(r.output, 'waiting'); assert.ok(Date.now() - t0 < 20_000, String(Date.now() - t0))
})

// Bug 89: turning auto off stops auto mode's own test run in that project at once, whatever step it's at, and nothing else.
const cache = path.join(tmp, 'cache'), seen = (f: string) => fs.existsSync(path.join(cache, f)) // the one folder outside the checkout a run can write to
const until = async (what: string, ok: () => boolean, ms = 15_000) => { const t0 = Date.now(); while (!ok()) { assert.ok(Date.now() - t0 < ms, `waited for ${what}`)
  await new Promise((r) => setTimeout(r, 50)) } }
const SLEEP = `sleep 57.${process.pid}`, sleeping = () => execFileSync('ps', ['-axo', 'command='], { encoding: 'utf8' }).split('\n').some((l) => l.startsWith(SLEEP))
test('Bug 89: auto off ends its test run at once and says stopped, not failed; the checkout and the run go', boxed, async () => {
  const d = oneFile(), t0 = Date.now(), r = testBase(d, 'main', 'S1', `touch "${cache}/s1" && ${SLEEP}`, autoGen(d))
  await until('the run', () => seen('s1') && sleeping()); assert.equal(stopAutoTests(d), 1)
  assert.deepEqual(await r, { kind: 'stopped' }); assert.ok(Date.now() - t0 < 15_000, String(Date.now() - t0))
  assert.equal(sleeping(), false); assert.equal(fs.existsSync(testWorktree(d, 'S1-main')), false); assert.equal(stopAutoTests(d), 0, 'nothing left to stop')
})
test('Bug 89: auto off while packages install: the tests never run', boxed, async () => {
  const d = fs.mkdtempSync(path.join(tmp, 'r-')); sh(d, 'init', '-q', '-b', 'main')
  // a package to install, from the project itself (no registry): one that lists none installs nothing (Bug 430, the preview's rule since Bug 90)
  write(d, { 'package.json': JSON.stringify({ name: 'p', private: true, dependencies: { loc: 'file:loc' }, scripts: { test: 'node --test',
    preinstall: `touch "${cache}/s2" && ${SLEEP}` } }), 'loc/package.json': '{"name":"loc","version":"1.0.0"}' })
  sh(d, 'add', '.'); sh(d, 'commit', '-qm', 'base')
  const r = testBase(d, 'main', 'S2', `touch "${cache}/s2-tested"`, autoGen(d))
  await until('the install', () => seen('s2') && sleeping()); stopAutoTests(d)
  assert.deepEqual(await r, { kind: 'stopped' }); assert.equal(seen('s2-tested'), false); assert.equal(sleeping(), false)
})
test('Bug 89: a run waiting for its turn never starts; a run that isn\'t auto mode\'s, or another project\'s, carries on', boxed, async () => {
  const d = oneFile(), e = oneFile()
  const first = testBase(e, 'main', 'S3', `touch "${cache}/s3" && sleep 1 && grep -q 1 a.txt`, null) // a repair's try of a command, say: it has the one turn
  await until('the first run', () => seen('s3'))
  const queued = testBase(d, 'main', 'S4', `touch "${cache}/s4"`, autoGen(d))
  assert.equal(stopAutoTests(e), 0, 'not auto mode\'s'); stopAutoTests(d)
  assert.equal((await first).kind, 'pass'); assert.deepEqual(await queued, { kind: 'stopped' }); assert.equal(seen('s4'), false)
  assert.equal((await testBase(d, 'main', 'S5', 'grep -q 1 a.txt', autoGen(d))).kind, 'pass', 'a new run after a stop runs as usual')
})
test('Bug 89: auto off before the run has started (HQ still at its git steps) stops it too', boxed, async () => {
  const d = oneFile(), gen = autoGen(d), r = testCombined(d, 'main', 'b', 'S6', `touch "${cache}/s6"`, gen); stopAutoTests(d)
  assert.deepEqual(await r, { kind: 'stopped' }); assert.equal(seen('s6'), false)
  const late = testBase(d, 'main', 'S7', `touch "${cache}/s7"`, gen) // HQ read the count before auto went off, and is only now starting the run
  assert.deepEqual(await late, { kind: 'stopped' }); assert.equal(seen('s7'), false)
  assert.equal((await testBase(d, 'main', 'S8', 'grep -q 1 a.txt', autoGen(d))).kind, 'pass', 'a run that starts after the stop runs')
})

// Bug 106: the page is told about HQ's own test runs while they go: which project and ticket, what is tested, and whether the run is in line for its turn.
const told: { id: string; patch: Record<string, unknown> | null }[] = []
bus.on('patch', (p: { entity: string; id: string; patch: Record<string, unknown> | null }) => { if (p.entity === 'test_run') told.push({ id: p.id, patch: p.patch }) })
const states = (id: string) => told.filter((p) => p.id === id).map((p) => p.patch === null ? 'gone' : p.patch.state)
/** A command that says it has started (`name` in the cache folder) and then waits until the test lets it go: no run is looked at against a clock. */
const held = (name: string) => `touch "${cache}/${name}" && until [ -f "${cache}/${name}-go" ]; do sleep 0.1; done`, go = (name: string) => fs.writeFileSync(path.join(cache, `${name}-go`), '')
test('Bug 106: a run is on the page from when it starts to when its checkout has gone, whether it passes, fails or is stopped', boxed, async () => {
  const d = oneFile(), show = { repoId: 'r1', ticketId: 't1', what: 'ticket' as const }, t0 = Date.now()
  const pass = testCombined(d, 'main', 'b', 'P1', `${held('p1')} && grep -q 2 a.txt`, null, show)
  await until('the run', () => seen('p1'))
  const [v] = testRunViews(); assert.equal(testRunViews().length, 1)
  assert.deepEqual([v!.repo_id, v!.ticket_id, v!.what, v!.state], ['r1', 't1', 'ticket', 'running']); assert.ok(v!.since >= t0 && v!.since <= Date.now(), String(v!.since))
  let checkout: boolean | null = null // was its checkout still there when the page was told the run had gone?
  const gone = (p: { id: string; patch: unknown }) => { if (p.id === v!.id && p.patch === null) checkout = fs.existsSync(testWorktree(d, 'P1')) }
  bus.on('patch', gone); go('p1')
  assert.equal((await pass).kind, 'pass'); bus.off('patch', gone); assert.equal(checkout, false, 'its checkout went first')
  assert.deepEqual(testRunViews(), []); assert.deepEqual(states(v!.id), ['running', 'gone'])

  const fail = testBase(d, 'main', 'P2', `${held('p2')} && grep -q 2 a.txt`, null, { repoId: 'r1', ticketId: 't1', what: 'main' })
  await until('the failing run', () => seen('p2')); const f = testRunViews()[0]!; assert.deepEqual([f.what, f.state], ['main', 'running']); go('p2')
  assert.equal((await fail).kind, 'fail'); assert.deepEqual(testRunViews(), []); assert.deepEqual(states(f.id), ['running', 'gone'])

  const stop = testBase(d, 'main', 'P3', held('p3'), autoGen(d), { repoId: 'r1', ticketId: null, what: 'main' })
  await until('the run to stop', () => seen('p3')); const s = testRunViews()[0]!; assert.equal(s.ticket_id, null); stopAutoTests(d)
  assert.deepEqual(await stop, { kind: 'stopped' }); assert.deepEqual(testRunViews(), []); assert.deepEqual(states(s.id), ['running', 'gone'])
})
test('Bug 106: nothing reaches the page for a run nobody asked to show, one with no tests to run, or one stopped before it began', boxed, async () => {
  const d = oneFile(), show = { repoId: 'r1', ticketId: 't1', what: 'ticket' as const }; told.length = 0
  assert.equal((await testCombined(d, 'main', 'b', 'Q1', 'grep -q 2 a.txt')).kind, 'pass')
  assert.deepEqual(await testCombined(d, 'main', 'b', 'Q2', null, null, show), { kind: 'no_tests' })
  const gen = autoGen(d); stopAutoTests(d); assert.deepEqual(await testBase(d, 'main', 'Q3', 'true', gen, show), { kind: 'stopped' })
  sh(d, 'switch', '-q', 'main'); write(d, { 'a.txt': '3\n' }); sh(d, 'commit', '-qam', 'three')
  assert.equal((await testCombined(d, 'main', 'b', 'Q4', 'true', null, show)).kind, 'conflicts')
  assert.deepEqual(told, []); assert.deepEqual(testRunViews(), [])
})
test('Bug 106: a run in line for its turn says waiting, and running from the moment its turn comes', boxed, async () => {
  const d = oneFile(), e = oneFile()
  const first = testBase(e, 'main', 'W1', held('w1'), null, { repoId: 'r2', ticketId: null, what: 'main' })
  await until('the first run', () => seen('w1'))
  const second = testCombined(d, 'main', 'b', 'W2', held('w2'), null, { repoId: 'r1', ticketId: 't1', what: 'ticket' })
  await until('the second in line', () => testRunViews().some((v) => v.repo_id === 'r1' && v.state === 'waiting'))
  const w = testRunViews().find((v) => v.repo_id === 'r1')!, waitedFrom = w.since
  assert.equal(seen('w2'), false, 'it has not started'); assert.deepEqual(testRunViews().map((v) => [v.repo_id, v.state]), [['r2', 'running'], ['r1', 'waiting']])
  go('w1'); assert.equal((await first).kind, 'pass')
  await until('its turn', () => seen('w2')); const now = testRunViews().find((v) => v.id === w.id)!
  assert.equal(now.state, 'running'); assert.ok(now.since >= waitedFrom, 'its clock starts again when its turn comes'); assert.equal(testRunViews().length, 1)
  go('w2'); assert.equal((await second).kind, 'pass'); assert.deepEqual(testRunViews(), [])
  assert.deepEqual(states(w.id), ['running', 'waiting', 'running', 'gone'])
})
