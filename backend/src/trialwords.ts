// Bug 469 (the owner's call): the words for HQ's test of a finished ticket and for its engineer's fix after it, in one place (pure, no DB) for the page (board.ts,
// Nodes.tsx) and the TPM's and engineers' words (fixWords, conflicts.ts). HQ tests a ticket merged with main in a scratch copy; main itself never changes,
// and the fix happens on the ticket's branch. "Its tests failed on main" / "fixing its tests on main" read as if the work were in main (as Bug 448's did).

/** What HQ's test of a ticket ran on: its branch merged with the project's default branch (`origin/` dropped, as Bug 448's onlyOnBranch does). */
export const mergedWith = (base: string): string => `merged with ${base.replace(/^origin\//, '')}`
/** Where its engineer fixes what HQ's test found: the ticket's own branch. */
export const ON_BRANCH = 'on its branch'
