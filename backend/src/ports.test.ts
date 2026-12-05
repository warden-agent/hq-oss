// Bug 118: HQ stops at start-up when one of its ports is taken, and says which port and who holds it. Bug 434: or is one browsers refuse.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import http from 'node:http'
import { alsoOnV6, cantListen, othersMessage, othersOnPorts, refusedMessage, refusedPorts, takenMessage, takenPorts, watchOtherAddresses } from './ports.ts'

const listen = (port: number, host: string): Promise<net.Server> => new Promise((resolve, reject) => {
  const s = net.createServer(); s.once('error', reject); s.listen(port, host, () => resolve(s))
})
const close = (s: net.Server) => new Promise((r) => s.close(r))
const portOf = (s: net.Server) => (s.address() as net.AddressInfo).port

test('takenPorts: a port another program listens on is taken; once it is gone the port is free, and checking leaves it free', { timeout: 10_000 }, async () => {
  const other = await listen(0, '127.0.0.1'), held = portOf(other)
  try {
    assert.deepEqual(await takenPorts({ ui: held, hooks: held, mcp: held }), ['ui', 'hooks', 'mcp'].map((name) => ({ name, port: held, code: 'EADDRINUSE' })))
  } finally { await close(other) }
  assert.equal(await cantListen(held), null, 'once the other program is gone')
  const again = await listen(held, '127.0.0.1'); await close(again) // the check closed its own listener
})

test('takenMessage: names each port, what it is for, its variable and its holder; says so when lsof could not tell', () => {
  const m = takenMessage([{ name: 'mcp', port: 4782, code: 'EADDRINUSE', holder: 'python3.1 (pid 55557)' }])
  assert.match(m, /^HQ can't start: one of its ports is not free\.\n  port 4782 \(agents' tools \(MCP\), HQ_MCP_PORT\) is in use by python3\.1 \(pid 55557\)\n/)
  assert.match(m, /If that is another HQ backend, this HQ is already running\./)
  const two = takenMessage([{ name: 'ui', port: 4780, code: 'EADDRINUSE', holder: null }, { name: 'hooks', port: 80, code: 'EACCES', holder: null }])
  assert.match(two, /^HQ can't start: its ports are not free\./)
  assert.match(two, /port 4780 \(the page and its API, HQ_UI_PORT\) is in use by another program \(lsof could not say which\)/)
  assert.match(two, /port 80 \(agents' hooks, HQ_HOOKS_PORT\) can't be used: EACCES/)
})

test('Bug 434: refusedPorts finds each of HQ\'s ports browsers and fetch refuse, and none of the usual ones', () => {
  assert.deepEqual(refusedPorts({ ui: 4780, hooks: 4781, mcp: 4782 }), [], 'the defaults')
  assert.deepEqual(refusedPorts({ ui: 8080, hooks: 5999, mcp: 6001 }), [], 'next to a refused one')
  assert.deepEqual(refusedPorts({ ui: 6000, hooks: 4781, mcp: 4782 }), [{ name: 'ui', port: 6000 }])
  assert.deepEqual(refusedPorts({ ui: 4780, hooks: 6665, mcp: 10080 }), [{ name: 'hooks', port: 6665 }, { name: 'mcp', port: 10080 }])
})

test('Bug 434: refusedMessage names each port, what it is for and its variable, and what to do', () => {
  const m = refusedMessage([{ name: 'ui', port: 6000 }])
  assert.match(m, /^HQ can't start: web browsers and fetch refuse to connect to one of its ports\.\n  port 6000 \(the page and its API, HQ_UI_PORT\)\n/)
  assert.match(m, /^Start HQ with that variable set to another port, or unset to use the default\.$/m)
  const two = refusedMessage([{ name: 'hooks', port: 6665 }, { name: 'mcp', port: 5060 }])
  assert.match(two, /refuse to connect to some of its ports\.\n  port 6665 \(agents' hooks, HQ_HOOKS_PORT\)\n  port 5060 \(agents' tools \(MCP\), HQ_MCP_PORT\)\n/)
  assert.match(two, /^Start HQ with those variables set/m)
})

/** Whether this machine has IPv6 loopback (some Linux containers don't: then nothing can listen on ::1 or ::, and those checks have nothing to find). */
const v6 = await cantListen(0, '::1') === null

test('Bug 491: a program on HQ\'s port on ::1, on all IPv4 addresses or on all addresses is a taken port too, named with its address', { timeout: 10_000 }, async (t) => {
  for (const host of ['::1', '0.0.0.0', '::']) {
    if (host !== '0.0.0.0' && !v6) { t.diagnostic(`no IPv6 here: ${host} skipped`); continue }
    const other = await listen(0, host), held = portOf(other)
    try {
      const taken = await takenPorts({ ui: held, hooks: held, mcp: held })
      // On Linux a program on all addresses keeps 127.0.0.1 off as well, so the port is taken there already and named as before
      const named = process.platform === 'darwin' || host === '::1' ? host : undefined
      assert.deepEqual(taken, ['ui', 'hooks', 'mcp'].map((name) => ({ name, port: held, code: 'EADDRINUSE', ...(named ? { host } : {}) })), host)
    } finally { await close(other) }
    assert.deepEqual(await takenPorts({ ui: held, hooks: held, mcp: held }), [], `${host}: free once it is gone`)
  }
})

test('Bug 491: the message names the address in words and says why HQ won\'t start beside it; a port taken on 127.0.0.1 reads as before', () => {
  const m = takenMessage([{ name: 'hooks', port: 4781, code: 'EADDRINUSE', host: '0.0.0.0', holder: 'python3 (pid 7)' },
    { name: 'ui', port: 4780, code: 'EADDRINUSE', host: '::1', holder: null }])
  assert.match(m, /^ {2}port 4781 \(agents' hooks, HQ_HOOKS_PORT\) is in use on all IPv4 addresses \(0\.0\.0\.0\) by python3 \(pid 7\)$/m)
  assert.match(m, /^ {2}port 4780 \(the page and its API, HQ_UI_PORT\) is in use on ::1 \(localhost on IPv6\) by another program \(lsof could not say which\)$/m)
  assert.match(m, /gets what is sent to HQ while\nHQ is down \(agents' tokens and the page's login among it\)/)
  const plain = takenMessage([{ name: 'mcp', port: 4782, code: 'EADDRINUSE', holder: 'node (pid 1)' }])
  assert.match(plain, /^ {2}port 4782 \(agents' tools \(MCP\), HQ_MCP_PORT\) is in use by node \(pid 1\)$/m); assert.doesNotMatch(plain, /HQ itself listens/)
})

test('Bug 491: HQ\'s server answers on ::1 too, requests and WebSocket upgrades alike', { timeout: 10_000 }, async (t) => {
  if (!v6) return t.skip('no IPv6 here')
  const srv = http.createServer((req, res) => { res.end(`hello ${req.headers.host}`) })
  srv.on('upgrade', (_req, sock) => { sock.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\nup') })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r())); const port = (srv.address() as net.AddressInfo).port
  const twin = alsoOnV6(srv, port); await new Promise((r) => twin.once('listening', r))
  try {
    assert.equal(await (await fetch(`http://[::1]:${port}/`)).text(), `hello [::1]:${port}`)
    assert.equal(await cantListen(port, '::1'), 'EADDRINUSE', 'no other program can take ::1 now')
    const up = await new Promise<string>((resolve) => {
      const c = net.connect(port, '::1', () => c.write(`GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n`)); let d = ''
      c.on('data', (x) => { d += x }); c.on('end', () => resolve(d)); c.on('error', (e) => resolve(String(e)))
    })
    assert.match(up, /^HTTP\/1\.1 101[^]*up$/)
  } finally { twin.close(); srv.close() }
})

test('Bug 491: on a Mac a program that starts listening on HQ\'s port on all addresses while HQ runs is found; HQ\'s own listeners are not', { timeout: 10_000 }, async (t) => {
  if (process.platform !== 'darwin') return t.skip('a Mac only: on Linux HQ\'s 127.0.0.1 keeps others off all addresses')
  const hq = await listen(0, '127.0.0.1'), port = portOf(hq), hq6 = v6 ? await listen(port, '::1') : null, ports = { ui: port, hooks: port, mcp: port }
  try {
    assert.deepEqual(await othersOnPorts(ports), [], 'HQ alone')
    for (const host of v6 ? ['0.0.0.0', '::'] : ['0.0.0.0']) {
      const other = await listen(port, host)
      try { assert.deepEqual((await othersOnPorts(ports)).map((x) => [x.name, x.host]), [['ui', host], ['hooks', host], ['mcp', host]], host) } finally { await close(other) }
    }
    assert.deepEqual(await othersOnPorts(ports), [], 'gone again')
    assert.deepEqual(await othersOnPorts(ports, 'linux'), [], 'not looked for on Linux')
  } finally { if (hq6) await close(hq6); await close(hq) }
  assert.equal(othersMessage([{ name: 'hooks', port: 4781, code: 'EADDRINUSE', host: '::', holder: 'python3 (pid 9)' }]), "Another program listens on HQ's port: "
    + 'python3 (pid 9) on port 4781, on all addresses (::). While HQ runs it gets nothing, but while HQ is down (a restart) it would get what is sent to HQ, '
    + "agents' tokens among it. Stop that program before HQ next restarts; HQ won't start while it is there.")
  const three = othersMessage([{ name: 'ui', port: 4780, code: 'EADDRINUSE', host: '0.0.0.0', holder: 'node (pid 2)' },
    { name: 'hooks', port: 4781, code: 'EADDRINUSE', host: '0.0.0.0', holder: 'node (pid 2)' }, { name: 'mcp', port: 4782, code: 'EADDRINUSE', host: '::', holder: null }])
  assert.match(three, /^Another program listens on HQ's ports: node \(pid 2\) on ports 4780, 4781, on all IPv4 addresses \(0\.0\.0\.0\); /)
  assert.match(three, /; a program lsof could not name on port 4782, on all addresses \(::\)\. While HQ runs/)
})

test('Bug 491: the watch says so once when such a program comes (not again every look while it stays), and once when it has gone', { timeout: 20_000 }, async (t) => {
  if (process.platform !== 'darwin') return t.skip('a Mac only, as othersOnPorts')
  const hq = await listen(0, '127.0.0.1'), port = portOf(hq), said: string[] = []; let gone = 0
  const w = watchOtherAddresses((m) => said.push(m), () => { gone++ }, 50, { ui: port, hooks: port, mcp: port })
  const until = async (what: string, ok: () => boolean) => { for (let i = 0; !ok(); i++) { assert.ok(i < 200, what); await new Promise((r) => setTimeout(r, 25)) } }
  let other: net.Server | null = null
  try {
    await until('the first look', () => gone > 0); assert.deepEqual(said, [], 'nothing there')
    other = await listen(port, '0.0.0.0')
    await until('the notice', () => said.length > 0); const looks = gone, then = w.looks()
    await until('five more looks while the program stays', () => w.looks() >= then + 5) // none may say it again
    // the program here is this test's own process, which the watch leaves out as HQ's own: so lsof names nobody
    assert.equal(said.length, 1); assert.match(said[0]!, new RegExp(`program lsof could not name on ports ${port}, ${port}, ${port}, on all IPv4 addresses`))
    assert.equal(gone, looks, 'not gone meanwhile')
    await close(other); other = null; await until('gone', () => gone > looks)
  } finally { w.stop(); if (other) await close(other); await close(hq) }
})
