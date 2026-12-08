// Bug 579: a message to the whole team reaches every teammate, each once. It was one row in `messages`, and handing it to the first agent that
// asked set its delivered_at, so no other teammate ever got it. Now each teammate has a copy of its own (delivery.ts sendMessage), which goes
// through the delivery rules on its own: its own batch, ack, retry, typing after an interrupt, and the hand-over to a session that takes over.
// The tests act as the agents and their mods.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startHq, waitFor, type Hq } from './harness.ts'

let hq: Hq
before(async () => { hq = await startHq(); await hq.api('settings', { key: 'concurrency_cap', value: 20 }) })
after(async () => { await hq?.stop() })

const agentNow = async (id: string) => (await hq.state()).agents.find((a: any) => a.id === id)
/** Hands out and acks whatever is waiting for the agent, till nothing is; returns the batches' texts. */
async function drain(agentId: string): Promise<string[]> {
  const texts: string[] = []
  for (let b = (await hq.modNext(agentId)).batch; b; b = (await hq.modNext(agentId)).batch) {
    texts.push(b.text); await hq.modEvent(agentId, { kind: 'batch_received', id: b.id })
    await hq.hook(agentId, { hook_event_name: 'UserPromptSubmit', prompt: b.raw ? b.text : `HQ message batch ${b.id}` })
  }
  return texts
}
/** A project with its TPM and `n` engineers on one feature, each with its launch prompt taken and nothing else waiting. */
async function team(name: string, n: number): Promise<{ tpm: any; f: any; engs: any[]; tickets: any[] }> {
  const repo = (await hq.api('repos', { path: hq.repo(name) })).json
  const f = (await hq.api('features', { repoId: repo.id, title: name, request: `Build ${name}` })).json
  const tpm = await waitFor('the TPM', async () => (await hq.state()).agents.find((a: any) => a.id === f.tpm_agent_id && a.status === 'working'))
  const engs: any[] = [], tickets: any[] = []
  for (let i = 1; i <= n; i++) {
    const t = (await hq.api('tickets', { featureId: f.id, title: `Part ${i}`, size: 'S', spec: `Part ${i}.` })).json
    const e = (await hq.api(`tickets/${t.id}/launch`, {})).json
    await waitFor('the engineer', async () => (await agentNow(e.id))?.status === 'working')
    engs.push(e); tickets.push(t)
  }
  for (const a of [tpm, ...engs]) await drain(a.id) // launch prompts, HQ's "started on" notices
  return { tpm, f, engs, tickets }
}
const toTeam = async (from: any, body: string) => {
  const r = await hq.mcp(from.id, 'send_message', { to: 'team', reason: 'fyi', body }); assert.equal(r.isError, false, JSON.stringify(r)); return r
}
const said = (texts: string[], body: string) => texts.filter((t) => t.includes(body)).length

test('Bug 579: an engineer\'s team message reaches the TPM and the other engineer, each once, and not its sender', async () => {
  const { tpm, engs: [a, b] } = await team('b579a', 2)
  await toTeam(a, 'B579 shelf is half done.')
  for (const x of [tpm, b]) assert.equal(said(await drain(x.id), 'B579 shelf is half done.'), 1, `${x.id} gets it once`)
  assert.equal(said(await drain(a.id), 'B579 shelf is half done.'), 0, 'not its sender')
  for (const x of [tpm, b]) assert.deepEqual(await drain(x.id), [], `${x.id}: nothing again`)
})

test('Bug 579: the TPM\'s team message reaches every engineer once', async () => {
  const { tpm, engs } = await team('b579b', 3)
  await toTeam(tpm, 'B579 use blue buttons.')
  for (const e of engs) assert.equal(said(await drain(e.id), 'B579 use blue buttons.'), 1, `${e.id} gets it once`)
  assert.equal(said(await drain(tpm.id), 'B579 use blue buttons.'), 0)
})

test('Bug 579: the reply names who it reached; a TPM with no engineer running is told nobody would read it, and nothing is sent', async () => {
  const { tpm, engs: [a, b] } = await team('b579c', 2)
  const r = await toTeam(a, 'B579 names.'); assert.match(r.text, /^Sent \(msg-\w+\) to the team \(TPM b579c, eng T-02\)\./)
  const solo = await team('b579d', 0)
  const none = await hq.mcp(solo.tpm.id, 'send_message', { to: 'team', reason: 'fyi', body: 'B579 nobody.' })
  assert.equal(none.isError, true); assert.match(none.text, /Nobody else is on your team right now.*Nothing was sent\. No engineer is running/)
  assert.equal((await hq.state()).messages.filter((m: any) => m.body === 'B579 nobody.').length, 0)
  // the Messages list shows the team message once (the team row); each teammate has its copy
  const rows = (await hq.state()).messages.filter((m: any) => m.body === 'B579 names.')
  assert.deepEqual(rows.filter((m: any) => !m.team_of).map((m: any) => [m.to_id, m.delivery_method]), [[null, 'team']])
  assert.deepEqual(rows.filter((m: any) => m.team_of).map((m: any) => m.to_id).sort(), [tpm.id, b.id].sort())
})

const RULE = '─'.repeat(60)
const INTERRUPTED = `⏺ Reading PROJECT.md\n  ⎿  Interrupted · What should Claude do instead?\n\n${RULE} eng ─\n❯ \n${RULE}\n  ⏵⏵ accept edits on (shift+tab to cycle)\n`
const pane = (a: any): string => hq.tmux('capture-pane', '-p', '-J', '-t', a.tmux_session)
async function draw(a: any, text: string, shows: string): Promise<void> { await hq.screen(a.id, text); await waitFor(`the screen to show "${shows}"`, () => pane(a).includes(shows)) }
const kinds = async (agentId: string, kind: string) => (await hq.api(`events?agent=${agentId}`)).json.filter((e: any) => e.kind === kind).map((e: any) => JSON.parse(e.payload))

test('Bug 579 with Bug 110: a teammate whose turn was interrupted has its copy typed; the others still get theirs from the mod', async () => {
  const { tpm, engs: [a, b] } = await team('b579e', 2)
  await draw(b, INTERRUPTED, 'Interrupted')
  await hq.modEvent(b.id, { kind: 'turn.complete', turnId: 't', agentId: null, isAborted: true, durationMs: 9000, answer: '' })
  await waitFor('the interrupt known', async () => (await agentNow(b.id)).interrupted_at)
  await toTeam(a, 'B579 typed for one.')
  assert.deepEqual(await hq.modNext(b.id), {}, 'nothing for its mod: its prompt would be dropped') // the mod's look is what has HQ type it
  await waitFor('the copy typed into its terminal', () => pane(b).includes('B579 typed for one.'))
  assert.equal((await kinds(b.id, 'batch.typed')).length, 1)
  assert.equal(said(await drain(tpm.id), 'B579 typed for one.'), 1, 'the TPM\'s copy goes by its mod, as ever')
  const copies = (await hq.state()).messages.filter((m: any) => m.body === 'B579 typed for one.' && m.team_of)
  assert.deepEqual(copies.map((m: any) => [m.to_id, m.delivery_method]).sort(), [[b.id, 'tmux'], [tpm.id, 'mod']].sort())
})

test('Bug 579: a copy still waiting outlives a backend restart, and one handed out is not handed out again', async () => {
  const { tpm, engs: [a, b] } = await team('b579f', 2)
  await toTeam(a, 'B579 across a restart.')
  assert.equal(said(await drain(tpm.id), 'B579 across a restart.'), 1)
  await hq.restart()
  assert.equal(said(await drain(b.id), 'B579 across a restart.'), 1, 'the other engineer\'s copy waited through it')
  assert.deepEqual(await drain(tpm.id), [], 'the TPM\'s, read before the restart, isn\'t handed out again')
})

test('Bug 579: a stopped engineer\'s unread copy goes to the engineer HQ starts on its ticket; one sent while it was stopped doesn\'t', async () => {
  const { tpm, engs: [a, b], tickets } = await team('b579g', 2)
  await toTeam(a, 'B579 unread when stopped.') // b never takes it
  await hq.api(`agents/${b.id}/stop`, {}); await waitFor('the engineer stopped', async () => (await agentNow(b.id)).status === 'exited')
  await toTeam(tpm, 'B579 while it was stopped.') // only the running engineer has a copy of this one
  assert.equal(said(await drain(a.id), 'B579 while it was stopped.'), 1)
  const again = (await hq.api(`tickets/${tickets[1].id}/launch`, {})).json
  await waitFor('the new engineer', async () => (await agentNow(again.id))?.status === 'working')
  const got = await drain(again.id)
  assert.equal(said(got, 'B579 unread when stopped.'), 1, 'handed over from the stopped session (tickets.ts handOver)')
  assert.equal(said(got, 'B579 while it was stopped.'), 0, 'not the team\'s talk from before it started')
  await toTeam(a, 'B579 for the TPM.'); await hq.api(`agents/${tpm.id}/stop`, {})
  await waitFor('the TPM stopped', async () => (await agentNow(tpm.id)).status === 'exited')
  const copy = (await hq.state()).messages.find((m: any) => m.body === 'B579 for the TPM.' && m.team_of && m.to_id === tpm.id)
  assert.equal(copy?.delivered_at, null, 'the stopped TPM\'s copy waits for its next session (tpm.ts handOver moves it)')
})
