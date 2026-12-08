// Bug 484: what sandboxed code leaves in a checkout (a scenario's folder, the UI tester's, HQ's look's result) is read, copied and written by HQ's
// unsandboxed backend without following a link planted there. safefs.mjs's helpers, then each place that uses them. Every link here aims at a dummy file in
// this test's own temp folder, and each test checks the dummy was neither changed nor read.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b484-home-'))
process.env.HQ_LOOK_RUNNER = path.join(os.tmpdir(), 'hq-b484-no-runner.mjs') // never run: the test's own `run` stands in; and no browser download
const { migrate } = await import('./db.ts'); migrate()
const { copyPlain, isPlainFile, openSqlitePlain, plainFolder, plainUnder, plainWay, readPlain, realUnder, writePlain } = await import('./safefs.mjs')
const { buildTimeline, diffSnapshots } = await import('./timeline.ts')
const { _forTests } = await import('./uitester.ts')
const { lookIn, lookHow } = await import('./smoke.ts')
const { lineOf } = await import('./resultline.mjs')

/** A fresh folder (not resolved: on macOS os.tmpdir() is under a link, which a root may be) and dummies in it, standing in for the user's own files. */
const fresh = (tag: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `hq-b484-${tag}-`))
const DUMMY = '[user]\n\tname = dummy\n', SECRET = 'SECRET-b484-not-to-be-read'
function dummies(base: string) {
  const d = path.join(base, 'dummies'); fs.mkdirSync(path.join(d, 'folder'), { recursive: true })
  const config = path.join(d, 'gitconfig'), secret = path.join(d, 'secret.txt'), json = path.join(d, 'secret.json'), log = path.join(d, 'secret.log')
  fs.writeFileSync(config, DUMMY); fs.writeFileSync(secret, `${SECRET}\n`); fs.writeFileSync(json, JSON.stringify([{ id: 'k', name: SECRET }]))
  fs.writeFileSync(log, `1\tapp\tError: ${SECRET}\n[    1ms] [ERROR] ${SECRET}\n`); fs.writeFileSync(path.join(d, 'folder', 'inside.txt'), SECRET)
  const db = path.join(d, 'secret.sqlite'), x = new DatabaseSync(db); x.exec(`CREATE TABLE t(name TEXT); INSERT INTO t VALUES ('${SECRET}')`); x.close()
  const state = () => Object.fromEntries([config, secret, json, log, db].map((f) => [f, fs.readFileSync(f).toString('base64')]))
  return { dir: d, config, secret, json, log, db, folder: path.join(d, 'folder'), state, before: state() }
}
/** Every entry under `dir`, `name` for a plain file, `name/` for a folder, `name@` for anything else (a link). */
function tree(dir: string, rel = ''): string[] {
  return fs.readdirSync(path.join(dir, rel)).sort().flatMap((n) => {
    const r = rel ? `${rel}/${n}` : n, st = fs.lstatSync(path.join(dir, r))
    return st.isDirectory() ? [`${r}/`, ...tree(dir, r)] : [isPlainFile(st) ? r : `${r}@`]
  })
}
const mkfifo = (f: string) => execFileSync('mkfifo', [f])

test('copyPlain takes plain files and folders only: links, a hard link, a pipe and a linked top are left out; the dummies are untouched', () => {
  const base = fresh('copy'), d = dummies(base), src = path.join(base, 'src')
  fs.mkdirSync(path.join(src, 'sub'), { recursive: true }); fs.writeFileSync(path.join(src, 'a.txt'), 'a'); fs.writeFileSync(path.join(src, 'sub', 'b.txt'), 'b')
  fs.symlinkSync(d.config, path.join(src, 'start-output.log')); fs.symlinkSync(d.folder, path.join(src, 'sub', 'dir'))
  fs.linkSync(d.secret, path.join(src, 'hard.txt')); mkfifo(path.join(src, 'pipe'))
  const dst = path.join(base, 'kept', 'dst'), r = copyPlain(src, dst)
  assert.deepEqual(tree(dst), ['a.txt', 'sub/', 'sub/b.txt'])
  assert.deepEqual(r, { copied: 2, skipped: ['hard.txt', 'pipe', 'start-output.log', 'sub/dir'] })
  assert.equal(fs.readFileSync(path.join(dst, 'sub', 'b.txt'), 'utf8'), 'b', 'what it copies is whole (must not catch)')
  writePlain(path.join(dst, 'start-output.log'), '[core]\n'); assert.deepEqual(d.state(), d.before, 'a write after the copy lands in the copy')
  // The top itself a link, or a folder between the root and it: nothing comes over
  fs.symlinkSync(d.folder, path.join(base, 'linked'))
  assert.deepEqual(copyPlain(path.join(base, 'linked'), path.join(base, 'k2')), { copied: 0, skipped: ['.'] }); assert.equal(fs.existsSync(path.join(base, 'k2')), false)
  fs.mkdirSync(path.join(base, 'wt')); fs.symlinkSync(d.dir, path.join(base, 'wt', '.hq-uitest'))
  assert.deepEqual(copyPlain(path.join(base, 'wt', '.hq-uitest', 'folder'), path.join(base, 'k3'), { under: path.join(base, 'wt') }).copied, 0)
  assert.equal(fs.existsSync(path.join(base, 'k3')), false)
  // A copy never writes through what is already at the far end
  const pre = path.join(base, 'pre'); fs.mkdirSync(pre); fs.symlinkSync(d.config, path.join(pre, 'a.txt'))
  assert.throws(() => copyPlain(src, pre), /EEXIST/); assert.deepEqual(d.state(), d.before)
})

// Bug 509: a checkout a run swapped for a link is no root to read or copy from; folders HQ writes into are made one by one, never through a link; and where
// a sandboxed run starts is inside the checkout by its real path
test('Bug 509: plainFolder, plainWay and realUnder; `under` refuses a root that is itself a link, never one only under a link (must not catch)', () => {
  const base = fresh('b509'), d = dummies(base), wt = path.join(base, 'wt'); fs.mkdirSync(path.join(wt, 'out'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'out', 'r.json'), '{}'); fs.symlinkSync(wt, path.join(base, 'swapped'))
  assert.equal(plainFolder(wt), true); assert.equal(plainFolder(path.join(base, 'swapped')), false); assert.equal(plainFolder(path.join(base, 'none')), false)
  assert.equal(plainFolder(os.tmpdir()), true, 'a folder under a link (/var on a Mac) counts')
  assert.throws(() => readPlain(path.join(base, 'swapped', 'out', 'r.json'), { under: path.join(base, 'swapped') }), /link on the way/)
  assert.equal(readPlain(path.join(wt, 'out', 'r.json'), { under: wt }), '{}')
  assert.deepEqual(copyPlain(path.join(base, 'swapped', 'out'), path.join(base, 'k'), { under: path.join(base, 'swapped') }), { copied: 0, skipped: ['.'] })
  // plainWay: made one by one; a link (or a file) on the way stops it there, and nothing is made where it points
  assert.equal(plainWay(wt, 'a/b/c'), null); assert.ok(fs.lstatSync(path.join(wt, 'a', 'b', 'c')).isDirectory()); assert.equal(plainWay(wt, '.'), null)
  fs.symlinkSync(d.folder, path.join(wt, 'a', 'link')); fs.writeFileSync(path.join(wt, 'a', 'file'), '')
  assert.equal(plainWay(wt, 'a/link/x'), 'a/link'); assert.equal(plainWay(wt, 'a/file/x'), 'a/file'); assert.equal(plainWay(wt, '../x'), '../x')
  assert.equal(plainWay(path.join(base, 'swapped'), 'a'), '.'); assert.deepEqual(fs.readdirSync(d.folder), ['inside.txt'], 'nothing made in the dummy')
  // realUnder: a link in the tree to elsewhere in it counts; one out of it, or a linked root, doesn't
  fs.symlinkSync('a/b', path.join(wt, 'inner')); fs.symlinkSync(d.dir, path.join(wt, 'out-link'))
  assert.equal(realUnder(wt, path.join(wt, 'inner', 'c')), true); assert.equal(realUnder(wt, wt), true)
  assert.equal(realUnder(wt, path.join(wt, 'out-link', 'folder')), false); assert.equal(realUnder(path.join(base, 'swapped'), path.join(base, 'swapped', 'a')), false)
  assert.equal(realUnder(wt, path.join(wt, 'missing')), false); assert.deepEqual(d.state(), d.before)
})

// Bug 547: a program a run started may outlive it (on a Mac) and the UI tester's app runs while HQ copies its recordings: either can swap a folder for a
// link between HQ's look at it and its read in it. The swap is made here at that very moment, by standing in for fs's own call (safefs.mjs uses this fs)
function swapAt(call: 'readdirSync' | 'openSync', when: (n: number, at: string) => boolean, swap: () => void): () => void {
  const real = fs[call] as (...a: unknown[]) => unknown; let n = 0, done = false
  ;(fs as unknown as Record<string, unknown>)[call] = (...a: unknown[]) => { if (!done && when(++n, String(a[0]))) { done = true; swap() } return real(...a) }
  return () => { (fs as unknown as Record<string, unknown>)[call] = real }
}
test('Bug 547: a folder swapped for a link while HQ copies or reads in it is never followed; one that goes meanwhile is left out (must not catch: the rest)', () => {
  const base = fresh('swap'), d = dummies(base), wt = path.join(base, 'wt'), snaps = path.join(wt, 'out', 'snapshots'), one = path.join(snaps, '0001')
  fs.writeFileSync(path.join(d.folder, 'data.json'), SECRET)
  const make = () => { fs.rmSync(wt, { recursive: true, force: true }); fs.mkdirSync(one, { recursive: true }); fs.writeFileSync(path.join(one, 'data.json'), '{}')
    fs.mkdirSync(path.join(snaps, '0002')); fs.writeFileSync(path.join(snaps, '0002', 'data.json'), '{"n":2}') }
  const swap = () => { fs.renameSync(one, `${one}.x`); fs.symlinkSync(d.folder, one) }
  // The copy: 0001 is swapped after HQ saw it is a folder, as HQ lists it (the second listing; the first is snapshots')
  for (const under of [wt, undefined]) {
    make(); const dst = path.join(base, `dst-${under ? 'under' : 'bare'}`), undo = swapAt('readdirSync', (n) => n === 2, swap)
    let r; try { r = copyPlain(snaps, dst, under ? { under } : {}) } finally { undo() }
    assert.ok(!tree(dst).includes('0001/inside.txt'), `nothing of where the link leads: ${tree(dst)}`)
    assert.deepEqual(tree(dst), ['0001/', '0001/data.json', '0002/', '0002/data.json'], 'the folder HQ saw, wherever it went, and the rest as they were')
    assert.equal(fs.readFileSync(path.join(dst, '0001', 'data.json'), 'utf8'), '{}'); assert.equal(r.copied, 2)
  }
  // The read: the folder above the file is swapped after HQ checked the way to it, as HQ opens the file
  make(); fs.mkdirSync(path.join(one, 'db')); fs.writeFileSync(path.join(one, 'db', 'data.json'), 'PLAIN')
  const db = path.join(one, 'db'), undo = swapAt('openSync', (_n, at) => at.endsWith('data.json'), () => { fs.renameSync(db, `${db}.x`); fs.symlinkSync(d.folder, db) })
  let got: string | Error; try { got = readPlain(path.join(db, 'data.json'), { under: wt }) } catch (e) { got = e as Error } finally { undo() }
  assert.equal(got, 'PLAIN', 'the file in the folder HQ checked, never the dummy')
  // A folder that is gone by the time HQ lists it is left out, not an error that ends the copy
  make(); const gone = swapAt('readdirSync', (n) => n === 2, () => fs.rmSync(one, { recursive: true }))
  let r2; try { r2 = copyPlain(snaps, path.join(base, 'dst-gone'), { under: wt }) } finally { gone() }
  assert.equal(r2.copied, 1); assert.deepEqual(tree(path.join(base, 'dst-gone')), ['0001/', '0002/', '0002/data.json'])
  assert.deepEqual(d.state(), d.before)
})
// Bug 586: the recorder fingerprints the app's data while the app runs: a folder it removes between HQ's look and HQ's listing counts as gone, as a file
// that goes does, never an error that ends the step
test('Bug 586: stateHash with a folder that goes as HQ lists it: the state without it; must not catch: the same state hashes the same, a change changes it', async () => {
  const { stateHash } = await import('./safefs.mjs')
  const base = fresh('hash'), data = path.join(base, 'data'), sub = path.join(data, 'sub')
  fs.mkdirSync(sub, { recursive: true }); fs.writeFileSync(path.join(data, 'a.json'), '[1]'); fs.writeFileSync(path.join(sub, 'b.json'), '[2]')
  const whole = stateHash(['data'], base); assert.equal(stateHash(['data'], base), whole)
  const undo = swapAt('readdirSync', (_n, at) => at === sub, () => fs.rmSync(sub, { recursive: true }))
  let got: string | Error; try { got = stateHash(['data'], base) } catch (e) { got = e as Error } finally { undo() }
  assert.equal(got, stateHash(['data'], base), 'the state as it is with the folder gone'); assert.notEqual(got, whole)
  fs.writeFileSync(path.join(data, 'a.json'), '[1,3]'); assert.notEqual(stateHash(['data'], base), got)
})
test('readPlain and writePlain never go through a link, a hard link or a pipe; plain files, and a root under a link, work as before (must not catch)', () => {
  const base = fresh('rw'), d = dummies(base), wt = path.join(base, 'wt'); fs.mkdirSync(path.join(wt, 'out'), { recursive: true })
  const at = (n: string) => path.join(wt, 'out', n)
  fs.symlinkSync(d.secret, at('link.json')); fs.linkSync(d.secret, at('hard.json')); mkfifo(at('pipe.json')); fs.writeFileSync(at('plain.json'), '{"ok":1}')
  for (const n of ['link.json', 'hard.json', 'pipe.json']) assert.throws(() => readPlain(at(n)), `${n} isn't read`)
  assert.equal(readPlain(at('plain.json'), { under: wt }), '{"ok":1}'); assert.equal(readPlain(at('plain.json'), { encoding: null }).length, 8)
  fs.symlinkSync(path.join(wt, 'out'), path.join(wt, 'via')); assert.throws(() => readPlain(path.join(wt, 'via', 'plain.json'), { under: wt }), /link on the way/)
  assert.equal(plainUnder(wt, path.join(wt, 'via', 'plain.json')), false); assert.equal(plainUnder(wt, at('plain.json')), true)
  assert.equal(plainUnder(wt, path.join(wt, '..', 'x')), false, 'outside the root')
  // Writes
  fs.symlinkSync(d.config, at('start-output.log')); assert.throws(() => writePlain(at('start-output.log'), '[core]\n'))
  fs.symlinkSync(path.join(d.dir, 'made-by-hq'), at('dangling.log')); assert.throws(() => writePlain(at('dangling.log'), 'x'))
  assert.equal(fs.existsSync(path.join(d.dir, 'made-by-hq')), false, 'a dangling link makes nothing at its target')
  assert.throws(() => writePlain(at('hard.json'), 'x')); assert.throws(() => writePlain(at('link.json'), 'x', { append: true }))
  assert.deepEqual(d.state(), d.before)
  writePlain(at('new.log'), 'one\n'); writePlain(at('new.log'), 'two\n', { append: true }); assert.equal(fs.readFileSync(at('new.log'), 'utf8'), 'one\ntwo\n')
  writePlain(at('new.log'), 'three\n'); assert.equal(fs.readFileSync(at('new.log'), 'utf8'), 'three\n', 'a write replaces what was there')
})

test('openSqlitePlain opens a linked database, or one with a linked -shm, never; a plain WAL database is read whole and left as it was', () => {
  const base = fresh('sql'), d = dummies(base), snap = path.join(base, 'snap'); fs.mkdirSync(snap)
  fs.symlinkSync(d.db, path.join(snap, 'linked.db')); assert.throws(() => openSqlitePlain(path.join(snap, 'linked.db')))
  // A live app's database in WAL mode, copied as the recorder copies it (with its -wal and -shm)
  const live = path.join(base, 'app.db'), w = new DatabaseSync(live); w.exec("PRAGMA journal_mode=WAL; CREATE TABLE books(name TEXT); INSERT INTO books VALUES ('Dune')")
  for (const s of ['', '-wal', '-shm']) fs.copyFileSync(live + s, path.join(snap, `app.db${s}`))
  w.close()
  const walBefore = fs.readFileSync(path.join(snap, 'app.db-wal'))
  const r = openSqlitePlain(path.join(snap, 'app.db')); assert.deepEqual(r.prepare('SELECT name FROM books').all().map((x) => x.name), ['Dune']); r.close()
  assert.ok(fs.existsSync(path.join(snap, 'app.db-wal')) && fs.readFileSync(path.join(snap, 'app.db-wal')).equals(walBefore), 'read-only: the snapshot is unchanged')
  fs.rmSync(path.join(snap, 'app.db-shm')); fs.symlinkSync(d.config, path.join(snap, 'app.db-shm'))
  assert.throws(() => openSqlitePlain(path.join(snap, 'app.db')), /not a plain file/); assert.deepEqual(d.state(), d.before)
})

test('the timeline: linked snapshot files, a linked database, server.log, a linked snapshot folder and linked data.jsonl/timeline.md are neither read nor written', () => {
  const base = fresh('tl'), d = dummies(base), dir = path.join(base, 'rec'), snaps = path.join(dir, 'snapshots')
  for (const n of ['0000', '0001']) fs.mkdirSync(path.join(snaps, n, 'data'), { recursive: true })
  fs.writeFileSync(path.join(snaps, '0000', 'data', 'items.json'), '[]'); fs.writeFileSync(path.join(snaps, '0001', 'data', 'items.json'), '[{"id":"1","name":"Dune"}]')
  fs.symlinkSync(d.json, path.join(snaps, '0001', 'data', 'keys.json')); fs.symlinkSync(d.db, path.join(snaps, '0001', 'data', 'app.sqlite'))
  fs.symlinkSync(d.folder, path.join(snaps, '0002'))
  const at = 1_000_000, line = (o: object) => `${JSON.stringify(o)}\n`
  fs.writeFileSync(path.join(dir, 'actions.jsonl'), line({ at, phase: 'start', label: 'add', action: 1 }) + line({ at: at + 5, phase: 'end', label: 'add', action: 1, ok: true }))
  fs.writeFileSync(path.join(dir, 'snaps.jsonl'), [0, 1, 2].map((n) => line({ n, at: at + n, label: n ? 'add' : 'start', changed: true, hash: String(n), action: n || null })).join(''))
  fs.symlinkSync(d.log, path.join(dir, 'server.log')); fs.symlinkSync(d.config, path.join(dir, 'timeline.md')); fs.symlinkSync(d.secret, path.join(dir, 'data.jsonl'))
  const t = buildTimeline(dir, { name: 'b484' })
  assert.match(t.markdown, /\| data \| items: \+Dune \|/, 'the plain files still diff (must not catch)')
  assert.doesNotMatch(JSON.stringify(t), new RegExp(SECRET)); assert.doesNotMatch(JSON.stringify(t), /keys|app:/, 'a linked file is no data of the app\'s')
  assert.deepEqual(d.state(), d.before)
  const other = path.join(base, 'other', 'data'); fs.mkdirSync(other, { recursive: true }); fs.writeFileSync(path.join(other, 'items.json'), '[{"id":"2","name":"Emma"}]')
  assert.deepEqual(diffSnapshots(path.join(snaps, '0000'), path.dirname(other)), ['items: +Emma'], 'two plain snapshots diff as before (must not catch)')
})

test('the UI tester: a console log named by a path, or linked, isn\'t read; links in the host\'s folder, or the folder itself linked, are neither kept nor read', () => {
  const base = fresh('ui'), d = dummies(base), wt = path.join(base, 'wt'), out = path.join(wt, '.hq-uitest'), rec = path.join(out, 'rec', 's-01')
  const b = path.join(base, 'b'); fs.mkdirSync(b); fs.mkdirSync(rec, { recursive: true })
  fs.writeFileSync(path.join(b, 'console-1.log'), '[    5ms] [ERROR] boom from the page\n'); fs.symlinkSync(d.log, path.join(b, 'console-2.log'))
  const ref = (file: string) => `${JSON.stringify({ at: 1, file, from: 1, to: 2, action: 1 })}\n`
  fs.writeFileSync(path.join(rec, 'console-refs.jsonl'), ref('console-1.log') + ref('../dummies/secret.log') + ref(d.log) + ref('console-2.log') + ref('..'))
  assert.deepEqual(_forTests.consoleErrors(path.join(rec, 'console-refs.jsonl'), b).map((x) => x.text), ['boom from the page'])
  // The host's recording: its lines come to HQ on the host's own output (Bug 541) and HQ writes them in its own folder; the files planted in the host's folder
  // (links to dummies) are never read or kept. Only the snapshots come from there, and only plain ones
  const to = path.join(base, 'kept', 's-01.rec'); fs.mkdirSync(path.dirname(to))
  const said1 = _forTests.hostWords((tag) => tag === 's-01' ? to : null), recLines = (said: typeof said1, n0: number, lines: [string, object][]) =>
    said.take(lines.map(([file, o], i) => lineOf(said.key, 'rec', n0 + i, { f: 's-01', e: 1, s: i + 1, file, line: JSON.stringify(o) })).join(''))
  recLines(said1, 1, [['actions', { at: 1, phase: 'start', label: 'click', action: 1 }], ['actions', { at: 2, phase: 'end', label: 'click', action: 1, ok: true }],
    ['console-refs', { at: 1, file: 'console-1.log', from: 1, to: 2, action: 1 }], ['console-refs', { at: 1, file: '../dummies/secret.log', from: 1, to: 2, action: 1 }]])
  said1.take(lineOf(said1.key, 'scenario/s-01', 5, { id: 's-01', log: [], report: null, rec: { e: 1, lines: 4 } }))
  fs.symlinkSync(d.config, path.join(rec, 'browser.jsonl')); fs.symlinkSync(d.log, path.join(rec, 'server.log')); fs.symlinkSync(d.secret, path.join(rec, 'timeline.md'))
  fs.symlinkSync(d.dir, path.join(rec, 'snapshots'))
  const setup = { start: [], snapshot: ['data'], seed: 'true', endpoints: [], notes: '' }, s = { id: 's-01', kind: 'basic' as const, title: 'Add', goal: 'g' }
  assert.equal(_forTests.keepRecording(said1, s, rec, to, b, setup, new Map([[1, 'click button "Add"']]), wt), true)
  assert.deepEqual(tree(to), ['actions.jsonl', 'browser.jsonl', 'console-refs.jsonl', 'data.jsonl', 'timeline.md'])
  const md = fs.readFileSync(path.join(to, 'timeline.md'), 'utf8')
  assert.match(md, /click button "Add"/); assert.match(md, /console error: boom from the page/); assert.doesNotMatch(md, new RegExp(SECRET))
  // Bug 501: the host's result files (linked to dummies, or plain) are no longer read at all: what it says comes on its own output. A linked folder's
  // snapshots are neither kept nor read, and a recording that had one isn't kept
  fs.symlinkSync(d.json, path.join(out, 's-01.json')); fs.symlinkSync(d.json, path.join(out, 'reset-failed.json'))
  const none = _forTests.hostWords()
  assert.equal(_forTests.resultOf(s, none, 'http://localhost:1', [], 'never begun').outcome, 'not_run'); assert.equal(_forTests.ranOf(s, none, 'http://localhost:1').size, 0)
  assert.equal(_forTests.resetFailed(none), null)
  const w2 = path.join(base, 'wt2'); fs.mkdirSync(w2); fs.mkdirSync(path.join(d.dir, 'rec', 's-01', 'snapshots', '0000', 'data'), { recursive: true })
  const out2 = path.join(w2, '.hq-uitest'); fs.symlinkSync(d.dir, out2)
  const to2 = path.join(base, 'kept', 's-02.rec'), said2 = _forTests.hostWords((tag) => tag === 's-01' ? to2 : null)
  said2.take(lineOf(said2.key, 'rec', 1, { f: 's-01', e: 1, s: 1, file: 'actions', line: '{"at":1,"phase":"start","label":"reset","action":1}' })
    + lineOf(said2.key, 'rec', 2, { f: 's-01', e: 1, s: 2, file: 'snaps', line: '{"n":0,"at":1,"label":"reset","changed":true,"hash":"0","action":1}',
      snap: { n: 0, hash: 'a'.repeat(64) } }) + lineOf(said2.key, 'scenario/s-01', 3, { id: 's-01', log: [], report: null, rec: { e: 1, lines: 2 } }))
  assert.equal(_forTests.keepRecording(said2, s, path.join(out2, 'rec', 's-01'), to2, b, setup, new Map(), w2), false)
  assert.equal(fs.existsSync(path.join(to2, 'snapshots', '0000')), false)
  assert.deepEqual(d.state(), d.before)
  // Must not catch: what the host says on its own output, signed with the run's key, is read
  const said = _forTests.hostWords()
  said.take(lineOf(said.key, 'scenario/s-01', 1, { id: 's-01', log: [], report: null }) + lineOf(said.key, 'reset-failed', 2, { id: 's-02', why: 'the app didn\'t start' }))
  assert.equal(_forTests.resultOf(s, said, 'http://localhost:1', [], 'never begun').why, 'the tester didn\'t finish it'); assert.equal(_forTests.resetFailed(said), 'the app didn\'t start')
})

test('HQ\'s look at the app: a result file in the checkout, linked to a dummy or plain, is not read; the runner\'s signed word is (must not catch)', async () => {
  const base = fresh('look'), d = dummies(base), wt = path.join(base, 'wt'); fs.mkdirSync(wt)
  fs.writeFileSync(d.json, JSON.stringify({ kind: 'skipped', why: SECRET })); const before = d.state()
  const recipe = { parts: [{ name: 'app', dir: '.', run: 'node server.js', port: 'auto' as const }], show: 'app', worktree_files: [], notes: '' }
  const plan = { recipe, repoPath: wt, how: lookHow(recipe) }, signal = new AbortController().signal
  const planted = async () => { fs.symlinkSync(d.json, path.join(wt, '.hq-look.json')); return { code: 0, output: '', timedOut: false } }
  const r = await lookIn(wt, plan, { signal, run: planted })
  assert.deepEqual(r, { kind: 'skipped', why: 'HQ\'s look at the app ended with no result' }); assert.deepEqual(d.state(), before)
  const plain = async () => { fs.rmSync(path.join(wt, '.hq-look.json')); fs.writeFileSync(path.join(wt, '.hq-look.json'), JSON.stringify({ kind: 'skipped', why: 'its own words' }))
    return { code: 0, output: '', timedOut: false } }
  assert.deepEqual(await lookIn(wt, plan, { signal, run: plain }), { kind: 'skipped', why: 'HQ\'s look at the app ended with no result' }) // Bug 501
  const runner = async (_cwd: string, _cmd: string, o: { input?: string; onStdout?: (s: string) => void }) => {
    o.onStdout?.(lineOf(o.input!, 'look', 1, { kind: 'skipped', why: 'its own words' })); return { code: 0, output: '', timedOut: false }
  }
  assert.deepEqual(await lookIn(wt, plan, { signal, run: runner }), { kind: 'skipped', why: 'its own words' })
})

test('the rule has a check: the files that read what sandboxed code wrote use safefs.mjs, not fs.cpSync, readFileSync or a writable SQLite open', () => {
  const src = (f: string) => fs.readFileSync(path.join(import.meta.dirname, f), 'utf8')
  for (const f of ['scenario.ts', 'timeline.ts', 'uitester.ts', 'smoke.ts', 'tester.ts', 'firstmap.ts', 'testsetup.ts', 'recorder.mjs']) {
    assert.doesNotMatch(src(f), /\bcpSync\(|new DatabaseSync\(|readFileSync\((out|f|refs|file)\b|readFileSync\(path\.join\((out|r\.dir|dest|dir|to|browserOut)\b/, f)
  }
})
