// Bug 476: during a fresh start that continues, HQ ends the old session, then gets the branch, the worktree and its packages ready and starts the
// new one (a few seconds on a GitHub project). Meanwhile the box said "no engineer running" (and since Bug 467 its pill too) with a Resume that HQ
// answered "already starting". Now the backend marks the old agent (`fresh_next_at`, freshstart.ts completeFreshStart; kept since Bug 481) until the
// new session runs, and the page (frontend/src/board.ts freshGap) says "fresh start · new session starting", with no Resume, for 60 s at most.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

// The frontend imports its own files without an extension (Vite finds them): the same here, for board.ts.
register(`data:text/javascript,${encodeURIComponent(`export async function resolve(s, c, next) {
  if (/^\\.\\.?\\//.test(s) && !/\\.[a-z]+$/.test(s)) { try { return await next(s + '.ts', c) } catch { /* not a .ts file */ } }
  return next(s, c) }`)}`)
// The board measures its text on a canvas; with none it counts 7 px a character, which is enough to lay it out here.
;(globalThis as any).document ??= { createElement: () => ({ getContext: () => null }) }
const BOARD: string = '../../frontend/src/board.ts' // a plain string: the backend's typecheck stays out of the frontend's files
const { buildBoard, freshGap, ticketLabel, ticketTone, tpmSend, FRESH_NEXT, FRESH_NEXT_MS } = await import(BOARD) as { buildBoard: (s: any, now: number, repo?: any) => any
  freshGap: (t: any, s: any, now?: number) => boolean; ticketLabel: (t: any, hqPlan?: boolean, clearing?: boolean, back?: boolean, eng?: any, gap?: boolean) => string
  ticketTone: (t: any, eng?: any, gap?: boolean) => string; tpmSend: (v: any) => { label: string; tip: string }; FRESH_NEXT: string; FRESH_NEXT_MS: number }

const NOW = 1_000_000, SKY = '#0ea5e9'
const eng = (id: string, status: string, more: Record<string, unknown> = {}) => ({ id, role: 'engineer', ticket_id: 't1', feature_id: 'f1', repo_id: 'r1',
  display_name: id, status, ...more })
const tpm = (status: string, more: Record<string, unknown> = {}) => ({ id: 'p1', role: 'tpm', repo_id: 'r1', display_name: 'tpm-1', status, ...more })
/** The old engineer, its session ended by the fresh start; `at`: when HQ began starting the new one (null: no mark, as after a restart). */
const old = (at: number | null) => eng('e1', 'exited', { ended_why: 'fresh_start', ended_at: NOW - 500, fresh_next_at: at })
const state = (t: Record<string, unknown>, agents: any[], repo: Record<string, unknown> = {}): any => ({
  repos: [{ id: 'r1', name: 'garden', default_branch: 'main', auto_mode: 0, tpm_agent_id: 'p1', ...repo }],
  features: [{ id: 'f1', repo_id: 'r1', title: 'Water the plants', status: 'planning', created_at: 1 }],
  tickets: [{ id: 't1', key: 'T-01', feature_id: 'f1', title: 'Reminders', size: 'S', status: 'implementing', deps: '[]', assignee_agent_id: 'e1', branch: 'b', ...t }],
  agents: [tpm('idle'), ...agents], reviews: [], messages: [], attention: [], asks: [], settings: {}, defaults: {}, held: 0, ports: {}, previews: [], testRuns: [],
})
const board = (s: any, now = NOW) => buildBoard(s, now, s.repos[0])
const box = (s: any, now = NOW) => board(s, now).nodes.find((n: any) => n.id === 't:t1').data.view
const pill = (v: any) => ticketLabel(v.t, v.hqPlan, v.clearing, v.back, v.eng, v.gap)
const resume = (v: any) => v.acts.some((a: any) => a.kind === 'resume')
const tpmView = (s: any, now = NOW) => board(s, now).nodes.find((n: any) => n.id === 'tpm').data.view
const tpmLine = (s: any, now = NOW) => tpmView(s, now).lines[0].text

test('Bug 476: while a fresh start\'s new session starts, the box says so, in sky blue, with no Resume', () => {
  for (const [status, more] of [['planning', {}], ['implementing', {}], ['resolving', { fixing: 'tests' }], ['resolving', {}]] as const) {
    const s = state({ status, ...more }, [old(NOW - 2000)]), v = box(s)
    assert.equal(freshGap(v.t, s, NOW), true, status)
    assert.equal(v.lines[0].text, FRESH_NEXT, status) // not "no engineer running", nor "fixing tests · its engineer stopped"
    assert.equal(pill(v), 'fresh start', status); assert.equal(ticketTone(v.t, v.eng, v.gap), 'launching', status)
    assert.equal(resume(v), false, status) // HQ would answer "already starting"
    assert.equal(v.border, SKY, status) // a starting engineer's colour, not the grey of none running
  }
  // A ticket at a question keeps its pill ("has a question"); its line and its missing Resume are the gap's
  const asked = box(state({ status: 'awaiting_answer' }, [old(NOW - 2000)]))
  assert.equal(pill(asked), 'has a question'); assert.equal(asked.lines[0].text, FRESH_NEXT); assert.equal(resume(asked), false)
  // auto mode had parked it before: the gap comes first, the park under it (as with an engineer running, Bug 336)
  const auto = box(state({ auto_parked_why: 'its tests kept failing' }, [old(NOW - 2000)]))
  assert.equal(auto.lines[0].text, FRESH_NEXT); assert.equal(pill(auto), 'fresh start')
  // The Ticket tab's pill (App.tsx TicketInfo) asks freshGap itself
  const s = state({}, [old(NOW - 2000)]), t = s.tickets[0]
  assert.equal(ticketLabel(t, false, false, false, null, freshGap(t, s, NOW)), 'fresh start')
})

test('Bug 476: it can\'t stick: 60 s after HQ began starting the new session, or with no mark (a restart meanwhile), the box says none runs, with Resume', () => {
  for (const s of [state({}, [old(NOW - FRESH_NEXT_MS)]), state({}, [old(null)]), state({}, [eng('e1', 'exited', { ended_why: 'fresh_start' })])]) {
    const v = box(s)
    assert.equal(v.gap, false); assert.equal(v.lines[0].text, 'no engineer running'); assert.equal(pill(v), 'no engineer running')
    assert.equal(resume(v), true); assert.equal(v.border, '#3f3f46')
  }
  assert.equal(box(state({}, [old(NOW - FRESH_NEXT_MS + 1)])).gap, true) // just inside the limit
  assert.equal(box(state({}, [old(NOW - 2000)]), NOW + FRESH_NEXT_MS).gap, false) // the board's clock moves on (App.tsx: every 15 s)
})

test('Bug 476, what it must not catch: the new session there, a park, a plain Stop, another ticket\'s mark, a ticket not at work', () => {
  // The new session's row is in: its own words ("engineer · starting"), the ticket's pill as during any start
  const starting = box(state({}, [old(NOW - 2000), eng('e2', 'launching')]))
  assert.equal(starting.gap, false); assert.equal(starting.lines[0].text, 'engineer · starting'); assert.equal(pill(starting), 'building')
  // The new session didn't start: HQ parks the work (freshstart.ts completeFreshStart's catch), and the mark goes with the same step
  const parked = box(state({ parked_at: NOW - 100 }, [old(NOW - 2000)]))
  assert.equal(parked.gap, false); assert.equal(parked.lines[0].text, 'parked · handoff note saved'); assert.equal(resume(parked), true)
  // A plain Stop (or Bug 473's Stop during the note): no mark
  const stopped = box(state({}, [eng('e1', 'exited', { ended_why: 'user' })]))
  assert.equal(stopped.lines[0].text, 'no engineer running'); assert.equal(resume(stopped), true)
  // Another ticket's engineer with a mark changes nothing here
  const other = box(state({}, [eng('e1', 'exited', { ended_why: 'user' }), eng('e9', 'exited', { ticket_id: 't9', fresh_next_at: NOW - 2000 })]))
  assert.equal(other.gap, false); assert.equal(resume(other), true)
  // A finished ticket: its own words
  const done = box(state({ status: 'pr_ready', pr_state: 'local' }, [old(NOW - 2000)]))
  assert.equal(done.gap, false); assert.equal(pill(done), 'ready to merge')
  // Older callers that pass no gap get the words they got before
  assert.equal(ticketLabel({ status: 'implementing' }, false, false, false, null), 'no engineer running')
  assert.equal(ticketTone({ status: 'implementing' }, null), 'idle')
})

test('Bug 476: the TPM box says the same while its fresh start\'s new session starts, and not past the limit, after a restart or when parked', () => {
  const ended = (at: number | null) => tpm('exited', { ended_why: 'fresh_start', fresh_next_at: at })
  const s = (p: any, repo: Record<string, unknown> = {}) => ({ ...state({}, [eng('e1', 'working')], repo), agents: [p, eng('e1', 'working')] })
  assert.equal(tpmLine(s(ended(NOW - 2000))), FRESH_NEXT)
  assert.equal(tpmLine(s(ended(NOW - FRESH_NEXT_MS))), 'not running · your message starts it again')
  assert.equal(tpmLine(s(ended(null))), 'not running · your message starts it again')
  assert.equal(tpmLine(s(ended(NOW - 2000), { tpm_parked_at: NOW })), 'parked · handoff note saved · your message brings it back')
  assert.equal(tpmLine(s(tpm('launching', { fresh_next_at: NOW - 2000 }))), 'starting') // a running one's own words
})

test('Bug 482: in the TPM\'s own gap its box\'s button is Send (HQ keeps the message for the new session), not Send and start; elsewhere as before', () => {
  const ended = (at: number | null) => tpm('exited', { ended_why: 'fresh_start', fresh_next_at: at })
  const s = (p: any, repo: Record<string, unknown> = {}) => ({ ...state({}, [], repo), agents: [p] })
  const send = (x: any, now = NOW) => tpmSend(tpmView(x, now))
  const gap = send(s(ended(NOW - 2000)))
  assert.equal(gap.label, 'Send'); assert.match(gap.tip, /new session.+gets this as soon as it runs/); assert.equal(tpmView(s(ended(NOW - 2000))).gap, true)
  // what it must not catch: a running TPM, one stopped or past the page's limit, a parked one, and a project with no TPM yet
  assert.deepEqual(send(s(tpm('idle'))), { label: 'Send', tip: 'Send it to the TPM' })
  for (const x of [s(ended(null)), s(ended(NOW - FRESH_NEXT_MS)), s(tpm('exited', { ended_why: 'user' })), s(ended(NOW - 2000), { tpm_parked_at: NOW })]) {
    assert.deepEqual(send(x), { label: 'Send and start', tip: 'Starts the TPM with this message' }); assert.equal(tpmView(x).gap, false)
  }
  assert.equal(send({ ...s(tpm('idle'), { tpm_agent_id: null }), agents: [] }).label, 'Send and start')
})
