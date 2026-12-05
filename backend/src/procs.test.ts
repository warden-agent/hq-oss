// Finding what still runs inside a folder (the Launch helper's leftover test servers) from lsof's listing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { boundTo, groupsUnder, inFolder, inTestCopy, killUnder, lineOf, listenersUnder, listenPorts, lstartMs, markedIn, pgidOf, pidsUnder, portHolder, portHolders, psEnv, sameGroup, stillThere,
  sweepMarked, whoAnswers, whose } from './procs.ts'

test('lstartMs (Bug 319): ps\'s date for a process, in UTC; anything else is no date', () => {
  const f = (s: string) => lstartMs(s.trim().split(/\s+/))
  assert.equal(f('Fri Nov  6 09:05:07 2026'), Date.UTC(2026, 10, 6, 9, 5, 7)); assert.equal(f('Thu Jan 1 00:00:00 1970'), 0)
  for (const bad of ['-', 'ven.  6 nov 09:05:07 2026', 'Fri Nov 6 09:05 2026', 'Fri Nov 6 09:05:07', 'Fri Nev 6 09:05:07 2026']) assert.ok(Number.isNaN(f(bad)), bad)
  // this machine's own ps (a Mac, Linux on CI), as HQ asks it: the date this process began, whatever language or time zone the user has
  const was = { LANG: process.env.LANG, LC_TIME: process.env.LC_TIME, TZ: process.env.TZ }
  Object.assign(process.env, { LANG: 'fr_FR.UTF-8', LC_TIME: 'fr_FR.UTF-8', TZ: 'Pacific/Chatham' }); let env: NodeJS.ProcessEnv
  try { env = psEnv() } finally { for (const [k, v] of Object.entries(was)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
  const said = execFileSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { env }).toString(), at = f(said)
  const began = Date.now() - process.uptime() * 1000 // node's own clock starts a little after the process did
  assert.ok(at <= began + 50 && at > began - 3000, `began ${began}, ps says ${said.trim()} = ${at}`)
})

test('pidsUnder: processes working in the folder or below it, each once; a sibling with the same prefix is not inside', () => {
  const listing = ['p10', 'fcwd', 'n/repo/.claude/worktrees/launch-1', 'p11', 'fcwd', 'n/repo/.claude/worktrees/launch-1/server',
    'p12', 'fcwd', 'n/repo/.claude/worktrees/launch-10', 'p13', 'fcwd', 'n/repo', 'p11', 'fcwd', 'n/repo/.claude/worktrees/launch-1/server'].join('\n')
  assert.deepEqual(pidsUnder(listing, '/repo/.claude/worktrees/launch-1'), [10, 11])
  assert.deepEqual(pidsUnder('', '/x'), [])
})

test('whose (Bug 42): a launch-* leftover is HQ\'s, the rest of the repo is the project, other repos by name, else the folder', () => {
  const repos = [{ id: 'r1', name: 'notes', path: '/u/me/code/notes' }, { id: 'r2', name: 'demo', path: '/u/me/code/demo' },
    { id: 'r3', name: 'inner', path: '/u/me/code/demo/inner' }]
  const w = (cwd: string | null) => whose(cwd, repos, 'r1', '/u/me')
  assert.deepEqual(w('/u/me/code/notes/.claude/worktrees/launch-abc/backend'), { kind: 'hq', name: 'an old Launch helper run of notes' })
  assert.deepEqual(w('/u/me/code/notes/.claude/worktrees/T-7'), { kind: 'project', name: 'notes/.claude/worktrees/T-7' })
  assert.deepEqual(w('/u/me/code/notes/backend'), { kind: 'project', name: 'notes/backend' })
  assert.deepEqual(w('/u/me/code/notes'), { kind: 'project', name: 'notes' })
  assert.deepEqual(w('/u/me/code/demo/src'), { kind: 'repo', name: 'demo' })
  assert.deepEqual(w('/u/me/code/demo/inner/x'), { kind: 'repo', name: 'inner' }) // the closest repo wins
  assert.deepEqual(w('/u/me/code/notes-old'), { kind: 'other', name: '~/code/notes-old' }) // same prefix, not inside
  assert.deepEqual(w('/tmp/srv'), { kind: 'other', name: '/tmp/srv' })
  assert.deepEqual(w(null), { kind: 'other', name: 'an unknown folder' })
})

test('whoAnswers (Bug 44): the app alone is shown; another listener beside it is a clash; another one alone is waited for, then shown', () => {
  const h = (pid: number, pgid: number | null) => ({ pid, pgid, cmd: 'node', cwd: null })
  assert.deepEqual(whoAnswers([h(5, 4), h(6, 4)], 4, 0), { kind: 'show' }) // a --reload server: watcher and worker
  assert.deepEqual(whoAnswers([], 4, 0), { kind: 'wait' }) // lsof sees nobody: Bug 410, the reply may have come from a program that has just gone
  assert.deepEqual(whoAnswers([], 4, 16_000), { kind: 'show' }) // a machine whose lsof can't see the app at all
  assert.deepEqual(whoAnswers([h(5, 4), h(9, 9)], 4, 0), { kind: 'clash', others: [h(9, 9)] })
  assert.deepEqual(whoAnswers([h(9, 9)], 4, 1000), { kind: 'wait' }) // the app may still be starting
  assert.deepEqual(whoAnswers([h(9, 9)], 4, 16_000), { kind: 'show' }) // a port Docker forwards
  assert.deepEqual(whoAnswers([h(9, null)], null, 0), { kind: 'wait' })
})

test('whoAnswers (Bug 410): HQ\'s own test copy of an app is never shown as the preview\'s page, however long it waits; beside the app it is a clash', () => {
  const copy = { pid: 9, pgid: 9, cmd: 'node', cwd: '/u/me/shop/.claude/worktrees/hq-test-T-02/backend' }, app = { pid: 5, pgid: 4, cmd: 'node', cwd: '/u/me/garden' }
  assert.deepEqual(whoAnswers([copy], 4, 0), { kind: 'wait' })
  assert.deepEqual(whoAnswers([copy], 4, 10 * 60_000), { kind: 'wait' })
  assert.deepEqual(whoAnswers([app, copy], 4, 0), { kind: 'clash', others: [copy] })
  assert.deepEqual(whoAnswers([app], 4, 0), { kind: 'show' })
  // what it must not catch: an engineer's worktree, the user's own folder named like one, a Launch helper's run
  for (const cwd of ['/u/me/shop/.claude/worktrees/T-02', '/u/me/hq-test-shop', '/u/me/shop/.claude/worktrees/launch-1/x', null]) {
    assert.equal(inTestCopy(cwd), false, String(cwd)); assert.deepEqual(whoAnswers([{ ...copy, cwd }], 4, 16_000), { kind: 'show' }, String(cwd))
  }
  assert.equal(inTestCopy('/u/me/shop/.claude/worktrees/hq-test-main'), true)
})

test('listenPorts (Bug 226): each process\'s listening ports, once each, on any address', () => {
  const listing = ['p20', 'f5', 'n127.0.0.1:3180', 'f6', 'n[::1]:3180', 'p21', 'f7', 'n*:4087', 'f8', 'nlocalhost:4088', 'p22', 'f9', 'nweird'].join('\n')
  assert.deepEqual([...listenPorts(listing)], [[20, [3180]], [21, [4087, 4088]]])
  assert.deepEqual([...listenPorts('')], [])
})

test('listenersUnder (Bug 226): a server working in the folder is found with its port; one elsewhere, or in a spared group, is not', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-listen-'))), other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-listen-')))
  const serve = (cwd: string) => {
    const k = spawn(process.execPath, ['-e', "const s = require('http').createServer(); s.listen(0, '127.0.0.1', () => console.log(s.address().port))"],
      { cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    return { k, port: new Promise<number>((resolve) => k.stdout!.once('data', (d) => resolve(Number(String(d).trim())))) }
  }
  const inside = serve(dir), outside = serve(other)
  t.after(() => { for (const x of [inside.k, outside.k]) { try { process.kill(-x.pid!, 'SIGKILL') } catch { /* gone */ } } })
  const port = await inside.port; await outside.port
  const found = await listenersUnder(dir)
  assert.deepEqual(found.map((l) => [l.pid, l.port]), [[inside.k.pid, port]])
  assert.deepEqual(await listenersUnder(dir, [(await pgidOf(inside.k.pid!))!]), []) // the helper's own group is spared
  assert.deepEqual(await listenersUnder(path.join(dir, 'nope')), [])
})

test('inFolder (Bug 576): a folder given through a linked folder above it matches by its real path too; a folder that is itself a link never names its target', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-576-'))), link = path.join(base, 'link'), wt = path.join(base, 'repo', 'wt')
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  fs.mkdirSync(wt, { recursive: true }); fs.symlinkSync(path.join(base, 'repo'), link); fs.mkdirSync(path.join(base, 'home'))
  const viaLink = inFolder(path.join(link, 'wt'))
  assert.ok(viaLink(wt) && viaLink(path.join(wt, 'src')) && viaLink(path.join(link, 'wt')), 'by its real path and as given')
  assert.ok(!viaLink(`${wt}2`) && !viaLink(path.join(base, 'repo')) && !viaLink(undefined), 'not a sibling with the same prefix, the folder above, or no folder')
  fs.symlinkSync(path.join(base, 'home'), path.join(base, 'repo', 'swapped')) // a checkout swapped for a link (Bug 509)
  assert.ok(!inFolder(path.join(base, 'repo', 'swapped'))(path.join(base, 'home')), 'where the link points is not the folder')
  assert.deepEqual(pidsUnder(`p7\nfcwd\nn${wt}\np8\nfcwd\nn${base}/home\n`, path.join(link, 'wt')), [7])
})

test('boundTo (Bug 357): a listener, a socket bound without listening, the near end of a connection from the port; not a client of the port', () => {
  const listing = ['p30', 'cnode-MainThread', 'f20', 'n*:7545', 'f21', 'n127.0.0.1:7545->127.0.0.1:50001', // a listener and a connection it took
    'p31', 'cPython', 'f3', 'n127.0.0.1:7545', // bound, not listening (lsof says CLOSED)
    'p32', 'cGoogle Chrome', 'f9', 'n127.0.0.1:50001->127.0.0.1:7545', // a browser on the app: it holds 50001, not 7545
    'p33', 'cPython', 'f4', 'n[::1]:7545', 'p34', 'ccurl', 'f5', 'n[::1]:7545->[::1]:443', // IPv6: bound; a connection made from the port
    'p35', 'cx', 'f6', 'n127.0.0.1:17545', 'f7', 'nprotocol: TCP', 'p36', 'cy', 'f8', 'n*:75450'].join('\n') // other ports; Linux's unplaced socket
  assert.deepEqual(boundTo(listing, 7545), [{ pid: 30, cmd: 'node' }, { pid: 31, cmd: 'Python' }, { pid: 33, cmd: 'Python' }, { pid: 34, cmd: 'curl' }])
  assert.deepEqual(boundTo(listing, 50001), [{ pid: 32, cmd: 'Google Chrome' }]) // the listener's end of that connection is on 7545
  assert.deepEqual(boundTo('', 7545), [])
})

/** A python3 holding a free port of its own: `listen` or only bound (Bug 357). Resolves to its pid and the port once it holds it. */
const python = (listen: boolean, t: { after: (f: () => void) => void }) => new Promise<{ pid: number; port: number }>((resolve, reject) => {
  const code = `import socket, sys, time\ns = socket.socket(); s.bind(('127.0.0.1', 0))\n${listen ? 's.listen()\n' : ''}print(s.getsockname()[1], flush=True); time.sleep(60)`
  const k = spawn('python3', ['-c', code], { stdio: ['ignore', 'pipe', 'ignore'] }); k.on('error', reject)
  t.after(() => { try { k.kill('SIGKILL') } catch { /* gone */ } })
  k.stdout!.once('data', (d) => resolve({ pid: k.pid!, port: Number(String(d).trim()) }))
})
const hasPython = (() => { try { execFileSync('python3', ['-c', '0'], { stdio: 'ignore' }); return true } catch { return false } })()

test('portHolders (Bug 357): a program bound to the port without listening is named; Bug 44\'s listening look still skips it', {
  skip: process.platform !== 'darwin' ? "Linux's lsof can't place a socket that is only bound" : !hasPython && 'no python3' }, async (t) => {
  const b = await python(false, t)
  const held = await portHolders(b.port)
  assert.deepEqual(held.map((h) => [h.pid, h.cwd]), [[b.pid, fs.realpathSync(process.cwd())]])
  assert.match(held[0]!.cmd, /^python/i)
  assert.match((await portHolder(b.port))!, new RegExp(`^python.* \\(pid ${b.pid}\\)$`, 'i'))
  assert.deepEqual(await portHolders(b.port, 'listening'), [])
})

test('portHolders: a listener is named both ways; a client connected to it is not a holder of its port', async (t) => {
  const kid = (code: string) => {
    const k = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] }); t.after(() => { try { k.kill('SIGKILL') } catch { /* gone */ } })
    return { k, said: new Promise<string>((resolve) => k.stdout!.once('data', (d) => resolve(String(d).trim()))) }
  }
  const l = kid("const s = require('net').createServer(); s.listen(0, '127.0.0.1', () => console.log(s.address().port))"), port = Number(await l.said)
  await kid(`require('net').connect(${port}, '127.0.0.1', () => console.log('on')); setTimeout(() => {}, 60000)`).said
  assert.deepEqual((await portHolders(port)).map((h) => h.pid), [l.k.pid]) // the listener's end of the connection it took is its own
  assert.deepEqual((await portHolders(port, 'listening')).map((h) => h.pid), [l.k.pid])
  assert.match((await portHolder(port))!, new RegExp(`\\(pid ${l.k.pid}\\)$`))
})

// Bug 537: killUnder stops only a process group that is wholly the folder's. Pid 1 is init; 50 is HQ; the folder is /w/launch-1.
const P = (pid: number, ppid: number, pgid: number, o: { uid?: number; tty?: string; stat?: string; start?: number } = {}) =>
  ({ pid, ppid, pgid, uid: o.uid ?? 501, tty: o.tty ?? '??', stat: o.stat ?? 'S', start: o.start ?? 1000 })
test('groupsUnder (Bug 537): a group wholly working in the folder, or started there, is stopped; one with anything else in it is left whole', () => {
  const W = '/w/launch-1', procs = [P(50, 1, 50),
    P(200, 1, 200), P(201, 200, 200), P(202, 201, 200), // an orphaned test server, its child elsewhere: started there, so the folder's
    P(300, 1, 300), P(301, 300, 300), P(302, 300, 300), // the user's editor: its language server works in the folder, the rest elsewhere
    P(400, 1, 400, { tty: 'ttys004' }), // the user's shell, cd'd into the folder (a terminal)
    P(410, 1, 410), P(411, 410, 410, { tty: 'ttys004' }), // started there, but a child with a terminal is in its group
    P(500, 1, 500, { uid: 502 }), // another user's
    P(600, 1, 600), P(610, 1, 610), P(620, 1, 620, { stat: 'Z' }), P(621, 1, 620)] // the folder's own spared group (the helper); one next door; a zombie
  const cwds = new Map([[200, W], [201, `${W}/server`], [202, '/elsewhere'], [300, '/Applications'], [301, `${W}/src`], [302, '/'], [400, W], [410, W], [411, W],
    [500, W], [600, W], [610, '/w/launch-10'], [620, W], [621, W]])
  assert.deepEqual(groupsUnder(procs, cwds, W, new Set([600]), 501), [200, 620])
  assert.deepEqual(groupsUnder(procs, cwds, W, new Set(), 501), [200, 600, 620])
  assert.deepEqual(groupsUnder(procs, new Map(), W, new Set(), 501), [])
})

test('lineOf, sameGroup, stillThere (Bug 537): a program\'s own line; a delayed signal only to the process or group HQ looked at', () => {
  const ps = [P(10, 1, 10), P(11, 10, 11), P(12, 11, 11), P(13, 12, 11), P(14, 11, 11), P(15, 14, 11), P(20, 1, 20)]
  assert.deepEqual([...lineOf(ps, [12])].sort((a, b) => a - b), [10, 11, 12, 13]) // what started it and what it started, not its sibling 14 or 15
  assert.deepEqual([...lineOf(ps, [12, 14])].sort((a, b) => a - b), [10, 11, 12, 13, 14, 15])
  const was = [P(30, 1, 30, { start: 1000 }), P(31, 30, 30, { start: 1000 })]
  assert.equal(sameGroup(30, was, [P(31, 1, 30, { start: 1000 })]), true) // its leader has gone, a member it had is still in it
  assert.equal(sameGroup(30, was, [P(30, 1, 30, { start: 5000 })]), false) // all gone: 30 is a new program's own group now
  assert.equal(sameGroup(30, was, []), false)
  assert.equal(stillThere(was[0]!, [P(30, 1, 30, { start: 1000 })]), true)
  assert.equal(stillThere(was[0]!, [P(30, 1, 30, { start: 5000 })]), false)
})

test('for real (Bug 537): killUnder stops the leftover server in the folder; the user\'s shell there, an editor whose child works there, and a folder next door are left', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-under-'))), dir = path.join(base, 'launch-1'), next = path.join(base, 'launch-10')
  fs.mkdirSync(dir); fs.mkdirSync(next)
  const tag = `537.${process.pid}`, groups: number[] = [], alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  t.after(() => { for (const g of groups) { try { process.kill(-g, 'SIGKILL') } catch { /* gone */ } } fs.rmSync(base, { recursive: true, force: true }) })
  const childOf = async (ppid: number) => {
    for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) {
      const f = execFileSync('ps', ['-axo', 'pid=,ppid='], { maxBuffer: 1 << 26 }).toString().split('\n').map((l) => l.trim().split(/\s+/).map(Number)).find((x) => x[1] === ppid)
      if (f) return f[0]!
    }
    throw new Error(`no child of ${ppid}`)
  }
  // HQ's leftover: a server its command put in the background, orphaned when the command's shell ended (a group of its own, no terminal)
  const cmd = spawn('sh', ['-c', `sleep ${tag}1 & echo $!`], { cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'ignore'] }); groups.push(cmd.pid!)
  const server = Number(await new Promise<string>((resolve) => cmd.stdout!.once('data', (d) => resolve(String(d).trim()))))
  // the user's editor: started elsewhere, in a group of its own, with a child (its language server) working in the folder, in the editor's group
  const editor = spawn(process.execPath, ['-e', `require('child_process').spawn('sleep', ['${tag}2'], { cwd: ${JSON.stringify(dir)}, stdio: 'ignore' }); setInterval(() => {}, 1e6)`],
    { cwd: base, detached: true, stdio: 'ignore' }); groups.push(editor.pid!)
  const server2 = await childOf(editor.pid!)
  // the user's own shell sitting in the folder, with a terminal; and a server in the folder next door
  const pty = (await import('node-pty')).default.spawn('sleep', [`${tag}3`], { cwd: dir, cols: 80, rows: 24 }); groups.push(pty.pid)
  t.after(() => { try { pty.kill('SIGKILL') } catch { /* gone */ } })
  const nextDoor = spawn('sleep', [`${tag}4`], { cwd: next, detached: true, stdio: 'ignore' }); groups.push(nextDoor.pid!)
  const shows = (pid: number) => { try { return execFileSync('ps', ['-o', 'tty=,command=', '-p', String(pid)]).toString().trim() } catch { return 'stopped' } }
  for (const end = Date.now() + 10_000; !/^(tty|pts\/)\S*\s+sleep /.test(shows(pty.pid));) {
    assert.ok(Date.now() < end, 'the shell never got its terminal'); await new Promise((r) => setTimeout(r, 20))
  }
  for (const pid of [server, server2, pty.pid, nextDoor.pid!]) assert.ok(alive(pid), `${pid} is up`)
  const hit = await killUnder(dir)
  assert.deepEqual(hit, [cmd.pid], `only the leftover's own group, not ${hit.filter((g) => g !== cmd.pid).map((g) => `${g} (${shows(g)})`).join(', ')}`)
  for (const end = Date.now() + 5000; alive(server) && Date.now() < end;) await new Promise((r) => setTimeout(r, 50))
  assert.ok(!alive(server), 'the leftover server stopped')
  assert.ok(alive(editor.pid!) && alive(server2), 'the editor and its child are left'); assert.ok(alive(pty.pid), 'the shell with a terminal is left')
  assert.ok(alive(nextDoor.pid!), 'the folder next door is not inside')
})

test('markedIn (Bug 547): the user\'s processes whose environment (or arguments) carry a run\'s mark; never another user\'s, HQ itself, or a mark of another shape', () => {
  const m = (b: number) => `HQRUN_MARK=${b}-0123456789abcdef`
  const listing = [`  10 501 node x.js PATH=/usr/bin ${m(7)} HOME=/h`, `11 501 /bin/sh -c sleep ${m(8)}`, `12 502 node y.js ${m(7)}`, `13 501 node z.js HQRUN_MARK=7-0123`,
    `14 501 node w.js XHQRUN_MARK=7-0123456789abcdef`, `15 501 node self.js ${m(7)}`, `16 501 node v.js ${m(7)}x`, 'garbage', ''].join('\n')
  assert.deepEqual(markedIn(listing, 501, () => true, 15), [10, 11])
  assert.deepEqual(markedIn(listing, 501, (b) => b === 8, 15), [11])
  assert.deepEqual(markedIn(listing, 501, (_b, mark) => mark === '7-0123456789abcdef', 15), [10])
})
test('sweepMarked (Bug 547): ends the marked processes of a backend that is gone, at start-up; this backend\'s only as it goes down', {
  skip: process.platform !== 'darwin' && 'macOS only (bubblewrap ends a run\'s processes with it on Linux)' }, async () => {
  const dead = spawn('true'); await once(dead, 'exit')
  const tag = `b547s-${process.pid}-${Date.now()}`, idle = 'setInterval(() => {}, 1000)'
  const start = (backend: number, name: string) => {
    const p = spawn(process.execPath, ['-e', idle, `${tag}-${name}`], { detached: true, stdio: 'ignore', env: { ...process.env, HQRUN_MARK: `${backend}-0123456789abcdef` } })
    return { p, exit: once(p, 'exit', { signal: AbortSignal.timeout(10_000) }).catch(() => null) } // the asserts after it say what didn't end
  }
  const gone = start(dead.pid!, 'gone'), ours = start(process.pid, 'ours')
  const live = (pid: number) => !/^Z/.test(execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim() || 'Z') // gone, or a zombie: ended
  try {
    assert.ok(sweepMarked() >= 1); await gone.exit
    assert.equal(gone.p.signalCode, 'SIGKILL', 'a dead backend\'s run\'s program'); assert.equal(live(ours.p.pid!), true, 'this backend\'s, at start-up')
    assert.ok(sweepMarked({ all: true }) >= 1); await ours.exit; assert.equal(ours.p.signalCode, 'SIGKILL', 'this backend\'s, as it goes down')
  } finally { for (const x of [gone, ours]) { try { x.p.kill('SIGKILL') } catch { /* gone */ } } }
})

test('for real (Bug 576): killUnder given a folder through a link (a project under /tmp on a Mac) stops what runs there; a folder that is a link is left alone', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-576-'))), link = path.join(base, 'link'), wt = path.join(base, 'repo', 'wt')
  fs.mkdirSync(wt, { recursive: true }); fs.mkdirSync(path.join(base, 'home')); fs.symlinkSync(path.join(base, 'repo'), link)
  fs.symlinkSync(path.join(base, 'home'), path.join(base, 'repo', 'swapped'))
  const tag = `576.${process.pid}`, groups: number[] = [], alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  t.after(() => { for (const g of groups) { try { process.kill(-g, 'SIGKILL') } catch { /* gone */ } } fs.rmSync(base, { recursive: true, force: true }) })
  const left = spawn('sleep', [`${tag}1`], { cwd: wt, detached: true, stdio: 'ignore' }); groups.push(left.pid!)
  const users = spawn('sleep', [`${tag}2`], { cwd: path.join(base, 'home'), detached: true, stdio: 'ignore' }); groups.push(users.pid!)
  const cwds = () => { try { return execFileSync('lsof', ['-a', '-d', 'cwd', '-p', `${left.pid},${users.pid}`, '-Fpn']).toString() } catch { return '' } }
  for (const end = Date.now() + 10_000; pidsUnder(cwds(), base).length < 2;) {
    assert.ok(Date.now() < end, 'lsof never showed both programs'); await new Promise((r) => setTimeout(r, 20))
  }
  assert.deepEqual(await killUnder(path.join(base, 'repo', 'swapped')), [], 'a folder swapped for a link: what it points to is not HQ\'s')
  assert.ok(alive(users.pid!))
  assert.deepEqual(await killUnder(path.join(link, 'wt')), [left.pid], 'the program in the folder, found though the path HQ gave goes through a link')
  for (const end = Date.now() + 5000; alive(left.pid!) && Date.now() < end;) await new Promise((r) => setTimeout(r, 50))
  assert.ok(!alive(left.pid!), 'it stopped'); assert.ok(alive(users.pid!), 'the program where the link points is left')
})
