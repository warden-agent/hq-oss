// What auto mode's two readers found (checker.ts): the records HQ keeps of a plan check (plancheck.ts) and of a diff check (diffcheck.ts), and the words for
// them on the page and in a run's summary. Pure: no DB, no processes. The page imports it.

/** One thing a reader found. `about`: the criterion it is about (A2), or the check's own word for something no criterion covers ("extra" in a plan, "bug"
 *  in a diff). `problem`: what is wrong and what to do instead, in a sentence or two. */
export type Finding = { about: string; problem: string }
type Cost = { at: number; ms: number; tokens: number; model: string }
/** How a plan's check went, kept with the plan (plan_revisions.check_result) and sent to the page with its review. `checking`: the reader has it now.
 *  `ok`: nothing found. `sent_back`: these findings went to the engineer. `unchecked`: HQ approved it without a reader, and why. */
export type PlanCheck = { state: 'checking'; since: number } | ({ state: 'ok' } & Cost) | ({ state: 'sent_back'; findings: Finding[] } & Cost) | { state: 'unchecked'; at: number; why: string }
/** How the check of a finished ticket's changes went, kept with the ticket (tickets.diff_check). `why`: what made HQ ask for a reader (its size, what git
 *  flagged). `ok`: nothing found. `sent_back`: these findings went to the engineer, once. `unchecked`: the reader couldn't be asked, and why; the ticket merged
 *  on its tests. `sha`: the commit it read, the one open_pr named (Bug 185: a later open_pr's commit is read too); none on reads from before HQ kept it.
 *  Bug 495: `skipped`: auto mode merged it with nobody reading its changes, and `why` says why not (a small ticket nothing flagged, the check turned off).
 *  `parked`: after its one send-back the reader still found problems in the commit that came back (or its engineer handed back the same commit, `unchanged`),
 *  so it waits for the user. `back`: the findings of its one send-back, kept on the records after it. `cut`: characters of a long diff the reader wasn't shown. */
export type DiffCheck = (({ state: 'ok'; why: string[] } & Cost) | ({ state: 'sent_back'; why: string[]; findings: Finding[] } & Cost) | { state: 'unchecked'; at: number; why: string[];
  error: string } | { state: 'skipped'; at: number; why: string[] } | ({ state: 'parked'; why: string[]; findings: Finding[]; unchanged?: true } & Partial<Cost> & { at: number }))
  & { sha?: string; back?: Finding[]; cut?: number }

const parse = <T>(json: unknown): T | null => { try { return typeof json === 'string' && json ? JSON.parse(json) as T : null } catch { return null } }
export const planCheckOf = (json: unknown): PlanCheck | null => { const c = parse<PlanCheck>(json); return c && typeof c.state === 'string' ? c : null }
export const diffCheckOf = (t: { diff_check?: string | null }): DiffCheck | null => { const c = parse<DiffCheck>(t.diff_check); return c && typeof c.state === 'string' ? c : null }
/** "- A3: No step builds the label." */
export const findingLines = (fs0: Finding[]): string => fs0.map((f) => `- ${f.about}: ${f.problem}`).join('\n')
const inLine = (fs0: Finding[]): string => fs0.map((f) => `${f.about}: ${f.problem}`).join(' ')

/** One line for a run's summary when a ticket's plan check is worth knowing about: it sent the plan back (and what it found), or the plan was never read.
 *  `all`: the ticket's plan checks, newest plan first. A clean check says nothing. */
export function planCheckLine(all: PlanCheck[]): string | null {
  const back = all.find((c) => c.state === 'sent_back'), un = all.find((c) => c.state === 'unchecked')
  if (back?.state === 'sent_back') return `its plan was sent back once (${inLine(back.findings)})`
  return un?.state === 'unchecked' ? `its plan wasn't checked: ${un.why}` : null
}
/** The same for its diff check: it sent the ticket back (and whether its fix was read), it waited for the user, its reader saw only part of it, or it
 *  couldn't run. A clean read says nothing, and a ticket nobody read says so on its own line of the summary (readNote). */
export function diffCheckLine(c: DiffCheck | null): string | null {
  if (!c) return null
  const part = c.cut ? `; the reader saw only the start of its changes (${c.cut.toLocaleString('en')} more characters weren't shown)` : ''
  const back = c.back ? `HQ's read of its changes sent it back once (${inLine(c.back)})` : ''
  if (c.state === 'sent_back') return `HQ's read of its changes sent it back once (${inLine(c.findings)})${part}`
  if (c.state === 'parked') return `${back || "HQ's read of its changes sent it back once"}, and ${c.unchanged ? 'its engineer handed back the same commit'
    : `the reader still found problems in its fix (${inLine(c.findings)})`}: it waited for you before it merged${part}`
  if (c.state === 'unchecked') return `${back ? `${back}, and its fix wasn't` : "its changes weren't"} read before it merged: ${c.error}`
  if (c.state === 'ok') return back ? `${back}; its fix was read and nothing was found${part}` : part ? part.slice(2) : null
  return null
}
/** Bug 495: whether anyone read a merged ticket's changes, in a few words after its line under "Built" (auto.ts testedNote). Null: no record (merged before
 *  HQ kept one, or by the user). */
export function readNote(c: DiffCheck | null): string | null {
  if (!c) return null
  if (c.state === 'skipped') return `changes not read: ${c.why.join('; ')}`
  return c.state === 'unchecked' ? 'changes not read' : 'changes read by HQ\'s reader'
}
type Words = { text: string; tone: 'ok' | 'look' | 'none'; findings: Finding[] }
/** A plan check in words, for the Ticket tab. */
export function planCheckWords(c: PlanCheck | null): Words | null {
  if (!c) return null
  if (c.state === 'checking') return { text: 'A fresh reader is checking its plan against the criteria now.', tone: 'none', findings: [] }
  if (c.state === 'ok') return { text: 'A fresh reader checked its plan against the criteria and found nothing missing and nothing extra.', tone: 'ok', findings: [] }
  if (c.state === 'sent_back') return { text: 'A fresh reader checked its plan against the criteria and sent it back once:', tone: 'look', findings: c.findings }
  return { text: `Its plan was approved without a check: ${c.why}.`, tone: 'look', findings: [] }
}
/** Why an engineer whose plan is open can't hand over now (Fresh start, Clear), in the backend's and the page's words alike. On auto it is HQ's plan check
 *  that answers it, not the user (Bug 220). `clear`: said before a Clear, which stops that check unanswered. */
export const planWaitsWhy = (key: string, hqChecks: boolean, clear = false): string => !hqChecks ? `${key}'s plan is waiting for your review. Answer it first.`
  : clear ? `${key}'s plan waits for HQ's plan check, which the clear stops.` : `${key}'s plan waits for HQ's plan check.`
/** A diff check in words, for the Ticket tab. `t`: its ticket. A read comes before HQ's last look at the branch, so a read ticket may not merge: one whose
 *  branch moved goes back to building (Bug 207). Only a merged ticket whose read was of the commit it finished with (or a read from before HQ kept the commit)
 *  says "before it merged"; any other says which commit was read. */
export function diffCheckWords(c: DiffCheck | null, t: { status: string; finished_sha?: string | null }): Words | null {
  if (!c) return null
  const why = c.why.length ? ` (${c.why.join('; ')})` : ''
  const merged = t.status === 'merged' && (!c.sha || !t.finished_sha || c.sha === t.finished_sha)
  const when = merged ? ' before it merged' : c.sha ? ` at commit ${c.sha.slice(0, 7)}` : ''
  const part = c.cut ? ` It saw only the start of them: ${c.cut.toLocaleString('en')} more characters weren't shown.` : ''
  const back = c.back ? ` It had sent it back once before (${inLine(c.back)}).` : ''
  if (c.state === 'ok') return { text: `A fresh reader read its changes${when}${why} and found nothing wrong.${back}${part}`, tone: c.cut ? 'look' : 'ok', findings: [] }
  if (c.state === 'sent_back') return { text: `A fresh reader read its changes${why} and sent it back once:${part}`, tone: 'look', findings: c.findings }
  if (c.state === 'skipped') return { text: `Nobody read its changes${when}: ${c.why.join('; ')}.`, tone: 'none', findings: [] } // as auto mode was built to (Bug 495)
  if (c.state === 'parked') {
    const waits = t.status === 'merged' ? 'so it waited for you before it merged' : 'so it waits for you'
    return { text: c.unchanged ? `A fresh reader sent it back once, and its engineer handed back the same commit, ${waits}. What the reader had found:`
      : `A fresh reader sent it back once and read its fix${merged || !c.sha ? '' : ` (commit ${c.sha.slice(0, 7)})`}: it still found problems, ${waits}:${part}`,
    tone: 'look', findings: c.findings }
  }
  return { text: `Nobody read its changes${when}${why}: ${c.error}.${back}`, tone: 'look', findings: [] }
}
/** Bug 495: was this commit of a ticket read by auto mode's reader? `sha`: the commit in question (its finished_sha); a read of another commit doesn't count. */
export const readAt = (c: DiffCheck | null, sha: string | null | undefined): boolean =>
  !!c && (c.state === 'ok' || c.state === 'sent_back' || c.state === 'parked') && (!c.sha || !sha || c.sha === sha)
/** Bug 495: who has read a finished ticket's code, in a sentence for Try it and the preview, which run it on the user's machine outside HQ's sandbox. Only
 *  auto mode's reader reads code, and it looks for unmet criteria and bugs, not for code meant to do harm: said, so a read isn't taken for a safety check. */
export function whoReadWords(c: DiffCheck | null, t: { key: string; finished_sha?: string | null }): string {
  if (readAt(c, t.finished_sha)) return `HQ's reader read ${t.key}'s changes and ${c!.state === 'ok' ? 'found nothing wrong' : 'found problems'}; it looks for unmet `
    + 'criteria and bugs, not for code meant to do harm.'
  return c && readAt(c, null) ? `HQ's reader read an earlier commit of ${t.key}; nobody has read its latest.` : `Nobody but the engineer that wrote it has read ${t.key}'s code.`
}
