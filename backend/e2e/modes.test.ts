// Modes end to end (see harness.ts): a project's mode (Base, Default, Pro) picks the model of everything that starts in it from then on. A running agent
// keeps the model it started on until a fresh start hands its work to a new session, which starts on the new mode's model. A project added later starts
// on the mode picked last; other projects keep theirs. No model alarm for an agent on its mode's model.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHq, waitFor, exitPlanMode, type Hq } from './harness.ts'

let hq: Hq
before(async () => { hq = await startHq(); await hq.api('settings', { key: 'concurrency_cap', value: 20 }) })
after(async () => { await hq?.stop() })

async function setup(name: string): Promise<{ repo: any; f: any; tpm: any }> {
  const repo = (await hq.api('repos', { path: hq.repo(name) })).json
  const f = (await hq.api('features', { repoId: repo.id, title: name, request: `Build ${name}` })).json
  const tpm = await waitFor('the TPM', async () => (await hq.state()).agents.find((a: any) => a.id === f.tpm_agent_id && a.status === 'working'))
  return { repo, f, tpm }
}
const ticket = async (f: any, title: string, size: string) => (await hq.api('tickets', { featureId: f.id, title, size, spec: `${title}.` })).json
const tk = async (t: any) => (await hq.state()).tickets.find((x: any) => x.id === t.id)
const agent = async (id: string) => (await hq.state()).agents.find((a: any) => a.id === id)
const repoRow = async (id: string) => (await hq.state()).repos.find((r: any) => r.id === id)
const live = async (t: any) => (await hq.state()).agents.find((a: any) => a.role === 'engineer' && a.ticket_id === t.id && a.status !== 'exited')
/** The model Claude Code was really started with: its launch script's `--model`. */
const started = (id: string) => /'--model' '([^']+)'/.exec(fs.readFileSync(path.join(hq.hqHome, 'agents', id, 'launch.sh'), 'utf8'))?.[1]
const is = async (id: string) => { const a = await agent(id); return [a.model_alias, a.model_mode, started(id)] }
const alarms = async () => (await hq.state()).attention.filter((a: any) => a.kind.startsWith('model_')).map((a: any) => a.detail)
const mode = (repo: any, m: unknown) => hq.api(`repos/${repo.id}/mode`, { mode: m })
/** An engineer on `t` whose plan the user approved: the ticket is implementing. */
async function building(t: any): Promise<any> {
  const eng = (await hq.api(`tickets/${t.id}/launch`, {})).json
  await waitFor('the engineer', async () => (await agent(eng.id))?.status === 'working')
  const b = (await hq.modNext(eng.id)).batch; await hq.modEvent(eng.id, { kind: 'batch_received', id: b.id }) // the launch prompt
  await hq.hook(eng.id, { hook_event_name: 'UserPromptSubmit', prompt: b.text })
  const held = hq.hook(eng.id, exitPlanMode(`Plan for ${t.key}.`))
  const rv = await waitFor('the review', async () => (await hq.state()).reviews.find((r: any) => r.ticket_id === t.id && r.status === 'open'))
  await hq.api(`reviews/${rv.id}/answer`, { verdict: 'approve' }); await held
  await waitFor('implementing', async () => (await tk(t)).status === 'implementing')
  return eng
}

test('a project starts on Default, as before modes; the page gets the three tables; a wrong mode or project is refused', async () => {
  const { repo, f, tpm } = await setup('modes-default')
  const s = await hq.state()
  assert.equal((await repoRow(repo.id)).model_mode, 'default'); assert.deepEqual(Object.keys(s.defaults.modes), ['base', 'default', 'pro'])
  assert.deepEqual(await is(tpm.id), ['opus', 'default', 'opus'])
  const eS = await building(await ticket(f, 'Small', 'S')), eM = await building(await ticket(f, 'Medium', 'M'))
  assert.deepEqual(await is(eS.id), ['sonnet', 'default', 'sonnet']); assert.deepEqual(await is(eM.id), ['opusplan', 'default', 'opusplan'])
  const bad = await mode(repo, 'turbo'); assert.equal(bad.status, 409); assert.match(bad.json.error, /one of base, default, pro/)
  const none = await mode({ id: 'repo-nope' }, 'pro'); assert.equal(none.status, 409); assert.match(none.json.error, /no such project/)
  assert.equal((await repoRow(repo.id)).model_mode, 'default')
})

test('Pro: what starts after the pick runs on Fable (TPM) and Opus (engineers); the running TPM keeps Opus until its fresh start', async () => {
  const { repo, f, tpm } = await setup('modes-pro')
  const before = await ticket(f, 'Before', 'M'), eBefore = await building(before)
  assert.deepEqual(await is(eBefore.id), ['opusplan', 'default', 'opusplan'])
  const r = await mode(repo, 'pro'); assert.equal(r.status, 200); assert.deepEqual(r.json, { mode: 'pro' })
  assert.equal((await repoRow(repo.id)).model_mode, 'pro'); assert.equal((await hq.state()).settings.model_mode, 'pro')
  // nobody running was touched: same sessions, same models, nothing sent to them
  assert.deepEqual(await is(tpm.id), ['opus', 'default', 'opus']); assert.equal((await agent(tpm.id)).status, 'working')
  assert.deepEqual(await is(eBefore.id), ['opusplan', 'default', 'opusplan']); assert.notEqual((await agent(eBefore.id)).status, 'exited')
  assert.equal((await hq.state()).messages.filter((m: any) => m.reason === 'fresh_start' && [tpm.id, eBefore.id].includes(m.to_id)).length, 0)
  // what starts now is on Pro's models, small tickets too
  const eS = await building(await ticket(f, 'Small', 'S')), eL = await building(await ticket(f, 'Large', 'L'))
  assert.deepEqual(await is(eS.id), ['opus', 'pro', 'opus']); assert.deepEqual(await is(eL.id), ['opus', 'pro', 'opus'])
  // "Switch now" is a fresh start of each one behind: the TPM's note, then a new TPM session on Fable
  assert.equal((await hq.api(`agents/${tpm.id}/fresh-start`, { then: 'continue' })).status, 200)
  assert.equal((await hq.mcp(tpm.id, 'write_handoff_note', { text: '## What the user wants\n- MODES-TPM-NOTE' })).isError, false)
  const next = await waitFor('the new TPM', async () => { const id = (await repoRow(repo.id)).tpm_agent_id; return id !== tpm.id ? id : null })
  assert.deepEqual(await is(next), ['fable', 'pro', 'fable']); assert.equal((await agent(tpm.id)).status, 'exited')
  assert.match(fs.readFileSync(path.join(hq.hqHome, 'agents', next, 'prompt.md'), 'utf8'), /MODES-TPM-NOTE/)
  // and the engineer that started before the pick: its note, then a new engineer on Opus, building on (no second plan)
  assert.equal((await hq.api(`agents/${eBefore.id}/fresh-start`, { then: 'continue' })).status, 200)
  assert.equal((await hq.mcp(eBefore.id, 'write_handoff_note', { text: '## Where I stopped\n- MODES-ENG-NOTE' })).isError, false)
  const eNext = await waitFor('the new engineer', async () => { const a = await live(before); return a?.id !== eBefore.id && (await tk(before)).assignee_agent_id === a?.id && a })
  assert.deepEqual(await is(eNext.id), ['opus', 'pro', 'opus']); assert.equal((await tk(before)).status, 'implementing')
  // no model alarm for agents on their mode's models: the TPM on Fable, an engineer planning and building on Opus
  const step = (id: string, model: string, tools: string[]) => hq.modEvent(id, { kind: 'turn.step', model, agentId: null, usageModel: model, tools })
  await step(next, 'claude-fable-5-2', ['Read']); await step(eL.id, 'claude-opus-5-5', ['Edit']); await step(eNext.id, 'claude-opus-5-5', ['Edit'])
  assert.deepEqual(await alarms(), []); assert.deepEqual((await hq.state()).settings.paused_roles ?? [], [])
  assert.equal((await agent(next)).model_live, 'claude-fable-5-2')
  // one that leaves its mode's model is still an alarm: the Pro TPM answering on Sonnet
  await step(next, 'claude-sonnet-5-5', ['Read'])
  assert.deepEqual(await alarms(), [`tpm ${next}: main-loop request on claude-sonnet-5-5, expected fable`])
})

test('Base: no Opus for anything that starts; a project added afterwards starts on Base, and an older project keeps its own mode', async () => {
  const old = await setup('modes-older') // added while Pro was the last pick (the test above), then put back on Default by the user
  assert.equal((await repoRow(old.repo.id)).model_mode, 'pro'); assert.equal((await mode(old.repo, 'default')).status, 200)
  const { repo, f, tpm } = await setup('modes-base')
  assert.equal((await repoRow(repo.id)).model_mode, 'default'); assert.equal((await mode(repo, 'base')).status, 200)
  assert.equal((await mode(repo, 'base')).status, 200) // the same pick again is fine
  const eS = await building(await ticket(f, 'Small', 'S')), eM = await building(await ticket(f, 'Medium', 'M'))
  assert.deepEqual(await is(eS.id), ['sonnet', 'base', 'sonnet']); assert.deepEqual(await is(eM.id), ['sonnet', 'base', 'sonnet'])
  assert.deepEqual(await is(tpm.id), ['opus', 'default', 'opus']) // until its fresh start
  assert.equal((await hq.api(`agents/${tpm.id}/fresh-start`, { then: 'continue' })).status, 200)
  assert.equal((await hq.mcp(tpm.id, 'write_handoff_note', { text: '## What the user wants\n- MODES-BASE-NOTE' })).isError, false)
  const next = await waitFor('the new TPM', async () => { const id = (await repoRow(repo.id)).tpm_agent_id; return id !== tpm.id ? id : null })
  assert.deepEqual(await is(next), ['sonnet', 'base', 'sonnet'])
  // the next project starts on Base, TPM included; the older projects are where their user left them
  const added = await setup('modes-added')
  assert.equal((await repoRow(added.repo.id)).model_mode, 'base'); assert.deepEqual(await is(added.tpm.id), ['sonnet', 'base', 'sonnet'])
  assert.equal((await repoRow(old.repo.id)).model_mode, 'default'); assert.deepEqual(await is(old.tpm.id), ['fable', 'pro', 'fable'])
  const oldEng = await building(await ticket(old.f, 'Medium', 'M')); assert.deepEqual(await is(oldEng.id), ['opusplan', 'default', 'opusplan'])
})
