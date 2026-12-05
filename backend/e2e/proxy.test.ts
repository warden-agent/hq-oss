// Bug 557: behind a company proxy (HTTP_PROXY and friends in the user's shell, no NO_PROXY for this machine), what calls HQ at 127.0.0.1 must not go
// to the proxy, which can't reach this machine: an agent's SessionStart hook, tmux's attach hook. The proxy stays the agents' way to everything else.
// The proxy here is a listener of the test's own that refuses every request and keeps what it was asked for.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { startHq, waitFor, type Hq } from './harness.ts'

const asked: string[] = []
const proxy = http.createServer((req, res) => { asked.push(`${req.method} ${req.url}`); res.writeHead(502).end() })
proxy.on('connect', (req, sock) => { asked.push(`CONNECT ${req.url}`); sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n') })
let hq: Hq, at = ''
const PROXY_NAMES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']
before(async () => {
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r)); at = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
  hq = await startHq({ env: { ...Object.fromEntries(PROXY_NAMES.map((n) => [n, at])), NO_PROXY: undefined, no_proxy: undefined } })
})
after(async () => { await hq?.stop(); proxy.close() })

test('Bug 557: behind a proxy, an agent still reaches HQ, its NO_PROXY names this machine, and the proxy stays for the rest', async () => {
  const repo = (await hq.api('repos', { path: hq.repo('b557x') })).json, a = (await hq.api(`repos/${repo.id}/message`, { body: 'hello' })).json.agent
  // its SessionStart hook (curl, run by Claude Code with the agent's environment) reached HQ
  await waitFor('the TPM to start', async () => (await hq.state()).agents.find((x: any) => x.id === a.id && x.status === 'working'), 20_000)
  // what the agent's commands and hook scripts get: launch.sh's environment
  const out = path.join(hq.root, 'b557-env.json')
  await hq.spawn(a.id, `${JSON.stringify(process.execPath)} -e 'require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env))'`)
  const env = await waitFor('the agent\'s environment', () => { try { return JSON.parse(fs.readFileSync(out, 'utf8')) } catch { return null } })
  for (const n of ['NO_PROXY', 'no_proxy']) assert.equal(env[n], '127.0.0.1,localhost,::1,[::1]', n)
  for (const n of PROXY_NAMES) assert.equal(env[n], at, `${n}: the proxy stays for the outside`)
  // tmux's attach hook, run with the proxy and no NO_PROXY at all (the user's own tmux server's environment), reaches HQ too
  const line = /run-shell "([^"]+)"/.exec(hq.tmux('show-hooks', '-t', `hq-${a.id}`, 'client-attached'))?.[1]
  assert.ok(line, 'the attach hook is set')
  const shell = { PATH: process.env.PATH ?? '/usr/bin:/bin', ...Object.fromEntries(PROXY_NAMES.map((n) => [n, at])) }
  execFileSync('/bin/sh', ['-c', line], { env: shell, stdio: 'ignore' })
  await waitFor('tmux.attached', async () => (await hq.api('events?limit=500')).json.find((e: any) => e.kind === 'tmux.attached' && e.agent_id === a.id))
  assert.deepEqual(asked.filter((x) => /127\.0\.0\.1|localhost|::1/.test(x)), [], 'nothing for this machine went to the proxy')
  await hq.api(`agents/${a.id}/stop`, {})
})
