// Live preview: HQ runs a repo's app from its checkout (normally main) in tmux session hq-preview-<repoId> and tells the UI
// where it answers. The user starts it once; it restarts after a merge and is picked up again after a backend restart.
// Bug 495: it runs as the user's own app would, outside HQ's sandbox, with HQ's environment and the project's settings and data. So code auto mode merges
// (that nobody may have read) doesn't start on the user's machine by itself: HQ stops the app before auto mode's merge (a merge changes the checkout's files
// under it, and a dev server's watcher would run them at once), and the pane says what merged and offers Start (setting preview_after_auto).
// Try it (Bug 22): it can run a finished ticket's worktree instead, with a copy of main's data, until the user goes back to main,
// the ticket merges or it stops waiting for the merge. Bug 518: that copy (the user's .env, .npmrc, databases) is in the worktree only while the app runs
// it there and no agent works there: every way the try ends takes it out again, and so does an engineer's start in that worktree.
// What to run is the repo's launch recipe (worked out once by the Launch helper and OK'd by the user, or the user's own ⚙
// command); the supervisor (supervise.mjs) runs its parts in the pane. The rules (recipe, installs, ports, framing) are in apprun.ts.
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULTS, PATHS, PORTS } from './config.ts'
import { getSetting, one, q, run, now } from './db.ts'
import { emit, patch, type HqEvent } from './events.ts'
import { assignPorts, commandRecipe, commandWarning, detectCommand, frameBlocked, installLeftovers, PREVIEW_PORTS, portBusy, printedPorts, recipeProblem, refusedWords, runScript, supervisorSpec,
  httpReply, ownInstall, testPorts, type Recipe, type Refusal } from './apprun.ts'
import { badPort } from './badports.ts'
import { allProcs, groupPids, lineOf, pgidOf, portHolders, sameGroup, stillThere, whoAnswers, whose, zombie, type Holder, type Whose } from './procs.ts'
import { copyPorts, handing, oneChoice } from './copyports.ts'
import { markFor, runOver, runStarting, sweepNow } from './leftovers.ts'
import { git } from './reposync.ts'
import { getFeature, getRepo, getTicket, repos, type Repo, type Ticket, notClearing } from './records.ts'
import { syncRepo } from './repos.ts'
import { shq, sleep } from './util.ts'
import { excludeLeftovers } from './worktrees.ts'
import { copyMainData, mainDataNames, notCopied, removeCopies, sameAsMain, tryable, type Copied } from './trydata.ts'
import { setupView } from './testsetupstore.ts'
import { stepsView } from './teststepsstore.ts'
import * as tmux from './tmux.ts'

export type PreviewStatus = 'stopped' | 'starting' | 'running' | 'crashed'
export type Preview = {
  id: string; command: string | null; status: PreviewStatus; detail: string | null; port: number | null; url: string | null
  frameable: number | null; branch: string | null; head: string | null; started_at: number | null; updated_at: number; ticket_id: string | null
  recipe: string | null; draft_recipe: string | null; helper_agent_id: string | null; helper_state: string | null; helper_note: string | null; helper_saves: number
  helper_worktree: string | null; port_holders: string | null; helper_ticket_id: string | null; helper_ports: string | null
  /** Bug 215: HQ is ending this run (kept before anything is signalled): for the user's Stop (Clear and Remove too) or to start it again. */
  stopping: Stopping | null
  /** Bug 351: the `started_at` of HQ's first run of the steps the user OK'd for the Launch helper (null until it starts), for a restart during it. */
  helper_run: number | null
  /** Bug 495: JSON Held: what merged into main since HQ stopped the app for auto mode's merge, which it hasn't run. */
  held: string | null
}
/** Bug 495: the tickets merged since HQ stopped the app for auto mode's merge (by key, oldest first), when the first was held, and whether the app was running
 *  then (`ran`: a merge that doesn't go through starts it again, main being as it was). */
export type Held = { keys: string[]; at: number; ran?: boolean }
export type Stopping = 'stop' | 'restart'
/** A program on one of the recipe's fixed ports (Bug 42), and whose it is. */
export type PortHolder = Holder & Whose & { port: number; part: string }
const COLS = ['id', 'command', 'status', 'detail', 'port', 'url', 'frameable', 'branch', 'head', 'started_at', 'updated_at', 'ticket_id',
  'recipe', 'draft_recipe', 'helper_agent_id', 'helper_state', 'helper_note', 'helper_saves', 'helper_worktree', 'port_holders', 'helper_ticket_id', 'stopping',
  'helper_ports', 'helper_run', 'held'] as const

export const previewSession = (repoId: string): string => `hq-preview-${repoId}`
export const row = (repoId: string): Preview | undefined => one<Preview>('SELECT * FROM previews WHERE id = ?', repoId)
const blank = (repoId: string): Preview => ({
  id: repoId, command: null, status: 'stopped', detail: null, port: null, url: null, frameable: null, branch: null, head: null, started_at: null, updated_at: 0,
  ticket_id: null, recipe: null, draft_recipe: null, helper_agent_id: null, helper_state: null, helper_note: null, helper_saves: 0, helper_worktree: null, port_holders: null, helper_ticket_id: null,
  stopping: null, helper_ports: null, helper_run: null, held: null,
})
/** The ports a Launch helper was given for its test runs (Bug 226); [] when it has none. */
export function helperPorts(p: Pick<Preview, 'helper_ports'> | undefined): number[] {
  try { const v: unknown = JSON.parse(p?.helper_ports ?? '[]'); return Array.isArray(v) ? v.filter((n): n is number => Number.isInteger(n)) : [] } catch { return [] }
}
/** Every live Launch helper's test ports but `repoId`'s own (its run stops that helper's test servers first). */
export const helperPortsHeld = (repoId: string | null = null): number[] =>
  q<Preview>('SELECT * FROM previews WHERE helper_agent_id IS NOT NULL AND helper_ports IS NOT NULL').filter((p) => p.id !== repoId).flatMap((p) => helperPorts(p))
const parse = (json: string | null): Recipe | null => { try { return json ? JSON.parse(json) as Recipe : null } catch { return null } }
/** What Launch runs: the user's own ⚙ command, else the recipe they OK'd; null when there's neither (the Launch helper is next). */
export function runnableRecipe(p: Preview | undefined, cwd: string): Recipe | null {
  return p?.command ? commandRecipe(p.command, cwd) : parse(p?.recipe ?? null)
}
/** Thrown when there's nothing to run yet: no ⚙ command and no OK'd recipe. */
export class NeedsSetup extends Error {}
/** Thrown when the OK'd recipe's install fails today's lockfile check in this checkout (Bug 156: saved before the check, or a
 *  lockfile came or went since). `reason`: the check's words, for the helper that fixes the steps, and the lockfile it names. */
export class StepsOutdated extends Error { reason: Refusal; constructor(msg: string, reason: Refusal) { super(msg); this.reason = reason } }
/** One repo's preview as the UI sees it: the saved row (or "stopped") with its recipes parsed, and the root npm script HQ
 *  would suggest for ⚙ (a hint only: it no longer starts anything by itself). */
type PreviewView = Omit<Preview, 'recipe' | 'draft_recipe' | 'port_holders' | 'helper_ports' | 'held'> & {
  /** Bug 495: what merged since HQ stopped the app for auto mode's merge; null when nothing is held. */
  held: Held | null
  recipe: Recipe | null; draft_recipe: Recipe | null; port_holders: PortHolder[] | null; auto_command: string | null; default_branch: string; path: string
  /** The ports the Launch helper was given for its test runs (Bug 226); null with no helper (or one from before). */
  helper_ports: number[] | null
  /** The Launch helper's ticket (Bug 46), by key. */
  helper_ticket_key: string | null
  /** How HQ tests this app (testsetupstore.ts), and its helper. */
  test_setup: ReturnType<typeof setupView>
  /** How HQ tests this project when its rules can't run every test (teststepsstore.ts, Bug 411), and its helper. */
  test_steps: ReturnType<typeof stepsView>
  /** Bug 316: what the user's own ⚙ command would do to the lockfile, checked in the checkout it runs in; null when fine or with no command. */
  command_warning: string | null }
const holdersOf = (json: string | null): PortHolder[] | null => { try { return json ? JSON.parse(json) as PortHolder[] : null } catch { return null } }
export const heldOf = (p: Pick<Preview, 'held'> | undefined): Held | null => {
  try { const h = JSON.parse(p?.held ?? 'null') as Held | null; return h && Array.isArray(h.keys) && h.keys.length ? h : null } catch { return null }
}
export function previewView(repo: Repo): PreviewView {
  const p = row(repo.id) ?? blank(repo.id), t = p.ticket_id ? getTicket(p.ticket_id) : undefined, cwd = t?.worktree_path ?? repo.path
  return { ...p, recipe: parse(p.recipe), draft_recipe: parse(p.draft_recipe), port_holders: holdersOf(p.port_holders), helper_ports: p.helper_ports ? helperPorts(p) : null, held: heldOf(p),
    auto_command: detectCommand(repo.path), default_branch: repo.default_branch, path: cwd,
    helper_ticket_key: p.helper_ticket_id ? getTicket(p.helper_ticket_id)?.key ?? null : null, test_setup: setupView(repo.id), test_steps: stepsView(repo.id, repo.path, !!repo.test_cmd?.trim()),
    command_warning: p.command ? commandWarning(p.command, cwd) : null }
}
/** Sends the UI the repo's preview again: something it shows besides the row changed (the test setup). */
export function repush(repoId: string): void { const repo = getRepo(repoId); if (repo) patch('preview', repoId, previewView(repo)) }
export const previews = () => repos().map(previewView)
/** Saves and sends the UI the whole row (a patch for a row the UI hasn't seen would otherwise arrive half-filled). */
export function save(repoId: string, fields: Partial<Preview>): void {
  if (!getRepo(repoId)) return // removed from HQ while something was on its way: it would come back as a row with no project
  const next: Preview = { ...(row(repoId) ?? blank(repoId)), ...fields, updated_at: now() }
  run(`INSERT OR REPLACE INTO previews(${COLS.join(', ')}) VALUES (${COLS.map(() => '?').join(',')})`, ...COLS.map((k) => next[k]))
  const repo = getRepo(repoId); if (repo) patch('preview', repoId, previewView(repo))
  // Bug 518: the app no longer runs (stopped, crashed, a start that failed): a try's copy comes out, once the job under way in the queue is over
  if ((fields.status === 'stopped' || fields.status === 'crashed') && tried(repoId)) void serial(repoId, () => settleTry(repoId)).catch(() => {})
}

/** Bug 518: what Try it copied into a ticket's worktree (copyMainData), kept in HQ's own folder for the project before the first file lands (`names` null
 *  until the copy is done: then whatever main has to copy now, `files` being the recipe's deeper ones, is taken out), so every way the try ends finds it,
 *  after a backend restart too. One per project: the preview tries one ticket at a time. */
type Tried = { ticket: string; worktree: string; names: string[] | null; files: string[] }
const triedFile = (repoId: string): string => path.join(PATHS.home, 'previews', repoId, 'tried.json')
export function tried(repoId: string): Tried | null {
  try {
    const t = JSON.parse(fs.readFileSync(triedFile(repoId), 'utf8')) as Tried
    return typeof t?.ticket === 'string' && typeof t.worktree === 'string' ? { ...t, names: Array.isArray(t.names) ? t.names : null, files: Array.isArray(t.files) ? t.files : [] } : null
  } catch { return null }
}
function keepTried(repoId: string, t: Tried | null): void {
  if (!t) { fs.rmSync(triedFile(repoId), { force: true }); return }
  fs.mkdirSync(path.dirname(triedFile(repoId)), { recursive: true }); fs.writeFileSync(triedFile(repoId), JSON.stringify(t), { mode: 0o600 })
}
const runsTicket = (p: Preview | undefined, ticketId: string): boolean => p?.ticket_id === ticketId && (p.status === 'starting' || p.status === 'running')
/** Bug 518: takes the try's copy out of its worktree and forgets it. Called in the project's queue (`serial`), once the app that used it has ended. */
async function dropCopy(repoId: string): Promise<string[]> {
  const t = tried(repoId); if (!t) return []
  const repo = getRepo(repoId), names = t.names ?? (repo ? await mainDataNames(repo.path, t.files) : [])
  const gone = fs.existsSync(t.worktree) ? await removeCopies(t.worktree, names) : []
  keepTried(repoId, null)
  if (gone.length) emit({ agentId: null, source: 'system', kind: 'preview.copy_removed', payload: { repo: repo?.name ?? repoId, ticket: getTicket(t.ticket)?.key ?? null, removed: gone } })
  return gone
}
/** Bug 518: the copy goes unless the app runs its ticket right now. */
async function settleTry(repoId: string): Promise<void> {
  const t = tried(repoId); if (t && !runsTicket(row(repoId), t.ticket)) await dropCopy(repoId)
}
/** Tickets an engineer is about to start or go back to work on (leaveTry until its `done`): no try of them starts meanwhile. */
const coming = new Map<string, number>()
/** Bug 518: may `ticketId` be tried now? Not while an engineer of it runs: the copy of the user's settings and data would sit where it works. tickets.ts
 *  sets the real check (a finished ticket's engineer that HQ would stop in a moment anyway is stopped now); until then, no live engineer. */
let tryGate = async (ticketId: string): Promise<boolean> =>
  !one("SELECT 1 AS x FROM agents WHERE role = 'engineer' AND status != 'exited' AND ticket_id = ?", ticketId)
export const setTryGate = (gate: (ticketId: string) => Promise<boolean>): void => { tryGate = gate }
/** Bug 518: an engineer is about to work in `t`'s worktree (`wt`; a start, a resume, a send-back). The app stops running from there first (back on main,
 *  as the watch does when a ticket stops waiting for its merge, or stopped while auto mode's merges wait: Bug 495), then HQ's copy of the user's settings
 *  and data comes out, and with it any copy an older HQ left there with no record (a file byte for byte main's). No try of it starts until `done`. */
export async function leaveTry(t: Ticket, wt: string | null, why: string): Promise<() => void> {
  coming.set(t.id, (coming.get(t.id) ?? 0) + 1)
  const done = () => { const n = (coming.get(t.id) ?? 1) - 1; if (n > 0) coming.set(t.id, n); else coming.delete(t.id) }
  try {
    const repoId = getFeature(t.feature_id)?.repo_id, repo = repoId ? getRepo(repoId) : undefined; if (!repoId || !repo) return done
    if (runsTicket(row(repoId), t.id)) {
      if (!heldOf(row(repoId))) await startPreview(repoId, `back on main: ${why}`, { ticket: null }).catch(() => {}) // startPreview wrote the preview.error
      if (runsTicket(row(repoId), t.id) || row(repoId)?.ticket_id === t.id) {
        await stopPreview(repoId)
        save(repoId, { ticket_id: null, detail: `Stopped: ${why}. Start runs ${repo.default_branch}.` })
      }
    }
    await serial(repoId, async () => {
      if (tried(repoId)?.ticket === t.id) await dropCopy(repoId)
      if (!wt || !fs.existsSync(wt)) return
      const names = await mainDataNames(repo.path, runnableRecipe(row(repoId), repo.path)?.worktree_files ?? [])
      const gone = await removeCopies(wt, sameAsMain(repo.path, wt, names))
      if (gone.length) emit({ agentId: null, source: 'system', kind: 'preview.copy_removed', payload: { repo: repo.name, ticket: t.key, removed: gone, untracked: true } })
    })
    return done
  } catch (e) { done(); throw e }
}

// One start/stop (or Launch helper start) at a time per repo, so two quick clicks can't start the app, or a helper, twice.
const queue = new Map<string, Promise<unknown>>()
export function serial<T>(repoId: string, job: () => Promise<T>): Promise<T> {
  const p = (queue.get(repoId) ?? Promise.resolve()).then(job, job)
  queue.set(repoId, p.catch(() => {})); return p
}

/** Is there an HTTP reply on this port, and may HQ show it in a frame? */
async function probe(port: number): Promise<{ frameable: boolean } | null> {
  const get = await httpReply(port, 2000)
  return get ? { frameable: !frameBlocked(get) } : null
}
/** Bug 409: an app the user's steps put on a port browsers refuse is running, but its page can't show in HQ or open in a browser: the pane says why. */
const unsafeWords = (port: number): string | null => badPort(port)
  ? `Browsers won't open port ${port} (they block it as unsafe), so the page can't show here: have the app use another port.`
  : null
async function waitFor(cond: () => Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  for (;;) { if (await cond()) return true; if (Date.now() > end) return false; await sleep(100) }
}

const watchers = new Map<string, NodeJS.Timeout>()
const unwatch = (repoId: string) => { clearTimeout(watchers.get(repoId)); watchers.delete(repoId) }
/** Every 1s while starting (until it answers), then every 5s: a dead pane means it crashed. Its own port first; ports the
 *  app printed count after 3s, for apps that pick their own (Vite). */
function watch(repoId: string, since: number, done: string | null): void {
  unwatch(repoId)
  const session = previewSession(repoId)
  const tick = async () => {
    const cur = row(repoId); if (!cur || (cur.started_at ?? 0) !== since || cur.status === 'stopped' || cur.status === 'crashed') return unwatch(repoId)
    const tried = cur.ticket_id ? getTicket(cur.ticket_id) : undefined
    if (cur.ticket_id && tried?.status !== 'merged' && !tryable(tried)) { // cancelled, sent to Fix conflicts…: back to main (a merge restarts it anyway)
      unwatch(repoId)
      const why = `${tried?.key ?? 'the ticket'} isn't waiting to be merged any more`
      // Bug 495: main has merges since HQ stopped the app for auto mode's: they don't start by themselves. The pane says Start runs main
      if (heldOf(cur)) void stopPreview(repoId).then(() => save(repoId, { detail: `Stopped: ${why}. Start runs ${getRepo(repoId)?.default_branch ?? 'main'}.` })).catch(() => {})
      else void startPreview(repoId, `back on main: ${why}`, { ticket: null }).catch(() => {})
      return
    }
    const has = await tmux.hasSession(session), code = has ? await tmux.paneDeadStatus(session) : null
    if (row(repoId)?.stopping) return unwatch(repoId) // Bug 215: HQ ended it meanwhile (Stop, a restart): that end is no crash
    if (!has) { save(repoId, { status: 'stopped', detail: 'its tmux session is gone', url: null }); void sweepNow(); return unwatch(repoId) }
    if (code !== null) {
      save(repoId, { status: 'crashed', detail: `stopped with code ${code}` })
      emit({ agentId: null, source: 'system', kind: 'preview.crashed', payload: { repo: repoId, code, ...stopReport(repoId, since) } })
      void sweepNow(); return unwatch(repoId) // the run is over: what it left with no parent goes too (Bug 77)
    }
    if (cur.status === 'starting') {
      const r = cur.command ? null : parse(cur.recipe), tag = r && r.parts.length > 1 ? r.show : null // several parts: output lines are prefixed
      const out = Date.now() - since > 3000 ? await tmux.capturePane(session, 300) : ''
      const printed = printedPorts(tag ? out.split('\n').filter((l) => l.startsWith(`[${tag}] `)).join('\n') : out, Object.values(PORTS)) // another part's URL isn't the page
      for (const p of [cur.port!, ...printed.filter((x) => x !== cur.port)]) {
        const r = await probe(p); if (!r) continue
        // Bug 584: lsof or ps couldn't tell counts as lsof seeing nobody: waited for, then shown after whoAnswers' patience
        const pane = await tmux.panePid(session), look = await Promise.all([portHolders(p, 'listening'), pane ? pgidOf(pane) : null]).catch((): [Holder[], null] => [[], null])
        const who = whoAnswers(look[0], look[1], Date.now() - since)
        if (who.kind === 'wait') continue // something else answers there and this app isn't listening yet
        if (who.kind === 'clash') { unwatch(repoId); void clash(repoId, since, p, who.others); return }
        save(repoId, { status: 'running', url: `http://localhost:${p}/`, frameable: r.frameable ? 1 : 0, detail: [done, unsafeWords(p)].filter(Boolean).join(' ') || null })
        emit({ agentId: null, source: 'system', kind: 'preview.running', payload: { repo: repoId, port: p } }); break
      }
      if (row(repoId)?.status === 'starting' && Date.now() - since > 5 * 60_000 && !cur.detail?.startsWith('No reply')) save(repoId, { detail: `No reply on port ${cur.port} yet. See Server output.` })
    }
    if (watchers.has(repoId)) watchers.set(repoId, setTimeout(tick, row(repoId)?.status === 'starting' ? 1000 : 5000))
  }
  watchers.set(repoId, setTimeout(tick, 500))
}

/** Bug 44: another program listens on the page's port too, so the page could be that one. HQ stops this app rather than show
 *  the wrong one and names the other; Stop it and Launch (Bug 42) frees the port. */
function clash(repoId: string, since: number, port: number, others: Holder[]): Promise<void> {
  return serial(repoId, async () => {
    const cur = row(repoId), repo = getRepo(repoId); if (!cur || !repo || (cur.started_at ?? 0) !== since) return // restarted meanwhile
    const part = cur.command ? 'app' : parse(cur.recipe)?.show ?? 'app', all = repos()
    const held = others.map((h): PortHolder => ({ ...h, ...whose(h.cwd, all, repoId), port, part }))
    await kill(repoId, 'stop')
    const error = `Can't show ${repo.name}: ${heldText(port, part, held)} as well, so the page could be that program instead of ${repo.name}. Stop it here, then Launch.`
    save(repoId, { status: 'stopped', detail: error, url: null, frameable: null, port_holders: JSON.stringify(held), stopping: null })
    emit({ agentId: null, source: 'system', kind: 'preview.error', payload: { repo: repo.name, error, why: null, ticket: cur.ticket_id ? getTicket(cur.ticket_id)?.key ?? null : null } })
  })
}

/** How long the app's supervisor gets to end the app: its own grace (5 s for what was asked to stop, then it kills), with room to spare. */
const STOP_MS = Number(process.env.HQ_PREVIEW_STOP_MS) || 8000
/** How long ending a run waits for its app's port to come free (the OS lets go of it a moment after the app ends). */
const PORT_FREE_MS = Number(process.env.HQ_PREVIEW_PORT_FREE_MS) || 3000
/** What the supervisor wrote as this run ended (supervise.mjs): how much of the app ran outside its own process group, and what had to be killed;
 *  `no_ps` when it couldn't run `ps` and so only told its own process group to stop (Bug 182). */
function stopReport(repoId: string, since: number): { outside?: number; killed?: number[]; no_ps?: true } {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(PATHS.home, 'previews', repoId, 'stopped.json'), 'utf8')) as
      { at: number; outside?: number; killed?: number[]; no_ps?: boolean }
    return r.at >= since ? { outside: r.outside, killed: r.killed, ...(r.no_ps ? { no_ps: true as const } : {}) } : {}
  } catch { return {} }
}
/** Stops the app. Its supervisor is asked (SIGTERM) and ends everything the app started, whatever group or session that put itself in (supervise.mjs); if the
 *  supervisor itself doesn't go, its whole process group is killed. Then the session, and what the run had left with no parent: leftovers.ts knows those
 *  by the run's mark (Bug 77). A signal to the group alone left running whatever ignored it, was slow, or had left the group.
 *  `why` is kept on the row first (Bug 215): a backend restart in the middle finishes the job (recoverPreviews), and the ended app isn't read as a crash.
 *  The caller's next save clears it. `sweep` false: no leftover look now (at start-up, before agents' commands are read back). */
async function kill(repoId: string, why: Stopping, sweep = true): Promise<{ forced: boolean }> {
  const session = previewSession(repoId), cur = row(repoId), on = await tmux.hasSession(session)
  const ran = on || (!!cur && cur.status !== 'stopped') // a stopped app's saved port is nobody's of HQ's now: another program may hold it (Bug 356)
  if (ran) save(repoId, { stopping: why })
  let forced = false // Bug 182: the supervisor didn't end within STOP_MS and HQ killed it, so it had no time to report what it stopped
  if (on) {
    const pid = (await tmux.paneDeadStatus(session)) === null ? await tmux.panePid(session) : null
    if (pid) {
      try { process.kill(pid, 'SIGTERM') } catch {}
      if (!(await waitFor(async () => (await tmux.paneDeadStatus(session)) !== null, STOP_MS))) { forced = true; try { process.kill(-pid, 'SIGKILL') } catch {} }
    }
    await tmux.killSession(session)
  }
  if (cur?.started_at && cur.status !== 'stopped') { runOver(markFor(repoId, cur.started_at)); if (sweep) await sweepNow() }
  const port = ran ? row(repoId)?.port : null; if (port) await waitFor(async () => !(await portBusy(port)), PORT_FREE_MS)
  return { forced }
}

/** Start (or restart) the repo's app. `ticket`: a finished ticket to try (its worktree, with a copy of main's data), null for
 *  main, left out to keep whatever runs now (a ticket that can't be tried any more falls back to main). Throws NeedsSetup
 *  when there's nothing to run yet (no OK'd recipe, no ⚙ command), PortTaken when another program holds one of its fixed
 *  ports, and plain errors when no preview port is free or the asked-for ticket can't be tried. Every failure is also a
 *  `preview.error` event (Bug 39), except NeedsSetup: that is the normal way to the Launch helper (for a ticket too, Bug 46). */
/** A fixed port of the recipe is held by another program. */
export class PortTaken extends Error { ports: number[]; constructor(msg: string, ports: number[]) { super(msg); this.ports = ports } }
/** What the user reads about one held port (Bug 42): whose program it is, its name and pid(s). */
export function heldText(port: number, part: string, hs: PortHolder[]): string {
  const h = hs[0]; if (!h) return `port ${port} (${part}) is in use by another program`
  const ids = `${hs.length > 1 ? 'pids' : 'pid'} ${hs.map((x) => x.pid).join(', ')}`
  if (h.kind === 'hq') return `port ${port} (${part}) is taken by ${h.name} (${h.cmd}, ${ids})`
  if (h.kind === 'repo') return `port ${port} (${part}) is being used by ${h.name} (${h.cmd}, ${ids})`
  return `port ${port} (${part}) is being used by ${h.cmd} in ${h.name} (${ids})`
}
const SUPERVISOR = path.join(import.meta.dirname, 'supervise.mjs')
/** Bug 354: every port this HQ gave another repo's app that is starting or running, or is giving one now. An app that hasn't bound its port yet (still
 *  installing, or slow to listen) leaves it looking free. Every part's port, from its run's spec.json (the row keeps the page's only); read from the
 *  rows, so it holds after a backend restart too. A stopped or crashed app's ports are free again. */
function givenElsewhere(repoId: string): Map<number, string> { // each port with the repo whose app it is (Bug 362: a refused start names that app)
  const live = q<Preview>(`SELECT * FROM previews WHERE status IN ('starting', 'running') AND id != ?`, repoId)
  const inSpec = (id: string): number[] => {
    try {
      const spec = JSON.parse(fs.readFileSync(path.join(PATHS.home, 'previews', id, 'spec.json'), 'utf8')) as { parts: { env: Record<string, string> }[] }
      return spec.parts.map((x) => Number(x.env.PORT)).filter((n) => Number.isInteger(n) && n > 0)
    } catch { return [] }
  }
  const to = new Map<number, string>()
  for (const p of live) for (const n of [...(p.port ? [p.port] : []), ...inSpec(p.id)]) to.set(n, p.id)
  for (const [id, ps] of handing) if (id !== repoId) for (const n of ps) to.set(n, id)
  return to
}
/** Bug 354: one port choice at a time across this HQ (copyports.ts oneChoice). Reading what the others were given, the busy checks and keeping this
 *  start's choice happen in one go, so two starts a moment apart can't both take the same free port. Bug 362: that holds for a fixed port too: one
 *  another app here was given is in `taken`, and `given` says whose app it is, as nothing may listen on it yet. Bug 410: so does one HQ's own test copy of
 *  an app (this project's or another's) was given, and `copies` says whose app that copy is. */
type Choice = NonNullable<Awaited<ReturnType<typeof assignPorts>>> & { given: Map<number, string>; copies: Map<number, string | null> }
function choosePorts(repoId: string, recipe: Recipe, saved: number | null): Promise<Choice | null> {
  return oneChoice(async () => {
    const given = givenElsewhere(repoId), copies = copyPorts()
    const got = await assignPorts(recipe, saved, portBusy, helperPortsHeld(repoId), [...given.keys(), ...copies.keys()])
    if (got && !got.taken.length) handing.set(repoId, Object.values(got.ports)) // kept before the next choice can start
    return got && { ...got, given, copies }
  })
}

/** `helperRun` (Bug 351): this is the Launch helper's first run of the steps the user OK'd; the row keeps its `started_at` as `helper_run`. */
export function startPreview(repoId: string, why: string | null = null, opts: { ticket?: string | null; helperRun?: boolean } = {}): Promise<ReturnType<typeof previewView>> {
  return serial(repoId, () => startJob(repoId, why, opts).finally(() => handing.delete(repoId)).catch(async (e) => { await gaveUp(repoId, e); throw e }))
    .catch((e) => { // Bug 39: a start that never got going still leaves a trace in the Events tab and the log
      if (!(e instanceof NeedsSetup)) {
        const error = e instanceof Error ? e.message : String(e), ticket = (opts.ticket && getTicket(opts.ticket)?.key) || null
        emit({ agentId: null, source: 'system', kind: 'preview.error', payload: { repo: getRepo(repoId)?.name ?? repoId, error, why, ticket } })
      }
      throw e
    })
}
/** Bug 363: a Launch helper's test ports (`testPorts`), chosen in the same one-at-a-time queue as the apps' ports, so it can't take a port an app is
 *  being given at that moment. Never a port given to an app that is starting or running: another project's (Bug 354's claims) or its own ('' is no
 *  project's id; a test server there would meet that app too). `held`: the other helpers' ports, read when its turn comes; `keep` records the choice
 *  before the next one can start. */
export function chooseTestPorts(held: () => number[], keep: (ports: number[]) => void): Promise<number[]> {
  return oneChoice(async () => { const got = await testPorts(held(), portBusy, 3, PREVIEW_PORTS, portsOnly(givenElsewhere(''))); keep(got); return got })
}
/** The ports of `givenElsewhere`, whichever shape it has (Bug 362 makes it a Map of port → whose app). */
const portsOnly = (g: number[] | Map<number, string>): number[] => Array.isArray(g) ? g : [...g.keys()]
/** Bug 236: a start that fails once it has begun ending the old run (a file HQ can't write, tmux can't make the session) left the row saying
 *  "running" with nothing running, and its `stopping` mark had the next backend start it again. Now the row says what is true: nothing runs, and why.
 *  The failures startJob names itself have saved their own words and cleared `stopping` already; before the old run is touched nothing changed. */
async function gaveUp(repoId: string, e: unknown): Promise<void> {
  if (!row(repoId)?.stopping) return
  await tmux.killSession(previewSession(repoId)) // a session made before the failure would run with no row that knows it
  const error = e instanceof Error ? e.message : String(e), name = getRepo(repoId)?.name ?? 'the app'
  save(repoId, { status: 'stopped', detail: `HQ couldn't start ${name}: ${error}`, url: null, frameable: null, port_holders: null, stopping: null })
}
async function startJob(repoId: string, why: string | null, opts: { ticket?: string | null; helperRun?: boolean }): Promise<ReturnType<typeof previewView>> {
  const repo = getRepo(repoId); if (!repo) throw new Error('unknown repo')
  notClearing(repoId)
  const cur = row(repoId)
  const asked = opts.ticket !== undefined, tid = asked ? opts.ticket ?? null : cur?.ticket_id ?? null
  let tk = tid ? getTicket(tid) : undefined
  if (tid && (!tryable(tk) || getFeature(tk.feature_id)?.repo_id !== repoId)) {
    if (asked) throw new Error(`${tk?.key ?? 'That ticket'} can't be tried: only a finished ticket waiting for its merge, with no conflicts to fix, can.`)
    tk = undefined
  }
  if (tk && (coming.has(tk.id) || !(await tryGate(tk.id)))) { // Bug 518: never a copy of the user's settings and data where an agent works
    if (asked) throw new Error(`${tk.key} can't be tried right now: an engineer is working in its folder, and HQ never puts a copy of your settings and data `
      + 'where an agent works. Try it again once that engineer has stopped.')
    tk = undefined
  }
  const cwd = tk?.worktree_path ?? repo.path
  const recipe = runnableRecipe(cur, cwd)
  if (!recipe) throw new NeedsSetup(`HQ doesn't know how to start ${repo.name} yet. Launch asks Claude to work it out (or set your own command with ⚙).`)
  unwatch(repoId); await kill(repoId, 'restart')
  const had = tried(repoId); if (had && (had.ticket !== tk?.id || asked)) await dropCopy(repoId) // Bug 518: back on main, another ticket, or a fresh copy
  const stale = cur?.command ? null : recipeProblem(recipe, cwd) // the user's own command: HQ picks its install (ownInstall); the pane warns (Bug 316)
  const cant = cur?.command ? ownInstall(cwd).stop : undefined // Bug 343: its package manager isn't installed, say, and npm is no stand-in for it
  if (cant) {
    const msg = `HQ didn't start ${repo.name}: ${cant}`
    save(repoId, { status: 'stopped', detail: msg, url: null, port_holders: null, stopping: null }); throw new Error(msg)
  }
  if (stale) {
    const msg = `HQ didn't start ${repo.name}: its saved start steps ${refusedWords(stale.lock)}.` // Bug 238: the lockfile they'd touch
    save(repoId, { status: 'stopped', detail: `${msg} Start it again and Claude fixes them for your OK.`, url: null, port_holders: null, stopping: null })
    throw new StepsOutdated(msg, stale) // the check's own words go to the helper, not to the user
  }
  const got = await choosePorts(repoId, recipe, cur?.port ?? null) // its row says "starting" with them before the claim goes
  const range = `ports ${PREVIEW_PORTS[0]}–${PREVIEW_PORTS.at(-1)} are all in use`
  if (!got) { save(repoId, { status: 'stopped', detail: range, port_holders: null, stopping: null }); throw new Error(range) }
  if (got.taken.length) { // something else answers there (the user's own dev server, say): this app would talk to it, not to its own part
    // Bug 410: HQ's own test copy of an app has the port (listening or not yet): it is named as HQ's test, never offered to the user to stop (Stop it…)
    const tested = got.taken.map((x) => got.copies.has(x.port) ? getRepo(got.copies.get(x.port) ?? '')?.name ?? 'another project' : null)
    const all = repos(), held = await Promise.all(got.taken.map(async (x, i) => tested[i] !== null ? [] :
      (await portHolders(x.port).catch(() => [])).map((h): PortHolder => ({ ...h, ...whose(h.cwd, all, repoId), port: x.port, part: x.part })))) // Bug 584: none named
    // Bug 362: another app here was given the port and doesn't listen yet (installing, slow to start), so no program holds it: that app is named
    const apps = got.taken.map((x, i) => held[i]!.length || tested[i] !== null ? null : getRepo(got.given.get(x.port) ?? '')?.name ?? null)
    const says = (x: { port: number; part: string }, i: number) => tested[i] !== null ? `port ${x.port} (${x.part}) is being used by HQ's own test of ${tested[i]}'s app`
      : apps[i] ? `port ${x.port} (${x.part}) is being used by ${apps[i]}'s app` : heldText(x.port, x.part, held[i]!)
    const known = held.flat(), mine = [...new Set(apps.filter((x) => x !== null))], tests = tested.some((x) => x !== null)
    const msg = `Can't start ${repo.name}: ${got.taken.map(says).join('; ')}.` + (known.length ? ' Stop it here, then Launch.'
      : mine.length ? ` Stop ${mine.map((x) => `${x}'s app`).join(' and ')}, then start ${repo.name} again.` : tests ? '' : ' Stop it, then Launch.')
      + (tests ? ` HQ's test ends by itself: start ${repo.name} again once it has.` : '')
    save(repoId, { status: 'stopped', detail: msg, url: null, port_holders: known.length ? JSON.stringify(known) : null, stopping: null })
    throw new PortTaken(msg, got.taken.map((x) => x.port))
  }
  const port = got.ports[recipe.show]!
  let copied: string[] = [], refused: Copied['refused'] = [] // a restart keeps what the user did while trying; a Start after the copy was taken out copies again
  if (tk && tried(repoId)?.ticket !== tk.id) {
    const rec = { ticket: tk.id, worktree: cwd, files: recipe.worktree_files ?? [] }
    keepTried(repoId, { ...rec, names: null }) // Bug 518: kept before the first file lands
    const done = await copyMainData(repo.path, cwd, recipe.worktree_files).catch(() => null)
    keepTried(repoId, { ...rec, names: done?.copied ?? null }); copied = done?.copied ?? []; refused = done?.refused ?? [] // only what was really copied
  }
  if (tk && refused.length) { // Bug 509: never copied through a link in the ticket's checkout, and never started without what it should have had
    const msg = `Can't try ${tk.key}. ${notCopied(refused, cwd, 'its checkout', `${tk.key}'s version`)}.`
    save(repoId, { status: 'stopped', detail: msg, url: null, port_holders: null, stopping: null }); throw new Error(msg) // Bug 518: the save takes out what was copied
  }
  const hidden = await excludeLeftovers(cwd, installLeftovers(recipe, cwd)).catch(() => []) // Bug 263: the installs' node_modules, .pnp.cjs, ... stay out of git status
  const branch = await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => null)
  const head = await git(cwd, ['rev-parse', '--short', 'HEAD']).catch(() => null)
  const dir = path.join(PATHS.home, 'previews', repoId); fs.mkdirSync(dir, { recursive: true })
  const marksFile = path.join(dir, 'installed.json')
  const marks = (() => { try { return JSON.parse(fs.readFileSync(marksFile, 'utf8')) as Record<string, string> } catch { return {} } })()
  const command = recipe.parts.map((x) => x.run).join(' + ')
  const spec = supervisorSpec({ recipe, root: cwd, ports: got.ports, marks, marksFile,
    header: `HQ preview: ${recipe.parts.map((x) => `${recipe.parts.length > 1 ? `${x.name}: ` : ''}${x.run} · port ${got.ports[x.name]}`).join(' | ')}`
      + ` · ${tk ? `${tk.key} · ` : ''}${branch ?? '?'}@${head ?? '?'}` })
  const install = spec.parts.filter((x) => x.install).map((x) => x.install).join(', ') || null
  fs.writeFileSync(path.join(dir, 'spec.json'), JSON.stringify(spec, null, 1))
  const script = path.join(dir, 'run.sh'), t = now(), mark = markFor(repoId, t)
  fs.writeFileSync(script, runScript({ cwd, node: process.execPath, supervisor: SUPERVISOR, spec: path.join(dir, 'spec.json'), mark }), { mode: 0o700 })
  runStarting(mark, true) // from the first moment its programs exist, they are a live run's
  try {
    // `exec`: the pane's process is the supervisor's own shell, which HQ signals to stop the app (kill below). tmux starts the line with /bin/sh -c
    // (Bug 538), and a /bin/sh that is dash (Linux) keeps itself as the pane's process and runs a lone command as its child
    await tmux.newSession(previewSession(repoId), `exec bash ${shq(script)}`, { cwd })
    await tmux.tmux('set-option', '-t', previewSession(repoId), 'status', 'off').catch(() => {}) // the Server tab is just the app's output
    save(repoId, { status: 'starting', detail: install ? `installing packages (${install})…` : 'starting…', port, url: null, port_holders: null,
      frameable: null, branch, head, started_at: t, ticket_id: tk?.id ?? null, stopping: null, ...(opts.helperRun ? { helper_run: t } : {}), // with the run: no gap
      ...(tk ? {} : { held: null }) }) // Bug 495: it runs main as it is now, auto mode's merges and all (a tried ticket's version leaves them held)
  } finally { runStarting(mark, false) }
  emit({ agentId: null, source: 'system', kind: 'preview.started',
    payload: { repo: repo.name, command, port, ports: got.ports, head, install, why, ticket: tk?.key ?? null, copied, ...(hidden.length ? { hidden } : {}) } })
  watch(repoId, t, why)
  return previewView(repo)
}
/** `resumed` (Bug 215): finishing, at start-up, a Stop the last backend began; no leftover look yet (index.ts does it once agents' commands are read back). */
export function stopPreview(repoId: string, resumed = false): Promise<ReturnType<typeof previewView>> {
  return serial(repoId, async () => {
    const repo = getRepo(repoId); if (!repo) throw new Error('unknown repo')
    const cur = row(repoId), since = cur?.started_at ?? 0, on = cur?.status === 'starting' || cur?.status === 'running' // a crashed run ended by itself
    if (!resumed && since && on) stopped.set(repoId, [since, ...(stopped.get(repoId) ?? [])].slice(0, 10)) // before the row says so: a waiter reads both
    unwatch(repoId); const { forced } = await kill(repoId, 'stop', !resumed)
    save(repoId, { status: 'stopped', detail: null, url: null, frameable: null, port_holders: null, stopping: null })
    await settleTry(repoId) // Bug 518: a try's copy goes with the app (a Start copies main's again)
    // `forced`: HQ had to kill the supervisor (its whole process group), so the supervisor's own report is missing or cut short
    // `run` (Bug 360): the run a Stop ended, kept past a backend restart (stoppedByStop); a resumed one is the last backend's Stop of that run
    emit({ agentId: null, source: 'system', kind: 'preview.stopped', payload: { repo: repo.name, ...stopReport(repoId, since), ...(forced ? { forced: true } : {}),
      ...(resumed ? { after_restart: true } : {}), ...(since && on ? { run: since } : {}) } })
    return previewView(repo)
  })
}

/** Bug 332: the runs (by `started_at`) a Stop ended, newest first, per repo: the user's Stop, the one-app dialog's, a Clear's or a Remove's (every
 *  stopPreview but the start-up one; the Launch helper's own, of a run that never answered, comes after it read the run), never the app ending by
 *  itself or HQ restarting it. In memory, set before the Stop begins (a waiter reads it with the row); the events log keeps it past a restart. */
const stopped = new Map<string, number[]>()
/** Bug 332: did a Stop end this run of the repo's app? Bug 360: after a backend restart the memory is gone, so the events log answers: a Stop's
 *  preview.stopped names the run it ended (`run`), and is logged after the run started (the index on agent_id, created_at finds it). */
export const stoppedByStop = (repoId: string, since: number): boolean => !!stopped.get(repoId)?.includes(since) || !!one<{ x: number }>(
  `SELECT 1 AS x FROM events WHERE agent_id IS NULL AND created_at >= ? AND kind = 'preview.stopped' AND json_extract(payload, '$.run') = ?
     AND json_extract(payload, '$.repo') = ?`, since, since, getRepo(repoId)?.name ?? null)

/** "Stop it and Launch" (Bug 42): stops the programs the user was shown on the recipe's fixed ports, then starts the app. Only
 *  those: if anything else holds a port now, nothing is stopped. Never HQ itself or a live agent's session. A program that
 *  comes straight back (a watcher restarting its server) is stopped with its whole process group. */
export function freePort(repoId: string, pids: number[]): Promise<ReturnType<typeof previewView>> {
  return serial(repoId, async () => {
    const repo = getRepo(repoId); if (!repo) throw new Error('unknown repo')
    const shown = holdersOf(row(repoId)?.port_holders ?? null) ?? []
    if (!shown.length) throw new Error('HQ has no busy port to free for this app. Launch again.')
    const ports = [...new Set(shown.map((h) => h.port))], want = new Set(pids)
    const holding = async () => (await Promise.all(ports.map(async (port) => (await portHolders(port)).map((h) => ({ ...h, port }))))).flat()
    const now0 = await holding(), table = await allProcs()
    // Bug 537: only what the user was shown and named in this request: the same program (pid, port and name) as in the dialog, not whatever holds the port now
    if (now0.some((h) => !want.has(h.pid) || !shown.some((s) => s.pid === h.pid && s.port === h.port && s.cmd === h.cmd))) {
      throw new Error('Something else holds the port now. Launch again to see what.')
    }
    const spare = new Set([table.find((p) => p.pid === process.pid)?.pgid ?? -1, ...(await agentGroups())])
    if (now0.some((h) => h.pid <= 1 || h.pid === process.pid || (h.pgid !== null && spare.has(h.pgid)))) throw new Error('That is HQ itself or one of its agents; HQ won\'t stop it.')
    const signal = (target: number, sig: NodeJS.Signals) => { try { process.kill(target, sig) } catch { /* gone */ } }
    const free = () => waitFor(async () => (await holding()).length === 0, 3000)
    for (const h of now0) signal(h.pid, 'SIGTERM')
    await free(); await sleep(300)
    // What it was started with (a watcher that restarts it, `uv run`, `npm run`) shares its process group: that goes too. Bug 537: only a group that is
    // wholly the stopped program's own line (what started it and what it started); a group with anything else in it is someone else's (an editor whose
    // extension held the port, Docker), and only the program the user was shown goes
    const line = lineOf(table, now0.map((h) => h.pid))
    const groups = [...new Set(now0.map((h) => h.pgid).filter((g): g is number => g !== null && g > 1 && !spare.has(g)))]
      .filter((g) => table.every((p) => p.pgid !== g || zombie(p) || line.has(p.pid)))
    const rest = (await Promise.all(groups.map(async (g) => (await groupPids(g)).length ? [g] : []))).flat()
    for (const g of rest) signal(-g, 'SIGTERM')
    const gone = () => waitFor(async () => (await holding()).length === 0 && (await Promise.all(rest.map(groupPids))).every((x) => !x.length), 3000)
    if (!(await gone())) { // Bug 537: seconds after the look, so only to what is still the same process or group (a pid may be another program's by now)
      const now = await allProcs(), was = (pid: number) => table.find((p) => p.pid === pid)
      for (const g of rest) if (sameGroup(g, table, now)) signal(-g, 'SIGKILL')
      for (const h of now0) { const p = was(h.pid); if (p && stillThere(p, now)) signal(h.pid, 'SIGKILL') }
    }
    if (!(await free())) {
      const left = await holding(); const id = (h: Holder & { port: number }) => `port ${h.port}: ${h.cmd} (pid ${h.pid})`
      throw new Error(`HQ couldn't free the port: ${left.map(id).join('; ')} is still there.`)
    }
    for (const h of shown.filter((x) => now0.some((y) => y.pid === x.pid))) { // only what was still there: HQ stopped it
      emit({ agentId: null, source: 'ui', kind: 'preview.port_freed', payload: { repo: repo.name, port: h.port, pid: h.pid, cmd: h.cmd, cwd: h.cwd, kind: h.kind, name: h.name } })
    }
    const p = row(repoId)
    save(repoId, { port_holders: null, detail: null, ...(p?.helper_state === 'port_taken' ? { helper_state: null, helper_note: null } : {}) })
  }).then(() => startPreview(repoId, 'the port was freed', {}))
}
/** The process groups of every live agent's tmux pane: never stopped by freePort. */
async function agentGroups(): Promise<number[]> {
  const ids = q<{ tmux_session: string }>("SELECT tmux_session FROM agents WHERE status != 'exited' AND tmux_session IS NOT NULL")
  const out: number[] = []
  for (const a of ids) { const pid = await tmux.panePid(a.tmux_session).catch(() => null); const g = pid ? await pgidOf(pid) : null; if (g) out.push(g) }
  return out
}
/** The user's own start command for this repo (null: back to HQ's pick). A preview that's on restarts with it. */
export async function setPreviewCommand(repoId: string, command: string | null): Promise<ReturnType<typeof previewView>> {
  const repo = getRepo(repoId); if (!repo) throw new Error('unknown repo')
  save(repoId, { command: command?.trim() || null })
  const cur = row(repoId)
  if ((cur?.status ?? 'stopped') !== 'stopped' && runnableRecipe(cur, repo.path)) return startPreview(repoId, `restarted with ${command?.trim() || 'the start steps you OK\'d'}`)
  return previewView(repo)
}

// After a merge the preview restarts on the new main (GitHub repos fast-forward local main first). Merges noticed in the same
// check restart it once. Bug 495: not after auto mode's merges (unless the user's setting says so): HQ stopped the app before them (holdForAutoMerge), and
// any merge while that holds is added to it.
const pending = new Map<string, { timer: NodeJS.Timeout; keys: string[] }>()
const restartsAfterAuto = (): boolean => getSetting('preview_after_auto', DEFAULTS.preview_after_auto) === 'restart'
export function onTicketMerged(e: HqEvent): void { // wired in listeners.ts
  const t = getTicket(String(e.payload.ticket ?? '')); const f = t ? getFeature(t.feature_id) : undefined; if (!t || !f) return
  const cur = row(f.repo_id), held = !!heldOf(cur); if ((cur?.status ?? 'stopped') === 'stopped' && !held) return
  const prev = pending.get(f.repo_id); if (prev) clearTimeout(prev.timer)
  const keys = [...(prev?.keys ?? []), t.key]
  // auto mode's merge that HQ didn't stop the app for (one the watcher noticed after a backend restart): the same, late
  if (held || (e.payload.auto === true && !restartsAfterAuto())) { pending.delete(f.repo_id); void holdMerge(f.repo_id, keys); return }
  pending.set(f.repo_id, { keys, timer: setTimeout(() => { pending.delete(f.repo_id); void restartAfterMerge(f.repo_id, keys) }, 3000) })
}
/** Bug 495: auto mode is about to merge `key` (auto.ts, in the repo's merge queue). With the setting on 'wait', the app stops first and the merge is held for
 *  the user: once merged, the checkout's files are code nobody may have read, and a dev server's watcher (or a page that reads its files) would run them
 *  straight away, on this machine, outside HQ's sandbox. A merge that doesn't go through gives it back (releaseHold). */
export async function holdForAutoMerge(repoId: string, key: string): Promise<void> { if (!restartsAfterAuto()) await holdMerge(repoId, [key]) }
/** Bug 495: stops the app (if it runs: main or a tried ticket) and keeps `keys` with what is held already, for the pane's words and its Start. In the repo's
 *  queue, after any start. A stopped app with nothing held is the user's: nothing to stop or hold. */
function holdMerge(repoId: string, keys: string[]): Promise<void> {
  return serial(repoId, async () => {
    const cur = row(repoId), repo = getRepo(repoId), was = heldOf(cur); if (!cur || !repo || (cur.status === 'stopped' && !was)) return
    const on = cur.status !== 'stopped', all = [...new Set([...(was?.keys ?? []), ...keys])]
    if (!on && all.length === was?.keys.length) return // held already: nothing new to say
    if (on) { unwatch(repoId); await kill(repoId, 'stop') }
    const held: Held = { keys: all, at: was?.at ?? now(), ...(on || was?.ran ? { ran: true } : {}) }
    save(repoId, { held: JSON.stringify(held), ...(on ? { status: 'stopped', url: null, frameable: null, port_holders: null, stopping: null,
      detail: `Stopped for auto mode's merge of ${keys.join(', ')}. Start runs ${repo.default_branch}.` } : {}) })
    emit({ agentId: null, source: 'system', kind: 'preview.held', payload: { repo: repo.name, keys: all, ...(on ? { stopped: true } : {}) } })
  })
}
/** Bug 495: auto mode's merge of `key` didn't go through (refused, a conflict, an error): main is as it was. With nothing else held the app starts again as it
 *  was (main, or the tried ticket) if HQ stopped it; otherwise it waits for the user's Start with the rest. */
export async function releaseHold(repoId: string, key: string): Promise<void> {
  const again = await serial(repoId, async () => {
    const cur = row(repoId), held = heldOf(cur); if (!cur || !held?.keys.includes(key)) return false
    const rest = held.keys.filter((k) => k !== key)
    save(repoId, { held: rest.length ? JSON.stringify({ ...held, keys: rest }) : null, ...(rest.length ? {} : { detail: null }) })
    return !rest.length && !!held.ran && cur.status === 'stopped'
  })
  if (again) await startPreview(repoId, `started again: auto mode's merge of ${key} didn't go through`).catch(() => {}) // startPreview wrote the preview.error
}
async function restartAfterMerge(repoId: string, keys: string[]): Promise<void> {
  const repo = getRepo(repoId); if (!repo) return
  if (repo.kind === 'github') await syncRepo(repoId).catch(() => {})
  if (heldOf(row(repoId))) return holdMerge(repoId, keys) // auto mode merged meanwhile: these wait with its merges (Bug 495)
  if ((row(repoId)?.status ?? 'stopped') === 'stopped') return // stopped while this waited
  if (!runnableRecipe(row(repoId), repo.path)) return
  await startPreview(repoId, `restarted on ${repo.default_branch} after ${keys.join(', ')} merged`, { ticket: null }) // a tried ticket is done with
    .catch(() => {}) // startPreview wrote the preview.error
}

/** Bug 215: apps the last backend was restarting when it went; started again by resumeRestarts once the start-up leftover look is done. */
const restartLater: string[] = []
/** On backend start (before the merge watcher's first check): a Stop or restart the last backend was in the middle of is finished (Bug 215: the app
 *  it ended reads as stopped, not crashed); previews whose app still runs in tmux are watched again. */
export async function recoverPreviews(): Promise<void> {
  for (const p of q<Preview>('SELECT * FROM previews WHERE stopping IS NOT NULL')) {
    if (!getRepo(p.id)) continue
    if (p.stopping !== 'restart') { await stopPreview(p.id, true).catch((e) => console.error('finishing a Stop failed', e)); continue }
    await serial(p.id, async () => {
      unwatch(p.id); await kill(p.id, 'restart', false)
      save(p.id, { status: 'stopped', detail: 'HQ restarted while it was restarting the app. Starting it again…', url: null, frameable: null, port_holders: null, stopping: null })
    }).catch((e) => console.error('finishing a restart failed', e))
    restartLater.push(p.id)
  }
  for (const p of q<Preview>("SELECT * FROM previews WHERE status IN ('starting', 'running')")) {
    const session = previewSession(p.id)
    if (!getRepo(p.id) || !(await tmux.hasSession(session))) { save(p.id, { status: 'stopped', detail: 'it was not running when HQ restarted', url: null }); continue }
    const code = await tmux.paneDeadStatus(session)
    if (code !== null) { save(p.id, { status: 'crashed', detail: `stopped with code ${code}` }); continue }
    watch(p.id, p.started_at ?? 0, p.status === 'running' ? p.detail : null)
    emit({ agentId: null, source: 'system', kind: 'preview.recovered', payload: { repo: p.id, status: p.status } })
  }
  // Bug 518: a try's copy whose app didn't outlive the last backend (or a project removed meanwhile) comes out
  let dirs: string[] = []; try { dirs = fs.readdirSync(path.join(PATHS.home, 'previews')) } catch { /* none yet */ }
  for (const id of dirs) if (tried(id)) await serial(id, () => settleTry(id)).catch((e) => console.error('taking a try\'s copy out failed', e))
}
/** Bug 351: the Launch helper's first run of the OK'd steps starts the app again itself (resumeTries), so resumeRestarts doesn't. True when it was due to. */
export function takeRestart(repoId: string): boolean {
  const i = restartLater.indexOf(repoId); if (i < 0) return false
  restartLater.splice(i, 1); return true
}
/** Bug 215: starts again the apps recoverPreviews found half-restarted. index.ts calls it after the start-up leftover look, which a start's own would come before. */
export function resumeRestarts(): void {
  for (const id of restartLater.splice(0)) void startPreview(id, 'started again (HQ restarted while restarting the app)').catch(() => {}) // startPreview wrote the preview.error
}
