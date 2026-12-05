// The UI's "needs you" list (Bug 24, frontend/src/needs.ts): what counts in the tab title and what pops up a notification.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { askedWho, claudeLine, firstLine, forRepo, goodNews, keysText, needsYou, newNeeds, plainNews, projectNeeds, splitNeeds,
  ticketBase, ticketQuestion, titleFor, turnQuestionText, uncountedQuestions,
  yourTurn }
  from '../../frontend/src/needs.ts'

const state = () => ({
  repos: [{ id: 'r1', name: 'demo' }, { id: 'r2', name: 'api-server' }],
  features: [{ id: 'f1', repo_id: 'r1', status: 'planning' }, { id: 'f2', repo_id: 'r2', status: 'planning' }, { id: 'f3', repo_id: 'r1', status: 'cancelled' }],
  tickets: [{ id: 't1', key: 'T1', feature_id: 'f1' }, { id: 't2', key: 'T2', feature_id: 'f1' }, { id: 't3', key: 'T3', feature_id: 'f2' }, { id: 't4', key: 'T4', feature_id: 'f3' }],
  agents: [{ id: 'tpm-2', feature_id: 'f2' }],
  reviews: [{ id: 'R-1', ticket_id: 't1', status: 'open' }, { id: 'R-0', ticket_id: 't1', status: 'superseded' }],
  attention: [{ id: 1, kind: 'stuck', agent_id: 'tpm-2', detail: 'TPM search: no events for 10 min' }, { id: 2, kind: 'merged', ticket_id: 't2', detail: 'T2 merged.' },
    { id: 3, kind: 'blocked', ticket_id: 't2', detail: 'eng T2: needs a key', resolved_at: 5 }],
})
const acts: Record<string, 'merge' | 'fix'> = { t2: 'merge', t3: 'fix', t4: 'merge' }

test('needsYou: plans waiting, finished tickets and alerting notices, in every repo, each named by its repo', () => {
  assert.deepEqual(needsYou(state(), (t) => acts[t.id] ?? null).map((n) => [n.key, n.text, n.repoId]), [
    ['review:R-1', "demo: T1's plan is waiting for you", 'r1'],
    ['merge:t2', 'demo: T2 is finished and waiting for you to merge it', 'r1'],
    ['fix:t3', 'api-server: T3 clashes with main: press Fix conflicts', 'r2'],
    ['attention:1', 'api-server: TPM search: no events for 10 min', 'r2'], // stuck alerts; "merged" (info), a resolved one and a cancelled feature don't
  ])
})

test('Bug 195: a model switch that paused a role needs the user (its agents stand still until Resume); a model mismatch stays information', () => {
  const s = { ...state(), reviews: [], attention: [{ id: 7, kind: 'model_fallback', agent_id: 'tpm-2', detail: 'TPM search switched models by itself' },
    { id: 8, kind: 'model_mismatch', agent_id: 'tpm-2', detail: 'TPM search: main-loop request on x' }] }
  assert.deepEqual(needsYou(s, () => null).map((n) => [n.key, n.text, n.repoId]), [['attention:7', 'api-server: TPM search switched models by itself', 'r2']])
})

test('Bug 210: a ticket to fix clashes with its project\'s own default branch', () => {
  const s = state(); s.repos[1] = { ...s.repos[1]!, default_branch: 'master' } as never
  assert.ok(needsYou(s, (t) => acts[t.id] ?? null).some((n) => n.key === 'fix:t3' && n.text === 'api-server: T3 clashes with master: press Fix conflicts'))
  assert.equal(ticketBase(s, 't1'), 'main') // a repo with no default_branch in the state yet
  assert.equal(ticketBase(s, 'gone'), 'main')
})

test('Bug 61: a run\'s finished and stopped notices count for their project, and go from the count once resolved', () => {
  const s = { ...state(), reviews: [], attention: [{ id: 9, kind: 'auto_finished:r1', detail: 'demo: auto mode finished (T1).' },
    { id: 10, kind: 'auto_stopped:r2', detail: 'api-server: auto mode stopped.' }] }
  const open = (x: typeof s) => needsYou(x, () => null).map((n) => [n.key, n.repoId])
  assert.deepEqual(open(s), [['attention:9', 'r1'], ['attention:10', 'r2']]); assert.equal(titleFor(open(s).length), '(2) HQ')
  const read = { ...s, attention: s.attention.slice(1) } // what the UI holds once the patch with resolved_at has come in
  assert.deepEqual(open(read), [['attention:10', 'r2']]); assert.equal(titleFor(open(read).length), '(1) HQ')
})

test('Bug 63: a notice that names a project shows only there; one about nothing in particular shows everywhere', () => {
  const s = { ...state(), messages: [], attention: [{ id: 1, kind: 'auto_finished:r1' }, { id: 2, kind: 'auto_stopped:r2' }, { id: 3, kind: 'test_cmd_proposed:r2' }, { id: 4, kind: 'repo_sync:r1' },
    { id: 5, kind: 'backend_error' }, { id: 6, kind: 'rate_limit' }, { id: 7, kind: 'merged', ticket_id: 't2' }, { id: 8, kind: 'stuck', agent_id: 'tpm-2' }] }
  assert.deepEqual(forRepo(s, 'r1').attention.map((a) => a.id), [1, 4, 5, 6, 7])
  assert.deepEqual(forRepo(s, 'r2').attention.map((a) => a.id), [2, 3, 5, 6, 8])
})

test('Bug 63: ⚠ and the chip beside it add up to the tab title; what\'s about no project counts once, on ⚠', () => {
  const s = { ...state(), attention: [...state().attention, { id: 4, kind: 'auto_stopped:r2', detail: 'api-server: auto mode stopped.' }, { id: 5, kind: 'rate_limit', detail: 'Usage at 90%' }] }
  const needs = needsYou(s, (t) => acts[t.id] ?? null), { here, elsewhere } = splitNeeds(needs, 'r1')
  assert.deepEqual(here.map((n) => n.key), ['review:R-1', 'merge:t2', 'attention:5'])
  assert.deepEqual(elsewhere.map((n) => n.key), ['fix:t3', 'attention:1', 'attention:4'])
  assert.equal(here.length + elsewhere.length, needs.length)
})

test('Bug 63: a pop-up says the project\'s name once, whether or not the notice already does', () => {
  const s = { ...state(), reviews: [], attention: [{ id: 9, kind: 'auto_finished:r1', detail: 'demo: auto mode finished (T1).' },
    { id: 10, kind: 'stuck', agent_id: 'tpm-2', detail: 'TPM search went quiet' }] }
  assert.deepEqual(needsYou(s, () => null).map((n) => n.text), ['demo: auto mode finished (T1).', 'api-server: TPM search went quiet'])
})

test('Bug 63: a test command waiting for the user\'s OK counts for its project', () => {
  const s = { ...state(), reviews: [], attention: [{ id: 11, kind: 'test_cmd_proposed:r2', detail: 'api-server: a repair proposes a new test command.' }] }
  assert.deepEqual(needsYou(s, () => null).map((n) => [n.key, n.repoId]), [['attention:11', 'r2']])
})

test('Bug 107: a test command engineers can\'t run counts for its project, shows only there, and says the name once', () => {
  const att = { id: 12, kind: 'test_cmd_refused:r2', detail: "api-server: engineers can't run this project's test command." }
  const s = { ...state(), messages: [], reviews: [], attention: [att] }
  assert.deepEqual(needsYou(s, () => null).map((n) => [n.key, n.repoId, n.text]), [['attention:12', 'r2', att.detail]])
  assert.deepEqual(forRepo(s, 'r1').attention, []); assert.deepEqual(forRepo(s, 'r2').attention, [att])
})

test('Bug 285: a Clear that left worktrees, or whose TPM didn\'t start again, counts for its project; a clean one and the other project notices don\'t', () => {
  const att = (id: number, kind: string) => ({ id, kind, detail: `demo: ${kind}` })
  const s = { ...state(), messages: [], reviews: [], attention: [att(20, 'repo_cleared_left:r1'), att(21, 'repo_clear_tpm:r1'), att(22, 'repo_cleared:r1'),
    att(23, 'repo_clear_failed:r1'), att(24, 'repo_sync:r1'), att(25, 'repo_launch:r1'), att(26, 'repo_testsetup_ok:r1'), att(27, 'repo_cleared_left:r2')] }
  const needs = needsYou(s, () => null)
  assert.deepEqual(needs.map((n) => [n.key, n.repoId]), [['attention:20', 'r1'], ['attention:21', 'r1'], ['attention:27', 'r2']])
  assert.deepEqual(splitNeeds(needs, 'r1').here.map((n) => n.key), ['attention:20', 'attention:21']) // the ⚠ count of the project on screen
  for (const k of ['repo_cleared_left:r1', 'repo_clear_tpm:r1']) assert.equal(projectNeeds(k), true, k)
  for (const k of ['repo_cleared:r1', 'repo_clear_failed:r1', 'repo_cleared_left', 'repo_cleared_leftover:r1']) assert.equal(projectNeeds(k), false, k)
  // Bug 499: test steps that wait for the user's OK are theirs to do; the steps' other notices are not
  assert.equal(projectNeeds('repo_teststeps_ask:r1'), true)
  assert.equal(projectNeeds('test_cmd_unasked:r1'), true, 'Bug 500: a test command a repair saved before HQ asked')
  for (const k of ['repo_teststeps:r1', 'repo_teststeps_ok:r1']) assert.equal(projectNeeds(k), false, k)
  // Bug 508: a ticket's change to the test setup that waits for the user's OK is theirs to do, and isn't good news; the setup's other notices are not theirs
  assert.equal(projectNeeds('repo_testsetup_ask:r1'), true); assert.equal(goodNews('repo_testsetup_ask:r1'), false)
  for (const k of ['repo_testsetup:r1', 'repo_testsetup_ok:r1']) assert.equal(projectNeeds(k), false, k)
})

test('goodNews (Bug 61): finished and merged are green; anything that may need the user is not', () => {
  for (const k of ['merged', 'conflicts_fixed', 'auto_finished:r1', 'repo_cleared:r1', 'repo_testsetup_ok:r1']) assert.equal(goodNews(k), true, k) // Bug 251
  for (const k of ['auto_stopped:r1', 'auto_parked', 'message_for_user', 'blocked', 'dialog', 'backend_error',
    'repo_cleared_left:r1', 'repo_clear_tpm:r1', 'repo_clear_failed:r1', 'repo_sync:r1', 'repo_testsetup:r1', 'repo_launch:r1']) assert.equal(goodNews(k), false, k)
})

test('newNeeds: nothing pops up on the first look (page load, reconnect); later only what is new', () => {
  const s = state(), now = needsYou(s, (t) => acts[t.id] ?? null)
  const first = newNeeds(null, now); assert.deepEqual(first.fresh, [])
  assert.deepEqual(newNeeds(first.seen, now).fresh, []) // the same items again (a reconnect snapshot)
  s.reviews.push({ id: 'R-2', ticket_id: 't2', status: 'open' })
  const later = newNeeds(first.seen, needsYou(s, (t) => acts[t.id] ?? null))
  assert.deepEqual(later.fresh.map((n) => n.key), ['review:R-2'])
  assert.ok(later.seen.has('review:R-2') && later.seen.has('review:R-1'))
})

test('titleFor: "(N) HQ" while something needs you, plain "HQ" otherwise', () => {
  assert.equal(titleFor(0), 'HQ'); assert.equal(titleFor(3), '(3) HQ')
})

test('yourTurn (Bug 43, Bug 52): the project TPM\'s open questions, and every feature\'s ready tickets in merge order when a slot is free', () => {
  const f = { id: 'f1', repo_id: 'r1', status: 'planning', merge_order: '["T2","T1"]', created_at: 1 }
  const s = {
    repos: [{ id: 'r1', name: 'notes' }, { id: 'r2', name: 'other' }], reviews: [], attention: [],
    features: [f, { id: 'f9', repo_id: 'r1', status: 'cancelled', created_at: 2 }, { id: 'f4', repo_id: 'r1', status: 'planning', merge_order: '[]', created_at: 3 }],
    tickets: [{ id: 't1', key: 'T1', feature_id: 'f1', status: 'queued', assignee_agent_id: null, deps: '[]' },
      { id: 't2', key: 'T2', feature_id: 'f1', status: 'queued', assignee_agent_id: null, deps: '[]' },
      { id: 't3', key: 'T3', feature_id: 'f1', status: 'queued', assignee_agent_id: null, deps: '["T1"]' },
      { id: 't9', key: 'T9', feature_id: 'f9', status: 'queued', assignee_agent_id: null, deps: '[]' },
      { id: 't4', key: 'T4', feature_id: 'f4', status: 'queued', assignee_agent_id: null, deps: '[]' }],
    agents: [] as any[], settings: { concurrency_cap: 1 },
    asks: [{ id: 'ask-1', repo_id: 'r1', feature_id: null, question: 'Dark or light?', choices: '["Dark","Light"]', answered_at: null },
      { id: 'ask-2', repo_id: 'r1', question: 'Old one', choices: '[]', answered_at: 5 }, { id: 'ask-9', repo_id: 'r2', question: 'Elsewhere', choices: '[]', answered_at: null }],
  }
  assert.deepEqual(yourTurn(s, 'r1'), { asks: [{ id: 'ask-1', question: 'Dark or light?', choices: ['Dark', 'Light'], action: false }], start: ['T2', 'T1', 'T4'] }) // f9 is cancelled
  const full = { ...s, agents: [{ id: 'e1', role: 'engineer', status: 'working', ticket_id: 'tx' }] }
  assert.deepEqual(yourTurn(full, 'r1').start, [], 'the parallel limit is full: nothing to press')
  assert.deepEqual(yourTurn({ ...full, working: 0 }, 'r1').start, ['T2', 'T1', 'T4'], 'forRepo\'s count of every repo wins')
  const finished = { ...full, tickets: [...s.tickets, { id: 'tx', key: 'TX', feature_id: 'f8', status: 'pr_ready', assignee_agent_id: 'e1', deps: '[]' }] }
  assert.deepEqual(yourTurn(finished, 'r1').start, ['T2', 'T1', 'T4'], 'a finished engineer doesn\'t use a slot')
  assert.deepEqual(needsYou(s, () => null).map((n) => [n.key, n.text, n.ref]), [
    ['ask:ask-1', 'notes: the TPM asked: Dark or light?', { tpm: 'r1' }], ['start:r1:T2,T1,T4', 'notes: T2, T1 and T4 are ready to start', { tpm: 'r1' }],
    ['ask:ask-9', 'other: the TPM asked: Elsewhere', { tpm: 'r2' }]])
  assert.deepEqual([keysText(['T1']), keysText(['T1', 'T2', 'T3'])], ['T1', 'T1, T2 and T3'])
})

test('yourTurn (Bug 50): a ticket the TPM asked to remove is not offered to start alongside "Remove it"', () => {
  const t = (id: string, key: string) => ({ id, key, feature_id: 'f1', status: 'queued', assignee_agent_id: null, deps: '[]' })
  const s = { repos: [], features: [{ id: 'f1', repo_id: 'r1', status: 'planning', merge_order: '[]', created_at: 1 }], agents: [], reviews: [], attention: [],
    tickets: [t('a', 'T1'), t('b', 'T2')], settings: { concurrency_cap: 2 },
    asks: [{ id: 'ask-1', repo_id: 'r1', feature_id: 'f1', question: 'Remove T1?', choices: '["Remove it","Keep it"]', action: '{"kind":"cancel_ticket","ticket":"a"}', answered_at: null }] }
  const turn = yourTurn(s as any, 'r1')
  assert.deepEqual(turn.start, ['T2']); assert.equal(turn.asks[0]!.action, true)
})

test("Bug 97: agents on a Claude Code HQ wasn't checked on alert in every project; a newer one merely installed is information", () => {
  const s = { ...state(), reviews: [], attention: [{ id: 20, kind: 'claude_unchecked', detail: "HQ's agents now run Claude Code 2.1.340, but HQ has only been checked on 2.1.322." },
    { id: 21, kind: 'claude_newer', detail: 'Claude Code 2.1.340 is installed on this computer.' }] }
  const needs = needsYou(s, () => null)
  assert.deepEqual(needs.map((n) => [n.key, n.repoId]), [['attention:20', null]]) // about no project, so each project's ⚠ counts it
  for (const repo of ['r1', 'r2']) assert.deepEqual(splitNeeds(needs, repo), { here: needs, elsewhere: [] })
  assert.equal(forRepo({ ...s, messages: [] }, 'r1').attention.length, 2) // both are listed in the ⚠ menu, whichever project is open
  assert.equal(goodNews('claude_newer'), false); assert.equal(plainNews('claude_newer'), true) // neither green nor red
  assert.equal(plainNews('claude_unchecked'), false)
})
test("Bug 523: a Claude Code installed far ahead is listed red in the ⚠ menu, and pops up nothing", () => {
  const s = { ...state(), reviews: [], attention: [{ id: 22, kind: 'claude_behind', detail: 'Claude Code 2.1.342 is installed on this computer, 20 releases after 2.1.322.' }] }
  assert.deepEqual(needsYou(s, () => null), []) // not an alert: nothing waits on the user, HQ's agents work on
  assert.equal(forRepo({ ...s, messages: [] }, 'r1').attention.length, 1) // but it is in the ⚠ menu, whichever project is open
  assert.equal(goodNews('claude_behind'), false); assert.equal(plainNews('claude_behind'), false) // red, not the plain notice's blue
})
test('Bug 444: a refused download counts like the blocker beside it: ⚠, the menu and the tab title agree, and it goes from the count once closed', () => {
  const eng = { id: 'eng-1', role: 'engineer', feature_id: 'f1', ticket_id: 't1' }
  const att = [{ id: 30, kind: 'blocked', agent_id: 'eng-1', ticket_id: 't1', detail: 'eng T1: needs an API key' },
    { id: 31, kind: 'download_refused', agent_id: 'eng-1', ticket_id: 't1', detail: "eng T1 couldn't download from files.example.org: it isn't allowed." }]
  const s = { ...state(), reviews: [], messages: [], agents: [...state().agents, eng], attention: att }
  const needs = needsYou(s, () => null), { here } = splitNeeds(needs, 'r1')
  assert.deepEqual(here.map((n) => [n.key, n.text]), [['attention:30', 'demo: eng T1: needs an API key'],
    ['attention:31', "demo: eng T1 couldn't download from files.example.org: it isn't allowed."]])
  assert.equal(forRepo(s, 'r1').attention.length, here.length) // the ⚠ menu lists what ⚠ counts
  assert.equal(titleFor(needs.length), '(2) HQ')
  // Allowed and its agent ended: HQ closes it (allowhosts.ts settle), and the count drops with it
  const closed = { ...s, attention: [att[0]!, { ...att[1]!, resolved_at: 50 }] }
  assert.deepEqual(needsYou(closed, () => null).map((n) => n.key), ['attention:30']); assert.equal(titleFor(needsYou(closed, () => null).length), '(1) HQ')
  assert.equal(goodNews('download_refused'), false); assert.equal(plainNews('download_refused'), false) // red, as its box shows it
})
test('Bug 97: the Agents menu says which Claude Code runs, and warns only when it is not the checked one', () => {
  assert.deepEqual(claudeLine({ checked: '2.1.322', runs: '2.1.322', installed: null }), { warn: false, text: 'Agents run Claude Code 2.1.322, the version HQ was checked on.' })
  assert.deepEqual(claudeLine({ checked: '2.1.322', runs: '2.1.322', installed: '2.1.322' }), { warn: false, text: 'Agents run Claude Code 2.1.322, the version HQ was checked on.' })
  assert.deepEqual(claudeLine({ checked: '2.1.322', runs: '2.1.322', installed: '2.1.340' }),
    { warn: false, text: "Agents run Claude Code 2.1.322, the version HQ was checked on. This computer's own is 2.1.340." })
  assert.deepEqual(claudeLine({ checked: '2.1.322', runs: '2.1.340', installed: '2.1.340' }), { warn: true, text: 'Agents run Claude Code 2.1.340. HQ was checked on 2.1.322.' })
  assert.deepEqual(claudeLine({ checked: '2.1.322', runs: null, installed: null }), { warn: true, text: "HQ can't tell which Claude Code agents run. It was checked on 2.1.322." })
})

test('Bug 129: a ticket with a question says whom it asked and what; one for the user is in Your turn, and counted once', () => {
  const qn = (id: string, ticket: string, to: string, body: string, at: number, answered: number | null = null) =>
    ({ id, ticket_id: ticket, from_agent_id: `e-${ticket}`, to_target: to, message_id: `m-${id}`, asked_at: at, answered_at: answered, body })
  const s: any = { repos: [{ id: 'r1', name: 'home' }, { id: 'r2', name: 'shop' }], features: [{ id: 'f1', repo_id: 'r1', status: 'active', created_at: 1 }, { id: 'f2', repo_id: 'r2', status: 'active', created_at: 1 }],
    tickets: [{ id: 'a', key: 'T1', feature_id: 'f1', status: 'awaiting_answer', deps: '[]' }, { id: 'b', key: 'T2', feature_id: 'f1', status: 'awaiting_answer', deps: '[]' },
      { id: 'c', key: 'T3', feature_id: 'f1', status: 'implementing', deps: '[]' }, { id: 'd', key: 'X1', feature_id: 'f2', status: 'awaiting_answer', deps: '[]' }],
    agents: [{ id: 'tpm-1', role: 'tpm', repo_id: 'r1' }, { id: 'e-a', role: 'engineer', display_name: 'eng T1', feature_id: 'f1' }],
    reviews: [], attention: [{ id: 'n1', kind: 'message_for_user', agent_id: 'e-b', detail: 'eng T2 (question): Blue or green?', created_at: 1 },
      { id: 'n2', kind: 'message_for_user', agent_id: 'e-d', ticket_id: 'd', detail: 'eng X1 (question): Elsewhere', created_at: 2 }], messages: [], settings: {}, defaults: {},
    questions: [qn('q1', 'a', 'tpm-1', 'Which file?', 10), qn('q0', 'a', 'tpm-1', 'Older one', 5), qn('q2', 'b', 'user', '## Colour\n**Blue** or green?', 11),
      qn('q3', 'c', 'user', 'Answered long ago, ticket moved on', 3), qn('q4', 'd', 'user', 'Elsewhere', 12), qn('q5', 'b', 'tpm-1', 'Answered', 20, 21)] }
  assert.equal(ticketQuestion(s, s.tickets[0])?.id, 'q1', 'the newest open one')
  assert.equal(ticketQuestion(s, s.tickets[1])?.id, 'q2', 'an answered one is never shown, even if newer')
  assert.equal(ticketQuestion(s, s.tickets[2]), null, 'only while the ticket says it has a question')
  assert.equal(askedWho(s.questions[0], s.agents), 'the TPM'); assert.equal(askedWho(s.questions[2], s.agents), 'you')
  assert.equal(askedWho({ ...s.questions[0], to_target: 'e-a' }, s.agents), 'eng T1'); assert.equal(askedWho({ ...s.questions[0], to_target: 'team' }, s.agents), 'the team')
  assert.equal(askedWho({ ...s.questions[0], to_target: 'gone-agent' }, s.agents), 'another agent')
  assert.equal(firstLine(s.questions[2].body), 'Colour')
  const turn = yourTurn(s, 'r1')
  assert.deepEqual(turn.questions, [{ id: 'q2', ticketId: 'b', key: 'T2', text: 'Colour', agentId: 'e-b' }], 'only the one for the user, only this project')
  assert.equal(turnQuestionText(turn.questions![0]!), "T2's engineer asked you: Colour")
  assert.equal(yourTurn({ ...s, questions: [] }, 'r1').questions, undefined)
  assert.deepEqual(forRepo(s, 'r1').questions.map((x: any) => x.id).sort(), ['q0', 'q1', 'q2', 'q3', 'q5'])
  // The ⚠ count has its notice ("Message for you") and nothing more: Your turn shows the question, it doesn't count it again
  assert.deepEqual(needsYou(s, () => null).map((n) => n.key), ['attention:n1', 'attention:n2'])
  assert.deepEqual(uncountedQuestions(s, turn), [])
  // The user hid that notice with ✓, and the question is still open: now the question itself counts, once
  const hid = { ...s, attention: [{ ...s.attention[0], resolved_at: 50 }, s.attention[1]] }
  assert.deepEqual(needsYou(hid, () => null).map((n) => [n.key, n.text, n.ref]), [['question:q2', "home: T2's engineer asked you: Colour", { ticket: 'b' }],
    ['attention:n2', 'shop: eng X1 (question): Elsewhere', { attention: 'n2' }]])
})

test('a plan on a project on auto waits for HQ\'s plan check, not for you: nothing in the count, nothing to pop up; with auto off it is yours again', async () => {
  const { hqAnswersPlan } = await import('../../frontend/src/needs.ts')
  const on = state(); on.repos[0] = { ...on.repos[0]!, auto_mode: 1 } as never
  assert.equal(hqAnswersPlan(on, on.reviews[0]!), true); assert.equal(hqAnswersPlan(state(), state().reviews[0]!), false)
  assert.equal(hqAnswersPlan(on, { ticket_id: 't3' }), false) // another project's, which isn't on auto
  assert.equal(hqAnswersPlan(on, { ticket_id: 'gone' }), false)
  const keys = (s: ReturnType<typeof state>) => needsYou(s, () => null).map((n) => n.key)
  assert.ok(keys(state()).includes('review:R-1')); assert.ok(!keys(on).includes('review:R-1'))
})

test('Bug 231: a plan on a project being cleared is nobody\'s turn (HQ refuses an answer); another project\'s plan still is', async () => {
  const { clearingPlan } = await import('../../frontend/src/needs.ts')
  const s = state(); s.repos[0] = { ...s.repos[0]!, clearing_at: 5 } as never; s.reviews.push({ id: 'R-9', ticket_id: 't3', status: 'open' })
  assert.equal(clearingPlan(s, s.reviews[0]!), true); assert.equal(clearingPlan(s, { ticket_id: 't3' }), false); assert.equal(clearingPlan(s, { ticket_id: 'gone' }), false)
  const keys = needsYou(s, () => null).map((n) => n.key)
  assert.ok(!keys.includes('review:R-1')); assert.ok(keys.includes('review:R-9'))
  assert.ok(needsYou(state(), () => null).some((n) => n.key === 'review:R-1')) // the same plan outside a Clear
})
