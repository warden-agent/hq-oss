// Bug 548: a Linux install step reaches the internet only through HQ's proxy (runproxy.ts), offered in the sandbox by netbridge.mjs. The proxy refuses
// this machine's own addresses (HQ's ports are there), by any spelling or any name that resolves there; what must still pass: any other address, by
// CONNECT and by plain http, and the command's own exit code.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { reachable, runProxy, target, thisMachine, type Lookup } from './runproxy.ts'

const tmp = fs.mkdtempSync(path.join(process.env.HQ_SHORT_TMPDIR ?? os.tmpdir(), 'b548-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
const BRIDGE = path.join(import.meta.dirname, 'netbridge.mjs')
/** An address of this machine that isn't loopback (the LAN's), standing in for a package server elsewhere; none on a machine with no network. */
const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && !a.internal && a.family === 'IPv4')?.address
const noLan = { skip: lan ? false : 'this machine has no address but loopback' }
const names: Record<string, string[]> = { localhost: ['127.0.0.1', '::1'], 'pkg.test': lan ? [lan] : [], 'me.test': ['127.0.0.1'], 'both.test': [lan ?? '192.0.2.1', '127.0.0.1'] }
const fake: Lookup = async (h) => names[h] ?? []
const listen = (s: net.Server, host: string): Promise<number> => new Promise((r) => s.listen(0, host, () => r((s.address() as net.AddressInfo).port)))

test('thisMachine: loopback and "any", in every spelling; nothing else', () => {
  for (const ip of ['127.0.0.1', '127.9.9.9', '0.0.0.0', '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', 'not an address']) assert.equal(thisMachine(ip), true, ip)
  for (const ip of ['8.8.8.8', '10.0.0.5', '192.168.1.2', '2001:db8::1', '::ffff:8.8.8.8']) assert.equal(thisMachine(ip), false, ip)
})
test('target: host:port of a CONNECT, or null', () => {
  assert.deepEqual(target('registry.npmjs.org:443'), { host: 'registry.npmjs.org', port: 443 }); assert.deepEqual(target('[::1]:80'), { host: '[::1]', port: 80 })
  for (const s of ['x:0', 'x:70000', 'x', 'a b:1', '', undefined, 'http://x:1', 'x:1/y']) assert.equal(target(s), null, String(s))
})
test('reachable: a name or address of this machine is refused, by any of the addresses a name has; one that doesn\'t resolve says so', async () => {
  for (const h of ['127.0.0.1', '[::1]', '0.0.0.0', 'me.test', 'both.test']) assert.equal((await reachable(h, fake) as { status: number }).status, 403, h)
  for (const h of ['localhost', '127.1', '2130706433']) assert.equal((await reachable(h) as { status: number }).status, 403, `${h}, by the system's lookup`)
  assert.equal((await reachable('nowhere.test', fake) as { status: number }).status, 502)
  assert.deepEqual(await reachable('8.8.8.8', fake), { ip: '8.8.8.8' }); assert.deepEqual(await reachable('[2001:db8::1]', fake), { ip: '2001:db8::1' })
})

/** Sends `head` to the proxy at `sock` and gives back what it answered (all of it, until it closes or `until` is in it). */
const ask = (sock: string, head: string, until?: string): Promise<string> => new Promise((resolve) => {
  let out = ''; const c = net.connect(sock, () => c.write(head))
  c.on('data', (b) => { out += b; if (until && out.includes(until)) { c.destroy(); resolve(out) } }); c.on('close', () => resolve(out)); c.on('error', () => resolve(out))
})
test('runProxy: HQ\'s port on 127.0.0.1 is refused by CONNECT and plain http, and never sees a connection',
  async () => {
    let hqSaw = 0; const hq = net.createServer((c) => { hqSaw++; c.end('HQ') }), hqPort = await listen(hq, '127.0.0.1')
    const p = runProxy(path.join(tmp, 'p1.sock'), fake)
    try {
      for (const h of [`127.0.0.1:${hqPort}`, `localhost:${hqPort}`, `[::1]:${hqPort}`, `me.test:${hqPort}`, `both.test:${hqPort}`]) {
        assert.match(await ask(p.sock, `CONNECT ${h} HTTP/1.1\r\nHost: ${h}\r\n\r\n`), /^HTTP\/1\.1 403 .*this computer/s, h)
      }
      assert.match(await ask(p.sock, `GET http://127.0.0.1:${hqPort}/ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`, 'this computer'), /^HTTP\/1\.1 403/)
      assert.match(await ask(p.sock, 'CONNECT nowhere HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 400/)
      assert.equal(hqSaw, 0)
    } finally { hq.close(); await p.close() }
    assert.equal(fs.existsSync(p.sock), false, 'its socket goes with it')
  })
test('runProxy: what must still pass: a server elsewhere (another address of this network), by CONNECT, by plain http, and close ends a tunnel', noLan,
  async () => {
    const srv = net.createServer((c) => c.on('data', (b) => {
      if (String(b).startsWith('GET ')) c.end('HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\npackage'); else c.write(`echo:${b}`)
    })), port = await listen(srv, lan!)
    const p = runProxy(path.join(tmp, 'p2.sock'), fake)
    try {
      assert.match(await ask(p.sock, `CONNECT pkg.test:${port} HTTP/1.1\r\nHost: pkg.test:${port}\r\n\r\nhello`, 'echo:hello'), /^HTTP\/1\.1 200 .*\r\n\r\necho:hello$/s)
      assert.match(await ask(p.sock, `GET http://pkg.test:${port}/b548.tgz HTTP/1.1\r\nHost: pkg.test:${port}\r\nProxy-Connection: keep-alive\r\n\r\n`), /^HTTP\/1\.1 200.*package$/s)
      // an open tunnel ends with the proxy (the install's run is over)
      const c = net.connect(p.sock); let got = ''
      await new Promise<void>((r) => { c.on('data', (b) => { got += b; if (got.includes('echo:x')) r() }); c.write(`CONNECT pkg.test:${port} HTTP/1.1\r\n\r\nx`) })
      const closed = new Promise<void>((r) => c.on('close', () => r())); await p.close(); await closed
    } finally { srv.close(); await p.close() }
  })

/** Runs netbridge.mjs with the proxy at `sock` and `cmd` (sh), and gives back what it printed and its exit code. */
const bridge = (sock: string, cmd: string): Promise<{ out: string; code: number | null }> => new Promise((resolve) => {
  const b = spawn(process.execPath, [BRIDGE, sock, '/bin/sh', '-c', cmd], { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } })
  let out = ''; b.stdout.on('data', (d) => { out += d }); b.stderr.on('data', (d) => { out += d }); b.on('close', (code) => resolve({ out: out.trim(), code }))
})
test('netbridge: the command gets the proxy in the variables package tools read (its own 127.0.0.1 left out), and its exit code', async () => {
  const p = runProxy(path.join(tmp, 'p3.sock'), fake)
  try {
    const r = await bridge(p.sock, 'echo "$HTTPS_PROXY $http_proxy $npm_config_https_proxy $YARN_HTTPS_PROXY $NO_PROXY $NODE_USE_ENV_PROXY"; exit 7')
    assert.match(r.out, /^(http:\/\/127\.0\.0\.1:\d+) \1 \1 \1 localhost,127\.0\.0\.1,::1 1$/); assert.equal(r.code, 7)
    assert.equal((await bridge(p.sock, 'kill -TERM $$')).code, 128 + os.constants.signals.SIGTERM)
  } finally { await p.close() }
})
test('netbridge: through it a tool reaches a server elsewhere and is refused this machine\'s', noLan, async () => {
  const srv = net.createServer((c) => c.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok')), port = await listen(srv, lan!)
  const p = runProxy(path.join(tmp, 'p4.sock'), fake)
  // Node's own http with NODE_USE_ENV_PROXY on the Node that has it; by hand otherwise (a tool that reads HTTP_PROXY)
  const get = (url: string) => `node -e "const u=new URL(process.env.http_proxy);require('http').get({host:u.hostname,port:u.port,path:'${url}'},`
    + `(r)=>{let b='';r.on('data',(d)=>b+=d);r.on('end',()=>console.log(r.statusCode+' '+b.trim().slice(0,40)))})"`
  try {
    const r = await bridge(p.sock, `${get(`http://pkg.test:${port}/`)} && ${get(`http://127.0.0.1:${port}/`)}`)
    assert.match(r.out, /^200 ok\n403 127\.0\.0\.1 is this computer/)
  } finally { srv.close(); await p.close() }
})
