// Fails when the backend or the plugin runs git other than through backend/src/gitsafe.ts (Bug 493). HQ's git runs unsandboxed, as the user, in
// folders other code can write, and a repo's own config can name programs git runs (core.fsmonitor on every `git status`, filters, merge drivers).
// gitsafe.ts turns those off; a git call around it runs them again.
//
// What it reads: tracked .ts/.mjs/.js files in backend/src and plugin, tests left out (they set up throwaway repos with plain git), comments left out.
// A call is a child-process call whose program is the word git: execFile('git', …), execFileSync, spawn, spawnSync, exec('git …'), execSync.
// What it can't see: a program name held in a variable (`execFile(bin, …)`), and git inside shell text another program runs.
// It also fails when it sees no call in gitsafe.ts itself: a check that sees nothing passes for ever.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { runDirectly } from './run-directly.mjs'
import { withoutComments } from './tmux-socket.mjs'

const CALL = /\b(execFileSync|execFile|spawnSync|spawn|execSync|exec)\s*\(\s*(['"`])git(?:\2|\s)/g
export const WRAPPER = 'backend/src/gitsafe.ts'

/** The lines (from 1) where one file's text runs git directly. */
export const gitCalls = (text) => { const code = withoutComments(text); return [...code.matchAll(CALL)].map((m) => code.slice(0, m.index).split('\n').length) }

const root = path.resolve(import.meta.dirname, '..')
export const codeFiles = () => execFileSync('git', ['ls-files', 'backend/src', 'plugin'], { cwd: root, encoding: 'utf8' }).split('\n')
  .filter((f) => /\.(ts|mjs|js)$/.test(f) && !/\.test\.(ts|mjs|js)$/.test(f))
/** What the check says and whether it fails. `found`: every call, with its file. */
export function verdict(found) {
  const inWrapper = found.filter((x) => x.f === WRAPPER), outside = found.filter((x) => x.f !== WRAPPER)
  const lines = [`git calls: ${inWrapper.length} in ${WRAPPER}, ${outside.length} anywhere else`]
  const fails = outside.map((x) => `${x.f}:${x.line}  runs git directly: call gitExec/gitExecSync (gitsafe.ts), or git() from repos.ts or reposync.ts`)
  if (!inWrapper.length) fails.push(`No git call seen in ${WRAPPER}: if it moved, change WRAPPER here; if not, this script has stopped seeing calls.`)
  return { lines, fails }
}

if (runDirectly(import.meta)) {
  const files = codeFiles(), found = files.flatMap((f) => gitCalls(fs.readFileSync(path.join(root, f), 'utf8')).map((line) => ({ f, line })))
  const v = verdict(found)
  console.log(v.lines.join('\n'))
  if (v.fails.length) { console.error(`\n${v.fails.join('\n')}`); process.exit(1) }
}
