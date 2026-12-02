// Fresh start pieces against a real SQLite DB in a temp HQ_HOME: the context limits follow the user's one pick, notes are capped
// (refused, never cut), and the engineer taking over gets the note, git and the plan, but not the update_handoff log.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-fresh-'))
const { migrate, setSetting } = await import('./db.ts')
migrate()
const { limitFor, fallbackNote } = await import('./freshstart.ts')
const { emit } = await import('./events.ts')
const { noteProblem } = await import('./notes.ts')
const { engineerResumePrompt, tpmPrompt } = await import('./handover.ts')
const { validSetting } = await import('./config.ts')

test('the TPM limit is the pick; engineers get about two-thirds of it; only the presets are taken', () => {
  for (const [pick, eng] of [[100_000, 65_000], [150_000, 100_000], [200_000, 130_000]]) {
    setSetting('context_limit', pick); assert.equal(limitFor('tpm'), pick); assert.equal(limitFor('engineer'), eng)
  }
  assert.equal(limitFor('architect'), null)
  setSetting('context_limit', 5) // a value from before validation: the default stands in
  assert.equal(limitFor('tpm'), 150_000)
  assert.match(validSetting('context_limit', 120_000)!, /must be one of 100000, 150000, 200000/)
  assert.equal(validSetting('context_limit', 200_000), null)
})

test('a note over the cap is refused with both numbers; at the cap it is fine', () => {
  assert.equal(noteProblem('engineer', 'x'.repeat(2500)), null)
  assert.match(noteProblem('engineer', 'x'.repeat(2501))!, /2,501 characters; the limit is 2,500/)
  assert.equal(noteProblem('tpm', 'x'.repeat(5000)), null)
  assert.match(noteProblem('tpm', '   ')!, /empty/)
})

test("the engineer taking over gets the goal, the note, git and the plan, and not the handoff log", () => {
  const t = { key: 'UI-2', size: 'M', title: 'Menu stays put', branch: 'hq/ui/UI-2', spec: 'Keep the menu visible.', status: 'implementing' } as never
  const git = { status: ' M styles.css', log: 'abc1 tabs', diffStat: ' styles.css | 4 +' }
  const p = engineerResumePrompt(t, { feature: 'phone', worktree: '/wt', base: 'main', note: '## Where I stopped\n- mid-edit', git, plan: 'PLAN BODY', fix: null })
  for (const s of ['taking over ticket UI-2', 'Keep the menu visible.', '- mid-edit', ' M styles.css', 'abc1 tabs', '## Approved plan\nPLAN BODY', 'trust git']) assert.ok(p.includes(s), s)
  assert.doesNotMatch(p, /update_handoff|after_plan|milestone/)
  const none = { status: '', log: '', diffStat: '' }
  const planning = engineerResumePrompt({ ...(t as object), status: 'planning' } as never, { feature: 'phone', worktree: '/wt', base: 'main', note: null, git: none, plan: null, fix: null })
  assert.match(planning, /call ExitPlanMode/); assert.match(planning, /\(none\)/); assert.doesNotMatch(planning, /Approved plan/)
})

test('Bug 184: an engineer taking over a ticket that came back for commits made after its open_pr is told what is merged and what is left', () => {
  const t = { key: 'UI-4', size: 'S', title: 'Rename', branch: 'hq/ui/UI-4', spec: 'Rename.', status: 'implementing' } as never, none = { status: '', log: '', diffStat: '' }
  const brief = (merged: string | null) => engineerResumePrompt(t, { feature: 'phone', worktree: '/wt', base: 'main', note: null, git: none, plan: 'PLAN', fix: null,
    late: { merged, finished: 'f'.repeat(40), commits: ['abc1234 notes'] } })
  assert.match(brief('a'.repeat(40)), /it was finished once\. HQ already merged the commit an earlier open_pr handed over \(aaaaaaa\) into main, as it passed HQ's tests: that part /)
  assert.match(brief('a'.repeat(40)), /aren't in main yet:\n- abc1234 notes\nCheck they finish what they started, run the tests, commit, then call open_pr again /)
  assert.match(brief('a'.repeat(40)), /\(with the same tests\): HQ tests them and merges them\./)
  assert.match(brief(null), /The last open_pr handed over fffffff, so HQ hasn't merged the ticket: these commits came after it:\n- abc1234 notes\n.+HQ tests it and merges it\./)
  assert.doesNotMatch(brief(null), /carry on from where/)
})

test('Bug 84: an engineer taking over a ticket sent back says what it was fixing, conflicts or tests, and so does the TPM\'s board', () => {
  const none = { status: '', log: '', diffStat: '' }
  const t = (fixing: string | null) => ({ key: 'UI-3', size: 'S', title: 'Totals', branch: 'hq/ui/UI-3', spec: 'Add totals.', status: 'resolving', fixing }) as never
  const brief = (fixing: string | null) => engineerResumePrompt(t(fixing), { feature: 'phone', worktree: '/wt', base: 'main', note: null, git: none, plan: null, fix: 'HQ SAYS' })
  assert.match(brief(null), /It was fixing its conflicts with main; HQ's instructions for that are below\.[\s\S]*## HQ's instructions\nHQ SAYS/)
  assert.match(brief('tests'), /It was fixing its tests on its branch;/); assert.doesNotMatch(brief('tests'), /conflict/)
  assert.match(brief('tests_hung'), /It was finding what never finishes in its tests on its branch;/)
  assert.match(brief('changes'), /It was building the change to its spec; HQ's instructions for that are below\./); assert.doesNotMatch(brief('changes'), /conflict|its tests/)
  const board = (fixing: string | null, base = 'main') => tpmPrompt({ name: 'phone', path: '/p', auto_mode: 1, default_branch: base } as never, { ws: '/ws',
    previous: null, messages: [], board: [{ f: { title: 'Totals', handle: 'F-1' } as never, tickets: [t(fixing)] }] })
  assert.match(board(null), /UI-3 \(S\) Totals: its engineer is fixing its conflicts with main/)
  assert.match(board('tests'), /UI-3 \(S\) Totals: its engineer is fixing its tests on its branch/)
  // what HQ saw when it opened the app is not a test failure, to the next engineer or to the TPM
  assert.match(brief('look'), /It was fixing what went wrong when HQ opened the app with it merged with main;/); assert.doesNotMatch(brief('look'), /conflict|its tests/)
  assert.match(board('look'), /UI-3 \(S\) Totals: its engineer is fixing what went wrong when HQ opened the app with it merged with main/)
  assert.match(brief('review'), /It was fixing what a fresh reader of its changes found;/); assert.doesNotMatch(brief('review'), /conflict|its tests/)
  assert.match(board('review'), /UI-3 \(S\) Totals: its engineer is fixing what a fresh reader of its changes found/)
  assert.match(board('changes'), /UI-3 \(S\) Totals: its engineer is building the change to its spec/)
  // Bug 210: the project's own default branch, not always main
  assert.match(board(null, 'master'), /UI-3 \(S\) Totals: its engineer is fixing its conflicts with master/)
  assert.match(board('look', 'master'), /UI-3 \(S\) Totals: its engineer is fixing what went wrong when HQ opened the app with it merged with master/)
  assert.doesNotMatch(board('look', 'master'), /\bmain\b/); assert.doesNotMatch(board('tests', 'master'), /\bmain\b/)
})

test("Bug 101: HQ's note lists the engineer's own last six tool calls, oldest first, readable", () => {
  const call = (agentId: string, tool: string, input: object, extra: object = {}, ev = 'PreToolUse') => emit({ agentId, source: 'hook',
    kind: `hook.${ev}:${tool}`, payload: { event: ev, tool, mode: 'acceptEdits', input: JSON.stringify(input), ...extra } }) // as hooks.ts stores it
  call('eng-a', 'Read', { file_path: 'old.ts' }) // the seventh from the end: cut
  for (let i = 1; i <= 5; i++) call('eng-a', 'Edit', { file_path: `f${i}.ts` })
  call('eng-a', 'Bash', { command: 'npm test' }); call('eng-a', 'Bash', { command: 'npm test' }, { ran: true }, 'PostToolUse')
  call('eng-a', 'Grep', { pattern: 'helper' }, { sub: true }) // a helper's call, after the engineer's last one
  call('eng-b', 'Write', { file_path: 'other.ts' }) // another agent
  const note = fallbackNote({ id: 'eng-a', role: 'engineer', ticket_id: null } as never, 'its session ended first')
  const lines = note.split('\n').filter((l) => l.startsWith('- '))
  assert.deepEqual(lines, [1, 2, 3, 4, 5].map((i) => `- Edit {"file_path":"f${i}.ts"}`).concat('- Bash {"command":"npm test"}'))
  assert.doesNotMatch(note, /none recorded|old\.ts|helper|other\.ts/)
  assert.match(fallbackNote({ id: 'eng-c', role: 'engineer', ticket_id: null } as never, ''), /- \(none recorded\)/)
})

test("Bug 176: HQ's note ends its first line with one stop, whether or not the reason has one", () => {
  const head = (why: string, role = 'tpm') => fallbackNote({ id: 'x', role, ticket_id: null } as never, why).split('\n')[0]
  assert.equal(head('T-01 is waiting on a dialog in its terminal. Answer it first.'),
    "(Written by HQ: the TPM didn't leave a note: T-01 is waiting on a dialog in its terminal. Answer it first.)")
  assert.equal(head('the project was removed from HQ'), "(Written by HQ: the TPM didn't leave a note: the project was removed from HQ.)")
  assert.equal(head('is it running?', 'engineer'), "(Written by HQ: the engineer didn't leave a note: is it running?)")
  assert.equal(head(''), "(Written by HQ: the TPM didn't leave a note.)")
})
