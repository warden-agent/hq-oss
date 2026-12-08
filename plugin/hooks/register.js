// HQ mod. Identity: HQ_AGENT_ID (non-secret, env) + its token file (HQ_TOKEN_FILE, else ~/.hq/agents/<id>/token) read in-process.
// Delivers queued message batches with $.prompt.submit (waits for idle), reports telemetry, guards the model.
// Bug 510: the token goes in the X-HQ-Token header, never in the URL ($.http.fetch names the URL in its errors, and the mod reports its errors to
// HQ). And before each request the mod asks the server to prove it is HQ (Bug 491's hello, the proof hqhello.mjs checks), so a program that
// took HQ's port while the backend was down for a restart gets no token: the mod counts it as HQ being away.
let backend = ''
let agentId = ''
let token = ''
let key = null // HQ's hello key (agents/hello-key, beside this agent's folder). null, no file: a backend from before Bug 491, asked as before
let keyFile = ''
const KEY_SHAPE = /^[0-9a-f]{64}$/ // hello.ts's
let other = false // something other than HQ answered the last hello: said once on the agent's screen, until HQ answers again
let pending = null
let polling = false
let followUp = false // Bug 135: an empty answer may be followed by one ask at once; each tick of the clock allows one more
let atTool = false // Bug 297: the agent's own last model request asked for a tool (a turn that ends there ended on a refusal or an Escape, not an answer)
let reports = [] // Bug 140: batch reports HQ hasn't answered yet: on their way, or `late` (HQ was away, most likely a restart)
// Bug 566: and kept in the session's $.state, which outlives a hot reload of this module (a deploy that changes the mod; module variables
// start over). HQ is away during a deploy, so the reports the old copy couldn't send are exactly the ones that matter: a prompt that went
// in, a turn that ended. The new copy sends them, marked late, before its first ask. Checked on the real 2.1.322: a reload waits for the
// agent's turn to end, a prompt the old copy queued goes in first, and nothing the old copy waits for (its clock, a request) comes back to it.
const KEPT = { plugin: 'hq', key: 'reports' }
let saving = Promise.resolve()
// Claude Code checks this module's source as it loads it: a noun of $ is only ever spelled out in a call ($.state.set(...)), never tested or passed.
// A Claude Code without $.state throws there, inside the catch: the reports are then kept in this copy only, as before.
/** Writes `reports` as they are now to $.state, one write after another (none of an older list lands after a newer one). */
function keep($) {
  saving = saving.then(() => $.state.set(KEPT, reports)).catch(() => {})
}

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const sha256 = async (b) => new Uint8Array(await crypto.subtle.digest('SHA-256', b))
/** HMAC-SHA256 (RFC 2104) as hex, from SHA-256 alone: a mod has crypto.subtle.digest but no importKey or sign (Claude Code 2.1.322). */
async function hmac(k, msg) {
  let kb = new TextEncoder().encode(k); if (kb.length > 64) kb = await sha256(kb)
  const m = new TextEncoder().encode(msg), inner = new Uint8Array(64 + m.length), outer = new Uint8Array(96)
  for (let i = 0; i < 64; i++) { inner[i] = (kb[i] || 0) ^ 0x36; outer[i] = (kb[i] || 0) ^ 0x5c }
  inner.set(m, 64); outer.set(await sha256(inner), 64)
  return hex(await sha256(outer))
}
/** Whether HQ answers at `backend`: its answer to a fresh nonce is the proof only HQ's key gives (hello.ts `proof`, role 'hooks'). */
async function isHq($) {
  if (key === null) return true
  // Bug 513: a file that holds no key (empty, a few characters) proves nothing: HQ makes a new one before it listens, so it is read again, and
  // until it is a key HQ counts as away
  if (!KEY_SHAPE.test(key)) { try { key = (await $.fs.read(keyFile)).trim() } catch (err) { /* still none */ } if (!KEY_SHAPE.test(key)) return false }
  const n = new Uint8Array(16); crypto.getRandomValues(n)
  const nonce = hex(n), r = await $.http.fetch(backend + '/hello?n=' + nonce, { method: 'GET' }).catch(() => null)
  if (!r) return false // nothing listening: HQ is away
  let got = ''; try { got = String(JSON.parse(r.text).proof || '') } catch (err) { /* not HQ's answer */ }
  if (r.status === 200 && got === await hmac(key, 'hq-hello:hooks:' + nonce)) { other = false; return true }
  if (!other) { other = true; $.ui.log('HQ: something other than HQ answers on its port; the mod waits for HQ') }
  return false
}
/** One request to HQ's mod routes, with the token in its header, once the server has shown it is HQ; null when it hasn't (away, or not HQ). */
async function send($, path, init) {
  if (!backend || !token || !(await isHq($))) return null
  return $.http.fetch(backend + '/mod/' + path, { ...init, headers: { ...init.headers, 'x-hq-token': token } })
}
function post($, path, obj) {
  return send($, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) }).catch(() => null)
}

// Bug 140: a report on a batch (got it, it's in, it failed). One that gets no answer is kept and sent again, in order, before the
// mod's next ask (sendLate), marked `late`. `handed` names the hand-out, so HQ can tell a resend that comes after the batch was handed
// out again. A batch that went in while HQ was away is acked by the resend (its prompt's UserPromptSubmit hook was lost as well).
function report($, obj) {
  reports.push(obj); keep($)
  return post($, 'event', obj).then((r) => { if (r) reports = reports.filter((x) => x !== obj); else obj.late = true; keep($) })
}
// Bugs 297, 298: the start and end of the agent's own turn are reports too. While HQ is away the Stop hook of a turn that ends is
// lost (the TPM's reply), and so is the sign of an Escape (HQ then hands its next batch to a prompt that drops it). Only the latest
// turn's are kept: a turn that starts makes the late ones of the turn before it moot. HQ hears them before the mod's next ask.
// Bug 581: all but a normal end (an answer, not at a tool call: the TPM's reply). That one is kept with its start, as a `turn.earlier_end`
// with `nextAt` (when the next turn started), so HQ records the reply and leaves the agent's state to the newer turn. The last EARLIER_ENDS.
const EARLIER_ENDS = 20
const answered = (x) => x.kind === 'turn.complete' && !x.isAborted && (x.reason || 'answer') === 'answer' && x.atTool === false
function turnStarted($, obj) {
  for (const x of reports) if (answered(x)) Object.assign(x, { kind: 'turn.earlier_end', nextAt: obj.at })
  const ends = reports.filter((x) => x.kind === 'turn.earlier_end').slice(-EARLIER_ENDS), theirs = new Set(ends.map((x) => x.turnId))
  // on their way too: one that fails now isn't sent again (an end kept here is: it is sent again, late, as an earlier end)
  reports = reports.filter((x) => x.kind === 'turn.earlier_end' ? ends.includes(x) : x.kind !== 'turn.complete' && (x.kind !== 'turn.start' || theirs.has(x.turnId)))
  return report($, obj)
}
// Bug 578: when a turn of the agent's own started, by this machine's clock (HQ's as well). The report of the start can reach HQ after the
// turn's Stop hook (it waits for HQ's hello first, or for HQ to be back), so HQ tells this turn's Stop from the one before by the time, not by
// the order the two came in. null where the clock gives nothing usable: HQ then goes by the order, as before.
function clockNow() {
  try { const t = Date.now(); return Number.isFinite(t) ? t : null } catch (err) { return null }
}
async function sendLate($) {
  for (const obj of reports.filter((x) => x.late)) {
    if (!(await post($, 'event', obj))) return false
    reports = reports.filter((x) => x !== obj); keep($)
  }
  return true
}

// Asks HQ for the next batch. HQ holds the request open until it has one, 15 s at most. Bug 135: the mod asks again as soon as a
// request is dealt with (a wait that ended with nothing, a batch that has gone in), so one is open nearly all the time and a message
// never waits for the clock. The clock is the backstop for the rest: HQ away or refusing, a batch that could not be submitted.
// An empty answer is followed up once per tick only, so answers that come back at once can never turn into a loop.
async function poll($) {
  if (polling || pending) return
  polling = true
  let again = false
  try {
    if (!(await sendLate($))) return // HQ is still away: the next tick tries again
    const r = await send($, 'next?wait=15000', { method: 'GET', headers: {} })
    if (r && r.ok && r.text) {
      const data = JSON.parse(r.text)
      if (data && data.batch) {
        pending = data.batch
        const b = { id: data.batch.id, handed: data.batch.handed }
        report($, { kind: 'batch_received', ...b })
        $.ui.log('HQ: delivering ' + data.batch.id + ' (waits for idle)')
        $.prompt.submit({ text: data.batch.raw ? data.batch.text : 'HQ message batch ' + data.batch.id + ':\n' + data.batch.text, asUser: data.batch.asUser ? true : undefined })
          .then(() => { report($, { kind: 'batch_submitted', ...b }); pending = null; poll($) })
          .catch((err) => { report($, { kind: 'batch_submit_failed', ...b, error: String(err) }); pending = null })
      } else if (followUp) { followUp = false; again = true }
    }
  } catch (err) {
    post($, 'event', { kind: 'poll_error', error: String(err) })
  } finally { polling = false }
  if (again) poll($)
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    backend = (await $.env.get('HQ_BACKEND')) || ''
    agentId = (await $.env.get('HQ_AGENT_ID')) || ''
    const home = (await $.env.get('HOME')) || ''
    const tokenFile = (await $.env.get('HQ_TOKEN_FILE')) || home + '/.hq/agents/' + agentId + '/token' // HQ_HOME may not be ~/.hq
    try { token = (await $.fs.read(tokenFile)).trim() } catch (err) { token = '' }
    keyFile = tokenFile.replace(/[/][^/]+[/][^/]+$/, '/hello-key') // hqhello.mjs keyFileFor
    try { key = (await $.fs.read(keyFile)).trim() } catch (err) { key = null }
    // Bug 566: what an earlier copy of this module left unsent in this session (a reload). None of it was answered as far as anyone here
    // knows, so all of it is late: HQ takes a resend only for its own hand-out (Bug 140) or a turn it hasn't heard end (Bug 297)
    try { const was = (await $.state.get(KEPT)).value; if (Array.isArray(was)) reports = was.map((x) => ({ ...x, late: true })).concat(reports) } catch (err) { /* none */ }
    let usage = null
    try { usage = await $.session.usage() } catch (err) { usage = { error: String(err) } }
    await post($, 'event', { kind: 'session.start', sessionId: await $.session.id(), model: await $.session.model(), cwd: await $.session.cwd(), usage, hasToken: !!token, checksHq: key !== null })
    $.clock.every(1500, () => { followUp = true; poll($) })
    return next(e)
  })
  on('plugin.register', async ($, e, next) => {
    const name = e.plugin || e.name || null
    post($, 'event', { kind: 'plugin.register', name })
    if (name !== 'hq') return { refuse: 'HQ: only the hq mod may load in an HQ agent' } // Bug 526: one with no name too
    return next(e)
  })
  on('turn.start', async ($, e, next) => {
    if (e.agentId) post($, 'event', { kind: 'turn.start', turnId: e.turnId, agentId: e.agentId })
    else { atTool = false; turnStarted($, { kind: 'turn.start', turnId: e.turnId, agentId: null, at: clockNow() }) }
    return next(e)
  })
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    if (!e.agentId) atTool = !!(result && result.toolUses && result.toolUses.length)
    // tools: what this request asked to run. HQ's model check needs it: the request that calls ExitPlanMode can be reported after the approval (Bug 105)
    post($, 'event', { kind: 'turn.step', model: e.model, agentId: e.agentId || null, usageModel: result && result.usage ? result.usage.model : null,
      tools: result && result.toolUses ? result.toolUses.map((u) => u.name) : [],
      usage: result && result.usage ? { input: result.usage.input_tokens, output: result.usage.output_tokens, cacheRead: result.usage.cache_read_input_tokens, cacheWrite: result.usage.cache_creation_input_tokens } : null })
    return result
  })
  on('turn.complete', async ($, e, next) => {
    // Bug 140: an interrupted turn drops a prompt submitted as it ended (Bug 110: the aborted turn.complete comes right after the
    // submit). HQ hears of neither while it is away, so a report still waiting for it says how the first turn to end after it ended.
    if (!e.agentId) for (const x of reports) if (x.kind === 'batch_submitted' && x.interrupted === undefined) x.interrupted = !!e.isAborted
    // Bug 346: a start HQ hasn't heard yet is of a turn that has ended now, so HQ doesn't show it working (this turn.complete comes after it)
    if (!e.agentId) for (const x of reports) if (x.kind === 'turn.start' && x.turnId === e.turnId) x.over = true
    keep($)
    const done = { kind: 'turn.complete', turnId: e.turnId, agentId: e.agentId || null, isAborted: !!e.isAborted, reason: e.reason || null, durationMs: e.durationMs }
    if (e.agentId) post($, 'event', { ...done, answer: String(e.answer || '').slice(0, 300) })
    else report($, { ...done, atTool, answer: String(e.answer || '').slice(0, 8000) }) // Bug 297: the whole answer, HQ's record of a reply whose Stop it missed
    return next(e)
  })
  on('session.measure', async ($, e, next) => {
    let usage = null
    try { usage = await $.session.usage() } catch (err) { usage = { error: String(err) } }
    post($, 'event', { kind: 'session.measure', usage })
    return next(e)
  })
  on('session.compact', async ($, e, next) => {
    post($, 'event', { kind: 'session.compact', keys: Object.keys(e) })
    return next(e)
  })
}
