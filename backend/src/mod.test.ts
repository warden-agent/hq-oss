// Bug 135: HQ's mod (plugin/hooks/register.js) asks for its next batch as soon as the last ask is dealt with, not at the next tick
// of its 1.5 s clock, and never in a loop. The real mod runs here against a stand-in for HQ's hooks server that answers each
// `next` when the test says so. The clock is the test's (e2e/modhost.ts): an ask that comes with no tick is the mod's own doing.
// Bug 510: the stand-in takes the token only in the X-HQ-Token header, and proves it is HQ (Bug 491's hello) with the key the mod finds beside
// the agent's folder, as HQ does.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { startMod, type ModHost, type ModState } from '../e2e/modhost.ts'
import { proofOf } from './hqhello.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-mod-')), KEY = 'ab'.repeat(32)
/** An agent's folder as HQ makes it: `<HQ home>/agents/<id>/token`, HQ's hello key at `<HQ home>/agents/hello-key` (`key`: false, none). */
function agentFolder(home: string, key = true): string {
  fs.mkdirSync(path.join(tmp, home, 'agents', 'eng-1'), { recursive: true })
  if (key) fs.writeFileSync(path.join(tmp, home, 'agents', 'hello-key'), KEY + '\n')
  const file = path.join(tmp, home, 'agents', 'eng-1', 'token'); fs.writeFileSync(file, 'tok-1\n'); return file
}
const tokenFile = agentFolder('hq')
const ends: (() => void)[] = []
after(() => { for (const f of ends) f(); fs.rmSync(tmp, { recursive: true, force: true }) })

const until = async <T>(what: string, fn: () => T | undefined | false, ms = 5000): Promise<T> => {
  const end = Date.now() + ms
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)) }
}
type Ask = { answer: (body: object, status?: number) => void; drop: () => void }
/** A stand-in for HQ's hooks server. Each `next` waits in `asks` until the test answers or drops it; the mod's events land in `events`.
 *  `seen`: every request but a hello, as `<url> <X-HQ-Token>`. With `impostor` on it answers hellos without HQ's key (a program on HQ's port), counted in `fooled`. */
async function hqStub() {
  const asks: Ask[] = [], events: any[] = [], seen: string[] = [], o = { impostor: false, fooled: 0 }
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c }); req.on('end', () => {
      const json = (b: object, status = 200): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)) }
      const n = /^\/hello\?n=([0-9a-f]+)$/.exec(req.url ?? '')?.[1]
      if (n) { if (o.impostor) o.fooled++; return json({ proof: proofOf(o.impostor ? 'cd'.repeat(32) : KEY, 'hooks', n) }) }
      seen.push(`${req.url} ${String(req.headers['x-hq-token'])}${o.impostor ? ' (to the impostor)' : ''}`)
      if (req.headers['x-hq-token'] !== 'tok-1') return json({ error: 'bad token' }, 403)
      if (req.url === '/mod/next?wait=15000') { asks.push({ answer: json, drop: () => req.socket.destroy() }); return }
      if (req.url === '/mod/event') { events.push(JSON.parse(body)); return json({ ok: true }) }
      json({}, 404)
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const close = (): void => { srv.closeAllConnections(); srv.close() }; ends.push(close)
  return { url: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`, events, seen, close, o,
    /** The mod's nth `next`, once it has arrived. */
    ask: (n: number): Promise<Ask> => until(`the mod's ask ${n}`, () => asks[n - 1]) }
}
async function modOn(url: string, submit: (text: string) => Promise<unknown> = async () => {}, file = tokenFile, state?: ModState | null): Promise<ModHost> {
  const mod = await startMod({ backend: url, agentId: 'eng-1', tokenFile: file, submit, state }); ends.push(mod.stop); return mod
}
/** Once the mod has dealt with `n` asks: how many it has sent. Anything it does about an answer, it does before this returns. */
async function asksAfter(mod: ModHost, n: number): Promise<number> {
  await until(`ask ${n} to end`, () => mod.ended() >= n); await new Promise((r) => setImmediate(r)); return mod.asks()
}

test('once a batch has gone in, the mod asks for the next one by itself', async () => {
  const hq = await hqStub(), prompts: string[] = []; let goesIn = (): void => {}
  const mod = await modOn(hq.url, (text) => new Promise<void>((r) => { prompts.push(text); goesIn = r }))
  mod.tick(); (await hq.ask(1)).answer({ batch: { id: 'B-1', text: 'First.' } })
  await until('the mod to say it got the batch', () => hq.events.some((e) => e.kind === 'batch_received' && e.id === 'B-1'))
  mod.tick(); assert.equal(mod.asks(), 1, 'no ask while the batch waits for the agent to be idle')
  goesIn() // the agent is idle: the prompt goes in. No tick from here on.
  ;(await hq.ask(2)).answer({ batch: { id: 'B-2', text: 'Second.', raw: true } })
  await until('the second prompt', () => prompts.length === 2)
  assert.deepEqual(prompts, ['HQ message batch B-1:\nFirst.', 'Second.'])
  assert.ok(hq.events.some((e) => e.kind === 'batch_submitted' && e.id === 'B-1'))
})

test('a wait that ends with nothing is followed by the next one at once', async () => {
  const hq = await hqStub(), mod = await modOn(hq.url)
  mod.tick(); (await hq.ask(1)).answer({}) // HQ held it for its 15 s and nothing came
  await hq.ask(2) // no tick
  assert.equal(mod.asks(), 2)
})

test('empty answers that come at once make no loop: one ask more, then the clock', async () => {
  const hq = await hqStub(), mod = await modOn(hq.url)
  mod.tick(); (await hq.ask(1)).answer({}); (await hq.ask(2)).answer({})
  assert.equal(await asksAfter(mod, 2), 2)
  mod.tick(); (await hq.ask(3)).answer({}); (await hq.ask(4)).answer({})
  assert.equal(await asksAfter(mod, 4), 4)
})

test('with HQ refusing, failing or cutting the line, the mod asks once per tick', async () => {
  const hq = await hqStub(), mod = await modOn(hq.url)
  mod.tick(); (await hq.ask(1)).answer({ error: 'bad token' }, 403)
  assert.equal(await asksAfter(mod, 1), 1)
  mod.tick(); (await hq.ask(2)).answer({ error: 'HQ error' }, 500)
  assert.equal(await asksAfter(mod, 2), 2)
  mod.tick(); (await hq.ask(3)).drop()
  assert.equal(await asksAfter(mod, 3), 3)
  mod.tick(); (await hq.ask(4)).answer({}); await hq.ask(5) // and a held wait that ends empty is followed up again
})

test('with HQ away, the mod tries once per tick, and sends nothing with its token', async () => {
  const hq = await hqStub(), mod = await modOn(hq.url)
  hq.close() // nothing listens on its port any more
  const tries = async (n: number): Promise<number> => { await until(`try ${n} to fail`, () => mod.unanswered() >= n); await new Promise((r) => setImmediate(r)); return mod.hellos() }
  const hellos = mod.hellos() // the session's start, sent while HQ was there
  mod.tick(); assert.equal(await tries(1), hellos + 1)
  mod.tick(); assert.equal(await tries(2), hellos + 2)
  assert.equal(mod.asks(), 0) // each try was a hello, which found no one: no `next` went out
})

test('Bug 510: the token goes only in the X-HQ-Token header, never in a URL, and only after the server proved it is HQ', async () => {
  const hq = await hqStub(), mod = await modOn(hq.url, async () => {})
  mod.tick(); (await hq.ask(1)).answer({ batch: { id: 'B-1', text: 'First.' } })
  await until('the batch to be in', () => hq.events.some((e) => e.kind === 'batch_submitted' && e.id === 'B-1'))
  await mod.fire('turn.start', { turnId: 't-1' }); (await hq.ask(2)).drop() // a request that fails is reported (poll_error)
  const err = await until('the poll error', () => hq.events.find((e) => e.kind === 'poll_error'))
  assert.match(err.error, /\/mod\/next\?wait=15000/); assert.doesNotMatch(err.error, /tok-1/) // Claude Code's error names the URL: it holds no token
  assert.ok(hq.seen.length >= 6, hq.seen.join('\n'))
  for (const r of hq.seen) { assert.match(r, /^\/mod\/(next\?wait=15000|event) tok-1$/); assert.doesNotMatch(r.split(' ')[0]!, /tok-1/) }
  assert.ok(mod.hellos() >= hq.seen.length, 'a hello before each request')
  assert.equal(hq.events[0].kind, 'session.start'); assert.equal(hq.events[0].checksHq, true)
})

test('Bug 510: a server that can\'t prove it is HQ gets no token; what the mod holds goes once HQ answers again', async () => {
  const hq = await hqStub(); hq.o.impostor = true
  const mod = await modOn(hq.url)
  mod.tick(); await mod.fire('turn.start', { turnId: 't-1' })
  await until('three hellos', () => mod.hellos() >= 3)
  hq.o.impostor = false // HQ is back on its port
  mod.tick(); await hq.ask(1)
  assert.ok(hq.events.some((e) => e.kind === 'turn.start' && e.turnId === 't-1'), 'the turn\'s start, kept and sent once HQ proved itself')
  assert.ok(!hq.seen.some((r) => r.includes('impostor')), hq.seen.join('\n')) // not the session's start, not the turn's, not an ask
  assert.ok(!hq.events.some((e) => e.kind === 'session.start')) // the session's start went nowhere: it isn't one the mod keeps
})

test('Bug 578: the start of a turn of the agent\'s own carries when it started, and keeps that time when it goes late; a helper\'s carries none', async () => {
  const hq = await hqStub(); hq.o.impostor = true // HQ away: the start is kept, to go once HQ is back
  const mod = await modOn(hq.url)
  mod.tick(); const from = Date.now(); await mod.fire('turn.start', { turnId: 't-1' }); const to = Date.now()
  await until('three hellos answered', () => hq.o.fooled >= 3) // the session's start, an ask, the turn's start: none proved to be HQ
  hq.o.impostor = false; mod.tick(); await hq.ask(1)
  const start = hq.events.find((e) => e.kind === 'turn.start' && e.turnId === 't-1')
  assert.ok(start.at >= from && start.at <= to, `${start.at} in ${from}..${to}`); assert.equal(start.late, true)
  await mod.fire('turn.start', { turnId: 't-2', agentId: 'helper-1' })
  const helper = await until('the helper\'s start', () => hq.events.find((e) => e.kind === 'turn.start' && e.turnId === 't-2'))
  assert.equal(helper.at, undefined)
})

/** Bug 581: the mod's own-turn reports kept for HQ, once none of them is on its way any more (each found HQ away). */
const keptTurns = (mod: ModHost, n: number): Promise<any[]> => until(`${n} kept reports`, () => {
  const v = (mod.state.get('hq/reports')?.value ?? []) as any[]; return v.length === n && v.every((x) => x.late) && v
})

test('Bug 581: a turn that ended normally while HQ was away is kept with its start when the next turn starts, for its reply; an Escape, an error or a dialog\'s end is not', async () => {
  const hq = await hqStub(), mod = await modOn(hq.url)
  hq.o.impostor = true // HQ away from here on (the session's start went to it)
  await mod.fire('turn.start', { turnId: 't-1' }); await mod.step({ turnId: 't-1' }, { toolUses: [] })
  await mod.fire('turn.complete', { turnId: 't-1', isAborted: false, reason: 'answer', answer: 'Answer one.', durationMs: 5 })
  const from = Date.now(); await mod.fire('turn.start', { turnId: 't-2' }); const to = Date.now()
  await mod.fire('turn.complete', { turnId: 't-2', isAborted: true, reason: 'aborted', answer: 'Half.', durationMs: 5 }) // Escape
  await mod.fire('turn.start', { turnId: 't-3' }); await mod.step({ turnId: 't-3' }, { toolUses: [{ name: 'Read' }] })
  await mod.fire('turn.complete', { turnId: 't-3', isAborted: false, reason: 'answer', answer: 'I will read it.', durationMs: 5 }) // No on its dialog
  await mod.fire('turn.start', { turnId: 't-4' })
  await mod.fire('turn.complete', { turnId: 't-4', isAborted: false, reason: 'error', answer: '', durationMs: 5 }) // an API error
  await mod.fire('turn.start', { turnId: 't-5' })
  await keptTurns(mod, 3)
  hq.o.impostor = false; mod.tick(); await hq.ask(1)
  const own = hq.events.filter((e) => e.late)
  assert.deepEqual(own.map((e) => [e.kind, e.turnId]), [['turn.start', 't-1'], ['turn.earlier_end', 't-1'], ['turn.start', 't-5']])
  assert.equal(own[0].over, true, 'its start is of a turn that has ended')
  assert.equal(own[1].answer, 'Answer one.'); assert.equal(own[1].atTool, false); assert.ok(own[1].nextAt >= from && own[1].nextAt <= to, 'when t-2 started')
  assert.deepEqual(mod.state.get('hq/reports')?.value, [], 'nothing left to send')
})

test('Bug 581: the mod keeps the last 20 earlier ends at most, and a normal end of the latest turn stays a turn.complete', async () => {
  const hq = await hqStub(), mod = await modOn(hq.url)
  hq.o.impostor = true
  for (let i = 1; i <= 25; i++) {
    await mod.fire('turn.start', { turnId: `t-${i}` })
    await mod.fire('turn.complete', { turnId: `t-${i}`, isAborted: false, reason: 'answer', answer: `Answer ${i}.`, durationMs: 5 })
  }
  await mod.fire('turn.start', { turnId: 't-26' })
  await mod.fire('turn.complete', { turnId: 't-26', isAborted: false, reason: 'answer', answer: 'Last.', durationMs: 5 })
  const kept = await keptTurns(mod, 42) // 20 earlier turns, each its start and end, then the latest's start and end
  assert.deepEqual(kept.filter((x) => x.kind === 'turn.earlier_end').map((x) => x.turnId), Array.from({ length: 20 }, (_, i) => `t-${i + 6}`))
  assert.deepEqual(kept.slice(-2).map((x) => [x.kind, x.turnId]), [['turn.start', 't-26'], ['turn.complete', 't-26']])
})

test('Bug 510: with no hello key beside its folder (a backend from before Bug 491) the mod asks as before, the token still in its header', async () => {
  const hq = await hqStub(), mod = await modOn(hq.url, async () => {}, agentFolder('old', false))
  mod.tick(); (await hq.ask(1)).answer({})
  assert.equal(mod.hellos(), 0); assert.ok(hq.seen.every((r) => r.endsWith(' tok-1') && !r.split(' ')[0]!.includes('tok-1')))
  assert.equal(hq.events[0].checksHq, false)
})

test("Bug 513: a key file that holds no key (empty after a full disk) proves nothing: no token goes out until it is HQ's key again", async () => {
  const hq = await hqStub(), file = agentFolder('b513', false), keyFile = path.join(tmp, 'b513', 'agents', 'hello-key')
  fs.writeFileSync(keyFile, '\n'); hq.o.impostor = true // whatever answers on the port
  const mod = await modOn(hq.url, async () => {}, file)
  mod.tick(); mod.tick(); await mod.fire('turn.start', { turnId: 't-1' })
  await new Promise((r) => setImmediate(r))
  assert.equal(hq.seen.length, 0, `nothing sent (not the session start, not an ask, not the turn): ${hq.seen.join(', ')}`)
  assert.equal(mod.hellos(), 0, 'not even a hello: there is no key to check with')
  fs.writeFileSync(keyFile, `${KEY}\n`); hq.o.impostor = false // HQ made its key again and is back
  mod.tick(); await hq.ask(1)
  assert.ok(hq.seen.every((r) => r.endsWith(' tok-1')) && mod.hellos() >= 1, 'once there is a key, after a proof')
})

test('a batch the prompt box refused waits for the clock', async () => {
  const hq = await hqStub(), mod = await modOn(hq.url, () => Promise.reject(new Error('boom')))
  mod.tick(); (await hq.ask(1)).answer({ batch: { id: 'B-1', text: 'First.' } })
  await until('the mod to say it failed', () => hq.events.some((e) => e.kind === 'batch_submit_failed' && e.id === 'B-1'))
  await new Promise((r) => setImmediate(r)); assert.equal(mod.asks(), 1) // HQ gives up after three tries: they must not all go in one second
  mod.tick(); await hq.ask(2)
})

test('Bug 526: only the hq mod may load after it: one with another name, an empty one or none is refused, and HQ hears of each', async () => {
  const hq = await hqStub(), mod = await modOn(hq.url)
  const passed = { name: 'hq', tier: 'local' } // what it must not catch: HQ's own, passed on as it came
  assert.deepEqual(await mod.fire('plugin.register', passed), passed)
  for (const e of [{ name: 'other' }, { name: '' }, {}, { name: null }]) {
    assert.match(String((await mod.fire('plugin.register', e) as { refuse?: string }).refuse), /only the hq mod/, JSON.stringify(e))
  }
  await until('HQ to hear of all five', () => hq.events.filter((e) => e.kind === 'plugin.register').length === 5)
  // the mod sends each without waiting for the last, so under load they may arrive in any order: what counts is that HQ hears every one
  const heard = hq.events.filter((e) => e.kind === 'plugin.register').map((e) => String(e.name)).sort()
  assert.deepEqual(heard, ['hq', 'other', 'null', 'null', 'null'].sort())
})

// Bug 566: a deploy that changes the mod makes Claude Code hot-reload it: the module starts over, and what the old copy kept in its variables
// is gone. The reports HQ never answered are kept in the session's $.state as well, and the new copy sends them, late, before its first ask.
test('Bug 566: a reloaded mod sends what the old copy could not, marked late, before its first ask; the old copy sends nothing more', async () => {
  const hq = await hqStub(); let goesIn = (): void => {}
  const old = await modOn(hq.url, () => new Promise<void>((r) => { goesIn = r }))
  old.tick(); (await hq.ask(1)).answer({ batch: { id: 'B-1', text: 'Kept.', handed: 111 } })
  await until('the old copy to say it got it', () => hq.events.some((e) => e.kind === 'batch_received'))
  hq.o.impostor = true // HQ is away (a deploy): what answers isn't HQ, so the old copy's reports go nowhere
  goesIn(); await until('the old copy to give up on its report', () => (old.state.get('hq/reports')?.value as any[])?.some((x) => x.late))
  await old.fire('turn.complete', { turnId: 'T-1', isAborted: false, reason: 'answer', answer: 'Done.', durationMs: 5 })
  await until('the end of the turn to be kept too', () => (old.state.get('hq/reports')?.value as any[])?.length === 2)
  const fresh = await modOn(hq.url, async () => {}, tokenFile, old.state); old.unload() // the new backend wrote the mod: reloaded
  hq.o.impostor = false; const before = hq.seen.length
  fresh.tick(); await hq.ask(2)
  const sent = hq.seen.slice(before).map((x) => x.split(' ')[0]); assert.deepEqual(sent, ['/mod/event', '/mod/event', '/mod/next?wait=15000'], 'the late reports, then the ask')
  const late = hq.events.filter((e) => e.late); assert.deepEqual(late.map((e) => [e.kind, e.id ?? e.turnId]), [['batch_submitted', 'B-1'], ['turn.complete', 'T-1']])
  assert.equal(late[0].handed, 111); assert.equal(late[0].interrupted, false) // the turn that ended after it went in wasn't an Escape (Bug 140)
  assert.deepEqual(fresh.state.get('hq/reports')?.value, [], 'nothing left to send')
  old.tick(); fresh.tick(); await new Promise((r) => setImmediate(r))
  assert.equal(hq.events.filter((e) => e.late).length, 2, 'each once')
})

test('Bug 566, what it must not catch: a mod with nothing unsent starts clean, and one on a Claude Code without $.state works as before', async () => {
  const hq = await hqStub(), state: ModState = new Map()
  const first = await modOn(hq.url, async () => {}, tokenFile, state)
  first.tick(); (await hq.ask(1)).answer({ batch: { id: 'B-2', text: 'Fine.' } })
  await until('the batch to go in', () => hq.events.some((e) => e.kind === 'batch_submitted' && e.id === 'B-2'))
  await until('nothing kept', () => (state.get('hq/reports')?.value as unknown[] | undefined)?.length === 0)
  first.unload(); const again = await modOn(hq.url, async () => {}, tokenFile, state); again.tick(); await hq.ask(2)
  assert.equal(hq.events.filter((e) => e.late).length, 0)
  // no $.state (a Claude Code before it): a report HQ didn't answer is still sent again by the same copy, as Bug 140 has it
  const hq2 = await hqStub(); let goesIn = (): void => {}
  const plain = await modOn(hq2.url, () => new Promise<void>((r) => { goesIn = r }), tokenFile, null)
  plain.tick(); (await hq2.ask(1)).answer({ batch: { id: 'B-3', text: 'Plain.' } })
  await until('it to say it got it', () => hq2.events.some((e) => e.kind === 'batch_received'))
  const h = plain.hellos(); hq2.o.impostor = true; goesIn()
  await until('its report and the ask after it to find no HQ', () => plain.hellos() === h + 2); await new Promise((r) => setImmediate(r)); hq2.o.impostor = false
  plain.tick(); await hq2.ask(2)
  assert.deepEqual(hq2.events.filter((e) => e.late).map((e) => [e.kind, e.id]), [['batch_submitted', 'B-3']])
})

test('Bug 566: the mod spells every noun of $ out in a call, as Claude Code requires of a module it loads', () => {
  // 2.1.322 refused the whole module for `$.state ? … : …` ("$.state is used as a value (a noun of $ bound, passed or read)"), and then no
  // message reached the agent through it. The stand-in above can't see that, so the source is held to the rule here: `$.<noun>.<method>(`.
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../../plugin/hooks/register.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'])\/\/.*$/gm, '$1') // its comments name $.state and $.prompt.submit in words
  const uses = [...src.matchAll(/\$\.[A-Za-z_]+[^]{0,40}/g)].map((m) => m[0])
  assert.ok(uses.length > 10)
  assert.deepEqual(uses.filter((u) => !/^\$\.[A-Za-z_]+\.[A-Za-z_]+\(/.test(u)), [])
  assert.ok(uses.some((u) => u.startsWith('$.state.set(')) && uses.some((u) => u.startsWith('$.state.get(')))
})
