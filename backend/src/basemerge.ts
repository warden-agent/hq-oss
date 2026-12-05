// Bug 556: HQ merges the project's main branch into a ticket's branch for its engineer when main changed files engineers can't write (Bug 487's
// protected files: a CLAUDE.md, a CI workflow, Claude Code's settings). The engineer's sandbox refuses to replace them, so its own `git merge main`
// fails ("unable to unlink old 'CLAUDE.md'", real Claude Code 2.1.322) and Fix conflicts, a send-back for tests and open_pr's "merge main in" broke.
// HQ's git runs outside the sandbox (gitsafe.ts: hooks, filters and merge drivers off), so it brings in main's own versions of those files, and the
// engineer still can't write them. HQ only does it when:
//   - main changed a protected file since the branch left it (otherwise the engineer merges as before);
//   - the branch itself changes no protected file the ticket isn't allowed: HQ never writes the branch's own protected changes to disk (git can commit
//     them without writing them, and HQ refuses to push or merge them anyway, protectedpaths.ts);
//   - the worktree is on the ticket's branch with no uncommitted change to a tracked file and no merge, rebase or cherry-pick under way.
// A merge with conflicts is left in progress for the engineer to finish (resolve, commit): committing writes no protected file. Git only; the caller
// records the event and words the engineer's instructions (conflicts.ts mergeStep).
import fs from 'node:fs'
import path from 'node:path'
import { git } from './reposync.ts'
import { names } from './localmerge.ts'
import { notAllowed } from './protectedrules.ts'
import { emit } from './events.ts'
import { mergeBase } from './conflicts.ts'
import { getTicket, type Repo, type Ticket } from './records.ts'

/** What HQ did. `none`: nothing of main's needs it, the engineer merges as before. `merged`: HQ merged and committed. `started`: HQ's merge stopped at
 *  conflicts in `conflicts`, left in progress for the engineer. `refused`: main changed protected files but HQ couldn't merge (`why`). `files`: the
 *  protected files main changed. */
export type BaseMerge = { done: 'none' } | { done: 'merged'; files: string[] } | { done: 'started'; files: string[]; conflicts: string[] }
  | { done: 'refused'; files: string[]; why: string }

const changed = async (cwd: string, range: string): Promise<string[]> =>
  (await git(cwd, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-only', '-z', range, '--'])).split('\0').filter(Boolean)
const exists = (cwd: string, gp: string): boolean => fs.existsSync(path.isAbsolute(gp) ? gp : path.join(cwd, gp))

/** Merges `base` (a full ref: `refs/heads/main`, `refs/remotes/origin/main`) into `branch` checked out at `wt` when main changed protected files, as
 *  said above. `overrides`: the ticket's edit_overrides (what it may change itself). `name`: main's name for the commit's message. */
export async function mergeBaseFor(o: { wt: string; branch: string; base: { name: string; ref: string }; overrides: string | string[] | null }): Promise<BaseMerge> {
  const { wt, branch, base } = o
  if (!fs.existsSync(wt)) return { done: 'none' }
  const head = await git(wt, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => ''); if (head !== branch) return { done: 'none' }
  if (await git(wt, ['merge-base', '--is-ancestor', base.ref, 'HEAD']).then(() => true, () => false)) return { done: 'none' } // main is in already
  for (const p of ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    if (exists(wt, await git(wt, ['rev-parse', '--git-path', p]).catch(() => ''))) return { done: 'none' } // the engineer is in the middle of one
  }
  let mains: string[], own: string[]
  try { mains = await changed(wt, `HEAD...${base.ref}`); own = await changed(wt, `${base.ref}...HEAD`) } catch { return { done: 'none' } } // as before
  const files = notAllowed(mains, null).map((x) => x.file); if (!files.length) return { done: 'none' } // every kind: allowed ones too, a running engineer may predate the allow
  const refuse = (why: string): BaseMerge => ({ done: 'refused', files, why })
  const theirs = notAllowed(own, o.overrides).map((x) => x.file)
  if (theirs.length) return refuse(`${branch} itself changes protected files (${names(theirs)}), so HQ won't write them into your worktree`)
  const dirty = await git(wt, ['diff', '--name-only', 'HEAD']).then((o) => o.split('\n').filter(Boolean), () => null) // tracked files, staged or not
  if (dirty === null) return refuse("git couldn't tell whether your worktree has uncommitted changes")
  if (dirty.length) return refuse(`your worktree has uncommitted changes (${names(dirty)})`)
  // The user's own name on the merge commit, as on the engineer's commits; HQ's when git has none (a machine with no identity must still merge)
  const who = (await git(wt, ['config', 'user.email']).catch(() => '')) ? [] : ['-c', 'user.name=HQ', '-c', 'user.email=hq@localhost']
  try {
    await git(wt, [...who, 'merge', '--no-edit', '--no-verify', '-m', `Merge ${base.name} into ${branch}`, base.ref])
    return { done: 'merged', files }
  } catch (e) {
    const conflicts = (await git(wt, ['diff', '--name-only', '--diff-filter=U']).catch(() => '')).split('\n').filter(Boolean)
    if (conflicts.length) return { done: 'started', files, conflicts }
    await git(wt, ['merge', '--abort']).catch(() => {})
    return refuse(`git stopped: ${(e as Error).message.split('\n')[0]!.slice(0, 200)}`)
  }
}

/** The same for ticket `t` of `repo` in its worktree `wt`, with its allowances as they are now. */
export async function mergeBaseForTicket(t: Ticket, repo: Repo, wt: string | null): Promise<BaseMerge> {
  const cur = getTicket(t.id) ?? t; if (!wt || !cur.branch) return { done: 'none' }
  return mergeBaseFor({ wt, branch: cur.branch, base: mergeBase(repo), overrides: cur.edit_overrides })
}
/** The Events tab's line for what HQ did (none: nothing), on the engineer it did it for (`agentId`: the one that gets the instructions). */
export function emitBaseMerge(t: Pick<Ticket, 'id' | 'key'>, agentId: string | null, base: string, r: BaseMerge): void {
  if (r.done === 'none') return
  emit({ agentId, source: 'system', kind: 'ticket.base_merged', payload: { ticket: t.id, key: t.key, base, done: r.done, files: r.files.slice(0, 20),
    ...(r.done === 'started' ? { conflicts: r.conflicts.slice(0, 20) } : {}), ...(r.done === 'refused' ? { why: r.why } : {}) } })
}
