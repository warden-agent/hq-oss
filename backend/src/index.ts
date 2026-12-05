import fs from 'node:fs'
import path from 'node:path'
import { PATHS, PORTS, uiToken, uiTokenKept } from './config.ts'
import { SecretUnwritable } from './secretfile.ts'
import { migrate } from './db.ts'
import { recoverAgents, liveAgents, scrubEnded } from './agents.ts'
import { tellIfHqWasAway, typeCutShort } from './delivery.ts'
import { lookAtTurnsAtStart, markUrlTokens, rebuildHelpers, rebuildTurns, startHooksServer, waitForFailuresAtStart } from './hooks.ts'
import { startMcpServer } from './mcp.ts'
import { startUiServer } from './ui.ts'
import { startStuckLoop } from './stuck.ts'
import { lookAtStart } from './dialogclear.ts'
import { startBgRuns } from './bgruns.ts'
import { startMergeWatcher } from './mergewatch.ts'
import { settlePendingSlots, slotBasesNow, sweepWorktrees } from './slots.ts'
import { startListeners } from './listeners.ts'
import { recoverPreviews, resumeRestarts } from './preview.ts'
import { recoverHelpers, resumeTries } from './launchhelper.ts'
import { recoverSetupHelpers } from './testsetup.ts'
import { recoverStepsHelpers } from './teststeps.ts'
import { repos } from './records.ts'
import { emit } from './events.ts'
import { attention, resolveKind } from './attention.ts'
import { startRetention } from './retention.ts'
import { scrubStoredEvents } from './secrets.ts'
import { finishFreshNexts, finishMoves, startFreshStartLoop } from './freshstart.ts'
import { startAutoLoop } from './auto.ts'
import { killTestRuns, sweepRunTmp, sweepTestWorktrees } from './testrun.ts'
import { sweepMarked } from './procs.ts'
import { killChecks } from './checker.ts'
import { sweepUiTmp } from './uitester.ts'
import { plugIn } from './loopinputs.ts'
import { realParts } from './loopparts.ts'
import { forgetChecking } from './plancheck.ts'
import { endLeftChecks, watchChecks } from './hqcheck.ts'
import { readBackCommands, startLeftoverSweeps, sweepAgentTmp, sweepNow } from './leftovers.ts'
import { checkClaude, claudeInfo, ensureClaude, startClaudeCheck } from './claudecheck.ts'
import { saveTestCmds } from './heavy.ts'
import { listeningOrStop, stop as stopForPort, stopIfPortsTaken, watchOtherAddresses } from './ports.ts'
import { holdHooksPort, keptHooksPort, watchKeeper } from './keeper.ts'
import { gitAtStart } from './gitversion.ts'
import { helloKey } from './hello.ts'
import { prepareSocket, socket } from './tmux.ts'
import { localNoProxy, userNames } from './agentenv.ts'
import { tightenHome, writePrivate } from './privatehome.ts'
import { cacheRootProblem, sweepProjectCaches } from './cachedirs.ts'

/** The repo's role prompts and mod are what agents get: copied into HQ's home on every start when they differ (new agents
 *  pick them up; running ones keep what they started with). Extra files already in the plugin folder are left alone. */
function ensureAssets(): void {
  const repoPlugin = path.resolve(import.meta.dirname, '../../plugin'); const repoRoles = path.resolve(import.meta.dirname, '../roles')
  const changed: string[] = []
  const sync = (src: string, dst: string) => {
    const s = fs.readFileSync(src); if (fs.existsSync(dst) && fs.readFileSync(dst).equals(s)) return
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 }); fs.writeFileSync(dst, s, { mode: 0o600 }); changed.push(path.relative(PATHS.home, dst))
  }
  if (fs.existsSync(repoPlugin)) {
    for (const f of fs.readdirSync(repoPlugin, { recursive: true, withFileTypes: true })) {
      if (f.isFile()) { const src = path.join(f.parentPath, f.name); sync(src, path.join(PATHS.plugin, path.relative(repoPlugin, src))) }
    }
  }
  for (const f of ['tpm', 'engineer', 'architect', 'launcher']) { const src = path.join(repoRoles, `${f}.prompt.md`); if (fs.existsSync(src)) sync(src, path.join(PATHS.roles, `${f}.prompt.md`)) }
  if (changed.length) emit({ agentId: null, source: 'system', kind: 'assets.updated', payload: { files: changed } })
}
/** Bug 512: HQ's home and all in it the user's alone, what earlier versions left readable too (old logs, the database). Said when the folder itself
 *  was open to others (an HQ from before this): a log from then holds the token, and the user may want a new one (README). Files made since in the
 *  private folder are tightened without a word: nobody else could reach them. */
function homePrivate(): void {
  const loose = tightenHome(PATHS.home); if (!loose.some((p) => path.relative(PATHS.home, p) === '')) return
  console.log(`HQ's folder ${PATHS.home} could be read by other accounts on this computer: HQ made it and ${loose.length - 1} files and folders in it`
    + ' yours alone. A log written before then holds the link that signs you in; the README says how to make a new one.')
}
/** Bug 513: HQ's sign-in token and hello key, each taken only in the shape HQ writes it (secretfile.ts). A token file that held none (empty after a
 *  full disk, spaces, a few characters) got a new token: the user's old link and an open tab's cookie no longer work, so HQ says so here, once.
 *  One HQ can't write stops the start, with the reason; a sync write, since process.exit drops what console writes to a pipe (the log's tee). */
function secretsAtStart(): void {
  try {
    if (uiTokenKept().made === 'bad') {
      console.log(`HQ's sign-in token (${PATHS.uiToken}) was empty or damaged, so HQ made a new one and a new link: the old link and the sign-in of a tab`
        + ` still open no longer work. Open the new link (in ${PATHS.uiLink}).`)
    }
    helloKey() // Bug 491: made before any agent's script looks for it: they send their token only to a server that proves it holds it
  } catch (e) {
    fs.writeSync(2, `${e instanceof SecretUnwritable ? e.message : `HQ can't start: ${(e as Error).message}`}\n`); process.exit(1)
  }
}
async function main(): Promise<void> {
  // Bug 557: HQ's own addresses never go through the user's proxy, for whatever HQ starts (its tmux server, one-off Claude Code calls, the tester's
  // hooks, app previews and recordings) and its own fetch when Node is told to use a proxy. Agents get the same in launch.sh, from their terminal's
  // values (agentenv.ts cleanStart)
  Object.assign(process.env, localNoProxy())
  try { prepareSocket() } catch (e) { console.error((e as Error).message); process.exit(1) } // Bug 242: never the default tmux server by mistake
  // Bug 543: HQ's own keeper may hold the hooks port from the last backend; if not, one is started at once, so the port is never free for long
  const keeper = await keptHooksPort()
  await stopIfPortsTaken(keeper) // Bug 118: a port taken stops HQ here, before it touches the database, agents or leftovers
  const hooksAt = await holdHooksPort(keeper.kept, () => stopForPort([{ name: 'hooks', port: PORTS.hooks, code: 'EADDRINUSE' }]), (w) => console.log(w))
  // Bug 567: a git too old for HQ's commands (or none) stops HQ here too, saying which version it needs and how to update; a sync write, as above
  const git = gitAtStart(); if (git?.stop) { fs.writeSync(2, `${git.text}\n`); process.exit(1) } else if (git) console.log(git.text)
  homePrivate()
  secretsAtStart()
  try { slotBasesNow() } catch (e) { console.error(`HQ can't start: ${(e as Error).message}`); process.exit(1) } // Bug 259: engineers' port window
  try { userNames() } catch (e) { console.error(`HQ can't start: ${(e as Error).message}`); process.exit(1) } // Bug 494: names the user passes agents
  const cache = cacheRootProblem(); if (cache) { console.error(`HQ can't start: ${cache}`); process.exit(1) } // Bug 517: a package cache folder not HQ's own
  migrate(); markUrlTokens(); ensureAssets() // Bug 510: before any agent can start, and before running agents' mods reload (ensureAssets)
  plugIn(realParts) // the findings loop reads the real recordings, test setup and UI tester run: before the auto loop can end a run
  forgetChecking() // a plan check under way when the backend last stopped went with it
  endLeftChecks(); watchChecks() // a ticket check under way went with the last backend too (its button says so); from now on, what ends one by itself
  saveTestCmds() // Bug 112: for commands saved before this file existed, and projects removed since it was written
  try { await ensureClaude() } catch (e) { console.error((e as Error).message); process.exit(1) } // no agent could start
  // Bug 97: which Claude Code the agents run, and whether HQ was checked on it, before the page or a launch can ask. A look that fails stops nothing
  await checkClaude().catch((e) => emit({ agentId: null, source: 'system', kind: 'claude.check_error', payload: { error: String(e) } }))
  await recoverAgents()
  scrubEnded() // Bug 510: tokens left in the folders of agents that ended while HQ was down, or before HQ took them out
  // Bug 422: ports a start of the last backend held under its own name go to the engineer it started, or are free: before anything starts one
  for (const s of settlePendingSlots()) emit({ agentId: null, source: 'system', kind: 'slot.settled', payload: s })
  for (const a of liveAgents()) tellIfHqWasAway(a) // Bug 85: told to wait for HQ while it was down; an idle agent sends no hook to remind HQ
  lookAtStart() // Bug 217: a dialog that ended while HQ was down sent its sign to no one
  await sweepWorktrees().catch((e) => emit({ agentId: null, source: 'system', kind: 'worktree.sweep.error', payload: { error: String(e) } }))
  const marked = sweepMarked() // Bug 547: what a run of a backend that died left running out of its group and its folder, before its checkout goes
  if (marked) emit({ agentId: null, source: 'system', kind: 'testrun.leftovers_ended', payload: { processes: marked } })
  for (const r of repos()) await sweepTestWorktrees(r.path).catch(() => {}) // a test run the last backend didn't finish
  const caches = sweepProjectCaches(repos().map((r) => r.path)) // Bug 517: package caches of projects removed while HQ was down (in the background)
  if (caches.length) emit({ agentId: null, source: 'system', kind: 'cache.swept', payload: { folders: caches } })
  try { // and its temp files (Bug 81)
    const tmps = [...sweepRunTmp(), ...sweepUiTmp()]; if (tmps.length) emit({ agentId: null, source: 'system', kind: 'testrun.tmp_swept', payload: { folders: tmps } })
  } catch { /* the next start */ }
  await recoverPreviews() // before the merge watcher: its first check can restart a preview
  await recoverHelpers(repos()).catch((e) => console.error('launch helper recovery failed', e))
  await recoverSetupHelpers(repos()).catch((e) => console.error('test setup helper recovery failed', e))
  await recoverStepsHelpers(repos()).catch((e) => console.error('test steps helper recovery failed', e))
  startBgRuns() // before the first sweep and any hook: it reads back what agents wait on in the background (Bug 96)
  rebuildHelpers() // and the helpers they started in the background, after it: a helper's line comes first (Bug 232)
  rebuildTurns() // Bug 281: each agent's last turn start, prompt and Stop, so a quick Escape on a turn from before the restart still ends it
  waitForFailuresAtStart() // Bug 386: a turn that ended on an error HQ was still waiting to hear of
  // Bug 268: a turn that ended while HQ was down; after the helpers and runs, which keep an agent working
  lookAtTurnsAtStart().catch((e) => emit({ agentId: null, source: 'system', kind: 'turn.look_error', payload: { error: String(e) } }))
  readBackCommands() // what agents' commands are still running, so the sweep spares what they started (Bug 145)
  await sweepNow() // what agents' commands left running while HQ was down (Bug 75)
  await sweepAgentTmp() // and the temp folders of agents that ended meanwhile (Bug 81)
  resumeTries() // Bug 351: a Launch helper's first run of its OK'd steps, picked up again or started again (before resumeRestarts: it may take one)
  resumeRestarts() // an app the last backend was restarting starts again, now that the look is done (Bug 215)
  startListeners()
  await listeningOrStop({ hooks: startHooksServer(hooksAt), mcp: startMcpServer(), ui: startUiServer() }, hooksAt) // never half-started (Bug 118)
  watchKeeper(hooksAt, (words) => attention('backend_error', words)) // Bug 543: a keeper that ends while HQ runs is started again
  // Bug 296: an urgent message or a fresh start's request the last backend was typing when it went down. Once the servers listen: the prompt it
  // types starts a turn, whose hooks must reach HQ (typed before, they failed with ECONNREFUSED on the screen). In the background: an Escape waits 1.5 s
  void typeCutShort().catch((e) => emit({ agentId: null, source: 'system', kind: 'backend.error', payload: { server: 'typing', error: String(e) } }))
  finishMoves() // Bugs 369, 389, 402: the switches away and back the last backend was in the middle of or had queued, in order (after typeCutShort's look)
  finishFreshNexts() // Bug 481: a fresh start's new session the last backend was starting (after finishMoves: a switch away asked last parks it instead)
  startStuckLoop(); startMergeWatcher(); startRetention(); startFreshStartLoop(); startAutoLoop()
  // Bug 505: events from before HQ hid secrets in them, scrubbed once, a batch at a time in the background (after retention's prune: fewer rows)
  void scrubStoredEvents().then((n) => { if (n) emit({ agentId: null, source: 'system', kind: 'retention.scrubbed', payload: { events: n } }) })
  startLeftoverSweeps()
  startClaudeCheck()
  // Bug 491: a program that starts listening on HQ's port on all addresses (a Mac lets it, beside HQ) would get what is sent to HQ while it is next down
  watchOtherAddresses((words) => attention('port_other', words), () => resolveKind('port_other', null))
  emit({ agentId: null, source: 'system', kind: 'backend.started', payload: { ports: PORTS, claude: claudeInfo(), tmux: socket() } })
  // Bug 512: the token is never printed: this output goes to a log (the README's tee), a tmux pane, a test's output. The link that carries it is
  // in a file only the user can read, which the start command (bin/start.mjs) prints to the user's own terminal
  const ui = `http://127.0.0.1:${PORTS.ui}/`; writePrivate(PATHS.uiLink, `${ui}?token=${uiToken()}\n`)
  console.log(`HQ backend up. UI: ${ui}  hooks :${PORTS.hooks}  mcp :${PORTS.mcp}  state ${PATHS.home}`)
  console.log(`The link that signs you in (open it once; the page keeps a cookie) is in ${PATHS.uiLink}, readable by you alone.`)
  console.log(`tmux socket ${socket()}`)
}
// HQ keeps running (nothing would restart it), but the user sees that something went wrong: one ⚠ item until they tick it off.
const crashed = (what: string) => (e: unknown) => {
  console.error(`[${what}]`, e)
  try {
    emit({ agentId: null, source: 'system', kind: 'backend.error', payload: { error: String(e) } })
    attention('backend_error', `HQ hit an unexpected error (${what}): ${String(e).slice(0, 200)}. It kept running; the backend log has the details.`)
  } catch {}
}
process.on('unhandledRejection', crashed('unhandledRejection'))
process.on('uncaughtException', crashed('uncaughtException'))
// tmux kill-session hangs up, a test HQ's stop() sends SIGTERM, Ctrl-C SIGINT. Agents and previews run on in tmux and a restart picks them up; test runs don't (Bug 69).
for (const [sig, code] of [['SIGTERM', 143], ['SIGHUP', 129], ['SIGINT', 130]] as const) process.once(sig, () => { killTestRuns(); killChecks(); process.exit(code) })
main().catch((e) => { console.error(e); process.exit(1) })
