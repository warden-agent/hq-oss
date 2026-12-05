// The test setup helper (Tester & Checker, Part 3): a one-off Claude Code session (the Launch helper's role and lockdown, its own job, Opus by default) that
// works out how HQ runs the app for scenarios: its production start, where it keeps its state, a clean seed, and what kind of work each API endpoint does
// (testsetupstore.ts). It reads the code in a throwaway worktree and calls save_test_setup; HQ then checks the setup for real in its own test sandbox (a
// scenario: seed, start, open the page, reset, open it again) and messages the helper what happened, until the check passes, the helper calls
// report_cant_test, or it runs out of saves. A setup that passed is used from then on with no tokens, and shown to the user once.
// Engineers change it with update_test_setup when a ticket changes the backend; HQ checks that again when the ticket merges, on the merged code. Bug 508: a
// change to what is started, built or seeded, or one that makes HQ's checks see less, then waits for the user's OK (testsetupstore.ts setupAsks), in every
// mode: HQ's check can't tell the app from a stub that answers on its port. Until the user answers, HQ tests with the setup it had; that ticket's own check
// (hqcheck.ts) already uses its change.
import fs from 'node:fs'
import path from 'node:path'
import { modelsOf } from './roles.ts'
import { emit, type HqEvent } from './events.ts'
import { attention, resolveKind } from './attention.ts'
import { getFeature, getRepo, getTicket, liveTpm, notClearing, type Repo } from './records.ts'
import { getAgent, launchAgent, stopAgent, type Agent } from './agents.ts'
import { git } from './reposync.ts'
import { mergeBase } from './conflicts.ts'
import { ensureFresh } from './repos.ts'
import { excludeHqFolders, listWorktrees, seedPackages } from './worktrees.ts'
import { killUnder } from './procs.ts'
import { sendMessage } from './delivery.ts'
import { outputBlock } from './fence.ts'
import { runnableRecipe, row, repush, serial } from './preview.ts'
import { runScenario, type ScenarioResult } from './scenario.ts'
import { CHANGEABLE, checkSetup, mergeSetup, readSetup, setupAsks, setupKey, writeSetup, type SetupDiff, type SetupFile, type TestSetup } from './testsetupstore.ts'
import { readPlain } from './safefs.mjs'
import { HQ_FOLDERS } from './names.ts'

export const SETUP_SAVES = 4
const notice = (repoId: string, good = false) => `${good ? 'repo_testsetup_ok' : 'repo_testsetup'}:${repoId}`
/** One notice about a project's test setup at a time. A checked, saved setup is good news (green, Bug 251), so it has a kind of its own. */
const tell = (repoId: string, detail: string, good = false): void => { resolveKind(notice(repoId, !good), null); attention(notice(repoId, good), detail) }
const untell = (repoId: string): void => { resolveKind(notice(repoId), null); resolveKind(notice(repoId, true), null) }
/** Bug 508: a merged change waits for the user's OK. A kind of its own: it asks the user for something (the page counts it as theirs to do), and the other
 *  notices about the setup come and go beside it. */
export const askNotice = (repoId: string): string => `repo_testsetup_ask:${repoId}`
/** The setup helper's model in this project: its mode's; on Default Opus, unless the user has set one for it. */
const model = (repoId: string): string => modelsOf(repoId).test_setup ?? 'opus'
const live = (agentId: string | null | undefined): Agent | undefined => { const a = agentId ? getAgent(agentId) : undefined; return a && a.status !== 'exited' ? a : undefined }
/** The project whose setup this agent works on. */
function repoOfAgent(agentId: string): string | null {
  const a = getAgent(agentId); if (!a?.repo_id) return null
  return readSetup(a.repo_id).job?.agent_id === agentId ? a.repo_id : null
}
const update = (repoId: string, fn: (f: SetupFile) => SetupFile): SetupFile => { const next = fn(readSetup(repoId)); writeSetup(repoId, next); repush(repoId); return next }
export const SETUP_WORKTREE = HQ_FOLDERS.setup

function prompt(repo: Repo, why: 'first' | 'again', current: TestSetup | null): string {
  const recipe = runnableRecipe(row(repo.id), repo.path)!
  return [`Project: ${repo.name}. Your job this time is the TEST SETUP (the "Test setup" section of your instructions), not the start steps.`, '',
    'The start steps HQ uses for the live preview (the parts your setup must cover, by name):',
    JSON.stringify(recipe.parts.map((p) => ({ name: p.name, dir: p.dir, run: p.run, port: p.port })), null, 1),
    ...(why === 'again' && current ? ['', 'The setup HQ has now (the user asked for it to be worked out again; keep what is still right):', JSON.stringify(current, null, 1)] : []),
  ].join('\n')
}

/** Starts the setup helper for this project. One at a time per project: in the preview's queue, so a second click (another tab) finds the first one on it. */
export function startSetupHelper(repoId: string): Promise<ReturnType<typeof setupState>> { return serial(repoId, () => startOne(repoId)) }
async function startOne(repoId: string): Promise<ReturnType<typeof setupState>> {
  const repo = getRepo(repoId); if (!repo) throw new Error('unknown repo')
  notClearing(repoId)
  const f = readSetup(repoId)
  if (live(f.job?.agent_id)) return setupState(repoId) // already on it
  if (!runnableRecipe(row(repoId), repo.path)) throw new Error(`HQ doesn't know how to start ${repo.name} yet. Launch it once first; testing starts the app the same way.`)
  if (repo.empty) throw new Error(`${repo.name} has nothing on ${repo.default_branch} to test yet.`)
  if (f.job?.worktree) await removeWorktree(repo.path, f.job.worktree)
  const name = `${SETUP_WORKTREE}${Date.now().toString(36)}`, wt = path.join(repo.path, '.claude', 'worktrees', name)
  await git(repo.path, ['worktree', 'add', '-q', '-b', `hq-testsetup/${name}`, wt, mergeBase(repo).name])
  await excludeHqFolders(repo.path)
  await seedPackages(repo.path, wt).catch(() => [])
  untell(repoId)
  let a: Agent
  try {
    a = await launchAgent({ role: 'launcher', repoId, model: model(repoId), cwd: repo.path, displayName: `test setup ${repo.name}`, worktreeName: name,
      launchPrompt: prompt(repo, f.setup ? 'again' : 'first', f.setup), localOnly: true }) // localhost only: it reads code and tries commands, it downloads nothing
  } catch (e) { await removeWorktree(repo.path, wt); throw e }
  update(repoId, (x) => ({ ...x, job: { agent_id: a.id, worktree: wt, saves: 0, state: 'working', started_at: Date.now() }, ended: null }))
  emit({ agentId: a.id, source: 'system', kind: 'testsetup.helper_started', payload: { repo: repo.name } })
  return setupState(repoId)
}
export const setupState = (repoId: string) => readSetup(repoId)

/** The helper is done (or gone): stop it and delete its worktree. `ended`: what the pane says next (null: nothing). `byUser`: the user stopped it (Bug 417):
 *  its Events tab says so. */
export async function finishSetup(repoId: string, ended: SetupFile['ended'], byUser = false): Promise<void> {
  const f = readSetup(repoId), repo = getRepo(repoId); if (!repo) return
  update(repoId, (x) => ({ ...x, job: null, ended }))
  if (live(f.job?.agent_id)) await stopAgent(f.job!.agent_id, 'test setup helper done').catch(() => {})
  if (f.job?.worktree) await removeWorktree(repo.path, f.job.worktree)
  emit({ agentId: f.job?.agent_id ?? null, source: 'system', kind: 'testsetup.helper_done',
    payload: { repo: repo.name, state: ended?.state ?? (byUser ? 'stopped' : 'saved'), note: ended?.note ?? null, ...(byUser ? { by: 'user' } : {}) } })
}
async function removeWorktree(repoPath: string, wt: string): Promise<void> {
  await killUnder(wt).catch(() => [])
  await git(repoPath, ['worktree', 'unlock', wt]).catch(() => {}) // Claude Code locks the worktree it runs in
  await git(repoPath, ['worktree', 'remove', '--force', wt]).catch(() => { fs.rmSync(wt, { recursive: true, force: true }) })
  await git(repoPath, ['worktree', 'prune']).catch(() => {})
  await git(repoPath, ['branch', '-D', `hq-testsetup/${path.basename(wt)}`]).catch(() => {})
}

/** HQ's check of a setup, for real: the app on its seed, the page opened, a reset, the page opened again. Null when it passed, else what's wrong, in words
 *  the helper (or the user) can act on, with the scenario it ran. */
export async function checkSetupRun(repoId: string, setup: TestSetup): Promise<{ problem: string | null; scenario: ScenarioResult | null; stopped?: boolean }> {
  const r = await runScenario(repoId, [{ action: 'navigate', url: '/' }, { action: 'reset' }, { action: 'navigate', url: '/' }], { name: 'HQ\'s check of the test setup', setup, show: 'setup_check' })
  if (r === 'stopped') return { problem: 'HQ\'s check was stopped (the project was stopped or auto mode went off)', scenario: null, stopped: true }
  if (!('id' in r)) return { problem: r.why, scenario: null }
  const tail = (f: string) => { try { return readPlain(path.join(r.dir, f)).trim().split('\n').slice(-30).join('\n') } catch { return '' } }
  // Bug 552: what the app printed goes to the helper in a fenced block no line of it can end (fence.ts), said to be output
  const shown = (what: string, f: string) => { const t = tail(f); return t ? `\n${outputBlock(what, t)}` : '' }
  if (!r.started) return { problem: `${r.why}${shown('Its output', 'start-output.log')}`, scenario: r }
  const bad = r.steps.findIndex((s) => !s.ok)
  if (bad >= 0) return { problem: `step ${bad + 1} (${['open the page', 'reset', 'open the page again'][bad]}) failed: ${r.steps[bad]!.why}${shown('Server output', 'server.log')}`, scenario: r }
  // The reset put back exactly what the start had: the same state, file for file
  const snaps = readPlain(path.join(r.dir, 'snaps.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { label: string; hash: string })
  const first = snaps[0]?.hash, afterReset = snaps.find((s) => s.label === 'reset')?.hash
  if (!first || first !== afterReset) return { problem: 'after a reset the state paths weren\'t what the seed wrote: something else changes them, or the app writes to them as it starts', scenario: r }
  // A dev server hands out the source: what the page loaded says so
  const calls = readPlain(path.join(r.dir, 'api.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { path: string })
  const dev = calls.find((c) => /^\/(@vite\/|@react-refresh|@fs\/|__vite|src\/.+\.(tsx?|jsx|vue|svelte)(\?|$))|\/_next\/webpack-hmr|__webpack_hmr|sockjs-node/.test(c.path))
  if (dev) return { problem: `the page loaded ${dev.path}: that's a dev server, which hands out the app's source. Start a production build instead.`, scenario: r }
  const errs = r.flags.filter((x) => x.kind === 'error' && (x.status ?? 0) >= 500)
  if (errs.length) return { problem: `opening the page got server errors: ${errs.map((x) => `${x.method} ${x.path} → ${x.status}`).join(', ')}${shown('Server output', 'server.log')}`, scenario: r }
  return { problem: null, scenario: r }
}

type Result = { ok: boolean; text: string }
/** save_test_setup: checks the setup's shape at once, then for real in the background; the helper hears how that went as a message. */
export function saveTestSetup(agent: Agent, input: unknown): Result {
  const repoId = repoOfAgent(agent.id), repo = repoId ? getRepo(repoId) : undefined, f = repoId ? readSetup(repoId) : null
  if (!repoId || !repo || !f?.job) return { ok: false, text: 'HQ is not waiting for a test setup from you. Stop here.' }
  if (f.job.state === 'checking') return { ok: false, text: 'HQ is still checking your last setup. End your turn; its message will come.' }
  const recipe = runnableRecipe(row(repoId), repo.path); if (!recipe) return { ok: false, text: 'The project has no start steps any more. Stop here.' }
  const checked = checkSetup(input, recipe, f.job.worktree)
  if ('error' in checked) return { ok: false, text: `Not saved: ${checked.error}. Fix it and call save_test_setup again.` }
  const saves = f.job.saves + 1
  if (saves > SETUP_SAVES) {
    tell(repoId, `${repo.name}: Claude tried ${SETUP_SAVES} times and couldn't get HQ's testing set up.`)
    setTimeout(() => { void finishSetup(repoId, { state: 'failed', note: `Claude tried ${SETUP_SAVES} times and couldn't get it to work.`, at: Date.now() }) }, 1500)
    return { ok: false, text: `That was save ${saves}; HQ allows ${SETUP_SAVES}. HQ stops you now and tells the user.` }
  }
  update(repoId, (x) => ({ ...x, job: x.job ? { ...x.job, saves, state: 'checking' } : x.job }))
  emit({ agentId: agent.id, source: 'system', kind: 'testsetup.saved', payload: { repo: repo.name, saves, setup: checked.setup } })
  void checkDraft(repoId, agent.id, checked.setup)
  return { ok: true, text: 'Saved. HQ now runs it for real in its own sandbox (seed, start, open the page, reset, open it again). End your turn; the result comes to you as a message.' }
}
async function checkDraft(repoId: string, agentId: string, setup: TestSetup): Promise<void> {
  const c = await checkSetupRun(repoId, setup).catch((e) => ({ problem: `HQ's check broke off: ${(e as Error).message}`, scenario: null }))
  const f = readSetup(repoId), repo = getRepo(repoId)
  if (!repo || f.job?.agent_id !== agentId) return // stopped or replaced meanwhile
  const helper = live(agentId)
  if (c.problem) {
    update(repoId, (x) => ({ ...x, job: x.job ? { ...x.job, state: 'working' } : x.job }))
    if (helper) sendMessage({ channel: 'dm', from: 'hq', to: agentId, reason: 'fyi', body: `HQ's check of your test setup failed: ${c.problem}\n\nFix it and call save_test_setup again.` })
    return
  }
  update(repoId, (x) => ({ ...x, setup, saved_at: Date.now(), by: 'Claude (test setup)', seen: false, checked: { ok: true, at: Date.now(), why: null, scenario: c.scenario?.id ?? null } }))
  // Bug 508: Claude worked the setup out from the code as main has it now, merged changes and all: a change that waited for the user's OK has nothing left to ask
  if (f.asking) endAsk(repoId, 'replaced by the setup Claude worked out')
  tell(repoId, `${repo.name}: Claude worked out how HQ tests the app (production start, a clean seed, resets). See it under ⚙ in the preview.`, true)
  const passed = `HQ's check passed: ${c.scenario?.summary ?? 'the app started, reset and started again'}. HQ saved your setup and ends your session now; do nothing else.`
  if (helper) sendMessage({ channel: 'dm', from: 'hq', to: agentId, reason: 'fyi', body: passed })
  setTimeout(() => { void finishSetup(repoId, null) }, 3000)
}

/** report_cant_test: the app can't be tested here (it needs a real database server, an account). The user hears why. */
export function cantTest(agent: Agent, reason: string): Result {
  const repoId = repoOfAgent(agent.id), repo = repoId ? getRepo(repoId) : undefined; if (!repoId || !repo) return { ok: false, text: 'HQ is not waiting on you any more.' }
  tell(repoId, `${repo.name}: Claude can't set up HQ's testing: ${reason}`)
  setTimeout(() => { void finishSetup(repoId, { state: 'cant_test', note: reason, at: Date.now() }) }, 1500)
  return { ok: true, text: 'Told the user. HQ ends this session now.' }
}
/** The user stops the helper, says they've seen the setup, or dismisses why the last helper ended (Bug 439: `ended` goes, so its red banner stays gone
 *  after a reload, until the next helper ends that way; the helper_done event keeps the why for its Events tab). */
export async function dismissSetup(repoId: string): Promise<SetupFile> {
  if (!getRepo(repoId)) throw new Error('unknown repo') // Bug 526: the page names it, and nothing is written for a project HQ doesn't have
  untell(repoId)
  const f = readSetup(repoId)
  if (f.job) await finishSetup(repoId, null, true)
  return update(repoId, (x) => ({ ...x, seen: true, ended: null }))
}

/** A setup helper that exited by itself, was lost, or was stopped outside this file (its Agent tab's Stop: `stoppedWhy` 'user'). Bug 417: the user's own
 *  Stop ends it as the pane's "Stop Claude" does (no banner, as Bug 299's Launch helper), never as Claude stopping by itself. */
export function onSetupAgentGone(agentId: string | null, stoppedWhy: string | null = null): void {
  const repoId = agentId ? repoOfAgent(agentId) : null; if (!repoId) return
  if (stoppedWhy === 'user') { void finishSetup(repoId, null, true); return }
  void finishSetup(repoId, { state: 'failed', note: 'Claude stopped before it finished.', at: Date.now() })
}
/** On backend start: helpers that didn't survive the restart are finished (a check in flight was lost with the backend). */
export async function recoverSetupHelpers(repos: Repo[]): Promise<void> {
  for (const r of repos) {
    const f = readSetup(r.id)
    if (f.job && (!live(f.job.agent_id) || f.job.state === 'checking')) await finishSetup(r.id, { state: 'failed', note: 'HQ restarted while Claude was working it out.', at: Date.now() })
    const keep = readSetup(r.id).job?.worktree // and setup worktrees nobody owns (HQ stopped mid-start)
    for (const w of await listWorktrees(r.path).catch(() => [])) if (path.basename(w.path).startsWith(SETUP_WORKTREE) && w.path !== keep) await removeWorktree(r.path, w.path)
    if (readSetup(r.id).merged.length) void checkMerged(r.id) // merged changes whose check didn't finish
  }
}

/** update_test_setup (engineers): a change to the project's setup that their ticket makes, kept with the ticket and applied when it merges. */
export function proposeSetupChange(agent: Agent, input: unknown): Result {
  const t = agent.ticket_id ? getTicket(agent.ticket_id) : undefined, f = t ? getFeature(t.feature_id) : undefined
  if (!t || !f) return { ok: false, text: 'You have no ticket.' }
  const cur = readSetup(f.repo_id); if (!cur.setup) return { ok: false, text: 'This project has no test setup yet, so there is nothing to update. Carry on with your ticket.' }
  const repo = getRepo(f.repo_id)!, recipe = runnableRecipe(row(f.repo_id), repo.path); if (!recipe) return { ok: false, text: 'This project has no start steps; nothing to update.' }
  const given = (input ?? {}) as Partial<TestSetup>
  const checked = checkSetup(mergeSetup(cur.setup, given), recipe, t.worktree_path ?? repo.path)
  if ('error' in checked) return { ok: false, text: `Not saved: ${checked.error}. Fix it and call update_test_setup again.` }
  // Kept as HQ read it (the fields it may change, checked), never the raw input
  const change = Object.fromEntries(CHANGEABLE.filter((k) => given[k] !== undefined).map((k) => [k, checked.setup[k]])) as Partial<TestSetup>
  update(f.repo_id, (x) => ({ ...x, pending: { ...x.pending, [t.id]: { key: t.key, setup: change, at: Date.now(), by: agent.display_name ?? agent.id } } }))
  emit({ agentId: agent.id, source: 'system', kind: 'testsetup.change_proposed', payload: { repo: repo.name, ticket: t.key, fields: Object.keys(change) } })
  const asks = setupAsks(cur.setup, checked.setup)
  return { ok: true, text: `Saved with ${t.key}. HQ's check of ${t.key} (when one is asked for) uses it. When ${t.key} merges HQ checks it again on the merged code`
    + (asks.length ? ` and then asks the user before using it for every later test, as it changes ${asks.map((a) => a.what).join('; ')}. Until they OK it, HQ tests `
      + 'with the setup it has.' : ', then uses it.') }
}
/** A ticket merged: its setup change (if any) joins the project's queue of merged changes, which HQ checks one at a time on the new main. A change is applied
 *  only once its check passes; a failed one is the user's to see and the setup stays as it was. Bug 508: one that passed but changes what is started, built
 *  or seeded, or lets the checks see less, waits for the user's OK (answerSetup). The queue and the ask are on disk: a check that was stopped, or lost to a
 *  backend restart, is taken up again at the next merge or the next start (recoverSetupHelpers), and an ask waits for its answer however long that takes. */
export function onMergedSetup(e: HqEvent): void {
  const t = getTicket(String(e.payload.ticket ?? '')), f = t ? getFeature(t.feature_id) : undefined; if (!t || !f) return
  const cur = readSetup(f.repo_id), mine = cur.pending[t.id]
  if (mine) update(f.repo_id, (x) => { const pending = { ...x.pending }; delete pending[t.id]; return { ...x, pending, merged: [...x.merged, { ...mine, ticket_id: t.id }] } })
  void checkMerged(f.repo_id)
}
const checking = new Set<string>()
/** Works through the project's queue of merged changes, oldest first, each on top of the setup as the ones before it left it. */
export async function checkMerged(repoId: string): Promise<void> {
  if (checking.has(repoId)) return; checking.add(repoId)
  try {
    for (;;) {
      const cur = readSetup(repoId), next = cur.merged[0], repo = getRepo(repoId)
      if (!next || !repo) return
      if (cur.asking) return // Bug 508: the change before waits for the user's OK, and this one is checked on top of what they choose (answerSetup goes on)
      if (!cur.setup) { update(repoId, (x) => ({ ...x, merged: x.merged.slice(1) })); continue } // nothing to change any more
      const done = (x: SetupFile): SetupFile => ({ ...x, merged: x.merged.filter((m) => m.ticket_id !== next.ticket_id) })
      const failed = (why: string): void => {
        update(repoId, done); tell(repoId, `${repo.name}: ${next.key} changed how HQ tests the app, and HQ's check of it failed (${why}). HQ kept the setup it had.`)
      }
      await ensureFresh(repoId).catch(() => null)
      // Bug 508: the change's shape is checked again, on the code as merged (the engineer's check was on its own branch, as it was then)
      const recipe = runnableRecipe(row(repoId), repo.path); if (!recipe) { failed('the project has no start steps any more'); continue }
      const base = cur.setup, shaped = checkSetup(mergeSetup(base, next.setup), recipe, repo.path)
      if ('error' in shaped) { failed(shaped.error); continue }
      const candidate: TestSetup = { ...shaped.setup, ...(base.limits ? { limits: base.limits } : {}) }, c = await checkSetupRun(repoId, candidate)
      if (c.stopped) return // stays queued: the next merge or the next start takes it up
      const now = readSetup(repoId) // read again: Claude may have saved a setup, or a Clear may have ended the queue, while HQ checked
      if (!now.merged.some((m) => m.ticket_id === next.ticket_id)) continue
      if (JSON.stringify(now.setup) !== JSON.stringify(base)) continue // checked on a setup that isn't the one in use any more: again, on top of that one
      if (c.problem) { failed(c.problem.split('\n')[0]!); continue }
      const asks = next.ok === setupKey(next.setup) ? [] : setupAsks(base, candidate)
      if (asks.length) {
        update(repoId, (x) => ({ ...done(x), asking: { ticket_id: next.ticket_id, key: next.key, engineer: next.by ?? null, change: next.setup, was: base, setup: candidate, asks,
          at: Date.now(), scenario: c.scenario?.id ?? null } }))
        emit({ agentId: null, source: 'system', kind: 'testsetup.change_asks', payload: { repo: repo.name, ticket: next.ticket_id, key: next.key, asks: asks.map((a) => a.what) } })
        attention(askNotice(repoId), askWords(repo.name, next.key, next.by ?? null, asks))
        return
      }
      update(repoId, (x) => ({ ...done(x), setup: candidate, saved_at: Date.now(), by: next.key, seen: !!next.ok, checked: { ok: true, at: Date.now(), why: null, scenario: c.scenario?.id ?? null } }))
      if (!next.ok) tell(repoId, `${repo.name}: ${next.key} changed how HQ tests the app; HQ checked it. See it under ⚙ in the preview.`, true)
    }
  } finally { checking.delete(repoId) }
}
/** A ticket that won't merge any more takes its change with it. */
export function dropSetupChange(repoId: string, ticketId: string): void {
  if (readSetup(repoId).pending[ticketId]) update(repoId, (x) => { const pending = { ...x.pending }; delete pending[ticketId]; return { ...x, pending } })
}

/** Bug 508: the question, in words: whose change, what it changes, and what HQ does meanwhile. Who answers is the user in every mode: auto mode carries on
 *  merging meanwhile, and tests with the setup it has. */
function askWords(name: string, key: string, engineer: string | null, asks: SetupDiff[]): string {
  return `${name}: ${key}${engineer ? ` (${engineer})` : ''} changed how HQ tests the app: ${asks.map((a) => a.what).join('; ')}. It passed HQ's check, but that `
    + `check can't tell the app from a stand-in, so it waits for your OK under ⚙ in the preview.${asks.some((a) => a.less) ? ' With it HQ\'s checks would see less.' : ''} `
    + 'Until you answer, HQ tests with the setup it has.'
}
/** Ends the change that waits for the user's OK without using it: its notice goes, and the queue behind it goes on. `why`: for the Events tab. */
function endAsk(repoId: string, why: string): void {
  const a = readSetup(repoId).asking; if (!a) return
  update(repoId, (x) => ({ ...x, asking: null })); resolveKind(askNotice(repoId), null)
  emit({ agentId: null, source: 'system', kind: 'testsetup.change_ended', payload: { repo: getRepo(repoId)?.name ?? repoId, ticket: a.ticket_id, key: a.key, why } })
  void checkMerged(repoId)
}
/** Bug 508: the user OKs (`yes`) or refuses the merged change that waits for their OK. `shown`: the ticket and time of the ask the page showed; when it isn't
 *  the one waiting now (another tab answered, Claude replaced the setup), nothing is done and the page is told to look again. An OK on a setup that changed
 *  meanwhile goes back to the head of the queue, marked OK'd, and is checked again on the new one without asking twice. A No keeps the setup as it was;
 *  the TPM (and the engineer, if still at work) hear it once. */
export function answerSetup(repoId: string, yes: boolean, shown: { ticket?: unknown; at?: unknown }): SetupFile {
  const repo = getRepo(repoId); if (!repo) throw new Error('unknown repo')
  notClearing(repoId)
  const f = readSetup(repoId), a = f.asking
  if (!a || a.ticket_id !== shown.ticket || a.at !== shown.at) {
    throw new Error(a ? 'The change waiting for your OK is another one now. Look at it again.' : 'No change to the test setup is waiting for your OK.')
  }
  resolveKind(askNotice(repoId), null)
  emit({ agentId: null, source: 'ui', kind: yes ? 'testsetup.change_approved' : 'testsetup.change_refused',
    payload: { repo: repo.name, ticket: a.ticket_id, key: a.key, asks: a.asks.map((x) => x.what) } })
  let next: SetupFile
  if (!yes) {
    next = update(repoId, (x) => ({ ...x, asking: null }))
    const said = `HQ: the user said no to ${a.key}'s change to how HQ tests ${repo.name} (${a.asks.map((x) => x.what).join('; ')}). HQ keeps testing with the setup it had. `
      + 'If the app really starts differently now, the user can ask Claude to work the test setup out again under ⚙ in the preview.'
    const tpm = liveTpm(repoId), t = getTicket(a.ticket_id), eng = t?.assignee_agent_id ? live(t.assignee_agent_id) : undefined
    for (const to of [tpm, eng]) if (to) sendMessage({ repoId, channel: 'dm', from: 'hq', to: to.id, reason: 'fyi', body: said })
  } else if (JSON.stringify(f.setup) === JSON.stringify(a.was)) {
    next = update(repoId, (x) => ({ ...x, asking: null, setup: a.setup, saved_at: Date.now(), by: a.key, seen: true, checked: { ok: true, at: a.at, why: null, scenario: a.scenario } }))
  } else { // the setup changed meanwhile: this change, OK'd, is checked again on top of the one in use
    next = update(repoId, (x) => ({ ...x, asking: null, merged: [{ ticket_id: a.ticket_id, key: a.key, setup: a.change, at: a.at, by: a.engineer, ok: setupKey(a.change) }, ...x.merged] }))
  }
  void checkMerged(repoId)
  return next
}
/** Bug 508: a Clear ends the changes of the board's tickets: those not merged go with their tickets, and one that waits for the user's OK ends unused. */
export function clearSetupChanges(repoId: string): void {
  const f = readSetup(repoId); if (!f.asking && !Object.keys(f.pending).length) return
  if (f.asking) endAsk(repoId, 'the board was cleared')
  update(repoId, (x) => ({ ...x, pending: {} }))
}
