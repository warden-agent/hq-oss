// Message delivery and agent lifecycle end to end (see harness.ts): a batch the mod never got or couldn't submit comes back,
// a hold set mid-poll holds, only real answers answer a question, HQ's notices are HQ's, and a stopped agent's token is dead.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHq, waitFor, exitPlanMode, type Hq } from './harness.ts'
import { slotWindow } from '../src/slotports.ts'

let hq: Hq
before(async () => { hq = await startHq() })
after(async () => { await hq?.stop() })

async function setup(name: string): Promise<{ dir: string; repo: any; f: any; tpm: any }> {
  const dir = hq.repo(name)
  const repo = (await hq.api('repos', { path: dir })).json
  const f = (await hq.api('features', { repoId: repo.id, title: name, request: `Build ${name}` })).json
  const tpm = await waitFor('the TPM', async () => (await hq.state()).agents.find((a: any) => a.id === f.tpm_agent_id && a.status === 'working'))
  return { dir, repo, f, tpm }
}
/** The mod takes the launch prompt and Claude Code submits it (the UserPromptSubmit hook acks it). */
async function takeLaunch(agentId: string): Promise<void> {
  const b = (await hq.modNext(agentId)).batch; assert.ok(b, 'a launch batch'); await hq.modEvent(agentId, { kind: 'batch_received', id: b.id })
  await hq.hook(agentId, { hook_event_name: 'UserPromptSubmit', prompt: b.text })
}
const NO_REPEAT = " Don't message the engineer about this change yourself: HQ's notice tells it what changed and what to do." // Bug 406
const say = (agentId: string, body: string) => hq.api(`agents/${agentId}/message`, { body, reason: 'fyi' })
const ticketOf = async (t: any) => (await hq.state()).tickets.find((x: any) => x.id === t.id)

test('a batch the mod could not submit is handed out again', async () => {
  const { tpm } = await setup('submit-failed')
  await takeLaunch(tpm.id)
  await say(tpm.id, 'Please split it into two tickets.')
  const b1 = (await hq.modNext(tpm.id)).batch; assert.match(b1.text, /two tickets/)
  await hq.modEvent(tpm.id, { kind: 'batch_received', id: b1.id }); await hq.modEvent(tpm.id, { kind: 'batch_submit_failed', id: b1.id, error: 'boom' })
  const b2 = (await hq.modNext(tpm.id)).batch
  assert.ok(b2, 'handed again'); assert.notEqual(b2.id, b1.id); assert.equal(b2.text, b1.text)
})

test('a batch that keeps failing is given up after three tries, and the user is told', async () => {
  const { tpm } = await setup('submit-loop')
  await takeLaunch(tpm.id)
  await say(tpm.id, 'Stubborn note.')
  for (let i = 0; i < 3; i++) {
    const b = (await hq.modNext(tpm.id)).batch; assert.ok(b, `try ${i + 1}`); assert.match(b.text, /Stubborn note/)
    await hq.modEvent(tpm.id, { kind: 'batch_received', id: b.id }); await hq.modEvent(tpm.id, { kind: 'batch_submit_failed', id: b.id, error: 'boom' })
  }
  assert.deepEqual(await hq.modNext(tpm.id), {}) // not handed out a fourth time
  const att = (await hq.state()).attention.find((a: any) => a.kind === 'delivery_failed' && a.agent_id === tpm.id)
  assert.ok(att); assert.match(att.detail, /3 times/)
  assert.match(att.detail, /send it with Urgent in the agent's panel instead/, 'Bug 146: sent again the normal way, it goes through the same mod')
  const m = (await hq.state()).messages.find((x: any) => x.body === 'Stubborn note.'); assert.equal(m.delivery_method, 'failed')
})

test('a batch that never reached the mod is handed out again; one it got is not', async () => {
  const { tpm } = await setup('never-received')
  await takeLaunch(tpm.id)
  assert.equal((await hq.api('settings', { key: 'batch_receive_s', value: 1 })).status, 200)
  await say(tpm.id, 'First note.')
  const lost = (await hq.modNext(tpm.id)).batch; assert.match(lost.text, /First note/) // the long-poll answer never arrives
  const again = await waitFor('the batch to be handed out again', async () => (await hq.modNext(tpm.id)).batch); assert.equal(again.text, lost.text) // after batch_receive_s, 1 s here
  await hq.modEvent(tpm.id, { kind: 'batch_received', id: again.id }) // this one got there; it waits for the session to go idle
  await new Promise((r) => setTimeout(r, 1300)) // limit: batch_receive_s is 1 s here; a batch HQ did not take as received would be handed out again after it
  assert.deepEqual(await hq.modNext(tpm.id), {})
  await hq.api('settings', { key: 'batch_receive_s', value: 30 })
})

test('a launch prompt the mod could not submit is handed out again', async () => {
  const { tpm } = await setup('launch-failed')
  const b1 = (await hq.modNext(tpm.id)).batch; assert.ok(b1.raw)
  await hq.modEvent(tpm.id, { kind: 'batch_received', id: b1.id }); await hq.modEvent(tpm.id, { kind: 'batch_submit_failed', id: b1.id, error: 'boom' })
  const b2 = (await hq.modNext(tpm.id)).batch
  assert.ok(b2, 'handed again'); assert.equal(b2.text, b1.text)
})

test('a hold set while the mod is polling holds the batch', async () => {
  const { tpm } = await setup('hold-mid-poll')
  await takeLaunch(tpm.id)
  const poll = hq.modNext(tpm.id, 2500)
  await new Promise((r) => setTimeout(r, 300)) // window: the 2.5 s long-poll has to be open at HQ before the hold is set, and nothing shows that it is
  await hq.api(`agents/${tpm.id}/takeover`, { locked: true }); await say(tpm.id, 'Held note.')
  assert.deepEqual(await poll, {})
  await hq.api(`agents/${tpm.id}/takeover`, { locked: false })
  assert.match((await hq.modNext(tpm.id)).batch.text, /Held note/)
})

/** Writes to the test HQ's database, for state only time would bring (a mod gone quiet, a batch handed out long ago). */
function sql(query: string, ...args: (string | number)[]): void {
  const db = hq.db(); try { db.prepare(query).run(...args) } finally { db.close() }
}
/** Moves a batch's times 10 minutes back: past the "submitted but never started" wait (90 s) and the one-in-flight window (3 min). */
const ageBatch = (id: string) => sql(`UPDATE batches SET handed_at = handed_at - 600000, received_at = received_at - 600000,
  submitted_at = submitted_at - 600000 WHERE id = ?`, id)
const kinds = async (agentId: string, kind: string) => (await hq.api(`events?agent=${agentId}`)).json.filter((e: any) => e.kind === kind)

test('Bug 103: a message the Stop hook hands over counts as delivered and is not handed out again', async () => {
  const { tpm } = await setup('stop-hook')
  await takeLaunch(tpm.id)
  sql('UPDATE agents SET mod_seen_at = ? WHERE id = ?', Date.now() - 300_000, tpm.id) // its mod hasn't asked for work in 5 minutes
  await say(tpm.id, 'Stop-hook note.')
  const r = await hq.hookOnce(tpm.id, { hook_event_name: 'Stop', last_assistant_message: 'Done.' }) // not the Stop that follows
  assert.equal(r.decision, 'block'); assert.match(r.reason, /^HQ message batch (B-[0-9a-f]+):\n.*Stop-hook note\./s)
  const id = /B-[0-9a-f]+/.exec(r.reason)![0]
  // Claude Code goes on with the message as feedback on its turn, and no UserPromptSubmit follows (2.1.322), so the hook's answer is the delivery.
  const m = (await hq.state()).messages.find((x: any) => x.body === 'Stop-hook note.'); assert.equal(m.batch_id, id); assert.ok(m.ack_at, 'acknowledged')
  assert.equal((await kinds(tpm.id, 'batch.acked')).filter((e: any) => JSON.parse(e.payload).id === id).length, 1)
  assert.equal((await hq.state()).agents.find((a: any) => a.id === tpm.id).status, 'working') // it is working on the message, not idle
  ageBatch(id) // long after: its mod is back, and the Stop that ends the turn the message started
  assert.deepEqual(await hq.modNext(tpm.id), {}, 'not handed out a second time')
  assert.deepEqual(await hq.hook(tpm.id, { hook_event_name: 'Stop', last_assistant_message: 'Noted.' }), {})
  assert.equal((await kinds(tpm.id, 'batch.requeued')).length, 0)
  assert.equal((await hq.state()).attention.filter((a: any) => a.kind === 'delivery_failed' && a.agent_id === tpm.id).length, 0)
})

test('Bug 139: a Stop with a message still queued gets no note about it; a prompt starting still does', async () => {
  const { tpm } = await setup('stop-no-note')
  await takeLaunch(tpm.id)
  assert.deepEqual(await hq.modNext(tpm.id), {}) // its mod is alive (it just asked), so the message waits for the mod, not the Stop hook
  await say(tpm.id, 'Queued note.')
  // The turn ends with the message still queued: HQ says nothing. A note here made the agent answer it again and again (Bug 139)
  assert.deepEqual(await hq.hookOnce(tpm.id, { hook_event_name: 'Stop', last_assistant_message: 'Done.' }), {})
  const m = (await hq.state()).messages.find((x: any) => x.body === 'Queued note.'); assert.ok(!m.batch_id, 'still queued, not handed out by the Stop hook')
  const r = await hq.hookOnce(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: 'Something the user typed.' })
  assert.match(r.hookSpecificOutput.additionalContext, /HQ: 1 unread message\(s\) are queued/) // read as a turn starts, it does no harm
  const b = (await hq.modNext(tpm.id)).batch; assert.match(b.text, /Queued note\./) // and it still goes out as the next turn
})

// ---- Bug 110: after an interrupted turn (Escape in the terminal) Claude Code drops what the mod submits, so HQ types the agent's messages ----
const RULE = '─'.repeat(60)
/** Claude Code's screen after Escape stopped a turn (2.1.322): the waiting prompt, with nothing running. */
const INTERRUPTED = `⏺ Reading PROJECT.md\n  ⎿  Interrupted · What should Claude do instead?\n\n${RULE} TPM demo ─\n❯ \n${RULE}\n  ⏸ manual mode on · ? for shortcuts\n`
const WORKING = `✶ Tempering… (9s · ↓ 1.1k tokens · thinking)\n\n${RULE} TPM demo ─\n❯ \n${RULE}\n  ⏸ manual mode on · esc to interrupt\n`
const MENU = `${RULE}\n Bash command\n   rm -rf build\n Do you want to proceed?\n ❯ 1. Yes\n   2. No, and tell Claude what to do differently (esc)\n`
const pane = (a: any): string => hq.tmux('capture-pane', '-p', '-J', '-t', a.tmux_session)
/** Draws the agent's screen and waits until its terminal shows it (the stand-in Claude Code redraws a few times a second). */
async function draw(a: any, text: string, shows: string): Promise<void> { await hq.screen(a.id, text); await waitFor(`the screen to show "${shows}"`, () => pane(a).includes(shows)) }
/** The agent's own turn ends the way Escape ends it: the mod says so, and no Stop hook comes. */
const interrupt = (a: any) => hq.modEvent(a.id, { kind: 'turn.complete', turnId: 't', agentId: null, isAborted: true, durationMs: 9000, answer: '' })
const agentNow = async (a: any) => (await hq.state()).agents.find((x: any) => x.id === a.id)
const msgNow = async (body: string) => (await hq.state()).messages.find((x: any) => x.body === body)
/** The agent's events of one kind, oldest first. */
const payloads = async (agentId: string, kind: string) => (await kinds(agentId, kind)).map((e: any) => JSON.parse(e.payload)).reverse()
/** Waits for HQ to have typed its `n`th batch into the agent's terminal; the batch's id. */
const typed = async (a: any, n = 1): Promise<string> => (await waitFor(`typed batch ${n}`, async () => (await payloads(a.id, 'batch.typed'))[n - 1])).id

test('Bug 110: after an interrupted turn the next message is typed into the terminal, and the mod gets it again once a turn has ended normally', async () => {
  const { tpm } = await setup('interrupted')
  await takeLaunch(tpm.id); await draw(tpm, INTERRUPTED, 'Interrupted')
  await interrupt(tpm); assert.ok((await agentNow(tpm)).interrupted_at, 'HQ knows the turn was interrupted')
  await say(tpm.id, 'Typed note.\nOn two lines.')
  assert.deepEqual(await hq.modNext(tpm.id), {}, 'nothing for the mod: its prompt would be dropped')
  const id = await typed(tpm)
  await waitFor('the line in the terminal', () => pane(tpm).includes('Typed note. On two lines.')) // one line: Enter sends it
  const m = await msgNow('Typed note.\nOn two lines.'); assert.equal(m.batch_id, id); assert.equal(m.delivery_method, 'tmux'); assert.equal(m.ack_at, null)
  await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: 'Typed note. On two lines.' }) // Claude Code starts on what was typed
  assert.ok((await msgNow('Typed note.\nOn two lines.')).ack_at, 'acknowledged by the prompt')
  await say(tpm.id, 'While it works.') // the typed turn is still running: this one waits for it, typed or not
  assert.ok((await agentNow(tpm)).interrupted_at, 'still set while the turn runs')
  await hq.hook(tpm.id, { hook_event_name: 'Stop', last_assistant_message: 'Noted.' }) // a turn ended normally
  assert.equal((await agentNow(tpm)).interrupted_at, null)
  const b = (await hq.modNext(tpm.id)).batch; assert.ok(b, 'the mod delivers again'); assert.match(b.text, /While it works/)
  assert.equal((await payloads(tpm.id, 'batch.typed')).length, 1)
  assert.equal((await hq.state()).attention.filter((a: any) => a.kind === 'delivery_failed' && a.agent_id === tpm.id).length, 0)
})

test('Bug 110: a message in the mod\'s hands when the turn is interrupted is typed at once, and that never counts as a failed delivery', async () => {
  const { tpm } = await setup('in-flight')
  await takeLaunch(tpm.id); await draw(tpm, INTERRUPTED, 'Interrupted')
  for (let n = 1; n <= 3; n++) { // three in ten minutes would be "Message not delivered" if they counted
    await say(tpm.id, `In flight ${n}.`)
    const b = (await hq.modNext(tpm.id)).batch; assert.match(b.text, new RegExp(`In flight ${n}`))
    await hq.modEvent(tpm.id, { kind: 'batch_received', id: b.id }) // it waits in the mod for the turn to end...
    await hq.modEvent(tpm.id, { kind: 'batch_submitted', id: b.id }); await interrupt(tpm) // ...Escape: submitted, dropped, and the turn reported as interrupted
    assert.deepEqual(await hq.modNext(tpm.id), {})
    await typed(tpm, n); await waitFor('the line in the terminal', () => pane(tpm).includes(`In flight ${n}.`))
    assert.deepEqual((await payloads(tpm.id, 'batch.requeued')).at(-1), { id: b.id, why: 'interrupted', launch: false })
    await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: `In flight ${n}.` }); assert.ok((await msgNow(`In flight ${n}.`)).ack_at)
    await hq.hook(tpm.id, { hook_event_name: 'Stop', last_assistant_message: 'Noted.' })
  }
  assert.equal((await payloads(tpm.id, 'batch.requeued')).length, 3)
  assert.equal((await hq.state()).attention.filter((a: any) => a.kind === 'delivery_failed' && a.agent_id === tpm.id).length, 0)
})

test('Bug 110: nothing is typed into a menu, a dialog or a working session; the message goes in once the prompt is back', async () => {
  const { tpm } = await setup('not-into-a-menu')
  await takeLaunch(tpm.id); await interrupt(tpm)
  const waits = async (why: string) => {
    assert.deepEqual(await hq.modNext(tpm.id), {}); await waitFor(`HQ to hold back (${why})`, async () => (await payloads(tpm.id, 'batch.type_waits')).some((p: any) => p.why === why))
  }
  const untouched = async () => { assert.equal((await msgNow('Careful note.')).delivered_at, null); assert.ok(!pane(tpm).includes('Careful note.'), 'not typed') }
  await draw(tpm, MENU, 'Do you want to proceed?'); await say(tpm.id, 'Careful note.')
  await waits('dialog'); await untouched() // Enter there would pick "Yes"
  assert.equal((await agentNow(tpm)).type_waits, 'dialog') // the page gets the reason: its box says a menu or a question is in the way
  await draw(tpm, WORKING, 'esc to interrupt'); await waits('busy'); await untouched()
  await draw(tpm, INTERRUPTED, 'Interrupted') // the prompt is back, but HQ was told of a dialog (the notice comes about 6 s after it opens)
  await hq.hook(tpm.id, { hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' })
  await waits('status'); await untouched()
  await hq.hook(tpm.id, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'a.txt' } }) // answered: it works again, then Escape
  assert.deepEqual(await hq.modNext(tpm.id), {})
  await typed(tpm); await waitFor('the line in the terminal', () => pane(tpm).includes('Careful note.'))
  assert.equal((await payloads(tpm.id, 'batch.typed')).length, 1); assert.equal((await agentNow(tpm)).type_waits, null)
})

// Bug 149: what 2.1.322 draws in its prompt box (tmux capture -e): a line a person typed in the terminal's own colour, its suggestion dim.
const styledBox = (box: string): string => `\x1b[38;5;244m${RULE}\n\x1b[39m❯ ${box}\n\x1b[38;5;244m${RULE}\n\x1b[39m  ⏸ manual mode on\n`
const DRAFT_BOX = styledBox('half-typed words of mine'), SUGGESTED_BOX = styledBox('\x1b[2mcommit this\x1b[0m')

test('Bug 149: nothing is typed after a half-written line in the prompt box; the message goes in once the line is sent or cleared', async () => {
  const { tpm } = await setup('draft')
  await takeLaunch(tpm.id); await interrupt(tpm)
  await draw(tpm, DRAFT_BOX, 'half-typed words'); await say(tpm.id, 'Note after a draft.')
  assert.deepEqual(await hq.modNext(tpm.id), {})
  await waitFor('HQ to hold back (draft)', async () => (await payloads(tpm.id, 'batch.type_waits')).some((p: any) => p.why === 'draft'))
  assert.equal((await agentNow(tpm)).type_waits, 'draft') // the page gets the reason: its box says a half-written line is in the way
  assert.equal((await msgNow('Note after a draft.')).delivered_at, null); assert.ok(!pane(tpm).includes('Note after a draft.'), 'not typed')
  assert.deepEqual(await hq.modNext(tpm.id), {}); assert.equal((await payloads(tpm.id, 'batch.typed')).length, 0) // looking again changes nothing
  // the person clears it, and Claude Code shows its grey suggestion: no draft. Nothing tells HQ; the mod's waiting `next` looks again on its own
  await draw(tpm, SUGGESTED_BOX, 'commit this')
  const waiting = hq.modNext(tpm.id, 9000)
  await typed(tpm); await waitFor('the line in the terminal', () => pane(tpm).includes('Note after a draft.'))
  assert.deepEqual(await waiting, {}); assert.equal((await agentNow(tpm)).type_waits, null)
})

test('Bug 436: why a message waits to be typed ends with its interrupt: at the next prompt, a turn that ends normally, the agent stopping', async () => {
  const { tpm } = await setup('b436waits')
  await takeLaunch(tpm.id); await interrupt(tpm)
  const waits = async (why: string) => {
    assert.deepEqual(await hq.modNext(tpm.id), {}); await waitFor(`HQ to hold back (${why})`, async () => (await agentNow(tpm)).type_waits === why)
  }
  const take = async (body: string) => {
    const b = (await hq.modNext(tpm.id)).batch; assert.equal(b?.text, body) // the mod hands it out again: no interrupt any more
    await hq.modEvent(tpm.id, { kind: 'batch_received', id: b.id }); await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: b.text })
  }
  // a half-written line holds the message back. The person sends it: its prompt starts a turn, so the line is no longer in the way
  await draw(tpm, DRAFT_BOX, 'half-typed words'); await say(tpm.id, 'First note for b436.'); await waits('draft')
  await draw(tpm, WORKING, 'esc to interrupt'); await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: 'half-typed words of mine' })
  const now = await agentNow(tpm); assert.equal(now.type_waits, null); assert.ok(now.interrupted_at, 'interrupted until a turn ends normally')
  // that turn holds it back; it ends normally (the Stop hook): the interrupt is over, and its reason with it
  await waits('busy'); await hq.hook(tpm.id, { hook_event_name: 'Stop', last_assistant_message: 'Sent.' })
  assert.equal((await agentNow(tpm)).interrupted_at, null); assert.equal((await agentNow(tpm)).type_waits, null)
  await take('First note for b436.')
  // interrupted again and held for the same reason as before: the box hears it again. The mod says the next turn ended normally
  await interrupt(tpm); await say(tpm.id, 'Second note for b436.'); await waits('busy')
  await hq.modEvent(tpm.id, { kind: 'turn.complete', turnId: 't2', agentId: null, isAborted: false, durationMs: 900, answer: 'Done.' })
  assert.equal((await agentNow(tpm)).interrupted_at, null); assert.equal((await agentNow(tpm)).type_waits, null)
  await take('Second note for b436.')
  // and an agent that stops while a menu holds its message back has nothing holding anything back
  await interrupt(tpm); await draw(tpm, MENU, 'Do you want to proceed?'); await say(tpm.id, 'Third note for b436.'); await waits('dialog')
  await hq.api(`agents/${tpm.id}/stop`, {}); await waitFor('the TPM to stop', async () => (await agentNow(tpm)).status === 'exited')
  assert.equal((await agentNow(tpm)).type_waits, null)
})

test('Bug 149: an urgent message that finds a half-written line after its Escape goes back in the queue: the mod takes it, or it is typed once the box is empty', async () => {
  const { tpm } = await setup('urgent-draft')
  await takeLaunch(tpm.id); await hq.hook(tpm.id, { hook_event_name: 'Stop', last_assistant_message: 'Ready.' }) // idle: the Escape has no turn to stop
  await draw(tpm, DRAFT_BOX, 'half-typed words')
  const urgent = (body: string) => hq.api(`agents/${tpm.id}/message`, { body, urgent: true })
  const m = (await urgent('Urgent to an idle agent.')).json
  assert.deepEqual((await payloads(tpm.id, 'message.held')).at(-1), { id: m.id, why: 'draft' })
  assert.ok(!pane(tpm).includes('Urgent to an idle agent.'), 'not typed'); assert.equal((await kinds(tpm.id, 'message.typed')).length, 0)
  assert.equal((await agentNow(tpm)).interrupted_at, null) // no turn was stopped: the mod's prompt goes in beside the draft, untouched
  const b = (await hq.modNext(tpm.id)).batch; assert.equal(b.text, 'Urgent to an idle agent.')
  await hq.modEvent(tpm.id, { kind: 'batch_received', id: b.id }); await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: b.text })
  await hq.hook(tpm.id, { hook_event_name: 'Stop', last_assistant_message: 'Done.' })
  // a working agent: the Escape stops its turn (the mod says so while HQ waits), so the message waits for the box to be empty, then is typed
  const sent = urgent('Urgent to a working agent.'); await interrupt(tpm); const m2 = (await sent).json
  assert.deepEqual((await payloads(tpm.id, 'message.held')).at(-1), { id: m2.id, why: 'draft' }); assert.ok((await agentNow(tpm)).interrupted_at)
  assert.deepEqual(await hq.modNext(tpm.id), {}); await waitFor('HQ to hold back (draft)', async () => (await agentNow(tpm)).type_waits === 'draft')
  assert.equal((await msgNow('Urgent to a working agent.')).delivered_at, null); assert.ok(!pane(tpm).includes('Urgent to a working agent.'), 'not typed')
  await hq.screen(tpm.id, styledBox('')); await waitFor('the draft gone', () => !pane(tpm).includes('half-typed words')) // sent or cleared: an empty box
  const waiting = hq.modNext(tpm.id, 9000)
  await typed(tpm); await waitFor('the line in the terminal', () => pane(tpm).includes('Urgent to a working agent.'))
  await waiting
  await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: 'Urgent to a working agent.' }); assert.ok((await msgNow('Urgent to a working agent.')).ack_at)
})

test('Bug 110: a typed line can\'t be taken for a command: a message that starts with / or ! goes in labelled', async () => {
  const { tpm } = await setup('slash')
  await takeLaunch(tpm.id); await draw(tpm, INTERRUPTED, 'Interrupted'); await interrupt(tpm)
  await say(tpm.id, '/clear the old list, please'); assert.deepEqual(await hq.modNext(tpm.id), {})
  const id = await typed(tpm), m = await msgNow('/clear the old list, please')
  // Bug 497: under the batch's count line, a header with its mark, the words quoted
  const head = `HQ message batch ${id}: 1 message, under a header <<${id} 1/1>> written by HQ`, end = `<<${id} 1/1>> [fyi] from the user [msg ${m.id}]: > /clear the old list, please`
  const line = await waitFor('the labelled line in the terminal', () => { const p = pane(tpm).replace(/\n/g, ''), at = p.indexOf(head), to = p.indexOf(end, at)
    return at >= 0 && to > at ? p.slice(at, to + end.length) : null })
  await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: line }); assert.ok((await msgNow('/clear the old list, please')).ack_at)
  await say(tpm.id, '!ls'); await say(tpm.id, 'and a second one') // still interrupted: no Stop yet. The batch starts with the first message's "!"
  assert.deepEqual(await hq.modNext(tpm.id), {})
  const id2 = await typed(tpm, 2)
  const user = '\\[fyi\\] from the user \\[msg [^\\]]+\\]:'
  const both = new RegExp(`HQ message batch ${id2}: 2 messages, .*<<${id2} 1/2>> ${user} > !ls <<${id2} 2/2>> ${user} > and a second one`)
  await waitFor('both messages on one labelled line', () => both.test(pane(tpm).replace(/\n/g, '')))
})

test('Bug 110: an interrupt outlives a backend restart, and a long message is typed whole', async () => {
  const { tpm } = await setup('restart')
  await takeLaunch(tpm.id); await draw(tpm, INTERRUPTED, 'Interrupted'); await interrupt(tpm)
  await hq.restart()
  assert.ok((await agentNow(tpm)).interrupted_at, 'still known after the restart')
  // About 800 characters, typed in four pieces. No longer: the stand-in Claude Code never reads its terminal, which then keeps only its first 1,024 bytes
  const long = `Long note. ${Array.from({ length: 24 }, (_, i) => `Sentence ${i} of the long note 🙂.`).join(' ')} The end.`
  await say(tpm.id, long); assert.deepEqual(await hq.modNext(tpm.id), {})
  await typed(tpm)
  await waitFor('the whole line in the terminal', () => pane(tpm).replace(/\n/g, '').includes(long))
})

test('Bug 110: a batch the mod submitted whose prompt never started is typed the second time; three that never start are given up', async () => {
  const { tpm } = await setup('never-started')
  await takeLaunch(tpm.id); await draw(tpm, INTERRUPTED, 'Interrupted') // HQ never heard of the interrupt (its backend was restarting, say)
  await say(tpm.id, 'Lost after Escape.')
  const b = (await hq.modNext(tpm.id)).batch; assert.match(b.text, /Lost after Escape/)
  await hq.modEvent(tpm.id, { kind: 'batch_received', id: b.id }); await hq.modEvent(tpm.id, { kind: 'batch_submitted', id: b.id }) // and no UserPromptSubmit
  ageBatch(b.id)
  assert.deepEqual(await hq.modNext(tpm.id), {}, 'not handed to the mod again: it would be dropped again')
  const second = await typed(tpm); assert.notEqual(second, b.id)
  assert.deepEqual(await payloads(tpm.id, 'batch.requeued'), [{ id: b.id, why: 'not_acked', launch: false }])
  assert.deepEqual(await payloads(tpm.id, 'agent.interrupted'), [{ why: 'not_acked', batch: b.id }]); assert.ok((await agentNow(tpm)).interrupted_at)
  ageBatch(second); assert.deepEqual(await hq.modNext(tpm.id), {}) // typed, and still no prompt: once more
  const third = await typed(tpm, 2); assert.notEqual(third, second)
  ageBatch(third); assert.deepEqual(await hq.modNext(tpm.id), {}) // the third time HQ stops and says so
  const att = await waitFor('the alert', async () => (await hq.state()).attention.find((a: any) => a.kind === 'delivery_failed' && a.agent_id === tpm.id))
  assert.match(att.detail, /3 times \(it went in but the agent never started on it\)/)
  assert.match(att.detail, /Check its terminal, then send the message again\.$/); assert.doesNotMatch(att.detail, /Urgent/) // typed already: Urgent would be no different
  assert.equal((await msgNow('Lost after Escape.')).delivery_method, 'failed'); assert.equal((await payloads(tpm.id, 'batch.typed')).length, 2)
})

test('Bug 435: an old typed line a person sends after HQ took its batch back delivers its messages, once; they aren\'t typed again', async () => {
  const { tpm } = await setup('b435-old-line')
  await takeLaunch(tpm.id); await draw(tpm, INTERRUPTED, 'Interrupted'); await interrupt(tpm)
  const notSent = async (line: string, n: number): Promise<string> => { // typed, but it stays in the box and no prompt starts
    const id = await typed(tpm, n); await waitFor('the line in the terminal', () => pane(tpm).includes(line))
    await draw(tpm, styledBox(line), line); ageBatch(id) // past the 90 s wait: HQ takes it back...
    assert.deepEqual(await hq.modNext(tpm.id), {}); await waitFor('HQ to hold back (draft)', async () => (await agentNow(tpm)).type_waits === 'draft') // ...and holds the retry
    assert.deepEqual((await payloads(tpm.id, 'batch.requeued')).at(-1), { id, why: 'not_acked', launch: false }); return id
  }
  // the user's own words, typed as they are
  await say(tpm.id, 'Old line of mine.'); assert.deepEqual(await hq.modNext(tpm.id), {}); const first = await notSent('Old line of mine.', 1)
  assert.equal((await msgNow('Old line of mine.')).delivered_at, null, 'back in the queue')
  await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: 'Old line of mine.' }) // the person presses Enter on it
  const m = await msgNow('Old line of mine.'); assert.ok(m.ack_at, 'delivered by the old line'); assert.equal(m.batch_id, first); assert.equal(m.delivery_method, 'tmux')
  await hq.hook(tpm.id, { hook_event_name: 'Stop', last_assistant_message: 'Noted.' }); await draw(tpm, INTERRUPTED, 'Interrupted'); await interrupt(tpm)
  // a labelled line (HQ's notice and a message that starts with "/"): each message it names counts
  await say(tpm.id, '/tidy the list'); assert.deepEqual(await hq.modNext(tpm.id), {})
  const second = await typed(tpm, 2), slash = await msgNow('/tidy the list')
  await draw(tpm, styledBox(`HQ message batch ${second}`), `HQ message batch ${second}`); ageBatch(second)
  assert.deepEqual(await hq.modNext(tpm.id), {}); await waitFor('HQ to hold back (draft)', async () => (await agentNow(tpm)).type_waits === 'draft')
  await say(tpm.id, 'Came in meanwhile.') // not on the old line: it is typed later, on its own
  await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: `HQ message batch ${second}: [fyi] from the user [msg ${slash.id}]: /tidy the list` })
  assert.ok((await msgNow('/tidy the list')).ack_at); assert.equal((await msgNow('Came in meanwhile.')).delivered_at, null)
  await hq.hook(tpm.id, { hook_event_name: 'Stop', last_assistant_message: 'Noted.' }); await draw(tpm, INTERRUPTED, 'Interrupted'); await interrupt(tpm)
  assert.deepEqual(await hq.modNext(tpm.id), {})
  const third = await typed(tpm, 3); await waitFor('the next line in the terminal', () => pane(tpm).includes('Came in meanwhile.'))
  assert.equal((await msgNow('Came in meanwhile.')).batch_id, third, 'on a line of its own')
  assert.equal((await msgNow('Old line of mine.')).batch_id, first); assert.equal((await msgNow('/tidy the list')).batch_id, second)
  assert.equal((await payloads(tpm.id, 'batch.typed')).length, 3, 'each message typed once')
})

test('Bug 435: an old line that carries only part of its batch delivers nothing; its messages are typed again', async () => {
  const { tpm } = await setup('b435-edited')
  await takeLaunch(tpm.id); await draw(tpm, INTERRUPTED, 'Interrupted'); await interrupt(tpm)
  await say(tpm.id, 'First words. Second words.'); assert.deepEqual(await hq.modNext(tpm.id), {}); const id = await typed(tpm)
  await waitFor('the line in the terminal', () => pane(tpm).includes('First words. Second words.'))
  await draw(tpm, styledBox('First words.'), 'First words.'); ageBatch(id) // the person cut the line short
  assert.deepEqual(await hq.modNext(tpm.id), {}); await waitFor('HQ to hold back (draft)', async () => (await agentNow(tpm)).type_waits === 'draft')
  await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: 'First words.' })
  assert.equal((await msgNow('First words. Second words.')).delivered_at, null, 'not delivered: the agent never got all of it')
  await hq.hook(tpm.id, { hook_event_name: 'Stop', last_assistant_message: 'Hm.' }); await draw(tpm, INTERRUPTED, 'Interrupted'); await interrupt(tpm)
  assert.deepEqual(await hq.modNext(tpm.id), {}); await typed(tpm, 2)
})

// ---- Bug 449: a batch HQ gave up on, whose line a person later sends after all ----
const failNotice = async (a: any) => (await hq.state()).attention.find((x: any) => x.kind === 'delivery_failed' && x.agent_id === a.id)
/** The mod takes the agent's next batch and can't submit it. */
async function submitFails(a: any, words: RegExp): Promise<string> {
  const b = (await hq.modNext(a.id)).batch; assert.ok(b, 'a batch'); assert.match(b.text, words)
  await hq.modEvent(a.id, { kind: 'batch_received', id: b.id }); await hq.modEvent(a.id, { kind: 'batch_submit_failed', id: b.id, error: 'boom' }); return b.id
}

test('Bug 449: a typed line HQ gave up on that a person sends after all is delivered, and its "not delivered" notice ends', async () => {
  const { tpm } = await setup('b449-typed')
  await takeLaunch(tpm.id); await draw(tpm, INTERRUPTED, 'Interrupted'); await interrupt(tpm)
  await say(tpm.id, 'Late but read.'); assert.deepEqual(await hq.modNext(tpm.id), {})
  for (let n = 1; n <= 3; n++) { ageBatch(await typed(tpm, n)); assert.deepEqual(await hq.modNext(tpm.id), {}) } // typed three times, no prompt ever starts
  const att = await waitFor('the notice', () => failNotice(tpm)); assert.equal((await msgNow('Late but read.')).delivery_method, 'failed')
  await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: 'Late but read.' }) // the person presses Enter on the line in the box
  const m = await msgNow('Late but read.'); assert.ok(m.ack_at); assert.equal(m.delivery_method, 'tmux', 'delivered, not failed')
  assert.equal(await failNotice(tpm), undefined, 'the notice ended')
  assert.deepEqual((await payloads(tpm.id, 'batch.failed_read')).map((p: any) => p.notice), [att.id])
})

test('Bug 449: an earlier try\'s labelled line, sent after HQ gave up on the last one, delivers the message too', async () => {
  const { tpm } = await setup('b449-label')
  await takeLaunch(tpm.id); await draw(tpm, INTERRUPTED, 'Interrupted'); await interrupt(tpm)
  await say(tpm.id, '/sort the list'); assert.deepEqual(await hq.modNext(tpm.id), {}) // starts with "/": typed labelled, with its batch's id
  const ids: string[] = []
  for (let n = 1; n <= 3; n++) { ids.push(await typed(tpm, n)); ageBatch(ids[n - 1]); assert.deepEqual(await hq.modNext(tpm.id), {}) }
  await waitFor('the notice', () => failNotice(tpm)); const m = await msgNow('/sort the list'); assert.equal(m.batch_id, ids[2])
  await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: `HQ message batch ${ids[0]}: [fyi] from the user [msg ${m.id}]: /sort the list` })
  const now = await msgNow('/sort the list'); assert.ok(now.ack_at); assert.equal(now.delivery_method, 'tmux'); assert.equal(now.batch_id, ids[0])
  assert.equal(await failNotice(tpm), undefined)
})

test('Bug 449: only what the old line carries stops being failed; the notice stays while another batch it stands for is still undelivered', async () => {
  const { tpm } = await setup('b449-two')
  await takeLaunch(tpm.id)
  await say(tpm.id, 'First stubborn note.')
  for (let i = 0; i < 3; i++) await submitFails(tpm, /First stubborn note/)
  const a1 = await failNotice(tpm); assert.match(a1.detail, /3 times/)
  await say(tpm.id, 'Second stubborn note.') // its mod never says it got it: the 3rd failure in 10 minutes, so given up at once
  const b2 = (await hq.modNext(tpm.id)).batch; assert.match(b2.text, /Second stubborn note/); ageBatch(b2.id); assert.deepEqual(await hq.modNext(tpm.id), {})
  const a2 = await failNotice(tpm); assert.notEqual(a2.id, a1.id, 'other words took its place'); assert.match(a2.detail, /the mod never got it/)
  await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: 'Second stubborn note.' }) // the second one reaches the agent after all
  assert.equal((await msgNow('Second stubborn note.')).delivery_method, 'mod')
  assert.equal((await msgNow('First stubborn note.')).delivery_method, 'failed', 'not read: still failed')
  assert.equal((await failNotice(tpm))?.id, a2.id, 'the notice stays: it stands for the first one too')
  await hq.hook(tpm.id, { hook_event_name: 'Stop', last_assistant_message: 'Noted.' })
  await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: 'First stubborn note, then more.' }) // not the whole line: delivers nothing
  assert.equal((await msgNow('First stubborn note.')).delivery_method, 'failed'); assert.equal((await failNotice(tpm))?.id, a2.id)
  await hq.hook(tpm.id, { hook_event_name: 'Stop', last_assistant_message: 'Hm.' })
  await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: 'First stubborn note.' })
  assert.equal((await msgNow('First stubborn note.')).delivery_method, 'mod'); assert.equal(await failNotice(tpm), undefined, 'both read: the notice ended')
})

test('Bug 449: a launch prompt HQ gave up on that starts after all ends its notice', async () => {
  const { tpm } = await setup('b449-launch')
  let launch = ''
  for (let i = 0; i < 3; i++) launch = await submitFails(tpm, /./) // the launch prompt keeps its id
  assert.match((await failNotice(tpm)).detail, /its launch prompt 3 times/)
  const db = hq.db(), { text } = db.prepare('SELECT text FROM batches WHERE id = ?').get(launch) as { text: string }; db.close()
  await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: text })
  assert.equal(await failNotice(tpm), undefined)
})

test('Bug 449: a notice the user closed stands for nothing later; the next one ends with the batch it was raised for', async () => {
  const { tpm } = await setup('b449-closed')
  await takeLaunch(tpm.id)
  await say(tpm.id, 'Never read note.')
  for (let i = 0; i < 3; i++) await submitFails(tpm, /Never read note/)
  await hq.api(`attention/${(await failNotice(tpm)).id}/resolve`, {}) // ✓ Done: hide it
  await say(tpm.id, 'Read later note.'); await submitFails(tpm, /Read later note/)
  assert.ok(await failNotice(tpm), 'a new notice')
  await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt: 'Read later note.' })
  assert.equal(await failNotice(tpm), undefined); assert.equal((await msgNow('Never read note.')).delivery_method, 'failed')
})

test('Bug 146: a message that starts with / or ! goes to the mod labelled, not as the user\'s own prompt; a plain one still does', async () => {
  const { tpm } = await setup('slash-mod')
  await takeLaunch(tpm.id)
  const deliver = async (b: any, prompt: string) => { await hq.modEvent(tpm.id, { kind: 'batch_received', id: b.id }); await hq.hook(tpm.id, { hook_event_name: 'UserPromptSubmit', prompt }) }
  await say(tpm.id, '/average would be a nicer name')
  const b = (await hq.modNext(tpm.id)).batch, m = await msgNow('/average would be a nicer name')
  // `$.prompt.submit` refuses a text that begins with "/" (2.1.322). Not raw, the mod puts "HQ message batch <id>:" in front of it
  assert.equal(b.raw, false); assert.equal(b.asUser, false); assert.ok(b.text.endsWith(`<<${b.id} 1/1>> [fyi] from the user [msg ${m.id}]:\n> /average would be a nicer name`), b.text)
  assert.match(b.text, /^1 message, under a header/) // Bug 497: it starts with the count, never with the user's "/"
  await deliver(b, `HQ message batch ${b.id}:\n${b.text}`); assert.ok((await msgNow('/average would be a nicer name')).ack_at, 'acknowledged by the prompt')
  for (const body of ['  /api/users is slow', '!echo hi']) { // a space in front is no help: the line is trimmed
    await say(tpm.id, body); const x = (await hq.modNext(tpm.id)).batch
    assert.equal(x.raw, false, body)
    assert.match(x.text, /^1 message, .*\n\n<<B-[0-9a-f]+ 1\/1>> \[fyi\] from the user \[msg [^\]]+\]:\n> /s); await deliver(x, `HQ message batch ${x.id}:\n${x.text}`)
  }
  for (const body of ['Rename it to average, please.', '2 more things: …', 'Ünïcode first.']) { // what the rule must not catch
    await say(tpm.id, body); const x = (await hq.modNext(tpm.id)).batch
    assert.equal(x.raw, true, body); assert.equal(x.asUser, true); assert.equal(x.text, body); await deliver(x, body)
    assert.ok((await msgNow(body)).ack_at, body)
  }
})

test('Bug 146: an urgent message that starts with / is typed labelled, so it never runs as a command; a plain one is typed as written', async () => {
  const { tpm } = await setup('slash-urgent')
  await takeLaunch(tpm.id)
  const urgent = (body: string) => hq.api(`agents/${tpm.id}/message`, { body, urgent: true })
  await urgent('/cd /tmp')
  await waitFor('the labelled line in the terminal', () => pane(tpm).includes('[urgent] from the user: /cd /tmp'))
  assert.ok(!pane(tpm).split('\n').some((l) => /^\s*(❯\s*)?\/cd /.test(l)), 'not typed as a command')
  await urgent('!echo hi'); await waitFor('the second labelled line', () => pane(tpm).includes('[urgent] from the user: !echo hi'))
  await urgent('Stop and look\nat this.'); await waitFor('the plain one as written, on one line', () => pane(tpm).includes('Stop and look at this.'))
  assert.ok(!pane(tpm).includes('from the user: Stop and look'), 'a plain one has no label')
})

test('only an answer answers an engineer\'s question; HQ\'s notices come from HQ', async () => {
  const { f, tpm } = await setup('questions')
  assert.equal((await hq.api('settings', { key: 'dm_per_peer_min', value: 0 })).status, 200)
  const t = (await hq.api('tickets', { featureId: f.id, title: 'Shelf', size: 'S', spec: 'A shelf.' })).json
  const eng = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id && a.status === 'working'))
  const started = await waitFor('the started notice', async () => (await hq.state()).messages.find((m: any) => m.to_id === tpm.id && /started on/.test(m.body)))
  assert.equal(started.from_id, 'hq')

  const ask = await hq.mcp(eng.id, 'send_message', { to: 'tpm', reason: 'question', body: 'Wood or metal?' }); assert.equal(ask.isError, false, ask.text)
  assert.equal((await ticketOf(t)).status, 'awaiting_answer')
  // Bug 129: the page is told whom it asked and what, so the box can say so and open it
  const open = async () => (await hq.state()).questions.filter((x: any) => x.ticket_id === t.id)
  assert.deepEqual((await open()).map((x: any) => [x.to_target, x.from_agent_id, x.body]), [[tpm.id, eng.id, 'Wood or metal?']])
  // Bug 406: the TPM is told HQ's notice went to the engineer, and that the question it asked (named, so it isn't taken for another) still needs its answer
  const qid = (await open())[0].message_id
  assert.equal((await hq.mcp(tpm.id, 'update_ticket_spec', { key: t.key, spec: 'A wooden shelf.', user_asked: true })).text, `Updated. HQ has told ${t.key}'s engineer`
    + ` (${eng.id}). HQ's notice tells the engineer what changed. Its question to you ("Wood or metal?", ${qid}) still waits for your answer: send that with`
    + ` send_message (reason "answer", in_reply_to ${qid}).`)
  assert.equal((await ticketOf(t)).status, 'awaiting_answer') // the "spec updated" FYI is not an answer
  assert.equal((await hq.mcp(tpm.id, 'send_message', { to: eng.id, reason: 'fyi', body: 'Thinking about it.' })).isError, false)
  assert.equal((await ticketOf(t)).status, 'awaiting_answer')
  assert.equal((await hq.mcp(tpm.id, 'send_message', { to: eng.id, reason: 'answer', body: 'Wood.' })).isError, false)
  assert.notEqual((await ticketOf(t)).status, 'awaiting_answer')
  assert.deepEqual(await open(), []) // answered: off the page

  await hq.mcp(eng.id, 'send_message', { to: 'tpm', reason: 'question', body: 'Oak or pine?' })
  assert.equal((await ticketOf(t)).status, 'awaiting_answer')
  await say(eng.id, 'Pine.') // The user's reply from HQ's message box answers it
  assert.notEqual((await ticketOf(t)).status, 'awaiting_answer')

  await hq.mcp(eng.id, 'send_message', { to: 'user', reason: 'question', body: 'Two shelves or three?' }) // one for the user (Bug 129)
  assert.deepEqual((await open()).map((x: any) => [x.to_target, x.body]), [['user', 'Two shelves or three?']])
  await hq.api(`agents/${eng.id}/message`, { body: 'Three.', reason: 'answer' }) // what the question's box sends
  assert.notEqual((await ticketOf(t)).status, 'awaiting_answer'); assert.deepEqual(await open(), [])
  await hq.api('settings', { key: 'dm_per_peer_min', value: 5 })
})

test('Bug 157: a ticket that asks again while it waits goes back to what it was doing once its last question is answered', async (ctx) => {
  const { f, tpm } = await setup('second-question')
  assert.equal((await hq.api('settings', { key: 'dm_per_peer_min', value: 0 })).status, 200) // the TPM answers several times
  const t = (await hq.api('tickets', { featureId: f.id, title: 'Shed', size: 'S', spec: 'A shed.' })).json
  const eng = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id && a.status === 'working'))
  ctx.after(async () => { // its slot is for the tests below, pass or fail
    await hq.api('settings', { key: 'dm_per_peer_min', value: 5 }); await hq.api(`agents/${eng.id}/stop`, {})
    await waitFor('the engineer to stop', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id).status === 'exited')
  })
  const resolving = () => sql("UPDATE tickets SET status = 'resolving', prior_status = NULL, fixing = 'tests' WHERE id = ?", t.id) // as a send-back leaves it
  const ask = async (to: string, body: string) => assert.equal((await hq.mcp(eng.id, 'send_message', { to, reason: 'question', body })).isError, false)
  const open = async () => (await hq.state()).questions.filter((x: any) => x.ticket_id === t.id && !x.answered_at)
  const now = async () => { const x = await ticketOf(t); return [x.status, x.prior_status] }
  resolving()

  await ask('tpm', 'Red or blue?'); await ask('user', 'One door or two?') // the TPM and the user in one turn
  assert.deepEqual(await now(), ['awaiting_answer', 'resolving'], 'the second question keeps what it was doing before the first')
  const toTpm = (await open()).find((x: any) => x.body === 'Red or blue?')
  assert.equal((await hq.mcp(tpm.id, 'send_message', { to: eng.id, reason: 'answer', body: 'Red.', in_reply_to: toTpm.message_id })).isError, false)
  assert.deepEqual(await now(), ['awaiting_answer', 'resolving'], 'still waiting on the user')
  assert.deepEqual((await open()).map((x: any) => x.body), ['One door or two?'])
  await hq.api(`agents/${eng.id}/message`, { body: 'Two.', reason: 'answer' }) // what the question's box sends
  assert.deepEqual(await now(), ['resolving', null], 'back to fixing once both are answered'); assert.deepEqual(await open(), [])

  await ask('tpm', 'Wood or metal?'); await ask('tpm', 'Flat roof?') // two for the TPM: one answer that names neither answers both
  assert.deepEqual(await now(), ['awaiting_answer', 'resolving'])
  assert.equal((await hq.mcp(tpm.id, 'send_message', { to: eng.id, reason: 'answer', body: 'Wood, and yes.' })).isError, false)
  assert.deepEqual(await now(), ['resolving', null]); assert.deepEqual(await open(), [])

  await ask('user', 'Window?'); await ask('tpm', 'Paint it?') // the user's reply answers what it asked the user; the TPM's is still open
  await say(eng.id, 'No window.')
  assert.deepEqual(await now(), ['awaiting_answer', 'resolving']); assert.deepEqual((await open()).map((x: any) => x.body), ['Paint it?'])
  // The ticket moved on without that answer (its engineer opened the PR anyway) and was sent back: a new question starts a new wait
  sql("UPDATE tickets SET status = 'pr_open' WHERE id = ?", t.id); resolving()
  await ask('tpm', 'Lock on the door?')
  assert.deepEqual((await open()).map((x: any) => x.body), ['Lock on the door?'], 'the question left open earlier is not waited on')
  assert.equal((await hq.mcp(tpm.id, 'send_message', { to: eng.id, reason: 'answer', body: 'Yes.' })).isError, false)
  assert.deepEqual(await now(), ['resolving', null])
})

test('a blocker always reaches the TPM; one the hourly cap refuses goes to the user', async () => {
  const { f } = await setup('blocker-limit')
  const t = (await hq.api('tickets', { featureId: f.id, title: 'Tests', size: 'S', spec: 'Run them.' })).json
  const eng = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id && a.status === 'working'))
  const send = (reason: string, body: string) => hq.mcp(eng.id, 'send_message', { to: 'tpm', reason, body })
  const refused = async () => (await hq.state()).attention.filter((a: any) => a.kind === 'dm_refused' && !a.resolved_at)
  assert.equal((await send('fyi', 'Code written.')).isError, false)
  const chatter = await send('fyi', 'Still going.') // the per-recipient window holds back chatter, quietly
  assert.equal(chatter.isError, true); assert.match(chatter.text, /one per 5 min/); assert.equal((await refused()).length, 0)
  assert.equal((await send('blocker', "Can't install pytest.")).isError, false, 'a blocker gets through the window')
  assert.equal((await send('question', 'May I use the main venv?')).isError, false, 'so does a question')
  await hq.api('settings', { key: 'dm_per_hour', value: 3 })
  const capped = await send('blocker', 'Still blocked.')
  assert.equal(capped.isError, true); assert.match(capped.text, /showed this blocker to the user/)
  const [a] = await refused(); assert.equal(a.agent_id, eng.id); assert.equal(a.ticket_id, t.id); assert.match(a.detail, /blocker to .*: Still blocked\./)
  await hq.api('settings', { key: 'dm_per_hour', value: 6 }); await hq.api(`agents/${eng.id}/stop`, {}) // frees its slot
})

test('Bug 86: the TPM\'s chat with the user doesn\'t use up its DM limits, and it can always pass on what the user said', async () => {
  const { f, tpm } = await setup('relay-user')
  await takeLaunch(tpm.id)
  const t = (await hq.api('tickets', { featureId: f.id, title: 'Shelf', size: 'S', spec: 'A shelf.' })).json
  const eng = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id && a.status === 'working'))
  for (let i = 0; i < 6; i++) await hq.hook(tpm.id, { hook_event_name: 'Stop', last_assistant_message: `Here is answer ${i}.` }) // six replies
  const tell = (body: string) => hq.mcp(tpm.id, 'send_message', { to: eng.id, reason: 'fyi', body })
  try {
    assert.equal((await tell('The user wants a shelf.')).isError, false, 'passes on the request (the user\'s first message), not counted')
    assert.equal((await tell('Use oak.')).isError, false, 'six chat replies are not six DMs')
    const chatter = await tell('Also, sand it.')
    assert.equal(chatter.isError, true); assert.match(chatter.text, /one per 5 min/); assert.match(chatter.text, /nothing will remind you/)
    await say(tpm.id, 'HQ is back, please carry on.')
    assert.equal((await tell('The user says: carry on.')).isError, false, 'what the user just said gets through the window')
  } finally { await hq.api(`agents/${eng.id}/stop`, {}) } // frees its slot
})

test('engineers have no respond_to_issues tool', async () => {
  const { f } = await setup('no-respond')
  const t = (await hq.api('tickets', { featureId: f.id, title: 'Jar', size: 'S', spec: 'A jar.' })).json
  const eng = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id && a.status === 'working'))
  const r = await hq.mcp(eng.id, 'respond_to_issues', { responses: [] }).catch((e) => ({ text: String(e), isError: true }))
  assert.equal(r.isError, true); assert.match(r.text, /not found/i)
})

test('a stopped agent\'s token stops working; /clear keeps a session alive; a lost engineer frees its slot', async () => {
  const { f, tpm } = await setup('lifecycle')
  await hq.api('settings', { key: 'concurrency_cap', value: 10 })
  await hq.hook(tpm.id, { hook_event_name: 'SessionEnd', reason: 'clear' })
  assert.equal((await hq.state()).agents.find((a: any) => a.id === tpm.id).status, 'working')
  assert.equal((await hq.hook(tpm.id, { hook_event_name: 'SessionStart', source: 'clear' })).error, undefined)

  const t1 = (await hq.api('tickets', { featureId: f.id, title: 'Lid', size: 'S', spec: 'A lid.' })).json
  const e1 = (await hq.api(`tickets/${t1.id}/launch`, {})).json
  await waitFor('engineer 1', async () => (await hq.state()).agents.find((a: any) => a.id === e1.id && a.status === 'working'))
  const worker = (id: string) => /export HQ_WORKER='(\d+)'/.exec(fs.readFileSync(path.join(hq.hqHome, 'agents', id, 'launch.sh'), 'utf8'))?.[1]
  const port = (id: string) => /export PORT='(\d+)'/.exec(fs.readFileSync(path.join(hq.hqHome, 'agents', id, 'launch.sh'), 'utf8'))?.[1]
  const w1 = worker(e1.id); assert.ok(w1)
  const w = slotWindow(hq.ports.ui), p1 = Number(port(e1.id)) // Bug 259: from this HQ's own window, not 3100+10n on every HQ
  assert.ok(p1 >= w[0] && p1 + 9 <= w[1] && (p1 - w[0]) % 10 === 0, `${p1} in ${w}`)
  const prompt = fs.readFileSync(path.join(hq.hqHome, 'agents', e1.id, 'prompt.md'), 'utf8')
  assert.match(prompt, new RegExp(`Your ports for this ticket: ${p1}–${p1 + 9}`)) // and it's told so
  assert.match(fs.readFileSync(path.join(hq.hqHome, 'agents', e1.id, 'launch.sh'), 'utf8'), new RegExp(`export HQ_PORT_BASE='${p1}'`))
  const tok = hq.agentToken(e1.id)
  hq.tmux('kill-session', '-t', `hq-${e1.id}`) // the engineer's process dies without a SessionEnd
  await hq.restart() // recoverAgents finds it gone
  assert.equal((await hq.state()).agents.find((a: any) => a.id === e1.id).status, 'exited')
  const hook = await fetch(`http://127.0.0.1:${hq.ports.hooks}/hooks`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hq-token': tok },
    body: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} }) })
  assert.equal(hook.status, 403)
  assert.equal((await hq.state()).agents.find((a: any) => a.id === e1.id).status, 'exited') // the late hook didn't bring it back
  assert.equal(fs.existsSync(path.join(hq.hqHome, 'agents', e1.id, 'token')), false)
  assert.equal(fs.existsSync(path.join(hq.hqHome, 'agents', e1.id, 'hook-header')), false) // Bug 87: the SessionStart hook's copy goes too

  const t2 = (await hq.api('tickets', { featureId: f.id, title: 'Cap', size: 'S', spec: 'A cap.' })).json
  const e2 = (await hq.api(`tickets/${t2.id}/launch`, {})).json
  await waitFor('engineer 2', async () => (await hq.state()).agents.find((a: any) => a.id === e2.id && a.status === 'working'))
  assert.equal(worker(e2.id), w1) // the lost engineer's slot was free again
  const tok2 = hq.agentToken(e2.id)
  await hq.api(`agents/${e2.id}/stop`, {})
  const mcp = await fetch(`http://127.0.0.1:${hq.ports.mcp}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${tok2}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' })
  assert.equal(mcp.status, 401)
})

test('Bug 33: the TPM can retitle a ticket after a change of mind; the engineer is told', async () => {
  const { f, tpm } = await setup('retitle')
  const t = (await hq.api('tickets', { featureId: f.id, title: 'Reports tab', size: 'S', spec: 'A new tab.' })).json
  const r = await hq.mcp(tpm.id, 'update_ticket_spec', { key: t.key, title: 'Totals line on the Home page', spec: 'A line on the Home page.' })
  assert.equal(r.isError, false, r.text)
  assert.deepEqual([(await ticketOf(t)).title, (await ticketOf(t)).spec], ['Totals line on the Home page', 'A line on the Home page.'])
  assert.equal((await hq.mcp(tpm.id, 'update_ticket_spec', { key: t.key, title: 'Only the title' })).isError, false)
  assert.equal((await ticketOf(t)).spec, 'A line on the Home page.') // a title alone keeps the spec
  assert.match((await hq.mcp(tpm.id, 'update_ticket_spec', { key: t.key })).text, /give a new spec, a new title, new criteria, or any of them together/)
  const eng = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id && a.status === 'working'))
  await hq.mcp(tpm.id, 'update_ticket_spec', { key: t.key, title: 'Totals line', user_asked: true })
  await waitFor('the engineer to be told', async () => (await hq.state()).messages.find((m: any) => m.to_id === eng.id && /^HQ: the TPM updated .*title \(now "Totals line"\)\./.test(m.body)))
})

test('Bug 125: with auto off, the TPM changes a started ticket only when the user asked; a queued one, as before', async () => {
  const { f, tpm } = await setup('scope')
  const spec = (t: any, a: Record<string, unknown>) => hq.mcp(tpm.id, 'update_ticket_spec', { key: t.key, ...a })
  const told = async (to: string) => (await hq.state()).messages.filter((m: any) => m.to_id === to && /^HQ: the TPM updated/.test(m.body))
  const t = (await hq.api('tickets', { featureId: f.id, title: 'Shelf', size: 'S', spec: 'A shelf.' })).json
  assert.equal((await spec(t, { spec: 'A pine shelf.' })).isError, false) // not started: still the TPM's split to shape
  const eng = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id && a.status === 'working'))
  // The engineer found something outside its ticket; the TPM widens it on its own: refused, nothing changes, nobody is told
  const wide = await spec(t, { spec: 'A pine shelf, and fix the wobbly table too.', title: 'Shelf plus a fix for the table' })
  assert.equal(wide.isError, true); assert.match(wide.text, /^Auto mode is off, so the user decides what .+ covers now that it has started\. .*call ask_user first/)
  assert.match(wide.text, /Nothing was changed\.$/)
  assert.deepEqual([(await ticketOf(t)).title, (await ticketOf(t)).spec], ['Shelf', 'A pine shelf.']); assert.equal((await told(eng.id)).length, 0)
  // ask_user is still open to it in manual mode, and shows as Your turn
  const ask = await hq.mcp(tpm.id, 'ask_user', { question: 'The engineer found the table wobbles. Fix it too?', choices: ['Fix it in its own ticket (suggested)', 'Fix it in this ticket'] })
  assert.equal(ask.isError, false, ask.text); assert.ok((await hq.state()).asks.find((a: any) => /table wobbles/.test(a.question) && !a.answered_at))
  // The user chose; the TPM passes it on with user_asked, and the engineer is told
  assert.equal((await spec(t, { spec: 'A pine shelf.', user_asked: 'false' })).isError, true)
  const ok = await spec(t, { spec: 'A pine shelf, and fix the wobbly table too.', user_asked: true }); assert.equal(ok.isError, false, ok.text)
  assert.equal((await ticketOf(t)).spec, 'A pine shelf, and fix the wobbly table too.')
  await waitFor('the engineer to be told', async () => (await told(eng.id)).length === 1)
  // A TPM started before user_asked existed has no schema for it and sends the string "true"
  const old = await spec(t, { title: 'Pine shelf', user_asked: 'true' }); assert.equal(old.isError, false, old.text); assert.equal((await ticketOf(t)).title, 'Pine shelf')
})

test('Bug 168: the spec or title a ticket already has, given again, changes nothing and tells nobody', async () => {
  const { f, tpm } = await setup('same-spec')
  const spec = (t: any, a: Record<string, string>) => hq.mcp(tpm.id, 'update_ticket_spec', { key: t.key, ...a, user_asked: true })
  const told = async (to: string) => (await hq.state()).messages.filter((m: any) => m.to_id === to && m.from_id === 'hq' && /^HQ: the TPM updated/.test(m.body))
  const t = (await hq.api('tickets', { featureId: f.id, title: 'Shelf', size: 'S', spec: 'A shelf.' })).json
  const same = `${t.key} already says that: nothing changed.`
  assert.equal((await spec(t, { spec: 'A shelf.' })).text, same) // nobody on it yet: nothing waits for the next engineer either
  const eng = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id && a.status === 'working'))
  for (const a of [{ spec: 'A shelf.' }, { spec: 'A shelf.\n' }, { title: 'Shelf' }, { title: ' Shelf ', spec: 'A shelf.' }] as Record<string, string>[]) {
    const r = await spec(t, a); assert.equal(r.isError, false, r.text); assert.equal(r.text, same, JSON.stringify(a))
  }
  assert.deepEqual([(await ticketOf(t)).title, (await ticketOf(t)).spec], ['Shelf', 'A shelf.'])
  // Only what is new is news: the same spec with a new title tells the engineer about the title alone
  assert.equal((await spec(t, { spec: 'A shelf.', title: 'Pine shelf' })).text, `Updated. HQ has told ${t.key}'s engineer (${eng.id}).${NO_REPEAT}`)
  const one = await waitFor('the engineer to be told', async () => { const m = await told(eng.id); return m.length ? m : null })
  assert.deepEqual(one.map((m: any) => m.body), [`HQ: the TPM updated ${t.key}'s title (now "Pine shelf"). Call get_ticket to read it.`])
  assert.equal((await spec(t, { spec: 'A pine shelf.', title: 'Pine shelf' })).text, `Updated. HQ has told ${t.key}'s engineer (${eng.id}).${NO_REPEAT}`)
  await waitFor('the spec notice', async () => (await told(eng.id)).some((m: any) => m.body === `HQ: the TPM updated ${t.key}'s spec. Call get_ticket to read it.`))
  assert.equal((await told(eng.id)).length, 2) // and nothing for the unchanged parts
})

test('Bug 370: a change of mind reaches a working engineer at its next step, also right after its plan is approved, not when its turn ends', async () => {
  // Bug 371's re-plan after a spec change (PR #350) is its own test (e2e/replan.test.ts): here only how the notice gets in
  assert.equal((await hq.api('settings', { key: 'replan_on_change', value: 'off' })).status, 200)
  try {
  const { f, tpm } = await setup('b370x')
  const t = (await hq.api('tickets', { featureId: f.id, title: 'Search box', size: 'S', spec: 'A search box.' })).json
  const eng = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id && a.status === 'working'))
  await takeLaunch(eng.id) // its one long turn: plan, then build
  const change = async (spec: string) => { // Bug 371 adds its re-plan words with auto off
    const r = await hq.mcp(tpm.id, 'update_ticket_spec', { key: t.key, spec, user_asked: true }); assert.match(r.text, /^Updated\./)
  }
  const notices = async () => (await hq.state()).messages.filter((m: any) => m.to_id === eng.id && m.from_id === 'hq' && /^HQ: the TPM updated/.test(m.body))
  const step = (ev: string, extra: Record<string, unknown> = {}) => hq.hook(eng.id, { hook_event_name: ev, tool_name: 'Read', tool_input: { file_path: 'a.ts' }, ...extra })
  const carried = (r: any): string => r?.hookSpecificOutput?.additionalContext ?? ''
  const notice = `HQ: the TPM updated ${t.key}'s spec. Call get_ticket to read it.`

  // It is looking around before its plan: the change goes in with its next step, and the mod (which waits for the turn to end) is handed none of it
  await change('A search box that also finds tags.')
  assert.deepEqual(await hq.modNext(eng.id), {})
  const sub = await step('PostToolUse', { agent_id: 'helper-1' }); assert.equal(carried(sub), '', "a helper's step is not its own")
  const gone = await step('PostToolUseFailure', { error: 'Interrupted', is_interrupt: true }); assert.equal(carried(gone), '', 'an interrupted step carries nothing')
  const first = await step('PostToolUse')
  assert.match(carried(first), /^HQ: this message came in while you work\. Read it now, before your next step:\n\n1 message, .*\n\n<<N-[0-9a-f]+ 1\/1>> \[spec_change\] from HQ \[msg [\w-]+\]:\n> /s)
  assert.ok(carried(first).endsWith(notice), carried(first))
  const [n1] = await notices(); assert.deepEqual([n1.reason, n1.delivery_method, !!n1.ack_at], ['spec_change', 'hook', true]) // ✓ read on the page
  assert.equal(carried(await step('PostToolUse')), '', 'once')

  // Its plan waits for review, the user changes their mind and sends the plan back: no step comes after a send-back, so the answer carries it
  const open = (not = '') => waitFor('the open review', async () => (await hq.state()).reviews.find((r: any) => r.ticket_id === t.id && r.status === 'open' && r.id !== not))
  const held1 = hq.hook(eng.id, exitPlanMode('Plan: a search box'))
  const r1 = await open()
  await change('A search box that finds tags, for real.')
  assert.deepEqual(await hq.modNext(eng.id), {})
  assert.equal((await hq.api(`reviews/${r1.id}/answer`, { verdict: 'revise', by: 'user', message: 'b370x: smaller, please.' })).json.ok, true)
  const back = (await held1).hookSpecificOutput.decision
  assert.equal(back.behavior, 'deny'); assert.match(back.message, /^b370x: smaller, please\.\n\nHQ: this message came in while you work\./); assert.ok(back.message.endsWith(notice))

  // Its next plan waits for review and the user changes their mind: the approval's step (PostToolUse of ExitPlanMode) carries it, before it builds
  const hold = hq.hook(eng.id, exitPlanMode('Plan: a search box that finds tags'))
  const review = await open(r1.id)
  await change('A search box that finds tags and titles.')
  assert.deepEqual(await hq.modNext(eng.id), {})
  assert.equal((await hq.api(`reviews/${review.id}/answer`, { verdict: 'approve', by: 'user' })).json.ok, true)
  assert.equal((await hold).hookSpecificOutput.decision.behavior, 'allow')
  assert.deepEqual(await hq.modNext(eng.id), {}, 'building now: still not the mod')
  const approved = await hq.hook(eng.id, { hook_event_name: 'PostToolUse', tool_name: 'ExitPlanMode', tool_input: {}, tool_response: { plan: 'x' } })
  assert.ok(carried(approved).endsWith(notice), JSON.stringify(approved))
  assert.equal((await hq.state()).attention.filter((a: any) => a.kind === 'user_override' && a.agent_id === eng.id).length, 0) // HQ's approval, as before

  // A failed step carries it too. What isn't a change of the spec (a note from the TPM) still waits for the mod, as before
  await change('A search box that finds tags, titles and notes.')
  assert.equal((await hq.mcp(tpm.id, 'send_message', { to: eng.id, reason: 'fyi', body: 'b370x: no rush.' })).isError, false)
  const fyi = (await hq.modNext(eng.id)).batch; assert.match(fyi.text, /b370x: no rush/); assert.doesNotMatch(fyi.text, /updated/)
  await hq.modEvent(eng.id, { kind: 'batch_received', id: fyi.id })
  const failed = await step('PostToolUseFailure', { error: 'Exit code 1', is_interrupt: false }); assert.ok(carried(failed).endsWith(notice))
  assert.doesNotMatch(carried(failed), /no rush/)

  // HQ restarts while a change waits for its step: it still waits for that step (HQ reads the turn from its log), not for the turn's end
  await change('A search box that finds tags, titles, notes and dates.')
  await hq.restart()
  assert.deepEqual(await hq.modNext(eng.id), {})
  assert.ok(carried(await step('PostToolUse')).endsWith(notice), 'after the restart')

  // Its turn ends with a change still unread: the mod gets it at once, as before (the Stop hands nothing over while the mod is alive)
  await hq.modEvent(eng.id, { kind: 'batch_submitted', id: fyi.id }); await hq.hook(eng.id, { hook_event_name: 'UserPromptSubmit', prompt: `HQ message batch ${fyi.id}:` })
  await change('A search box that finds everything.')
  await hq.hook(eng.id, { hook_event_name: 'Stop', last_assistant_message: 'Done for now.' })
  const after = await waitFor('the mod to get it', async () => (await hq.modNext(eng.id)).batch); assert.match(after.text, /\[spec_change\] from HQ/)
  assert.equal((await notices()).length, 6)
  const lines = (await hq.api(`agents/${eng.id}/events`)).json
  assert.equal(JSON.stringify(lines).match(/Got a message while it worked, with its last step: HQ: the TPM updated/g)?.length, 5, 'its Events say when it read each')
  } finally { await hq.api('settings', { key: 'replan_on_change', value: 'on' }) }
})

test('Bug 102: a spec change while a ticket has no engineer waits for the next one, and the TPM hears so', async () => {
  const { f, tpm } = await setup('spec-gone')
  const spec = (t: any, a: Record<string, string>) => hq.mcp(tpm.id, 'update_ticket_spec', { key: t.key, ...a, user_asked: true })
  const msgs = async (to: string) => (await hq.state()).messages.filter((m: any) => m.to_id === to && m.from_id === 'hq' && /^HQ: the TPM updated/.test(m.body))
  const t = (await hq.api('tickets', { featureId: f.id, title: 'Shelf', size: 'S', spec: 'A shelf.' })).json
  assert.equal((await spec(t, { spec: 'A pine shelf.' })).text, `Updated. Nobody has started on ${t.key} yet; its engineer gets the new spec when it starts.`)
  assert.equal((await hq.state()).messages.filter((m: any) => m.feature_id === f.id && m.from_id === 'hq' && /^HQ: the TPM updated/.test(m.body)).length, 0)
  const eng = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id && a.status === 'working'))
  assert.match(fs.readFileSync(path.join(hq.hqHome, 'agents', eng.id, 'prompt.md'), 'utf8'), /## Spec\nA pine shelf\./)
  assert.equal((await spec(t, { spec: 'An oak shelf.' })).text, `Updated. HQ has told ${t.key}'s engineer (${eng.id}).${NO_REPEAT}`) // the engineer on it now is told, as before
  const oak = await msgs(eng.id); assert.equal(oak.length, 1)
  await hq.mcp(eng.id, 'read_inbox') // it has read that one
  await hq.api(`agents/${eng.id}/stop`, {})
  await waitFor('the engineer to stop', async () => (await hq.state()).agents.find((a: any) => a.id === eng.id).status === 'exited')
  const gone = `Updated. ${t.key}'s engineer (${eng.id}) has stopped, so nobody has read this yet: HQ tells the next engineer that starts on ${t.key}.${NO_REPEAT}`
  assert.equal((await spec(t, { spec: 'A walnut shelf.' })).text, gone)
  assert.equal((await spec(t, { title: 'Walnut shelf' })).text, gone)
  const waiting = (await msgs(eng.id)).filter((m: any) => !m.delivered_at); assert.equal(waiting.length, 2)
  // Resume: the engineer that takes over starts from the spec as it is now and gets both notices.
  const r = await hq.api(`tickets/${t.id}/resume`, {}); assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.match(fs.readFileSync(path.join(hq.hqHome, 'agents', r.json.id, 'prompt.md'), 'utf8'), /A walnut shelf\./)
  assert.deepEqual((await msgs(r.json.id)).map((m: any) => m.id).sort(), waiting.map((m: any) => m.id).sort())
  assert.equal((await msgs(eng.id)).filter((m: any) => !m.delivered_at).length, 0, 'nothing left for the engineer that has gone')
  assert.equal((await spec(t, { spec: 'A cherry shelf.' })).text, `Updated. HQ has told ${t.key}'s engineer (${r.json.id}).${NO_REPEAT}`) // the one on it now is told at once
  assert.equal((await msgs(r.json.id)).length, 3)
})

test('Bug 102: a relaunch over an engineer that left a question open gets its unread messages, and an answer leaves the new plan alone', async () => {
  const { f, tpm } = await setup('relaunch-question')
  const t = (await hq.api('tickets', { featureId: f.id, title: 'Rack', size: 'S', spec: 'A rack.' })).json
  const e1 = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === e1.id && a.status === 'working'))
  assert.equal((await hq.mcp(e1.id, 'send_message', { to: 'tpm', reason: 'question', body: 'Steel or wood?' })).isError, false)
  assert.equal((await ticketOf(t)).status, 'awaiting_answer')
  await hq.api(`agents/${e1.id}/stop`, {})
  await waitFor('the engineer to stop', async () => (await hq.state()).agents.find((a: any) => a.id === e1.id).status === 'exited')
  await hq.mcp(tpm.id, 'update_ticket_spec', { key: t.key, spec: 'A steel rack.', user_asked: true })
  const e2 = (await hq.api(`tickets/${t.id}/launch`, {})).json; assert.ok(e2.id, JSON.stringify(e2))
  await waitFor('the new engineer', async () => (await hq.state()).agents.find((a: any) => a.id === e2.id && a.status === 'working'))
  assert.equal((await ticketOf(t)).status, 'planning')
  const left = (await hq.state()).messages.filter((m: any) => m.to_id === e1.id && !m.delivered_at); assert.equal(left.length, 0)
  assert.ok((await hq.state()).messages.some((m: any) => m.to_id === e2.id && m.from_id === 'hq' && /^HQ: the TPM updated/.test(m.body)))
  assert.equal((await hq.mcp(tpm.id, 'send_message', { to: e1.id, reason: 'answer', body: 'Steel.' })).isError, false)
  assert.equal((await ticketOf(t)).status, 'planning') // the old question's answer doesn't move the new engineer's ticket
})

test("Bug 174: a message to a stopped engineer goes to its ticket's next one; with no session to come it is refused", async () => {
  const { f, tpm } = await setup('stopped-message')
  const t = (await hq.api('tickets', { featureId: f.id, title: 'Bench', size: 'S', spec: 'A bench.' })).json
  const status = async (id: string) => (await hq.state()).agents.find((a: any) => a.id === id).status
  const stopped = async (id: string) => { await hq.api(`agents/${id}/stop`, {}); await waitFor(`${id} to stop`, async () => (await status(id)) === 'exited') }
  const e1 = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await hq.state()).agents.find((a: any) => a.id === e1.id && a.status === 'working'))
  await stopped(e1.id)
  const sent = await say(e1.id, 'Use pine.'); assert.equal(sent.status, 200, JSON.stringify(sent.json)) // its ticket's next engineer reads it
  const e2 = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the new engineer', async () => (await hq.state()).agents.find((a: any) => a.id === e2.id && a.status === 'working'))
  assert.equal((await hq.state()).messages.find((m: any) => m.id === sent.json.id).to_id, e2.id)
  const late = await say(e1.id, 'And oil it.'); assert.equal(late.status, 409) // e2 has its place now: nothing would move it on
  assert.match(late.json.error, new RegExp(`has stopped, so a message can't reach it\\. A newer engineer has taken over ${t.key}`))
  assert.equal((await say(e2.id, 'Oil it.')).status, 200) // the running one, as before
  await hq.api(`tickets/${t.id}/cancel`, {}); if ((await status(e2.id)) !== 'exited') await stopped(e2.id)
  const done = await say(e2.id, 'Never mind.'); assert.equal(done.status, 409); assert.match(done.json.error, new RegExp(`${t.key} is cancelled`))
  await stopped(tpm.id)
  assert.equal((await say(tpm.id, 'Next time, smaller tickets.')).status, 200) // the project's next TPM reads it
  assert.ok(!(await hq.state()).messages.some((m: any) => m.body === 'And oil it.'), 'a refused message is not kept')
})
