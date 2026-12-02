// An engineer at its prompt because its turn was cut short (pure, no DB), in the words its box uses. One rule for the page (frontend/src/api.ts,
// board.ts: its pill, its ticket's pill, the top bar, Bug 437) and the TPM's list_tickets (mcp.ts, Bug 452), so neither says "building" meanwhile.
type Stoppable = { status: string; interrupted_at?: number | null; pause_stopped_at?: number | null }

/** Bug 195: idle because HQ cut its turn short for the pause (the backend's `pause_stopped_at`, cleared at Resume): not "interrupted" by a person. */
export const pauseStopped = (a: Stoppable): boolean => a.status === 'idle' && !!a.pause_stopped_at
/** Bug 148: idle because its turn was stopped by Escape in its terminal (no turn has ended normally since): the backend's `interrupted_at`. Only for a
 *  running agent: an exited one is idle no more, whatever it kept (Bug 451). */
export const interrupted = (a: Stoppable): boolean => a.status === 'idle' && !!a.interrupted_at
/** Bug 437: at its prompt because its turn was cut short, by the pause (Bug 195) or by a person's Escape (Bug 148), in the words its box uses; null otherwise. */
export const stopWord = (a: Stoppable): 'stopped by the pause' | 'interrupted' | null => pauseStopped(a) ? 'stopped by the pause' : interrupted(a) ? 'interrupted' : null
/** Bug 437: ticket statuses whose words say what its engineer is doing ("planning", "building", "fixing tests"). */
export const AT_WORK: readonly string[] = ['planning', 'implementing', 'resolving']
/** A ticket past its start, not finished, with no engineer running on it (it stopped, or ended): the board's line, and list_tickets' (Bug 452). */
export const NO_ENGINEER = 'no engineer running'
/** Bug 437: a ticket at work whose engineer (its running one) sits at its prompt after its turn was cut short: the stopWord. Bug 467: with no engineer
 *  running (none passed, or an exited one), NO_ENGINEER, as its box's line says, not its working words. Null while it works, or for a ticket not at work. */
export const ticketStopWord = (t: { status: string }, eng: Stoppable | null | undefined): string | null =>
  !AT_WORK.includes(t.status) ? null : eng && eng.status !== 'exited' ? stopWord(eng) : NO_ENGINEER
/** Bug 466: a ticket at work whose engineer isn't working, in list_tickets' words (Bug 452), for the TPM's tools and its start-up board alike: its running
 *  engineer's ticketStopWord, or NO_ENGINEER when none runs. Null while it works, and for a ticket not at work. `eng`: never an exited one (Bug 451). */
export const engineerWord = (t: { status: string }, eng: Stoppable | null | undefined): string | null =>
  !AT_WORK.includes(t.status) ? null : eng ? ticketStopWord(t, eng) : NO_ENGINEER
