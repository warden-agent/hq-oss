// The recorder: everything HQ writes down while a scenario runs against an app, with no model and no tokens. It runs inside HQ's test sandbox, in a
// throwaway checkout, next to the app: localhost only, none of the user's credentials. HQ's scripted runner (scenariorun.mjs) and the UI tester's host
// both drive a browser through it. One clock: everything is stamped with this process's Date.now(), on HQ's machine.
// - The app starts from the project's test setup (testsetup.ts): its production start, on a clean seed. The seed command runs once, on state paths HQ has
//   emptied first, and what it wrote is kept (out/seed/); every reset stops the app, puts that copy back and starts the app again. Library reads its files
//   only when it starts, so swapping them under a running server would do nothing.
// - A small proxy stands in front of the app's page: the browser only ever sees the proxy's address, which stays the same across resets. Every request
//   through it is one line in api.jsonl: method, path, status, when, how long, and a hash of the body (never the body). Streams (Server-Sent Events) are
//   piped as they come and marked.
// - Every line the app prints goes to server.log, stamped. Console errors and failed requests from the browser page go to browser.jsonl.
// - Bug 505: no secret is written down (redact.mjs): a URL keeps its path and its parameters' names, a secret's value is [hidden], and so is every secret
//   value of the app's own .env files (HQ's copy of the user's, in the checkout), word for word, wherever the app prints it.
// - After each action, once the app has gone quiet, the state paths are copied to snapshots/<n>/ when they changed (snaps.jsonl says which). HQ diffs
//   them afterwards (timeline.ts). A copy the app spoiled as it was made (it runs meanwhile) is a line that says it failed, never an end to the step.
// - Bug 541: none of it is a file the recorder writes. The app runs in the same sandbox and checkout and could rewrite such a file (take a 500 out of
//   api.jsonl, and a finding about it would read "fixed"). Each line goes to `tell` instead: the caller (scenariorun.mjs, uitesthost.mjs) says it to HQ as a
//   signed line on its own stdout (resultline.mjs), and HQ writes the files in its own folder (recsink.ts). A line is { f, e, s, file, line, snap? }: `f`
//   the folder (relative to spec.out: '' or a scenario's id, see `cut`), `e` that folder's era (a scenario started again begins a new one), `s` the line's
//   number in it, so HQ can tell when one never came (`said`). The snapshots stay files in `out` (the app's own data, copied), and each one's hash is told
//   with its line in snaps.jsonl (`snap`), for HQ to check the copy it takes against.
// Plain Node, no imports from HQ. Each of the app's parts runs in a process group of its own, so a reset ends all of it with no `ps` (Bug 170: `npm start`
// kept its port), and it still ends with the caller, as appstart.mjs says.
// spec: { parts: [{ name, cwd, run, port, build? }], show, startMs, root, out, snapshot: [paths in root], seed: command }
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { startApp, stopApp } from './appstart.mjs'
import { copyPlain, isPlainFile, readPlain, stateHash, withSidecars } from './safefs.mjs'
import { HIDDEN, KEY_LINES, envSecrets, keyLine, redactDeep, redactText, redactUrl } from './redact.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** How long the app must have had no request in flight and none new before an action counts as settled, and the most a settle waits. Not a flag: a wait. */
const QUIET_MS = Number(process.env.HQ_SETTLE_QUIET_MS) || 300
const SETTLE_MAX_MS = Number(process.env.HQ_SETTLE_MAX_MS) || 10_000
const STREAM = /^text\/event-stream\b/i

/** Runs a shell command in `cwd`; resolves with its exit code and the last of its output. */
function sh(command, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const k = spawn(command, { cwd, shell: '/bin/bash', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, BROWSER: 'none' } })
    let out = ''; const take = (b) => { out = (out + b.toString()).slice(-3000) }
    k.stdout.on('data', take); k.stderr.on('data', take)
    const t = setTimeout(() => { out += `\n(stopped after ${Math.round(timeoutMs / 1000)} s)`; try { k.kill('SIGKILL') } catch { /* gone */ } }, timeoutMs)
    k.on('error', (e) => { clearTimeout(t); resolve({ code: -1, output: e.message }) })
    k.on('exit', (code, sig) => { clearTimeout(t); resolve({ code: code ?? (sig ? 1 : 0), output: out.trim() }) })
  })
}
/** Copies the state paths from `from` to `to` (both roots), only what exists, and of that only plain files and folders: a link is no data of the app's, and
 *  HQ reads the snapshots outside the sandbox (Bug 484). */
function copyState(paths, from, to) {
  for (const rel of paths.flatMap(withSidecars)) {
    const src = path.join(from, rel); if (!fs.existsSync(src)) continue
    const dst = path.join(to, rel); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.rmSync(dst, { recursive: true, force: true }); copyPlain(src, dst, { under: from })
  }
}
/** Bug 586: why a copy of the app's data failed, in a few words and with no path: the app runs while HQ copies, in the same checkout, and can write into
 *  the copy's folder (a copy never writes through what is there: copyPlain) or take a file away. */
function copyWhy(e) {
  const code = typeof e?.code === 'string' ? e.code : null
  if (['EEXIST', 'ENOTDIR', 'EISDIR', 'ENOTEMPTY'].includes(code)) return `something else wrote where HQ was copying it to (${code})`
  if (code === 'ENOENT') return `a file went away while HQ copied it (${code})`
  return code ?? String(e?.message ?? e).split('\n')[0].slice(0, 120)
}
const clearState = (paths, root) => { for (const rel of paths.flatMap(withSidecars)) fs.rmSync(path.join(root, rel), { recursive: true, force: true }) }
/** The secret values of the app's .env files (`.env`, `.env.local`, …) in its root and in each part's folder: what HQ copied from the user's checkout. */
function envValues(spec) {
  const out = []
  for (const dir of new Set([spec.root, ...spec.parts.map((p) => p.cwd)])) {
    let names = []; try { names = fs.readdirSync(dir).filter((n) => /^\.env(\..+)?$/.test(n)) } catch { continue }
    for (const n of names) { try { const f = path.join(dir, n); if (isPlainFile(fs.lstatSync(f))) out.push(...envSecrets(readPlain(f))) } catch { /* unreadable */ } }
  }
  return out
}
const BEGIN_LINE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, END_LINE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/
/** server.log's line handler (appstart.mjs onLine): each line stamped, with its secrets hidden (Bug 505). A private key printed over several lines comes a line
 *  at a time, so after a BEGIN line with no END on it the key's body lines are hidden too: per part and per stream (stdout and stderr are two pipes, read in
 *  any order), until its END line, the first line that isn't key material, or KEY_LINES lines, whichever comes first. The line that ends it is an ordinary
 *  line, redacted by the usual rules: an unfinished key, or a message that names the marker, never blanks the log after it. `write(text)` writes a line. */
export function serverLines(write, known) {
  const inKey = new Map() // `${part}\0${stream}` → body lines hidden so far
  return (part, line, at, stream = '') => {
    const key = `${part}\0${stream}`, n = inKey.get(key)
    let l = line.slice(0, 2600)
    if (n !== undefined) {
      if (n < KEY_LINES && !END_LINE.test(l) && keyLine(l)) { inKey.set(key, n + 1); l = HIDDEN } else inKey.delete(key)
    }
    if (l !== HIDDEN && BEGIN_LINE.test(l) && !END_LINE.test(l)) inKey.set(key, 0)
    write(`${at}\t${part}\t${redactText(l, known).slice(0, 2000)}\n`)
  }
}
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) })
})

/** Starts recording: seeds the state, builds and starts the app, puts the proxy in front. `{ rec }` when it's up, else `{ kind, why, output? }`:
 *  'no_seed' (the seed command failed), 'no_build', 'no_start' or 'skipped' (as startApp says). `tell(line)`: where each line of the recording goes
 *  (Bug 541: to HQ, never a file here). */
export async function startRecording(spec, tell) {
  const root = spec.root
  // The logs' folder: spec.out, until `cut` names another (the UI tester's host gives each scenario its own). The seed's copy stays in spec.out. `era`
  // counts the folders opened, `lines` the lines told in this one; `over`: the recording ended, and nothing more is told
  let out = spec.out, tag = '', era = 0, lines = 0, over = false
  // Bug 505: what is written down has its secrets hidden. A call whose path changed keeps `pathKey`, a keyed hash of the path as it was (the key is this
  // recording's, never written), so two calls are still told apart or matched (the timeline's "the same write twice") without the secret
  const known = { values: envValues(spec) }, salt = randomBytes(16)
  const clean = (o) => {
    const c = redactDeep(o, known)
    if (typeof o.path === 'string') { c.path = redactUrl(o.path, known); if (c.path !== o.path) c.pathKey = createHmac('sha256', salt).update(o.path).digest('hex').slice(0, 16) }
    return c
  }
  const said = (s) => typeof s === 'string' ? redactText(s, known) : s
  const openLogs = (dir) => { out = dir; tag = path.relative(spec.out, dir); era++; lines = 0; over = false; fs.mkdirSync(path.join(out, 'snapshots'), { recursive: true }) }
  const told = (file, line, snap) => { if (!over) tell({ f: tag, e: era, s: ++lines, file, line, ...(snap ? { snap } : {}) }) }
  const log = (n, o, snap) => told(n, JSON.stringify(clean(o)), snap)
  const onLine = serverLines((text) => told('server', text.replace(/\n$/, '')), known)
  const closeLogs = () => { over = true }
  openLogs(spec.out)

  // The seed: written once by its command on empty state paths, then kept to put back at every reset.
  const seedDir = path.join(spec.out, 'seed')
  clearState(spec.snapshot, root)
  const s = await sh(spec.seed, root, 120_000)
  if (s.code !== 0) { closeLogs(); return { kind: 'no_seed', why: `the seed command failed (code ${s.code})`, output: said(s.output) } }
  if (!spec.snapshot.some((rel) => fs.existsSync(path.join(root, rel)))) {
    closeLogs(); return { kind: 'no_seed', why: `the seed command wrote none of ${spec.snapshot.join(', ')}`, output: said(s.output) }
  }
  try { copyState(spec.snapshot, root, seedDir) } catch (e) {
    closeLogs(); return { kind: 'no_seed', why: `HQ couldn't keep a copy of what the seed command wrote: ${copyWhy(e)}`, output: said(s.output) }
  }
  for (const p of spec.parts.filter((x) => x.build)) {
    const b = await sh(p.build, p.cwd, 10 * 60_000)
    if (b.code !== 0) { closeLogs(); return { kind: 'no_build', why: `building its ${p.name} part failed (\`${p.build}\`, code ${b.code})`, output: said(b.output) } }
  }

  let app = await startApp(spec, { onLine, group: true })
  if (!app.port) { await stopApp(app.kids); closeLogs(); return { kind: app.kind, why: said(app.why), output: said(app.output) } }
  let target = app.port, down = false // `down`: during a reset, when there is no app to send a request to

  // The proxy: every request is piped to the app as it comes, and its reply back; a stream's line is written when its reply starts, the rest when it ends.
  let seq = 0, inflight = 0, lastActivity = Date.now(), action = null // `era`: which log folder is open (cut): a call is written where it began, or not at all
  const busy = new Set()
  const server = http.createServer((req, res) => {
    const call = { i: ++seq, at: Date.now(), method: req.method, path: req.url, action }, chunks = [], began = era
    inflight++; busy.add(call.i); lastActivity = Date.now()
    let done = false
    const finish = (extra) => {
      if (done) return; done = true
      if (busy.delete(call.i)) inflight--
      lastActivity = Date.now(); const end = Date.now()
      if (began !== era) return // it began in an earlier scenario (a stream the last page left open, ended by this one's reset): not this recording's
      log('api', { ...call, ...extra, end, ms: end - call.at, body: chunks.length ? createHash('sha256').update(Buffer.concat(chunks)).digest('hex').slice(0, 16) : null })
    }
    req.on('data', (c) => { if (chunks.length < 1000) chunks.push(c) })
    if (down) { res.writeHead(503, { 'content-type': 'text/plain' }).end('HQ is resetting the app'); return finish({ status: 503, resetting: true }) }
    const up = http.request({ host: '127.0.0.1', port: target, method: req.method, path: req.url, headers: { ...req.headers, host: `localhost:${target}` } }, (r) => {
      const type = String(r.headers['content-type'] ?? ''), stream = STREAM.test(type)
      const headers = { ...r.headers }
      if (typeof headers.location === 'string') headers.location = headers.location.replace(new RegExp(`^https?://(localhost|127\\.0\\.0\\.1):${target}`), '') // stay on the proxy
      res.writeHead(r.statusCode ?? 502, headers)
      if (stream) { if (busy.delete(call.i)) inflight-- } // an open stream is not work in flight: it never ends by itself
      r.pipe(res)
      const over = () => finish({ status: r.statusCode, type: type.split(';')[0] || null, stream })
      r.on('end', over); r.on('error', over); res.on('close', over)
    })
    up.on('error', (e) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' }).end(`HQ's proxy couldn't reach the app: ${e.code ?? e.message}`)
      finish({ status: 502, error: e.code ?? e.message })
    })
    req.on('aborted', () => up.destroy())
    req.pipe(up)
  })
  server.on('upgrade', (req, socket, head) => { // a WebSocket: passed through, written down once
    log('api', { i: ++seq, at: Date.now(), end: Date.now(), ms: 0, method: req.method, path: req.url, action, status: 101, stream: true, body: null })
    const up = net.connect(target, '127.0.0.1', () => {
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries({ ...req.headers, host: `localhost:${target}` }).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`)
      if (head?.length) up.write(head); up.pipe(socket); socket.pipe(up)
    })
    up.on('error', () => socket.destroy()); socket.on('error', () => up.destroy())
  })
  const proxyPort = await freePort()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(proxyPort, '127.0.0.1', resolve) })
  const sockets = new Set(); server.on('connection', (c) => { sockets.add(c); c.on('close', () => sockets.delete(c)) })

  let snaps = 0, lastHash = null
  /** Copies the state paths when they changed since the last snapshot. Returns its number. The copy's own hash goes to HQ with its line (Bug 541): the copy
   *  is a file the app could change afterwards, and HQ takes it only as it was. Bug 586: a copy that fails (the app wrote into the snapshot's folder or
   *  removed a file while HQ copied) is a line that says so (`failed`), with no hash and its part-copy removed, and the step goes on; the next snapshot
   *  copies again whatever the state is. */
  const snapshot = (label) => {
    const n = snaps++, to = path.join(out, 'snapshots', String(n).padStart(4, '0'))
    let hash = null, changed = false, snap = null, failed = null, copying = false
    try {
      hash = stateHash(spec.snapshot, root); changed = hash !== lastHash
      if (changed) { copying = true; copyState(spec.snapshot, root, to); snap = { n, hash: stateHash(spec.snapshot, to) } }
    } catch (e) {
      failed = copyWhy(e); snap = null
      if (copying) { try { fs.rmSync(to, { recursive: true, force: true }) } catch { /* left: HQ goes by the line, which says it failed */ } }
    }
    log('snaps', { n, at: Date.now(), label, changed, hash: hash?.slice(0, 16) ?? null, action, ...(failed ? { failed } : {}) }, snap)
    lastHash = failed ? null : hash
    return n
  }
  let marks = 0
  const rec = {
    url: `http://127.0.0.1:${proxyPort}`,
    seedDir,
    /** The ports a browser on this app may open: the proxy's and the app's parts' (a reset starts them on the same ones). */
    ports: () => [proxyPort, ...Object.values(app.ports ?? {})],
    /** Stamps the start or end of an action. A start makes it the action later requests belong to. */
    mark(label, phase, extra = {}) {
      if (phase === 'start') action = ++marks
      log('actions', { at: Date.now(), phase, label, action, ...extra }); return action
    },
    /** Waits until no request is in flight and none has started for a while (at most SETTLE_MAX_MS), then snapshots. */
    async settleAndSnapshot(label) { // quiet counts from the action's end too: a page may send its request a moment after a click (a debounce)
      const t0 = Date.now()
      while (Date.now() - t0 < SETTLE_MAX_MS) { if (inflight === 0 && Date.now() - Math.max(lastActivity, t0) >= QUIET_MS) break; await sleep(50) }
      return snapshot(label)
    },
    /** One action: stamped, run, settled and snapshotted. `fn`'s error is passed on after the end is stamped. */
    async action(label, fn) {
      rec.mark(label, 'start'); let err = null
      try { await fn() } catch (e) { err = e }
      await rec.settleAndSnapshot(label)
      rec.mark(label, 'end', err ? { ok: false, why: String(err.message ?? err).split('\n')[0].slice(0, 300) } : { ok: true })
      if (err) throw err
    },
    /** From here on everything is written to `dir`, a folder of its own (made here): one scenario of many against the same app, with its own actions and
     *  snapshots counted from the start. The caller resets next, so the folder's first snapshot is the seed. */
    cut(dir) { openLogs(dir); snaps = 0; lastHash = null; marks = 0; action = null },
    /** What has been told of the folder open now: its era and how many lines (Bug 541). The caller tells HQ this with its result, so HQ knows the recording
     *  it wrote is whole. */
    said: () => ({ e: era, lines }),
    /** A line the caller adds to the folder open now: which lines of the browser tools' console log a step added (uitesthost.mjs). */
    consoleRefs(o) { log('console-refs', o) },
    /** Something the caller's browser said that HQ didn't see itself (a console error the browser tools reported): one line in browser.jsonl. */
    seen(o) { log('browser', { at: Date.now(), ...o, action }) },
    /** Console errors, uncaught errors and failed requests of a Playwright page the caller owns. */
    attach(page) {
      page.on('console', (m) => { if (m.type() === 'error' && !/^Failed to load resource/.test(m.text())) log('browser', { at: Date.now(), kind: 'console', text: m.text().slice(0, 500), action }) })
      page.on('pageerror', (e) => log('browser', { at: Date.now(), kind: 'console', text: String(e.message).slice(0, 500), action }))
      page.on('requestfailed', (r) => {
        const why = r.failure()?.errorText ?? ''; if (/ERR_ABORTED/.test(why)) return // the page moved on before it finished
        let p = r.url(), host = null; try { const u = new URL(p); p = u.pathname + u.search; host = u.hostname } catch { /* as it is */ }
        if (host && !['127.0.0.1', 'localhost', '[::1]'].includes(host)) return log('browser', { at: Date.now(), kind: 'outside', host, action }) // no internet in here: a font, an analytics script
        log('browser', { at: Date.now(), kind: 'failed_request', method: r.request?.()?.method?.() ?? r.method(), path: p, text: why.replace(/^net::/, ''), action })
      })
    },
    /** Stops the app, puts the seed back, starts it again on the same ports behind the same proxy address, and takes the first snapshot of what follows. */
    async reset() {
      rec.mark('reset', 'start'); down = true
      await stopApp(app.kids, Object.values(app.ports ?? {}))
      try { clearState(spec.snapshot, root); copyState(spec.snapshot, seedDir, root) } catch (e) { // Bug 586: said as a reset that failed, its end stamped
        const why = `HQ couldn't put the seed back: ${copyWhy(e)}`; rec.mark('reset', 'end', { ok: false, why }); throw new Error(why)
      }
      const again = await startApp(spec, { ports: app.ports, onLine, group: true })
      if (!again.port) { await stopApp(again.kids); rec.mark('reset', 'end', { ok: false, why: again.why }); throw new Error(`the app didn't start again after the reset: ${said(again.why)}`) }
      app = again; target = again.port; down = false; lastHash = null
      const n = snapshot('reset'); rec.mark('reset', 'end', { ok: true }); return n
    },
    /** Ends the app and the proxy, and the recording. */
    async stop() {
      server.close(); for (const c of sockets) c.destroy()
      await stopApp(app.kids, Object.values(app.ports ?? {}))
      closeLogs()
    },
  }
  snapshot('start')
  return { rec }
}
