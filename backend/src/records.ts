// HQ's records of repos, features and tickets: reads, and ticket updates. A leaf: it imports none of the modules that act on
// them (repos, slots, mergewatch, tickets), so they can all import it.
import fs from 'node:fs'
import path from 'node:path'
import { openAttention, resolveAttention } from './attention.ts'
import { type TicketStatus, hasDependents, readyDependents } from './readiness.ts'
import { one, q, run, now } from './db.ts'
import { patch } from './events.ts'
import { j } from './util.ts'
import { parseGithubRemote } from './reposync.ts'
import type { Agent } from './agents.ts'
import type { Counts } from './testcounts.ts'
import type { Look } from './smokerules.ts'
import type { HqCheck } from './hqcheckrules.ts'

export type Repo = {
  id: string; name: string; path: string; remote: string | null; default_branch: string; context_doc_path: string | null
  network_allowlist: string; ignore_patterns: string; kind: 'local' | 'github' | null; sync_ok: number | null; sync_status: string | null
  sync_detail: string | null; synced_at: number | null; head: string | null; can_push: number | null; clearing_at: number | null
  /** Bug 219: during a clear, 1 when its TPM was running as the clear began (it starts again once the clear is done). */
  clear_tpm_was_on: number | null
  empty: number | null
  /** The project's TPM (Bug 52): its latest session, and when it was parked (switched away from). */
  tpm_agent_id: string | null; tpm_parked_at: number | null; next_ticket: number; next_feature: number
  /** Bug 369: a switch away from it is still asking its agents for their notes (since then); a restart finishes it. */
  parking_at: number | null
  /** Bug 389: coming back to it is still picking up its parked agents (since then); a restart finishes it. */
  resuming_at: number | null
  /** Auto mode: on or off, why it stopped, why it's waiting, and the user's own test command. */
  /** Which models its agents and HQ's checks run on (config.ts MODES): base, default or pro. */
  model_mode: string
  auto_mode: number; auto_stopped_why: string | null; auto_waiting: string | null; test_cmd: string | null; test_cmd_proposed: string | null
  /** Bug 107: the saved test command Claude Code refused in an engineer's session, as JSON (auto.ts Refused). It goes when the command changes. */
  test_cmd_refused: string | null
  /** The UI tester at the end of an auto run (uitester.ts): 'off' turns it off for this project; null follows HQ's setting. */
  ui_test: string | null
  /** Bug 539: how many tests ran in the run behind the project's last merge into main (JSON, lastmerge.ts LastMerge), kept through a Clear. NULL: none yet. */
  last_merge_test: string | null
}
/** One request the project's TPM is working on: a branch of the board. `handle` (F-1…) is how the TPM names it. `tpm_agent_id`
 *  and `tpm_parked_at` are from when every feature had its own TPM (before Bug 52); nothing reads them any more. */
export type Feature = {
  id: string; repo_id: string; slug: string; title: string; request_text: string; status: string; tpm_agent_id: string | null
  merge_order: string; stacked_branches: number; created_at: number; updated_at: number; tpm_parked_at: number | null; handle: string | null
}
/** Why a finished ticket went back to its engineer: null, its conflicts with main; 'tests', auto mode's test of it on main failed; 'tests_hung',
 *  that test never finished; 'look', the tests passed and the app had problems when HQ opened it with the ticket merged in (smoke.ts); 'review', the tests
 *  passed and a fresh reader of its changes found problems (diffcheck.ts); 'changes', the TPM changed its spec after it was finished. 'tests_unseen' (Bug 373):
 *  the tests passed and no test failed, but HQ didn't see every test named for its criteria run: a reason of its own, so nothing says "its tests failed". */
export type Fixing = 'tests' | 'tests_hung' | 'tests_unseen' | 'look' | 'review' | 'changes' | null
export type Ticket = {
  id: string; feature_id: string; key: string; slug: string; title: string; size: string; status: TicketStatus; prior_status: TicketStatus | null
  assignee_agent_id: string | null; expected_files: string; deps: string; edit_overrides: string; branch: string | null; worktree_path: string | null
  pr_number: number | null; pr_url: string | null; pr_state: string | null; plan_round: number; handoff_updated_at: number | null
  last_handoff_hash: string | null; spec: string | null; go_ahead: number; conflict_files: string | null; conflict_with: string | null; auto_tries: number; auto_parked_why: string | null
  repairs_main: string | null // the main a repair ticket of HQ's is fixing (auto mode)
  repairs_cmd: string | null // Bug 107: on a repair ticket, the test command it is fixing because Claude Code refuses it for engineers. Null: main's tests fail
  fixing: Fixing // what it went back to its engineer for, while `resolving` (Bug 84)
  merge_test: string | null // Bug 126: JSON MergeTest, set when it merges; null on tickets merged before HQ kept a record
  criteria: string // JSON criteria.ts Criterion[]: what the finished ticket must do, as a list HQ can check; '[]' for a ticket with none
  proof: string | null // JSON criteria.ts Proof, set at open_pr: the test named for each criterion and what git flagged; null until it's finished once
  diff_check: string | null // JSON diffcheck.ts DiffCheck: how auto mode's reader of its changes answered before the merge; null when nothing read them
  hq_check: string | null // JSON hqcheckrules.ts HqCheck: the user's "Have HQ test this" (auto mode off), its latest; null: never tested that way
  hq_checks: string | null // Bug 373: JSON HqCheck[], the checks before the latest, oldest first (hqcheckrules.ts pastWith); null: none before it
  replan_after: number | null // Bug 371: a new plan is owed, of a round after this one (replan.ts); null: none
  finished_sha: string | null // Bug 143: the branch's commit at its last open_pr, the one auto mode tests and merges; null on tickets finished before HQ kept it
  parked_at: number | null; created_at: number; updated_at: number
}

/** The user's check of a ticket (hqcheckrules.ts HqCheck), kept on it without touching its updated_at (auto mode reads that) and sent to every open page. A
 *  ticket that's gone (removed meanwhile) keeps nothing. */
export function keepCheck(ticketId: string, c: HqCheck): void {
  if (!getTicket(ticketId)) return
  const json = JSON.stringify(c); run('UPDATE tickets SET hq_check = ? WHERE id = ?', json, ticketId); patch('ticket', ticketId, { hq_check: json })
}
/** Bug 373: the checks from before its latest one (hqcheckrules.ts pastWith), kept the same way. */
export function keepPastChecks(ticketId: string, past: HqCheck[]): void {
  if (!getTicket(ticketId)) return
  const json = past.length ? JSON.stringify(past) : null; run('UPDATE tickets SET hq_checks = ? WHERE id = ?', json, ticketId); patch('ticket', ticketId, { hq_checks: json })
}
/** Bug 126: what HQ ran on a ticket before it merged. `pass`: auto mode's test of it on `on` (main with this ticket merged in) passed: the command, the counts
 *  its summary gave (null when HQ couldn't read them), how long the test step took. `none`: HQ did not test it as it merged
 *  (it may have tested an earlier version): the user pressed Merge (`user`), or it was merged
 *  outside HQ, on GitHub or by hand (`outside`). `look`: how HQ's look at the app ended, right after those tests (smokerules.ts); none on a merge from before HQ
 *  looked. `parts` (Bug 539): what each part counted, when HQ ran the command part by part. Frontend testruns.ts has the same type and says it in words. */
export type MergeTest = { ran: 'pass'; test: string; counts: Counts | null; ms: number; on: string; at: number; look?: Look
  parts?: { dir: string; counts: Counts | null }[] } | { ran: 'none'; by: 'user' | 'outside'; at: number }

/** Whether finished work goes to GitHub (push + PR) or stays local (Merge into main): a GitHub repo HQ can't push to (an
 *  open-source repo, say) is worked on locally. can_push null (GitHub couldn't be asked) keeps the GitHub way. */
export const usesGithub = (repo: Repo): boolean => repo.kind === 'github' && !!parseGithubRemote(repo.remote ?? '') && repo.can_push !== 0
/** A GitHub repo HQ can't push to, worked on locally. */
export const localOnly = (repo: Repo): boolean => repo.kind === 'github' && repo.can_push === 0
/** A GitHub repo that couldn't be brought up to date blocks launches, unless it's local-only (nothing goes there). A repo whose
 *  first sync failed has no remote or can_push yet, so it blocks too. */
export const syncBlocks = (repo: Repo): boolean => repo.kind === 'github' && !localOnly(repo) && !repo.sync_ok
/** Whether the project runs on auto mode. */
export const autoOn = (repoId: string | null | undefined): boolean => !!repoId && !!one<{ x: number }>('SELECT 1 AS x FROM repos WHERE id = ? AND auto_mode = 1', repoId)
export { autoGoing, autoRetries, hqMoves } from './mover.ts' // who moves a ticket on next: one rule, the board's too (Bug 292)
export const repos = (): Repo[] => q<Repo>('SELECT * FROM repos ORDER BY created_at')
export const getRepo = (repoId: string): Repo | undefined => one<Repo>('SELECT * FROM repos WHERE id = ?', repoId)
/** Repos on their way out of HQ (remove.ts). In memory, not clearing_at: the fresh-start sweep finishes any clear it finds, and that changes the folder. */
export const removing = new Set<string>()
/** Why nothing new may start in this repo, or null: its board is being cleared (clear.ts), or it's being removed. */
export function closedWhy(repoId: string): string | null {
  const r = getRepo(repoId)
  return r?.clearing_at ? `${r.name} is being cleared; wait until it's done.` : removing.has(repoId) ? `${r?.name ?? 'That project'} is being removed from HQ.` : null
}
/** Refuses new work in a repo that's closed for now (closedWhy): no launches, tickets, merges or previews until it's done. */
export function notClearing(repoId: string): void { const why = closedWhy(repoId); if (why) throw new Error(why) }
export const features = (): Feature[] => q<Feature>('SELECT * FROM features ORDER BY created_at DESC')
export const getFeature = (fid: string): Feature | undefined => one<Feature>('SELECT * FROM features WHERE id = ?', fid)
export const tickets = (featureId?: string): Ticket[] =>
  featureId ? q<Ticket>('SELECT * FROM tickets WHERE feature_id = ? ORDER BY key', featureId) : q<Ticket>('SELECT * FROM tickets ORDER BY created_at DESC')
export const getTicket = (tid: string): Ticket | undefined => one<Ticket>('SELECT * FROM tickets WHERE id = ?', tid)
export const ticketByKey = (featureId: string, key: string): Ticket | undefined => one<Ticket>('SELECT * FROM tickets WHERE feature_id = ? AND key = ?', featureId, key)
/** A ticket by its key anywhere in the project: keys are unique per repo (Bug 52). */
export const ticketInRepo = (repoId: string, key: string): Ticket | undefined =>
  one<Ticket>('SELECT t.* FROM tickets t JOIN features f ON f.id = t.feature_id WHERE f.repo_id = ? AND t.key = ?', repoId, key.trim())
/** A feature by its handle (F-3) in the project. */
export const featureByHandle = (repoId: string, handle: string): Feature | undefined =>
  one<Feature>('SELECT * FROM features WHERE repo_id = ? AND handle = ? COLLATE NOCASE', repoId, handle.trim())
/** The project's TPM session if it's running (Bug 52: one per repo). */
export function liveTpm(repoId: string): Agent | undefined {
  const r = getRepo(repoId); if (!r?.tpm_agent_id) return undefined
  const a = one<Agent>('SELECT * FROM agents WHERE id = ?', r.tpm_agent_id); return a && a.status !== 'exited' ? a : undefined
}
/** The repo an agent works in: its own, else its feature's (rows from before Bug 52). */
export const repoOfAgent = (a: Pick<Agent, 'repo_id' | 'feature_id'>): string | null => a.repo_id ?? (a.feature_id ? getFeature(a.feature_id)?.repo_id ?? null : null)
/** Bug 463: the URLs of the project's own git remotes: the one HQ syncs from, and each in its checkout's git config (an engineer's worktree shares
 *  them). Read from the file, not by running git: a hook asks, and only when a download was refused. */
export function remoteUrls(repo: Pick<Repo, 'path' | 'remote'>): string[] {
  const urls = repo.remote ? [repo.remote] : []
  try {
    let dir = path.join(repo.path, '.git')
    if (fs.statSync(dir).isFile()) { // a checkout that's itself a worktree: its git folder, then the repository's own
      dir = path.resolve(repo.path, fs.readFileSync(dir, 'utf8').replace(/^gitdir:\s*/, '').trim())
      const common = path.join(dir, 'commondir'); if (fs.existsSync(common)) dir = path.resolve(dir, fs.readFileSync(common, 'utf8').trim())
    }
    for (const m of fs.readFileSync(path.join(dir, 'config'), 'utf8').matchAll(/^\s*(?:push)?url\s*=\s*(.+?)\s*$/gim)) urls.push(m[1]!.replace(/^"(.*)"$/, '$1'))
  } catch { /* no checkout there any more: the synced remote is all HQ knows */ }
  return [...new Set(urls)]
}
export function ticketForAgent(agent: Agent): Ticket | undefined { return agent.ticket_id ? getTicket(agent.ticket_id) : undefined }

export function setTicket(ticketId: string, fields: Partial<Omit<Ticket, 'id' | 'updated_at'>>): void {
  const keys = Object.keys(fields)
  run(`UPDATE tickets SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map((k) => fields[k as keyof typeof fields] as never), now(), ticketId)
  patch('ticket', ticketId, fields)
  if ('status' in fields || 'assignee_agent_id' in fields) sweepNotices() // a started ticket can make a "Ready now" notice moot
}
/** Bug 463: a ticket its engineer has handed in. A "Download refused" notice about it goes then: nothing left on it needs the download
 *  (and Allow stays in + Project → Downloads). */
export const HANDED_IN: string[] = ['pr_ready', 'pr_open', 'merged'] satisfies TicketStatus[]
/** Takes down "X merged. Ready now: …" notices once nothing they listed is left to start (all started or cancelled), and
 *  any notice about a ticket or feature that's gone or cancelled. A plain "X merged" with nothing waiting on X stays.
 *  Also a "Download refused" notice whose ticket was handed in (Bug 463). */
export function sweepNotices(): void {
  for (const a of openAttention()) {
    if (a.kind === 'download_refused' && a.ticket_id) { if (HANDED_IN.includes(getTicket(a.ticket_id)?.status ?? '')) resolveAttention(a.id); continue }
    if (a.kind !== 'merged' || !a.ticket_id) continue
    const t = getTicket(a.ticket_id), f = t && getFeature(t.feature_id)
    if (!t || !f || f.status === 'cancelled' || t.status === 'cancelled') { resolveAttention(a.id); continue }
    const all = tickets(f.id)
    if (hasDependents(t.key, all) && !readyDependents(t.key, all, j<string[]>(f.merge_order, [])).length) resolveAttention(a.id)
  }
}
