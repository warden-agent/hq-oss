// Bug 481: a fresh start that continues ends the old session, then starts the new one from its note. HQ cleared the fresh start before that start, and
// kept the mark that a new session was starting (Bug 476) in memory only, so a backend that went down in between came back with nothing to finish: the
// ticket (or the project's TPM) waited for Resume though the user had chosen "continue". Now the mark is kept on the old agent (agents.fresh_next_at,
// migration 50) and start-up starts the new session (freshstart.ts finishFreshNexts). Here the new session's start is held where it gets the project's
// checkout up to date (a stand-in `git` holds `git remote get-url origin` in the test's repo while the flag file names it), and the backend goes down.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startHq, waitFor, exitPlanMode, type Hq } from './harness.ts'

let hq: Hq
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b481-git-')), flag = path.join(bin, 'hold'), held = path.join(bin, 'held')
before(async () => {
  const real = process.env.PATH!.split(':').map((d) => path.join(d, 'git')).find((p) => fs.existsSync(p)); assert.ok(real, 'git is installed')
  // HQ runs git in the checkout (its cwd). Held at most until HQ's own 30 s limit for a git call.
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
case " $* " in *" remote get-url origin "*) if [ -e '${flag}' ] && [ "$(pwd -P)" = "$(cat '${flag}')" ]; then : > '${held}'
  while [ -e '${flag}' ]; do sleep 0.05; done; fi;; esac
exec '${real}' "$@"
`, { mode: 0o755 })
  // a fast auto loop for the test on auto (HQ_LOOK_RUNNER and the rest: no browser here, as in auto.test.ts)
  hq = await startHq({ env: { PATH: `${bin}:${process.env.PATH}`, HQ_AUTO_SOON_MS: '100', HQ_AUTO_TICK_MS: '500',
    HQ_LOOK_RUNNER: path.join(import.meta.dirname, 'fake-look.mjs'), HQ_UITEST_BROWSER_EXE: '/usr/bin/false',
    HQ_SCENARIO_RUNNER: path.join(import.meta.dirname, 'fake-scenario.mjs') } })
  await hq.api('settings', { key: 'concurrency_cap', value: 20 }); await hq.api('settings', { key: 'after_fresh_start', value: 'continue' })
})
after(async () => { fs.rmSync(flag, { force: true }); await hq?.stop(); fs.rmSync(bin, { recursive: true, force: true }) })

async function setup(name: string): Promise<{ dir: string; repo: any; f: any; tpm: any }> {
  const dir = hq.repo(name)
  const repo = (await hq.api('repos', { path: dir })).json
  const f = (await hq.api('features', { repoId: repo.id, title: name, request: `Build ${name}` })).json
  const tpm = await waitFor('the TPM', async () => (await hq.state()).agents.find((a: any) => a.id === f.tpm_agent_id && a.status === 'working'))
  return { dir, repo, f, tpm }
}
const ticket = async (f: any, title: string) => (await hq.api('tickets', { featureId: f.id, title, size: 'S', spec: `${title}.` })).json
const tk = async (t: any) => (await hq.state()).tickets.find((x: any) => x.id === t.id)
const agent = async (id: string) => (await hq.state()).agents.find((a: any) => a.id === id)
const engineers = async (t: any) => (await hq.state()).agents.filter((a: any) => a.role === 'engineer' && a.ticket_id === t.id && a.status !== 'exited')
const tpms = async (repoId: string) => (await hq.state()).agents.filter((a: any) => a.role === 'tpm' && a.repo_id === repoId && a.status !== 'exited')
const repoRow = async (id: string) => (await hq.state()).repos.find((r: any) => r.id === id)
const prompt = (id: string) => fs.readFileSync(path.join(hq.hqHome, 'agents', id, 'prompt.md'), 'utf8')
const failed = async () => (await hq.state()).attention.filter((a: any) => a.kind === 'fresh_start_failed')
/** An engineer on `t` whose plan the user approved: the ticket is implementing. */
async function building(t: any): Promise<any> {
  const eng = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await agent(eng.id))?.status === 'working')
  const b = (await hq.modNext(eng.id)).batch; await hq.modEvent(eng.id, { kind: 'batch_received', id: b.id }) // the launch prompt
  await hq.hook(eng.id, { hook_event_name: 'UserPromptSubmit', prompt: b.text })
  const asked = hq.hook(eng.id, exitPlanMode('Plan: write hello.txt, then test it.'))
  const rv = await waitFor('the review', async () => (await hq.state()).reviews.find((r: any) => r.ticket_id === t.id && r.status === 'open'))
  await hq.api(`reviews/${rv.id}/answer`, { verdict: 'approve' }); await asked
  await waitFor('implementing', async () => (await tk(t)).status === 'implementing')
  return eng
}
async function stopAll(repoId: string): Promise<void> {
  await hq.api(`repos/${repoId}/auto`, { on: false })
  for (const a of (await hq.state()).agents.filter((x: any) => x.repo_id === repoId && x.status !== 'exited')) await hq.api(`agents/${a.id}/stop`, {})
  await waitFor('its sessions ended', async () => !(await hq.state()).agents.some((x: any) => x.repo_id === repoId && x.status !== 'exited'))
}
/** `old` (an engineer, or the project's TPM) is fresh-started (continue) and writes `note`; its new session's start is held, and the backend goes down
 *  there. What the database says while it is down is checked before it comes back; `keep`: the start at start-up is held too, until released.
 *  `awayFrom`: as if the user had also switched away from that project just before (a park asked for and not over: repos.parking_at, Bug 369). */
async function downInGap(dir: string, old: any, note: string, o: { keep?: boolean; awayFrom?: string } = {}): Promise<void> {
  fs.rmSync(held, { force: true }); fs.writeFileSync(flag, fs.realpathSync(dir))
  try {
    assert.equal((await hq.api(`agents/${old.id}/fresh-start`, { then: 'continue' })).status, 200)
    assert.equal((await hq.mcp(old.id, 'write_handoff_note', { text: note })).isError, false)
    await waitFor('the new session starting, held', async () => { const a = await agent(old.id)
      return fs.existsSync(held) && a.status === 'exited' && !a.fresh_start_at && a.fresh_next_at }, 20_000)
    await hq.down()
    const db = hq.db({ readOnly: true })
    try {
      const a = db.prepare('SELECT fresh_start_at, fresh_next_at, ended_why FROM agents WHERE id = ?').get(old.id) as any
      assert.ok(a.fresh_next_at, 'the new session being started is recorded'); assert.equal(a.fresh_start_at, null); assert.equal(a.ended_why, 'fresh_start')
      const others = db.prepare("SELECT COUNT(*) n FROM agents WHERE role = ? AND COALESCE(ticket_id, '') = COALESCE(?, '') AND repo_id IS ? AND started_at > ?")
        .get(old.role, old.ticket_id, old.repo_id, old.started_at) as any
      assert.equal(others.n, 0, 'the new session had not started when the backend went down: this test checked nothing')
    } finally { db.close() }
    if (o.awayFrom) { const w = hq.db(); try { w.prepare('UPDATE repos SET parking_at = ? WHERE id = ?').run(Date.now(), o.awayFrom) } finally { w.close() } }
    if (!o.keep) fs.rmSync(flag, { force: true })
    fs.rmSync(held, { force: true })
  } finally { await hq.up() }
}

test('Bug 481: a restart while a fresh start\'s new engineer is starting: start-up starts it from the note, once', async () => {
  const { dir, repo, f } = await setup('b481e')
  const t = await ticket(f, 'Gap'); const eng = await building(t)
  await downInGap(dir, eng, '## Where I stopped\n- B481-ENG-NOTE')
  const next = await waitFor('the new engineer', async () => { const e = (await engineers(t))[0]; return e && (await tk(t)).assignee_agent_id === e.id && e }, 20_000)
  assert.notEqual(next.id, eng.id); assert.match(prompt(next.id), /B481-ENG-NOTE/)
  await waitFor('the mark cleared', async () => (await agent(eng.id)).fresh_next_at === null)
  assert.equal((await engineers(t)).length, 1); assert.equal((await tk(t)).parked_at, null); assert.deepEqual(await failed(), [])
  const took = (await hq.api(`events?agent=${next.id}`)).json.find((e: any) => e.kind === 'ticket.resumed')
  assert.equal(JSON.parse(took.payload).previous, eng.id)
  await hq.restart() // over now: nobody starts again
  assert.equal((await engineers(t)).length, 1); assert.equal((await tk(t)).assignee_agent_id, next.id)
  await stopAll(repo.id)
})

test('Bug 481: the same for the project\'s TPM', async () => {
  const { dir, repo, tpm } = await setup('b481t')
  await downInGap(dir, tpm, '## What the user wants\n- B481-TPM-NOTE')
  const next = await waitFor('the new TPM', async () => { const r = await repoRow(repo.id); return r.tpm_agent_id !== tpm.id && (await tpms(repo.id))[0] }, 20_000)
  assert.equal(next.id, (await repoRow(repo.id)).tpm_agent_id); assert.match(prompt(next.id), /B481-TPM-NOTE/)
  await waitFor('the mark cleared', async () => (await agent(tpm.id)).fresh_next_at === null)
  assert.equal((await tpms(repo.id)).length, 1); assert.equal((await repoRow(repo.id)).tpm_parked_at, null); assert.deepEqual(await failed(), [])
  await stopAll(repo.id)
})

// Not checked in the entry: whether auto mode picked it up. It did, a moment after start-up, as an engineer that had stopped (auto.ts lostEngineers: one
// of the ticket's tries used). Now start-up starts it before the auto loop runs, and the auto loop leaves a ticket alone while its fresh start's new
// session starts: a second start was refused ("already starting") and the ticket parked. Held at start-up here, while the auto loop looks three times.
test('Bug 481 on auto: the new engineer starts once at start-up; the auto loop doesn\'t start another or park the ticket while it starts', async () => {
  const { dir, repo, f } = await setup('b481a')
  const t = await ticket(f, 'Auto'); const eng = await building(t)
  assert.equal((await hq.api(`repos/${repo.id}/auto`, { on: true })).status, 200)
  await downInGap(dir, eng, '## Where I stopped\n- B481-AUTO-NOTE', { keep: true })
  try {
    await waitFor('the start at start-up, held', () => fs.existsSync(held), 10_000)
    await hq.beats('auto', 3, { runs: 'leave' })
    const now = await tk(t)
    assert.equal(now.auto_parked_why, null); assert.equal(now.auto_tries, 0); assert.equal(now.assignee_agent_id, eng.id)
    assert.ok((await agent(eng.id)).fresh_next_at)
  } finally { fs.rmSync(flag, { force: true }) }
  const next = await waitFor('the new engineer', async () => { const e = (await engineers(t))[0]; return e && (await tk(t)).assignee_agent_id === e.id && e }, 20_000)
  assert.match(prompt(next.id), /B481-AUTO-NOTE/)
  await hq.beats('auto', 3, { runs: 'leave' })
  assert.equal((await engineers(t)).length, 1); assert.equal((await tk(t)).auto_tries, 0); assert.equal((await tk(t)).auto_parked_why, null)
  await stopAll(repo.id)
})

// The same in one backend: a fresh start's new engineer on auto that takes a while to start (a fetch from GitHub, its packages) was taken for one that had
// stopped: the auto loop's second start was refused ("already starting") and the ticket parked, with the new engineer then working on a parked ticket.
test('Bug 481 on auto, no restart: the auto loop leaves a ticket alone while its fresh start\'s new engineer starts', async () => {
  const { dir, repo, f } = await setup('b481r')
  const t = await ticket(f, 'Race'); const eng = await building(t)
  assert.equal((await hq.api(`repos/${repo.id}/auto`, { on: true })).status, 200)
  fs.rmSync(held, { force: true }); fs.writeFileSync(flag, fs.realpathSync(dir))
  try {
    assert.equal((await hq.api(`agents/${eng.id}/fresh-start`, { then: 'continue' })).status, 200)
    assert.equal((await hq.mcp(eng.id, 'write_handoff_note', { text: '## Where I stopped\n- B481-RACE-NOTE' })).isError, false)
    await waitFor('the new session starting, held', async () => { const a = await agent(eng.id); return fs.existsSync(held) && a.status === 'exited' && !a.fresh_start_at }, 20_000)
    await hq.beats('auto', 3, { runs: 'leave' })
    const now = await tk(t)
    assert.equal(now.auto_parked_why, null); assert.equal(now.auto_tries, 0)
  } finally { fs.rmSync(flag, { force: true }) }
  const next = await waitFor('the new engineer', async () => { const e = (await engineers(t))[0]; return e && (await tk(t)).assignee_agent_id === e.id && e }, 20_000)
  assert.match(prompt(next.id), /B481-RACE-NOTE/); assert.equal((await tk(t)).parked_at, null); assert.equal((await tk(t)).auto_parked_why, null)
  await stopAll(repo.id)
})

// A switch away from the project asked last (start-up runs it again, Bug 369) parks the work instead, as Bug 339 parks a new session that was starting
// when the user switched away: coming back starts it from the note.
test('Bug 481 with a switch away asked last: the work is parked, not started; coming back starts it from the note', async () => {
  const { dir, repo, f, tpm } = await setup('b481p')
  const t = await ticket(f, 'Away'); const eng = await building(t)
  await downInGap(dir, eng, '## Where I stopped\n- B481-AWAY-NOTE', { awayFrom: repo.id })
  await waitFor('parked', async () => (await tk(t)).parked_at && (await agent(eng.id)).fresh_next_at === null)
  await waitFor('the TPM asked for its note', async () => (await agent(tpm.id)).fresh_start_then === 'switch')
  await hq.mcp(tpm.id, 'write_handoff_note', { text: '## What the user wants\n- B481-AWAY-TPM' })
  await waitFor('the park over', async () => { const r = await repoRow(repo.id); return r.parking_at === null && r.tpm_parked_at })
  assert.deepEqual(await engineers(t), []); assert.deepEqual(await failed(), [])
  const back = await hq.api(`repos/${repo.id}/resume`, {}); assert.ok(back.json.resumed.includes(t.key), JSON.stringify(back.json))
  const next = await waitFor('the engineer back', async () => (await engineers(t))[0], 20_000); assert.match(prompt(next.id), /B481-AWAY-NOTE/)
  await stopAll(repo.id)
})

// What it must not catch: a mark left behind once the new session was recorded (the backend went down just before clearing it) starts nobody and parks
// nothing; nor does a fresh start that waits for Resume (it never marks), nor one a Stop called off.
test('Bug 481, what it must not catch: a mark whose new session runs already, a fresh start waiting for Resume, a plain Stop', async () => {
  const { repo, f } = await setup('b481n')
  const t1 = await ticket(f, 'Done'); const e1 = await building(t1)
  assert.equal((await hq.api(`agents/${e1.id}/fresh-start`, { then: 'continue' })).status, 200)
  await hq.mcp(e1.id, 'write_handoff_note', { text: 'B481-DONE' })
  const n1 = await waitFor('its new engineer', async () => { const e = (await engineers(t1))[0]; return e?.id !== e1.id && (await tk(t1)).assignee_agent_id === e?.id && e })
  await waitFor('the mark cleared', async () => (await agent(e1.id)).fresh_next_at === null)
  const t2 = await ticket(f, 'Waits'); const e2 = await building(t2)
  assert.equal((await hq.api(`agents/${e2.id}/fresh-start`, { then: 'park' })).status, 200)
  await hq.mcp(e2.id, 'write_handoff_note', { text: 'B481-PARK' })
  await waitFor('parked', async () => (await tk(t2)).parked_at)
  const t3 = await ticket(f, 'Stopped'); const e3 = await building(t3)
  assert.equal((await hq.api(`agents/${e3.id}/stop`, {})).status, 200)
  await waitFor('stopped', async () => (await agent(e3.id)).status === 'exited')
  await hq.down()
  try { const db = hq.db(); try { db.prepare('UPDATE agents SET fresh_next_at = ? WHERE id = ?').run(Date.now(), e1.id) } finally { db.close() } }
  finally { await hq.up() }
  await waitFor('the mark cleared', async () => (await agent(e1.id)).fresh_next_at === null)
  assert.deepEqual((await engineers(t1)).map((e: any) => e.id), [n1.id]); assert.equal((await tk(t1)).parked_at, null)
  assert.deepEqual([(await engineers(t2)).length, (await engineers(t3)).length], [0, 0]); assert.ok((await tk(t2)).parked_at)
  assert.deepEqual(await failed(), [])
  assert.deepEqual([(await agent(e2.id)).fresh_next_at, (await agent(e3.id)).fresh_next_at], [null, null])
  await stopAll(repo.id)
})

// Bug 482: in that gap the TPM box offered "Send and start", and HQ answered a message with "The TPM is starting right now; try again in a moment" (a
// second start on it was refused), which nothing would wake: the user had to send it again. An answer to a TPM question in the gap was worse: the
// question closed and the answer was lost. Now the message waits in the database for the new session (tpm.ts messageTpm), which gets it once HQ records
// it (handOver), so a restart in the gap neither loses nor doubles it.
/** The new TPM session `id` takes what HQ hands it (its launch prompt, then each batch after), ending its turn each time. */
async function takeAll(id: string): Promise<void> {
  await hq.modEvent(id, { kind: 'session.start', hasToken: true })
  for (let i = 0; i < 4; i++) {
    const b = (await hq.modNext(id)).batch; if (!b) break
    await hq.modEvent(id, { kind: 'batch_received', id: b.id }); await hq.hook(id, { hook_event_name: 'UserPromptSubmit', prompt: b.text })
    await hq.hook(id, { hook_event_name: 'Stop', last_assistant_message: 'Noted.' }) // a batch in the Stop's answer is taken there (Bug 103)
  }
}
/** How many of the message batches HQ made for `id` (handed out or not) hold `marker`, and its launch prompt. */
const handed = (id: string, marker: string): { batches: number; prompt: boolean } => {
  const db = hq.db({ readOnly: true })
  try {
    const n = (db.prepare("SELECT COUNT(*) n FROM batches WHERE agent_id = ? AND method != 'launch' AND instr(text, ?) > 0").get(id, marker) as any).n
    return { batches: n, prompt: prompt(id).includes(marker) }
  } finally { db.close() }
}
/** Every message row holding `marker`: whom it is for and whether it got there. */
const rows = async (marker: string): Promise<{ to: string; delivered: boolean }[]> => (await hq.state()).messages.filter((m: any) => m.body.includes(marker))
  .map((m: any) => ({ to: m.to_id, delivered: !!m.delivered_at }))
/** `old` (the project's TPM) is fresh-started (continue), writes its note, and its new session's start is held in `dir`; `during` runs in the gap. */
async function inTpmGap(dir: string, old: any, during: () => Promise<void>): Promise<void> {
  fs.rmSync(held, { force: true }); fs.writeFileSync(flag, fs.realpathSync(dir))
  try {
    assert.equal((await hq.api(`agents/${old.id}/fresh-start`, { then: 'continue' })).status, 200)
    assert.equal((await hq.mcp(old.id, 'write_handoff_note', { text: '## What the user wants\n- B482-NOTE' })).isError, false)
    await waitFor('the new session starting, held', async () => { const a = await agent(old.id)
      return fs.existsSync(held) && a.status === 'exited' && !a.fresh_start_at && a.fresh_next_at }, 20_000)
    await during()
  } finally { fs.rmSync(flag, { force: true }) }
}
const newTpm = (repo: any, old: any) => waitFor('the new TPM', async () => { const r = await repoRow(repo.id); return r.tpm_agent_id !== old.id && (await tpms(repo.id))[0] }, 20_000)

test('Bug 482: a message to the TPM while its fresh start\'s new session starts waits for that session and reaches it once', async () => {
  const { dir, repo, tpm } = await setup('b482g')
  assert.equal((await hq.mcp(tpm.id, 'ask_user', { question: 'Which colour?', choices: ['Green', 'Blue'] })).isError, false)
  const ask = await waitFor('the question', async () => (await hq.state()).asks.find((a: any) => a.repo_id === repo.id && !a.answered_at))
  await inTpmGap(dir, tpm, async () => {
    // an answer to its question: the question used to close and the answer went nowhere (a message would answer it too: Bug 43)
    const a = await hq.api(`asks/${ask.id}/answer`, { answer: 'Green' }); assert.equal(a.status, 200, JSON.stringify(a.json))
    const r = await hq.api(`repos/${repo.id}/message`, { body: 'B482-GAP please also keep a log' })
    assert.equal(r.status, 200, JSON.stringify(r.json)) // was 409 "The TPM is starting right now; try again in a moment."
    assert.equal(r.json.agent.id, tpm.id); assert.deepEqual(await rows('B482-GAP'), [{ to: tpm.id, delivered: false }])
    assert.deepEqual(await tpms(repo.id), []) // nothing else started on it
  })
  const next = await newTpm(repo, tpm); assert.match(prompt(next.id), /B482-NOTE/)
  await takeAll(next.id)
  await waitFor('the messages delivered', async () => (await rows('B482-GAP'))[0]?.delivered && (await rows("The user's answer: Green"))[0]?.delivered)
  assert.deepEqual(await rows('B482-GAP'), [{ to: next.id, delivered: true }]); assert.deepEqual(handed(next.id, 'B482-GAP'), { batches: 1, prompt: false })
  assert.deepEqual(await rows("The user's answer: Green"), [{ to: next.id, delivered: true }]); assert.deepEqual(handed(next.id, "The user's answer: Green"), { batches: 1, prompt: false })
  assert.equal((await tpms(repo.id)).length, 1); assert.equal((await repoRow(repo.id)).tpm_parked_at, null); assert.deepEqual(await failed(), [])
  await stopAll(repo.id)
})

test('Bug 482: a backend restart after that message, still in the gap: the new session started at start-up gets it, once', async () => {
  const { dir, repo, tpm } = await setup('b482r')
  await inTpmGap(dir, tpm, async () => {
    assert.equal((await hq.api(`repos/${repo.id}/message`, { body: 'B482-RESTART add a log' })).status, 200)
    fs.rmSync(held, { force: true }); await hq.restart() // the start at start-up (finishFreshNexts) is held too, until the flag goes
    await waitFor('the start at start-up, held', () => fs.existsSync(held), 10_000)
    assert.deepEqual(await rows('B482-RESTART'), [{ to: tpm.id, delivered: false }])
    assert.equal((await hq.api(`repos/${repo.id}/message`, { body: 'B482-AFTER and a second thing' })).status, 200) // in the gap at start-up too
  })
  const next = await newTpm(repo, tpm); assert.match(prompt(next.id), /B482-NOTE/)
  await takeAll(next.id)
  await waitFor('both delivered', async () => (await rows('B482-')).every((m) => m.delivered))
  for (const k of ['B482-RESTART', 'B482-AFTER']) {
    assert.deepEqual(await rows(k), [{ to: next.id, delivered: true }], k); assert.deepEqual(handed(next.id, k), { batches: 1, prompt: false }, k)
  }
  assert.equal((await tpms(repo.id)).length, 1); assert.deepEqual(await failed(), [])
  await stopAll(repo.id)
})

// The same family: a message while HQ starts the TPM for another reason (the user's message a moment before, here) used to get the same refusal. With no
// session before it (a project's very first message) there is nobody to keep it for: still refused, as before.
test('Bug 482: a second message while the first one\'s start is under way waits for that TPM; what it must not catch: a parked or stopped TPM', async () => {
  const { dir, repo, tpm } = await setup('b482s')
  assert.equal((await hq.api(`agents/${tpm.id}/stop`, {})).status, 200)
  await waitFor('stopped', async () => (await agent(tpm.id)).status === 'exited')
  fs.rmSync(held, { force: true }); fs.writeFileSync(flag, fs.realpathSync(dir))
  let one: Promise<{ status: number; json: any }>
  try {
    one = hq.api(`repos/${repo.id}/message`, { body: 'B482-ONE start again please' })
    await waitFor('its start, held', () => fs.existsSync(held), 10_000)
    const two = await hq.api(`repos/${repo.id}/message`, { body: 'B482-TWO and one more thing' })
    assert.equal(two.status, 200, JSON.stringify(two.json)); assert.deepEqual(await rows('B482-TWO'), [{ to: tpm.id, delivered: false }])
  } finally { fs.rmSync(flag, { force: true }) }
  const started = await one!; assert.equal(started.status, 200, JSON.stringify(started.json))
  const next = started.json.agent; await takeAll(next.id)
  await waitFor('the second delivered', async () => (await rows('B482-TWO'))[0]?.delivered)
  assert.deepEqual(handed(next.id, 'B482-ONE'), { batches: 0, prompt: true }); assert.deepEqual(handed(next.id, 'B482-TWO'), { batches: 1, prompt: false })
  assert.equal((await tpms(repo.id)).length, 1)
  // Not caught: a TPM parked by a fresh start that waits for Resume, and one the user stopped. The message starts it, in its launch prompt.
  assert.equal((await hq.api(`agents/${next.id}/fresh-start`, { then: 'park' })).status, 200)
  await hq.mcp(next.id, 'write_handoff_note', { text: '## What the user wants\n- B482-PARKED' })
  await waitFor('parked', async () => (await repoRow(repo.id)).tpm_parked_at && (await agent(next.id)).status === 'exited')
  const back = await hq.api(`repos/${repo.id}/message`, { body: 'B482-BACK come back' }); assert.equal(back.status, 200, JSON.stringify(back.json))
  assert.notEqual(back.json.agent.id, next.id); assert.ok(prompt(back.json.agent.id).includes('B482-BACK'))
  assert.equal((await hq.api(`agents/${back.json.agent.id}/stop`, {})).status, 200)
  await waitFor('stopped', async () => (await agent(back.json.agent.id)).status === 'exited')
  const again = await hq.api(`repos/${repo.id}/message`, { body: 'B482-AGAIN hello' }); assert.equal(again.status, 200, JSON.stringify(again.json))
  assert.notEqual(again.json.agent.id, back.json.agent.id); assert.ok(prompt(again.json.agent.id).includes('B482-AGAIN'))
  assert.deepEqual(await failed(), [])
  await stopAll(repo.id)
})

// Bug 565: a session that ends by itself while it writes its fresh start's note (before HQ's sweep, every 10 s, notices) leaves the box with nobody
// running, so the user's message starts a new TPM at once (or their Resume a new engineer). The sweep then finished the fresh start as if nobody had:
// it wrote HQ's note over the one the new session started from, its start of yet another session was refused ("already running"), and it parked the
// project's TPM (or the ticket) with "Fresh start didn't finish" while the new one ran. Now it sees the session that took over and ends quietly.
/** Whether `old`'s fresh start is over: the sweep finished it, its `finally` included (the mark it may set goes last). */
const over = (old: any) => waitFor('the sweep to finish the fresh start', async () => { const a = await agent(old.id); return !a.fresh_start_at && !a.fresh_next_at }, 25_000)
/** `old`'s fresh start (`then`) is asked for; its session ends by itself before it writes the note; `takeOver` starts the next session at once, before
 *  the sweep (whose 10 s clock a test can't hold) gets there. False when the sweep came first after all: no test, the caller tries again. */
async function endsBeforeNote(old: any, then: 'continue' | 'park', takeOver: () => Promise<any>): Promise<any | false> {
  assert.equal((await hq.api(`agents/${old.id}/fresh-start`, { then })).status, 200)
  await hq.hook(old.id, { hook_event_name: 'SessionEnd', reason: 'other' })
  const a = await agent(old.id); if (a.status !== 'exited' || !a.fresh_start_at || a.fresh_next_at) return false
  return takeOver()
}
const startedWhy = (id: string): string | undefined => {
  const db = hq.db({ readOnly: true })
  try { return (db.prepare("SELECT payload FROM events WHERE agent_id = ? AND kind = 'tpm.started'").get(id) as any)?.payload?.match(/"why":"(\w+)"/)?.[1] } finally { db.close() }
}
const noteText = (scope: string): string | undefined => {
  const db = hq.db({ readOnly: true }); try { return (db.prepare("SELECT text FROM docs WHERE scope = ? AND key = 'note'").get(scope) as any)?.text } finally { db.close() }
}

test('Bug 565: the TPM ends by itself while writing its note and the user\'s message starts a new one: the sweep leaves that TPM alone', async () => {
  for (const then of ['continue', 'park'] as const) {
    for (let i = 0; ; i++) {
      const { repo, tpm } = await setup(`b565${then[0]}${i}`)
      const scope = `resume:repo:${repo.id}`
      assert.equal((await hq.mcp(tpm.id, 'write_handoff_note', { text: '## What the user wants\n- B565-OLDER' })).isError, false) // an earlier note
      const next = await endsBeforeNote(tpm, then, async () => {
        const r = await hq.api(`repos/${repo.id}/message`, { body: 'B565-MSG are you there?' }); assert.equal(r.status, 200, JSON.stringify(r.json))
        return r.json.agent.id !== tpm.id && startedWhy(r.json.agent.id) === 'message' && r.json.agent
      })
      if (!next) { assert.ok(i < 2, 'the sweep came first three times'); await stopAll(repo.id); continue }
      assert.ok(prompt(next.id).includes('B565-MSG'))
      await over(tpm)
      assert.deepEqual(await failed(), [], then) // was "TPM … saved its note, but the new session didn't start: … TPM is already running"
      const r = await repoRow(repo.id)
      assert.equal(r.tpm_agent_id, next.id, then); assert.equal(r.tpm_parked_at, null, then) // was parked while the new TPM ran
      assert.deepEqual((await tpms(repo.id)).map((a: any) => a.id), [next.id], then)
      assert.match(noteText(scope) ?? '', /B565-OLDER/, then) // the note the new TPM started from stays: not HQ's "didn't leave a note"
      const done = (await hq.api(`events?agent=${tpm.id}`)).json.find((e: any) => e.kind === 'fresh_start.done')
      assert.equal(JSON.parse(done.payload).took, next.id, then)
      await stopAll(repo.id); break
    }
  }
})

test('Bug 565: the same for an engineer whose ticket the user resumed; what it must not catch: a fresh start nobody took over', async () => {
  for (let i = 0; ; i++) {
    const { repo, f } = await setup(`b565e${i}`)
    const t = await ticket(f, 'Ended'); const eng = await building(t)
    const next = await endsBeforeNote(eng, 'continue', async () => {
      const r = await hq.api(`tickets/${t.id}/resume`, {}); assert.equal(r.status, 200, JSON.stringify(r.json)); return r.json
    })
    if (!next) { assert.ok(i < 2, 'the sweep came first three times'); await stopAll(repo.id); continue }
    await over(eng)
    assert.deepEqual(await failed(), []) // was "… saved its note, but the new session didn't start: … still has an engineer running"
    const now = await tk(t); assert.equal(now.assignee_agent_id, next.id); assert.equal(now.parked_at, null)
    assert.deepEqual((await engineers(t)).map((a: any) => a.id), [next.id])
    // Not caught: the new engineer's own session ends by itself before its note, and nobody takes over: the sweep writes HQ's note and starts one
    assert.equal((await hq.api(`agents/${next.id}/fresh-start`, { then: 'continue' })).status, 200)
    await hq.hook(next.id, { hook_event_name: 'SessionEnd', reason: 'other' })
    const third = await waitFor('the sweep\'s new engineer', async () => { const e = (await engineers(t))[0]; return e && e.id !== next.id && (await tk(t)).assignee_agent_id === e.id && e }, 25_000)
    assert.match(prompt(third.id), /didn't leave a note: its session ended first/)
    await over(next); assert.deepEqual(await failed(), []); assert.equal((await tk(t)).parked_at, null)
    await stopAll(repo.id); break
  }
})

// The same while that start is still under way (held where it gets the checkout up to date): the sweep's own start was refused ("starting right now")
// and parked the work, and the start under way then ran on a parked project. Held until the sweep has finished the fresh start, so no race here.
test('Bug 565: the sweep comes while the user\'s new TPM, or new engineer, is still starting: it leaves that start alone', async () => {
  const { dir, repo, f, tpm } = await setup('b565h')
  const t = await ticket(f, 'Held'); const eng = await building(t)
  for (const [old, start] of [[tpm, () => hq.api(`repos/${repo.id}/message`, { body: 'B565-HELD hello?' })], [eng, () => hq.api(`tickets/${t.id}/resume`, {})]] as const) {
    assert.equal((await hq.api(`agents/${old.id}/fresh-start`, { then: 'continue' })).status, 200)
    fs.rmSync(held, { force: true }); fs.writeFileSync(flag, fs.realpathSync(dir))
    let started: Promise<{ status: number; json: any }> | undefined
    try {
      await hq.hook(old.id, { hook_event_name: 'SessionEnd', reason: 'other' })
      started = start()
      await waitFor('its start, held', () => fs.existsSync(held), 10_000)
      await over(old) // the sweep, within 10 s, while the start is held
    } finally { fs.rmSync(flag, { force: true }) }
    const r = await started!; assert.equal(r.status, 200, JSON.stringify(r.json))
    const next = old.role === 'tpm' ? r.json.agent : r.json
    assert.notEqual(next.id, old.id); assert.deepEqual(await failed(), [], old.role)
    if (old.role === 'tpm') { const row = await repoRow(repo.id); assert.equal(row.tpm_agent_id, next.id); assert.equal(row.tpm_parked_at, null) }
    else { const now = await tk(t); assert.equal(now.assignee_agent_id, next.id); assert.equal(now.parked_at, null) }
    const done = (await hq.api(`events?agent=${old.id}`)).json.find((e: any) => e.kind === 'fresh_start.done')
    assert.equal(JSON.parse(done.payload).took, 'starting', old.role)
  }
  assert.equal((await tpms(repo.id)).length, 1); assert.equal((await engineers(t)).length, 1)
  await stopAll(repo.id)
})
