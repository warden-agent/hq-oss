// UI server: static frontend, REST API, WebSocket (patches, events, terminals). 127.0.0.1 only, token + Host + Origin checked (uiguard.ts).
import { stopFrozen } from './bgruns.ts'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import { noFiveHourFigure, NO_FIVE_HOUR } from './scheduler.ts'
import { BIND, PATHS, PORTS, DEFAULTS, CHOICES, MODES, ENGINEER_LIMIT, NOTE_CAP, uiToken, validSetting } from './config.ts'
import { chooseAccount, envAccount, forgetAccount, githubAccount, ownLogin } from './ghaccount.ts'
import { setMode } from './modes.ts'
import { homeShort } from './projectname.ts'
import { q, getSetting, setSetting, now, one } from './db.ts'
import { bus, emit, patch, type Patch, type HqEvent } from './events.ts'
import { beats } from './beats.ts'
import { allAgents, getAgent, liveAgents, onDialog, pageAgent, update, type Agent } from './agents.ts'
import type { Term } from './terminal.ts'
import { termMessage } from './termws.ts'
import { capConnections } from './conncap.mjs'
import { createFeature, createTicket, launchEngineer, resumeEngineer, startReady, startReadyRepo, fillSlots, cancelTicket, cancelFeature, fixConflicts } from './tickets.ts'
import { readCriteria } from './criteria.ts'
import { messageTpm, restartTpm } from './tpm.ts'
import { freshStart, freshStartAll, parkRepo, resumeRepo, userStop } from './freshstart.ts'
import { clearRepo } from './clear.ts'
import { allowHost, HostRefused } from './allowhosts.ts'
import { removeRepo } from './remove.ts'
import { repos, features, tickets, getTicket, getRepo, closedWhy, repoOfAgent } from './records.ts'
import { messageRoute } from './msgroute.ts'
import { pump } from './heavy.ts'
import { addRepo, defaultParent, pickParent, pickRepo, repoAroundProject, syncGithubRepos, syncRepo } from './repos.ts'
import { createProject, githubReady, RepoHere } from './newproject.ts'
import { checkMerges, makePr, mergeTicket, pushAgain } from './mergewatch.ts'
import { allowProtected } from './protectedpaths.ts'
import { sendCheck, startCheck, stopCheck } from './hqcheck.ts'
import { answerReview, openReviews, pageReviews, getReview, getRevision, heldCount, isVerdict, VERDICTS } from './gate.ts'
import { interruptAndType, sendMessage, messagesForFeature, openQuestions, pausedRoles } from './delivery.ts'
import { wakeAll } from './wake.ts'
import { openAttention, resolveAttention } from './attention.ts'
import { heldByPause, pauseRole, resumeRole } from './pause.ts'
import * as tmux from './tmux.ts'
import { answerAsk, answerOpenAsks, openAsks } from './asks.ts'
import { freePort, NeedsSetup, previews, setPreviewCommand, startPreview, StepsOutdated, stopPreview } from './preview.ts'
import { approve, dismiss, launchWithoutRecipe, startHelper } from './launchhelper.ts'
import { answerSetup, dismissSetup, startSetupHelper } from './testsetup.ts'
import { answerSteps, dismissSteps, startStepsHelper } from './teststeps.ts'
import { runScenario, type Step } from './scenario.ts'
import { asObject } from './util.ts'
import { clampInt, closing, cookieValue, guardedServer, readJson, requestUrl, TooLarge, trust } from './reqguard.ts'
import { sameSecret } from './secretfile.ts'
import { refusal } from './uiguard.ts'
import { pageFile, leaveTokenLink, signInCookies, signOutCookies, uiHeaders, withoutToken, WS_PATHS } from './uiheaders.ts'
import { answerHello, pageKey } from './hello.ts'
import { startFirstMap } from './firstmap.ts'
import { mapViews } from './mapstore.ts'
import { allFindings, decideFinding, sendFindings } from './findings.ts'
import { answerTestCommand, autoCheck, autoResume, autoRetry, autoRuns, setAuto, setTestCmd, setUiTest, undoRun } from './auto.ts'
import { claudeInfo } from './claudecheck.ts'
import { testRunViews } from './testrun.ts'
import { pageFeed } from './pagefeed.ts'
import { agentEvents, eventLine, lineOwner } from './eventtext.ts'

/** The UI token, read as the server starts (index.ts has made it by then, or stopped with the reason). Never '' in use: sameSecret refuses an empty one. */
let TOKEN = ''
/** Bug 507: the largest WebSocket frame the page may send (ws's default is 100 MiB). It sends small JSON: terminal keys, a paste, a resize;
 *  a paste of 1 MiB is as much as the API takes in one message (reqguard.ts readJson). What HQ sends (snapshots, terminal output) isn't limited by it. */
export const WS_MAX_IN = 1024 * 1024
/** The most rows `/api/events?limit=` gives (tests read up to 2000). */
const EVENTS_MAX = 5000
const extras = new Map<string, Record<string, unknown>>() // non-column agent fields from patches (activity, steps, context, why HQ isn't typing a message yet)
/** After a restart the context meters start from each running agent's last measurement, not blank until its next turn. */
function seedExtras(): void {
  for (const r of q<{ agent_id: string; context_tokens: number | null; five_hour_pct: number | null; seven_day_pct: number | null }>(`SELECT u.agent_id, u.context_tokens, u.five_hour_pct,
    u.seven_day_pct FROM usage_samples u JOIN agents a ON a.id = u.agent_id WHERE a.status != 'exited' AND u.id IN (SELECT MAX(id) FROM usage_samples GROUP BY agent_id)`)) {
    extras.set(r.agent_id, { ...extras.get(r.agent_id), context_tokens: r.context_tokens, five_hour_pct: r.five_hour_pct, seven_day_pct: r.seven_day_pct })
  }
  // Bug 337: and each box's line as the last backend left it ("Thinking", the tool it uses). A line said again at start-up (a build's turn read back, a helper,
  // a run in the background, a turn that ended while HQ was down) has patched `extras` already and is newer: it stays
  for (const a of liveAgents()) { const cur = extras.get(a.id) ?? {}; if (a.activity && !('activity' in cur)) extras.set(a.id, { ...cur, activity: a.activity }) }
  // Bug 348: and each box's step count ("step 1/3"), counted from its task list as hooks.ts recordTask counts it; it was gone until the agent's next step
  for (const r of q<{ agent_id: string; total: number; done: number | null }>(`SELECT t.agent_id, COUNT(*) total, SUM(t.status = 'completed') done
    FROM task_progress t JOIN agents a ON a.id = t.agent_id GROUP BY t.agent_id`)) {
    const cur = extras.get(r.agent_id) ?? {}; if (!('steps_total' in cur)) extras.set(r.agent_id, { ...cur, steps_done: r.done ?? 0, steps_total: r.total })
  }
}
const EXTRAS = ['activity', 'last_message', 'steps_done', 'steps_total', 'context_tokens', 'five_hour_pct', 'seven_day_pct', 'type_waits']
bus.on('patch', (p: Patch) => {
  if (p.entity === 'agent' && p.patch) { const cur = extras.get(p.id) ?? {}; for (const [k, v] of Object.entries(p.patch)) if (EXTRAS.includes(k)) cur[k] = v; extras.set(p.id, cur) }
})
/** What follows a clicked Fresh start: the body's choice, else the user's setting ('wait' parks the work for Resume). */
const afterFresh = (v: unknown): 'continue' | 'park' => v === 'continue' || v === 'park' ? v : getSetting('after_fresh_start', DEFAULTS.after_fresh_start) === 'wait' ? 'park' : 'continue'
/** Bug 122: an exited agent has no activity line, even when a late patch (a build's turn coming up after it was stopped) left one in `extras`. */
const agentView = (a: Agent) => ({ ...pageAgent(a), ...extras.get(a.id), ...(a.status === 'exited' ? { activity: null } : {}) })

/** Bug 48: the frontend build HQ serves (its hashed script, e.g. index-pXb_ChmJ.js), or null when there's no build. A tab still
 *  running another build reloads itself (App.tsx). */
export function buildId(dist: string): string | null {
  try { return /\/assets\/(index-[\w-]+\.js)/.exec(fs.readFileSync(path.join(dist, 'index.html'), 'utf8'))?.[1] ?? null } catch { return null }
}
let DIST = '', BUILD: string | null = null, builtAt = -1
/** Read again whenever index.html changes: a build while HQ runs serves the new page at once, and a tab that loaded it must not
 *  be told it's out of date (it would reload forever). */
function build(): string | null {
  const at = (() => { try { return fs.statSync(path.join(DIST, 'index.html')).mtimeMs } catch { return 0 } })()
  if (at !== builtAt) { builtAt = at; BUILD = buildId(DIST) }
  return BUILD
}

function snapshot() {
  const agents = allAgents(); for (const id of extras.keys()) if (!agents.some((a) => a.id === id)) extras.delete(id) // agents too old to show
  return { autoRuns: autoRuns(), repos: repos(), features: features(), tickets: tickets(), agents: agents.map(agentView), messages: messagesForFeature(null, 300), reviews: pageReviews(),
    attention: openAttention(), asks: openAsks(), questions: openQuestions(), settings: Object.fromEntries(q<{ key: string; value: string }>('SELECT key, value FROM settings').map((r) => [r.key,
      JSON.parse(r.value)])), defaults: { ...DEFAULTS, github_env: envAccount(), choices: CHOICES, engineer_limit: ENGINEER_LIMIT, note_cap: NOTE_CAP, modes: MODES }, held: heldCount(),
        ports: PORTS, previews: previews(), build: build(), claude: claudeInfo(), testRuns: testRunViews(), maps: mapViews(repos().map((r) => r.id)),
        findings: allFindings(), archive: homeShort(PATHS.archive, process.env.HOME), // Bug 224: where Clear and Remove put HQ's notes
        hello: pageKey() } // Bug 491: what the page checks HQ's proof with before it reconnects
}
const json = (res: http.ServerResponse, code: number, obj: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
const cookieToken = (req: http.IncomingMessage): string | null => cookieValue(req.headers.cookie, 'hq') // Bug 507: a broken escape is no cookie, not a throw
/** Bearer or the cookie. The ?token= link only opens the page (which sets the cookie), so a token in a URL can't drive the API. */
/** Bug 513: through sameSecret, so no header, an empty bearer or an empty cookie never matches, whatever the token file held. */
const bearerOk = (req: http.IncomingMessage): boolean => sameSecret((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''), TOKEN)
const authed = (req: http.IncomingMessage): boolean => bearerOk(req) || sameSecret(cookieToken(req), TOKEN)
/** What a GET may do: read. Every change is a POST, so a page shown inside HQ (the live preview) can't make one with a link
 *  or an <img> (a cross-origin POST carries an Origin, which uiguard.ts refuses). */
const readRoute = ([r0, r1, r2, r3]: (string | undefined)[]): boolean => !r3 && ((['state', 'events', 'docs', 'beats'].includes(r0 ?? '') && !r1)
  || (r0 === 'reviews' && !r2) || (r0 === 'ticket' && !!r1 && !r2) || (r0 === 'agents' && !!r1 && (r2 === 'screen' || r2 === 'events')))

async function api(req: http.IncomingMessage, url: URL, res: http.ServerResponse): Promise<void> {
  const parts = url.pathname.split('/').filter(Boolean).slice(1) // after /api
  let body: Record<string, unknown> = {}
  if (req.method === 'POST') try { body = asObject(await readJson(req)) } catch (e) { return json(res, e instanceof TooLarge ? 413 : 400, { error: (e as Error).message }) }
  const [r0, r1, r2] = parts
  if (req.method !== 'POST' && !readRoute(parts)) return json(res, 405, { error: 'changes must be sent as POST' })
  try {
    if (r0 === 'state') return json(res, 200, snapshot())
    if (r0 === 'beats' && !r1 && req.method !== 'POST') return json(res, 200, beats()) // for tests: how often each timed look has ended (beats.ts)
    if (r0 === 'repos' && r1 && r2 === 'sync' && req.method === 'POST') return json(res, 200, await syncRepo(r1))
    if (r0 === 'repos' && r1 === 'pick' && req.method === 'POST') { try { return json(res, 200, await pickRepo()) } catch (e) { return json(res, 400, { error: (e as Error).message }) } }
    if (r0 === 'repos' && r1 === 'new-setup' && req.method === 'POST') {
      return json(res, 200, { parent: await defaultParent(), account: githubAccount()?.account ?? null, githubReady: await githubReady() })
    }
    // Bug 492: + Project → GitHub account…: `look` reads gh's own login (never guessed), `own`/`account`+`folder` choose, `forget` stops using it
    if (r0 === 'github-account' && !r1 && req.method === 'POST') {
      try {
        if (body.look === true) return json(res, 200, { own: await ownLogin() })
        if (body.forget === true) forgetAccount()
        else await chooseAccount(body.own === true ? { own: true, login: typeof body.login === 'string' ? body.login : undefined }
          : { account: String(body.account ?? ''), folder: String(body.folder ?? '') })
      } catch (e) { return json(res, 400, { error: (e as Error).message }) }
      emit({ agentId: null, source: 'ui', kind: 'github.account', payload: { account: githubAccount()?.account ?? null } })
      syncGithubRepos(); void checkMerges().catch(() => {}) // fetched as the new account, or blocked with the words; the watcher's notice follows
      return json(res, 200, { account: githubAccount() })
    }
    if (r0 === 'repos' && r1 === 'pick-folder' && req.method === 'POST') {
      try { return json(res, 200, await pickParent(String(body.start ?? ''))) } catch (e) { return json(res, 400, { error: (e as Error).message }) }
    }
    if (r0 === 'repos' && r1 === 'new' && req.method === 'POST') {
      try { return json(res, 200, await createProject(String(body.name ?? ''), String(body.parent ?? ''), body.github === true, undefined, body.nested === true)) } catch (e) {
        return e instanceof RepoHere ? json(res, 409, { error: e.message, existing: e.existing }) : json(res, 400, { error: (e as Error).message })
      }
    }
    if (r0 === 'repos' && !r1 && req.method === 'POST') { try { return json(res, 200, await addRepo(String(body.path ?? ''), body.name ? String(body.name) : undefined)) } catch (e) { return json(res, 400, { error: (e as Error).message }) } }
    if (r0 === 'features' && r1 && r2 === 'start-ready' && req.method === 'POST') { try { return json(res, 200, await startReady(r1)) } catch (e) { return json(res, 400, { error: (e as Error).message }) } }
    // The project's TPM (Bug 52): the TPM box's message (it starts the TPM if needed), Start TPM again, and Start for every ready ticket
    if (r0 === 'repos' && r1 && r2 === 'message' && req.method === 'POST') {
      try { const r = await messageTpm(r1, String(body.body ?? '')); return json(res, 200, { agent: agentView(r.agent), message: r.message }) } catch (e) { return json(res, 409, { error: (e as Error).message }) }
    }
    if (r0 === 'repos' && r1 && r2 === 'restart-tpm' && req.method === 'POST') { try { return json(res, 200, agentView(await restartTpm(r1, { why: 'ui' }))) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'repos' && r1 && r2 === 'mode' && req.method === 'POST') { try { return json(res, 200, setMode(r1, body.mode)) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'repos' && r1 && r2 === 'auto' && req.method === 'POST') { try { return json(res, 200, await setAuto(r1, !!body.on)) } catch (e) { return json(res, 409,
      { error: (e as Error).message }) } }
    if (r0 === 'repos' && r1 && r2 === 'around' && req.method === 'POST') { try { return json(res, 200, { around: await repoAroundProject(r1) }) }
      catch (e) { return json(res, 400, { error: (e as Error).message }) } }
    if (r0 === 'repos' && r1 && r2 === 'ui-test' && req.method === 'POST') { try { return json(res, 200, setUiTest(r1, !!body.on)) }
      catch (e) { return json(res, 400, { error: (e as Error).message }) } }
    if (r0 === 'repos' && r1 && r2 === 'auto-check' && req.method === 'POST') { try { return json(res, 200, await autoCheck(r1)) }
      catch (e) { return json(res, 400, { error: (e as Error).message }) } }
    if (r0 === 'repos' && r1 && r2 === 'auto-resume' && req.method === 'POST') { try { return json(res, 200, await autoResume(r1)) }
      catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'repos' && r1 && r2 === 'test-cmd-answer' && req.method === 'POST') {
      try { return json(res, 200, await answerTestCommand(r1, !!body.use)) } catch (e) { return json(res, 409, { error: (e as Error).message }) }
    }
    if (r0 === 'repos' && r1 && r2 === 'allowed-hosts' && req.method === 'POST') { // Bug 425: the user allows a download host for the project, or takes it off
      try { return json(res, 200, await allowHost(r1, String(body.host ?? ''), body.allow !== false)) }
      catch (e) { if (e instanceof HostRefused) return json(res, 400, { error: e.message }); throw e }
    }
    if (r0 === 'repos' && r1 && r2 === 'test-cmd' && req.method === 'POST') { try { return json(res, 200, setTestCmd(r1, String(body.cmd ?? ''))) } catch (e) { return json(res,
      400, { error: (e as Error).message }) } }
    if (r0 === 'repos' && r1 && r2 === 'first-map' && req.method === 'POST') { try { return json(res, 200, startFirstMap(r1)) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    // The findings loop (findings.ts): the user's decision on one finding, and Send
    if (r0 === 'repos' && r1 && r2 === 'findings' && parts[3] && req.method === 'POST') {
      try { return json(res, 200, decideFinding(r1, parts[3], { decision: body.decision as never, wording: body.wording as string | undefined, rule: body.rule as string | undefined })) }
      catch (e) { return json(res, 409, { error: (e as Error).message }) }
    }
    if (r0 === 'repos' && r1 && r2 === 'findings-send' && req.method === 'POST') { try { return json(res, 200, await sendFindings(r1)) } catch (e) { return json(res, 409,
      { error: (e as Error).message }) } }
    if (r0 === 'auto-runs' && r1 && r2 === 'undo' && req.method === 'POST') { try { return json(res, 200, await undoRun(r1)) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    // Bug 487: the user allows one kind of protected file for one ticket (or takes it back): only from here, never from an agent
    if (r0 === 'tickets' && r1 && r2 === 'protected' && req.method === 'POST') {
      try { return json(res, 200, await allowProtected(r1, String(body.kind ?? ''), body.allow !== false)) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'tickets' && r1 && r2 === 'auto-retry' && req.method === 'POST') { try { return json(res, 200, autoRetry(r1)) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'repos' && r1 && r2 === 'start-ready' && req.method === 'POST') { try { return json(res, 200, await startReadyRepo(r1)) } catch (e) { return json(res, 400, { error: (e as Error).message }) } }
    if (r0 === 'features' && r1 && r2 === 'cancel' && req.method === 'POST') { try { return json(res, 200, await cancelFeature(r1)) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'features' && req.method === 'POST') return json(res, 200, await createFeature(String(body.repoId), String(body.title), String(body.request)))
    if (r0 === 'tickets' && !r1 && req.method === 'POST') { // scripts and tests; the TPM's create_ticket insists on criteria, this takes a ticket with none
      const c = readCriteria(body.criteria ?? []); if ('error' in c) return json(res, 400, { error: c.error })
      return json(res, 200, createTicket(String(body.featureId), { title: String(body.title), size: String(body.size ?? 'M'), spec: String(body.spec ?? ''),
        expected_files: (body.expected_files as string[]) ?? [], depends_on: (body.depends_on as string[]) ?? [], criteria: c.list }))
    }
    if (r0 === 'tickets' && r1 && r2 === 'cancel') { try { return json(res, 200, await cancelTicket(r1)) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'tickets' && r1 && r2 === 'fix-conflicts') { try { return json(res, 200, await fixConflicts(r1)) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    // Bug 587: Push again on a "couldn't push" notice: HQ pushes what the engineer handed in at open_pr, and the ticket goes on
    if (r0 === 'tickets' && r1 && r2 === 'push-again' && req.method === 'POST') {
      try { return json(res, 200, await pushAgain(r1)) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'tickets' && r1 && r2 === 'make-pr') { try { return json(res, 200, await makePr(r1)) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    // "Have HQ test this" (hqcheck.ts): start a check of a finished ticket, stop it, and send what it found to the ticket's engineer
    if (r0 === 'tickets' && r1 && r2 === 'check' && req.method === 'POST') {
      try { return json(res, 200, await startCheck(r1)) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'tickets' && r1 && r2 === 'check-stop' && req.method === 'POST') return json(res, 200, { stopped: stopCheck(r1, 'you stopped it') })
    if (r0 === 'tickets' && r1 && r2 === 'check-send' && req.method === 'POST') {
      try { return json(res, 200, await sendCheck(r1)) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'tickets' && r1 && r2 === 'merge') { try { return json(res, 200, await mergeTicket(r1)) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'tickets' && r1 && r2 === 'launch') { try { return json(res, 200, agentView(await launchEngineer(r1))) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'agents' && r1 && r2 === 'message') {
      const a = getAgent(r1); if (!a) return json(res, 404, {})
      // Bug 294: during a Clear its TPM and engineers only write their notes and stop, and their messages go with the board; Urgent would cut a note off
      const closed = a.role === 'launcher' ? null : closedWhy(repoOfAgent(a) ?? ''); if (closed) return json(res, 409, { error: closed })
      // Bug 174: a stopped agent's message waits for the session that takes its place; with none to come, it would wait for ever
      const route = messageRoute(a, a.ticket_id ? getTicket(a.ticket_id) : undefined, a.repo_id ? getRepo(a.repo_id) : undefined)
      if ('none' in route) return json(res, 409, { error: `${a.display_name ?? a.id} has stopped, so a message can't reach it. ${route.none}` })
      const m = sendMessage({ repoId: a.repo_id, featureId: a.feature_id, channel: 'dm', from: 'user', to: a.id, reason: body.urgent ? 'urgent' : String(body.reason ?? 'fyi'), body: String(body.body ?? '') })
      if (a.role === 'tpm' && a.repo_id) answerOpenAsks(a.repo_id, m.body) // what the user tells the TPM answers what it asked (Bug 43)
      // Typed after Escape (a mod prompt is dropped after an interrupt), but never into a dialog or menu, where Enter picks an option:
      // then the mod delivers it as usual, once the agent is free.
      // Bug 195: nor into an agent whose role is paused: Urgent would start the turn the pause is there to prevent. It waits for Resume with the rest
      const typeable = !onDialog(a) && !['plan_review', 'exited'].includes(a.status) && !heldByPause(a) // after an API error it sits at its prompt (Bug 72)
      if (body.urgent && typeable) { emit({ agentId: a.id, source: 'ui', kind: 'urgent.interrupt', payload: {} }); await interruptAndType(a, m) }
      return json(res, 200, m)
    }
    if (r0 === 'agents' && r1 && r2 === 'fresh-start') {
      try { await freshStart(r1, { how: 'now', then: afterFresh(body.then) }); return json(res, 200, { ok: true }) } catch (e) { return json(res, 409, { error: (e as Error).message }) }
    }
    if (r0 === 'repos' && r1 && r2 === 'fresh-start-all') return json(res, 200, await freshStartAll(r1, afterFresh(body.then)))
    if (r0 === 'repos' && r1 && r2 === 'park') return json(res, 200, await parkRepo(r1))
    if (r0 === 'repos' && r1 && r2 === 'resume') return json(res, 200, await resumeRepo(r1))
    if (r0 === 'repos' && r1 && r2 === 'clear') { try { return json(res, 200, await clearRepo(r1)) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'repos' && r1 && r2 === 'remove' && req.method === 'POST') { try { return json(res, 200, await removeRepo(r1, typeof body.landing === 'string' ? body.landing : null)) }
      catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'tickets' && r1 && r2 === 'resume') { try { return json(res, 200, agentView(await resumeEngineer(r1))) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'agents' && r1 && r2 === 'stop-frozen-runs' && req.method === 'POST') {
      try { return json(res, 200, await stopFrozen(r1, 'user')) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'agents' && r1 && r2 === 'stop') { await userStop(r1); return json(res, 200, { ok: true }) } // Bug 473: calls off a fresh start
    if (r0 === 'agents' && r1 && r2 === 'takeover') { update(r1, { takeover_locked_until: body.locked ? now() + 365 * 86_400_000 : 0 }); return json(res, 200, { ok: true }) }
    if (r0 === 'agents' && r1 && r2 === 'type') { const a = getAgent(r1); if (!a) return json(res, 404, {}); update(r1, { takeover_locked_until: now() + getSetting('takeover_lock_s', DEFAULTS.takeover_lock_s) * 1000 }); await tmux.sendKeys(a.tmux_session, String(body.text ?? ''), body.enter !== false); return json(res, 200, { ok: true }) }
    if (r0 === 'agents' && r1 && r2 === 'events') { if (!getAgent(r1)) return json(res, 404, { error: 'no such agent' }) // Bug 121: its Events tab
      return json(res, 200, { events: agentEvents(r1, clampInt(url.searchParams.get('limit'), 300, 1, 1000)) }) }
    if (r0 === 'agents' && r1 && r2 === 'screen') { const a = getAgent(r1); if (!a) return json(res, 404, {}); return json(res, 200, { text: await tmux.capturePane(a.tmux_session, 200) }) }
    if (r0 === 'reviews' && r1 && !r2) { const rv = getReview(r1); if (!rv) return json(res, 404, {}); return json(res, 200, { ...rv, revision: getRevision(rv.plan_revision_id) }) }
    if (r0 === 'reviews' && r1 && r2 === 'answer') { const verdict = body.verdict; if (!isVerdict(verdict)) return json(res, 400, { error: `unknown verdict '${String(verdict)}' (one of ${VERDICTS.join(', ')})` }); return json(res, 200, answerReview(r1, verdict, { plan: body.plan ? String(body.plan) : undefined, message: body.message ? String(body.message) : undefined, note: typeof body.note === 'string' ? body.note : undefined, by: String(body.by ?? 'user') })) }
    if (r0 === 'reviews' && !r1) return json(res, 200, openReviews())
    if (r0 === 'asks' && r1 && r2 === 'answer') { try { return json(res, 200, await answerAsk(r1, String(body.answer ?? ''))) } catch (e) { return json(res, 409, { error: (e as Error).message }) } }
    if (r0 === 'attention' && r1 && r2 === 'resolve') { resolveAttention(r1); return json(res, 200, { ok: true }) }
    if (r0 === 'previews' && r1 && ['start', 'stop', 'command', 'setup', 'approve', 'dismiss', 'free-port'].includes(r2 ?? '')) {
      // Launch with nothing to run yet (no OK'd recipe, no ⚙ command) asks Claude to work it out (Bug 37)
      const start = () => startPreview(r1, null, { ticket: typeof body.ticket === 'string' ? body.ticket : null })
        .catch((e) => {
          const ticket = typeof body.ticket === 'string' ? body.ticket : null
          if (e instanceof NeedsSetup) return launchWithoutRecipe(r1, ticket)
          if (e instanceof StepsOutdated) return launchWithoutRecipe(r1, ticket, e.reason) // Bug 156: Claude fixes the steps, for a new OK
          throw e
        })
      const act = { start, stop: () => stopPreview(r1), command: () => setPreviewCommand(r1, typeof body.command === 'string' ? body.command : null),
        setup: () => startHelper(r1, body.why === 'fix' ? 'fix' : 'first'), approve: () => approve(r1), dismiss: () => dismiss(r1),
        'free-port': () => freePort(r1, Array.isArray(body.pids) ? body.pids.map(Number).filter((n: number) => Number.isInteger(n) && n > 1) : []) }[r2 as 'start']
      try { return json(res, 200, await act()) } catch (e) { return json(res, 409, { error: e instanceof Error ? e.message : String(e) }) }
    }
    if (r0 === 'previews' && r1 && r2 === 'test-setup' && req.method === 'POST') { // Tester & Checker, Part 3
      // Bug 508: the user's OK or No to a merged change that waits for it, as the page showed it (its ticket and time)
      const act = body.action === 'dismiss' ? () => dismissSetup(r1) : body.action === 'ok' || body.action === 'no'
        ? async () => answerSetup(r1, body.action === 'ok', { ticket: body.ticket, at: body.at }) : () => startSetupHelper(r1)
      try { await act(); return json(res, 200, { ok: true }) } catch (e) { return json(res, 409, { error: e instanceof Error ? e.message : String(e) }) }
    }
    if (r0 === 'repos' && r1 && r2 === 'test-steps' && req.method === 'POST') { // Bug 411: the user asks Claude to work the test steps out (again), or stops it
      // a first time, or again when there are steps already. Bug 499: the user's OK or No to commands HQ doesn't run by itself, as the page showed them
      const act = body.action === 'dismiss' ? () => dismissSteps(r1) : body.action === 'ok' || body.action === 'no' ? async () => answerSteps(r1, body.action === 'ok', body.cmds)
        : () => startStepsHelper(r1)
      try { await act(); return json(res, 200, { ok: true }) } catch (e) { return json(res, 409, { error: e instanceof Error ? e.message : String(e) }) }
    }
    if (r0 === 'previews' && r1 && r2 === 'scenario' && req.method === 'POST') { // a scripted scenario: the app on its seed, these steps, the timeline
      if (!Array.isArray(body.steps) || body.steps.length > 100) return json(res, 400, { error: 'steps: a list of at most 100' })
      const r = await runScenario(r1, body.steps as Step[], { name: typeof body.name === 'string' ? body.name.slice(0, 100) : undefined, show: 'scenario' })
      if (r === 'stopped') return json(res, 409, { error: 'stopped: the project was stopped or auto mode went off' })
      return 'why' in r && !('id' in r) ? json(res, 409, { error: r.why }) : json(res, 200, r)
    }
    if (r0 === 'settings' && req.method === 'POST') {
      const bad = validSetting(String(body.key), body.value); if (bad) return json(res, 400, { error: bad })
      // Bug 195: a role paused or resumed through the setting is paused or resumed like any other (its agents stopped, or told to carry on)
      const was = body.key === 'paused_roles' ? pausedRoles() : [], next = body.key === 'paused_roles' ? body.value as string[] : []
      setSetting(String(body.key), body.value); patch('setting', String(body.key), { value: body.value }); emit({ agentId: null, source: 'ui', kind: 'settings.changed', payload: { key: body.key } })
      for (const r of next.filter((x) => !was.includes(x))) pauseRole(r, 'paused in the settings')
      for (const r of was.filter((x) => !next.includes(x))) resumeRole(r)
      if (body.key === 'concurrency_cap') void fillSlots().catch(() => {})
      if (body.key === 'heavy_at_once') pump() // raised: whoever waits for a turn may go
      if (body.key === 'paused_roles' || body.key === 'batch_receive_s') wakeAll() // Bug 99: who may get a batch, or when one falls due
      if (body.key === 'pause_five_hour_pct' && noFiveHourFigure()) return json(res, 200, { ok: true, note: NO_FIVE_HOUR }) // Bug 160
      return json(res, 200, { ok: true })
    }
    if (r0 === 'roles' && r1 && r2 === 'resume') { resumeRole(r1); return json(res, 200, { ok: true }) }
    if (r0 === 'events') { // for tests and scripts. Bug 507: `?limit=-1` was every row
      const agent = url.searchParams.get('agent'), limit = clampInt(url.searchParams.get('limit'), 200, 1, EVENTS_MAX)
      return json(res, 200, agent ? q('SELECT * FROM events WHERE agent_id = ? ORDER BY id DESC LIMIT ?', agent, limit) : q('SELECT * FROM events ORDER BY id DESC LIMIT ?', limit))
    }
    if (r0 === 'docs') { const scope = url.searchParams.get('scope') ?? ''; return json(res, 200, q('SELECT * FROM docs WHERE scope = ?', scope)) }
    if (r0 === 'ticket' && r1) return json(res, 200, { ...getTicket(r1), handoff: one<{ text: string }>('SELECT text FROM docs WHERE scope = ? AND key = ?', `ticket:${r1}`, 'handoff')?.text ?? '' })
    json(res, 404, { error: 'not found' })
  } catch (e) { json(res, 500, { error: String(e) }) }
}

export function startUiServer(): http.Server {
  seedExtras(); TOKEN = uiToken()
  const dist = path.resolve(import.meta.dirname, '../../frontend/dist'); DIST = dist
  // Bug 507: guarded, so nothing a request holds can throw out of here and leave its connection open (or raise a notice)
  const srv = guardedServer('ui', async (req, res) => {
    const url = requestUrl(req.url, `http://${BIND}:${PORTS.ui}`)
    const isApi = (url?.pathname ?? req.url ?? '').startsWith('/api/'), no = refusal(req, PORTS.ui, isApi ? 'api' : 'page', bearerOk(req)) // Bug 490
    for (const [k, v] of Object.entries(uiHeaders(PORTS.ui, isApi))) res.setHeader(k, v) // Bug 506: on every answer below, refusals and errors too
    if (!url) { res.writeHead(400, { 'content-type': 'text/plain', ...closing(req) }); res.end('bad request'); return } // Bug 507: not a path
    if (no) { if (isApi) return json(res, 403, { error: no }); res.writeHead(403, { 'content-type': 'text/plain' }); res.end(no); return }
    if (isApi && answerHello(req, url, res, 'ui', '/api/hello')) return // Bug 491: the page asks HQ to prove it is HQ before its cookie goes out again
    if (isApi) { if (!authed(req)) return json(res, 401, { error: 'unauthorized' }); trust(req); return api(req, url, res) }
    // Bug 490: the page lives on 127.0.0.1 only, so its cookie never goes to a preview, which HQ opens on localhost
    if (req.headers.host?.toLowerCase() === `localhost:${PORTS.ui}`) {
      res.writeHead(302, { location: `http://${BIND}:${PORTS.ui}${req.url ?? '/'}`, 'set-cookie': signOutCookies() }); res.end(); return
    }
    // static: the ?token= link sets the cookie and (Bug 506) goes on to the same address without the token, so it doesn't stay in the address bar,
    // the history or a screen share. A page that has the cookie already loses a stale token from its address the same way
    const given = url.searchParams.get('token'), ok = sameSecret(given, TOKEN) // Bug 513: an empty ?token= is no link
    if (given !== null && !ok && !authed(req)) { res.writeHead(401, { 'content-type': 'text/plain' }); res.end("HQ: that link's token isn't HQ's. Open the link in ui-link in HQ's folder."); return }
    // Bug 544: the page and its files need no sign-in, as the cookie no longer comes with a page load (uiheaders.ts COOKIE_PATH). One that still does
    // was set on `/` before: it moves to /api
    const old = sameSecret(cookieToken(req), TOKEN), cookies = ok || old ? { 'set-cookie': signInCookies(TOKEN) } : {}
    if (ok || authed(req)) trust(req)
    if (given !== null) {
      const on = leaveTokenLink(withoutToken(url, `http://${BIND}:${PORTS.ui}`), String(req.headers['sec-fetch-site'] ?? ''))
      res.writeHead(on.code, { ...on.headers, 'cache-control': 'no-store', ...cookies })
      res.end(on.body); return
    }
    let file = pageFile(dist, url.pathname) // Bug 526: inside dist/ only
    if (!file || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html')
    if (!fs.existsSync(file)) { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>HQ backend is running</h1><p>Frontend not built yet. API at /api/state.</p>'); return }
    const ext = path.extname(file); const types: Record<string, string> = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' }
    // The page is checked every load; its scripts are named by their content, so a browser may keep them for good
    const cache = ext === '.html' ? 'no-cache' : url.pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
    res.writeHead(200, { 'content-type': types[ext] ?? 'application/octet-stream', 'cache-control': cache, ...(ext === '.html' ? cookies : {}) }); fs.createReadStream(file).pipe(res)
  }, (e) => emit({ agentId: null, source: 'system', kind: 'backend.error', payload: { server: 'ui', error: String(e) } }))
  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_IN })
  srv.on('upgrade', (req, socket, head) => {
    try { // Bug 507: a throw here (an event listener) was an uncaught exception, a notice, and a socket left open
      const url = requestUrl(req.url, `http://${BIND}:${PORTS.ui}`)
      if (!WS_PATHS.includes(url?.pathname ?? '') || refusal(req, PORTS.ui, 'ws', bearerOk(req)) || !authed(req)) { socket.destroy(); return } // Bug 490
      wss.handleUpgrade(req, socket, head, (ws) => onClient(ws))
    } catch (e) { socket.destroy(); emit({ agentId: null, source: 'system', kind: 'backend.error', payload: { server: 'ws', message: 'upgrade', error: String(e) } }) }
  })
  // Bug 551: one program holds at most PAGE_CONN_CAP connections to the page server at once, its page sockets (where terminals open, termws.ts) among them.
  // A browser holds six or so for HQ's address, and one socket a tab
  capConnections(srv, { perSource: PAGE_CONN_CAP, why: `HQ refuses more than ${PAGE_CONN_CAP} connections at once from one program to its page.` })
  srv.listen(PORTS.ui, BIND); return srv
}
/** Bug 551: how many connections to the page server one program may hold at once: far above a browser's handful, with every tab open. */
const PAGE_CONN_CAP = 256

function onClient(ws: WebSocket): void {
  // Bug 507: a frame over WS_MAX_IN closes this socket (1009) with an 'error' first, which with no listener would be an uncaught exception
  ws.on('error', () => {})
  const terms = new Map<string, Term>()
  const send = (obj: unknown) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)) }
  const feed = pageFeed() // Bug 98: agent patches that would change nothing on this tab aren't sent
  const sendSnapshot = () => { const data = snapshot(); feed.snapshot(data.agents); send({ type: 'snapshot', data }) }
  sendSnapshot()
  const onPatch = (p: Patch) => { const q = feed.patch(p); if (q) send({ type: 'patch', ...q }) }
  // Bug 121: the Events tab's line, not the payload (a spec can be 10 KB); kinds the tab leaves out aren't sent
  const onEvent = (e: HqEvent) => { const text = eventLine(e.kind, e.payload); if (text) send({ type: 'event', event: { id: e.id, at: e.at, agentId: lineOwner(e.agentId, e.payload), text } }) }
  const onSnapshot = () => sendSnapshot() // after a clear: whole rows are gone
  bus.on('patch', onPatch); bus.on('event', onEvent); bus.on('resnapshot', onSnapshot)
  ws.on('message', (raw) => {
    let m: Record<string, unknown>; try { m = JSON.parse(String(raw)) } catch { return }
    if (m.type !== 'snapshot') return termMessage(m, terms, send)
    try { sendSnapshot() } catch (e) { // a throw here would stall this socket (termws.ts)
      emit({ agentId: null, source: 'system', kind: 'backend.error', payload: { server: 'ws', message: 'snapshot', error: String(e) } })
    }
  })
  ws.on('close', () => { bus.off('patch', onPatch); bus.off('event', onEvent); bus.off('resnapshot', onSnapshot); for (const t of terms.values()) t.kill() })
}
