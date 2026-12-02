// The briefings HQ writes for new sessions: the project's TPM (Bug 52) and an engineer taking over a ticket, from HQ's records.
import { conflictFiles, fixWords } from './conflicts.ts'
import { names } from './localmerge.ts'
import { j } from './util.ts'
import { unmergedDeps } from './readiness.ts'
import type { Message } from './delivery.ts'
import { autoGoing, hqMoves, type Feature, type Repo, type Ticket } from './records.ts'
import { criteriaBlock, criteriaOf } from './criteria.ts'
import { replanDue } from './replan.ts'
import { NO_ENGINEER } from './stopword.ts'

/** Bug 301: its PR was closed on GitHub without merging. The board offers Merge (a new PR, merged) and Make PR; auto mode merges it through a new PR. */
const closedPr = (t: Ticket, hq: boolean): string => `finished and pushed; PR #${t.pr_number} was closed on GitHub without merging, so `
  + (hq ? 'HQ opens a new PR and merges it' : 'it waits for the user: Merge or Make PR opens a new one')
/** Where a ticket stands, in words, for a TPM taking over. Bug 193: on auto, HQ starts, checks, tests and merges tickets (autoOnWords), so the words say
 *  so. Not a parked ticket, and nothing starts or merges while auto mode is stopped: the user does, as the board's buttons say (hqMoves). Plans are the
 *  exception: HQ checks every plan while auto mode is on, stopped or parked too (gate.ts, plancheck.ts autoOn), as the board says (Bug 292). The TPM
 *  never starts while its project is being cleared (tpm.ts notClearing), so these words have no clearing case. */
function standing(t: BoardTicket, all: Ticket[], repo: Repo): string {
  const on = !!repo.auto_mode, hq = hqMoves(repo, t), main = repo.default_branch // Bug 210: the project's own, say master
  const waits = unmergedDeps(t, all), clash = conflictLine(t, hq, main)
  const at = (doing: string, working: string): string => t.engineer ? stoppedLine(t.engineer, doing) : working // Bug 466
  const now = ((): string => {
    switch (t.status) {
      case 'queued': return waits.length ? `waits for ${waits.join(', ')} to merge` : t.go_ahead ? 'started: HQ starts an engineer on it when a slot frees up (Bug 127)'
        : hq ? 'ready; HQ starts it when your turn ends' : 'ready to start (the user starts it from HQ)'
      case 'planning': return at('writing its plan', 'an engineer is writing its plan')
      case 'plan_review': return on ? 'HQ checks its plan, then approves it or sends it back' : "its plan waits for the user's review"
      case 'implementing': return replanDue(t, repo.id) ? at('making a new plan for its changed spec (Bug 371)',
        'its spec changed after its plan was approved: its engineer shows the user a new plan first (Bug 371)') : at('building it', 'an engineer is building it')
      case 'awaiting_answer': return 'its engineer waits for an answer'
      case 'escalated': return 'escalated to the user'
      case 'pr_ready': if (clash) return `finished${t.pr_state === 'local' ? '' : ' and pushed'}, but it ${clash}`
        if (t.pr_state === 'closed') return closedPr(t, hq)
        return t.pr_state === 'local' ? `finished; ${hq ? `HQ tests it on ${main} and merges it` : 'waits for the user to merge it'}`
        : `finished and pushed; ${hq ? `HQ tests it on ${main}, opens its PR and merges it` : 'the user tries it, then merges it or makes a PR from HQ'}` // Bug 292: names who
      case 'pr_open': if (clash) return `finished, but PR #${t.pr_number} ${clash}`
        if (t.pr_state === 'closed') return closedPr(t, hq)
        return hq ? `finished; HQ tests PR #${t.pr_number} on ${main} and merges it` : `finished; PR #${t.pr_number} waits for the user's merge`
      case 'resolving': { const ing = fixWords(t.fixing, main).ing; return at(ing, `its engineer is ${ing}`) }
      default: return t.status
    }
  })()
  return repo.auto_mode && t.auto_parked_why ? `${now} (auto mode parked it: ${t.auto_parked_why.replace(/\.$/, '')})` : now
}
/** Bug 466: a ticket on a new TPM's board, with list_tickets' `engineer` word (stopword.ts engineerWord) when its engineer isn't working (tpm.ts board). */
export type BoardTicket = Ticket & { engineer?: string | null }
/** Bug 466: a ticket at work whose engineer isn't working, in list_tickets' words (Bug 452), with what it was doing and what sets it going again. */
const stoppedLine = (word: string, doing: string): string => word === NO_ENGINEER ? `${NO_ENGINEER}: its engineer stopped while ${doing}`
  : `its engineer is ${word} while ${doing} (${word === 'interrupted' ? 'its turn was cut short; a message to it sets it going again'
    : "the user's Resume sets it going again"})`
/** Bug 243: a finished ticket that conflicts with the default branch, in the board's words (which files, who merged first), and who moves next: on auto
 *  HQ sends it back to its engineer (auto.ts), else the user presses Fix conflicts on its box. null when it merges cleanly. */
function conflictLine(t: Ticket, hq: boolean, main: string): string | null {
  if (t.conflict_files == null) return null
  const files = conflictFiles(t), first = j<string[]>(t.conflict_with, [])
  return `conflicts with ${main}${files.length ? ` in ${names(files)}` : ''}${first.length ? ` (${first.join(', ')} merged first)` : ''}; `
    + (hq ? `HQ has its engineer merge ${main} in and fix them` : `the user presses Fix conflicts in HQ, and its engineer merges ${main} in`)
}
/** What each mode means, for the TPM: its launch prompt (Bug 163) and HQ's notice when the user switches auto mode (auto.ts setAuto). `base`: the
 *  project's default branch, which HQ tests on and merges into (Bug 210: not always main). */
export const autoOnWords = (base: string): string => `HQ starts ready tickets when your turn ends, approves plans, tests finished tickets on ${base}, merges them`
  + ' and fixes conflicts'
export const AUTO_OFF_WORDS = 'the user starts tickets, approves plans and merges from HQ, and HQ runs no tests before a merge'
/** Bug 163: the mode either way, never only when it's on. A TPM started after the user turned auto off (with no TPM running to be told)
 *  had only its history, written while auto was on ("HQ ran the tests before each merge"), and repeated it. `history`: messages or a
 *  note from earlier sessions are in the prompt, which may come from the other mode. */
function autoLine(repo: Repo, history: boolean): string {
  return repo.auto_mode ? `Auto mode is on for this project: ${autoOnWords(repo.default_branch)}. Follow the Auto mode rule in your instructions.`
    + (repo.auto_stopped_why ? ` It is stopped right now (${repo.auto_stopped_why.replace(/\.$/, '')}): nothing starts or merges by itself until the user presses`
      + ' Resume, and meanwhile the user starts and merges tickets from HQ.' : '') // Bug 193: the board's lines say "the user" then
    + (history ? ' If earlier messages or the handoff note say the user starts or merges tickets, that was while auto mode was off.' : '')
    : `Auto mode is off for this project: ${AUTO_OFF_WORDS}. Don't tell the user HQ tested or merged anything by itself; each "merged" notice says what HQ ran.`
    + (history ? ' If earlier messages or the handoff note say HQ starts, tests or merges tickets by itself, that was while auto mode was on.' : '')
}
/** A time as HQ writes it in what agents read: UTC, to the minute (as update_handoff's entries). */
const stamp = (t: number): string => `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`
/** The launch prompt of the project's TPM (Bug 52), built from HQ's records, never from an old session. `previous`: the session
 *  it takes over from (a fresh start, a resume, a TPM that stopped), with its handoff note. `cleared`: the user just cleared the
 *  board; `clearedSince`: no TPM session has run since the last Clear (Bug 477). `message`: what the user just wrote, when that is what
 *  starts it. PROJECT.md and features/ have the rest. */
export function tpmPrompt(repo: Repo, o: { ws: string; previous: string | null; note?: string | null; olderNote?: number | null;
  board: { f: Feature; tickets: BoardTicket[] }[]; messages: Message[]; message?: string | null; cleared?: boolean; clearedSince?: boolean;
  context?: boolean; localOnly?: boolean }): string {
  const name = (f: Feature) => f.handle ? `${f.handle} ${f.title}` : f.title
  const board = o.board.map(({ f, tickets }) => `- ${name(f)}\n${tickets.map((t) => `  - ${t.key} (${t.size}) ${t.title}: ${standing(t, tickets, repo)}${t.branch ? ` · branch ${t.branch}` : ''}`)
    .join('\n') || '  - no tickets yet'}`).join('\n')
  const talk = o.messages.map((m) => `- ${m.from_id === 'user' ? 'User' : 'TPM'}: ${m.body.length > 400 ? `${m.body.slice(0, 400)}…` : m.body}`).join('\n')
  const head = o.previous || o.note
    ? `You are taking over as the TPM of project "${repo.name}" (read-only copy at ${repo.path}; your workspace is ${o.ws}). The previous TPM session`
      + `${o.previous ? ` (${o.previous})` : ''} has ended; nothing from it carries over except what is written here, in PROJECT.md and in features/.`
    : `You are the TPM of project "${repo.name}" (read-only copy at ${repo.path}; your workspace is ${o.ws}).`
  const files = ' PROJECT.md in your workspace says what the project is, what has been built so far and what is on the board; features/ has each open'
    + ' feature\'s request, tickets, decisions and specs. HQ keeps both up to date.'
  const cleared = o.cleared ? '\n\nThe user just cleared the board: every ticket that was on it is gone (their code stays on their branches). They are not open'
    + ' work any more; don\'t bring them up as such. "Built so far" in PROJECT.md is what exists in the code.' : ''
  const extra = (o.context ? '\n\nCONTEXT.md in your workspace is what the user asked for when this project started; keep it in mind.' : '')
    + `\n\n${autoLine(repo, o.messages.length > 0 || !!o.note)}`
    + (o.localOnly ? `\n\nHQ can't push to ${repo.name}, so nothing in it goes to GitHub: no PRs; ${autoGoing(repo) ? 'HQ merges' : 'the user merges'} finished tickets into the local`
      + ` ${repo.default_branch}${autoGoing(repo) ? '' : ' from HQ'}.` : '') // stopped: the user, until Resume (Bug 292)
  // Bug 442: `olderNote` (when it was left): an earlier session's note; the last one ended without writing its own. It stays the project's memory (Bug 52)
  // Bug 477: `clearedSince`: the board was cleared after the last session, so there is no ticket list or message to point at: the note's tickets are gone
  const gone = 'the board was cleared after it was written: any tickets it names are gone, their code kept on their branches'
  const note = !o.note ? '' : o.olderNote ? `\n\nThe handoff note an earlier TPM session left on ${stamp(o.olderNote)}. The last session${o.previous ? ` (${o.previous})` : ''}`
    + ` ended without writing one, so what this says is in flight or next may be out of date${o.clearedSince ? `, and ${gone}.`
      : ': HQ\'s ticket list above and the last messages are newer.'}\n${o.note}`
    : `\n\nThe previous TPM's handoff note (${o.clearedSince ? gone : 'HQ\'s ticket list above is the truth for statuses'}):\n${o.note}`
  const ask = o.message
    ? `\n\nThe user's new message, verbatim:\n"""\n${o.message}\n"""\n\nAct on it. New work: start_feature, then create_ticket for each ticket (S/M/L, spec, criteria,`
      + ' expected_files, depends_on), set_merge_order, and tell the user the breakdown in a few lines; don\'t assign tickets unless they ask you to start now.'
      + ' Write criteria as your instructions say: checkable from outside, ui or backend, no file or function names, failure cases covered.'
      + (repo.auto_mode ? '' : ' Ask the user to read each ticket\'s criteria on its box before they start it.')
      + ' A question or a change to existing work: answer it, or update the tickets it touches.'
    : o.previous || o.note ? '\n\nFirst read PROJECT.md and call list_tickets, then tell the user in two or three lines where things stand and what happens next.' : ''
  return `${head}${files}${cleared}${extra}\n\nOn the board now:\n${board || '- nothing'}${talk ? `\n\nLast messages between the user and the TPM, oldest first:\n${talk}` : ''}`
    + `${note}${ask}\n\nDo not create or re-split tickets that already exist. Use assign_ticket only when the user asks you to.`
}

/** What HQ read from git about a ticket's branch for the engineer taking over (each part already cut to size). */
export type GitFacts = { status: string; diffStat: string; log: string }
/** Bug 184 (and 143): the branch got commits after the commit an open_pr handed over. `merged`: HQ merged that one into main meanwhile. `commits`: what is
 *  on the branch and not in main (or not handed over), one "sha subject" each. */
export type LateCommits = { merged: string | null; finished: string | null; commits: string[] }
export const lateWords = (l: LateCommits, base: string): string => {
  const list = l.commits.map((c) => `- ${c}`).join('\n')
  return (l.merged ? `HQ already merged the commit an earlier open_pr handed over (${l.merged.slice(0, 7)}) into ${base}, as it passed HQ's tests: that part of the `
    + `ticket is done, don't redo it. These commits came after it, while it merged, and aren't in ${base} yet:`
    : `The last open_pr handed over ${l.finished?.slice(0, 7) ?? 'an earlier commit'}, so HQ hasn't merged the ticket: these commits came after it:`)
    + `\n${list}\nCheck they finish what they started, run the tests, commit, then call open_pr again (with the same tests): HQ tests ${l.merged ? 'them' : 'it'} and `
    + `merges ${l.merged ? 'them' : 'it'}.`
}
/** Bug 442: the last engineer left no note of its own (stopped, or its session ended), so none is handed on: an older one would be from before its work. */
const NO_NOTE = "(none: the last engineer's session ended without writing one. Git below shows what it did; get_ticket has the ticket's update_handoff log.)"
/** The launch prompt of an engineer taking over a ticket after a fresh start: the goal, the last engineer's note, what git
 *  shows, and the approved plan or HQ's instructions for what it went back for (conflicts or its tests, Bug 84). Not the update_handoff log: get_ticket has it if needed. */
export function engineerResumePrompt(t: Ticket, o: { feature: string; worktree: string; base: string; note: string | null; git: GitFacts; plan: string | null; fix: string | null;
  late?: LateCommits | null; replan?: boolean }): string {
  const where = t.status === 'planning' ? 'Its plan was not written or not approved yet: finish exploring, write the plan and call ExitPlanMode.'
    : o.replan ? 'Its spec or criteria changed after its plan was handed in, and with auto mode off the user approves a new plan before the change is built.'
      + ` You start in plan mode: read what is done, write a new plan for ${t.key} as it is now (its "## In plain words" says what changed for the user) and`
      + ' call ExitPlanMode. Build on only once it is approved: HQ refuses open_pr until then.'
    : o.fix ? `It was ${fixWords(t.fixing, o.base).ing}; HQ's instructions for that are below.`
    : o.late ? `Its plan is approved (below) and it was finished once. ${lateWords(o.late, o.base)}`
    : 'Its plan is approved (below) and the work is under way: carry on from where the last engineer stopped. Don\'t redo finished steps.'
  return `You are taking over ticket ${t.key} (${t.size}): ${t.title}
Feature: ${o.feature}
Branch: ${t.branch} (your worktree: ${o.worktree})

The previous engineer's session ended; nothing from it carries over except what is written here. ${where}
Git is the truth for what exists: if the note and git disagree, trust git.

## Spec
${t.spec ?? ''}
${criteriaBlock(criteriaOf(t))}
## The previous engineer's handoff note
${o.note ?? NO_NOTE}

## What git shows (against ${o.base})
Uncommitted changes:
${o.git.status || '(none)'}

Commits on this branch:
${o.git.log || '(none)'}

Changed files since ${o.base}:
${o.git.diffStat || '(none)'}
${o.plan ? `\n## ${o.replan ? 'The plan approved before the change' : 'Approved plan'}\n${o.plan}\n` : ''}${o.fix ? `\n## HQ's instructions\n${o.fix}\n` : ''}`
}
