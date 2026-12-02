// Bug 440 (frontend/src/stepsask.ts): the Auto box offers one ask to Claude for the test steps, never two. After a stopped test steps helper it offered
// "Ask Claude again" on the line saying why it ended and "Work it out now" on the note about the folders HQ's own rules skip (Bug 299's shape on the App tab).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stepsAskAt, type StepsAskView } from '../../frontend/src/stepsask.ts'

const STEPS = { parts: [{ dir: 'backend', test: 'pytest', engineers: true }], left_out: [], notes: '' }
const view = (v: Partial<StepsAskView>): StepsAskView => ({ working: false, steps: null, state: null, ...v })

test('Bug 440: a stopped or failed helper with no steps and folders HQ skips: only the note asks ("Work it out now")', () => {
  for (const state of ['failed', 'cant']) assert.equal(stepsAskAt(view({ state }), 1), 'note', state)
})
test('Bug 440: no note (the user typed a command, or HQ skips nothing): the line saying why the helper ended asks ("Ask Claude again")', () => {
  for (const state of ['failed', 'cant']) assert.equal(stepsAskAt(view({ state }), 0), 'ended', state)
  assert.equal(stepsAskAt(view({ state: 'failed', steps: STEPS }), 0), 'ended', 'the kept steps\' box asks no second time')
  assert.equal(stepsAskAt(view({ state: 'failed', steps: STEPS }), 2), 'ended', 'with steps the note offers no ask, so the ended line keeps its own')
})
test('Bug 440: what must not change: steps alone ask from their box, a helper at work asks nothing (its Stop is there), a fresh project asks from the note', () => {
  assert.equal(stepsAskAt(view({ steps: STEPS, state: 'saved' }), 0), 'steps')
  assert.equal(stepsAskAt(view({ steps: STEPS, state: 'saved' }), 1), 'steps')
  for (const state of [null, 'checking']) assert.equal(stepsAskAt(view({ working: true, state }), 1), null)
  assert.equal(stepsAskAt(view({ working: true, steps: STEPS, state: 'failed' }), 0), null)
  assert.equal(stepsAskAt(undefined, 1), 'note', 'no helper yet: the note asks')
  assert.equal(stepsAskAt(view({}), 1), 'note')
  assert.equal(stepsAskAt(undefined, 0), null)
  assert.equal(stepsAskAt(view({}), 0), null, 'nothing skipped, no steps, no helper: no ask')
})
