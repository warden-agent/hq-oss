// Bug 543 end to end: Claude Code's own http hooks send an agent's token to whatever listens on HQ's hooks port. HQ's keeper (src/portkeeper.mjs) holds
// that port across the backend's restarts, so a program waiting for it while HQ is down never gets it; a hook sent meanwhile reaches nobody, as when
// nothing listened; and hooks reach HQ again once it is back, through the same keeper.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { startHq, waitFor, type Hq } from './harness.ts'
import { whoIsThere } from '../src/hqhello.mjs'
import { PORT_TAKEN_EXIT } from '../src/ports.ts'
import { AGENT_CONN_CAP } from '../src/conncap.mjs'

let hq: Hq
const others: Hq[] = []
before(async () => { hq = await startHq() })
after(async () => { for (const h of others) await h.stop().catch(() => {}); await hq?.stop() })

let n = 0
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
/** A project's TPM, started (its tmux session there and its token in its folder). */
async function tpm(h: Hq) {
  const name = `b543x${++n}`, repo = (await h.api('repos', { path: h.repo(name) })).json
  const f = (await h.api('features', { repoId: repo.id, title: name, request: `Build ${name}` })).json
  return waitFor('the TPM', async () => (await h.state()).agents.find((a: any) => a.id === f.tpm_agent_id && a.status === 'working'))
}
const hookEvents = async (h: Hq, a: any, kind: string) => ((await h.api(`events?agent=${a.id}&limit=500`)).json as any[]).filter((e) => e.kind === kind)
/** A program that keeps trying to listen on `port` (every few ms), as one waiting for HQ to restart would. `got()`: whether it ever did. */
function squatter(port: number) {
  let got = false, tries = 0, done = false
  const once = () => {
    if (done) return
    const s = net.createServer(); tries++
    s.once('error', () => { setImmediate(once) }); s.listen(port, '127.0.0.1', () => { got = true; s.close() })
  }
  once()
  return { got: () => got, tries: () => tries, stop: () => { done = true } }
}

test('Bug 543: while the backend is down its keeper holds the hooks port: a waiting program never gets it, a hook reaches nobody, then HQ has it back', async () => {
  const a = await tpm(hq), keeper = hq.keeperPid()
  await hq.hook(a.id, { hook_event_name: 'UserPromptSubmit', prompt: 'before the restart' })
  const sq = squatter(hq.ports.hooks)
  await hq.down()
  const tries = sq.tries(); await waitFor('the waiting program to try again with the backend down', () => sq.got() || sq.tries() > tries + 50)
  await assert.rejects(hq.hookOnce(a.id, { hook_event_name: 'Stop', last_assistant_message: 'while HQ is down' })) // dropped, as before: nothing got it
  const tokenFile = path.join(hq.hqHome, 'agents', a.id, 'token')
  assert.equal(await whoIsThere(`http://127.0.0.1:${hq.ports.hooks}/hooks`, 'hooks', tokenFile, 3000), 'away') // HQ's own scripts wait for HQ, as before
  await hq.up()
  sq.stop()
  assert.equal(sq.got(), false, `a program listened on the hooks port while HQ restarted (${sq.tries()} tries)`)
  assert.ok(keeper && alive(keeper), 'HQ started a keeper for its hooks port')
  assert.equal(hq.keeperPid(), keeper, 'the same keeper, across the restart')
  await hq.hook(a.id, { hook_event_name: 'Stop', last_assistant_message: 'after the restart' })
  await waitFor('the Stop after the restart, in the agent\'s events', async () =>
    (await hookEvents(hq, a, 'hook.Stop')).some((e) => String(e.payload).includes('after the restart')))
  assert.equal((await hookEvents(hq, a, 'hook.Stop')).some((e) => String(e.payload).includes('while HQ is down')), false)
})

test('Bug 543: a keeper that ends while HQ runs is started again at once, and hooks still reach HQ', async () => {
  const a = await tpm(hq), old = hq.keeperPid()!
  process.kill(old, 'SIGKILL')
  const now = await waitFor('a new keeper', () => { const p = hq.keeperPid(); return p && p !== old && alive(p) ? p : null }, 15_000)
  assert.ok(now)
  await hq.hook(a.id, { hook_event_name: 'UserPromptSubmit', prompt: 'after a new keeper' })
  await waitFor('the prompt in the agent\'s events', async () =>
    (await hookEvents(hq, a, 'hook.UserPromptSubmit')).some((e) => String(e.payload).includes('after a new keeper')))
})

test('Bug 543: a second backend on the same HQ stops at once and says this HQ is already running', async () => {
  const p = spawn(process.execPath, ['--experimental-strip-types', 'src/index.ts'], { cwd: path.resolve(import.meta.dirname, '..'), env: hq.env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''; p.stdout!.on('data', (d) => { out += d }); p.stderr!.on('data', (d) => { out += d })
  const code = await new Promise<number | null>((r) => p.once('exit', (c) => r(c)))
  assert.equal(code, PORT_TAKEN_EXIT, out); assert.match(out, /this HQ is already running/)
  assert.match(out, new RegExp(`port ${hq.ports.hooks} \\(agents' hooks, HQ_HOOKS_PORT\\) is in use by node \\(pid ${hq.keeperPid()}\\)`)) // its keeper, named
  assert.ok(alive(hq.keeperPid()!)) // and the running HQ's keeper is left as it was
  assert.equal((await hq.api('state')).status, 200)
})

test('Bug 543: the keeper ends by itself once the backend is gone and no agent is left; the next start makes a new one', async () => {
  const h = await startHq({ env: { HQ_KEEPER_CHECK_MS: '100' } }); others.push(h)
  const keeper = h.keeperPid()!; assert.ok(alive(keeper))
  await h.down()
  await waitFor('the keeper to end with no backend and no agent', () => !alive(keeper), 15_000)
  assert.equal(fs.existsSync(path.join(h.hqHome, 'hooks-keeper.json')), false)
  await h.up()
  const again = h.keeperPid(); assert.ok(again && again !== keeper && alive(again))
  // with an agent left, it stays; once the agent's session is gone it ends
  const a = await tpm(h)
  await h.down()
  h.tmux('kill-session', '-t', a.tmux_session)
  await waitFor('the keeper to end once the agent is gone', () => !alive(again!), 15_000)
  await h.up()
})

test('Bug 543: HQ_HOOKS_KEEPER=off: no keeper, the backend listens on the hooks port itself, and hooks work', async () => {
  const h = await startHq({ env: { HQ_HOOKS_KEEPER: 'off' } }); others.push(h)
  assert.equal(h.keeperPid(), null)
  const a = await tpm(h)
  await h.hook(a.id, { hook_event_name: 'UserPromptSubmit', prompt: 'keeper off' })
  await waitFor('the prompt in the agent\'s events', async () => (await hookEvents(h, a, 'hook.UserPromptSubmit')).some((e) => String(e.payload).includes('keeper off')))
  // Bug 590: the backend's own hooks server has the same cap
  const held = await flood(h.ports.hooks)
  try { assert.deepEqual(held.refused, [`503 ${HOOKS_WORDS}`]); assert.ok(held.taken.length > CAP - 32 && held.taken.length <= CAP, `${held.taken.length} taken`) } finally { held.release() }
  await h.hook(a.id, { hook_event_name: 'UserPromptSubmit', prompt: 'keeper off, after the flood' })
  await waitFor('the prompt after the flood', async () => (await hookEvents(h, a, 'hook.UserPromptSubmit')).some((e) => String(e.payload).includes('after the flood')))
})

// Bug 590: HQ's hooks port (its keeper, and the backend behind it) and its tools port hold at most AGENT_CONN_CAP connections at once
const CAP = AGENT_CONN_CAP
const HOOKS_WORDS = `HQ's hooks port refuses more than ${CAP} connections at once; this one was closed. Try again shortly.\n`
const TOOLS_WORDS = `HQ's tools port refuses more than ${CAP} connections at once; this one was closed. Try again shortly.\n`
type Idle = { c: net.Socket; said: () => string; closed: Promise<void> }
/** One raw connection to `port` that sends nothing, once it is made. */
const idleConn = (port: number) => new Promise<Idle>((resolve) => {
  const c = net.connect(port, '127.0.0.1'); let got = ''
  const closed = new Promise<void>((r) => c.once('close', () => r()))
  c.on('data', (d) => { got += d }); c.on('error', () => {}); c.once('connect', () => resolve({ c, said: () => got, closed }))
})
/** A status and words as a refusal says them ("503 HQ's …"). */
const refusal = (raw: string) => raw.replace(/^HTTP\/1\.1 (\d+)[^]*?\r\n\r\n/, '$1 ')
/** Idle connections to `port`, 32 at a time, until a request on a fresh one is refused (or CAP + 64 are open). The server takes and refuses
 *  connections in turn, so by the time that request's answer is back, each refusal before it has come. */
async function flood(port: number) {
  const all: Idle[] = []; let last = ''
  while (!last.startsWith('503') && all.length < CAP + 64) {
    all.push(...await Promise.all(Array.from({ length: 32 }, () => idleConn(port))))
    const r = await fetch(`http://127.0.0.1:${port}/hello?n=${'b590'.repeat(8)}`, { headers: { connection: 'close' } }).catch(() => null)
    last = r ? `${r.status} ${await r.text()}` : 'dropped'
  }
  const taken = all.filter((x) => !x.said())
  return { taken, refused: [...new Set([...all.filter((x) => x.said()).map((x) => refusal(x.said())), last])], release: () => { for (const t of all) t.c.destroy() } }
}

test('Bug 590: at a busy HQ\'s load nothing is dropped: 40 agents\' worth of waiting `next`s, hooks, hellos and tool calls, all answered', async () => {
  const a = await tpm(hq), b = await tpm(hq), tok = (x: any) => hq.agentToken(x.id)
  const send = (url: string, headers: Record<string, string>, body?: string) => new Promise<number>((resolve) => {
    const q = http.request(url, { method: body ? 'POST' : 'GET', agent: false, headers }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)) })
    q.on('error', () => resolve(-1)); q.end(body)
  })
  const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tickets', arguments: {} } })
  const hook = (ev: string) => JSON.stringify({ session_id: 'b590', hook_event_name: ev, tool_name: 'Read', tool_input: { file_path: 'x' }, tool_response: 'b590' })
  // Agent by agent (agents act on their own, not all in one instant): four waiting `next`s each, held all through (160 at once, against about one an
  // agent in real use), and its hooks, hellos and a tool call, answered while those wait
  const waiting: Promise<number>[] = [], quick: number[] = []
  for (let i = 0; i < 40; i++) {
    const x = i % 2 ? a : b
    for (let k = 0; k < 4; k++) waiting.push(send(`http://127.0.0.1:${hq.ports.hooks}/mod/next?wait=10000`, { 'x-hq-token': tok(x) }))
    quick.push(...await Promise.all([
      send(`http://127.0.0.1:${hq.ports.hooks}/hooks`, { 'x-hq-token': tok(x), 'content-type': 'application/json' }, hook('PreToolUse')),
      send(`http://127.0.0.1:${hq.ports.hooks}/hooks`, { 'x-hq-token': tok(x), 'content-type': 'application/json' }, hook('PostToolUse')),
      send(`http://127.0.0.1:${hq.ports.hooks}/hello?n=${'b590'.repeat(8)}`, {}), send(`http://127.0.0.1:${hq.ports.mcp}/hello?n=${'b590'.repeat(8)}`, {}),
      send(`http://127.0.0.1:${hq.ports.mcp}/mcp`, { authorization: `Bearer ${tok(x)}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, rpc)]))
  }
  const count = (codes: number[]) => JSON.stringify(codes.reduce((m: Record<number, number>, c) => ({ ...m, [c]: (m[c] ?? 0) + 1 }), {}))
  assert.deepEqual([...new Set(quick)], [200], count(quick))
  const held = await Promise.all(waiting); assert.deepEqual([...new Set(held)], [200], count(held))
})

test('Bug 590: a flood of idle connections fills each agents\' port to its cap and no further; the page, the other port and the agents go on; then all is as before',
  async () => {
    const a = await tpm(hq)
    const early = await idleConn(hq.ports.mcp) // the backend closes this one: it never sends a thing
    // The hooks port, through its keeper
    let held = await flood(hq.ports.hooks)
    try {
      assert.deepEqual(held.refused, [`503 ${HOOKS_WORDS}`]); assert.ok(held.taken.length > CAP - 32 && held.taken.length <= CAP, `${held.taken.length} taken`)
      assert.equal((await hq.api('state')).status, 200, 'the page still answers')
      assert.equal((await hq.mcp(a.id, 'list_tickets', {})).isError ?? false, false, 'the agent\'s tools still answer')
      const tokenFile = path.join(hq.hqHome, 'agents', a.id, 'token') // HQ's own scripts (hookwait, turnwait) take it as HQ away for now, and wait
      assert.equal(await whoIsThere(`http://127.0.0.1:${hq.ports.hooks}/hooks`, 'hooks', tokenFile, 3000), 'away')
    } finally { held.release() }
    await hq.hook(a.id, { hook_event_name: 'UserPromptSubmit', prompt: 'after the hooks flood' })
    await waitFor('the prompt after the flood', async () => (await hookEvents(hq, a, 'hook.UserPromptSubmit')).some((e) => String(e.payload).includes('after the hooks flood')))
    // The tools port
    held = await flood(hq.ports.mcp)
    try {
      assert.deepEqual(held.refused, [`503 ${TOOLS_WORDS}`]); assert.ok(held.taken.length > CAP - 32 && held.taken.length <= CAP, `${held.taken.length} taken`)
      assert.equal((await hq.api('state')).status, 200, 'the page still answers')
      await hq.hook(a.id, { hook_event_name: 'UserPromptSubmit', prompt: 'during the tools flood' })
      await waitFor('a hook during the tools flood', async () => (await hookEvents(hq, a, 'hook.UserPromptSubmit')).some((e) => String(e.payload).includes('during the tools flood')))
    } finally { held.release() }
    await waitFor('the agent\'s tools again', async () => ((await hq.mcp(a.id, 'list_tickets', {}).catch(() => ({ isError: true }))).isError ?? false) === false, 10_000)
    // The connection that sent nothing was closed by the backend after its 15 s, with a word
    const e = early
    await Promise.race([e.closed, new Promise((_r, no) => setTimeout(() => no(new Error('the idle connection was never closed')), 30_000))])
    assert.match(e.said(), /^HTTP\/1\.1 408 Request Timeout\r\n[^]*HQ closes a connection that sends nothing\.\n$/)
    // And across a restart the keeper hands the port to the new backend as before
    const keeper = hq.keeperPid(); await hq.restart(); assert.equal(hq.keeperPid(), keeper)
    await hq.hook(a.id, { hook_event_name: 'UserPromptSubmit', prompt: 'after the restart, b590' })
    await waitFor('the prompt after the restart', async () => (await hookEvents(hq, a, 'hook.UserPromptSubmit')).some((e) => String(e.payload).includes('after the restart, b590')))
  })
