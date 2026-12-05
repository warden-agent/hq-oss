// Bug 574: every agent HQ starts gets only HQ's own MCP server (`--strict-mcp-config` with its mcp.json). Without that flag, Claude Code 2.1.322 fetches the
// user's claude.ai connector list from mcp-proxy.anthropic.com at start (real runs, connections logged through a local proxy); with it, it never connects
// there. Real SQLite in a temp HQ_HOME and HOME; agents launched by the real launchAgent with a stand-in tmux, and each launch.sh run by bash with a
// stand-in Claude Code that writes down the words it was started with (nothing real is called). The one-off calls (checker.ts `call`): checker.test.ts.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b574-')))
process.env.HQ_HOME = path.join(root, 'hq'); process.env.HQ_AGENT_TMP = path.join(root, 'a-')
const home = path.join(root, 'home'); process.env.HOME = home; fs.mkdirSync(home)
const bin = path.join(root, 'bin'); fs.mkdirSync(bin)
fs.writeFileSync(path.join(bin, 'tmux'), '#!/bin/sh\n[ "$1" = -S ] || exit 9\nshift 2\n[ "$1" = display-message ] && echo 0\nexit 0\n', { mode: 0o755 })
// --version for HQ's version check; anything else: its words, one per NUL, in bin/argv (env -i in launch.sh leaves it no variable of ours)
fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n[ "$1" = --version ] && { echo "2.1.322 (Claude Code)"; exit 0; }\n'
  + 'for a in "$@"; do printf \'%s\\0\' "$a"; done > "$(dirname "$0")/argv"\n', { mode: 0o755 })
process.env.PATH = `${bin}:${process.env.PATH}`; process.env.HQ_CLAUDE_BIN = path.join(bin, 'claude')
const { migrate } = await import('./db.ts'); migrate()
const { agentDir, launchAgent, stopAgent } = await import('./agents.ts')
after(() => fs.rmSync(root, { recursive: true, force: true }))

const repo = path.join(root, 'proj'); fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
const ws = path.join(root, 'hq', 'workspaces', 'r1'); fs.mkdirSync(ws, { recursive: true })
/** The words Claude Code is started with when the agent's launch.sh runs, as bash runs it in the agent's terminal. */
function startedWith(agentId: string): string[] {
  fs.rmSync(path.join(bin, 'argv'), { force: true })
  execFileSync('/bin/bash', [path.join(agentDir(agentId), 'launch.sh')], { stdio: 'ignore', timeout: 10_000 })
  return fs.readFileSync(path.join(bin, 'argv'), 'utf8').split('\0').slice(0, -1)
}

for (const l of [
  { role: 'tpm' as const, cwd: ws, addDirs: [repo] },
  { role: 'architect' as const, cwd: ws },
  { role: 'engineer' as const, cwd: repo, worktreeName: 'B574-1' },
  { role: 'engineer' as const, cwd: repo, worktreeName: 'B574-2', permissionMode: 'acceptEdits' as const },
  { role: 'launcher' as const, cwd: repo, worktreeName: 'launch-b574' },
]) {
  test(`the ${l.role}${l.permissionMode ? ` (${l.permissionMode})` : ''} starts with only HQ's own MCP server: no user's, project's or claude.ai's`, async () => {
    const a = await launchAgent({ ...l, model: 'sonnet', displayName: `b574 ${l.role}`, launchPrompt: 'hi' })
    try {
      const args = startedWith(a.id), at = args.indexOf('--mcp-config')
      assert.ok(args.includes('--strict-mcp-config'), args.join(' '))
      assert.equal(args.filter((x) => x === '--mcp-config').length, 1)
      assert.equal(args[at + 1], path.join(agentDir(a.id), 'mcp.json'))
      assert.match(args[at + 2] ?? '', /^--/, '--mcp-config takes every word up to the next flag: only HQ\'s file')
      const mcp = JSON.parse(fs.readFileSync(args[at + 1]!, 'utf8'))
      assert.deepEqual(Object.keys(mcp.mcpServers), ['hq'])
      assert.ok(args.includes('--plugin-dir'), 'what the flag must not take away: HQ\'s mod still loads')
    } finally { await stopAgent(a.id) }
  })
}
