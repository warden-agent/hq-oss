// Bug 541: HQ writes a recording's files itself, from the lines the recorder told it on its script's signed channel (recsink.ts). Plain files in a temp folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { recordingSink } from './recsink.ts'
import { stateHash } from './safefs.mjs'

const fresh = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b541-sink-'))
const line = (f: string, e: number, s: number, file = 'api', text = `{"i":${s}}`, snap?: object) => ({ f, e, s, file, line: text, ...(snap ? { snap } : {}) })
const read = (f: string): string[] => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) } catch { return [] } }

test('Bug 541: each line goes to its folder\'s file once, in the order it came; the recording is whole only when every line it said it had came', () => {
  const base = fresh(), a = path.join(base, 'a'), sink = recordingSink((tag) => tag === 's-01' ? a : null)
  sink.take(line('s-01', 1, 1, 'actions', '{"phase":"start"}')); sink.take(line('s-01', 1, 2)); sink.take(line('s-01', 1, 2, 'api', '{"said":"again"}'))
  sink.take(line('s-01', 1, 4, 'server', '1\tapp\tError: boom\nnext')); sink.take(line('', 1, 1)); sink.take(line('s-02', 1, 1))
  assert.deepEqual(read(path.join(a, 'api.jsonl')), ['{"i":2}'], 'a line said again is written once'); assert.deepEqual(read(path.join(a, 'actions.jsonl')), ['{"phase":"start"}'])
  assert.deepEqual(read(path.join(a, 'server.log')), ['1\tapp\tError: boom next'], 'one line stays one line')
  assert.deepEqual(fs.readdirSync(base), ['a'], 'a folder HQ keeps nothing of gets nothing')
  assert.equal(sink.complete('s-01', { e: 1, lines: 4 }), false, 'line 3 never came'); assert.equal(sink.complete('s-01', { e: 1, lines: 2 }), true)
  sink.take(line('s-01', 1, 3)); assert.equal(sink.complete('s-01', { e: 1, lines: 4 }), true)
  for (const said of [{ e: 2, lines: 4 }, { e: 1 }, { e: 1, lines: -1 }, null, 'x']) assert.equal(sink.complete('s-01', said), false, JSON.stringify(said))
  assert.equal(sink.complete('s-02', { e: 1, lines: 0 }), false, 'a folder HQ never wrote is never whole')
  // A new era (the scenario started again) begins the folder afresh; a line of an older one is passed over
  sink.take(line('s-01', 2, 1)); sink.take(line('s-01', 1, 5))
  assert.deepEqual(read(path.join(a, 'api.jsonl')), ['{"i":1}']); assert.deepEqual(read(path.join(a, 'actions.jsonl')), []); assert.equal(sink.complete('s-01', { e: 2, lines: 1 }), true)
  sink.close(); sink.take(line('s-01', 2, 2)); assert.deepEqual(read(path.join(a, 'api.jsonl')), ['{"i":1}', '{"i":2}'], 'a line after close opens the file again'); sink.close()
})

test('Bug 541: anything that isn\'t a line of a recording is passed over: a folder name that leads out, a file HQ doesn\'t write, a bad number, no text', () => {
  const base = fresh(), made: string[] = [], sink = recordingSink((tag) => { made.push(tag); return path.join(base, tag || 'top') })
  for (const v of [line('../x', 1, 1), line('a/b', 1, 1), line('x'.repeat(65), 1, 1), line('ok', 1, 1, 'timeline'), line('ok', 1, 1, 'constructor'), line('ok', 1, 0), line('ok', -1, 1),
    line('ok', 1.5, 1), { ...line('ok', 1, 1), line: 7 }, { ...line('ok', 1, 1), line: 'x'.repeat((1 << 20) + 1) }, null, 'HQ', [1]]) sink.take(v)
  assert.deepEqual(made, []); assert.deepEqual(fs.readdirSync(base), [])
  sink.take(line('', 1, 1)); assert.deepEqual(read(path.join(base, 'top', 'api.jsonl')), ['{"i":1}'], 'must not catch: the top folder, \'\''); sink.close()
})

test('Bug 541: a file name in HQ\'s folder that is a link is never written through, and the recording isn\'t whole', () => {
  const base = fresh(), a = path.join(base, 'a'), dummy = path.join(base, 'dummy.txt'); fs.writeFileSync(dummy, 'dummy\n')
  const sink = recordingSink(() => a)
  sink.take(line('s-01', 1, 1, 'actions', '{"x":1}')); fs.symlinkSync(dummy, path.join(a, 'api.jsonl'))
  sink.take(line('s-01', 1, 2)); assert.equal(fs.readFileSync(dummy, 'utf8'), 'dummy\n'); assert.equal(sink.complete('s-01', { e: 1, lines: 2 }), false); sink.close()
})

test('Bug 541: a snapshot HQ copied counts only with the hash the recorder told for it; one changed afterwards, or missing, doesn\'t', () => {
  const base = fresh(), a = path.join(base, 'a'), sink = recordingSink(() => a), snap = (n: number) => path.join(a, 'snapshots', String(n).padStart(4, '0'))
  for (const n of [0, 1]) { fs.mkdirSync(path.join(snap(n), 'data'), { recursive: true }); fs.writeFileSync(path.join(snap(n), 'data', 'items.json'), `[${n}]`) }
  sink.take(line('s', 1, 1, 'snaps', '{"n":0}', { n: 0, hash: stateHash(['data'], snap(0)) })); sink.take(line('s', 1, 2, 'snaps', '{"n":1}', { n: 1, hash: stateHash(['data'], snap(1)) }))
  sink.take(line('s', 1, 3, 'snaps', '{"n":2,"changed":false}'))
  assert.equal(sink.snapshotsHold('s', a, ['data']), true, 'must not catch: copies as they were taken')
  fs.writeFileSync(path.join(snap(1), 'data', 'items.json'), '[1,1]'); assert.equal(sink.snapshotsHold('s', a, ['data']), false)
  fs.writeFileSync(path.join(snap(1), 'data', 'items.json'), '[1]'); fs.rmSync(snap(0), { recursive: true }); assert.equal(sink.snapshotsHold('s', a, ['data']), false)
  assert.equal(sink.snapshotsHold('other', a, ['data']), false); sink.close()
})
