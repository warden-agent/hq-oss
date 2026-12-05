// Names an agent or the user chooses that HQ turns into a folder, a git branch or a command-line argument (Bug 515). Each is checked where it comes in
// (the TPM's create_ticket: the strict rule, in words the TPM can act on) and again where it is used for a path (a plain one-folder name only), so a
// name saved before the check, or written another way, can't reach `git worktree remove --force`, a note's folder or the archive.
import path from 'node:path'
import { plainUnder } from './safefs.mjs'

/** A ticket key as HQ and TPMs make them: T-01, APP-7, SHOP-11, UI_2. A letter first, so it is never read as an option (`--worktree <key>`), and nothing
 *  git or a folder treats specially (`/`, `.`, `~`, `^`, `:`, spaces), so `hq/<feature>/<key>-<slug>` is always a valid branch. */
const KEY = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/
export const KEY_RULE = 'keys look like T-12: letters, digits, dashes and underscores, up to 32 of them, starting with a letter'
export const goodKey = (key: string): boolean => KEY.test(key)
/** A name as a message quotes it: control characters written out, a long one cut. */
export const quoted = (s: string): string => JSON.stringify(s.length > 40 ? `${s.slice(0, 40)}…` : s)
/** The folders HQ makes for itself in `<repo>/.claude/worktrees/`, beside the tickets' worktrees, by the start of their names: its test checkouts
 *  (testrun.ts testWorktree: `hq-test-<ticket key>`), the Launch helper's, the test setup helper's and the test steps helper's. HQ removes each kind by
 *  that start (leftovers at start-up, strays), so a ticket key that starts the same way would have its worktree removed, or share HQ's test checkout's
 *  folder (`hq-test-T-1` is HQ's test checkout of T-1). Compared without capitals: a Mac's disk doesn't tell them apart. */
export const HQ_FOLDERS = { test: 'hq-test-', launch: 'launch-', setup: 'testsetup-', steps: 'teststeps-' } as const
const hqFolder = (key: string): string | undefined => Object.values(HQ_FOLDERS).find((p) => key.toLowerCase().startsWith(p))
const HQ_FOLDER_WORDS = `a key can't start with ${Object.values(HQ_FOLDERS).map((p) => `"${p}"`).join(', ')}: HQ names its own folders that way`
/** Why `key` can't be a new ticket's key, or null. */
export const keyProblem = (key: string): string | null => !goodKey(key) ? `${quoted(key)} can't be a ticket key: ${KEY_RULE}.`
  : hqFolder(key) ? `${quoted(key)} can't be a ticket key: ${HQ_FOLDER_WORDS}.` : null

/** One folder name, as HQ uses a name in a path: no `/`, not `.` or `..`, no leading dot or dash, no space or control character. Looser than the key
 *  rule, so a ticket a TPM named before it (T-3.1) keeps working. */
export const plainName = (s: string): boolean => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/.test(s)
/** `p` is right inside `root`, under a plain name, with no link on the way: the only place HQ removes, renames or writes one of its own folders. */
export const ownChild = (root: string, p: string): boolean =>
  path.dirname(path.resolve(p)) === path.resolve(root) && plainName(path.basename(p)) && plainUnder(root, p)

/** A ticket's folder under `<repo>/.claude/worktrees/` (its worktree, and Claude Code's `--worktree` name). Throws with what to do for a key that can't
 *  be one: nothing is made, moved or removed for it. */
export function worktreeName(key: string): string {
  if (plainName(key) && !hqFolder(key)) return key
  throw new Error(`HQ won't use the ticket key ${quoted(key)} as a folder name (${hqFolder(key) ? HQ_FOLDER_WORDS : KEY_RULE}). Cancel the ticket and create`
    + ' it again: leave the key out and HQ names it.')
}
/** A ticket's folder for its handoff note and in the archive: its key, or its id when the key can't be a folder name (a ticket made before Bug 515), so
 *  the note is kept and stays in the feature's own folder. */
export const ticketFolder = (t: { key: string; id: string }): string => plainName(t.key) ? t.key : t.id
