// The UI tester: as an auto run ends (never in manual mode, never per ticket), a code-blind tester uses the whole app in a real browser the way a person would,
// and reports where one would get stuck or confused. What it finds is a report in the run's summary; nothing is fixed or sent back by itself.
// 0. A throwaway checkout of main is made ready for the app first (HQ's browser, its ports, its installs: smoke.ts prepareApp), so nothing is paid for
//    on an app that can't be started here (Bug 380).
// 1. One call (Sonnet, no tools) writes about 30 scenarios from the feature map and the run's screen criteria as a plain "what's new" list (uitesterrules.ts).
//    For one ticket's check (hqcheck.ts, `onlyNew`) it writes a few for each of the ticket's screen criteria, and none about the rest of the app (Bug 453).
// 2. HQ starts the app once, in a throwaway checkout of main, inside its test sandbox, under the tester's host (uitesthost.mjs), which resets it before each
//    scenario and records each step on HQ's clock.
// 3. The scenarios run in small batches, each a fresh Claude Code session locked down as the `tester` role (roles.ts): Playwright MCP and HQ's two scenario
//    tools, nothing else; its browser in a sandbox of its own that reaches the app's port only and can't read the project (testrun.ts browserProfile).
//    Each scenario starts in a new browser, which remembers nothing of the one before: HQ closes it itself (uitestbrowser.mjs, Bug 453).
// 4. HQ turns what the browser ran into replayable steps, keeps each scenario's log, and the findings with their steps, in its own folder for the project.
// 5. With a test setup (Part 3), the app runs under HQ's recorder instead: its production start on the setup's seed, every API call, server line and data
//    change written down per scenario, kept next to the scenario's log as <id>.rec/ for the backend checker (Part 5). The tester sees none of it. HQ
//    writes those files itself, from the recorder's signed lines (Bug 541, recsink.ts): only the snapshots of the app's data come from the checkout.
// macOS only for now: on Linux the browser's sandbox would need the app in the same network namespace, which isn't built.
// Spike on the real 2.1.322, 2026-11-17: Playwright MCP 0.0.84 under HQ's sandbox; refused tools are off the tester's list; file:// and other ports refused;
// hooks given with --settings run with --setting-sources ''; a hook's deny holds. One small scenario: 10 s, about 30,000 tokens.
import fs from 'node:fs'
import path from 'node:path'
import type { Owner } from './testrun.ts'
import { createRequire } from 'node:module'
import { PATHS } from './config.ts'
import { call, PLAIN } from './checker.ts'
import { modelFor, testerFlags } from './roles.ts'
import { appSpec, blocked, headlessShell, prepareApp, startWhy, type LookPlan } from './smoke.ts'
import { browserProfile, inCheckout, runSandboxed } from './testrun.ts'
import { featureMap } from './uitestinputs.ts'
import { recordingFor } from './scenario.ts'
import { buildTimeline } from './timeline.ts'
import type { TestSetup } from './testsetupstore.ts'
import { stepWords as loopWords } from './findingrules.ts'
import type { Retry } from './loopinputs.ts'
import {
  BUDGET, keepPlan, ON_ELEMENT, keepReport, LOOK_TOOLS, numbered, PER_SESSION, PLAN_SCHEMA, PLAN_SYSTEM, planPrompt, scenariosFor, stepsOf, stepWords, TESTER_SYSTEM, testerPrompt,
  whatsNew,
  type Scenario, type ScenarioResult, type Step, type UiTest,
} from './uitesterrules.ts'
import type { Criterion } from './criteria.ts'
import { asObject, asPort, isPort, shq, startIn } from './util.ts'
import { copyPlain, ownFolder, readPlain, writePlain } from './safefs.mjs'
import { scrub, scrubDeep } from './secrets.ts'
import { CONTROL_HEADER, newKey, resultReader, type ResultReader } from './resultline.mjs'
import { recordingSink, type RecordingSink } from './recsink.ts'
import { callHost } from './hostcall.mjs'

const HOST = path.join(import.meta.dirname, 'uitesthost.mjs'), TOOLS = path.join(import.meta.dirname, 'uitestmcp.mjs'), RELAY = path.join(import.meta.dirname, 'uitestbrowser.mjs')
/** The browser relay's socket, in the browser's own folder (short: a socket's path may be 104 bytes at most). The scenario tools ask on it. */
const askSocket = (b: string): string => path.join(b, 'fresh.sock')
const require = createRequire(import.meta.url)
const MCP_CLI = (): string => path.join(path.dirname(require.resolve('@playwright/mcp/package.json')), 'cli.js')
const sdk = (): string => { const p = require.resolve('@modelcontextprotocol/sdk/server/mcp.js'), at = '@modelcontextprotocol/sdk'; return p.slice(0, p.indexOf(at) + at.length) }
const zod = (): string => path.dirname(require.resolve('zod'))
/** HQ's scenario tools as Claude Code starts them (uitestmcp.mjs): where HQ's own packages are, the host's port, the file with the run's control token in it
 *  (Bug 516: its path, never the token: sandboxed code can read another process's command line), the session's scenarios, and the browser relay's socket. */
const toolsArgs = (o: { ctrl: number; header: string; ids?: string[]; ask?: string; askMs?: number }): string[] =>
  [TOOLS, JSON.stringify({ sdk: sdk(), zod: zod(), ...o, ctrl: asPort(o.ctrl, 'the tester\'s host') })]
/** A session's time limit, and the whole run's (the host and the app go with it). */
const SESSION_MS = (Number(process.env.HQ_UITEST_SESSION_S) || 900) * 1000, HOST_START_MS = 120_000, SEED_MS = 120_000, BUILD_MS = 10 * 60_000
/** The browser's own folder: short, because the browser's sockets go in it and a socket's path may be 104 bytes at most. Named by the backend's pid, so a
 *  later backend can sweep a dead one's (sweepUiTmp). */
const TMP_ROOT = '/private/tmp', TMP_PREFIX = 'hq-ut-'
/** Bug 538: a run's browser folders, made new for each run: the owner's only (mkdtemp, 0700), and in no folder a sandboxed test run may write (Bug 498).
 *  So the browser's config file (browserServer) is HQ's alone until the browser tools read it, once, as they start: a file there may set what no flag
 *  does (an init script, a server port), while a flag beats the file on what both set (checked on Playwright MCP 0.0.86). */
const browserRoot = (): string => fs.mkdtempSync(path.join(TMP_ROOT, `${TMP_PREFIX}${process.pid}-`))

export type RunInput = { repoPath: string; repoId: string; runId: string; sha: string; plan: LookPlan; gen: Owner;
  tickets: { key: string; title: string; criteria: Criterion[] }[]; retry?: Retry[]
  ticketId?: string // one ticket's check (hqcheck.ts): the board shows the tester on its box
  /** One ticket's check: only its own screen criteria are tried, a few scenarios each, and the rest of the app is left to the run's end (Bug 453). */
  onlyNew?: boolean }

const skipped = (why: string, quiet?: boolean): UiTest => ({ at: Date.now(), state: 'skipped', why, ...(quiet ? { quiet } : {}) })
/** Where a run's scenarios, logs and findings are kept: HQ's own folder for the project, never the user's repo. Part 5 (findings) reads them from here. */
export const uiTestDir = (repoId: string, runId: string): string => path.join(PATHS.projects, repoId, 'uitest', runId)
/** A scenario's recording: its id as findings name it ("<run>/<scenario>"), and its folder. */
export const recordingId = (runId: string, sid: string): string => `${runId}/${sid}`
export function recordingDir(repoId: string, id: string): string | null {
  const m = /^([\w-]+)\/([\w-]+)$/.exec(id); if (!m) return null
  const dir = path.join(uiTestDir(repoId, m[1]!), `${m[2]}.rec`); return fs.existsSync(path.join(dir, 'actions.jsonl')) ? dir : null
}
/** Recordings are kept for the newest runs only: the checker reads a run's as it ends, and a fix is judged on a new recording, not the old one. */
const KEEP_RUNS = 5
function pruneRecordings(repoId: string): void {
  try {
    const root = path.dirname(uiTestDir(repoId, 'x')), runs = fs.readdirSync(root).map((n) => ({ n, t: fs.statSync(path.join(root, n)).mtimeMs })).sort((a, b) => b.t - a.t)
    for (const r of runs.slice(KEEP_RUNS)) for (const f of fs.readdirSync(path.join(root, r.n))) if (f.endsWith('.rec')) fs.rmSync(path.join(root, r.n, f), { recursive: true, force: true })
  } catch { /* none yet */ }
}

/** The tester on `sha` (main as the run leaves it). `stopped`: auto mode went off or stopped meanwhile; nothing is kept. Everything it starts (the checkout,
 *  the host with the app under it, each session with its browser) ends with it, however it ends. */
export async function runUiTest(o: RunInput): Promise<UiTest | 'stopped'> {
  if (process.platform !== 'darwin') return skipped('the UI tester runs on macOS only for now: its browser\'s sandbox is macOS\'s')
  const model = modelFor('tester', o.repoId), began = Date.now(), map = featureMap(o.repoId), news = whatsNew(o.tickets)
  const onlyNew = !!o.onlyNew, count = scenariosFor(news.ids.length, onlyNew)
  let tokens = 0, cost = 0
  // A step that ends untried once the plan was paid for keeps what it cost (Bug 380), for the check's results and the run's summary
  const paid = (why: string): UiTest => ({ ...skipped(why), ...(tokens ? { tokens, cost_usd: Math.round(cost * 100) / 100 } : {}) })

  // Bug 380: the app is made ready first, in the checkout (HQ's browser, the ports, the installs), and only then are the scenarios asked for, a paid call.
  // So a project HQ can't start here (a fixed port that is held and can't be moved, no browser, an install that fails) costs nothing. Only what can't be
  // known without starting the app comes after the plan. The checkout's signal is auto mode's: auto going off or stopping ends the planning call too, and
  // the board shows the tester meanwhile. Bug 460: a checkout of the run's own (hq-test-ui-check-1a2b3c4d: no longer than a ticket's test checkout), as two
  // ticket checks in a project can run at once. One folder for all had the last to start decide whose code was in it, and the first to end remove it
  const at = { dir: `ui-${o.runId}`, name: 'uitest' }, show = { repoId: o.repoId, ticketId: o.ticketId ?? null, what: 'tester' as const }
  const r = await inCheckout(o.repoPath, o.sha, at, o.gen, show, async (wt, signal): Promise<UiTest | 'stopped'> => {
    const got = await prepareApp(wt, o.plan, { signal, run: runSandboxed })
    if (got.kind === 'stopped') return 'stopped'
    if (got.kind !== 'ready') return skipped(got.kind === 'no_start' ? `the app couldn't be started (${got.why})` : got.why)
    const plan = got.plan // as it runs in this checkout: on other ports, when its own were in use (Bug 374)
    // HQ_UITEST_BROWSER_EXE: for the e2e's stand-in Claude Code, which starts no browser
    const exe = process.env.HQ_UITEST_BROWSER_EXE || headlessShell(); if (!exe) return skipped('HQ\'s browser isn\'t on this machine')

    // 1. The scenarios
    const planned = await call({ args: ['--model', model, '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', ...PLAIN, '--json-schema', PLAN_SCHEMA,
      '--system-prompt', PLAN_SYSTEM], prompt: planPrompt(map, news.lines, count, onlyNew), signal })
    if (planned.kind === 'error') return skipped(`the tester couldn't plan its scenarios (${planned.why})`)
    if (planned.kind === 'stopped' || signal.aborted) return 'stopped'
    tokens += planned.tokens; cost += planned.r.total_cost_usd ?? 0
    // Findings a replay couldn't reproduce by script (Part 5): tried again by goal, first. The goal leads as given: Part 5 matches results back by it. Under
    // it, what was seen then (the tester's own finding) or HQ's instruction (the checker's: its words never reach the tester), and the old steps in words,
    // which no longer fit the app: the tester finds its own way. The title is what the summary calls it
    const retry = (o.retry ?? []).map((f) => ({ title: `Again: ${(f.own ? f.what : f.expected || f.what).slice(0, 80)}`, goal: [f.goal,
      f.own ? `Seen before: ${f.what}` : f.what,
      f.steps.length ? `The steps then, which may not fit the app any more (find your own way): ${f.steps.map(loopWords).join(' → ')}` : ''].filter(Boolean).join('\n') }))
    const scenarios = keepPlan(planned.r.structured_output as unknown, count, news.ids, retry)
    if (!scenarios.length) return paid('the tester\'s plan had no scenarios HQ could use')
    // Its folder starts empty: a run whose tester was stopped halfway and starts again keeps nothing of the first try
    const dir = uiTestDir(o.repoId, o.runId); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(scenarios, null, 1))

    // 2–4. The app, and the scenarios in batches
    const out = hostFolder(wt), hostStop = new AbortController(), stop = () => hostStop.abort(); signal.addEventListener('abort', stop)
    const rec = recordingFor(o.repoId, wt, plan, o.ticketId) // the project's test setup (a ticket's check: with its change): with one, the app runs under HQ's recorder
    const spec = { ...appSpec(wt, plan), out, ids: scenarios.map((s) => s.id), budget: BUDGET, looks: LOOK_TOOLS, shots: ['take_screenshot'], onElement: ON_ELEMENT,
      ...('record' in rec ? { record: rec.record } : {}) }
    const sessions = Math.ceil(scenarios.length / PER_SESSION) // the host's time limit: every session's, and the app's start
    // Under the recorder the start is the setup's: its seed command first, and a production build when it has one (the recorder's own limits for each)
    const startMs = HOST_START_MS + ('record' in rec ? SEED_MS + (rec.record.parts.some((x) => x.build) ? BUILD_MS : 0) : 0)
    const ids = new Set(scenarios.map((s) => s.id)), recIn = (id: string): string => path.join(dir, `${id}.rec`)
    const said = hostWords((tag) => ids.has(tag) ? recIn(tag) : null)
    const header = controlHeader(dir, said.token), host = runSandboxed(wt, `exec ${shq(process.execPath)} ${shq(HOST)} ${shq(JSON.stringify(spec))}`,
      { network: false, timeoutMs: SESSION_MS * sessions + startMs, signal: hostStop.signal, block: blocked(plan), input: said.input, onStdout: said.take })
    const tmp = browserRoot()
    // Bug 551: a host that ended (the app under test can end it) is never started again for this run: no session is paid for after it
    let hostGone = false; void host.then(() => { hostGone = true })
    const GONE = 'HQ\'s tester host had stopped; the app under test may have ended it'
    try {
      const up = await hostUp(said, signal, startMs)
      if (up === 'stopped') return 'stopped'
      if (!up.started) return paid(startWhy(up.why ?? 'the app didn\'t start', plan))
      const origin = `http://localhost:${up.port}`, results: ScenarioResult[] = []
      const setup = 'setup' in rec && up.recorded ? rec.setup : null
      const unrecorded = setup ? null : 'why' in rec ? rec.why : `the app didn't start on its test setup (${up.unrecorded ?? 'no reason given'})`
      for (let i = 0, n = 0; i < scenarios.length; i += PER_SESSION, n++) {
        const batch = scenarios.slice(i, i + PER_SESSION), b = path.join(tmp, `b${n}`)
        if (hostGone) { for (const s of batch) results.push(writeResult(dir, resultOf(s, said, origin, news.ids, GONE))); continue }
        for (const d of ['empty', 'home', 'out']) fs.mkdirSync(path.join(b, d), { recursive: true })
        const scenarioTools = { type: 'stdio', command: process.execPath, args: toolsArgs({ ctrl: up.ctrl, header, ids: batch.map((s) => s.id), ask: askSocket(b) }) }
        const mcp = { browser: browserServer(b, up.port, o.repoPath, exe), uitest: scenarioTools }
        const c = await call({ args: [...testerFlags({ model, mcp, ctrl: up.ctrl, header }), ...PLAIN, '--system-prompt', TESTER_SYSTEM], cwd: path.join(b, 'empty'),
          prompt: testerPrompt({ map, news: news.lines, scenarios: batch, budget: BUDGET, onlyNew }), signal, timeoutMs: SESSION_MS })
        if (c.kind === 'stopped' || signal.aborted) return 'stopped'
        // A session that ended mid-scenario (its time limit, an API error, or it simply stopped) leaves it open: it's written as it stands, and the next
        // session's first scenario can begin
        await closeSession(up.ctrl, said, signal)
        if (signal.aborted) return 'stopped'
        if (c.kind === 'result') { tokens += c.tokens; cost += c.r.total_cost_usd ?? 0 }
        // The host couldn't reset the app for a scenario and told the tester to stop: that's why the rest weren't run, not the session's end (Bug 170)
        const reset = resetFailed(said)
        for (const s of batch) {
          const res = resultOf(s, said, origin, news.ids, reset ? `HQ couldn't reset the app: ${reset}` : hostGone ? GONE
            : c.kind === 'error' ? `the session ended early (${c.why})` : 'the session ended before it')
          if (setup && res.outcome !== 'not_run' && keepRecording(said, s, path.join(out, 'rec', s.id), recIn(s.id), path.join(b, 'out'), setup, ranOf(s, said, origin), wt)) {
            res.recording = recordingId(o.runId, s.id)
          } else fs.rmSync(recIn(s.id), { recursive: true, force: true }) // what HQ wrote of it, when it isn't kept
          results.push(writeResult(dir, res))
        }
      }
      pruneRecordings(o.repoId)
      const findings = numbered(results.flatMap((x) => x.findings))
      return { at: Date.now(), state: 'done', model, tokens, cost_usd: Math.round(cost * 100) / 100, ms: Date.now() - began, sessions, findings, ...(unrecorded ? { unrecorded } : {}),
        ...(plan.moved?.length ? { moved: plan.moved } : {}),
        scenarios: results.map((x) => ({ id: x.scenario.id, kind: x.scenario.kind, title: x.scenario.title, outcome: x.outcome, actions: x.steps.length, ...(x.why ? { why: x.why } : {}),
          ...(x.scenario.criteria?.length ? { criteria: x.scenario.criteria } : {}) })) }
    } finally {
      signal.removeEventListener('abort', stop); stop(); await host; said.sink.close()
      fs.rmSync(tmp, { recursive: true, force: true }); fs.rmSync(header, { force: true })
    }
  })
  return r
}

/** The browser tools as Claude Code starts them: Playwright MCP in the browser's sandbox, behind HQ's relay (uitestbrowser.mjs: every message passed on, and
 *  the browser closed when a scenario starts, Bug 453), with nothing of the backend's environment, its home and temp folder
 *  its own (`b`), told the app's address as the one origin it may ask for. Its Chromium may open that port even when it's one browsers refuse (6000, Bug
 *  433): a flag Playwright MCP takes only from a config file, written in `b`. */
function browserServer(b: string, port: number, project: string, exe: string): { type: 'stdio'; command: string; args: string[] } {
  asPort(port, 'the app') // Bug 486: it goes into the browser's flags and config, and its sandbox profile (browserProfile checks it there too)
  const env = { HOME: path.join(b, 'home'), TMPDIR: b, PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: process.env.LANG ?? 'en_US.UTF-8' }
  // Bug 498: `b` is in a folder HQ just made that no sandboxed run may write (testrun.ts runWrites); never through a link all the same
  const config = path.join(b, 'browser.json'); writePlain(config, JSON.stringify({ browser: { launchOptions: { args: [`--explicitly-allowed-ports=${port}`] } } }))
  const flags = ['--headless', '--isolated', '--browser', 'chromium', '--executable-path', exe, '--no-sandbox', '--output-dir', path.join(b, 'out'), '--config', config,
    '--viewport-size', '1280x800', '--allowed-origins', `http://localhost:${port}`, '--block-service-workers', '--image-responses', 'allow']
  const run = `cd ${shq(path.join(b, 'empty'))} && exec ${[process.execPath, RELAY, askSocket(b), process.execPath, MCP_CLI(), ...flags].map(shq).join(' ')}`
  // Chromium's own sandbox is off (--no-sandbox): macOS refuses a sandbox inside a sandbox, and the page then crashes at once (spike). HQ's holds.
  // Bug 575: from its empty folder, whatever folder Claude Code is in
  return { type: 'stdio', ...startIn(path.join(b, 'empty'), { command: '/usr/bin/env', args: ['-i', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), '/usr/bin/sandbox-exec',
    '-p', browserProfile(b, port, project), '/bin/sh', '-c', run] }) }
}

type Up = { started: boolean; why?: string; ctrl: number; port: number; recorded?: boolean; unrecorded?: string }
/** Keeps a scenario's recording in HQ's folder `to`: the recorder's lines, which HQ wrote there as the host told them (Bug 541), only when every one the
 *  host said the scenario had came; the snapshots of the app's data from the host's folder `from` (in the checkout, which goes), only when each still has
 *  the hash the recorder told; the page's console errors from the browser tools' own log (`browserOut`); and the timeline built from them. False when there
 *  is nothing to keep, or nothing HQ can trust. Sandboxed code wrote `from`: only its plain files and folders are kept, and only when no folder between
 *  `under` (the checkout) and it is a link (Bug 484). */
function keepRecording(said: Said, s: Scenario, from: string, to: string, browserOut: string, setup: TestSetup, ran: Map<number, string> = new Map(), under = from): boolean {
  try {
    if (!said.sink.complete(s.id, asObject(said.reader.last(`scenario/${s.id}`)).rec) || !fs.existsSync(path.join(to, 'actions.jsonl'))) return false
    fs.rmSync(path.join(to, 'snapshots'), { recursive: true, force: true }); copyPlain(path.join(from, 'snapshots'), path.join(to, 'snapshots'), { under })
    if (!said.sink.snapshotsHold(s.id, to, setup.snapshot)) return false
    // Each action under the name of what the browser ran for it ("click button Add"), which the host couldn't know when it stamped the action's start
    if (ran.size) {
      const marks = readPlain(path.join(to, 'actions.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { label: string; action: number })
      writePlain(path.join(to, 'actions.jsonl'), marks.map((m) => `${JSON.stringify(m.label === 'reset' ? m : { ...m, label: scrub(ran.get(m.action) ?? m.label) })}\n`).join('')) // Bug 505
    }
    const seen = consoleErrors(path.join(to, 'console-refs.jsonl'), browserOut)
    if (seen.length) writePlain(path.join(to, 'browser.jsonl'), seen.map((x) => `${JSON.stringify(scrubDeep(x))}\n`).join(''), { append: true })
    buildTimeline(to, { endpoints: setup.endpoints, limits: setup.limits, name: `${s.id} ${s.title}` })
    return true
  } catch { return false }
}
/** What the browser ran for each recorded action of a scenario, by the action's number, in a few words: from the host's log, where each step has the
 *  recorder's number for it and the browser tool's answer with the code it ran. */
function ranOf(s: Scenario, said: Said, origin: string): Map<number, string> {
  const ran = new Map<number, string>(), k = keptOf(said.reader.last(`scenario/${s.id}`))
  for (const e of k?.log ?? []) { const steps = e.ok && e.action ? stepsOf(e.answer, origin) : []; if (steps.length) ran.set(e.action!, steps.map(stepWords).join(', then ').slice(0, 200)) }
  return ran
}
/** The console errors the browser tools wrote down for a scenario. The host noted which lines of the tools' console log each step added (uitesthost.mjs);
 *  the log itself is in the browser's own folder, which only HQ reads: a file named there by anything but its own name (`../x`) is not read
 *  (Bug 484). Its lines, as Playwright MCP 0.0.84 writes them (looked at for real, 2026-11-17):
 *  `[  1234ms] [ERROR] text @ http://…:12` for console.error, `[  1240ms] TypeError: …` for an uncaught error. */
function consoleErrors(refs: string, browserOut: string): { at: number; kind: 'console'; text: string; action: number | null }[] {
  let lines: { at: number; file: string; from: number; to: number; action: number | null }[] = []
  try { lines = readPlain(refs).split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
  const out: { at: number; kind: 'console'; text: string; action: number | null }[] = [], logs = new Map<string, string[]>()
  for (const r of lines) {
    if (typeof r.file !== 'string' || !r.file || path.basename(r.file) !== r.file || r.file === '..') continue
    if (!logs.has(r.file)) { try { logs.set(r.file, readPlain(path.join(browserOut, r.file)).split('\n')) } catch { logs.set(r.file, []) } }
    for (const l of logs.get(r.file)!.slice(r.from - 1, r.to)) {
      // console.error says [ERROR]; an uncaught error has no level, and its stack follows on lines of their own. A failed request is the API row's to tell
      const m = /^\[\s*\d+ms\] (?:\[([A-Z]+)\] )?(.*)$/.exec(l); if (!m || (m[1] && m[1] !== 'ERROR') || /^Failed to load resource/.test(m[2]!)) continue
      out.push({ at: r.at, kind: 'console', text: m[2]!.replace(/ @ \S+$/, '').slice(0, 500), action: r.action })
    }
  }
  return out
}
/** The host's folder in the checkout `wt`, emptied before the host starts (Bug 486): what is there now came from the commit under test or its installs, never
 *  from this run's host. A link there is removed, not followed (rmSync doesn't follow links); the host makes its own. */
function hostFolder(wt: string): string {
  const out = path.join(wt, '.hq-uitest'); fs.rmSync(out, { recursive: true, force: true }); return out
}
/** What the host tells HQ (uitesthost.mjs `tell`): signed lines of its own stdout (resultline.mjs), which nothing it starts can write to, with a key it reads
 *  on its stdin. Never a file in the checkout, which the commit under test, its installs and the app can all write (Bugs 486, 501). `input`: for its stdin,
 *  the key and the run's control token (Bug 516: what every call to the host shows, which the app beside it never sees); `take` gets its stdout as it
 *  comes; `first` is its first word ('up'); `reader` has the rest: each scenario as it ended, a reset that failed. `sink` writes the recordings' lines
 *  (Bug 541) in HQ's folder `folderOf` names for each scenario. */
type Said = { key: string; token: string; input: string; take: (s: string) => void; first: () => unknown; reader: ResultReader; sink: RecordingSink }
function hostWords(folderOf: (tag: string) => string | null = () => null): Said {
  const key = newKey(), token = newKey(), sink = recordingSink(folderOf), reader = resultReader(key, (kind, v) => { if (kind === 'rec') sink.take(v) })
  return { key, token, input: `${key}\n${token}\n`, take: reader.feed, first: () => reader.last('up'), reader, sink }
}
/** Bug 516: the run's control token, as the header line its callers outside the sandbox send (the tester's hooks, uitesthook.mjs, and its scenario tools),
 *  in a file of the owner's only in `dir`, HQ's own folder for the run, which no sandboxed run or browser of HQ's can read (testrun.ts hiddenPaths: all of
 *  HQ's home). Not on a command line nor in an environment, which sandboxed code can read of another process. Removed as the run ends. */
function controlHeader(dir: string, token: string): string {
  const f = path.join(dir, 'control-header'); fs.rmSync(f, { force: true }); fs.writeFileSync(f, `${CONTROL_HEADER}: ${token}\n`, { mode: 0o600, flag: 'wx' }); return f
}
/** A session is over: the host tells HQ a scenario it left open (POST /close), answering how many lines it has said, and HQ reads that many before it reads
 *  what the session left. Stdout and the answer come on two channels, either first. A host that doesn't answer, or says less, is waited for no longer. */
async function closeSession(ctrl: number, said: Said, signal: AbortSignal): Promise<void> {
  // Bug 551: the token goes only to a host that proved it is this run's
  const c = await callHost(asPort(ctrl, 'the tester\'s host'), 'close', '{}', { name: CONTROL_HEADER, value: said.token }, 10_000)
  let r: unknown = null; if ('text' in c) { try { r = JSON.parse(c.text) } catch { /* no answer HQ can read */ } }
  const n = asObject(r).said; if (!Number.isSafeInteger(n)) return
  for (const t0 = Date.now(); said.reader.count() < (n as number) && Date.now() - t0 < 10_000 && !signal.aborted;) await new Promise((x) => setTimeout(x, 20))
}
/** Waits for the host to say the app is up (or why not). */
async function hostUp(said: { first: () => unknown }, signal: AbortSignal, limit: number): Promise<Up | 'stopped'> {
  for (const t0 = Date.now(); Date.now() - t0 < limit;) {
    if (signal.aborted) return 'stopped'
    if (said.first() !== undefined) return upOf(said.first())
    await new Promise((r) => setTimeout(r, 200))
  }
  return { started: false, why: `the app wasn't up within ${Math.round(limit / 1000)} s`, ctrl: 0, port: 0 }
}
/** What the host said, as HQ takes it, checked all the same where it is used: the two ports must be whole numbers in range, or the start counts as failed,
 *  and the words are kept as words (Bug 486). The host itself always gives both. */
function upOf(said: unknown): Up {
  const o = asObject(said), words = (v: unknown): string | undefined => (typeof v === 'string' && v ? v.slice(0, 500) : undefined)
  if (o.started !== true) return { started: false, why: words(o.why), ctrl: 0, port: 0 }
  if (!isPort(o.ctrl) || !isPort(o.port)) return { started: false, why: 'the tester\'s host gave HQ an address it can\'t use', ctrl: 0, port: 0 }
  const unrecorded = words(o.unrecorded)
  return { started: true, ctrl: o.ctrl, port: o.port, recorded: o.recorded === true, ...(unrecorded ? { unrecorded } : {}) }
}

/** Why the host's last reset failed in a session (uitesthost.mjs), if one did; taken once, so the next session starts with none. */
function resetFailed(said: Said): string | null {
  const r = said.reader.pop('reset-failed'); if (r === undefined) return null
  const why = asObject(r).why; return typeof why === 'string' && why ? why.slice(0, 300) : 'no reason given'
}

type Logged = { at: number; ms: number; tool: string; ok: boolean; answer: string; action?: number }
type Kept = { log: Logged[]; report: unknown }
/** A scenario as the host told it (uitesthost.mjs `write`), as HQ takes it, or null when it isn't one: each step's time, tool, outcome and the browser's answer
 *  of the right kinds and lengths (Bug 501: they are put into words and steps), and the tester's report, which keepReport checks. Nothing else is kept. */
function keptOf(v: unknown): Kept | null {
  const o = asObject(v); if (!Array.isArray(o.log) || o.log.length > 500) return null
  const whole = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0
  const log = o.log.map((y): Logged | null => {
    const e = asObject(y)
    if (!whole(e.at) || !whole(e.ms) || typeof e.tool !== 'string' || typeof e.ok !== 'boolean' || typeof e.answer !== 'string') return null
    return { at: e.at, ms: e.ms, tool: e.tool.slice(0, 60), ok: e.ok, answer: e.answer.slice(0, 12_000), ...(whole(e.action) && e.action > 0 ? { action: e.action } : {}) }
  })
  return log.every((e) => e) ? { log: log as Logged[], report: o.report ?? null } : null
}
/** A scenario's result, kept in the run's folder as it is told. */
function writeResult(dir: string, res: ScenarioResult): ScenarioResult { fs.writeFileSync(path.join(dir, `${res.scenario.id}.json`), JSON.stringify(res, null, 1)); return res }
/** A scenario as the host recorded it: its steps from the code the browser ran, its log, and what of the tester's report HQ keeps. `notRun`: why, when the
 *  host has nothing for it. */
function resultOf(s: Scenario, said: Said, origin: string, ids: string[], notRun: string): ScenarioResult {
  const k = keptOf(said.reader.last(`scenario/${s.id}`))
  if (!k) return { scenario: s, outcome: 'not_run', why: notRun, steps: [], log: [], findings: [], notes: [], recording: null }
  const per = k.log.map((e) => (e.ok ? stepsOf(e.answer, origin) : []))
  const acts: Step[][] = [], pages: { after: number; text: string }[] = []
  k.log.forEach((e, i) => {
    if (e.tool === 'snapshot' && e.ok) pages.push({ after: acts.length, text: /### Snapshot\s*```yaml\n([\s\S]*?)```/.exec(e.answer)?.[1] ?? '' })
    if (per[i]!.length) acts.push(per[i]!)
  })
  const log = k.log.map((e, i) => ({ at: e.at, ms: e.ms, tool: e.tool, ok: e.ok, ...(per[i]!.length ? { step: per[i] } : {}),
    ...(!e.ok ? { note: e.answer.replace(/\s+/g, ' ').slice(0, 200) } : {}) }))
  if (!k.report) return { scenario: s, outcome: 'not_run', why: 'the tester didn\'t finish it', steps: per.flat(), log, findings: [], notes: [], recording: null }
  return { scenario: s, ...keepReport(k.report, s, acts, pages, ids), steps: per.flat(), log, recording: null }
}

/** Removes the browser folders of testers whose backend is gone: one that died mid-run never got to. */
export function sweepUiTmp(): string[] {
  if (process.platform !== 'darwin') return []
  const gone: string[] = []
  for (const d of fs.readdirSync(TMP_ROOT)) {
    const pid = Number(new RegExp(`^${TMP_PREFIX}(\\d+)-`).exec(d)?.[1]); if (!pid || pid === process.pid) continue
    try { process.kill(pid, 0); continue } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EPERM') continue }
    if (!ownFolder(path.join(TMP_ROOT, d))) continue // Bug 526: /tmp is everyone's
    try { fs.rmSync(path.join(TMP_ROOT, d), { recursive: true, force: true }); gone.push(d) } catch { /* next start */ }
  }
  return gone
}
export const _forTests = { resultOf, browserServer, browserRoot, consoleErrors, keepRecording, ranOf, resetFailed, askSocket, toolsArgs, hostFolder, hostWords, hostUp, closeSession, keptOf,
  controlHeader }
