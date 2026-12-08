// The UI tester's host (uitester.ts): runs inside HQ's test sandbox in the run's throwaway checkout of main, for the whole of the tester's run. It starts the
// app as its launch recipe says (appstart.mjs), resets it before each scenario, and answers on a localhost port of its own:
//   POST /start  {id}      a scenario begins: the app is reset to a clean start; answers { ok, url } (from the tester's scenario tools, uitestmcp.mjs)
//   POST /pre    hook JSON a browser tool is about to run (Claude Code's PreToolUse hook): stamped on HQ's clock, and refused past the scenario's budget
//   POST /post   hook JSON it ran (PostToolUse): stamped, with what it answered
//   POST /finish {id, report}  the scenario is over: everything about it is told to HQ
//   POST /close             a session ended: a scenario it left open is told as it stands, with no report (from HQ); answers how many lines it has said
//   POST /cant   {id, why}  the scenario can't begin: the tester's browser couldn't be closed for it (uitestmcp.mjs, Bug 453); kept as a reset that failed
// Bug 516: the app runs beside the host, in the same sandbox, and can reach its port. So every call shows the run's control token (CONTROL_HEADER), which
// HQ gives the host on its stdin after its key, and its callers in a file the sandbox can't read (uitester.ts controlHeader): HQ itself, the tester's hooks
// and its scenario tools. A call without it, to a route that isn't one, not a POST, or with a body past its limit is refused, and nothing is said. A
// scenario id is one HQ planned for this run (spec.ids) or none, and the one path made from it (recDir) stays inside the recordings' folder.
// Bug 551: the app can still end the host and listen on its port in its place. So the host first proves itself to every caller: GET /hello?n=<nonce> is
// answered, with no token asked, with the proof for that nonce under the run's token (hostcall.mjs), and the callers send the token only on the connection
// the proof came on. And one program can hold at most CONN_CAP connections to the port at once (conncap.mjs).
// With the project's test setup (spec.record), the app runs under HQ's recorder (recorder.mjs), as a scripted scenario's does: its production start on a clean
// seed, behind the recorder's proxy, whose address is the one the tester's browser is given. Each scenario gets a recording of its own: every API call, the
// server's output, and the stored data after each action, for the backend checker to read afterwards. A reset is the recorder's. Bug 541: the recording's
// lines go to HQ on the same signed channel as the rest (HQ writes the files, in its own folder); only the snapshots of the app's data stay in
// <out>/rec/<id>/snapshots. A scenario's line says how many lines its recording had, so HQ knows when one never came.
// With no test setup, or one the recorder can't start the app on (its first word says why, `unrecorded`), nothing is recorded and the reset is a plain one: the
// app is stopped, the checkout's files are put back as they were before the app first started (a copy taken then, without .git and node_modules), and the
// app is started again on the same port. Each part runs in a process group of its own (appstart.mjs), which a stop ends whole: `npm start` and any other
// start that forks would otherwise keep its port (Bug 170). A reset that fails is told to HQ, as the reason the scenarios after it weren't run.
// Plain Node, no imports from HQ.
// What it tells HQ (its first word: the app is up, on which ports, or why not; each scenario as it ends; a reset that failed) is a signed line on its own
// stdout (resultline.mjs): nothing it starts writes there (each part's output comes to the host), while the checkout, where it keeps the recordings, is the
// app's to write too (Bugs 486, 501). The key comes on its stdin, read before anything starts.
// spec: { parts, show, startMs, out, ids: string[], budget: { actions, looks, screenshots }, looks: string[], shots: string[], onElement: string[],
//         record?: { root, parts, snapshot, seed } (recorder.mjs's spec, without `out`) }
import { timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { startApp, stopApp as stopParts } from './appstart.mjs'
import { startRecording } from './recorder.mjs'
import { CONTROL_HEADER, readInput, sayer } from './resultline.mjs'
import { hostProof, NONCE } from './hostcall.mjs'
import { capConnections } from './conncap.mjs'

const spec = JSON.parse(process.argv[2]), given = readInput(), tell = sayer(given.key)
/** The run's control token (Bug 516), never written anywhere; with none given every call is refused. */
const TOKEN = /^[0-9a-f]{64}$/.test(given.more[0] ?? '') ? Buffer.from(given.more[0]) : null
/** The scenarios HQ planned for this run: the only ids the host takes. */
const PLANNED = new Set((Array.isArray(spec.ids) ? spec.ids : []).filter((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)))
const planned = (v) => typeof v === 'string' && PLANNED.has(v) ? v : null
// What a reset never copies or removes, at any depth: installed packages and git. The host's own folder is kept at the top.
const root = process.cwd(), seed = path.join(spec.out, 'seed'), SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__']), OWN = path.basename(spec.out)
fs.mkdirSync(spec.out, { recursive: true })

let kids = [], ports = [], port = null
let rec = null // the recorder, when the app runs under it
const REC = path.join(spec.out, 'rec')
/** A scenario's recording folder: the one path made from an id, only for a planned one, and only right inside REC. */
const recDir = (id) => {
  const p = path.join(REC, String(id)); if (!planned(id) || path.dirname(p) !== REC) throw new Error(`${String(id).slice(0, 80)} isn't a scenario of this run`)
  return p
}
/** Stops the app's parts, each with everything it started, and waits (a little) until their ports are free. */
const stopApp = (graceMs) => { const k = kids; kids = []; return stopParts(k, ports, graceMs) }
let ending = false
const end = async () => { if (ending) return; ending = true; if (rec) await rec.stop().catch(() => {}); await stopApp(0); process.exit(0) }
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, end)

const copyOver = (from, to) => {
  for (const name of fs.readdirSync(from)) {
    if (SKIP.has(name) || (from === root && name === OWN)) continue
    fs.cpSync(path.join(from, name), path.join(to, name), { recursive: true, verbatimSymlinks: true, filter: (src) => !SKIP.has(path.basename(src)) })
  }
}
/** Empties `dir` of everything but what a reset skips; a folder that held some of that stays, with only that in it. */
function clear(dir) {
  for (const name of fs.readdirSync(dir)) {
    if (SKIP.has(name) || (dir === root && name === OWN)) continue
    const p = path.join(dir, name), st = fs.lstatSync(p)
    if (!st.isDirectory()) { fs.rmSync(p, { force: true }); continue }
    clear(p); if (!fs.readdirSync(p).length) fs.rmdirSync(p)
  }
}
/** Puts the checkout back as it was before the app first started. */
function restore() { clear(root); copyOver(seed, root) }
/** Starts the app; after the first time, on the port it had, so the address the tester's browser may reach doesn't change. */
async function start() {
  const parts = port ? spec.parts.map((p) => p.name === spec.show ? { ...p, port } : p) : spec.parts
  const app = await startApp({ ...spec, parts }, { group: true }); kids = app.kids; ports = Object.values(app.ports ?? {})
  if (!app.port) { await stopApp(0); return app.kind === 'skipped' ? app.why : `the app didn't start: ${app.why}` }
  port = app.port; return null
}

// --- What happened, on one clock ------------------------------------------------------------------------------------------------------------------------
let cur = null // the scenario under way: { id, began, log: [], used: { actions, looks, screenshots }, pending: Map(tool_use_id → entry) }
const short = (t) => t.replace(/^mcp__[^_]+__browser_/, '')
const costOf = (tool) => spec.shots.includes(tool) ? 'screenshots' : spec.looks.includes(tool) ? 'looks' : 'actions'
const text = (resp) => (Array.isArray(resp) ? resp : resp?.content ?? [resp]).map((c) => typeof c === 'string' ? c : c?.type === 'text' ? c.text : '').join('\n')
const deny = (why) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } })
/** A browser step in a few words, for the recording's timeline, from what the tester asked the browser for. HQ puts what the browser really ran in its
 *  place once the session is over (uitester.ts keepRecording); these words stay for a step that couldn't be done. */
function words(tool, input) {
  // The element: the tester's own words for it, else what it named it by when that isn't a bare ref from its last look ("e12", "f3e101")
  const named = [input.element, input.target].find((v) => typeof v === 'string' && v && !/^(f\d+)?e\d+$/.test(v))
  const el = named ? named.slice(0, 80) : 'an element', cut = (v) => String(v ?? '').slice(0, 60)
  if (tool === 'navigate') { try { const u = new URL(input.url); return `open ${u.pathname}${u.search}` } catch { return `open ${cut(input.url)}` } }
  if (tool === 'navigate_back') return 'go back'
  if (tool === 'type') return `type "${cut(input.text)}" into ${el}${input.submit ? ' and press Enter' : ''}`
  if (tool === 'press_key') return `press ${cut(input.key)}`
  if (tool === 'select_option') return `choose "${cut([].concat(input.values ?? []).join(', '))}" in ${el}`
  if (tool === 'fill_form') return `fill in ${(Array.isArray(input.fields) ? input.fields : []).map((f) => cut(f?.name)).filter(Boolean).join(', ') || 'a form'}`
  if (tool === 'handle_dialog') return `${input.accept ? 'accept' : 'dismiss'} the dialog`
  return `${tool} ${el}`
}
function pre(h) {
  if (!cur) return deny('Call start_scenario first: HQ resets the app before each scenario.')
  const tool = short(h.tool_name ?? ''), kind = costOf(tool)
  if (cur.used[kind] >= spec.budget[kind]) return deny(`This scenario's ${kind} are used up (${spec.budget[kind]}). Call finish_scenario now with what you found.`)
  // An element is named by a ref from the last look at this page; a ref from before a reset or a new page names nothing, and the step is wasted (spike: ten
  // in a row). So a step on an element waits for a look at the page as it is now.
  if (spec.onElement.includes(tool) && !cur.looked) return deny('Look at the page first (browser_snapshot): refs from an earlier page or scenario name nothing here.')
  cur.used[kind]++
  const e = { at: Date.now(), tool, input: h.tool_input ?? {} }
  // Recorded: an action (not a look) is stamped as it starts, so the API calls that follow are its own
  if (rec && kind === 'actions') { e.label = words(tool, e.input); e.action = rec.mark(e.label, 'start') }
  cur.pending.set(h.tool_use_id, e); return {}
}
async function post(h, failed) {
  const mine = cur; if (!mine) return {}
  const e = mine.pending.get(h.tool_use_id) ?? { at: Date.now(), tool: short(h.tool_name ?? ''), input: h.tool_input ?? {} }; mine.pending.delete(h.tool_use_id)
  const answer = failed ? String(h.error ?? 'failed') : text(h.tool_response), ms = Date.now() - e.at
  const ok = !failed && !/^### Error/m.test(answer)
  if (rec && e.label) { // once the app has gone quiet, what it stored is copied, and the action's end is stamped
    await rec.settleAndSnapshot(e.label)
    if (cur !== mine) return {} // the session ended meanwhile, and HQ closed the scenario as it stood
    rec.mark(e.label, 'end', ok ? { ok: true } : { ok: false, why: answer.replace(/^### Error\s*/m, '').split('\n')[0].slice(0, 300) })
  }
  // The browser tools keep the page's console in a file of their own and say which lines are new: HQ reads them once the session is over (uitester.ts)
  const said = rec ? /New console entries: (\S+?)#L(\d+)(?:-L(\d+))?/.exec(answer) : null
  if (said && cur === mine) rec.consoleRefs({ at: Date.now(), file: path.basename(said[1]), from: Number(said[2]), to: Number(said[3] ?? said[2]), action: e.action ?? null })
  if (spec.looks.includes(e.tool) && e.tool === 'snapshot' && ok) mine.looked = true
  if (['navigate', 'navigate_back'].includes(e.tool)) mine.looked = false
  mine.log.push({ ...e, ms, ok, answer: answer.slice(0, 12_000) }); return {}
}
/** A scenario is over: what the host has of it is told to HQ, and nothing later lands in its recording. */
const write = async (id, o) => { const r = rec?.said(); if (rec) rec.cut(REC); await tell(`scenario/${id}`, { ...o, recorded: !!rec, ...(r ? { rec: r } : {}) }) }
/** A reset that failed: the tester is told to stop, and HQ is told why, for once its session is over (uitester.ts), so the summary can say it. */
const resetFailed = async (id, why) => { await tell('reset-failed', { id, why }); return { ok: false, why } }

// --- Who may call, and with what (Bug 516) ---------------------------------------------------------------------------------------------------------------
/** Each route's longest body. A browser step's answer comes whole to /post: a screenshot's image in it, a big page's snapshot. */
const LIMIT = { '/start': 64 << 10, '/pre': 1 << 20, '/post': 32 << 20, '/post-failed': 1 << 20, '/finish': 4 << 20, '/close': 1 << 10, '/cant': 64 << 10 }
const shown = (v) => { if (!TOKEN || typeof v !== 'string') return false; const b = Buffer.from(v); return b.length === TOKEN.length && timingSafeEqual(b, TOKEN) }
/** A request's JSON object, read up to `cap` bytes: 'big' past it (the rest is never read), 'bad' when it isn't an object. */
const body = (req, cap) => new Promise((resolve) => {
  if (Number(req.headers['content-length']) > cap) return resolve('big')
  const parts = []; let n = 0, done = false
  const end = (v) => { if (!done) { done = true; resolve(v) } }
  req.on('data', (c) => { if (done) return; n += c.length; if (n > cap) { end('big'); return } parts.push(c) })
  req.on('end', () => { try { const v = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'); end(v && typeof v === 'object' && !Array.isArray(v) ? v : 'bad') } catch { end('bad') } })
  req.on('error', () => end('bad')); req.on('close', () => end('bad'))
})
/** A plain refusal: said, and the connection closed, whatever is still coming. To the hook before a browser step it is a deny, so a step the host couldn't
 *  take (a body past its limit) is never run uncounted: the hook (uitesthook.mjs) prints the answer whatever its status, and Claude Code reads only that. */
const refuse = (req, res, status, why) => {
  res.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
  res.end(JSON.stringify(req.url === '/pre' ? deny(`HQ refused this step (${why}).`) : { ok: false, why }), () => req.destroy())
}
/** Bug 551: the host proves it is the run's host, to a caller about to send it the token: the proof for the caller's nonce under that token. The connection
 *  stays open, for the call to come on it. A host given no token has nothing to prove itself with. */
function hello(req, res) {
  const n = new URL(req.url, 'http://h').searchParams.get('n') ?? ''
  if (!TOKEN) return refuse(req, res, 401, 'no token to prove anything with')
  if (!NONCE.test(n)) return refuse(req, res, 400, 'n must be 32 to 128 hex characters')
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify({ proof: hostProof(TOKEN.toString(), n) }))
}
let busy = Promise.resolve()
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && /^\/hello(\?|$)/.test(req.url ?? '')) return hello(req, res)
  if (!shown(req.headers[CONTROL_HEADER])) return refuse(req, res, 401, 'not HQ\'s')
  const cap = Object.hasOwn(LIMIT, req.url) ? LIMIT[req.url] : null
  if (cap === null) return refuse(req, res, 404, 'no such route')
  if (req.method !== 'POST') return refuse(req, res, 405, 'POST only')
  const b = await body(req, cap)
  if (b === 'big') return refuse(req, res, 413, `more than ${cap} bytes`)
  if (b === 'bad') return refuse(req, res, 400, 'not a JSON object')
  const answer = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)) }
  const unknown = (v) => answer({ ok: false, why: `${String(v ?? '').slice(0, 80)} isn't one of HQ's scenarios for this run` })
  if (req.url === '/pre') return answer(pre(b))
  if (req.url === '/post') return answer(await post(b, false))
  if (req.url === '/post-failed') return answer(await post(b, true))
  if (req.url === '/finish') {
    if (!cur || cur.id !== b.id) return answer({ ok: false, why: cur ? `The scenario under way is ${cur.id}.` : 'No scenario is under way.' })
    const done = cur; cur = null
    await write(done.id, { id: done.id, began: done.began, ended: Date.now(), log: done.log, used: done.used, report: b.report ?? null })
    return answer({ ok: true })
  }
  if (req.url === '/close') { // a session ended: a scenario it left open is told as it stands (no report), so the next session starts clean
    const open = cur; cur = null
    if (open) await write(open.id, { id: open.id, began: open.began, ended: Date.now(), log: open.log, used: open.used, report: null })
    return answer({ ok: true, said: tell.count() }) // HQ reads that many of the host's lines before it reads what the session left
  }
  if (req.url === '/cant') return planned(b.id) ? answer(await resetFailed(b.id, String(b.why ?? 'no reason given').slice(0, 300))) : unknown(b.id)
  if (req.url === '/start') { // one reset at a time; a scenario left open is written as it stands
    const id = planned(b.id); if (!id) return unknown(b.id)
    busy = busy.then(async () => {
      if (cur && cur.id !== id) return answer({ ok: false, why: `${cur.id} isn't finished: call finish_scenario for it first` })
      if (cur) { const again = cur; cur = null; await write(again.id, { id: again.id, began: again.began, ended: Date.now(), log: again.log, used: again.used, report: null }) } // started again
      if (rec) { // its own folder, begun empty (a scenario started again starts over), then the app back on its seed
        // Bug 586: the app runs on meanwhile and can write in the folder as it is emptied: a reset that failed, said, never a throw that ends the host
        try { fs.rmSync(recDir(id), { recursive: true, force: true }) } catch (e) { return answer(await resetFailed(id, `HQ couldn't empty the scenario's folder (${e?.code ?? 'error'})`)) }
        rec.cut(recDir(id))
        try { await rec.reset() } catch (e) { rec.cut(REC); return answer(await resetFailed(id, String(e.message ?? e).slice(0, 300))) }
      } else {
        await stopApp()
        // Bug 586: a file something wrote meanwhile (a program the app left running) is a reset that failed, said, never a throw that ends the host
        try { restore() } catch (e) { return answer(await resetFailed(id, `HQ couldn't put the app's files back (${e?.code ?? 'error'})`)) }
        const down = await start()
        if (down) return answer(await resetFailed(id, down))
      }
      cur = { id, began: Date.now(), log: [], used: { actions: 0, looks: 0, screenshots: 0 }, pending: new Map(), looked: false }
      answer({ ok: true, url: `http://localhost:${port}/` })
    }); return
  }
})
// A call that is slow to come is given up: its headers within 10 s, the whole of it within a minute (a step's answer comes from this machine)
server.headersTimeout = 10_000; server.requestTimeout = 60_000
// Bug 551: HQ's own callers hold a few connections at once (a hook, a scenario tool, HQ's /close); one program holding far more is refused in plain words
const CONN_CAP = 64
capConnections(server, { perSource: CONN_CAP, why: `HQ's tester host refuses more than ${CONN_CAP} connections at once from one program.` })

fs.rmSync(seed, { recursive: true, force: true }); fs.mkdirSync(seed, { recursive: true }); copyOver(root, seed)
let unrecorded = null
if (spec.record) {
  const r = await startRecording({ ...spec.record, show: spec.show, startMs: spec.startMs, out: REC }, (line) => void tell('rec', line))
  if (r.rec) { rec = r.rec; port = Number(new URL(rec.url).port) }
  // The test setup doesn't start this app (any more): the tester still uses it, on a plain start, and the checker is told why it has nothing to read
  else { unrecorded = `${r.why}${r.output ? `: ${String(r.output).trim().split('\n').at(-1).slice(0, 200)}` : ''}`; restore() }
}
if (!rec) { const down = await start(); if (down) { await tell('up', { started: false, why: down }); await stopApp(0); process.exit(0) } }
server.listen(0, '127.0.0.1', () => void tell('up', { started: true, ctrl: server.address().port, port, recorded: !!rec, ...(unrecorded ? { unrecorded } : {}) }))
