// Bug 199: a test run (scripts/own-tmp.mjs) gets a tmux folder of its own, so a tmux call in a test that names no socket never
// reaches the user's live server, and the server the run started there is stopped when the run ends. The child here only starts a
// server by an explicit -S inside the folder it was given, so even without the fix nothing reaches the default server.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const OWN_TMP = path.resolve(import.meta.dirname, '../../scripts/own-tmp.mjs')
/** tmux on the server at `sock`, named in the call (a bare one reaches the user's own server). */
const tmuxAt = (sock: string, ...args: string[]): string => execFileSync('tmux', ['-S', sock, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
const hasTmux = (() => { try { tmuxAt('/nonexistent/hq-owntmp', '-V'); return true } catch { return false } })()

test('Bug 199: a run gets its own TMUX_TMPDIR (and no TMUX), and the tmux server it starts there is gone when it ends', () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-owntmp-')), 'env.json')
  const child = `
    const fs = require('node:fs'), { execFileSync } = require('node:child_process'), e = process.env, uid = process.getuid()
    const sock = e.TMUX_TMPDIR && e.TMUX_TMPDIR.startsWith(e.HQ_SHORT_TMPDIR) ? e.TMUX_TMPDIR + '/tmux-' + uid + '/default' : null
    if (sock && ${hasTmux}) { fs.mkdirSync(e.TMUX_TMPDIR + '/tmux-' + uid, { recursive: true, mode: 0o700 })
      execFileSync('tmux', ['-S', sock, 'new-session', '-d', '-s', 'owntmp', 'sleep 120']) }
    const pid = sock && ${hasTmux} ? Number(execFileSync('tmux', ['-S', sock, 'display', '-p', '#{pid}'], { encoding: 'utf8' })) : 0
    fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ tmuxTmpdir: e.TMUX_TMPDIR ?? null, short: e.HQ_SHORT_TMPDIR, tmux: e.TMUX ?? null, pane: e.TMUX_PANE ?? null, sock, pid }))`
  execFileSync(process.execPath, [OWN_TMP, process.execPath, '-e', child], { env: { ...process.env, TMUX: '/private/tmp/tmux-0/default,1,0', TMUX_PANE: '%1' }, stdio: 'ignore' })
  const got = JSON.parse(fs.readFileSync(out, 'utf8')); fs.rmSync(path.dirname(out), { recursive: true, force: true })
  assert.ok(!hasTmux || got.pid > 0, "a tmux server ran there"); assert.equal(got.tmuxTmpdir, got.short, "the run's short folder")
  assert.equal(got.tmux, null); assert.equal(got.pane, null) // inside tmux these would win over TMUX_TMPDIR
  assert.equal(fs.existsSync(got.short), false, 'the folder is gone')
  const alive = () => { try { process.kill(got.pid, 0); return true } catch { return false } }
  for (const end = Date.now() + 3000; got.pid && alive() && Date.now() < end;) execFileSync('sleep', ['0.1'])
  if (got.pid) assert.equal(alive(), false, "the run's tmux server is stopped")
})

test('Bug 526: the sweep stops a dead run\'s own tmux server, never one reached through a link in its folder or another folder of that name', { skip: hasTmux ? false : 'no tmux' }, () => {
  const uid = process.getuid?.() ?? 0, root = fs.mkdtempSync(path.join(process.env.HQ_SHORT_TMPDIR || '/tmp', 'b526-'))
  const dead = execFileSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).trim() // a pid no run has any more
  /** A live tmux server whose socket is `<dir>/tmux-<uid>/default`; its pid. */
  const serve = (dir: string): number => {
    fs.mkdirSync(path.join(dir, `tmux-${uid}`), { recursive: true, mode: 0o700 }); const sock = path.join(dir, `tmux-${uid}`, 'default')
    tmuxAt(sock, 'new-session', '-d', '-s', 'b526', 'sleep 120'); return Number(tmuxAt(sock, 'display', '-p', '#{pid}'))
  }
  const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  const own = path.join(root, `hqt-${dead}-own`), ownPid = serve(own) // what it must not stop doing
  const v1 = path.join(root, 'victim1'), v1Pid = serve(v1); fs.symlinkSync(v1, path.join(root, `hqt-${dead}-link`)) // the run's folder is a link
  const v2 = path.join(root, 'victim2'), v2Pid = serve(v2), inner = path.join(root, `hqt-${dead}-inner`) // its tmux folder is a link
  fs.mkdirSync(inner); fs.symlinkSync(path.join(v2, `tmux-${uid}`), path.join(inner, `tmux-${uid}`))
  const v3 = path.join(root, 'victim3'), v3Pid = serve(v3), nested = path.join(root, `hqt-${dead}-nested`) // a test HQ's folder in it is a link
  fs.mkdirSync(nested); fs.symlinkSync(v3, path.join(nested, 'hq-1'))
  const victims = [[v1, v1Pid], [v2, v2Pid], [v3, v3Pid]] as const
  try {
    execFileSync(process.execPath, [OWN_TMP, process.execPath, '-e', ''], { env: { ...process.env, TMPDIR: root }, stdio: 'ignore' })
    for (const end = Date.now() + 3000; alive(ownPid) && Date.now() < end;) execFileSync('sleep', ['0.1'])
    assert.equal(alive(ownPid), false, "a dead run's own server is stopped"); assert.equal(fs.existsSync(own), false)
    for (const [v, pid] of victims) { assert.equal(alive(pid), true, `${v}: its server runs`); assert.ok(fs.existsSync(path.join(v, `tmux-${uid}`, 'default')), v) }
    assert.ok(fs.lstatSync(path.join(root, `hqt-${dead}-link`)).isSymbolicLink(), 'the link of that name stays')
  } finally {
    for (const [v] of victims) try { tmuxAt(path.join(v, `tmux-${uid}`, 'default'), 'kill-server') } catch { /* gone */ }
    fs.rmSync(root, { recursive: true, force: true })
  }
})
