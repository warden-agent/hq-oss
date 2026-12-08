// The recorder over plain HTTP (no browser, no sandbox): seed, proxy, streams, settle, snapshots, reset behind the same address, and nothing left running.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
// @ts-expect-error plain JS module, no types
import { startRecording } from './recorder.mjs'
import { recordingSink } from './recsink.ts'

/** A tiny app: reads data/items.json once, at start; POST adds one; GET /events is a Server-Sent Events stream; GET /slow waits. */
const APP = `const http=require('http'),fs=require('fs');let items=JSON.parse(fs.readFileSync('data/items.json','utf8'));
console.log('app up, '+items.length+' items');
http.createServer((q,r)=>{
 if(q.url==='/events'){r.writeHead(200,{'content-type':'text/event-stream'});r.write('retry: 1000\\n\\n');return}
 if(q.url==='/slow'){return setTimeout(()=>r.end('ok'),150)}
 if(q.method==='POST'){let b='';q.on('data',c=>b+=c);q.on('end',()=>{items.push(JSON.parse(b));fs.writeFileSync('data/items.json',JSON.stringify(items));
  r.writeHead(201,{'content-type':'application/json'});r.end(b)});return}
 if(q.url==='/boom'){console.error('Error: boom');r.writeHead(500);return r.end()}
 r.writeHead(200,{'content-type':'application/json'});r.end(JSON.stringify(items))
}).listen(process.env.PORT,'127.0.0.1')`
function project(): { root: string; out: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-rec-')); fs.writeFileSync(path.join(root, 'server.js'), APP)
  fs.mkdirSync(path.join(root, 'data')); fs.writeFileSync(path.join(root, 'data', 'items.json'), JSON.stringify([{ id: 'u1', name: 'the user\'s own' }]))
  return { root, out: path.join(root, '.hq-scenario') }
}
const seed = `mkdir -p data && printf '[{"id":"s1","name":"rice"}]' > data/items.json`
const spec = (root: string, out: string, run = 'node server.js') =>
  ({ parts: [{ name: 'app', cwd: root, run: `bash -c ${JSON.stringify(run)}`, port: 'auto' }], show: 'app', startMs: 20_000, root, out, snapshot: ['data'], seed })
/** Where the recorder's lines go: as HQ writes them (Bug 541), here into `out` and the folders it cuts to below it. */
const hq = (out: string) => { const sink = recordingSink((tag) => path.join(out, tag)); return (line: unknown) => sink.take(line) }
const jsonl = (f: string) => fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
/** The app's processes, by the tag each test gives its command line. */
const running = (tag: string) => (spawnSync('ps', ['-axo', 'command='], { maxBuffer: 1 << 26, encoding: 'utf8' }).stdout ?? '').split('\n').filter((l) => l.includes(tag) && !l.includes('ps -axo'))

test('recorder: seed, proxy, stream, settle, snapshots, reset, stop', async () => {
  const { root, out } = project()
  const tag = `hq-rec-test-${process.pid}-${Date.now()}`
  const { rec } = await startRecording(spec(root, out, `node server.js ${tag}`), hq(out))
  assert.equal(running(tag).filter((l) => l.startsWith('node')).length, 1, 'the app runs under a shell, as `npm start` would')
  assert.ok(rec, 'it started')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'data', 'items.json'), 'utf8')), [{ id: 's1', name: 'rice' }], 'the seed, never the user\'s data')
  const events = await fetch(`${rec.url}/events`) // a stream stays open the whole time: settling never waits for it
  const post = (name: string) => fetch(`${rec.url}/add`, { method: 'POST', body: JSON.stringify({ id: name, name }) }).then((r) => r.text())
  const t0 = Date.now()
  await rec.action('add Dune twice', async () => { await post('Dune'); await post('Dune') })
  assert.ok(Date.now() - t0 < 5000, 'settled with the stream still open')
  await rec.action('slow and broken', async () => { void fetch(`${rec.url}/slow`); await fetch(`${rec.url}/boom`) }) // settle waits for the slow one
  const apiRows = jsonl(path.join(out, 'api.jsonl'))
  const slow = apiRows.find((r) => r.path === '/slow'), snaps = jsonl(path.join(out, 'snaps.jsonl'))
  assert.ok(slow && slow.end <= snaps.at(-1).at, 'the snapshot came after the slow call ended')
  assert.deepEqual(apiRows.filter((r) => r.method === 'POST').map((r) => [r.status, r.action]), [[201, 1], [201, 1]])
  assert.equal(apiRows.filter((r) => r.method === 'POST')[0].body, apiRows.filter((r) => r.method === 'POST')[1].body, 'the same body, the same hash')
  assert.equal(apiRows.find((r) => r.path === '/boom').status, 500)
  assert.deepEqual(snaps.map((s) => [s.label, s.changed]), [['start', true], ['add Dune twice', true], ['slow and broken', false]])
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'snapshots', '0001', 'data', 'items.json'), 'utf8')).length, 3)
  const url = rec.url
  await rec.reset()
  assert.equal(rec.url, url, 'the same address after a reset')
  assert.deepEqual(await (await fetch(`${rec.url}/list`)).json(), [{ id: 's1', name: 'rice' }], 'the app started again on the seed (it reads its file only at start)')
  const after = jsonl(path.join(out, 'snaps.jsonl')).at(-1)
  assert.equal(after.label, 'reset'); assert.equal(after.hash, snaps[0].hash, 'the same state as the start')
  void events.body?.cancel().catch(() => {})
  const log = fs.readFileSync(path.join(out, 'server.log'), 'utf8').trim().split('\n')
  assert.ok(log.every((l) => /^\d{13}\tapp\t/.test(l)), 'every server line is stamped'); assert.ok(log.some((l) => l.endsWith('Error: boom')))
  assert.deepEqual(jsonl(path.join(out, 'actions.jsonl')).map((m) => `${m.phase} ${m.label}`),
    ['start add Dune twice', 'end add Dune twice', 'start slow and broken', 'end slow and broken', 'start reset', 'end reset'])
  // A folder of its own from here on (the UI tester's host gives each scenario one): its actions and snapshots count from the start, and a stream the
  // last page left open, which this one's reset ends, isn't written into it
  const before = jsonl(path.join(out, 'api.jsonl')).length, own = path.join(out, 's-02')
  const left = await fetch(`${rec.url}/events`); rec.cut(own); await rec.reset(); void left.body?.cancel().catch(() => {})
  await rec.action('add Emma', () => post('Emma'))
  assert.deepEqual(jsonl(path.join(own, 'api.jsonl')).map((r) => [r.method, r.path, r.action]), [['POST', '/add', 2]])
  assert.deepEqual(jsonl(path.join(own, 'actions.jsonl')).map((m) => `${m.phase} ${m.label} ${m.action}`), ['start reset 1', 'end reset 1', 'start add Emma 2', 'end add Emma 2'])
  assert.deepEqual(jsonl(path.join(own, 'snaps.jsonl')).map((x) => [x.n, x.label, x.changed]), [[0, 'reset', true], [1, 'add Emma', true]])
  assert.equal(JSON.parse(fs.readFileSync(path.join(own, 'snapshots', '0001', 'data', 'items.json'), 'utf8')).length, 2, 'the seed and Emma')
  assert.equal(jsonl(path.join(out, 'api.jsonl')).length, before, 'nothing more in the first folder'); assert.ok(fs.existsSync(path.join(out, 'seed', 'data', 'items.json')))
  await rec.stop()
  assert.deepEqual(running(tag), [], 'the app and its shell are gone, through two starts')
  await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1000) }), 'and the proxy too')
})

// Bug 541: the recorder writes none of its logs as a file in the checkout, where the app could rewrite them: each line goes to `tell`, numbered in its folder,
// for HQ to write, and `said` says how many there were, so HQ knows when one never came. A snapshot's line carries the hash of its copy, for HQ to check.
test('Bug 541: no log is a file the app could write: every line is told, numbered in its folder and era; `said` counts them; a snapshot\'s line has its copy\'s hash', async () => {
  const { stateHash } = await import('./safefs.mjs')
  const { root, out } = project(), told: any[] = []
  const started = await startRecording(spec(root, out), (l: unknown) => told.push(l)); assert.ok(started.rec, JSON.stringify(started))
  const { rec } = started
  try {
    await rec.action('add Dune', () => fetch(`${rec.url}/add`, { method: 'POST', body: JSON.stringify({ id: 'd', name: 'Dune' }) }))
    await rec.action('break', () => fetch(`${rec.url}/boom`))
    assert.deepEqual(fs.readdirSync(out).sort(), ['seed', 'snapshots'], 'only the copies of the app\'s data are files here')
    const first = told.filter((l) => l.f === '' && l.e === 1)
    assert.equal(first.length, told.length); assert.deepEqual(first.map((l) => l.s), first.map((_, i) => i + 1))
    assert.deepEqual(rec.said(), { e: 1, lines: told.length })
    assert.ok(told.some((l) => l.file === 'api' && JSON.parse(l.line).status === 500)); assert.ok(told.some((l) => l.file === 'server' && l.line.endsWith('Error: boom')))
    const snaps = told.filter((l) => l.file === 'snaps' && l.snap)
    assert.deepEqual(snaps.map((l) => l.snap.n), [0, 1])
    for (const l of snaps) assert.equal(l.snap.hash, stateHash(['data'], path.join(out, 'snapshots', String(l.snap.n).padStart(4, '0'))))
    // A folder of its own: a new era, counted from 1 again
    const own = path.join(out, 's-01'), had = told.length; rec.cut(own); await rec.reset()
    const next = told.slice(had); assert.ok(next.length > 0)
    assert.ok(next.every((l) => l.f === 's-01' && l.e === 2)); assert.deepEqual(next.map((l) => l.s), next.map((_, i) => i + 1)); assert.deepEqual(rec.said(), { e: 2, lines: next.length })
  } finally { await rec.stop() }
  const n = told.length; await fetch(`${rec.url}/list`).catch(() => null); assert.equal(told.length, n, 'nothing told once the recording is over')
})

test('recorder: a seed command that fails, or writes nothing, stops it before the app starts', async () => {
  const a = project(), b = project()
  const bad = await startRecording({ ...spec(a.root, a.out), seed: 'exit 3' }, hq(a.out))
  assert.equal(bad.kind, 'no_seed'); assert.match(bad.why, /code 3/)
  const none = await startRecording({ ...spec(b.root, b.out), seed: 'true' }, hq(b.out))
  assert.equal(none.kind, 'no_seed'); assert.match(none.why, /wrote none of data/)
})

test('Bug 433: an app hard-wired to a port browsers refuse (6000, 6665–6669) starts under the recorder, and the browser is told its ports', async () => {
  const { BAD_PORTS } = await import('./badports.ts'), { portBusy } = await import('./apprun.ts')
  let port = 0; for (const p of [6679, 6566]) if (BAD_PORTS.has(p) && !(await portBusy(p))) { port = p; break } // this file's own: test files run side by side
  assert.ok(port, 'the ports this test may use are in use here')
  const { root, out } = project(), s = spec(root, out) // the app reads PORT, which HQ sets to the fixed port
  const started = await startRecording({ ...s, parts: [{ ...s.parts[0]!, port }], startMs: 8000 }, hq(out)); assert.ok(started.rec, JSON.stringify(started)) // the wait was a fetch: refused
  try {
    assert.deepEqual(await (await fetch(`${started.rec.url}/list`)).json(), [{ id: 's1', name: 'rice' }])
    assert.deepEqual(started.rec.ports(), [Number(new URL(started.rec.url).port), port]) // what scenariorun.mjs lets its Chromium open
  } finally { await started.rec.stop() }
})

test('Bug 484: a link in the state paths is no data of the app\'s: snapshots and the seed hold plain files only, and a reset puts back no link', async () => {
  const { root, out } = project(), dummy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b484-rec-')), 'secret.json')
  fs.writeFileSync(dummy, '[{"id":"k","name":"SECRET-b484"}]')
  const linked = `mkdir -p data && printf '[{"id":"s1","name":"rice"}]' > data/items.json && ln -s ${JSON.stringify(dummy)} data/keys.json`
  const started = await startRecording({ ...spec(root, out), seed: linked }, hq(out)); assert.ok(started.rec, JSON.stringify(started))
  try {
    assert.deepEqual(fs.readdirSync(path.join(out, 'snapshots', '0000', 'data')), ['items.json']); assert.deepEqual(fs.readdirSync(path.join(out, 'seed', 'data')), ['items.json'])
    fs.writeFileSync(dummy, '[]'); await started.rec.settleAndSnapshot('the dummy changed') // what a link points at is not the app's state: no new snapshot
    assert.deepEqual(jsonl(path.join(out, 'snaps.jsonl')).map((x) => x.changed), [true, false])
    await started.rec.reset(); assert.deepEqual(fs.readdirSync(path.join(root, 'data')), ['items.json'])
  } finally { await started.rec.stop() }
  assert.equal(fs.readFileSync(dummy, 'utf8'), '[]', 'the dummy is as the test left it')
})

test('Bug 505: no secret is written down: a URL keeps its path and names, the app\'s .env values go wherever it prints them, and the timeline still reads', async () => {
  // Made up: a .env as HQ copies the user's in, and an app that prints its values and is called with tokens in its URLs
  const SALT = 'Zk3j9sLq8Xw2Pm4Rt7Yv', KEY = 'made-up-key-b505', URLTOKEN = 'MADEUP-url-505', PEM = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg505'
  const { root, out } = project()
  fs.writeFileSync(path.join(root, '.env'), `PORT_HINT=3000\nAPI_KEY=${KEY}\nSESSION_SALT=${SALT}\n`)
  fs.writeFileSync(path.join(root, 'server.js'), `${APP.replace("console.log('app up, '+items.length+' items');",
    `console.log('app up, '+items.length+' items, salt ${SALT}, key ${KEY}');console.error('Error: login failed for Bearer abcdefghijklmnop1234');`
    + `console.log(${JSON.stringify(PEM)});`)}`)
  const started = await startRecording(spec(root, out), hq(out)); assert.ok(started.rec, JSON.stringify(started))
  const { rec } = started
  try {
    const post = (q: string) => fetch(`${rec.url}/add?token=${q}&list=a`, { method: 'POST', body: JSON.stringify({ id: 'b', name: 'beans' }) })
    await rec.action(`open /items?token=${URLTOKEN}`, async () => { await fetch(`${rec.url}/items?token=${URLTOKEN}&q=dune`) })
    await rec.action('add with two tokens', async () => { await post('AAA-505'); await post('BBB-505') }) // two tokens: two different calls
    await rec.action('add with one token twice', async () => { await post('CCC-505'); await post('CCC-505') }) // the same call twice: a duplicate still
    rec.seen({ kind: 'failed_request', method: 'GET', path: `/x?api_key=${URLTOKEN}`, text: 'ERR_FAILED' })
    rec.seen({ kind: 'console', text: `token=${URLTOKEN} rejected` })
  } finally { await rec.stop() }
  const files = ['api.jsonl', 'browser.jsonl', 'actions.jsonl', 'server.log', 'snaps.jsonl'].map((f) => fs.readFileSync(path.join(out, f), 'utf8')).join('\n')
  for (const s of [SALT, KEY, URLTOKEN, 'AAA-505', 'CCC-505', 'abcdefghijklmnop1234', 'MIIEvQIBADANBg505']) assert.ok(!files.includes(s), `${s} was written down`)
  const api = jsonl(path.join(out, 'api.jsonl'))
  assert.deepEqual(api.map((r) => r.path), ['/items?token=[hidden]&q=dune', ...Array(4).fill('/add?token=[hidden]&list=a')])
  assert.ok(api.every((r) => /^[0-9a-f]{16}$/.test(r.pathKey)), 'each call whose path changed keeps a key to tell it by')
  assert.notEqual(api[1].pathKey, api[2].pathKey); assert.equal(api[3].pathKey, api[4].pathKey)
  const log = fs.readFileSync(path.join(out, 'server.log'), 'utf8')
  assert.match(log, /app up, 1 items, salt \[hidden\], key \[hidden\]/); assert.match(log, /Error: login failed for Bearer \[hidden\]/)
  // The timeline reads the redacted recording as it read the whole one: endpoints by method and path, the duplicate only where it was, errors from the log
  const { buildTimeline } = await import('./timeline.ts')
  const t = buildTimeline(out, { endpoints: [{ method: 'POST', path: '/add', kind: 'instant' }], name: 'b505' })
  assert.deepEqual(t.flags.map((f) => [f.kind, f.method, f.path]), [['duplicate', 'POST', '/add'], ['failed_request', 'GET', '/x'], ['console', undefined, undefined]])
  assert.equal(t.flags.at(-1)!.why, 'token=[hidden] rejected')
  const md = fs.readFileSync(path.join(out, 'timeline.md'), 'utf8')
  assert.match(md, /\| tester \| open \/items\?token=\[hidden\] \|/); assert.match(md, /\| api \| POST \/add\?token=\[hidden\]&list=a → 201 \(\d+ms\) ⚠ 2x \|/)
  assert.match(md, /\| server \| app: Error: login failed for Bearer \[hidden\] \|/); assert.match(md, /GET \/x\?api_key=\[hidden\] failed \(ERR_FAILED\) ⚠/)
  for (const s of [SALT, KEY, URLTOKEN, 'CCC-505']) assert.ok(!md.includes(s), `${s} is in timeline.md`)
})

test('Bug 505: server.log hides a key printed over several lines, per part and per stream, and an unfinished key or a mention never blanks what follows', async () => {
  // @ts-expect-error plain JS module, no types
  const { serverLines } = await import('./recorder.mjs')
  // @ts-expect-error plain JS module, no types
  const { lineSplitter } = await import('./appstart.mjs')
  const run = (feed: (on: (part: string, line: string, at: number, stream?: string) => void) => void, known = {}) => {
    const out: string[] = []; feed(serverLines((t: string) => out.push(t.split('\t').slice(1).join(' ').trimEnd()), known)); return out
  }
  const BODY = ['MIIEowIBAAKCAQEA1234567890abcdefABCDEF0123456789+/abcdefghijklmnopq', 'AbCdEf0123456789+/xyzAbCdEf0123456789+/xyzAbCdEf0123456789+/xy==']
  // a whole key: hidden line by line, its END line kept, and the line after it is ordinary
  assert.deepEqual(run((on) => { for (const l of ['-----BEGIN RSA PRIVATE KEY-----', ...BODY, '-----END RSA PRIVATE KEY-----', 'listening on 3000']) on('app', l, 1, 'stdout') }),
    ['app -----BEGIN RSA PRIVATE KEY-----', 'app [hidden]', 'app [hidden]', 'app -----END RSA PRIVATE KEY-----', 'app listening on 3000'])
  // a key that never ends: the first line that isn't key material ends it, and is kept (redacted by the usual rules)
  assert.deepEqual(run((on) => { for (const l of ['-----BEGIN PRIVATE KEY-----', BODY[0]!, 'Error: login failed for Bearer abcdefghijklmnop1234', 'ready']) on('app', l, 1, 'stdout') }),
    ['app -----BEGIN PRIVATE KEY-----', 'app [hidden]', 'app Error: login failed for Bearer [hidden]', 'app ready'])
  // a line that only names the marker
  assert.deepEqual(run((on) => { on('app', 'Error: no -----BEGIN PRIVATE KEY----- line in cert.pem', 1, 'stderr'); on('app', 'retrying in 5s', 2, 'stderr') }),
    ['app Error: no -----BEGIN PRIVATE KEY----- line in cert.pem', 'app retrying in 5s'])
  // stdout and stderr interleaved, in both orders: the key is on stdout, the error on stderr is never swallowed
  for (const order of [['out', 'err', 'body'], ['err', 'out', 'body'], ['out', 'body', 'err']]) {
    const LINE = { out: ['-----BEGIN PRIVATE KEY-----', 'stdout'], body: [BODY[0]!, 'stdout'], err: ['Error: login failed', 'stderr'] } as const
    const got = run((on) => { for (const x of order) on('app', LINE[x as keyof typeof LINE][0], 1, LINE[x as keyof typeof LINE][1]) })
    assert.ok(got.includes('app Error: login failed') && got.includes('app [hidden]') && !got.some((l) => l.includes('MIIE')), `${order}: ${got}`)
  }
  assert.deepEqual(run((on) => { on('api', '-----BEGIN PRIVATE KEY-----', 1, 'stdout'); on('web', BODY[0]!, 1, 'stdout') }).at(-1), `web ${BODY[0]}`, 'another part is another stream')
  // no more than KEY_LINES lines are hidden for one BEGIN
  const many = run((on) => { on('app', '-----BEGIN PRIVATE KEY-----', 1, 'stdout'); for (let i = 0; i < 130; i++) on('app', BODY[0]!, 1, 'stdout') })
  assert.equal(many.filter((l) => l === 'app [hidden]').length, 120)
  // chunks: a key and a known secret split across reads redact as when they come whole; a half line on stdout is never joined to stderr's
  const chunks = run((on) => {
    const out = lineSplitter((l: string, at: number) => on('app', l, at, 'stdout')), err = lineSplitter((l: string, at: number) => on('app', l, at, 'stderr'))
    out.take('-----BEGIN PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234'); err.take('Error: key Zk3j9s'); out.take('567890abcdefABCDEF\n-----END PRIVATE KEY-----\nusing salt Zk3j')
    err.take('Lq8Xw2 now\n'); out.take('9sLq8Xw2'); out.end(); err.end()
  }, { values: ['Zk3j9sLq8Xw2'] })
  assert.deepEqual(chunks, ['app -----BEGIN PRIVATE KEY-----', 'app [hidden]', 'app -----END PRIVATE KEY-----', 'app Error: key [hidden] now', 'app using salt [hidden]'])
})

// Bug 586: the app runs while the recorder copies its data, in the same checkout, and can write into the copy's folder as HQ copies into it. A copy that
// fails is a snapshot line that says so: the step goes on to its end, nothing is written through what the app put there, and the next copy is whole.
/** Makes the next new-file open (O_EXCL) whose path has `part` in it meet a file the app wrote there a moment before: the race, made certain. `seen`: what
 *  that file held once HQ's open was done with it. */
function appWritesAt(part: string): { hits: () => number; seen: () => string | null; restore: () => void } {
  const real = fs.openSync, { O_EXCL, O_WRONLY, O_CREAT } = fs.constants; let hits = 0, seen: string | null = null
  ;(fs as any).openSync = (p: fs.PathLike, flags?: unknown, mode?: unknown) => {
    if (hits || typeof flags !== 'number' || !(flags & O_EXCL) || !String(p).includes(part)) return (real as any)(p, flags, mode)
    hits++; const fd = real(p, O_WRONLY | O_CREAT, 0o644); fs.writeSync(fd, 'the app\'s own'); fs.closeSync(fd)
    try { return (real as any)(p, flags, mode) } finally { seen = fs.readFileSync(p, 'utf8') }
  }
  return { hits: () => hits, seen: () => seen, restore: () => { (fs as any).openSync = real } }
}

test('Bug 586: the app writes into a snapshot\'s folder as HQ copies into it: that snapshot is told as failed, the step ends as it went, the next copy is whole', async () => {
  const { copyPlain } = await import('./safefs.mjs'), { buildTimeline } = await import('./timeline.ts')
  const { root, out } = project(), told: any[] = [], kept = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-rec-kept-'))
  const sink = recordingSink((tag) => tag === '' ? kept : null)
  const started = await startRecording(spec(root, out), (l: unknown) => { told.push(l); sink.take(l) }); assert.ok(started.rec, JSON.stringify(started))
  const { rec } = started, add = (name: string) => fetch(`${rec.url}/add`, { method: 'POST', body: JSON.stringify({ id: name, name }) })
  try {
    const race = appWritesAt(`${path.sep}snapshots${path.sep}0001${path.sep}`)
    try { await rec.action('add Dune', () => add('Dune')) } finally { race.restore() } // before the fix: EEXIST, and the step's end never stamped
    assert.equal(race.hits(), 1); assert.equal(race.seen(), 'the app\'s own', 'nothing was written through the file the app put there')
    assert.equal(fs.existsSync(path.join(out, 'snapshots', '0001')), false, 'the part-copy is gone')
    await rec.action('add Emma', () => add('Emma'))
    const snaps = told.filter((l) => l.file === 'snaps'), lines = snaps.map((l) => JSON.parse(l.line))
    assert.deepEqual(lines.map((s) => [s.n, s.label, s.changed, s.failed]), [[0, 'start', true, undefined],
      [1, 'add Dune', true, 'something else wrote where HQ was copying it to (EEXIST)'], [2, 'add Emma', true, undefined]])
    assert.deepEqual(snaps.map((l) => l.snap?.n), [0, undefined, 2], 'no hash is told for a copy that failed')
    assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'snapshots', '0002', 'data', 'items.json'), 'utf8')).length, 3, 'the next copy: the seed, Dune and Emma')
    assert.deepEqual(jsonl(path.join(kept, 'actions.jsonl')).filter((m) => m.phase === 'end').map((m) => [m.label, m.ok]), [['add Dune', true], ['add Emma', true]])
    // What HQ makes of it (scenario.ts): a whole recording it trusts, and a timeline that says the copy failed and shows the change at the next one
    copyPlain(path.join(out, 'snapshots'), path.join(kept, 'snapshots'), { under: root })
    assert.equal(sink.complete('', rec.said()), true); assert.equal(sink.snapshotsHold('', kept, ['data']), true)
    const t = buildTimeline(kept, { name: 'race' })
    assert.ok(t.rows.some((r) => r.source === 'hq' && r.text === '✗ couldn\'t copy the app\'s data after add Dune: something else wrote where HQ was copying it to (EEXIST)'))
    assert.deepEqual(t.rows.filter((r) => r.source === 'data').map((r) => r.text), ['items: +Dune, +Emma'])
    assert.match(t.summary, /^race: 2 steps OK, 2 API calls, data changed in 1 step \(a copy of it failed\), no flags/)
  } finally { await rec.stop(); sink.close(); fs.rmSync(kept, { recursive: true, force: true }) }
})

test('Bug 586: a copy of the seed that fails is a seed HQ couldn\'t keep (said, not thrown); one that fails on a reset is a reset that failed, its end stamped', async () => {
  const a = project(), race = appWritesAt(`${path.sep}.hq-scenario${path.sep}seed${path.sep}`)
  let first: any; try { first = await startRecording(spec(a.root, a.out), hq(a.out)) } finally { race.restore() }
  assert.equal(race.hits(), 1)
  assert.deepEqual({ ...first, output: undefined },
    { kind: 'no_seed', why: 'HQ couldn\'t keep a copy of what the seed command wrote: something else wrote where HQ was copying it to (EEXIST)', output: undefined })
  const b = project(), started = await startRecording(spec(b.root, b.out), hq(b.out)); assert.ok(started.rec, JSON.stringify(started))
  const { rec } = started
  try {
    const back = appWritesAt(path.join(b.root, 'data') + path.sep)
    try { await assert.rejects(rec.reset(), /^Error: HQ couldn't put the seed back: something else wrote where HQ was copying it to \(EEXIST\)$/) } finally { back.restore() }
    assert.equal(back.hits(), 1); assert.equal(back.seen(), 'the app\'s own')
    assert.deepEqual(jsonl(path.join(b.out, 'actions.jsonl')).map((m) => [m.label, m.phase, m.ok]), [['reset', 'start', undefined], ['reset', 'end', false]])
  } finally { await rec.stop() }
})
