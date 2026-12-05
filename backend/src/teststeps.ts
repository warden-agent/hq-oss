// The test steps helper (Bug 411): a one-off Claude Code session (the Launch helper's role and lockdown, its own job) that works out how HQ tests a project
// whose tests HQ's own rules can't all run: a frontend beside a Python backend, a backend on Poetry, Django's own test runner, a language the rules have no
// command for. Plain code decides when it is needed (testcensus.ts: test files the command runs nothing of), so a project the rules cover never starts one.
// The helper reads the code in a throwaway worktree, tries things, and calls save_test_steps; HQ then runs the steps for real in its own test sandbox, on
// the commit the helper looked at, and messages it what happened, until every part installs and passes and no test file is left out without a reason, the
// helper calls report_cant_test_steps, or it runs out of saves. Steps that passed are used from then on with no tokens, and shown to the user once
// (teststepsstore.ts). The user's own test command always comes first and never starts a helper.
import fs from 'node:fs'
import path from 'node:path'
import { q } from './db.ts'
import { modelsOf } from './roles.ts'
import { emit } from './events.ts'
import { scrub } from './secrets.ts'
import { attention, resolveKind } from './attention.ts'
import { getRepo, getTicket, notClearing, type Repo } from './records.ts'
import { getAgent, launchAgent, stopAgent, type Agent } from './agents.ts'
import { git } from './reposync.ts'
import { mergeBase } from './conflicts.ts'
import { excludeHqFolders, listWorktrees, seedPackages } from './worktrees.ts'
import { killUnder } from './procs.ts'
import { sendMessage } from './delivery.ts'
import { repush, serial } from './preview.ts'
import { onPath } from './apprun.ts'
import { saveTestCmds } from './heavy.ts'
import { detectTests, exitedAnyway, failReport, filesAt, oddFolders, printed, testBase, testParts, type Failed } from './testrun.ts'
import { countWords, ranCount } from './testcounts.ts'
import { oddName } from './cmdfolder.ts'
import { notRun, notRunWords, ruleParts, type NotRun } from './testcensus.ts'
import { chain, checkSteps, gapKey, hasTests, heldOf, okKey, readSteps, stepsSkip, withOks, writeSteps, type DraftSteps, type SavedSteps, type StepsFile
} from './teststepsstore.ts'
import { askWords, partAsks, type Ask } from './stepsok.ts'
import { ranPart } from './refused.ts'
import { j } from './util.ts'
import { HQ_FOLDERS } from './names.ts'

export const STEPS_SAVES = 4
export const STEPS_WORKTREE = HQ_FOLDERS.steps
const notice = (repoId: string, good = false) => `${good ? 'repo_teststeps_ok' : 'repo_teststeps'}:${repoId}`
/** Bug 499: the helper's last save waits for the user's OK. A kind of its own: it asks the user for something (the page counts it as theirs to do). */
const askNotice = (repoId: string): string => `repo_teststeps_ask:${repoId}`
/** One notice about a project's test steps at a time. Steps that were checked and saved are good news, so they have a kind of their own. */
const tell = (repoId: string, detail: string, good = false): void => {
  resolveKind(notice(repoId, !good), null); resolveKind(askNotice(repoId), null); attention(notice(repoId, good), detail)
}
const untell = (repoId: string): void => { resolveKind(notice(repoId), null); resolveKind(notice(repoId, true), null); resolveKind(askNotice(repoId), null) }
/** The helper's model: Sonnet in every mode, unless on Default the user has set one for it (six layouts on real sessions, 2026-11-25: Sonnet's steps
 *  passed HQ's check). */
const model = (repoId: string): string => modelsOf(repoId).test_steps ?? 'sonnet'
const live = (agentId: string | null | undefined): Agent | undefined => { const a = agentId ? getAgent(agentId) : undefined; return a && a.status !== 'exited' ? a : undefined }
/** The project whose test steps this agent works on. */
function repoOfAgent(agentId: string): string | null {
  const a = getAgent(agentId); if (!a?.repo_id) return null
  return readSteps(a.repo_id).job?.agent_id === agentId ? a.repo_id : null
}
/** Changes what HQ keeps for the project and tells the page. Nothing is written for a project removed from HQ meanwhile: its folder is gone, and must stay gone. */
const update = (repoId: string, fn: (f: StepsFile) => StepsFile): StepsFile => {
  const next = fn(readSteps(repoId)); if (!getRepo(repoId)) return next
  writeSteps(repoId, next); repush(repoId); return next
}
/** Is this agent a test steps helper (so the Launch helper's sweep leaves it alone)? */
export const stepsHelperOf = (repoId: string): string | null => readSteps(repoId).job?.agent_id ?? null
/** Bug 499: does the helper's last save wait for the user's OK? */
export const stepsAsking = (repoId: string): boolean => readSteps(repoId).job?.state === 'asking'

/** What commit `ref` of this project has in test files that HQ would run nothing of, with what it runs now: the saved steps, else its rules. Nothing for a
 *  project with a test command of the user's own: HQ can't tell what that runs, and it is theirs to say. `shaky`: a Python project of the rules' whose setup
 *  they can't be sure of (no uv.lock, and no requirements.txt that names pytest: the rules' `uv sync` and pytest are a guess there; or, Bug 416, a pyproject.toml
 *  that is Poetry's alone, with no [project] table: there `uv sync` passes having installed nothing, not even pytest, whatever uv.lock is left beside it). */
export async function stepsGap(repo: Repo, ref: string, o: { own?: boolean } = {}): Promise<{ runs: string | null; gaps: NotRun[]; shaky: string[]; key: string
  odd?: { dir: string; why: string }[] }> {
  if (o.own !== false && repo.test_cmd?.trim()) return { runs: repo.test_cmd.trim(), gaps: [], shaky: [], key: '' } // own: false = what HQ would run without the user's command
  const files = await filesAt(repo.path, ref).catch(() => [] as string[]), set = new Set(files), has = (p: string) => set.has(p)
  const read = (p: string): string => { try { return fs.readFileSync(path.join(repo.path, p), 'utf8') } catch { return '' } }
  const steps = readSteps(repo.id).steps
  if (steps) { const { gaps, odd } = oddApart(stepsSkip(files, steps, has, read)); return { runs: chain(steps.parts), gaps, shaky: [], key: gapKey(gaps), ...odd } }
  const plan = detectTests(repo.path), parts = plan ? ruleParts(plan.test) : [], { gaps, odd } = oddApart(notRun(files, parts, has, read), oddFolders(repo.path))
  const at = (dir: string, f: string): string => dir === '.' ? f : `${dir}/${f}`
  const poetryOnly = (dir: string): boolean => { const t = read(at(dir, 'pyproject.toml')); return /^\s*\[tool\.poetry[\].]/m.test(t) && !/^\s*\[project\]/m.test(t) }
  const shaky = parts.filter((p) => p.kind === 'python' && ((!has(at(p.dir, 'uv.lock')) && !/^\s*pytest\b/im.test(read(at(p.dir, 'requirements.txt'))))
    || (!has(at(p.dir, 'requirements.txt')) && poetryOnly(p.dir)))).map((p) => p.dir)
  return { runs: plan?.test ?? null, gaps, shaky, key: [gapKey(gaps), ...shaky.map((d) => `${d}:python-setup`)].filter(Boolean).join(','), ...odd }
}
/** Bug 502: the folders at the top with tests that no line HQ builds can name (cmdfolder.ts oddName), apart from the gaps: named with why (`odd`, with the
 *  rules' own such folders, `known`), never a gap a helper is asked about, as the steps it saved couldn't name that folder either (checkSteps). */
function oddApart(all: NotRun[], known: { dir: string; why: string }[] = []): { gaps: NotRun[]; odd: { odd?: { dir: string; why: string }[] } } {
  const odd = new Map(known.map((x) => [x.dir, x]))
  for (const g of all) { const why = g.dir === '.' ? null : oddName(g.dir); if (why && !odd.has(g.dir)) odd.set(g.dir, { dir: g.dir, why }) }
  return { gaps: all.filter((g) => !odd.has(g.dir)), odd: odd.size ? { odd: [...odd.values()] } : {} }
}
/** The package and build tools on HQ's PATH, as the backend (outside any sandbox) sees them. The helper's own sandbox hides the user's home folder, where
 *  many of them live, so `which` there says "not found" for a tool that runs (spike 2026-11-25: it then ignored a uv.lock and installed with pip). */
function toolsLine(): string {
  const all = ['npm', 'pnpm', 'yarn', 'bun', 'uv', 'poetry', 'pdm', 'pipenv', 'python3', 'go', 'cargo', 'mvn', 'gradle', 'bundle', 'composer', 'dotnet', 'mix']
  const there = all.filter((t) => onPath(t)), gone = all.filter((t) => !there.includes(t))
  return `Tools HQ found installed on this computer: ${there.join(', ') || 'none of the ones it looks for'}.${gone.length ? ` Not found: ${gone.join(', ')}.` : ''}`
}
function prompt(repo: Repo, why: 'first' | 'again' | 'gap', gap: Awaited<ReturnType<typeof stepsGap>>, current: SavedSteps | null, ticketKey: string | null,
  install?: Install): string {
  return [`Project: ${repo.name}. Your job this time is the TEST STEPS (the "Test steps" section of your instructions), not the start steps.`, '',
    ...(ticketKey ? [`You are looking at ${mergeBase(repo).name} with ticket ${ticketKey} merged in: the ticket adds tests HQ's steps don't run yet.`] : []),
    ...(install ? [`HQ's own rules install this project's packages with \`${install.cmd}\`, and that failed on ${mergeBase(repo).name} in HQ's sandbox (network on), so HQ `
      + 'can\'t test the project at all. Work out how each part installs with the project\'s own tool, and save that as its install.', printed(install.output), // Bug 500: as output
    ...(repo.test_cmd?.trim() ? ['The user\'s own test command stays what HQ tests with: HQ runs your parts\' installs before it.'] : [])] : []),
    `What HQ runs now: ${gap.runs ? `\`${gap.runs}\`` : 'nothing: its rules found no tests they know how to run'}`,
    ...(gap.gaps.length ? [`Test files that leaves out: ${gap.gaps.map((g) => `${notRunWords(g)}, e.g. ${g.example}`).join('; ')}`] : []),
    ...(gap.shaky.length ? [`HQ's rules can't be sure how the Python project in ${gap.shaky.map((d) => d === '.' ? 'the root' : `${d}/`).join(', ')} installs its packages.`] : []),
    toolsLine(),
    ...(why !== 'first' && current ? ['', 'The steps HQ has now (keep what is still right):', JSON.stringify({ parts: current.parts.map((p) => ({ dir: p.dir, install: p.install, test: p.test })),
      left_out: current.left_out, notes: current.notes }, null, 1)] : []),
  ].join('\n')
}

/** Starts the helper for this project. One at a time per project: in the preview's queue, so a second click (another tab) finds the first one on it.
 *  `sha`: the commit to work on (default: the tip of the project's base branch); `ticketId`: the ticket whose merge that commit is, when it is one. */
export function startStepsHelper(repoId: string, o: Start = {}): Promise<StepsFile> {
  return serial(repoId, () => startOne(repoId, o))
}
/** `install` (Bug 416): HQ's own install step failed on `sha`; that is what the helper is asked about, and what its job remembers having looked at. */
type Start = { why?: 'first' | 'again' | 'gap'; sha?: string; ticketId?: string | null; install?: Install }
type Install = { cmd: string; output: string }
const INSTALL = 'install:' // a job's gap when it was started by a failed install of HQ's rules (Bug 416)
async function startOne(repoId: string, o: Start): Promise<StepsFile> {
  const repo = getRepo(repoId); if (!repo) throw new Error('unknown repo')
  notClearing(repoId)
  const f = readSteps(repoId)
  if (live(f.job?.agent_id)) return f // already on it
  if (repo.empty) throw new Error(`${repo.name} has nothing on ${repo.default_branch} to test yet.`)
  if (f.job?.worktree) await removeWorktree(repo.path, f.job.worktree)
  // Bug 474: the steps are what HQ runs without the user's own command, so with one saved the helper is told the gap HQ has without it, and its job keeps
  // that gap, the one auto-check and stepsReady look up (it kept '', so a stopped helper's folders were offered again). A failed install (Bug 416) is the
  // one job about the user's command: that goes on being what HQ tests with
  const sha = o.sha ?? await git(repo.path, ['rev-parse', mergeBase(repo).ref]), gap = await stepsGap(repo, sha, { own: !!o.install })
  const why = o.why ?? (f.steps ? 'again' : 'first')
  const name = `${STEPS_WORKTREE}${Date.now().toString(36)}`, wt = path.join(repo.path, '.claude', 'worktrees', name)
  await git(repo.path, ['worktree', 'add', '-q', '-b', `hq-teststeps/${name}`, wt, sha])
  await excludeHqFolders(repo.path)
  await seedPackages(repo.path, wt).catch(() => [])
  untell(repoId)
  let a: Agent
  try {
    a = await launchAgent({ role: 'launcher', repoId, model: model(repoId), cwd: repo.path, displayName: `test steps ${repo.name}`, worktreeName: name,
      launchPrompt: prompt(repo, why, gap, f.steps, o.ticketId ? getTicket(o.ticketId)?.key ?? null : null, o.install), repoAllowlist: j<string[]>(repo.network_allowlist, []) }) // it tries installs
  } catch (e) { await removeWorktree(repo.path, wt); throw e }
  const next = update(repoId, (x) => ({ ...x, job: { agent_id: a.id, worktree: wt, saves: 0, state: 'working', started_at: Date.now(), sha, why, ticket_id: o.ticketId ?? null,
    gap: o.install ? `${INSTALL}${o.install.cmd}` : gap.key }, ended: null }))
  emit({ agentId: a.id, source: 'system', kind: 'teststeps.helper_started', payload: { repo: repo.name, why, ...(o.install ? { install: o.install.cmd } : {}) } })
  return next
}

/** Calls made as a helper's job ends, however it ends: what waits for the steps goes on (auto mode's runs, a check the user asked for). */
const waiting = new Map<string, Set<() => void>>()
/** Resolves when this project's helper job is over (at once when there is none). `signal`: stop waiting then, too. */
export function stepsDone(repoId: string, signal?: AbortSignal): Promise<void> {
  if (!readSteps(repoId).job || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const set = waiting.get(repoId) ?? new Set<() => void>(); waiting.set(repoId, set)
    const done = (): void => { set.delete(done); signal?.removeEventListener('abort', done); resolve() }
    set.add(done); signal?.addEventListener('abort', done, { once: true })
  })
}
const checks = new Map<string, AbortController>() // HQ's check of a save under way, by project: ended with the job
/** The helper is done (or gone): stop it, end HQ's check of its last save, delete its worktree, and let go of what waited. `ended`: what the page says next.
 *  `byUser`: the user stopped it (Bug 417): its Events tab says so. */
export async function finishSteps(repoId: string, ended: StepsFile['ended'], byUser = false): Promise<void> {
  const f = readSteps(repoId), repo = getRepo(repoId)
  checks.get(repoId)?.abort(); checks.delete(repoId)
  if (!f.job) return
  resolveKind(askNotice(repoId), null) // Bug 499: a save that waited for the user's OK goes with its helper
  const gap = f.job.gap // a job that ended with no steps: its gap has been looked at, so it doesn't start another helper by itself
  update(repoId, (x) => ({ ...x, job: null, ended, ...(ended ? { looked: [...x.looked.filter((l) => l.gap !== gap), { gap, at: Date.now(), result: ended.state }].slice(-20) } : {}) }))
  if (live(f.job.agent_id)) await stopAgent(f.job.agent_id, 'test steps helper done').catch(() => {})
  if (repo) await removeWorktree(repo.path, f.job.worktree)
  emit({ agentId: f.job.agent_id, source: 'system', kind: 'teststeps.helper_done',
    payload: { repo: repo?.name ?? repoId, state: ended?.state ?? 'saved', note: ended?.note ?? null, ...(byUser ? { by: 'user' } : {}) } })
  for (const go of [...(waiting.get(repoId) ?? [])]) go()
}
async function removeWorktree(repoPath: string, wt: string): Promise<void> {
  await killUnder(wt).catch(() => [])
  await git(repoPath, ['worktree', 'unlock', wt]).catch(() => {}) // Claude Code locks the worktree it runs in
  await git(repoPath, ['worktree', 'remove', '--force', wt]).catch(() => { fs.rmSync(wt, { recursive: true, force: true }) })
  await git(repoPath, ['worktree', 'prune']).catch(() => {})
  await git(repoPath, ['branch', '-D', `hq-teststeps/${path.basename(wt)}`]).catch(() => {})
}

/** HQ's check of test steps, for real: on commit `sha`, every part installs (network on) and passes (network off) in the test sandbox, each part runs at
 *  least one test where HQ can read a count, and every test file HQ can see is under a part or in left_out. Null when it passed, else what's wrong, in words
 *  the helper can act on. `words`: what each part did, for the helper and the user. */
export async function checkStepsRun(repo: Repo, steps: DraftSteps, sha: string, signal: AbortSignal): Promise<{ problem: string | null; words: string; stopped?: boolean }> {
  const all = steps.parts.map((p) => ({ ...p, tests: false, engineers: true })) // every part runs here, whatever the commit holds
  const r = await testBase(repo.path, sha, `steps-${repo.id.slice(-6)}`, null, signal, { repoId: repo.id, ticketId: null, what: 'steps_check' }, { steps: { parts: all } })
  if (r.kind === 'stopped' || signal.aborted) return { problem: 'HQ\'s check was stopped', words: '', stopped: true }
  if (r.kind === 'error') return { problem: r.why, words: '' }
  if (r.kind === 'fail') return { problem: `\`${r.test}\` failed${r.hung ? ' (it ran out of time)' : exitedAnyway(r)}.${r.hid ?? ''} ${printed(failReport(r, 3000))}`, words: '' } // hid: Bug 559
  if (r.kind !== 'pass') return { problem: `HQ couldn't run the steps (${r.kind})`, words: '' }
  const none = (r.parts ?? []).find((p) => p.counts && ranCount(p.counts) === 0)
  if (none) return { problem: `\`${none.cmd}\` passed but ran no tests: its command has to run that folder's test suite`, words: '' }
  const files = await filesAt(repo.path, sha).catch(() => [] as string[]), set = new Set(files)
  const gaps = stepsSkip(files, { parts: all, left_out: steps.left_out }, (p) => set.has(p), (p) => { try { return fs.readFileSync(path.join(repo.path, p), 'utf8') } catch { return '' } })
  if (gaps.length) return { problem: `every part passed, but these test files are run by no part and aren't in left_out: ${gaps.map((g) => `${notRunWords(g)}, e.g. ${g.example}`).join('; ')}. `
    + 'Add a part for each, or list it in left_out with the reason', words: '' }
  const prints = new Map((r.names.parts ?? []).map((p) => [p.dir, p.prints]))
  const words = (r.parts ?? []).map((p) => `\`${p.cmd}\`: ${p.counts ? countWords(p.counts) : 'passed (HQ couldn\'t read a test count from its output)'}; `
    + (prints.get(p.dir) ? 'HQ can read each test\'s name' : 'HQ can\'t read each test\'s name from this output (fine when the runner has no such output)')).join('\n')
  return { problem: null, words }
}

type Result = { ok: boolean; text: string }
/** save_test_steps: checks the steps' shape at once, then for real in the background; the helper hears how that went as a message. */
export function saveTestSteps(agent: Agent, input: unknown): Result {
  const repoId = repoOfAgent(agent.id), repo = repoId ? getRepo(repoId) : undefined, f = repoId ? readSteps(repoId) : null
  if (!repoId || !repo || !f?.job) return { ok: false, text: 'HQ is not waiting for test steps from you. Stop here.' }
  if (f.job.state === 'checking') return { ok: false, text: 'HQ is still checking your last steps. End your turn; its message will come.' }
  if (f.job.state === 'asking') return { ok: false, text: 'Your last steps wait for the user\'s OK. End your turn; HQ messages you when they answer.' }
  const checked = checkSteps(input, f.job.worktree)
  if ('error' in checked) return { ok: false, text: `Not saved: ${checked.error}. Fix it and call save_test_steps again.` }
  const saves = f.job.saves + 1
  if (saves > STEPS_SAVES) {
    tell(repoId, `${repo.name}: Claude tried ${STEPS_SAVES} times and couldn't work out test steps that pass in HQ's sandbox. HQ tests it with what it had.`)
    setTimeout(() => { void finishSteps(repoId, { state: 'failed', note: `Claude tried ${STEPS_SAVES} times and couldn't get steps that pass in HQ's sandbox.`, at: Date.now() }) }, 1500)
    return { ok: false, text: `That was save ${saves}; HQ allows ${STEPS_SAVES}. HQ stops you now and tells the user.` }
  }
  // Bug 499: a command HQ doesn't run by itself (an install that isn't only the package manager's, a test that isn't a plain run) waits for the user's OK,
  // in every mode. One the user OK'd already, word for word in its folder (in this job, or in the steps in use), isn't asked again
  const draft: DraftSteps = { ...checked.steps, parts: withOks(withOks(checked.steps.parts, f.job.oked ?? []), okKeysOf(f)) }
  const asks = partAsks(draft.parts, f.job.worktree)
  emit({ agentId: agent.id, source: 'system', kind: 'teststeps.saved', payload: { repo: repo.name, saves, steps: checked.steps, ...(asks.length ? { asks } : {}) } })
  if (asks.length) {
    update(repoId, (x) => ({ ...x, job: x.job ? { ...x.job, saves, state: 'asking', draft, asks } : x.job }))
    attention(askNotice(repoId), `${repo.name}: Claude worked out test steps, and HQ runs them only once you OK ${asks.length === 1 ? 'this' : 'these'}: `
      + `${asks.map(askWords).join('; ')}. OK or refuse in the Auto box.`)
    return { ok: true, text: `Saved, but HQ doesn't run these steps yet: ${asks.map(askWords).join('; ')}. HQ runs an install by itself only when it is just the `
      + 'package manager installing what that folder lists, and a test command only when it is a plain run of the test runner, so it asks the user first. '
      + 'End your turn; HQ messages you when they answer.' }
  }
  update(repoId, (x) => ({ ...x, job: x.job ? { ...x.job, saves, state: 'checking' } : x.job }))
  void checkDraft(repoId, agent.id, draft)
  return { ok: true, text: 'Saved. HQ now runs the steps for real in its own sandbox: each part\'s install, then its tests. End your turn; the result comes to you as a message.' }
}
/** The commands of the steps in use that the user OK'd, as okKeys. */
const okKeysOf = (f: StepsFile): string[] => (f.steps?.parts ?? []).flatMap((p) => (p.ok ?? []).map((c) => okKey(p.dir, c)))
/** Bug 499: the user OKs (`yes`) or refuses the commands that wait for their OK: the helper's last save (HQ then checks it as any other, and the helper hears
 *  how it went), else the steps in use (saved before HQ asked). `cmds`: the commands the page showed; when they aren't the ones waiting now (the helper's
 *  job ended, or another tab answered), nothing is done and the page is told to look again. */
export function answerSteps(repoId: string, yes: boolean, cmds: unknown): StepsFile {
  const repo = getRepo(repoId); if (!repo) throw new Error('unknown repo')
  const f = readSteps(repoId), job = f.job, asking = job?.state === 'asking' && job.draft ? job : null
  const waiting: Ask[] = asking ? asking.asks ?? [] : heldOf(f, repo.path, !!repo.test_cmd?.trim())
  const shown = Array.isArray(cmds) ? cmds.map(String) : null
  if (!waiting.length || !shown || shown.length !== waiting.length || waiting.some((a, i) => a.cmd !== shown[i])) {
    throw new Error(waiting.length ? 'The steps waiting for your OK changed. Look at them again.' : 'No test steps are waiting for your OK.')
  }
  const keys = waiting.map((a) => okKey(a.dir, a.cmd))
  if (!asking) { // the steps in use: an OK marks their commands; a No leaves them as they are (Work it out again asks Claude for others)
    if (!yes) throw new Error('Nothing to refuse: press Work it out again for other steps.')
    emit({ agentId: null, source: 'ui', kind: 'teststeps.approved', payload: { repo: repo.name, cmds: waiting.map((a) => a.cmd), saved: true } })
    return update(repoId, (x) => ({ ...x, steps: x.steps ? { ...x.steps, parts: withOks(x.steps.parts, keys) } : x.steps }))
  }
  resolveKind(askNotice(repoId), null)
  const helper = live(asking.agent_id)
  if (!yes) {
    emit({ agentId: asking.agent_id, source: 'ui', kind: 'teststeps.refused', payload: { repo: repo.name, cmds: waiting.map((a) => a.cmd) } })
    const next = update(repoId, (x) => ({ ...x, job: x.job ? { ...x.job, state: 'working', draft: null, asks: [] } : x.job }))
    if (helper) sendMessage({ channel: 'dm', from: 'hq', to: asking.agent_id, reason: 'fyi', body: `The user said no to: ${waiting.map(askWords).join('; ')}. HQ ran nothing `
      + `of your last save (save ${asking.saves} of ${STEPS_SAVES}). Save steps whose installs are only the project's package manager installing what each folder `
      + 'lists (npm ci, uv sync, poetry install, a .venv then pip install -r a file of the folder\'s, go mod download, cargo fetch) and whose test commands are a '
      + 'plain run of the test runner, or call report_cant_test_steps.' })
    return next
  }
  const oked = [...new Set([...(asking.oked ?? []), ...keys])], steps: DraftSteps = { ...asking.draft!, parts: withOks(asking.draft!.parts, oked) }
  emit({ agentId: asking.agent_id, source: 'ui', kind: 'teststeps.approved', payload: { repo: repo.name, cmds: waiting.map((a) => a.cmd) } })
  const next = update(repoId, (x) => ({ ...x, job: x.job ? { ...x.job, state: 'checking', draft: null, asks: [], oked } : x.job }))
  void checkDraft(repoId, asking.agent_id, steps)
  return next
}
/** Did this agent's session run the part `test` of folder `dir` (it ran, pass or fail: Claude Code didn't refuse it, and its sandbox could start it)? Bug 499:
 *  read with the shared shell reader (refused.ts ranPart), not as a substring: `echo "npm test"` ran no tests. */
export function ranInSession(agentId: string, dir: string, test: string, worktree: string): boolean {
  if (!test.trim()) return false
  return q<{ payload: string }>("SELECT payload FROM events WHERE agent_id = ? AND kind IN ('hook.PostToolUse:Bash', 'hook.PostToolUseFailure:Bash') AND payload LIKE '%\"ran\":%'", agentId)
    .some((e) => ranPart(scrub(j<{ ran?: string }>(e.payload, {}).ran ?? ''), dir, scrub(test), worktree)) // Bug 505: kept with its secrets hidden
}
async function checkDraft(repoId: string, agentId: string, steps: DraftSteps): Promise<void> {
  const repo0 = getRepo(repoId), job = readSteps(repoId).job; if (!repo0 || !job) return
  const stop = new AbortController(); checks.get(repoId)?.abort(); checks.set(repoId, stop)
  const c = await checkStepsRun(repo0, steps, job.sha, stop.signal).catch((e) => ({ problem: `HQ's check broke off: ${(e as Error).message}`, words: '' }))
  if (checks.get(repoId) === stop) checks.delete(repoId)
  const f = readSteps(repoId), repo = getRepo(repoId)
  if (!repo || f.job?.agent_id !== agentId) return // stopped or replaced meanwhile
  const helper = live(agentId)
  if (c.problem) {
    update(repoId, (x) => ({ ...x, job: x.job ? { ...x.job, state: 'working' } : x.job }))
    if (helper) sendMessage({ channel: 'dm', from: 'hq', to: agentId, reason: 'fyi', body: `HQ's check of your test steps failed (save ${f.job.saves} of ${STEPS_SAVES}): ${c.problem}\n\n`
      + 'Fix the steps and call save_test_steps again, or call report_cant_test_steps.' })
    return
  }
  const files = await filesAt(repo.path, f.job.sha).catch(() => [] as string[])
  // Which parts an engineer's session can run: one the helper ran in its own session (the same sandbox), and one HQ's rules build themselves, which
  // engineers ran before there were steps (a helper often doesn't try `npm test` again: seen on a real session, 2026-11-25). Any other is HQ's alone
  const rules = detectTests(f.job.worktree)?.test ?? '', known = new Set((testParts(rules) ?? (rules ? [{ dir: '.', run: rules }] : [])).map((p) => `${p.dir}\0${p.run}`))
  const saved: SavedSteps = { ...steps, parts: steps.parts.map((p) => ({ ...p, tests: hasTests(files, p.dir),
    engineers: ranInSession(agentId, p.dir, p.test, f.job!.worktree) || known.has(`${p.dir}\0${p.test}`) })) }
  update(repoId, (x) => ({ ...x, steps: saved, saved_at: Date.now(), by: 'Claude (test steps)', seen: false, checked: { sha: f.job!.sha, at: Date.now() } }))
  saveTestCmds() // the turn gate knows the new commands, also while HQ is down
  const left = saved.left_out.length ? ` Left out: ${saved.left_out.map((l) => `${l.path} (${l.why})`).join('; ')}.` : ''
  tell(repoId, `${repo.name}: Claude worked out how HQ tests it, and HQ checked the steps in its sandbox: \`${chain(saved.parts)}\`.${left} See them in the Auto box.`, true)
  emit({ agentId, source: 'system', kind: 'teststeps.checked', payload: { repo: repo.id, name: repo.name, cmd: chain(saved.parts), left_out: saved.left_out.length } })
  if (helper) sendMessage({ channel: 'dm', from: 'hq', to: agentId, reason: 'fyi', body: `HQ's check passed:\n${c.words}\nHQ saved your steps and ends your session now; do nothing else.` })
  update(repoId, (x) => ({ ...x, looked: [...x.looked.filter((l) => l.gap !== f.job!.gap), { gap: f.job!.gap, at: Date.now(), result: 'saved' as const }].slice(-20) }))
  setTimeout(() => { void finishSteps(repoId, null) }, 3000)
}

/** report_cant_test_steps: no test of this project can be run in HQ's sandbox (it needs a database server, an account). The user hears why. */
export function cantSteps(agent: Agent, reason: string): Result {
  const repoId = repoOfAgent(agent.id), repo = repoId ? getRepo(repoId) : undefined; if (!repoId || !repo) return { ok: false, text: 'HQ is not waiting on you any more.' }
  tell(repoId, `${repo.name}: Claude couldn't work out test steps HQ can run: ${reason} HQ tests it with what it had.`)
  setTimeout(() => { void finishSteps(repoId, { state: 'cant', note: reason, at: Date.now() }) }, 1500)
  return { ok: true, text: 'Told the user. HQ ends this session now.' }
}
/** The user stops the helper, or says they've seen the steps. */
export async function dismissSteps(repoId: string): Promise<StepsFile> {
  if (!getRepo(repoId)) throw new Error('unknown repo') // Bug 526: as dismissSetup
  untell(repoId)
  if (readSteps(repoId).job) await finishSteps(repoId, { state: 'failed', note: YOU_STOPPED, at: Date.now() }, true)
  return update(repoId, (x) => ({ ...x, seen: true }))
}
/** The words a helper the user stopped ends with (its gap counts as looked at, so the next test doesn't start another one by itself). */
const YOU_STOPPED = 'You stopped Claude before it finished.'
/** A helper that exited by itself, was lost, or was stopped from its Agent tab (`stoppedWhy` 'user', Bug 417: it ends as the Auto box's Stop Claude does). */
export function onStepsAgentGone(agentId: string | null, stoppedWhy: string | null = null): void {
  const repoId = agentId ? repoOfAgent(agentId) : null; if (!repoId) return
  if (stoppedWhy === 'user') { void finishSteps(repoId, { state: 'failed', note: YOU_STOPPED, at: Date.now() }, true); return }
  void finishSteps(repoId, { state: 'failed', note: 'Claude stopped before it finished.', at: Date.now() })
}
/** On backend start: helpers that didn't survive the restart are finished (a check in flight was lost with the backend), and worktrees nobody owns go. */
export async function recoverStepsHelpers(repos: Repo[]): Promise<void> {
  for (const r of repos) {
    const f = readSteps(r.id)
    if (f.job && (!live(f.job.agent_id) || f.job.state === 'checking')) await finishSteps(r.id, { state: 'failed', note: 'HQ restarted while Claude was working it out.', at: Date.now() })
    const keep = readSteps(r.id).job?.worktree
    for (const w of await listWorktrees(r.path).catch(() => [])) if (path.basename(w.path).startsWith(STEPS_WORKTREE) && w.path !== keep) await removeWorktree(r.path, w.path)
  }
}

/** Before HQ tests commit `sha` of this project: are its test steps settled? `ready`: test with what there is (the user's command, saved steps, or the
 *  rules: nothing is left out, or a helper has already looked at what is). `working`: a helper is on it now (this call may have started it): wait for
 *  stepsDone, then ask again. Started at most once for the same gap; the user's "Work it out again" is what asks twice. */
export async function stepsReady(repo: Repo, sha: string, o: { ticketId?: string | null } = {}): Promise<'ready' | 'working'> {
  const f = readSteps(repo.id)
  if (repo.test_cmd?.trim()) return f.job?.gap.startsWith(INSTALL) ? 'working' : 'ready' // the user's command runs after the install it works out (Bug 416)
  if (f.job) return 'working'
  const gap = await stepsGap(repo, sha)
  if (!gap.key || f.looked.some((l) => l.gap === gap.key)) return 'ready'
  try { await startStepsHelper(repo.id, { why: f.steps ? 'gap' : 'first', sha, ticketId: o.ticketId ?? null }) } catch (e) {
    emit({ agentId: null, source: 'system', kind: 'teststeps.not_started', payload: { repo: repo.name, error: (e as Error).message } })
    return 'ready' // being cleared, or the launch failed: HQ tests with what it has
  }
  return readSteps(repo.id).job ? 'working' : 'ready'
}

/** Bug 416: HQ's own rules couldn't install the project's packages on commit `sha` (a uv.lock uv can't read, a tool that isn't
 *  installed), with no saved steps. A repair ticket can only change the test command, not that install, so it would fail the same way until auto stops.
 *  The helper works out steps with installs of their own instead (with the user's own command, their installs run before it). `working`: a helper is on it
 *  now, and the user is told why; `ready`: nothing was started, because it's another failure, a helper already looked at this install, or it couldn't start. */
export async function stepsForInstall(repo: Repo, sha: string, b: Failed): Promise<'ready' | 'working'> {
  if (!b.rulesInstall) return 'ready'
  const f = readSteps(repo.id); if (f.job) return 'working'
  if (f.looked.some((l) => l.gap === `${INSTALL}${b.test}`)) return 'ready'
  try { await startStepsHelper(repo.id, { sha, install: { cmd: b.test, output: failReport(b, 2000) } }) } catch (e) {
    emit({ agentId: null, source: 'system', kind: 'teststeps.not_started', payload: { repo: repo.name, error: (e as Error).message } })
    return 'ready'
  }
  if (!readSteps(repo.id).job) return 'ready'
  tell(repo.id, `${repo.name}: HQ couldn't install its packages on ${mergeBase(repo).name} with its own rule (\`${b.test}\`), so it can't test anything yet. A repair ticket `
    + 'can\'t change that step, so Claude is working out how this project installs and runs its tests instead (once, a few minutes).')
  return 'working'
}
