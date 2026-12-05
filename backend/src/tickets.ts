// Features and tickets: creating them, starting TPM and engineer sessions, Start ready, Fix conflicts, and cancelling.
import fs from 'node:fs'
import path from 'node:path'
import { attention, moveKind, resolveForTicket, resolveKind, resolveKindForTicket } from './attention.ts'
import { depsProblem, launchBlocker, readyTickets, unmergedDeps } from './readiness.ts'
import { canLaunch, starting } from './scheduler.ts'
import { one, q, run, now, tx } from './db.ts'
import { emit, patch } from './events.ts'
import { id, j, sleep } from './util.ts'
import type { TicketStatus } from './readiness.ts'
import { beingStopped, getAgent, launchAgent, liveAgents, stopAgent, type Agent } from './agents.ts'
import { pendingFor, sendMessage } from './delivery.ts'
import { modelFor } from './roles.ts'
import { autoGoing, closedWhy, features, getFeature, getRepo, getTicket, liveTpm, notClearing, setTicket, sweepNotices, tickets, type Feature, type Fixing, type Repo,
  type Ticket } from './records.ts'
import { ensureFresh, git } from './repos.ts'
import { nextWorkerSlot, releaseSlot } from './slots.ts'
import { blockPorts, portsNote } from './slotports.ts'
import { mergedPart, tellTpm } from './mergewatch.ts'
import { engineerResumePrompt, type LateCommits } from './handover.ts'
import { replanDue } from './replan.ts'
import { handOver, keepFirstRequest, messageTpm, tpmStarting } from './tpm.ts'
import { writeFeatureMd } from './projectmd.ts'
import { gitFacts, lastNote } from './notes.ts'
import { suiteCmd } from './suiteran.ts'
import { stepsOf } from './teststepsstore.ts'
import { emitBaseMerge, mergeBaseForTicket, type BaseMerge } from './basemerge.ts'
import { backBy, backWords, changeText, clearConflict, clearStalled, fixConflictsText, fixingFor, fixTestsText, fixWords, forTests, keepTestsFailed, mergeBase, onlyOnBranch,
  sentBack, testsFailed, whoMergedFirst } from './conflicts.ts'
import { conflictsWith } from './localmerge.ts'
import * as tmux from './tmux.ts'
import { excludeHqFolders, seedPackages } from './worktrees.ts'
import type { Failed } from './testrun.ts'
import { sweepNow } from './leftovers.ts'
import { actionOf, closeAsks, openAsks } from './asks.ts'
import { criteriaBlock, criteriaOf, type Criterion } from './criteria.ts'
import { keyProblem, ownChild, worktreeName } from './names.ts'
import { leaveTry } from './preview.ts'

export const slugify = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'item'

/** A new feature (one request) in the project: a branch of the board, named by its handle (F-1…). Made by the TPM with
 *  start_feature; `POST /api/features` (scripts, tests) also tells the project's TPM, starting it with the request if needed. */
export function addFeature(repoId: string, title: string, request: string): Feature {
  const repo = getRepo(repoId); if (!repo) throw new Error('unknown repo')
  notClearing(repoId)
  const name = title.trim() || request.trim().split(/\s+/).slice(0, 5).join(' '); if (!name) throw new Error('Give the feature a title.')
  const t = now(), handle = `F-${repo.next_feature}`
  const f: Feature = { id: id('feat'), repo_id: repoId, slug: slugify(name), title: name, request_text: request, status: 'planning', tpm_agent_id: null,
    merge_order: '[]', stacked_branches: 0, created_at: t, updated_at: t, tpm_parked_at: null, handle }
  tx(() => {
    run('INSERT INTO features(id, repo_id, slug, title, request_text, status, merge_order, stacked_branches, created_at, updated_at, handle) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      f.id, repoId, f.slug, f.title, request, 'planning', '[]', 0, t, t, handle)
    run('UPDATE repos SET next_feature = next_feature + 1 WHERE id = ?', repoId)
  })
  patch('feature', f.id, f as unknown as Record<string, unknown>); writeFeatureMd(f)
  emit({ agentId: null, source: 'system', kind: 'feature.created', payload: { feature: f.id, handle, title: f.title } })
  return f
}
export async function createFeature(repoId: string, title: string, request: string): Promise<Feature> {
  if (!getRepo(repoId)) throw new Error('unknown repo')
  notClearing(repoId); const repo = await ensureFresh(repoId)
  if (repo.empty && !repo.context_doc_path && !one('SELECT 1 AS x FROM features WHERE repo_id = ?', repoId)) keepFirstRequest(repo, request)
  const f = addFeature(repoId, title, request)
  const tell = `New request from the user. HQ made feature ${f.handle} "${f.title}" for it; add its tickets with create_ticket(feature: "${f.handle}").\n\n${request}`
  const live = liveTpm(repoId)
  const tpm = live ? (tellTpm(f, `HQ: ${tell}`), live) : (await messageTpm(repoId, tell, { keepAsks: true })).agent
  return { ...getFeature(f.id)!, tpm_agent_id: tpm.id }
}
/** A ticket or feature with an engineer launch or Fix conflicts under way, or a repo whose TPM is starting (Clear waits for those). */
export const launching = (id: string): boolean => starting.has(id) || fixing.has(id) || tpmStarting(id)
/** A ticket in a feature. Keys are unique in the project (their worktree folder is the key) and HQ's count up and never repeat,
 *  not even after a Clear (Bug 52): T-01, T-02… across every feature. */
/** The project's test command, for an engineer: the usual one may not work in its sandbox, and this is the one its ticket is judged by. */
export const testCmdNote = (cmd: string, from?: { key: string; base: string }): string => 'While you work, run only the tests for what you changed. ' // a full run while working can freeze (Bug 96)
  + 'HQ tests this project with this command, so run it once, just before open_pr: use it for your full test run instead of the project\'s usual one'
  // Bug 147: a repair's new command may need what its branch adds, and that only reaches another engineer's branch once the repair is in main and merged in
  + (from ? `. It came with ${from.key}, which isn't in ${from.base} yet, and it may need files from that ticket's branch. So just before that run, merge ${from.base} `
    + `into your branch (git merge --no-edit ${from.base}; merge, never rebase). If the run then fails only because something from ${from.key} is missing, `
    + `${from.key} hasn't merged yet: say so under "Deviations from approved plan" and call open_pr anyway. The command` : '')
  + `: ${cmd}`
/** Bug 515: the project's ticket whose key is `key` in any capitals (the one spelt the same first): on a Mac's disk T-1 and t-1 are one worktree folder. */
const keyTaken = (repoId: string, key: string): Ticket | undefined => one<Ticket>(`SELECT t.* FROM tickets t JOIN features f ON f.id = t.feature_id
  WHERE f.repo_id = ? AND t.key = ? COLLATE NOCASE ORDER BY t.key = ? DESC`, repoId, key, key)
export function createTicket(featureId: string, t: { key?: string; title: string; size: string; spec: string; expected_files?: string[]; depends_on?: string[]; repairs_main?: string
  repairs_cmd?: string; criteria?: Criterion[] }): Ticket {
  const f = getFeature(featureId); if (!f) throw new Error('unknown feature')
  if (f.status === 'cancelled') throw new Error(`${f.handle ?? f.title} is cancelled; start a new feature for this`)
  notClearing(f.repo_id)
  let n = getRepo(f.repo_id)!.next_ticket, key = t.key?.trim()
  const bad = key ? keyProblem(key) : null; if (bad) throw new Error(`${bad} Leave the key out and HQ names it. Nothing was created.`) // Bug 515: a folder and a branch
  const same = key ? keyTaken(f.repo_id, key) : undefined
  if (same) {
    throw new Error(same.key === key ? `ticket ${key} exists` : `ticket ${same.key} exists, and ${key} differs from it only in capitals: on this computer's disk the two`
      + ' would share one folder. Pick another key. Nothing was created.')
  }
  while (!key || keyTaken(f.repo_id, key)) { key = `T-${String(n).padStart(2, '0')}`; if (keyTaken(f.repo_id, key)) { key = undefined; n++ } else n++ }
  run('UPDATE repos SET next_ticket = MAX(next_ticket, ?) WHERE id = ?', n, f.repo_id)
  const ts = now()
  const row: Ticket = {
    id: id('tkt'), feature_id: featureId, key, slug: slugify(t.title), title: t.title, size: (t.size || 'M').toUpperCase(), status: 'queued',
    prior_status: null, assignee_agent_id: null, expected_files: JSON.stringify(t.expected_files ?? []), deps: JSON.stringify(t.depends_on ?? []),
    edit_overrides: '[]', branch: null, worktree_path: null, pr_number: null, pr_url: null, pr_state: null, plan_round: 0, handoff_updated_at: null,
    last_handoff_hash: null, spec: t.spec, go_ahead: 0, conflict_files: null, conflict_with: null, auto_tries: 0, auto_parked_why: null, hq_check: null, hq_checks: null,
    repairs_main: t.repairs_main ?? null,
    repairs_cmd: t.repairs_cmd ?? null, fixing: null, merge_test: null, criteria: JSON.stringify(t.criteria ?? []), proof: null, diff_check: null,
    replan_after: null, finished_sha: null, parked_at: null, created_at: ts, updated_at: ts,
  }
  run(`INSERT INTO tickets(id, feature_id, key, slug, title, size, status, expected_files, deps, edit_overrides, plan_round, spec, repairs_main, repairs_cmd, criteria, created_at,
       updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, row.id, featureId, key, row.slug, row.title, row.size, 'queued', row.expected_files, row.deps, '[]', 0, t.spec,
    row.repairs_main, row.repairs_cmd, row.criteria, ts, ts)
  if (row.repairs_main) keepHqSpec(row.id, t.spec)
  patch('ticket', row.id, row as unknown as Record<string, unknown>) // and its feature's file is rewritten (projectmd.ts, Bug 269)
  return row
}
/** Bug 108: a ticket HQ opened by itself (a repair of main's tests) keeps HQ's spec, with its steps and rules, and its title. What the TPM
 *  writes for it goes under HQ's spec, never in its place. HQ's part is kept aside, so a later change replaces only what the TPM wrote. */
export const hqOpened = (t: Ticket): boolean => !!t.repairs_main
const keepHqSpec = (ticketId: string, spec: string): void => run( // the first one kept stays
  "INSERT INTO docs(scope, key, text, updated_at) VALUES (?, 'hq_spec', ?, ?) ON CONFLICT(scope, key) DO NOTHING", `ticket:${ticketId}`, spec, now())
/** The spec of a ticket HQ opened, with the TPM's text under HQ's own. */
export function withTpmText(t: Ticket, text: string): string {
  keepHqSpec(t.id, t.spec ?? '') // a repair opened before HQ kept its spec aside: what it says now counts as HQ's
  const own = one<{ text: string }>("SELECT text FROM docs WHERE scope = ? AND key = 'hq_spec'", `ticket:${t.id}`)?.text ?? ''
  return `${own.trimEnd()}\n\n## From the TPM\nThe TPM added this. HQ's steps and rules above still hold.\n\n${text.trim()}`
}

/** The engineer on a ticket now: its assignee, or another engineer started on it, that hasn't exited. Null when it has none. */
export function liveEngineerOf(t: Ticket): string | null {
  return one<{ id: string }>("SELECT id FROM agents WHERE role = 'engineer' AND status != 'exited' AND (id = ? OR ticket_id = ?)", t.assignee_agent_id ?? '', t.id)?.id ?? null
}

/** Start an engineer on a ticket. Every caller (TPM, Launch engineer, Start ready) gets the same rules: one engineer per ticket,
 *  dependencies merged first, the parallel limit. They're all checked before the first await, so a second launch of the same
 *  ticket is refused while the first is still under way. */
export async function launchEngineer(ticketId: string, opts: { synced?: boolean; quiet?: boolean } = {}): Promise<Agent> {
  const t = getTicket(ticketId); if (!t) throw new Error('unknown ticket')
  // Bug 398: the engineer a Launch of the last backend started before it went down: this Launch (or Start's fill) takes it over instead of being refused
  // for it. Only on a queued ticket: nothing but a Launch starts one there, while a ticket under way may have had a resume or a send-back begun.
  const cut = t.status === 'queued' && !starting.has(t.id) && !fixing.has(t.id) ? halfStarted(t) : undefined
  if (cut) { notClearing(getFeature(t.feature_id)?.repo_id ?? ''); return adoptEngineer(t, cut, { quiet: opts.quiet }) }
  const live = liveEngineerOf(t)
  const blocked = launchBlocker(t, { starting: starting.has(t.id), liveEngineer: live }); if (blocked) throw new Error(blocked)
  const waits = unmergedDeps(t, tickets(t.feature_id)); if (waits.length) throw new Error(`${t.key} waits on ${waits.join(', ')} (not merged yet)`)
  const cap = canLaunch({ ignoreCap: !!t.repairs_main }); if (!cap.ok) throw new Error(cap.why) // nothing merges until a repair is in: it can't wait a whole ticket for a slot
  starting.add(t.id)
  try { return await startEngineer(t, opts) } finally { starting.delete(t.id) }
}
/** `fix`: an engineer that finished work goes back to (Fix conflicts, auto mode's failed test on main, or a spec the TPM changed, as
 *  `fixing` says): it starts in acceptEdits with HQ's instructions as its prompt (no plan to review), and the ticket goes to `resolving`. */
type Resume = { prompt: (worktree: string) => Promise<string>; mode: 'plan' | 'acceptEdits'; status: TicketStatus; noted: boolean } // noted: a handoff note was left
/** A ticket's branch and worktree, as its first engineer gets them. */
const branchOf = (t: Ticket, f: Feature): string => t.branch ?? `hq/${f.slug}/${t.key}-${t.slug}`
const worktreesOf = (repo: Repo): string => path.join(repo.path, '.claude', 'worktrees')
/** Bug 515: throws with words for a key that can't be a folder name (one saved before the check), so nothing is made or removed for it. */
const worktreeOf = (t: Ticket, repo: Repo): string => path.join(worktreesOf(repo), worktreeName(t.key))
/** `quiet`: the caller tells the TPM itself (fillSlots, Bug 127: one notice for all the engineers one click started). `back` (Bug 373): why HQ's check sent
 *  the ticket back and who sent it, in HQ's words (conflicts.ts backWords, backBy): the TPM is told that, not only "to fix its tests". */
async function startEngineer(t: Ticket, opts: { synced?: boolean; quiet?: boolean; fix?: (worktree: string) => string | Promise<string>; fixing?: Fixing; back?: string
  resume?: Resume }): Promise<Agent> {
  const f = getFeature(t.feature_id)!; notClearing(f.repo_id); const repo = opts.synced ? getRepo(f.repo_id)! : await ensureFresh(f.repo_id)
  const wtPath = worktreeOf(t, repo), wtName = path.basename(wtPath), branch = branchOf(t, f)
  const existed = fs.existsSync(wtPath)
  if (existed) {
    // Bug 515: only a folder of HQ's right in the worktrees folder, with no link on the way, is ever replaced
    if (!ownChild(worktreesOf(repo), wtPath)) throw new Error(`${wtPath} isn't a plain folder in ${worktreesOf(repo)} (a link?), so HQ won't use or replace it; move it away by hand`)
    const cur = await git(wtPath, 'rev-parse', '--abbrev-ref', 'HEAD').catch(() => '')
    if (cur !== branch) {
      const dirty = await git(wtPath, 'status', '--porcelain').catch(() => 'unknown')
      if (dirty) throw new Error(`worktree ${wtPath} is on branch ${cur} with uncommitted work; remove it manually`)
      await sweepNow() // Bug 75
      await git(repo.path, 'worktree', 'unlock', wtPath).catch(() => {}); await git(repo.path, 'worktree', 'remove', '--force', wtPath); await git(repo.path, 'worktree', 'prune').catch(() => {})
      emit({ agentId: null, source: 'system', kind: 'worktree.replaced', payload: { path: wtPath, was: cur, branch } })
    }
  }
  if (!fs.existsSync(wtPath)) {
    const base = mergeBase(repo).name // local main for a local-only repo, so a ticket builds on what was merged here
    const exists = await git(repo.path, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).catch(() => '')
    if (exists) await git(repo.path, 'worktree', 'add', wtPath, branch); else await git(repo.path, 'worktree', 'add', '-b', branch, wtPath, base)
  }
  await excludeHqFolders(repo.path)
  // Bug 518: Try it's copy of the user's settings and data leaves the worktree before an engineer works there, and no try starts until it runs
  const tryDone = await leaveTry(t, existed ? wtPath : null, `${t.key} went back to an engineer`)
  try { return await launchIn(t, f, repo, wtPath, wtName, branch, opts) } finally { tryDone() }
}
async function launchIn(t: Ticket, f: Feature, repo: Repo, wtPath: string, wtName: string, branch: string,
  opts: { quiet?: boolean; fix?: (worktree: string) => string | Promise<string>; fixing?: Fixing; back?: string; resume?: Resume }): Promise<Agent> {
  // Installed packages come from the main checkout, so the engineer can run the tests straight away (never blocks the launch)
  await seedPackages(repo.path, wtPath).then((dirs) => { if (dirs.length) emit({ agentId: null, source: 'system', kind: 'worktree.packages', payload: { path: wtPath, dirs } }) },
    (e) => emit({ agentId: null, source: 'system', kind: 'worktree.packages_failed', payload: { path: wtPath, error: String(e) } }))
  const cur = getTicket(t.id) ?? t, spec = cur.spec ?? '' // the TPM may have changed it while this one was starting
  const prompt = opts.fix ? await opts.fix(wtPath) : opts.resume ? await opts.resume.prompt(wtPath)
    : `Ticket ${t.key} (${t.size}): ${t.title}\nFeature: ${f.title}\nBranch: ${branch} (your worktree: ${wtPath})\nExpected files: ${t.expected_files}\nDepends on: ${t.deps}\n\n`
      + `## Spec\n${spec}\n${criteriaBlock(criteriaOf(cur))}\nStart by calling get_ticket, explore the code, write your plan, and call ExitPlanMode.`
  const slot = await nextWorkerSlot(`pending-${t.id}`) // a fix runs on the S model below: no plan, so no opusplan plan→exec switch
  const cmd = suiteCmd(repo, wtPath), told = repo.test_cmd || stepsOf(repo.id) ? cmd : null // Bug 411: saved steps are told like a saved command; what the rules find, as before, isn't
  const tests = told && !t.repairs_main ? `\n\n${testCmdNote(told)}` : '' // a repair's spec has the command: it's the one that failed
  const ports = `\n\n${portsNote(slot.env)}` // Bug 259: its own, not another HQ's
  const a = await launchAgent({
    role: 'engineer', repoId: f.repo_id, featureId: f.id, ticketId: t.id, model: modelFor('engineer', f.repo_id, opts.fix || (opts.resume && sentBack(t)) ? 'S' : t.size), cwd: repo.path, displayName: `eng ${t.key}`, launchPrompt: prompt + tests + ports,
    worktreeName: wtName, size: t.size, repoAllowlist: j<string[]>(repo.network_allowlist, []), editOverrides: j<string[]>(t.edit_overrides, []), extraEnv: slot.env, localPorts: blockPorts(slot.env),
    permissionMode: opts.fix ? 'acceptEdits' : opts.resume?.mode ?? 'plan',
  }).catch((e) => { releaseSlot(`pending-${t.id}`); throw e })
  run('UPDATE worker_slots SET agent_id = ? WHERE idx = ?', a.id, slot.idx)
  return recordStart(t, a, { f, repo, branch, wtPath, slot: slot.idx, how: { fix: !!opts.fix, fixing: opts.fixing, back: opts.back, quiet: opts.quiet, resume: opts.resume } })
}
/** Bug 457: why the engineer a resume takes over from ended, for the TPM's "started on … to take over …", from the reason HQ kept as it ended
 *  (`ended_why`, Bug 122: stopAgent's reason, freshstart.ts, a SessionEnd hook, `lost`). Every resume used to say "after a fresh start". */
const TOOK_OVER: Record<string, string> = { fresh_start: 'after a fresh start', user: 'after the user stopped the last engineer',
  parked: 'after its work was parked', 'replaced by auto mode': 'from the last engineer, which auto mode stopped',
  finished: 'after the last engineer was stopped as the ticket was finished', merged: 'after the last engineer was stopped as its work was merged',
  cancelled: 'after the ticket was cancelled', cleared: 'after the project was cleared', 'removed from HQ': 'after the project was removed from HQ',
  lost: "after the last engineer's process ended without HQ stopping it" }
export function tookOverFrom(prev: Pick<Agent, 'ended_why'> | undefined): string {
  const why = prev?.ended_why ?? ''
  if (why.startsWith('session:')) return "after the last engineer's session ended by itself"
  return TOOK_OVER[why] ?? (prev ? 'from the last engineer, which has ended' : 'the ticket')
}
/** How an engineer started on a ticket, for what startEngineer records: Launch (none of these), a send-back (`fix`, what for), a resume. */
type How = { fix?: boolean; fixing?: Fixing; back?: string; quiet?: boolean; resume?: { status: TicketStatus; noted: boolean } }
/** What startEngineer records once the engineer's session runs: the ticket names it, what waited for the engineer before it is handed over, and the TPM is
 *  told. `adopted` (Bug 398): a session the last backend started and never recorded, taken over now (adoptEngineer). */
function recordStart(t: Ticket, a: Agent, s: { f: Feature; repo: Repo; branch: string; wtPath: string; slot: number | null; how: How; adopted?: boolean }): Agent {
  const { f, repo, branch, wtPath, how } = s
  setTicket(t.id, { status: how.fix ? 'resolving' : how.resume?.status ?? 'planning', prior_status: how.resume ? t.prior_status : null, assignee_agent_id: a.id, branch, worktree_path: wtPath, parked_at: null })
  // Bug 102: what was left for the ticket's engineer that has gone (a spec change, the TPM's messages) is for this one now. Every way an
  // engineer starts on a ticket comes here: launch, relaunch, Resume, and a send-back's Fix conflicts / Fix tests / Build the change.
  const prev = t.assignee_agent_id && t.assignee_agent_id !== a.id ? getAgent(t.assignee_agent_id) : undefined
  if (prev?.status === 'exited') handOver(prev.id, a.id)
  emit({ agentId: a.id, source: 'system', kind: 'ticket.launched', payload: { ticket: t.id, branch, worktree: wtPath, slot: s.slot, fix: !!how.fix, ...(s.adopted ? { adopted: true } : {}) } })
  const why = how.fix ? ` to ${fixWords(how.fixing ?? null, mergeBase(repo).name).to}`
    : how.resume ? ` to take over ${tookOverFrom(prev)}${how.resume.noted ? ' (the last engineer left a handoff note)' : ''}` : ''
  if (!how.quiet) tellTpm(f, how.back ? `HQ: ${t.key} went back to an engineer because ${how.back} Engineer ${a.id} started on it (branch ${branch}). `
    + `Address messages for this ticket to id ${a.id}.` : `HQ: engineer ${a.id} started on ${t.key}${why} (branch ${branch}). Address messages for this ticket to id ${a.id}.`)
  return a
}

/** Bug 184 (and 143): a ticket whose branch moved on after the commit its last open_pr handed over, so it came back: what came after, and whether HQ merged that
 *  commit meanwhile. Null for any other ticket. From git and the ticket, so a fresh engineer after a restart is told too. */
export async function lateCommits(repoPath: string, base: string, t: Ticket): Promise<LateCommits | null> {
  if (!t.finished_sha || !t.branch) return null
  const part = await mergedPart(repoPath, base, t), since = part ? base : t.finished_sha // not in main / not handed over
  if (!part && await git(repoPath, 'merge-base', '--is-ancestor', `refs/heads/${t.branch}`, t.finished_sha).then(() => true, () => false)) return null // nothing after it
  const commits = (await git(repoPath, 'log', '--format=%h %s', `${since}..refs/heads/${t.branch}`, '--').catch(() => '')).split('\n').filter(Boolean)
  return commits.length ? { merged: part?.sha ?? null, finished: t.finished_sha, commits: commits.length > 10 ? [...commits.slice(0, 10), `… and ${commits.length - 10} more`] : commits } : null
}
/** A fresh engineer for a ticket whose engineer left a handoff note: same worktree and branch, briefed with the note, what git
 *  shows and the approved plan (or HQ's instructions for its conflicts or tests). `replace`: it takes the place of the one that just stopped, so
 *  the parallel limit doesn't hold it back; a Resume from parked respects the limit. */
export async function resumeEngineer(ticketId: string, o: { replace?: boolean } = {}): Promise<Agent> {
  const t = getTicket(ticketId); if (!t) throw new Error('unknown ticket')
  if (!['planning', 'implementing', 'awaiting_answer', 'resolving'].includes(t.status) || !t.branch) throw new Error(`${t.key} has nothing to resume (${t.status}).`)
  const old = t.assignee_agent_id ? getAgent(t.assignee_agent_id) : undefined
  if (old && old.status !== 'exited') throw new Error(`${t.key} still has an engineer running (${old.id}).`)
  if (starting.has(t.id)) throw new Error(`${t.key} is already starting.`)
  notClearing(getFeature(t.feature_id)?.repo_id ?? '')
  // Bug 442: a note is handed on once. One an earlier engineer left, which `old` took over from before it ended without one, is left out
  const own = (): string | null => { const n = lastNote(`resume:ticket:${t.id}`, old); return n?.own ? n.text : null }
  const cut = !fixing.has(t.id) ? halfStarted(t) : undefined, noted = !!own()
  if (cut) return resumed(t, adoptEngineer(t, cut, { resume: { status: t.status, noted } }), old, { noted, adopted: true })
  const cap = canLaunch({ ignoreCap: !!o.replace }); if (!cap.ok) throw new Error(cap.why)
  starting.add(t.id)
  try {
    const f = getFeature(t.feature_id)!; const repo = await ensureFresh(f.repo_id); const base = mergeBase(repo)
    const note = own()
    const rev = one<{ edited_plan_text: string | null; plan_text: string }>(`SELECT edited_plan_text, plan_text FROM plan_revisions
      WHERE ticket_id = ? AND verdict IN ('approve', 'approve_with_edits') ORDER BY round DESC, submitted_at DESC`, t.id)
    // Bug 421: sent back (a question meanwhile too): the engineer taking over gets HQ's instructions for it, not the plan from before
    const back = sentBack(t), plan = t.status === 'planning' || back ? null : rev ? rev.edited_plan_text ?? rev.plan_text : null
    const replan = !back && replanDue(t, f.repo_id) // Bug 371: its spec changed after that plan: it plans again, for the user
    const mode = t.status === 'planning' || replan ? 'plan' : 'acceptEdits'
    let hq: BaseMerge = { done: 'none' } // Bug 556: main merged in by HQ first when it changed files the engineer can't write
    const a = await startEngineer(t, { synced: true, resume: { mode, status: t.status, noted: !!note, prompt: async (wt) => {
      let fix: string | null = null
      if (back && t.fixing !== 'changes') hq = await mergeBaseForTicket(t, repo, wt)
      if (back && t.fixing === 'changes') fix = changeText({ t })
      else if (back && forTests(t.fixing)) fix = fixTestsText({ t, base: base.name, failed: testsFailed(t, repo.test_cmd), hq }) // Bug 84
      else if (back) {
        const mh = await git(wt, 'rev-parse', '--git-path', 'MERGE_HEAD').catch(() => '')
        fix = fixConflictsText({ t, base: base.name, files: j<string[]>(t.conflict_files, []), merged: j<string[]>(t.conflict_with, []), inProgress: !!mh && fs.existsSync(path.resolve(wt, mh)), hq })
      }
      return engineerResumePrompt(t, { feature: f.title, worktree: wt, base: base.name, note, git: await gitFacts(wt, base.ref), plan, fix, replan,
        late: fix || t.status !== 'implementing' ? null : await lateCommits(repo.path, base.ref, t) })
    } } })
    emitBaseMerge(t, a.id, base.name, hq)
    return resumed(t, a, old, { noted: !!note })
  } finally { starting.delete(t.id) }
}
/** A resume's engineer runs: the notices about the one before it go, and the Events tab says it took over. Bug 445: what the one before it reported
 *  itself blocked on (and the user hasn't answered) is the new one's: it carries on that work, so it shows on its box and the user's answer to it
 *  closes it. Only here: a send-back's fresh engineer (Fix conflicts, Fix tests, Build the change) starts other work, so an older blocker stays its writer's. */
function resumed(t: Ticket, a: Agent, old: Agent | undefined, o: { noted: boolean; adopted?: boolean }): Agent {
  if (old) { for (const k of ['engineer_exited', 'agent_exited', 'stuck', 'context_high']) resolveKind(k, old.id); moveKind('blocked', old.id, a.id) }
  clearStalled(t.id) // someone is fixing its tests (or building its change) again
  emit({ agentId: a.id, source: 'system', kind: 'ticket.resumed', payload: { ticket: t.id, key: t.key, previous: old?.id ?? null, note: o.noted,
    ...(o.adopted ? { adopted: true } : {}) } })
  return a
}

/** Bugs 389, 398: an engineer the last backend started on `t` (a Launch, a resume, a send-back's fresh engineer) but went down before recording it on the
 *  ticket (startEngineer records it once launchAgent returns): its session runs, from its launch prompt, while the ticket names no engineer, a parked one or
 *  the one that stopped. Newer than the ticket's own engineer and than its park; none while that engineer still runs. Nothing of this backend is starting
 *  one (the callers check `starting` and `fixing` first). */
function halfStarted(t: Ticket): Agent | undefined {
  const own = t.assignee_agent_id ? getAgent(t.assignee_agent_id) : undefined; if (own && own.status !== 'exited') return undefined
  return q<Agent>(`SELECT * FROM agents WHERE role = 'engineer' AND ticket_id = ? AND status != 'exited' AND id IS NOT ? ORDER BY started_at DESC`,
    t.id, t.assignee_agent_id).find((a) => a.started_at >= Math.max(t.parked_at ?? 0, own?.started_at ?? 0))
}
/** It takes the ticket over, recorded as startEngineer would have for `how` (its ports, still under the launch's name, too), so the same click again,
 *  or a resume run again at start-up, starts no second engineer and the ticket doesn't sit there without the one that works on it. */
function adoptEngineer(t: Ticket, a: Agent, how: How): Agent {
  const f = getFeature(t.feature_id)!, repo = getRepo(f.repo_id)!
  run('UPDATE worker_slots SET agent_id = ? WHERE agent_id = ?', a.id, `pending-${t.id}`)
  const slot = one<{ idx: number }>('SELECT idx FROM worker_slots WHERE agent_id = ?', a.id)?.idx ?? null
  recordStart(t, a, { f, repo, branch: branchOf(t, f), wtPath: worktreeOf(t, repo), slot, how, adopted: true })
  return getAgent(a.id) ?? a
}
/** Bug 398: a send-back's fresh engineer (Fix conflicts, Fix tests, Build the change) that the last backend started but never recorded, recorded now as
 *  sendBack would have: the ticket resolving, for what its `fixing` says (kept before the start), and the notices about the engineer before it gone. */
function adoptSentBack(t: Ticket, a: Agent, o: { quiet: boolean }): Agent {
  const got = adoptEngineer(t, a, { fix: true, fixing: t.fixing, quiet: o.quiet })
  if (t.assignee_agent_id) for (const k of ['engineer_exited', 'agent_exited', 'stuck']) resolveKind(k, t.assignee_agent_id)
  clearStalled(t.id); return got
}
const fixing = new Set<string>() // tickets whose Fix conflicts (or fix of their tests, or change of spec) is under way
const leaving = new Map<string, Promise<void>>() // by ticket: its engineer is being stopped because the ticket is finished (stopFinished)
/** A finished ticket's engineer is left this long after its last sign of life (the hook that ended its turn), so its last answer reaches the session. */
export const FINISHED_STOP_MS = Number(process.env.HQ_FINISHED_STOP_MS ?? 2000)
/** Something is still on its way to `a`: not handed to it yet, or handed over and not taken up (the prompt that sets it working hasn't started). */
function onItsWay(a: Agent, t: number): boolean {
  return pendingFor(a).length > 0
    || !!one('SELECT 1 AS x FROM batches WHERE agent_id = ? AND acked_at IS NULL AND dropped_at IS NULL AND handed_at > ?', a.id, t - 180_000)
    || !!one("SELECT 1 AS x FROM messages WHERE to_id = ? AND ack_at IS NULL AND delivery_method = 'tmux' AND delivered_at > ?", a.id, t - 180_000)
}
/** A finished ticket's engineer has nothing left to do, so HQ stops it instead of keeping it (and its memory) until the merge: every
 *  engineer that is idle (its turn ended and no helper of its own still runs) on a ticket that is ready to merge, with nothing on its
 *  way to it, no fresh start under way and nobody in its terminal (nor a turn of its stopped there by Escape). Its worktree and branch
 *  stay; if the ticket comes back (conflicts, tests, a changed spec) a fresh engineer starts on them. Returns the engineers it stopped. */
export function stopFinished(): string[] {
  const t0 = now(), out: string[] = []
  for (const a of liveAgents()) {
    if (a.role !== 'engineer' || a.status !== 'idle' || !a.ticket_id || a.fresh_start_at || (a.takeover_locked_until ?? 0) > t0) continue
    if (a.interrupted_at) continue // Bug 148: stopped mid-turn by Escape in its terminal, not finished; the next turn that ends normally clears it
    if (t0 - (a.last_event_at ?? 0) < FINISHED_STOP_MS) continue // its turn only just ended: whoever calls next (listeners.ts) stops it
    const t = getTicket(a.ticket_id)
    if (!t || !['pr_ready', 'pr_open'].includes(t.status) || fixing.has(t.id) || starting.has(t.id) || leaving.has(t.id) || onItsWay(a, t0)) continue
    out.push(a.id)
    // Nothing above waits, so a send-back either marked the ticket first (and this leaves its engineer alone), or finds this and waits for it.
    leaving.set(t.id, stopAgent(a.id, 'finished').catch(() => {}).finally(() => { leaving.delete(t.id) }))
  }
  return out
}
/** Bug 518: may the ticket be tried now (preview.ts tryGate, set by listeners.ts)? Try it puts a copy of the user's settings and data in its worktree, where no agent may be.
 *  An engineer still there that stopFinished would stop in a moment anyway (the ticket finished, it idle with nothing on its way) is stopped now, once
 *  its last answer's grace is over; any other live engineer of the ticket keeps it from being tried. */
export async function stopForTry(ticketId: string): Promise<boolean> {
  const t = getTicket(ticketId); if (!t) return false
  await leaving.get(t.id)
  const live = liveEngineerOf(t), a = live ? getAgent(live) : undefined; if (!a) return true
  const wait = FINISHED_STOP_MS - (now() - (a.last_event_at ?? 0)); if (wait > 0) await sleep(Math.min(wait, FINISHED_STOP_MS))
  stopFinished(); await leaving.get(t.id)
  return !liveEngineerOf(getTicket(t.id) ?? t)
}
/** The ticket `agentId` finished, when that's why nobody reads its messages any more: HQ stopped it (or is stopping it now) because
 *  the ticket is finished, merged or cancelled (Bug 465: those two stop their engineer too). Its `status` says which. */
export function finishedAndStopped(agentId: string): Ticket | undefined {
  const a = getAgent(agentId), t = a?.role === 'engineer' && a.ticket_id ? getTicket(a.ticket_id) : undefined
  if (!a || !t) return undefined
  if (['pr_ready', 'pr_open'].includes(t.status)) return a.status === 'exited' || leaving.has(t.id) ? t : undefined
  return ['merged', 'cancelled'].includes(t.status) && (a.status === 'exited' || beingStopped(a.id)) ? t : undefined
}
/** A finished ticket goes back to its engineer with HQ's instructions: as a message when it still runs, else a fresh engineer on
 *  the same worktree and branch starts with them. `why`: what it's fixing, kept on the ticket while it's `resolving` (Bug 84). */
async function sendBack(t: Ticket, featureId: string, live: Agent | undefined, text: (launch?: { worktree: string }, hq?: BaseMerge) => string, why: Fixing,
  back?: string): Promise<{ via: 'message' | 'launch'; engineer: string }> {
  // Bug 556: every send-back but a changed spec starts with merging main in: HQ does that itself when main changed files the engineer can't write
  const repo = getRepo(getFeature(featureId)!.repo_id)!, merges = why !== 'changes'
  let hq: BaseMerge = { done: 'none' }
  if (live) {
    const tryDone = await leaveTry(t, t.worktree_path, `${t.key} went back to its engineer`) // Bug 518: a live engineer never meets a try's copy
    try {
      if (merges) hq = await mergeBaseForTicket(t, repo, t.worktree_path)
      setTicket(t.id, { status: 'resolving', prior_status: null, fixing: why })
      sendMessage({ featureId, channel: 'dm', from: 'hq', to: live.id, reason: 'fyi', body: text(undefined, hq) })
      emitBaseMerge(t, live.id, mergeBase(repo).name, hq); return { via: 'message', engineer: live.id }
    } finally { tryDone() }
  }
  starting.add(t.id)
  try {
    setTicket(t.id, { fixing: why })
    const fix = async (worktree: string) => { if (merges) hq = await mergeBaseForTicket(t, repo, worktree); return text({ worktree }, hq) }
    const engineer = (await startEngineer(t, { synced: true, fix, fixing: why, back })).id
    emitBaseMerge(t, engineer, mergeBase(repo).name, hq)
    if (t.assignee_agent_id) for (const k of ['engineer_exited', 'agent_exited', 'stuck']) resolveKind(k, t.assignee_agent_id) // the old engineer's notices
    return { via: 'launch', engineer }
  } finally { starting.delete(t.id) }
}
/** Bug 206: what a ticket.fix_tests event says it came back for (the Events tab reads it): what it went back to fix, not just whether the tests hung. Bug 373:
 *  and, for tests that passed with named ones unseen, how many those were. */
const backWhy = (why: Fixing, failed: Failed) => ({ why, hung: !!failed.hung,
  ...(failed.unproven && (why === 'tests' || why === 'tests_unseen') ? { unproven: true, ...(failed.missing ? { missing: failed.missing } : {}) } : {}) })
/** Auto mode: the tests failed on main plus this ticket, so it goes back to its engineer, even over the parallel limit (like Fix conflicts). */
export async function fixTests(ticketId: string, failed: Failed): Promise<{ via: 'message' | 'launch'; engineer: string }> {
  const t = getTicket(ticketId); if (!t) throw new Error('unknown ticket')
  if (!['pr_ready', 'pr_open'].includes(t.status) || !t.branch) throw new Error(`${t.key} has nothing to fix (${t.status}).`)
  if (fixing.has(t.id) || starting.has(t.id)) throw new Error(`${t.key} is already being fixed`)
  fixing.add(t.id)
  try {
    await leaving.get(t.id) // its engineer is on its way out: a fresh one starts instead
    const cut = halfStarted(getTicket(t.id) ?? t); if (cut) adoptSentBack(getTicket(t.id) ?? t, cut, { quiet: true }) // Bug 398: the message below goes to it
    const f = getFeature(t.feature_id)!, repo = getRepo(f.repo_id)!, base = mergeBase(repo).name
    const liveId = one<{ id: string }>("SELECT id FROM agents WHERE role = 'engineer' AND status != 'exited' AND ticket_id = ? ORDER BY started_at DESC", t.id)?.id
    const live = liveId ? getAgent(liveId) : undefined
    if (live && !(await tmux.hasSession(live.tmux_session))) throw new Error(`${t.key}'s engineer (${live.id}) can't be reached right now`)
    if (!live) { const cap = canLaunch({ ignoreCap: true }); if (!cap.ok) throw new Error(cap.why) }
    keepTestsFailed(t, failed); clearStalled(t.id)
    // Bug 373: what came back and why, in HQ's words; Bug 448: and that it's on its branch, not on main
    const why = fixingFor(failed), back = `${backWords(failed, base)}. ${backBy(failed)} ${onlyOnBranch(t, base)}`
    const r = await sendBack(t, f.id, live, (launch, hq) => fixTestsText({ t, base, failed, launch, hq }), why, back)
    emit({ agentId: r.engineer, source: 'system', kind: 'ticket.fix_tests', payload: { ticket: t.id, key: t.key, via: r.via, test: failed.test, ...backWhy(why, failed) } })
    // a fresh engineer's start tells the TPM (startEngineer); one that still runs got a message, and the TPM used to hear nothing until "fixed its tests"
    if (r.via === 'message') tellTpm(f, `HQ: ${t.key} went back to its engineer (${r.engineer}, still running) because ${back}`)
    return r
  } finally { fixing.delete(t.id) }
}
/** The TPM changed the spec of a ticket that is already finished (update_ticket_spec): the change is saved and the ticket goes back
 *  to its engineer to build it, as a message when it still runs, else a fresh engineer on the same worktree and branch, even over
 *  the parallel limit. It is `resolving` until open_pr finishes it again, so the old work can't merge meanwhile. If it can't go
 *  back, nothing is saved: finished work never sits under a spec it doesn't match. */
export async function changeFinished(ticketId: string, change: { spec?: string; title?: string; criteria?: string }): Promise<{ via: 'message' | 'launch'; engineer: string }> {
  const t = getTicket(ticketId); if (!t) throw new Error('unknown ticket')
  if (!['pr_ready', 'pr_open'].includes(t.status) || !t.branch) throw new Error(`${t.key} isn't finished (${t.status})`)
  if (fixing.has(t.id) || starting.has(t.id)) throw new Error(`${t.key} is going back to its engineer for something else right now`)
  const f = getFeature(t.feature_id)!; notClearing(f.repo_id)
  fixing.add(t.id)
  try {
    await leaving.get(t.id)
    const cut = halfStarted(getTicket(t.id) ?? t); if (cut) adoptSentBack(getTicket(t.id) ?? t, cut, { quiet: true }) // Bug 398: the message below goes to it
    const liveId = one<{ id: string }>("SELECT id FROM agents WHERE role = 'engineer' AND status != 'exited' AND ticket_id = ? ORDER BY started_at DESC", t.id)?.id
    const live = liveId ? getAgent(liveId) : undefined
    if (live && !(await tmux.hasSession(live.tmux_session))) throw new Error(`its engineer (${live.id}) can't be reached right now`)
    if (!live) { const cap = canLaunch({ ignoreCap: true }); if (!cap.ok) throw new Error(cap.why) }
    setTicket(t.id, change); const cur = getTicket(t.id)!
    const r = await sendBack(cur, f.id, live, (launch) => changeText({ t: cur, launch }), 'changes')
      .catch((e) => { setTicket(t.id, { spec: t.spec, title: t.title, criteria: t.criteria, fixing: t.fixing }); throw e })
    resolveKindForTicket('conflicts_fixed', t.id) // "ready to merge again" isn't true any more
    // Bug 394 follow-up: the plan round it was changed after, for planWords (no new plan is made for the change); pinned, so the TPM is told for as long
    // as the ticket lasts, not only while the event log keeps its rows
    const ev = emit({ agentId: r.engineer, source: 'mcp', kind: 'ticket.change', payload: { ticket: t.id, key: t.key, via: r.via, round: cur.plan_round } })
    run('UPDATE events SET pinned = 1 WHERE id = ?', ev.id!)
    return r
  } finally { fixing.delete(t.id) }
}

/** "Fix conflicts" for a finished ticket that conflicts with main (or a resolving one whose engineer has gone). HQ checks
 *  again first (GitHub repos fetch); clean now → nothing starts. Otherwise its engineer gets HQ's instructions: as a message
 *  when it still runs, else a fresh engineer on the same worktree and branch starts with them, even over the parallel limit.
 *  A resolving ticket that went back for its tests (Bug 84; the button reads Fix tests) or for a changed spec (Build the change) gets
 *  those instructions again instead. */
export async function fixConflicts(ticketId: string): Promise<{ key: string; clean: boolean; via?: 'message' | 'launch'; engineer?: string }> {
  const t0 = getTicket(ticketId); if (!t0) throw new Error('unknown ticket')
  if (!['pr_ready', 'pr_open', 'resolving'].includes(t0.status) || !t0.branch) throw new Error(`${t0.key} has nothing to fix (${t0.status}).`)
  const again = t0.status === 'resolving' ? t0.fixing : null, tests = forTests(again), doing = (base: string) => fixWords(again, base).ing
  if (fixing.has(t0.id) || starting.has(t0.id)) {
    throw new Error(again === 'changes' ? `${t0.key}'s change is already being built` : `${t0.key}'s ${tests ? 'tests are' : 'conflicts are'} already being fixed`)
  }
  notClearing(getFeature(t0.feature_id)?.repo_id ?? '')
  fixing.add(t0.id)
  try {
    await leaving.get(t0.id)
    const f = getFeature(t0.feature_id)!; if (f.status === 'cancelled') throw new Error(`${f.title} is cancelled`)
    // Bug 398: the fresh engineer a send-back of the last backend started before it went down: it already has HQ's instructions (its launch prompt), so it
    // takes the ticket over and nothing is sent again.
    const cur = getTicket(t0.id) ?? t0, cut = halfStarted(cur)
    if (cut) {
      const a = adoptSentBack(cur, cut, { quiet: false }); for (const k of ['merge_conflict', 'conflicts_fixed']) resolveKindForTicket(k, cur.id)
      return { key: cur.key, clean: false, via: 'launch', engineer: a.id }
    }
    const liveId = one<{ id: string }>("SELECT id FROM agents WHERE role = 'engineer' AND status != 'exited' AND ticket_id = ? ORDER BY started_at DESC", t0.id)?.id
    const live = liveId ? getAgent(liveId) : undefined
    if (live && !(await tmux.hasSession(live.tmux_session))) throw new Error(`${t0.key}'s engineer (${live.id}) can't be reached right now; try again in a minute.`)
    if (live && t0.status === 'resolving') { // again only once it has stopped working without finishing, and nothing from HQ waits for it
      if (live.status !== 'idle') throw new Error(`${t0.key}'s engineer (${live.id}) is already ${doing(mergeBase(getRepo(f.repo_id)!).name)}`)
      if (one("SELECT 1 AS x FROM messages WHERE from_id = 'hq' AND to_id = ? AND delivered_at IS NULL", live.id)) throw new Error(`HQ's instructions to ${live.id} haven't been delivered yet`)
    }
    if (!live) { const cap = canLaunch({ ignoreCap: true }); if (!cap.ok) throw new Error(cap.why) }
    if (again === 'changes') { // the change's instructions again: the spec in get_ticket is the one to build
      const { via, engineer } = await sendBack(t0, f.id, live, (launch) => changeText({ t: t0, launch }), again)
      clearStalled(t0.id)
      emit({ agentId: engineer, source: 'ui', kind: 'ticket.change', payload: { ticket: t0.id, key: t0.key, via, again: true } })
      return { key: t0.key, clean: false, via, engineer }
    }
    if (tests) { // its tests' instructions again, with what they printed: nothing to check against main first
      const repo = getRepo(f.repo_id)!, base = mergeBase(repo).name, failed = testsFailed(t0, repo.test_cmd)
      const back = `${backWords(failed, base)}. Its last engineer stopped before finishing, so another takes it up. ${onlyOnBranch(t0, base)}`
      const { via, engineer } = await sendBack(t0, f.id, live, (launch, hq) => fixTestsText({ t: t0, base, failed, launch, hq }), again, back)
      clearStalled(t0.id)
      emit({ agentId: engineer, source: 'ui', kind: 'ticket.fix_tests', payload: { ticket: t0.id, key: t0.key, via, test: failed.test, ...backWhy(again, failed), again: true } })
      return { key: t0.key, clean: false, via, engineer }
    }
    const repo = await ensureFresh(f.repo_id).catch((e) => { throw new Error(`HQ couldn't bring ${getRepo(f.repo_id)?.name ?? 'the repo'} up to date: ${(e as Error).message}`) })
    const t = getTicket(t0.id)!, base = mergeBase(repo)
    if (!['pr_ready', 'pr_open', 'resolving'].includes(t.status)) throw new Error(`${t.key} has nothing to fix (${t.status}).`) // merged while fetching
    const files = await conflictsWith(repo.path, base.ref, `refs/heads/${t.branch}`)
    if (files === null) throw new Error(`git couldn't check ${t.branch} against ${base.name}`)
    if (!files.length && t.status !== 'resolving') { // fixed by hand meanwhile: nothing to do
      clearConflict(t.id); emit({ agentId: null, source: 'ui', kind: 'ticket.fix_conflicts', payload: { ticket: t.id, key: t.key, clean: true } })
      return { key: t.key, clean: true }
    }
    const merged = files.length ? await whoMergedFirst(repo, t, files, base.ref) : []
    const mh = t.worktree_path && fs.existsSync(t.worktree_path) ? await git(t.worktree_path, 'rev-parse', '--git-path', 'MERGE_HEAD').catch(() => '') : ''
    const inProgress = !!mh && fs.existsSync(path.resolve(t.worktree_path!, mh)) // read before HQ's own merge (Bug 556), which says what it did itself
    const text = (launch?: { worktree: string }, hq?: BaseMerge) => fixConflictsText({ t, base: base.name, files, merged, inProgress, launch, hq })
    const { via, engineer } = await sendBack(t, f.id, live, text, null)
    for (const k of ['merge_conflict', 'conflicts_fixed']) resolveKindForTicket(k, t.id) // a later conflict gets a fresh notice
    emit({ agentId: engineer, source: 'ui', kind: 'ticket.fix_conflicts', payload: { ticket: t.id, key: t.key, clean: false, via, files, merged } })
    if (via === 'message') tellTpm(f, `HQ: ${t.key} conflicts with ${base.name}${merged.length ? ` after ${merged.join(', ')} merged` : ''}; its engineer ${engineer} is merging ${base.name} in now.`)
    return { key: t.key, clean: false, via, engineer }
  } finally { fixing.delete(t0.id) }
}

/** Cancel a ticket: it can't start again, its engineer (if one runs) stops, an open plan review closes, notices about it go,
 *  and the TPM hears it from HQ. Its branch and worktree are kept. A merged ticket can't be cancelled; a cancelled one is left. */
/** "T4", "T4 and T5", "T4, T5 and T6". */
const listKeys = (ks: string[]): string => ks.length < 2 ? ks.join('') : `${ks.slice(0, -1).join(', ')} and ${ks.at(-1)}`
/** Tickets not merged or cancelled that wait on `key`: they can't start until the TPM rewires them (Bug 50). */
export const waitingOn = (featureId: string, key: string): string[] =>
  tickets(featureId).filter((x) => x.status !== 'merged' && x.status !== 'cancelled' && j<string[]>(x.deps, []).includes(key)).map((x) => x.key)

/** set_dependencies (Bug 50): which tickets must merge before this one may start, replacing its list. Only before it starts. */
export function setDependencies(ticketId: string, keys: string[]): string[] {
  const t = getTicket(ticketId); if (!t) throw new Error('unknown ticket')
  if (t.status !== 'queued' || t.assignee_agent_id) throw new Error(`${t.key} has already started (${t.status}); its dependencies don't matter any more`)
  const want = [...new Set(keys.map((k) => k.trim()).filter(Boolean))]
  const bad = depsProblem(t.key, want, tickets(t.feature_id)); if (bad) throw new Error(bad)
  setTicket(t.id, { deps: JSON.stringify(want) })
  emit({ agentId: null, source: 'mcp', kind: 'ticket.deps_changed', payload: { ticket: t.id, key: t.key, depends_on: want } })
  return want
}

export async function cancelTicket(ticketId: string, opts: { tell?: boolean; asked?: boolean } = {}): Promise<{ key: string; stopped: string | null }> {
  const t = getTicket(ticketId); if (!t) throw new Error('unknown ticket')
  notClearing(getFeature(t.feature_id)?.repo_id ?? '') // Bug 347: it would stop an engineer writing its Clear note, and the board goes anyway
  if (t.status === 'merged') throw new Error(`${t.key} is already merged`)
  if (t.status === 'cancelled') return { key: t.key, stopped: null }
  if (starting.has(t.id)) throw new Error(`${t.key} is starting an engineer right now; try again in a moment`)
  const at = now()
  tx(() => { // cancelled first: the engineer's stop frees a slot, and fillSlots must not start this ticket in it
    setTicket(t.id, { status: 'cancelled', go_ahead: 0 })
    for (const r of q<{ id: string }>("SELECT id FROM review_requests WHERE ticket_id = ? AND status = 'open'", t.id)) {
      run("UPDATE review_requests SET status = 'abandoned', answered_at = ?, closed_reason = 'cancelled' WHERE id = ?", at, r.id)
      patch('review', r.id, { status: 'abandoned', closed_reason: 'cancelled', answered_at: at })
    }
  })
  resolveForTicket(t.id)
  const eng = t.assignee_agent_id ? getAgent(t.assignee_agent_id) : undefined
  const stopped = eng && eng.status !== 'exited' ? eng.id : null
  if (stopped) await stopAgent(stopped, 'cancelled')
  emit({ agentId: stopped, source: 'ui', kind: 'ticket.cancelled', payload: { ticket: t.id, key: t.key, stopped } })
  const f = getFeature(t.feature_id)
  if (f && opts.tell !== false) {
    const waiting = waitingOn(f.id, t.key), them = waiting.length === 1 ? 'it' : 'them'
    tellTpm(f, `HQ: ${opts.asked ? `The user OK'd removing ${t.key}; it is cancelled` : `The user cancelled ${t.key}`}${stopped ? ` and its engineer ${stopped} was stopped` : ''}.`
      + ` Don't assign it again.${waiting.length ? ` ${listKeys(waiting)} waited on it and can't start until you rewire ${them} with set_dependencies (or remove ${them} with cancel_ticket).` : ''}`)
  }
  return { key: t.key, stopped }
}
/** Cancel a feature: every ticket not merged yet is cancelled (engineers stop). The project's TPM stays (Bug 52) and is told. */
export async function cancelFeature(featureId: string): Promise<{ tickets: string[]; stopped: string[] }> {
  const f = getFeature(featureId); if (!f) throw new Error('unknown feature')
  notClearing(f.repo_id) // Bug 347: as cancelTicket
  if (f.status === 'cancelled') return { tickets: [], stopped: [] }
  const done: string[] = [], stopped: string[] = []
  for (const t of tickets(f.id)) {
    if (t.status === 'merged' || t.status === 'cancelled') continue
    const r = await cancelTicket(t.id, { tell: false }); done.push(r.key); if (r.stopped) stopped.push(r.stopped)
  }
  run("UPDATE features SET status = 'cancelled', updated_at = ? WHERE id = ?", now(), f.id); patch('feature', f.id, { status: 'cancelled' }); closeAsks(f.id)
  writeFeatureMd(getFeature(f.id)!); sweepNotices() // its file says "cancelled" now, and PROJECT.md drops it (Bug 250)
  tellTpm(f, `HQ: The user cancelled feature ${f.handle ?? ''} "${f.title}"${done.length ? `: ${listKeys(done)} ${done.length === 1 ? 'is' : 'are'} cancelled` : ''}. Don't add to it.`)
  emit({ agentId: null, source: 'ui', kind: 'feature.cancelled', payload: { feature: f.id, tickets: done, stopped } })
  return { tickets: done, stopped }
}
/** "Start" on the TPM box's Your turn (Bug 52): every feature's ready tickets in the project. All of them get the go-ahead before
 *  one fill, so the TPM hears about the click once (Bug 127), not once per feature. */
export async function startReadyRepo(repoId: string): Promise<{ started: string[]; queued: string[] }> {
  notClearing(repoId)
  const mine = features().filter((x) => x.repo_id === repoId && x.status !== 'cancelled')
  for (const f of mine) goAhead(f)
  const started = await fillSlots()
  return { started, queued: mine.flatMap((f) => waitingForSlot(tickets(f.id))) }
}
/** Every ticket of the feature that may start now gets the go-ahead, except one the user is being asked whether to remove (Bug 50). */
function goAhead(f: Feature): void {
  const going = new Set(openAsks().map((a) => actionOf(a)?.ticket))
  for (const t of readyTickets(tickets(f.id), j<string[]>(f.merge_order, []))) if (!going.has(t.id)) setTicket(t.id, { go_ahead: 1 })
}
const waitingForSlot = (all: Ticket[]): string[] => all.filter((t) => t.go_ahead && t.status === 'queued' && !t.assignee_agent_id).map((t) => t.key)
/** "Start ready": every ticket of the feature that may start now gets the go-ahead; they start as parallel slots allow. */
export async function startReady(featureId: string): Promise<{ started: string[]; queued: string[]; blocked: { key: string; on: string[] }[] }> {
  const f = getFeature(featureId); if (!f || f.status === 'cancelled') throw new Error('unknown feature')
  notClearing(f.repo_id)
  goAhead(f)
  const started = await fillSlots()
  const all = tickets(featureId)
  return {
    started,
    queued: waitingForSlot(all),
    blocked: all.filter((t) => t.status === 'queued' && unmergedDeps(t, all).length).map((t) => ({ key: t.key, on: unmergedDeps(t, all) })),
  }
}
let filling: Promise<unknown> = Promise.resolve()
type Started = { ticketId: string; agentId: string }
/** One notice to the project's TPM for the engineers one fill started (Bug 127), each with its id and branch: the TPM addresses a
 *  ticket's messages to its engineer. One engineer: the same words as any other start. Go-ahead tickets that still wait for a slot are
 *  named, so the TPM doesn't tell the user they are "ready to start" (nothing to click: HQ starts them as slots free up). On auto, HQ
 *  gave the go-ahead, not the user. */
function tellStarted(repoId: string, started: Started[]): void {
  const tpm = liveTpm(repoId); if (!tpm) return // a TPM that starts later is briefed with the board as it stands
  // Read again: one cancelled while the rest were starting was already reported, with its engineer stopped
  const rows = started.map((s) => ({ t: getTicket(s.ticketId), id: s.agentId })).filter((r): r is { t: Ticket; id: string } => !!r.t && r.t.status !== 'cancelled')
  if (!rows.length) return
  const fids = new Set(rows.map((r) => r.t.feature_id)), featureId = fids.size === 1 ? [...fids][0] : null
  const waiting = features().filter((f) => f.repo_id === repoId && f.status !== 'cancelled').flatMap((f) => waitingForSlot(tickets(f.id)))
  const one1 = rows.length === 1 ? rows[0] : null
  const head = one1 ? `HQ: engineer ${one1.id} started on ${one1.t.key} (branch ${one1.t.branch}). Address messages for this ticket to id ${one1.id}.`
    : `HQ: ${rows.length} engineers started, one per ticket: ${rows.map((r) => `${r.id} on ${r.t.key} (branch ${r.t.branch})`).join(', ')}. `
      + 'Address messages for a ticket to its engineer\'s id.'
  const r = getRepo(repoId), many = waiting.length > 1, auto = !!r && autoGoing(r) // stopped, the go-ahead came from the user's Start (Bug 246)
  const how = `${many ? 'have' : 'has'} ${auto ? 'the go-ahead' : 'the user\'s go-ahead'} too and `
    + (many ? 'start by themselves as engineer slots free' : 'starts by itself when an engineer slot frees')
  const rest = waiting.length ? ` ${listKeys(waiting)} ${how} up${auto ? '.' : ': there is nothing for the user to click.'}` : ''
  sendMessage({ repoId, featureId, channel: 'dm', from: 'hq', to: tpm.id, reason: 'fyi', body: head + rest })
}
/** Start go-ahead tickets while parallel slots are free, oldest feature first. One fill at a time so no ticket starts twice;
 *  each repo is synced once per fill, not once per ticket. Each project's TPM is told once, when the fill ends (Bug 127): one notice
 *  per engineer woke it after the first start, and it answered while the rest were still starting ("still ready to start"). */
export function fillSlots(): Promise<string[]> {
  const job = filling.then(async () => {
    const started: string[] = []; const synced = new Set<string>(); const told = new Map<string, Started[]>()
    try { for (;;) {
      const asking = new Set(openAsks().map((a) => actionOf(a)?.ticket)) // Bug 50: not while the user is asked whether to remove it
      const next = features().filter((f) => f.status !== 'cancelled' && !closedWhy(f.repo_id)).reverse()
        .flatMap((f) => readyTickets(tickets(f.id), j<string[]>(f.merge_order, [])).filter((t) => t.go_ahead && !starting.has(t.id) && !asking.has(t.id)))
        .sort((a, b) => Number(!!b.repairs_main) - Number(!!a.repairs_main))[0] // a repair first: nothing merges until it's in
      if (!next || !canLaunch({ ignoreCap: !!next.repairs_main }).ok) break
      const repoId = getFeature(next.feature_id)!.repo_id
      try {
        const a = await launchEngineer(next.id, { synced: synced.has(repoId), quiet: true }); synced.add(repoId); started.push(next.key)
        told.set(repoId, [...told.get(repoId) ?? [], { ticketId: next.id, agentId: a.id }])
      } catch (e) {
        setTicket(next.id, { go_ahead: 0 }); attention('launch_failed', `${next.key} could not start: ${(e as Error).message}`, { ticketId: next.id }); break
      }
    } } finally { for (const [repoId, s] of told) tellStarted(repoId, s) } // also when the loop stopped on a failed launch
    return started
  })
  filling = job.catch(() => {}); return job
}
