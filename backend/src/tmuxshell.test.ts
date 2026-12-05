// Bug 538: a user's tmux.conf may set `default-shell` to a shell that isn't POSIX (csh, fish, nushell). HQ's sessions (agents, the preview, bin/start.mjs)
// run POSIX lines, so they must reach /bin/sh whatever that option says. On a tmux server of this test's own (tmux.ts names its socket), whose
// default-shell is a stand-in that runs nothing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import * as tmux from './tmux.ts'

const until = async (what: string, ok: () => boolean, ms = 10_000): Promise<void> => {
  for (const end = Date.now() + ms; !ok();) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 20)) }
}
test('Bug 538: HQ\'s sessions run their POSIX line in /bin/sh, and its hooks still fire, when tmux\'s default-shell is no POSIX shell', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/hq538t-')); delete process.env.TMUX; delete process.env.TMUX_PANE; process.env.TMUX_TMPDIR = dir
  try { await tmux.tmux('-V') } catch { fs.rmSync(dir, { recursive: true, force: true }); return t.skip('no tmux here') }
  const strict = path.join(dir, 'strictsh'), refused = path.join(dir, 'refused.log'), q = path.join(dir, "it's here")
  fs.writeFileSync(strict, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${refused}'\nexit 127\n`, { mode: 0o755 }); fs.mkdirSync(q)
  try {
    tmux.prepareSocket(); await tmux.tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'base', 'sleep 60')
    await tmux.tmux('set-option', '-g', 'default-shell', strict)
    // what HQ's calls did before: one word, handed to default-shell
    await tmux.tmux('new-session', '-d', '-s', 'old', 'echo hi', ';', 'set-option', '-t', 'old', 'remain-on-exit', 'on')
    await until('the stand-in shell to refuse the old call', () => fs.existsSync(refused))
    assert.equal(fs.readFileSync(refused, 'utf8'), '-c echo hi\n')
    // what HQ's sessions run: an export, a quote in a quoted path ('\''), 2>&1 and a pipe, as launch lines and bin/start.mjs's line hold them
    const out = path.join(q, 'out.txt').replaceAll("'", "'\\''")
    await tmux.newSession('b538', `B538_V='a b'; export B538_V; printf '%s\\n' "$B538_V" 2>&1 | tee -a '${out}'; echo HQ-AGENT-EXITED`, { cwd: dir })
    await until('the session\'s line to run', () => fs.existsSync(path.join(q, 'out.txt')) && fs.readFileSync(path.join(q, 'out.txt'), 'utf8') === 'a b\n')
    assert.equal(fs.readFileSync(refused, 'utf8'), '-c echo hi\n', 'nothing more went to default-shell')
    // a hook as setHook sets it (plain words, Bug 526) runs too: tmux runs hooks with /bin/sh
    const hooked = path.join(dir, 'hooked'); await tmux.setHook('b538', 'session-renamed', `touch ${hooked}`)
    await tmux.tmux('rename-session', '-t', 'b538', 'b538x'); await until('the hook', () => fs.existsSync(hooked))
  } finally { await tmux.tmux('kill-server').catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }) }
})
