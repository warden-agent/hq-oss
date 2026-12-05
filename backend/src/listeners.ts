// What HQ does when something happens elsewhere. Registered once by index.ts at startup, never as a side effect of an import.
import { bus, type HqEvent } from './events.ts'
import { getFeature, getTicket, setTicket } from './records.ts'
import { releaseFor, releaseSlot } from './slots.ts'
import { checkMerges } from './mergewatch.ts'
import { fillSlots, stopFinished, stopForTry, FINISHED_STOP_MS } from './tickets.ts'
import { onTicketMerged, setTryGate } from './preview.ts'
import { onAgentGone } from './launchhelper.ts'
import { dropSetupChange, onMergedSetup, onSetupAgentGone } from './testsetup.ts'
import { onStepsAgentGone } from './teststeps.ts'
import { autoSoon, tellEngineersSteps } from './auto.ts'
import { waitsOnQuestion } from './delivery.ts'
import { startTurns } from './heavy.ts'
import { checkPlan, onRetry } from './plancheck.ts'
import { dropLateNotes } from './delivery.ts'
import { beat } from './beats.ts'

const FINISHED_TICK_MS = Number(process.env.HQ_FINISHED_TICK_S ?? 60) * 1000 // the backstop for stopping finished engineers

let started = false
export function startListeners(): void {
  if (started) return
  started = true
  const freed = (agentId: string | null) => { if (agentId) releaseSlot(agentId); void fillSlots().catch(() => {}) }
  bus.on('event:agent.stopped', (e: HqEvent) => { // a Launch helper stopped from its Agent tab too (Bug 276)
    const why = typeof e.payload.reason === 'string' ? e.payload.reason : null // 'user': the Agent tab's Stop, which each helper's words name (Bug 417)
    freed(e.agentId); releaseFor(e.agentId); onAgentGone(e.agentId, why); onSetupAgentGone(e.agentId, why); onStepsAgentGone(e.agentId, why)
  })
  bus.on('event:agent.lost', (e: HqEvent) => { freed(e.agentId); releaseFor(e.agentId); onAgentGone(e.agentId); onSetupAgentGone(e.agentId); onStepsAgentGone(e.agentId) })
  bus.on('event:hook.SessionEnd', (e: HqEvent) => {
    if (e.payload.reason === 'clear') return
    freed(e.agentId); setTimeout(() => releaseFor(e.agentId), 5000) // Claude Code may still be exiting
    onAgentGone(e.agentId) // a Launch helper that quit by itself
    onSetupAgentGone(e.agentId) // or a test setup helper
    onStepsAgentGone(e.agentId) // or a test steps helper (Bug 411)
  })
  bus.on('event:teststeps.checked', (e: HqEvent) => { if (typeof e.payload.repo === 'string') tellEngineersSteps(e.payload.repo) }) // Bug 411: the command they run before open_pr
  /** An engineer's question was answered: once none is left open, its ticket goes back to what it was doing before the first (Bug 157). */
  bus.on('event:question.answered', (e: HqEvent) => {
    const t = typeof e.payload.ticket === 'string' ? getTicket(e.payload.ticket) : undefined
    if (t?.status !== 'awaiting_answer' || waitsOnQuestion(t.id)) return
    const back = t.prior_status && t.prior_status !== 'awaiting_answer' ? t.prior_status : 'implementing' // a ticket the bug left that way
    setTicket(t.id, { status: back, prior_status: null })
  })
  for (const kind of ['hook.Stop', 'ticket.pr_ready', 'ticket.merged', 'question.answered', 'agent.stopped', 'agent.lost', 'hook.SessionEnd', 'attention.launch_failed',
    'attention.blocked', 'attention.stuck', 'teststeps.helper_done', 'teststeps.saved', 'teststeps.approved', 'teststeps.refused']) bus.on(`event:${kind}`, autoSoon)
  // the last four: what waited for a project's test steps goes on (Bug 411), and auto says what it waits for when they wait for the user's OK, and after (Bug 499)
  // An engineer whose ticket is finished stops once its turn has ended: it isn't kept (with its memory) until the merge. The look comes just
  // after the wait stopFinished gives it, and looks at every engineer, so it must not be what cuts another one's wait short (stopFinished checks).
  const leave = () => { setTimeout(stopFinished, FINISHED_STOP_MS + 50).unref() }
  for (const kind of ['hook.Stop', 'hook.SubagentStop', 'ticket.pr_ready', 'ticket.pr_open', 'agent.idle_fixed']) bus.on(`event:${kind}`, leave)
  bus.on('event:ticket.pr_ready', (e: HqEvent) => dropLateNotes(e.agentId)) // before the turn that called open_pr ends (Bug 147)
  setInterval(() => { try { stopFinished() } finally { beat('finished') } }, FINISHED_TICK_MS).unref()
  bus.on('event:ticket.merged', onTicketMerged)
  setTryGate(stopForTry) // Bug 518: Try it stops a finished ticket's engineer that HQ would stop anyway, else waits for it
  bus.on('event:ticket.merged', onMergedSetup) // an engineer's change to the test setup applies with its ticket
  bus.on('event:ticket.cancelled', (e: HqEvent) => { const t = getTicket(String(e.payload.ticket ?? '')), f = t ? getFeature(t.feature_id) : undefined; if (t && f) dropSetupChange(f.repo_id, t.id) })
  bus.on('event:ticket.merged', () => { void checkMerges().catch(() => {}) }) // main moved: do the tickets still waiting merge cleanly?
  bus.on('slot.freed', () => { void fillSlots().catch(() => {}) }) // a finished engineer no longer counts against the limit
  bus.on('repo.synced', () => { void checkMerges().catch(() => {}) }) // a fresh fetch may show a merge
  bus.on('plan.auto', (reviewId: string) => checkPlan(reviewId)) // a plan arrived on a project on auto: HQ's plan check answers it
  onRetry(autoSoon) // a check that failed is asked once more at auto mode's next look
  startTurns()
}
