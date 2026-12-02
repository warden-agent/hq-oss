// Bug 440: the Auto box offers one ask to Claude for the project's test steps, never two. After a stopped (or failed) test steps helper it offered
// "Ask Claude again" on the line saying why the helper ended and "Work it out now" on the note about the folders HQ's own rules don't test.
// Same shape as Bug 299 on the App tab: the note's own ask is the one to press, so the line above it offers none.
// Pure and self-contained, so the backend's test runner unit-tests it (src/stepsask.test.ts).

/** What the Auto box knows of the test steps helper (the backend's `test_steps`): at work, the steps it worked out, how it last ended. */
export type StepsAskView = { working: boolean; steps: unknown | null; state: string | null }

/** Where the Auto box's one ask sits: `note` (folders HQ's rules skip and no steps yet: "Work it out now"), `ended` (the line saying why the last
 *  helper couldn't or didn't finish), `steps` (the steps' own box: "Work it out again"), or nowhere (a helper is at work: its Stop is there).
 *  `skipped`: how many folders the note lists (none while the user's own command is in the box). */
export function stepsAskAt(ts: StepsAskView | undefined, skipped: number): 'note' | 'ended' | 'steps' | null {
  if (ts?.working) return null
  if (skipped > 0 && !ts?.steps) return 'note'
  if (ts?.state === 'cant' || ts?.state === 'failed') return 'ended'
  return ts?.steps ? 'steps' : null
}
