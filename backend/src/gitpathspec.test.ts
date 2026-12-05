// Bug 526: a path HQ hands git (a folder in the user's project, a name an agent chose) goes after `--`, so one that starts with a dash is a path, never
// an option (`-ui/node_modules/` was read as options, and git refused it). A scan of the backend's source: in every git call that names a command that
// takes only paths after its options (check-ignore, ls-files), any argument that isn't written out as text comes after a `--`. Whole calls are read,
// the array form (`git(cwd, ['ls-files', ...])`, gitExec) and the list form (`git(cwd, 'ls-files', ...)`) alike. Comments are left out.
// A rule with no check gets broken (hq/CLAUDE.md), so this reads every file, not the three that broke it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
// @ts-expect-error a plain script, no types
import { codeFiles } from '../../scripts/git-calls.mjs'
// @ts-expect-error a plain script, no types
import { withoutComments } from '../../scripts/tmux-socket.mjs'

const PATHS_ONLY = ['check-ignore', 'ls-files']
const LITERAL = /^(['"])[^'"]*\1$/

/** The arguments after the command word up to the end of its call or array, split at their own commas (not those inside brackets or text). */
function argsAfter(code: string, from: number): string[] {
  const out: string[] = []; let depth = 0, quote = '', cur = ''
  for (let i = from; i < code.length; i++) {
    const c = code[i]!
    if (quote) { cur += c; if (c === '\\') { cur += code[++i] ?? ''; continue } if (c === quote) quote = ''; continue }
    if (c === "'" || c === '"' || c === '`') { quote = c; cur += c; continue }
    if ('([{'.includes(c)) depth++
    if (')]}'.includes(c)) { if (depth === 0) break; depth-- }
    if (c === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue }
    cur += c
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}
/** Each call in `text` that hands a paths-only git command an argument before `--` that isn't written out: `<line>: <the argument>`. */
function bareNames(text: string): string[] {
  const code = withoutComments(text), found: string[] = []
  for (const m of code.matchAll(new RegExp(`(['"])(${PATHS_ONLY.join('|')})\\1\\s*,`, 'g'))) {
    const args = argsAfter(code, m.index! + m[0].length), dashes = args.indexOf("'--'")
    for (const [i, a] of args.entries()) {
      if ((dashes < 0 || i < dashes) && !LITERAL.test(a)) found.push(`${code.slice(0, m.index).split('\n').length}: ${a}`)
    }
  }
  return found
}

test('the scan: a name before `--` is caught, in an array or a list; text, a name after `--`, and other commands are not', () => {
  assert.deepEqual(bareNames("git(dir, ['check-ignore', '-q', f])"), ['1: f'])
  assert.deepEqual(bareNames("x\ngit(dir, 'ls-files', '-z', path.join(rel, 'node_modules') + '/')"), ["2: path.join(rel, 'node_modules') + '/'"])
  assert.deepEqual(bareNames("gitExec(['-C', wt, 'ls-files', `${a}`])"), ['1: `${a}`'])
  // what it must not catch
  assert.deepEqual(bareNames("git(dir, ['check-ignore', '-q', '--', f, path.join(a, b)])"), [])
  assert.deepEqual(bareNames("gitExec(['-C', wt, 'ls-files', '-z', '--', ...globs.map((g) => `:(glob)${g}`)], { timeout: 1 })"), [])
  assert.deepEqual(bareNames("git(dir, ['ls-files', '--others', '--ignored', '--directory']).catch(() => x)"), [])
  assert.deepEqual(bareNames("git(dir, ['diff', '--name-only', fork, tip])\nconst s = 'ls-files'\n// git(dir, ['ls-files', f])"), [])
})

test('every git call in the backend and the plugin hands check-ignore and ls-files their paths after `--`', () => {
  const root = path.resolve(import.meta.dirname, '../..'), files: string[] = codeFiles()
  const found = files.flatMap((f) => bareNames(fs.readFileSync(path.join(root, f), 'utf8')).map((x) => `${f}:${x}`))
  assert.deepEqual(found, [])
  // the scan still sees calls: a check that sees nothing passes for ever
  assert.ok(files.filter((f) => new RegExp(`'(${PATHS_ONLY.join('|')})'`).test(fs.readFileSync(path.join(root, f), 'utf8'))).length >= 4)
})
