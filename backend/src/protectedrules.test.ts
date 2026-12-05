// Bug 487: which changed files are protected, case and depth included, and what must not be caught.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { allowedKinds, kindsNamed, notAllowed, PROTECTED, protectedParents, shutKinds, touchedWords } from './protectedrules.ts'

const caught = (files: string[], ov?: string | string[]) => notAllowed(files, ov).map((x) => `${x.file}=${x.kind.allowAs}`)

test('Bug 487: each kind of protected file is caught at the depth Claude Code, git and GitHub read it, whatever its case', () => {
  assert.deepEqual(caught(['.claude/settings.json', 'web/.claude/settings.local.json', '.Claude/commands/x.md', 'p/.claude-plugin/plugin.json',
    '.mcp.json', 'web/.MCP.json', '.githooks/pre-commit', '.github/workflows/ci.yml', '.GitHub/Workflows/x.yaml', 'CLAUDE.md', 'web/claude.md', 'CLAUDE.local.md']), [
    '.claude/settings.json=.claude/**', 'web/.claude/settings.local.json=.claude/**', '.Claude/commands/x.md=.claude/**', 'p/.claude-plugin/plugin.json=**/.claude-plugin/**',
    '.mcp.json=.mcp.json', 'web/.MCP.json=.mcp.json', '.githooks/pre-commit=.githooks/**', '.github/workflows/ci.yml=.github/workflows/**',
    '.GitHub/Workflows/x.yaml=.github/workflows/**', 'CLAUDE.md=CLAUDE.md', 'web/claude.md=CLAUDE.md', 'CLAUDE.local.md=CLAUDE.md'])
})

test('Bug 487: files that only look alike pass', () => {
  assert.deepEqual(caught(['.github/dependabot.yml', '.github/ISSUE_TEMPLATE/bug.md', 'ci/.github/workflows-notes.md', 'web/.github/workflows/x.yml', 'docs/CLAUDE.txt',
    'claude.mdx', 'src/claude/a.js', '.claude', '.claude.json.example', 'x.mcp.json', 'sub/.githooks/pre-commit', 'workflows/x.yml', 'my.claude-plugin.md']), [])
})

test('Bug 487: an allowed kind passes; a file under two kinds needs both; unknown entries allow nothing', () => {
  assert.deepEqual(caught(['CLAUDE.md', '.github/workflows/ci.yml'], ['CLAUDE.md']), ['.github/workflows/ci.yml=.github/workflows/**'])
  assert.deepEqual(caught(['.claude/CLAUDE.md'], '["CLAUDE.md"]'), ['.claude/CLAUDE.md=.claude/**'])
  assert.deepEqual(caught(['.claude/CLAUDE.md'], '[".claude/**"]'), ['.claude/CLAUDE.md=CLAUDE.md'])
  assert.deepEqual(caught(['.claude/CLAUDE.md'], ['.claude/**', 'CLAUDE.md']), [])
  assert.deepEqual([...allowedKinds('["*", "**", 7, "CLAUDE.md"]')], ['CLAUDE.md']); assert.deepEqual([...allowedKinds('not json')], []); assert.deepEqual([...allowedKinds('{}')], [])
  assert.deepEqual(caught(['CLAUDE.md'], ['*']), ['CLAUDE.md=CLAUDE.md'])
})

test('Bug 487: the words name the files (five at most) and what each kind does; the page finds the kinds in them', () => {
  const w = touchedWords(notAllowed(['a/CLAUDE.md', 'b/CLAUDE.md', 'c/CLAUDE.md', 'd/CLAUDE.md', 'e/CLAUDE.md', 'f/CLAUDE.md', '.mcp.json'], []))
  assert.match(w, /^a\/CLAUDE\.md, b\/CLAUDE\.md, c\/CLAUDE\.md, d\/CLAUDE\.md, e\/CLAUDE\.md and 2 more \(CLAUDE\.md files: .+; MCP server lists \(\.mcp\.json\): .+\)$/)
  assert.deepEqual(kindsNamed(`T-01: its branch changes files HQ protects: ${w}.`).map((k) => k.allowAs), ['.mcp.json', 'CLAUDE.md'])
  assert.equal(new Set(PROTECTED.map((k) => k.name)).size, PROTECTED.length)
  for (const a of PROTECTED) for (const b of PROTECTED) if (a !== b) assert.ok(!a.name.includes(b.name), `${a.name} / ${b.name}: kindsNamed would mix them up`)
})

// Bug 563: Claude Code's sandbox won't create a folder above a path it shuts, so HQ makes these first; never the protected folder itself
test('Bug 563: the folders HQ makes above a protected one: .github only, and none once workflows are allowed', () => {
  assert.deepEqual(protectedParents(PROTECTED), ['.github'])
  assert.deepEqual(protectedParents(shutKinds([])), ['.github'])
  assert.deepEqual(protectedParents(shutKinds(['.github/workflows/**'])), [])
  for (const p of protectedParents(PROTECTED)) assert.deepEqual(notAllowed([p, `${p}/dependabot.yml`, `${p}/ISSUE_TEMPLATE/bug.md`], []), [], `${p} itself isn't protected`)
})
