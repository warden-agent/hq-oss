// Bug 564: engineers' sandbox rules for CLAUDE.md files and plugins name the project's own folders, so packages installed into it keep theirs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { folderRules, heldFiles, MAX_RULES, worktreeListing } from './projectfolders.ts'

const NAMES = ['CLAUDE.md', 'CLAUDE.local.md']
/** What a rule shuts, the way Claude Code 2.1.322's sandbox reads a write rule on a Mac: its glob as a regex (`**`+`/` any folders, `*` within one,
 *  `[…]` a set), the path itself and everything below it, any case (seatbelt matched `Sub/CLAUDE.md` for `sub/…` on a Mac's disk). */
const shuts = (rules: string[], file: string): boolean => rules.some((r) => {
  const re = r.split(/(\*\*\/|\*\*|\*|\[[^\]]*\]|[.+?^${}()|\\])/).filter(Boolean).map((t) =>
    t === '**/' ? '(.*/)?' : t === '**' ? '.*' : t === '*' ? '[^/]*' : t.startsWith('[') && t.length > 1 ? t : t.length === 1 && /[.+?^${}()|\\]/.test(t) ? `\\${t}` : t).join('')
  return new RegExp(`^${re}(/.*)?$`, 'i').test(file)
})

test('Bug 564: a web app with a workspace: the project\'s own folders are shut at every depth, its packages\' files are not', () => {
  const rules = folderRules(['package.json', 'CLAUDE.md', 'src/a.js', 'src/deep/b.js', 'docs/x.md', 'web/package.json', 'web/src/x.js', 'web/test/t.js',
    '.github/workflows/ci.yml', 'node_modules/', 'web/node_modules/', 'app/[slug]/page.tsx'], NAMES)!
  assert.deepEqual(rules.filter((r) => r.endsWith('/CLAUDE.md') || r === 'CLAUDE.md'), ['CLAUDE.md', '[w]eb/CLAUDE.md', '[.]github/**/CLAUDE.md',
    '[a]pp/**/CLAUDE.md', '[d]ocs/**/CLAUDE.md', '[s]rc/**/CLAUDE.md', '[w]eb/src/**/CLAUDE.md', '[w]eb/test/**/CLAUDE.md'])
  for (const f of ['CLAUDE.md', 'CLAUDE.local.md', 'src/CLAUDE.md', 'src/deep/CLAUDE.md', 'src/new/folder/CLAUDE.local.md', 'docs/CLAUDE.md', 'web/CLAUDE.md',
    'web/src/CLAUDE.md', 'web/test/new/CLAUDE.md', '.github/CLAUDE.md', 'app/[slug]/CLAUDE.md', 'Src/CLAUDE.md', 'claude.md']) assert.ok(shuts(rules, f), `shut: ${f}`)
  // what the rules must NOT catch: what npm installs, at the top and in the workspace, and the project's other files
  for (const f of ['node_modules/pkg/CLAUDE.md', 'node_modules/pkg/docs/CLAUDE.md', 'node_modules/@s/pkg/CLAUDE.local.md', 'web/node_modules/pkg/CLAUDE.md',
    'web/node_modules/.pnpm/pkg@1/node_modules/pkg/CLAUDE.md', 'src/a.js', 'src/CLAUDE.txt', 'README.md', 'src', 'web']) assert.ok(!shuts(rules, f), `not shut: ${f}`)
  // a folder made later right inside the top or the workspace is the one gap (the Write tool's Edit rule and HQ's push/merge check still refuse it)
  assert.ok(!shuts(rules, 'newdir/CLAUDE.md') && !shuts(rules, 'web/newdir/CLAUDE.md'))
  // every rule below the top starts with a set in the first folder's name: Claude Code then shuts no project folder against a rename or removal
  for (const r of rules.slice(NAMES.length)) assert.match(r, /^[^/[]*\[[^\]]\]/, r)
})

test('Bug 564: Python, PHP, Go and a project with no package file; package folders anywhere get nothing', () => {
  const py = folderRules(['pyproject.toml', 'app/main.py', 'tests/t.py', '.venv/', 'venv/', 'api/requirements-dev.txt', 'api/x.py', 'api/.venv/'], NAMES)!
  for (const f of ['app/CLAUDE.md', 'tests/x/CLAUDE.md', 'api/CLAUDE.md']) assert.ok(shuts(py, f), f)
  for (const f of ['.venv/lib/python3.12/site-packages/p/CLAUDE.md', 'venv/lib/p/CLAUDE.md', 'api/.venv/lib/p/CLAUDE.md']) assert.ok(!shuts(py, f), f)
  // a tracked vendor/ (Go, PHP) is packages too, and a package file inside it changes nothing
  const go = folderRules(['go.mod', 'cmd/x/main.go', 'vendor/github.com/a/b/go.mod', 'vendor/github.com/a/b/x.go', 'Vendor/c/d.go'], NAMES)!
  assert.deepEqual(go, ['CLAUDE.md', 'CLAUDE.local.md', '[c]md/**/CLAUDE.md', '[c]md/**/CLAUDE.local.md'])
  assert.ok(!shuts(go, 'vendor/github.com/a/b/CLAUDE.md'))
  // no package file at all: the top still takes packages (an `npm install x` there makes node_modules), its folders are shut
  const none = folderRules(['README.md', 'lib/a.sh', 'newtop/'], NAMES)!
  assert.ok(shuts(none, 'lib/CLAUDE.md') && shuts(none, 'newtop/x/CLAUDE.md') && !shuts(none, 'node_modules/p/CLAUDE.md'))
  // a package folder inside a folder with no package file makes that folder one too (tools/node_modules, committed)
  const tools = folderRules(['tools/node_modules/p/index.js', 'tools/run.js', 'tools/lib/a.js'], NAMES)!
  assert.ok(shuts(tools, 'tools/CLAUDE.md') && shuts(tools, 'tools/lib/CLAUDE.md') && !shuts(tools, 'tools/node_modules/p/CLAUDE.md'))
})

test('Bug 564: plugins the same way; names HQ can\'t put in a rule, and too many, keep the rule for every depth', () => {
  const p = folderRules(['package.json', 'src/a.js', 'plugins/x/.claude-plugin/plugin.json'], ['.claude-plugin'])!
  assert.deepEqual(p, ['.claude-plugin', '[p]lugins/**/.claude-plugin', '[s]rc/**/.claude-plugin'])
  assert.ok(shuts(p, 'plugins/x/.claude-plugin/plugin.json') && shuts(p, '.claude-plugin/plugin.json') && !shuts(p, 'node_modules/x/.claude-plugin/plugin.json'))
  for (const odd of ['we[b]/a.js', 'a*b/a.js', 'x?/a.js', 'x(1)/a.js', ' lead/a.js', 'trail /a.js', 'tab\there/a.js', '{a}/b.js', 'a\\b/x.js']) {
    assert.equal(folderRules(['package.json', odd], NAMES), null, JSON.stringify(odd))
  }
  // a name it never has to put in a rule (deep in a folder's `**`) is fine
  assert.ok(folderRules(['package.json', 'src/[id]/x(1)/a.js'], NAMES))
  assert.equal(folderRules(['package.json', '---/a.js'], NAMES), null, 'no character HQ can put in a set')
  assert.deepEqual(folderRules(['package.json', 'été/a.js', 'my docs/a.md'], NAMES), ['CLAUDE.md', 'CLAUDE.local.md', '[m]y docs/**/CLAUDE.md',
    '[m]y docs/**/CLAUDE.local.md', 'é[t]é/**/CLAUDE.md', 'é[t]é/**/CLAUDE.local.md'])
  const many = Array.from({ length: MAX_RULES }, (_, i) => `d${i}/a.js`)
  assert.equal(folderRules(many, NAMES), null)
  assert.ok(folderRules(many.slice(0, MAX_RULES / 2 - 1), NAMES))
})

test('Bug 564: the worktree\'s list: what git tracks, every other folder as one entry (ignored ones too), nothing when git can\'t say', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b564-')))
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: tmp })
  g('init', '-q', '-b', 'main')
  for (const [f, t] of Object.entries({ 'package.json': '{}', '.gitignore': 'node_modules/\ndist/\n', 'src/a.js': 'x', 'web/package.json': '{}' })) {
    fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true }); fs.writeFileSync(path.join(tmp, f), t)
  }
  g('add', '-A'); g('commit', '-qm', 'init')
  for (const d of ['node_modules/pkg', 'dist/x', 'newdir/inner', 'web/node_modules/p']) { fs.mkdirSync(path.join(tmp, d), { recursive: true }); fs.writeFileSync(path.join(tmp, d, 'f'), 'x') }
  const l = worktreeListing(tmp)!
  assert.deepEqual([...l].sort(), ['.gitignore', 'dist/', 'newdir/', 'node_modules/', 'package.json', 'src/a.js', 'web/node_modules/', 'web/package.json'])
  const r = folderRules(l, NAMES)!
  assert.ok(shuts(r, 'dist/x/CLAUDE.md') && shuts(r, 'newdir/inner/CLAUDE.md') && shuts(r, 'web/CLAUDE.md'), 'the project\'s .gitignore takes nothing out')
  assert.ok(!shuts(r, 'node_modules/pkg/CLAUDE.md') && !shuts(r, 'web/node_modules/p/CLAUDE.md'))
  assert.equal(worktreeListing(path.join(tmp, 'no-such-folder')), null)
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('Bugs 564, 588: each such file the project has now, below the top, by its own path too (asked for); never one in a package folder', () => {
  const l = ['package.json', 'CLAUDE.md', 'src/CLAUDE.md', 'src/deep/claude.local.md', 'web/package.json', 'web/CLAUDE.md', 'node_modules/p/CLAUDE.md',
    'plugins/x/.claude-plugin/plugin.json', 'web/node_modules/q/.claude-plugin/plugin.json']
  const r = folderRules(l, NAMES, true)!
  assert.deepEqual(r.slice(-3), ['src/CLAUDE.md', 'src/deep/claude.local.md', 'web/CLAUDE.md'])
  assert.deepEqual(folderRules(l, NAMES)!.filter((x) => !x.includes('[')), NAMES, 'not asked for: none')
  assert.deepEqual(folderRules(l, ['.claude-plugin'], true)!.filter((x) => !x.includes('[')), ['.claude-plugin', 'plugins/x/.claude-plugin'])
  assert.deepEqual(heldFiles(l, NAMES), ['src/CLAUDE.md', 'src/deep/claude.local.md', 'web/CLAUDE.md'], 'the top\'s are not in it')
  assert.deepEqual(heldFiles(['node_modules/p/sub/CLAUDE.md', 'a/.venv/x/CLAUDE.md', 'CLAUDE.md', 'src/', 'docs/CLAUDE.md.bak'], NAMES), [])
})
