// Modes: each project runs on Base, Default or Pro (config.ts MODES), the user's pick in the Models menu. Default is what HQ ran before modes, a saved
// `models` setting included; Base has no Opus; no mode uses Haiku. The page's side (frontend modes.ts): the menu's words, and which running agents a
// change of mode hasn't reached.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { behind, modeButton, modeLine, modeParts, nextModel, ownDefault, tableOf } from '../../frontend/src/modes.ts'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-modes-'))
const { migrate, run, q, one, getSetting, setSetting } = await import('./db.ts')
const { MODES, MODE_NAMES, DEFAULTS, validSetting, modeOr } = await import('./config.ts')
const { modelFor, modelsOf, modeOf } = await import('./roles.ts')
const { setMode } = await import('./modes.ts')
const { testerModel } = await import('./tester.ts')
// every import above the first test: a test file's tests are counted when its first `await` after a test() returns

test('migration 49: every project from before is on Default, and an agent from before has no mode of its own', () => {
  migrate(48)
  run("INSERT INTO repos(id, name, path, kind, created_at) VALUES ('old', 'old', '/tmp/old', 'local', 1)")
  run("INSERT INTO agents(id, role, repo_id, model_alias, token_hash, status, started_at) VALUES ('tpm-old', 'tpm', 'old', 'opus', 'x', 'working', 1)")
  migrate()
  assert.equal(one<{ model_mode: string }>("SELECT model_mode FROM repos WHERE id = 'old'")?.model_mode, 'default')
  assert.equal(one<{ model_mode: string | null }>("SELECT model_mode FROM agents WHERE id = 'tpm-old'")?.model_mode, null)
})

const repo = (id: string, mode?: string) => mode
  ? run("INSERT INTO repos(id, name, path, kind, created_at, model_mode) VALUES (?, ?, ?, 'local', 1, ?)", id, id, `/tmp/${id}`, mode)
  : run("INSERT INTO repos(id, name, path, kind, created_at) VALUES (?, ?, ?, 'local', 1)", id, id, `/tmp/${id}`)

test('the three tables: Default is what HQ ran before modes, Base has no Opus, Pro plans on Fable and builds on Opus, and nothing runs on Haiku', () => {
  assert.deepEqual(MODE_NAMES, ['base', 'default', 'pro'])
  assert.deepEqual(MODES.default, { tpm: 'opus', architect: 'opus', engineer_s: 'sonnet', engineer_ml: 'opusplan', launcher: 'sonnet', tester: 'sonnet',
    test_steps: 'sonnet', test_setup: 'opus', checker: 'opus' })
  assert.deepEqual(DEFAULTS.models, { tpm: 'opus', architect: 'opus', engineer_s: 'sonnet', engineer_ml: 'opusplan', launcher: 'sonnet', tester: 'sonnet' }) // unchanged
  assert.deepEqual([...new Set(Object.values(MODES.base))], ['sonnet'])
  assert.deepEqual([MODES.pro.tpm, MODES.pro.architect, MODES.pro.engineer_s, MODES.pro.engineer_ml], ['fable', 'fable', 'opus', 'opus'])
  for (const m of MODE_NAMES) {
    assert.deepEqual(Object.keys(MODES[m]).sort(), Object.keys(MODES.default).sort(), m) // every job has a model in every mode
    for (const [job, model] of Object.entries(MODES[m])) assert.doesNotMatch(model, /haiku/, `${m}.${job}`)
  }
  // the helpers whose work was only checked on Sonnet stay there in every mode
  for (const m of MODE_NAMES) assert.deepEqual([MODES[m].launcher, MODES[m].tester, MODES[m].test_steps], ['sonnet', 'sonnet', 'sonnet'], m)
})

test('a new session\'s model is its project\'s mode\'s; a project with no mode, an unknown one, or no project at all is on Default', () => {
  repo('b', 'base'); repo('d'); repo('p', 'pro'); repo('odd', 'turbo')
  assert.deepEqual(['b', 'd', 'p', 'odd', 'nope', null, undefined].map((r) => modeOf(r)), ['base', 'default', 'pro', 'default', 'default', 'default', 'default'])
  const all = (r: string | null) => [modelFor('tpm', r), modelFor('architect', r), modelFor('engineer', r, 'S'), modelFor('engineer', r, 'M'), modelFor('engineer', r, 'L'),
    modelFor('launcher', r), modelFor('tester', r)]
  assert.deepEqual(all('b'), ['sonnet', 'sonnet', 'sonnet', 'sonnet', 'sonnet', 'sonnet', 'sonnet'])
  assert.deepEqual(all('d'), ['opus', 'opus', 'sonnet', 'opusplan', 'opusplan', 'sonnet', 'sonnet'])
  assert.deepEqual(all('p'), ['fable', 'fable', 'opus', 'opus', 'opus', 'sonnet', 'sonnet'])
  for (const r of ['odd', 'nope', null]) assert.deepEqual(all(r), all('d'), String(r))
  // HQ's own checks and helpers ask for the whole table
  assert.deepEqual([modelsOf('b').checker, modelsOf('b').test_setup, modelsOf('p').checker, modelsOf('p').test_setup, modelsOf('p').test_steps], ['sonnet', 'sonnet', 'opus', 'opus', 'sonnet'])
  assert.deepEqual([testerModel('b'), testerModel('d'), testerModel('p')], ['sonnet', 'sonnet', 'sonnet'])
})

test('models the user saved before modes still count on Default, and only there', () => {
  // saved before the Launch helper and the tester had a model of their own: those two fall back as they always did
  setSetting('models', { tpm: 'fable', architect: 'opus', engineer_s: 'opus', engineer_ml: 'opusplan' })
  try {
    assert.deepEqual([modelFor('tpm', 'd'), modelFor('engineer', 'd', 'S'), modelFor('engineer', 'd', 'M'), modelFor('launcher', 'd'), modelFor('tester', 'd'), testerModel('d')],
      ['fable', 'opus', 'opusplan', 'opus', 'sonnet', 'opus'])
    assert.equal(modelsOf('d').checker, undefined) // the backend checker's own fallback (Opus) is at the place that asks
    assert.deepEqual([modelFor('tpm', 'b'), modelFor('engineer', 'b', 'S'), modelFor('launcher', 'b'), modelFor('tpm', 'p'), modelFor('engineer', 'p', 'S')],
      ['sonnet', 'sonnet', 'sonnet', 'fable', 'opus'])
  } finally { run("DELETE FROM settings WHERE key = 'models'") }
})

test('setMode saves the pick for the project and for the next project added; a wrong mode or project is refused in words', () => {
  const events = () => q<{ payload: string }>("SELECT payload FROM events WHERE kind = 'mode.changed' ORDER BY id").map((e) => JSON.parse(e.payload))
  assert.equal(getSetting('model_mode', DEFAULTS.model_mode), 'default')
  assert.deepEqual(setMode('d', 'pro'), { mode: 'pro' })
  assert.equal(modeOf('d'), 'pro'); assert.equal(modelFor('tpm', 'd'), 'fable'); assert.equal(getSetting('model_mode', 'default'), 'pro')
  assert.deepEqual(events(), [{ repo: 'd', from: 'default', to: 'pro' }])
  assert.deepEqual(setMode('d', 'pro'), { mode: 'pro' }); assert.equal(events().length, 1) // the same mode again: nothing to report
  assert.throws(() => setMode('d', 'turbo'), /one of base, default, pro/); assert.throws(() => setMode('d', undefined), /one of base, default, pro/)
  assert.throws(() => setMode('nope', 'base'), /no such project/)
  assert.equal(modeOf('d'), 'pro') // a refused change changed nothing
  assert.deepEqual(setMode('d', 'default'), { mode: 'default' }); assert.equal(getSetting('model_mode', 'x'), 'default')
  assert.equal(modeOf('b'), 'base') // another project's mode is its own
  // the settings API takes the mode for new projects only as one of the three
  assert.equal(validSetting('model_mode', 'base'), null); assert.match(validSetting('model_mode', 'turbo')!, /must be one of base, default, pro/)
  assert.deepEqual(['base', 'default', 'pro', 'turbo', null, 3].map(modeOr), ['base', 'default', 'pro', 'default', 'default', 'default'])
})

// ---- the page's side
const S = (o: { agents?: any[]; tickets?: any[]; models?: Record<string, string> } = {}) => ({ agents: o.agents ?? [], tickets: o.tickets ?? [],
  settings: o.models ? { models: o.models } : {}, defaults: { modes: MODES } })
const agent = (id: string, role: string, model: string, mode: string | null, more: Record<string, unknown> = {}) =>
  ({ id, role, status: 'working', repo_id: 'r', model_alias: model, model_mode: mode, ...more })

test('the menu says what each mode runs, from the backend\'s own tables', () => {
  const line = (m: 'base' | 'default' | 'pro') => modeParts(tableOf(S(), m)).map((p) => `${p.who}: ${p.what}`).join(' · ')
  assert.equal(line('base'), "TPM: Sonnet · Engineers: Sonnet · HQ's checks: Sonnet · Helpers: Sonnet")
  assert.equal(line('default'), "TPM: Opus · Engineers: plan on Opus, build on Sonnet; small tickets on Sonnet · HQ's checks: Opus · Helpers: Sonnet and Opus")
  assert.equal(line('pro'), "TPM: Fable · Engineers: Opus · HQ's checks: Fable and Opus · Helpers: Sonnet and Opus")
  assert.match(modeLine('base'), /^Sonnet does everything/); assert.match(modeLine('default'), /^Opus plans and checks, Sonnet builds/)
  assert.match(modeLine('pro'), /^Fable plans and checks, Opus builds/)
  // models the user saved themselves show on Default, in its parts and its line; a full model id is shown as it is
  const own = S({ models: { ...DEFAULTS.models, tpm: 'claude-opus-5-5', engineer_ml: 'opus' } })
  assert.equal(ownDefault(S()), false); assert.equal(ownDefault(S({ models: { ...DEFAULTS.models } })), false); assert.equal(ownDefault(own), true)
  assert.equal(modeLine('default', true), 'The models you saved yourself.')
  assert.match(modeParts(tableOf(own, 'default')).map((p) => p.what).join(' | '), /^claude-opus-5-5 \| Opus; small tickets on Sonnet \|/)
  assert.equal(tableOf(own, 'pro').tpm, 'fable') // and nowhere else
  assert.equal(modeButton('pro', 0), 'Models: Pro'); assert.equal(modeButton('base', 2), 'Models: Base · 2 not switched')
})

test('behind: the running TPM and engineers whose model the project\'s mode would change, and nobody else', () => {
  const tickets = [{ id: 'tS', size: 'S', status: 'implementing' }, { id: 'tM', size: 'M', status: 'implementing' }, { id: 'tBack', size: 'L', status: 'resolving' },
    { id: 'tAsk', size: 'M', status: 'awaiting_answer', prior_status: 'resolving' }]
  const agents = [agent('tpm', 'tpm', 'opus', 'default'), agent('eS', 'engineer', 'sonnet', 'default', { ticket_id: 'tS' }),
    agent('eM', 'engineer', 'opusplan', null, { ticket_id: 'tM' }), // started before modes: on Default's models
    agent('eBack', 'engineer', 'sonnet', 'default', { ticket_id: 'tBack' }), agent('eAsk', 'engineer', 'sonnet', 'default', { ticket_id: 'tAsk' }),
    agent('gone', 'tpm', 'opus', 'default', { status: 'exited' }), agent('else', 'tpm', 'opus', 'default', { repo_id: 'other' }),
    agent('helper', 'launcher', 'sonnet', 'default'), agent('lost', 'engineer', 'opusplan', 'default', { ticket_id: 'no-such' })]
  const s = S({ agents, tickets }), late = (mode: string) => behind(s, { id: 'r', model_mode: mode }).map((x) => `${x.agent.id}: ${x.on} → ${x.next}`)
  assert.deepEqual(late('default'), []) // nothing changed
  // Pro: everyone moves up; a sent-back ticket's engineer runs on the small tickets' model, which is Opus there
  assert.deepEqual(late('pro'), ['tpm: opus → fable', 'eS: sonnet → opus', 'eM: opusplan → opus', 'eBack: sonnet → opus', 'eAsk: sonnet → opus'])
  // Base: the small tickets' engineers are on Sonnet already, so a fresh start would change nothing for them
  assert.deepEqual(late('base'), ['tpm: opus → sonnet', 'eM: opusplan → sonnet'])
  assert.deepEqual(behind(s, null), [])
  // an agent that started under this mode isn't behind, whatever a new session would get (a ticket sent back since it started: sonnet, not opusplan)
  const sent = S({ agents: [agent('eM', 'engineer', 'opusplan', 'default', { ticket_id: 'tBack' })], tickets })
  assert.deepEqual(behind(sent, { id: 'r', model_mode: 'default' }), []); assert.equal(nextModel(sent.agents[0], sent, 'default'), 'sonnet')
  // back on the mode they started under: nobody is behind any more
  const pro = S({ agents: [agent('tpm', 'tpm', 'fable', 'pro')], tickets })
  assert.deepEqual(behind(pro, { id: 'r', model_mode: 'pro' }), []); assert.deepEqual(behind(pro, { id: 'r', model_mode: 'default' }).map((x) => x.next), ['opus'])
  // Default with the user's own models: what a new session would really start on
  const own = S({ agents: [agent('tpm', 'tpm', 'fable', 'pro')], tickets, models: { ...DEFAULTS.models, tpm: 'fable' } })
  assert.deepEqual(behind(own, { id: 'r', model_mode: 'default' }), [])
})
