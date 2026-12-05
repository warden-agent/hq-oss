// Bug 543 end to end: Claude Code's own http hooks send an agent's token to whatever listens on HQ's hooks port. HQ's keeper (src/portkeeper.mjs) holds
// that port across the backend's restarts, so a program waiting for it while HQ is down never gets it; a hook sent meanwhile reaches nobody, as when
// nothing listened; and hooks reach HQ again once it is back, through the same keeper.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { startHq, waitFor, type Hq } from './harness.ts'
import { whoIsThere } from '../src/hqhello.mjs'
import { PORT_TAKEN_EXIT } from '../src/ports.ts'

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
})
