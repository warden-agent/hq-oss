// Bug 519: HQ's agents trust their folder for their own session only (Claude Code's CLAUDE_CODE_SANDBOXED, in launch.sh), and HQ writes no trust record
// into the user's ~/.claude.json, so the user's own `claude` in their project still asks before it loads that project's hooks and MCP servers.
// Real SQLite in a temp HQ_HOME and HOME; agents launched by the real launchAgent with a stand-in tmux and Claude Code on PATH (nothing real is called).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b519-')))
process.env.HQ_HOME = path.join(root, 'hq'); process.env.HQ_AGENT_TMP = path.join(root, 'a-')
const home = path.join(root, 'home'); process.env.HOME = home; fs.mkdirSync(home)
const bin = path.join(root, 'bin'); fs.mkdirSync(bin)
fs.writeFileSync(path.join(bin, 'tmux'), '#!/bin/sh\n[ "$1" = -S ] || exit 9\nshift 2\n[ "$1" = display-message ] && echo 0\nexit 0\n', { mode: 0o755 })
fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "2.1.322 (Claude Code)"\n', { mode: 0o755 })
process.env.PATH = `${bin}:${process.env.PATH}`; process.env.HQ_CLAUDE_BIN = path.join(bin, 'claude')
const { migrate } = await import('./db.ts'); migrate()
const { agentDir, launchAgent, SESSION_TRUST, stopAgent } = await import('./agents.ts')
after(() => fs.rmSync(root, { recursive: true, force: true }))

const CFG = path.join(home, '.claude.json')
const repo = path.join(root, 'proj'); fs.mkdirSync(path.join(repo, '.git'), { recursive: true }) // a project's root: what HQ used to trust
const ws = path.join(root, 'hq', 'workspaces', 'r1'); fs.mkdirSync(ws, { recursive: true })
const launches = [
  { role: 'engineer' as const, cwd: repo, worktreeName: 'B519-1' },
  { role: 'launcher' as const, cwd: repo, worktreeName: 'launch-b519' },
  { role: 'tpm' as const, cwd: ws, addDirs: [repo] },
]
async function launchAll(): Promise<string[]> {
  const ids: string[] = []
  for (const l of launches) {
    const a = await launchAgent({ ...l, model: 'sonnet', displayName: `b519 ${l.role}`, launchPrompt: 'hi' }); ids.push(a.id)
    await stopAgent(a.id)
  }
  return ids
}

test('every agent starts trusted for its own session, and the user\'s ~/.claude.json is left exactly as it was', async () => {
  const text = JSON.stringify({ userID: 'u', projects: { '/elsewhere': { hasTrustDialogAccepted: true } } })
  fs.writeFileSync(CFG, text, { mode: 0o600 }); fs.utimesSync(CFG, 1000, 1000)
  for (const id of await launchAll()) {
    const script = fs.readFileSync(path.join(agentDir(id), 'launch.sh'), 'utf8')
    assert.match(script, /^export CLAUDE_CODE_SANDBOXED='1'$/m, id)
    assert.match(script, /\|CLAUDE_CODE_SANDBOXED\|/, `${id}: kept through the clean start (Bug 494)`)
  }
  assert.equal(fs.readFileSync(CFG, 'utf8'), text); assert.equal(fs.statSync(CFG).mtimeMs, 1000 * 1000)
  assert.equal(fs.existsSync(`${CFG}.lock`), false); assert.equal(fs.existsSync(path.join(home, '.claude', 'backups')), false)
})

test('a missing or broken ~/.claude.json stops no launch and is never made or mended by HQ', async () => {
  fs.rmSync(CFG, { force: true })
  await launchAll(); assert.equal(fs.existsSync(CFG), false)
  fs.writeFileSync(CFG, '{ not json') // the launch used to fail here ("can't read ~/.claude.json")
  await launchAll(); assert.equal(fs.readFileSync(CFG, 'utf8'), '{ not json')
})

test('the session trust is that one switch and nothing more', () => {
  assert.deepEqual(SESSION_TRUST, { CLAUDE_CODE_SANDBOXED: '1' })
})
