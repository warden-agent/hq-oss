// Engineer settings: PyPI is reachable, every package cache (npm, Go, cargo, uv, pip) sits in a writable folder outside home, and uv
// never downloads a Python (that needs github.com, which stays blocked). Other roles get no sandbox.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-roles-'))
fs.mkdirSync(path.join(tmp, 'real-hq')); fs.symlinkSync(path.join(tmp, 'real-hq'), path.join(tmp, 'hq')) // a Mac's /tmp is a link, and so can ~/.hq be
process.env.HQ_HOME = path.join(tmp, 'hq'); process.env.HQ_ENGINEER_CACHE = path.join(tmp, 'cache')
const { migrate } = await import('./db.ts')
migrate()
const { buildSettings, toolReads, rustReads, checkoutReads, usesPnpm, pnpmLockDirs, ownLoopback, goReads, goTelemetryDir, goEnv } = await import('./roles.ts')
const { blockPorts } = await import('./slotports.ts'); const { slotEnv } = await import('./slots.ts')
const config = await import('./config.ts'); const { ENGINEER_CACHE } = config
const { projectCache } = await import('./cachedirs.ts')
/** Bug 517: the project's own cache folder (a call with no project: one of the agent folder's own), and what an engineer on a Mac may read of the caches */
const own = (repoPath?: string): string => projectCache(repoPath ?? tmp), ownReads = (repoPath?: string): string[] => process.platform === 'darwin' ? [own(repoPath)] : []

test('engineers\' package caches (npm, Go, Python) sit outside home, in the project\'s own folder; PyPI is reachable, github.com stays blocked', () => {
  const repo = path.join(tmp, 'b517proj'); fs.mkdirSync(repo, { recursive: true })
  const s = buildSettings('engineer', 'tok', { agentDir: tmp, repoPath: repo }) as any, C = own(repo)
  const domains: string[] = s.sandbox.network.allowedDomains
  for (const d of ['pypi.org', 'files.pythonhosted.org', 'registry.npmjs.org']) assert.ok(domains.includes(d), d)
  assert.ok(!domains.some((d) => d.includes('github')))
  assert.equal(ENGINEER_CACHE, fs.realpathSync(path.join(tmp, 'cache')))
  assert.equal(path.dirname(C), ENGINEER_CACHE); assert.match(path.basename(C), /^[0-9a-f]{8}$/)
  assert.deepEqual(s.sandbox.filesystem.allowWrite, [C, ...pnpmLockDirs()]) // and pnpm 12's lock folders (Bug 455)
  assert.equal(s.env.UV_CACHE_DIR, path.join(C, 'uv')); assert.equal(s.env.PIP_CACHE_DIR, path.join(C, 'pip'))
  assert.equal(s.env.UV_PYTHON_INSTALL_DIR, path.join(C, 'python')); assert.equal(s.env.UV_PYTHON_DOWNLOADS, 'never')
  assert.equal(s.env.npm_config_cache, path.join(C, 'npm')) // npm writes its _logs there too, not under ~/.npm
  for (const k of ['GOCACHE', 'GOMODCACHE', 'GOPATH', 'CARGO_HOME', 'COREPACK_HOME']) assert.ok(String(s.env[k]).startsWith(`${C}/`), k)
  // Bug 411: Poetry, Pipenv and PDM keep their caches there too, and make their environments inside the project's folder
  for (const k of ['POETRY_CACHE_DIR', 'PIPENV_CACHE_DIR', 'PDM_CACHE_DIR']) assert.ok(String(s.env[k]).startsWith(`${C}/`), k)
  // Bug 517: on a Mac the other projects' folders are shut, the project's own given back (checked on the real 2.1.322); not yet on Linux
  const f = s.sandbox.filesystem
  assert.equal(f.denyRead.includes(ENGINEER_CACHE), process.platform === 'darwin'); assert.deepEqual(f.allowRead.filter((r: string) => r.startsWith(ENGINEER_CACHE)), ownReads(repo))
  assert.equal(s.env.POETRY_VIRTUALENVS_IN_PROJECT, 'true'); assert.equal(s.env.PIPENV_VENV_IN_PROJECT, '1')
})

test('the test setup helper (localOnly) reaches no host through the sandbox\'s proxy: no package registry, not the repo\'s own allowlist', () => {
  const s = buildSettings('launcher', 'tok', { agentDir: tmp, localOnly: true, repoAllowlist: ['api.example.com'] }) as any
  // Bug 520: no ports of its own, so of this machine only HQ's hook address (Claude Code's http hooks go through the sandbox's proxy)
  assert.deepEqual(s.sandbox.network.allowedDomains, [`127.0.0.1:${config.PORTS.hooks}`]); assert.equal(s.sandbox.network.strictAllowlist, true)
  const launch = (buildSettings('launcher', 'tok', { agentDir: tmp, repoAllowlist: ['api.example.com'] }) as any).sandbox.network.allowedDomains // the Launch helper keeps them
  assert.ok(launch.includes('registry.npmjs.org') && launch.includes('api.example.com'))
})

test('Bug 425: the project\'s own hosts reach engineers\' sandbox as checked: one saved some other way that breaks the rules is left out', () => {
  const d: string[] = (buildSettings('engineer', 'tok', { agentDir: tmp, repoAllowlist: ['github.com', '*.com', '192.168.1.5', 'nas', 'x.example'] }) as any).sandbox.network.allowedDomains
  assert.ok(d.includes('github.com') && d.includes('x.example'), d.join(' '))
  for (const bad of ['*.com', '192.168.1.5', 'nas']) assert.ok(!d.includes(bad), bad)
})

test('Bug 503: a list saved before today\'s rules: hosts that are addresses or local names are left out, odd values don\'t stop the start', () => {
  const saved = ['github.com', '169.254.169.0xfe', '10.0.0.0x1', '127.1', 'app.test', 3, null, ' X.Example. '] as unknown as string[]
  const d: string[] = (buildSettings('engineer', 'tok', { agentDir: tmp, repoAllowlist: saved }) as any).sandbox.network.allowedDomains
  assert.deepEqual(d.slice(d.indexOf('sum.golang.org') + 1), ['github.com', 'x.example'])
  assert.deepEqual(d.filter((h) => /^(127\.0\.0\.1|localhost|\[::1\])(:|$)/.test(h)), [`127.0.0.1:${config.PORTS.hooks}`], 'no ports of its own: HQ\'s hooks only')
})

test('Bug 520: a session\'s sandbox reaches this machine only on its own ports, by each spelling, never a bare address (every port)', () => {
  const loop = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/
  const net = (role: 'engineer' | 'launcher', o: Record<string, unknown> = {}) => (buildSettings(role, 'tok', { agentDir: tmp, ...o }) as any).sandbox.network
  const block = blockPorts(slotEnv(1, 15400)), eng = net('engineer', { localPorts: block }), hooks = `127.0.0.1:${config.PORTS.hooks}`
  assert.deepEqual(block, [15400, 15401, 15402, 15403, 15404, 15405, 15406, 15407, 15408, 15409])
  assert.deepEqual(eng.allowedDomains.filter((h: string) => loop.test(h)), [hooks, ...block.flatMap((p) => [`127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`])])
  const helper = net('launcher', { localPorts: [3090, 3091] }) // the Launch helper: its test ports
  assert.deepEqual(helper.allowedDomains.filter((h: string) => loop.test(h)),
    [hooks, '127.0.0.1:3090', 'localhost:3090', '[::1]:3090', '127.0.0.1:3091', 'localhost:3091', '[::1]:3091'])
  for (const n of [eng, helper, net('engineer'), net('launcher'), net('launcher', { localOnly: true, localPorts: [3090] })]) {
    for (const h of ['127.0.0.1', 'localhost', '[::1]']) assert.ok(!n.allowedDomains.includes(h), `${h} on every port: ${n.allowedDomains.join(' ')}`)
    for (const p of [config.PORTS.ui, config.PORTS.mcp, 5432, 3090 + 9]) assert.ok(!n.allowedDomains.some((h: string) => h.endsWith(`:${p}`)), `port ${p}`)
    assert.deepEqual(n.allowedDomains.filter((h: string) => h.endsWith(`:${config.PORTS.hooks}`)), [hooks], 'HQ\'s hooks by the one address they use')
  }
  assert.deepEqual(ownLoopback([0, -1, 70000, 1.5, Number.NaN, 15400, 15400]), ['127.0.0.1:15400', 'localhost:15400', '[::1]:15400'], 'only real ports, once')
  // What it must NOT take away: its own servers still listen (without allowLocalBinding a listen is EPERM, real 2.1.322), its downloads stay as they were
  for (const n of [eng, helper]) { assert.equal(n.allowLocalBinding, true); assert.equal(n.strictAllowlist, true) }
  assert.deepEqual(eng.allowedDomains.filter((h: string) => !loop.test(h)), net('engineer').allowedDomains.filter((h: string) => !loop.test(h)))
  assert.ok(eng.allowedDomains.includes('registry.npmjs.org'))
})

test('Bug 520: every http hook of a sandboxed session goes to an address on its sandbox\'s list (Claude Code sends them through the sandbox\'s proxy)', () => {
  const cases: ['engineer' | 'launcher', { localPorts?: number[]; localOnly?: boolean }][] = [['engineer', { localPorts: [15400] }], ['launcher', {}], ['launcher', { localOnly: true }]]
  for (const [role, o] of cases) {
    const s = buildSettings(role, 'tok', { agentDir: tmp, ...o }) as any, list: string[] = s.sandbox.network.allowedDomains
    const urls = Object.values(s.hooks).flat().flatMap((g: any) => g.hooks).filter((h: any) => h.type === 'http').map((h: any) => h.url as string)
    assert.ok(urls.length > 5, `${role}: its http hooks`)
    for (const u of urls) assert.ok(list.includes(new URL(u).host), `${role}: ${u} not on ${list.join(' ')}`)
  }
})

test('Bug 59: engineers can\'t read HQ\'s folder, by its real path, because that\'s the one the sandbox compares', () => {
  const denied: string[] = (buildSettings('engineer', 'tok', { agentDir: tmp }) as any).sandbox.filesystem.denyRead
  assert.ok(denied.includes(fs.realpathSync(path.join(tmp, 'real-hq'))), denied.join(' '))
})

test('the TPM gets no sandbox and no package env', () => {
  const s = buildSettings('tpm', 'tok', { agentDir: tmp }) as any
  assert.equal(s.sandbox, undefined); assert.equal(s.env, undefined)
})

test('the Launch helper: the engineer sandbox, Go and npm caches out of home, no editing tools, no commits', async () => {
  const { roleFlags, modelFor } = await import('./roles.ts')
  const s = buildSettings('launcher', 'tok', { agentDir: tmp }) as any
  assert.equal(s.sandbox.enabled, true); assert.equal(s.sandbox.network.allowLocalBinding, true)
  for (const k of ['GOCACHE', 'GOMODCACHE', 'GOPATH', 'npm_config_cache', 'UV_CACHE_DIR']) assert.ok(String(s.env[k]).startsWith(`${own()}/`), k)
  assert.ok(s.permissions.deny.includes('Bash(git commit*)')); assert.ok(s.permissions.deny.includes('Read(.env)'))
  assert.ok(!(buildSettings('engineer', 'tok', { agentDir: tmp }) as any).permissions.deny.includes('Bash(git commit*)')) // engineers commit their work
  const flags = roleFlags('launcher', { worktreeName: 'launch-x', model: 'sonnet' })
  assert.deepEqual(flags.slice(0, 5), ['--worktree', 'launch-x', '--restricted', '--tools', 'Bash,Read,Glob,Grep,ToolSearch'])
  for (const t of ['Edit', 'Write', 'Agent', 'WebFetch']) assert.ok(flags.includes(t), t)
  assert.deepEqual(flags.slice(-4), ['--permission-mode', 'default', '--model', 'sonnet'])
  assert.equal(modelFor('launcher', null), 'sonnet')
})

test('Bug 78: an agent\'s hq server is HQ\'s relay, run by a node that exists, and its config holds the token\'s file, not the token', async () => {
  const { buildMcp } = await import('./roles.ts')
  const tokenFile = path.join(tmp, 'agents', 'eng-1', 'token')
  const hq = (buildMcp(tokenFile) as any).mcpServers.hq
  assert.equal(hq.type, 'stdio'); assert.ok(fs.existsSync(hq.command), hq.command)
  assert.equal(hq.args.length, 1); assert.equal(path.basename(hq.args[0]), 'mcprelay.mjs'); assert.ok(fs.existsSync(hq.args[0]))
  assert.deepEqual(Object.keys(hq.env).sort(), ['HQ_MCP_URL', 'HQ_TOKEN_FILE']); assert.equal(hq.env.HQ_TOKEN_FILE, tokenFile)
  assert.match(hq.env.HQ_MCP_URL, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
})

test('Bugs 76, 112: an engineer\'s Bash hook is HQ\'s own script, which outlasts a wait for HQ plus a wait for a turn; other hooks, and the TPM\'s, stay short', async () => {
  const { TURN_WAIT_S, HQ_AWAY_WAIT_S, PATHS } = await import('./config.ts')
  for (const role of ['engineer', 'launcher'] as const) {
    const pre = (buildSettings(role, 'tok-secret', { agentDir: tmp, repoId: 'repo-1' }) as any).hooks.PreToolUse
    assert.deepEqual(pre.map((g: any) => g.matcher), ['Bash', '^(?!Bash$).*'], role)
    assert.ok(new RegExp(pre[1].matcher).test('Read') && !new RegExp(pre[1].matcher).test('Bash'))
    const bash = pre[0].hooks[0], [node, script, url, ...rest] = [...String(bash.command).matchAll(/'([^']*)'/g)].map((m) => m[1]!)
    assert.equal(bash.type, 'command'); assert.ok(fs.existsSync(node!), node); assert.equal(path.basename(script!), 'turnwait.mjs'); assert.ok(fs.existsSync(script!))
    assert.match(url!, /^http:\/\/127\.0\.0\.1:\d+\/hooks$/)
    const [tokenFile, awayS, totalS, cmdsFile, repoId] = rest
    assert.deepEqual([tokenFile, awayS, cmdsFile, repoId], [path.join(tmp, 'token'), String(HQ_AWAY_WAIT_S), PATHS.testCmds, 'repo-1'])
    assert.ok(Number(totalS) > HQ_AWAY_WAIT_S + TURN_WAIT_S, 'the script outlasts HQ being away and then the wait for a turn')
    assert.ok(bash.timeout > Number(totalS), 'and Claude Code\'s own limit comes after the script\'s')
    assert.ok(!JSON.stringify(pre[0]).includes('tok-secret'), 'its token stays in its own file') // Bug 87
    assert.equal(pre[1].hooks[0].type, 'http'); assert.equal(pre[1].hooks[0].timeout, 10); assert.match(pre[1].hooks[0].url, /\/hooks$/)
  }
  const tpm = (buildSettings('tpm', 'tok', { agentDir: tmp }) as any).hooks.PreToolUse
  assert.equal(tpm.length, 1); assert.equal(tpm[0].matcher, undefined); assert.equal(tpm[0].hooks[0].type, 'http'); assert.equal(tpm[0].hooks[0].timeout, 10)
})

test("Bug 96: the engineer prompt says what a Bash timeout really does, and never tells engineers to lean on it for a long suite", async () => {
  const text = fs.readFileSync(path.join(import.meta.dirname, '..', 'roles', 'engineer.prompt.md'), 'utf8') // what ensureAssets copies to ~/.hq/roles
  assert.doesNotMatch(text, /Give a long suite a time limit with the Bash tool's own `timeout`/)
  assert.match(text, /`timeout` setting doesn't stop a command: when it runs out, the command moves to the background and keeps going/)
  assert.match(text, /run only the test files for what you changed, with no extra flags/)
  assert.match(text, /never end your turn to wait on a run that is still going/)
  // Bug 447: Haiku engineers put node's `--test-force-exit` / `--test-timeout` on pytest ("unrecognized arguments"). Checked on real engineers:
  // a plain pytest example to copy stopped it; "the runner's own flags", a jest example (they took `--forceExit`) or "node only" alone didn't
  assert.match(text, /with no extra flags \(`uv run pytest tests\/test_x\.py`\), except that node --test needs `--test-force-exit --test-timeout=120000` \(pytest/)
  assert.doesNotMatch(text, /force-exit and per-test time limit|forceExit|testTimeout/)
  const { testCmdNote } = await import('./tickets.ts')
  assert.match(testCmdNote('npm test'), /^While you work, run only the tests for what you changed\. .*run it once, just before open_pr: .*: npm test$/)
  const from = testCmdNote('npm run t', { key: 'T-01', base: 'origin/main' }) // Bug 147: a repair's command may need what its branch adds
  assert.match(from, /usual one\. It came with T-01, which isn't in origin\/main yet.* merge origin\/main into your branch \(git merge --no-edit origin\/main;.*The command: npm run t$/)
  assert.doesNotMatch(testCmdNote('npm test'), /T-01|git merge/)
})

test('Bug 406: the TPM prompt says HQ tells the engineer of a change of mind itself, so the TPM sends no message of its own on top', () => {
  const text = fs.readFileSync(path.join(import.meta.dirname, '..', 'roles', 'tpm.prompt.md'), 'utf8')
  const line = text.split('\n').find((l) => l.includes('When the user changes their mind about a ticket'))
  assert.match(line ?? '', /HQ tells the ticket's engineer about the change itself, with what to do: don't send it your own message about the change or ask it to rebase/)
  assert.match(line ?? '', /a question it asked still gets your answer/) // what it must not stop: an engineer waiting on an answer
})
test('Bug 87: no hook URL or command holds the agent\'s token; http hooks send it in a header, and SessionStart reads it from a file', async () => {
  const token = 'tok-Bug87_secret'
  for (const role of ['tpm', 'architect', 'engineer', 'launcher'] as const) {
    const hooks = (buildSettings(role, token, { agentDir: path.join(tmp, "it's here") }) as any).hooks as Record<string, { hooks: any[] }[]>
    const all = Object.values(hooks).flat().flatMap((g) => g.hooks)
    for (const h of all.filter((x) => x.type === 'http')) {
      assert.match(h.url, /^http:\/\/127\.0\.0\.1:\d+\/hooks$/, role); assert.deepEqual(h.headers, { 'X-HQ-Token': token }, role)
    }
    const start = hooks.SessionStart![0]!.hooks[0]
    assert.equal(start.type, 'command'); assert.ok(!start.command.includes(token), role)
    assert.ok(start.command.includes(`-H @'${path.join(tmp, "it'\\''s here", 'hook-header')}'`), start.command)
    assert.match(start.command, /^curl -s -m 5 --noproxy 127\.0\.0\.1 /, 'Bug 557: never through the user\'s proxy, whatever the session\'s NO_PROXY')
    // the token shows up nowhere but in those headers
    const rest = JSON.stringify({ ...(buildSettings(role, token, { agentDir: tmp }) as any), hooks: undefined }) + JSON.stringify(all.map(({ headers: _, ...h }) => h))
    assert.ok(!rest.includes(token), role)
  }
})

test('Bug 85: every role asks HQ\'s OK through hookwait.mjs, which waits for a backend that\'s down; Claude Code\'s limit is past the wait', () => {
  const { DEFAULTS, HQ_AWAY_WAIT_S } = config
  for (const role of ['tpm', 'engineer', 'architect', 'launcher'] as const) {
    const [gate, other] = (buildSettings(role, 'tok-secret', { agentDir: tmp }) as any).hooks.PermissionRequest.map((g: any) => g.hooks[0])
    for (const h of [gate, other]) {
      assert.equal(h.type, 'command'); assert.match(h.command, /hookwait\.mjs' 'http:\/\/127\.0\.0\.1:\d+\/hooks' /)
      assert.ok(h.command.includes(`'${path.join(tmp, 'token')}'`)); assert.ok(!h.command.includes('tok-secret'), 'the token stays in its file')
    }
    assert.equal(gate.timeout, DEFAULTS.gate_timeout_s + HQ_AWAY_WAIT_S + 15); assert.ok(gate.command.endsWith(`'${DEFAULTS.gate_timeout_s + HQ_AWAY_WAIT_S}'`))
    assert.equal(other.timeout, 30 + HQ_AWAY_WAIT_S + 15)
  }
})

test('Bug 111: no role denies `Cd` (Claude Code 2.1.322 calls that a typo on every start screen); /cd is limited to a folder that can\'t exist', async () => {
  const { STAY_IN_FOLDER, roleFlags } = await import('./roles.ts')
  assert.match(STAY_IN_FOLDER, /^Cd\(\/\/dev\/null\/[a-z-]+\)$/) // an absolute path under /dev/null, where no folder can be, and no wildcard
  const cd = (rules: unknown) => ((rules ?? []) as string[]).filter((r) => /^Cd\b/.test(r))
  for (const role of ['tpm', 'architect', 'engineer', 'launcher'] as const) {
    const p = (buildSettings(role, 'tok', { agentDir: tmp }) as any).permissions
    assert.deepEqual(cd(p.allow), [STAY_IN_FOLDER], role) // the only one: a second allow rule for Cd would open a folder to move to
    assert.deepEqual([...cd(p.deny), ...cd(p.ask)], [], role)
    assert.ok(!roleFlags(role, { worktreeName: 'w', model: 'm' }).includes('Cd'), role) // `--disallowedTools Cd` gets the same warning
  }
  // What the change must leave alone: engineers reach HQ's tools unasked and keep their deny list; they and the helper have no /cd at all.
  for (const role of ['engineer', 'launcher'] as const) {
    const p = (buildSettings(role, 'tok', { agentDir: tmp }) as any).permissions
    assert.ok(p.allow.includes('mcp__hq__*'), role)
    for (const rule of ['Bash(git push*)', 'Bash(tmux *)', 'Read(.env)', 'Edit(.git/**)']) assert.ok(p.deny.includes(rule), `${role} ${rule}`)
    assert.ok(roleFlags(role, { worktreeName: 'w', model: 'm' }).includes('--disable-slash-commands'), role)
  }
  for (const role of ['tpm', 'architect'] as const) { // Bug 511: only Read rules, no Cd and nothing of the engineer's
    assert.ok((buildSettings(role, 'tok', { agentDir: tmp }) as any).permissions.deny.every((r: string) => r.startsWith('Read(')), role)
  }
})

test('Bug 536: engineers and the helper may not publish a package or log in to a registry; installs, builds, packing and npm scripts stay open', async () => {
  const { PUBLISH_DENIED } = await import('./roles.ts')
  // Claude Code reads `Bash(x*)` as "starts with x" (real 2.1.322, 2026-12-03: `cd pkg && npm publish …`, `npm publish --dry-run`, `twine upload …` and
  // `echo start; npm login` were refused; `npm pack --dry-run` and `npm run publish-docs` ran)
  const refuses = (deny: string[], cmd: string) => deny.some((r) => { const m = /^Bash\((.*)\*\)$/.exec(r); return !!m && cmd.startsWith(m[1]!) })
  for (const role of ['engineer', 'launcher'] as const) {
    const deny: string[] = (buildSettings(role, 'tok', { agentDir: tmp }) as any).permissions.deny
    for (const r of PUBLISH_DENIED) assert.ok(deny.includes(r), `${role} ${r}`)
    for (const cmd of ['npm publish', 'npm publish --dry-run', 'pnpm publish --no-git-checks', 'yarn publish', 'yarn npm publish', 'bun publish',
      'npm login', 'npm adduser', 'npm token create', 'cargo publish', 'cargo login', 'twine upload dist/*', 'uv publish', 'poetry publish --build']) {
      assert.ok(refuses(deny, cmd), `${role} ${cmd}`)
    }
    for (const cmd of ['npm install', 'npm ci', 'npm test', 'npm pack', 'npm run publish-docs', 'npm run build', 'pnpm install', 'yarn', 'yarn add left-pad',
      'bun install', 'cargo build', 'cargo test', 'uv sync', 'uv run pytest', 'poetry install', 'twine check dist/*', 'npm whoami']) {
      assert.ok(!refuses(deny, cmd), `${role} ${cmd}`)
    }
  }
  for (const role of ['tpm', 'architect'] as const) { // read-only in their own folders: no Bash rules of the engineer's
    assert.ok(!(buildSettings(role, 'tok', { agentDir: tmp }) as any).permissions.deny.some((r: string) => PUBLISH_DENIED.includes(r)), role)
  }
})

test('Bug 511: the TPM and the Architect get the engineer\'s secret Read rules, by their project\'s path too, and read nothing outside their folders', async () => {
  const { secretReadRules, roleFlags, PROJECT_SECRET_GLOBS, PLANNER_SETTING_SOURCES } = await import('./roles.ts')
  const { PATHS } = config
  const repo = fs.mkdtempSync(path.join(tmp, 'b511-')), link = path.join(tmp, 'b511-link'); fs.symlinkSync(repo, link)
  const ws = path.join(PATHS.home, 'workspaces', 'repo-b511', 'tpm') // the TPM's workspace is in HQ's own folder
  const tpm = (buildSettings('tpm', 'tok', { agentDir: tmp, repoPath: ws, addDirs: [link] }) as any).permissions
  assert.equal(tpm.blockReadsOutsideWorkingDirectories, true)
  for (const g of PROJECT_SECRET_GLOBS) { // real 2.1.322: `Read(.env)` let a TPM read its --add-dir project's .env; a rule by the folder's path refused it
    for (const d of [link, fs.realpathSync(repo)]) assert.ok(tpm.deny.includes(`Read(//${d}/${g})`), `${d} ${g}`)
  }
  for (const r of ['Read(.env)', 'Read(.env.*)', 'Read(**/secrets/**)', 'Read(~/.ssh/**)', 'Read(~/.aws/**)', 'Read(~/.claude/**)', 'Read(~/.claude.json)']) assert.ok(tpm.deny.includes(r), r)
  // what the rules must not catch: its own workspace (a rule on HQ's folder would shut it; blockReadsOutsideWorkingDirectories keeps the rest of it away)
  assert.ok(!tpm.deny.some((r: string) => r.includes(path.resolve(PATHS.home) + '/**)') || r.includes(`${os.homedir()}/.hq/**)`)), tpm.deny.join(' '))
  const pats = tpm.deny.filter((r: string) => r.startsWith(`Read(//${link}/`)).map((r: string) => r.slice(7, -1))
  // gitignore-style, as Claude Code matched them in the real run: `**` crosses dot folders (.claude/worktrees) too, which path.matchesGlob's doesn't
  const re = (p: string) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\0').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replaceAll('\0', '(?:.*/)?')}$`)
  const caught = (f: string) => pats.some((p: string) => re(p).test(path.join(link, f)))
  for (const f of ['.env', '.env.local', '.env.example', 'api/.env', 'secrets/token.txt', 'config/secrets/db.txt', '.claude/worktrees/T-1/.env']) assert.ok(caught(f), f)
  for (const f of ['README.md', 'package.json', 'src/app.js', 'secrets.py', 'src/secrets.ts', 'docs/env.md', '.envrc.md/x', 'environment.ts']) assert.ok(!caught(f), f)
  // engineers: the same table (one list, Bugs 518 and 531 add it to the sandbox), by their project's and worktree's paths, and HQ's folder stays shut to them
  const eng = (buildSettings('engineer', 'tok', { agentDir: tmp, repoPath: link, worktreeName: 'T-1' }) as any).permissions.deny
  for (const r of secretReadRules([link, path.join(fs.realpathSync(repo), '.claude', 'worktrees', 'T-1')], false)) assert.ok(eng.includes(r), r)
  assert.ok(eng.includes(`Read(//${path.resolve(PATHS.home)}/**)`) && eng.includes(`Read(//${os.homedir()}/.hq/**)`))
  const arch = (buildSettings('architect', 'tok', { agentDir: tmp, repoPath: link }) as any).permissions
  assert.equal(arch.blockReadsOutsideWorkingDirectories, true); assert.ok(arch.deny.includes(`Read(//${link}/**/.env)`))
  assert.ok(arch.deny.includes(`Read(//${path.resolve(PATHS.home)}/**)`), 'working outside HQ\'s folder, it gets that rule too')
  // none of the user's settings files (allow rules, hooks, CLAUDE.md, commands), and no slash commands: / cd, nor the project's commands --add-dir brought in
  assert.equal(PLANNER_SETTING_SOURCES, '')
  for (const role of ['tpm', 'architect'] as const) {
    const f = roleFlags(role, { model: 'sonnet' })
    assert.deepEqual(f.slice(f.indexOf('--setting-sources'), f.indexOf('--setting-sources') + 3), ['--setting-sources', '', '--disable-slash-commands'], role)
  }
})

test('Bug 71: engineers and the Launch helper reach crates.io and may read rustup\'s programs and toolchains, and no other part of home', () => {
  const r = path.join(tmp, 'rust'), cargo = path.join(r, 'cargo'), rustup = path.join(r, 'real-rustup')
  fs.mkdirSync(path.join(cargo, 'bin'), { recursive: true }); fs.mkdirSync(rustup); fs.symlinkSync(rustup, path.join(r, 'rustup'))
  const saved = { CARGO_HOME: process.env.CARGO_HOME, RUSTUP_HOME: process.env.RUSTUP_HOME, PATH: process.env.PATH }
  try {
    process.env.CARGO_HOME = cargo; process.env.RUSTUP_HOME = path.join(r, 'rustup'); process.env.PATH = path.join(r, 'none3') // no package tool in home (Bug 413)
    for (const role of ['engineer', 'launcher'] as const) {
      const s = buildSettings(role, 'tok', { agentDir: tmp }) as any
      for (const d of ['index.crates.io', 'static.crates.io']) assert.ok(s.sandbox.network.allowedDomains.includes(d), `${role} ${d}`)
      const reads: string[] = s.sandbox.filesystem.allowRead // ~/.cargo/bin only, not ~/.cargo (credentials); a linked folder by both spellings
      const both = (p: string) => [p, fs.realpathSync(p)]
      assert.deepEqual(reads.sort(), [...new Set([...both(path.join(cargo, 'bin')), ...both(path.join(r, 'rustup')), ...goReads(), ...ownReads()])].sort(), role)
      assert.ok(reads.includes(path.join(r, 'rustup')) && reads.includes(fs.realpathSync(rustup)), role)
      assert.ok(!reads.includes(os.homedir()) && !reads.includes(cargo), role)
    }
    process.env.CARGO_HOME = path.join(r, 'none'); process.env.RUSTUP_HOME = path.join(r, 'none2') // no rustup on this machine: nothing to read
    assert.deepEqual((buildSettings('engineer', 'tok', { agentDir: tmp }) as any).sandbox.filesystem.allowRead, [...goReads(), ...ownReads()])
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
})

test('Bug 413: a package tool HQ finds in home is readable in an engineer\'s sandbox with its own folder, and nothing else of home', () => {
  const h = path.join(tmp, 'b413home'), sys = path.join(tmp, 'b413sys', 'bin')
  const prog = (p: string, text = '#!/bin/sh\n') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); fs.chmodSync(p, 0o755); return p }
  const link = (to: string, at: string) => { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.symlinkSync(to, at); return at }
  const H = (...p: string[]) => path.join(h, ...p)
  prog(H('.local/bin/uv')); prog(H('.local/bin/uvx')); prog(H('.local/bin/claude')) // uv's installer: lone programs in a shared folder; claude isn't a package tool
  // Poetry's installer: a venv in its config folder (which holds auth.toml), made from a Python uv installed in home (a linked folder)
  const pypoetry = H('Library/Application Support/pypoetry'), py = H('.local/share/uv/python/cpython-3.12.14')
  prog(path.join(py, 'bin/python3.12')); link(py, H('.local/share/uv/python/cpython-3.12'))
  fs.mkdirSync(path.join(pypoetry, 'venv'), { recursive: true }); fs.writeFileSync(path.join(pypoetry, 'auth.toml'), '')
  fs.writeFileSync(path.join(pypoetry, 'venv/pyvenv.cfg'), `home = ${H('.local/share/uv/python/cpython-3.12/bin')}\nversion_info = 3.12.14\n`)
  link(prog(path.join(pypoetry, 'venv/bin/poetry')), H('.local/bin/poetry'))
  // npm's global folder (pnpm, a package with a bin/ folder of its own), and nvm's node with Corepack's yarn shim
  link(prog(H('.npm-global/lib/node_modules/pnpm/bin/pnpm.cjs')), H('.npm-global/bin/pnpm'))
  const nvm = H('.nvm/versions/node/v22.1.0')
  prog(path.join(nvm, 'bin/node')); link(prog(path.join(nvm, 'lib/node_modules/corepack/dist/yarn.js')), path.join(nvm, 'bin/yarn'))
  prog(H('.pyenv/shims/python3')) // a version manager's shim runs the manager: its whole folder
  prog(H('bin/deno')) // a folder whose parent is home itself: the program alone
  prog(H('.cargo/bin/bun')); fs.writeFileSync(H('.cargo/credentials.toml'), '') // a folder holding credentials is never opened
  prog(H('.local/bin/pip'), ''); fs.chmodSync(H('.local/bin/pip'), 0o644) // not a program: skipped
  prog(path.join(sys, 'npm')); prog(H('.local/bin/npm')) // first on PATH wins, and that one isn't in home
  prog(path.join(sys, 'go')) // outside home: readable already
  const PATH = [sys, H('.local/bin'), H('.npm-global/bin'), path.join(nvm, 'bin'), H('.pyenv/shims'), H('bin'), H('.cargo/bin')].join(path.delimiter)
  const homes = [h, fs.realpathSync(h)] // a Mac's temp folder is a link: each place comes by both spellings
  const rel = (p: string) => path.relative(homes.find((x) => p.startsWith(x + path.sep))!, p)
  const got = toolReads(PATH, h)
  for (const p of got) assert.ok(got.includes(path.join(fs.realpathSync(path.dirname(p)), path.basename(p))), `${p} by its real path too`)
  const reads = [...new Set(got.map(rel))].sort()
  assert.deepEqual(reads, [
    '.cargo/bin/bun', '.local/bin/poetry', '.local/bin/uv', '.local/bin/uvx',
    '.local/share/uv/python/cpython-3.12', '.local/share/uv/python/cpython-3.12.14',
    '.npm-global/bin/pnpm', '.npm-global/lib/node_modules/pnpm', '.nvm/versions/node/v22.1.0', '.pyenv',
    'Library/Application Support/pypoetry/venv', 'bin/deno',
  ].sort())
  // What it must not open: home, a folder many programs share, Poetry's config folder (auth.toml), ~/.cargo (credentials)
  for (const no of ['', '.local', '.local/bin', '.local/share', 'Library/Application Support/pypoetry', '.cargo', '.cargo/bin', 'bin', '.local/bin/claude', '.local/bin/npm']) {
    assert.ok(!reads.includes(no), no)
  }
  assert.deepEqual(toolReads(sys, h), []) // nothing in home on PATH: nothing to read
  assert.deepEqual(toolReads('', h), [])
  // The settings use HQ's own PATH (this machine's: uv in ~/.local/bin on a Mac with it, nothing on CI): an engineer's and the Launch helper's
  // sandbox read these, with rustup's (Bug 71); Corepack keeps its downloads with the other caches and fetches Yarn 2+ from npm's registry
  const saved = { COREPACK_NPM_REGISTRY: process.env.COREPACK_NPM_REGISTRY }
  try {
    delete process.env.COREPACK_NPM_REGISTRY
    for (const role of ['engineer', 'launcher'] as const) {
      const s = buildSettings(role, 'tok', { agentDir: tmp }) as any
      assert.deepEqual(s.sandbox.filesystem.allowRead, [...new Set([...rustReads(), ...toolReads(), ...goReads(), ...ownReads()])], role)
      assert.equal(s.env.COREPACK_HOME, path.join(own(), 'corepack')); assert.equal(s.env.COREPACK_NPM_REGISTRY, 'https://registry.npmjs.org')
    }
    process.env.COREPACK_NPM_REGISTRY = 'https://npm.example.test' // the user's own mirror is kept
    assert.equal((buildSettings('engineer', 'tok', { agentDir: tmp }) as any).env.COREPACK_NPM_REGISTRY, 'https://npm.example.test')
    assert.equal((buildSettings('tpm', 'tok', { agentDir: tmp }) as any).sandbox, undefined)
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
})

test('Bug 415: engineers and the Launch helper reach Go\'s module mirror and checksum database; the test setup helper still reaches nothing', () => {
  for (const role of ['engineer', 'launcher'] as const) {
    const d: string[] = (buildSettings(role, 'tok', { agentDir: tmp }) as any).sandbox.network.allowedDomains
    for (const h of ['proxy.golang.org', 'sum.golang.org']) assert.ok(d.includes(h), `${role} ${h}`)
    assert.ok(!d.some((x) => x.includes('github') || x.includes('googleapis')), d.join(' ')) // the mirror serves the zips itself
  }
  assert.ok(!(buildSettings('launcher', 'tok', { agentDir: tmp, localOnly: true }) as any).sandbox.network.allowedDomains.includes('proxy.golang.org'))
})

test('Bugs 412, 415: the Mac\'s certificate checker stays shut to agents unless the user turns sandbox_system_certs on, and only on a Mac', async () => {
  const { setSetting } = await import('./db.ts'), { REGISTRY_WORDS } = await import('./roles.ts')
  assert.equal(REGISTRY_WORDS, "npm, PyPI, crates.io and Go's module mirror") // downloads.ts's, said by roles.ts too
  const weaker = (o: { localOnly?: boolean } = {}) => (buildSettings('engineer', 'tok', { agentDir: tmp, ...o }) as any).sandbox.enableWeakerNetworkIsolation
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const on = (p: string) => Object.defineProperty(process, 'platform', { value: p })
  try {
    on('darwin'); assert.equal(weaker(), undefined, 'off by default')
    assert.equal(config.validSetting('sandbox_system_certs', 'on'), null); assert.match(String(config.validSetting('sandbox_system_certs', true)), /must be one of off, on/)
    setSetting('sandbox_system_certs', 'on'); assert.equal(weaker(), true)
    assert.equal(weaker({ localOnly: true }), undefined, 'the test setup helper downloads nothing')
    assert.equal((buildSettings('tpm', 'tok', { agentDir: tmp }) as any).sandbox, undefined)
    on('linux'); assert.equal(weaker(), undefined, 'Linux has no such checker')
  } finally { Object.defineProperty(process, 'platform', platform); setSetting('sandbox_system_certs', 'off') }
})

test('Bug 412: the engineer prompt makes Python environments with uv, not pip, and says which hosts downloads come from', () => {
  const text = fs.readFileSync(path.join(import.meta.dirname, '..', 'roles', 'engineer.prompt.md'), 'utf8')
  assert.doesNotMatch(text, /python3 -m venv \.venv` plus pip/)
  assert.match(text, /`uv venv`, then `uv pip install -r requirements\.txt`/)
  assert.match(text, /Don't install with pip itself: on a Mac it usually can't download in your sandbox/)
  assert.match(text, /`which uv` or `ls ~\/\.local\/bin` can say uv isn't there when it runs fine: check with `uv --version`/) // a real engineer read "not found" as no uv
  assert.match(text, new RegExp("packages come from the registries this project's files call for \\(npm for a package\\.json, PyPI for a pyproject\\.toml or a requirements "
    + "file, crates\\.io for a Cargo\\.toml, Go's module mirror for a go\\.mod; all four while the project has none of them\\); other hosts are blocked")) // Bug 494
  assert.match(text, /`\$HQ_ENV_HELD` lists by name the ones it left out .* tell the TPM its name, never its value/) // Bug 494
  // Bug 424: with no uv, a pip that works in the sandbox (real 2.1.322: plain pip "OSStatus -26276", legacy-certs installs), and only after that error (pip 21 refuses the option)
  assert.match(text, /Only when `uv --version` fails too: `python3 -m venv \.venv`, then `\.venv\/bin\/pip install -r requirements\.txt`/)
  assert.match(text, /if pip gives that certificate error, the same pip install again with `--use-deprecated=legacy-certs`/)
})

test('Bug 423: an agent\'s sandbox may read the main checkout\'s config files that pytest and uv look for above the worktree, and nothing else there', () => {
  const real = path.join(tmp, 'b423real'), repo = path.join(tmp, 'b423repo') // reached through a link, as a Mac's temp folder is
  fs.mkdirSync(path.join(real, '.claude', 'worktrees', 'eng-1'), { recursive: true }); fs.symlinkSync(real, repo)
  for (const f of ['pyproject.toml', 'setup.cfg', '.env', 'test_a.py', 'app.py', '.claude/worktrees/pytest.ini', '.claude/settings.json']) fs.writeFileSync(path.join(real, f), '')
  fs.writeFileSync(path.join(tmp, 'b423elsewhere'), ''); fs.symlinkSync(path.join(tmp, 'b423elsewhere'), path.join(real, 'tox.ini')) // a link could lead anywhere
  fs.mkdirSync(path.join(real, 'setup.py')) // not a file
  const both = (f: string) => [path.join(repo, f), path.join(fs.realpathSync(real), f)]
  const want = [...new Set(['pyproject.toml', 'setup.cfg', '.claude/worktrees/pytest.ini'].flatMap(both))].sort()
  assert.deepEqual(checkoutReads(repo).sort(), want)
  for (const role of ['engineer', 'launcher'] as const) {
    const reads: string[] = (buildSettings(role, 'tok', { agentDir: tmp, repoPath: repo }) as any).sandbox.filesystem.allowRead
    for (const p of want) assert.ok(reads.includes(p), `${role} ${p}`)
    for (const no of ['', '.env', 'test_a.py', 'app.py', 'tox.ini', 'setup.py', '.claude', '.claude/settings.json', '.claude/worktrees']) { // must not open
      assert.ok(!reads.some((r) => r === path.join(repo, no) || r === path.join(fs.realpathSync(real), no)), `${role} ${no || 'the checkout'}`)
    }
    assert.deepEqual((buildSettings(role, 'tok', { agentDir: tmp }) as any).sandbox.filesystem.allowRead, [...new Set([...rustReads(), ...toolReads(), ...goReads(), ...ownReads()])], role)
  }
  assert.deepEqual(checkoutReads(path.join(tmp, 'b423none')), []) // no such folder: nothing
  assert.equal((buildSettings('tpm', 'tok', { agentDir: tmp, repoPath: repo }) as any).sandbox, undefined)
})

test('Bug 455: engineers and the Launch helper keep Yarn\'s, pnpm\'s and Bun\'s downloads in the shared cache; npm\'s name for the pnpm store only in a pnpm project', () => {
  const mk = (name: string, files: Record<string, string>) => {
    const dir = path.join(tmp, name)
    for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text) }
    return dir
  }
  const pnpmOnes = [mk('b455lock', { 'pnpm-lock.yaml': '' }), mk('b455ws', { 'pnpm-workspace.yaml': 'packages:\n  - web\n' }),
    mk('b455pin', { 'package.json': '{"packageManager":"pnpm@10.34.9"}' }), mk('b455part', { 'package.json': '{}', 'web/pnpm-lock.yaml': '' }),
    mk('b455partpin', { 'web/package.json': '{"packageManager":"pnpm@12.23.0"}' })]
  const others = [mk('b455npm', { 'package.json': '{"packageManager":"npm@11.7.0"}', 'package-lock.json': '{}', 'web/package-lock.json': '{}' }),
    mk('b455yarn', { 'package.json': '{"packageManager":"yarn@4.19.0"}', 'yarn.lock': '' }), mk('b455deep', { 'a/b/pnpm-lock.yaml': '' }),
    mk('b455dep', { 'package.json': '{}', 'node_modules/x/pnpm-lock.yaml': '', 'node_modules/x/package.json': '{"packageManager":"pnpm@9.0.0"}' }),
    mk('b455hidden', { '.cache/pnpm-lock.yaml': '' }), mk('b455broken', { 'package.json': '{ not json' }), path.join(tmp, 'b455none')]
  for (const d of pnpmOnes) assert.equal(usesPnpm(d), true, d)
  for (const d of others) assert.equal(usesPnpm(d), false, d)
  assert.equal(usesPnpm(undefined), false)
  for (const role of ['engineer', 'launcher'] as const) {
    for (const repoPath of [...pnpmOnes, ...others, undefined]) {
      const env = (buildSettings(role, 'tok', { agentDir: tmp, repoPath }) as any).env, C = own(repoPath), store = path.join(C, 'pnpm-store') // the project's own (Bug 517)
      assert.equal(env.YARN_CACHE_FOLDER, path.join(C, 'yarn')); assert.equal(env.YARN_GLOBAL_FOLDER, path.join(C, 'yarn-berry'))
      assert.equal(env.BUN_INSTALL_CACHE_DIR, path.join(C, 'bun')); assert.equal(env.pnpm_config_store_dir, store) // pnpm 11 and 12
      assert.equal(env.npm_config_store_dir, repoPath && pnpmOnes.includes(repoPath) ? store : undefined, `${role} ${repoPath}`) // pnpm 10 and older
      assert.equal(env.npm_config_cache, path.join(C, 'npm')) // the rest stays
    }
  }
  assert.equal((buildSettings('tpm', 'tok', { agentDir: tmp, repoPath: pnpmOnes[0] }) as any).env, undefined)
  // pnpm 12's lock folders, by the fixed names it uses in /tmp (real path), and nothing else of /tmp
  const t = fs.realpathSync('/tmp'), uid = process.getuid!()
  assert.deepEqual(pnpmLockDirs(), [`pnpm-store-operation-locks-${uid}`, `pnpm-dir-locks-${uid}`, `pnpm-verify-deps-install-locks-${uid}`].map((n) => path.join(t, n)))
  for (const role of ['engineer', 'launcher'] as const) {
    const w: string[] = (buildSettings(role, 'tok', { agentDir: tmp }) as any).sandbox.filesystem.allowWrite
    for (const d of pnpmLockDirs()) assert.ok(w.includes(d), `${role} ${d}`)
    assert.ok(!w.includes(t) && !w.includes('/tmp'), role)
  }
})

// Bug 487: engineers may not write the files that steer or run code outside the sandbox, by Edit rule (Claude Code 2.1.322 makes those sandbox rules too)
// and by the worktree's own path (Linux applies a glob only to files that exist already); a kind the user allowed for the ticket is left out of both.
test('Bug 487: engineers\' protected files: Edit rules, and denyWrite by the worktree\'s real path; the ticket\'s allowed kinds are left out', () => {
  const repo = path.join(tmp, 'repo-link'); fs.mkdirSync(path.join(tmp, 'repo-real')); fs.symlinkSync(path.join(tmp, 'repo-real'), repo)
  const s = buildSettings('engineer', 'tok', { agentDir: tmp, repoPath: repo, worktreeName: 'T-01' }) as any
  const wt = path.join(fs.realpathSync(repo), '.claude', 'worktrees', 'T-01')
  for (const r of ['Edit(.claude/**)', 'Edit(**/.claude-plugin/**)', 'Edit(.mcp.json)', 'Edit(.git/**)', 'Edit(.githooks/**)', 'Edit(.github/workflows/**)',
    'Edit(**/CLAUDE.md)', 'Edit(**/CLAUDE.local.md)']) assert.ok(s.permissions.deny.includes(r), r)
  const deny: string[] = s.sandbox.filesystem.denyWrite
  for (const p of ['.claude', '.claude-plugin', '**/.claude-plugin/**', '.mcp.json', '.githooks', '.github/workflows', 'CLAUDE.md', 'CLAUDE.local.md', '**/CLAUDE.md']) {
    assert.ok(deny.includes(path.join(wt, p)), p)
  }
  // the worktree itself sits in <repo>/.claude/: never the repo's .claude (no git repo here, so nothing of a shared .git either: Bugs 527, 528 below)
  assert.ok(deny.every((d) => d.startsWith(wt + path.sep)), 'nothing outside its own worktree')
  assert.ok(!deny.some((d) => d.includes('**/.claude/**')), 'not every .claude/ (a package may ship one)')
  const ok = buildSettings('engineer', 'tok', { agentDir: tmp, repoPath: repo, worktreeName: 'T-01', editOverrides: ['.github/workflows/**', 'CLAUDE.md', 'nonsense'] }) as any
  assert.ok(!ok.permissions.deny.some((r: string) => /workflows|CLAUDE\.(local\.)?md/.test(r)), ok.permissions.deny.join(' '))
  assert.ok(!ok.sandbox.filesystem.denyWrite.some((d: string) => /workflows|CLAUDE\.(local\.)?md/.test(d)))
  assert.ok(ok.permissions.deny.includes('Edit(.claude/**)') && ok.sandbox.filesystem.denyWrite.includes(path.join(wt, '.claude')), 'the rest stay')
  // no worktree known (an old caller): the Edit rules only, as before
  assert.equal((buildSettings('engineer', 'tok', { agentDir: tmp }) as any).sandbox.filesystem.denyWrite, undefined)
  // the Launch helper gets the same (it changes nothing in the project at all)
  assert.ok((buildSettings('launcher', 'tok', { agentDir: tmp, repoPath: repo, worktreeName: 'launch-x' }) as any).sandbox.filesystem.denyWrite.length > 0)
})

// Bugs 527, 528: real 2.1.322 on a Mac let an engineer's Bash move main and the user's checkout through the shared .git; Claude Code itself already shut
// the worktree's .git file, its commondir and config.worktree, .git/config and hooks. HQ shuts these by real path; never what an engineer's own work writes.
test('Bugs 527, 528: engineers can\'t write main, the user\'s checkout, tags, origin\'s branches or what redirects git; their own branch stays theirs', async () => {
  const { gitDirDenies } = await import('./roles.ts'), { run } = await import('./db.ts')
  const real = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'b527-'))), repo = path.join(tmp, 'b527-link'); fs.symlinkSync(real, repo)
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: real })
  g('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(real, 'a.txt'), 'x'); g('add', '-A'); g('commit', '-qm', 'init'); g('tag', 'v0'); g('pack-refs', '--all')
  g('branch', 'hq/f/T-2-other'); g('worktree', 'add', '-q', '-b', 'hq/f/T-1-x', path.join(real, '.claude', 'worktrees', 'T-1'), 'main')
  run("INSERT INTO repos(id, name, path, kind, default_branch, created_at) VALUES ('r527', 'b527', ?, 'local', 'trunk', ?)", repo, Date.now())
  const git = path.join(real, '.git'), wt = path.join(real, '.claude', 'worktrees', 'T-1'), own = path.join(git, 'worktrees', 'T-1')
  for (const role of ['engineer', 'launcher'] as const) {
    const deny: string[] = (buildSettings(role, 'tok', { agentDir: tmp, repoId: 'r527', repoPath: repo, worktreeName: 'T-1' }) as any).sandbox.filesystem.denyWrite
    const mustShut = ['refs/heads/trunk', 'refs/heads/main', 'refs/remotes', 'refs/tags', 'refs/replace', 'packed-refs', 'HEAD', 'index', 'info', 'shallow', 'config', 'hooks',
      'objects/info/alternates'].map((p) => path.join(git, p))
    // on Linux only what exists now is shut (below): the same list, less what isn't there yet
    const there = (p: string) => process.platform !== 'linux' || fs.existsSync(p)
    for (const p of [...mustShut, path.join(wt, '.git'), ...['commondir', 'config.worktree', 'gitdir'].map((f) => path.join(own, f))].filter(there)) assert.ok(deny.includes(p), `${role} ${p}`)
    // what its own work writes: objects, its branch, its worktree's HEAD and index, the stash, the reflogs. Never the folders above them, nor a link's spelling
    for (const p of ['', 'objects', 'refs', 'refs/heads', 'refs/heads/hq', 'refs/heads/hq/f/T-1-x', 'refs/stash', 'logs', 'worktrees', 'worktrees/T-1', 'worktrees/T-1/HEAD',
      'worktrees/T-1/index']) assert.ok(!deny.includes(path.join(git, p).replace(/\/$/, '')), `${role} not ${p || '.git itself'}`)
    assert.ok(!deny.some((d) => d.startsWith(repo + path.sep)), 'by real path only')
  }
  // Linux: only what exists now (its sandbox puts /dev/null where a missing path is denied: an empty refs/heads/main reads as a broken branch)
  const linux = gitDirDenies(repo, wt, ['main', 'trunk'], 'linux')
  for (const p of ['refs/heads/trunk', 'refs/heads/main', 'refs/replace', 'shallow', 'objects/info/alternates']) assert.ok(!linux.includes(path.join(git, p)), `linux not ${p}`)
  for (const p of ['packed-refs', 'HEAD', 'index', 'info', 'refs/tags', 'config', 'hooks']) assert.ok(linux.includes(path.join(git, p)), `linux ${p}`)
  g('-C', wt, 'commit', '-q', '--allow-empty', '-m', 'x'); g('checkout', '-q', '-b', 'trunk') // a loose branch now, and the user's checkout on it
  assert.ok(gitDirDenies(repo, wt, ['trunk'], 'linux').includes(path.join(git, 'refs/heads/trunk')))
  assert.ok(gitDirDenies(repo, wt, ['trunk', '../x', '', 'a/./b'], 'darwin').every((p) => p.startsWith(git + path.sep) || p.startsWith(wt + path.sep)), 'no odd branch name leaves .git')
  // no git repo (or none yet): nothing of a .git, the rest as before
  assert.deepEqual(gitDirDenies(path.join(tmp, 'b527-none'), path.join(tmp, 'b527-none', 'wt'), ['main']), [])
})

test('Bug 494: an agent gets the package registries its project\'s files call for, in the top folder, a part\'s folder or its own worktree; none it doesn\'t', async () => {
  const { projectRegistries, PACKAGE_REGISTRIES } = await import('./roles.ts')
  const NPM = ['registry.npmjs.org', 'registry.yarnpkg.com'], PYPI = ['pypi.org', 'files.pythonhosted.org'], CRATES = ['index.crates.io', 'static.crates.io']
  const GO = ['proxy.golang.org', 'sum.golang.org']
  const proj = (name: string, files: string[]) => {
    const d = path.join(tmp, 'b494', name); fs.mkdirSync(d, { recursive: true })
    for (const f of files) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), '') }
    return d
  }
  const got = (...roots: (string | null)[]) => projectRegistries(roots).sort()
  assert.deepEqual(got(proj('node', ['package.json', 'src/a.js'])), [...NPM].sort())
  assert.deepEqual(got(proj('py', ['requirements-dev.txt'])), [...PYPI].sort()); assert.deepEqual(got(proj('py2', ['requirements/base.txt'])), [...PYPI].sort())
  assert.deepEqual(got(proj('uvlock', ['uv.lock'])), [...PYPI].sort()); assert.deepEqual(got(proj('rs', ['Cargo.toml'])), [...CRATES].sort())
  const mono = proj('mono', ['api/go.mod', 'web/package.json', 'services/ml/pyproject.toml'])
  assert.deepEqual(got(mono), [...GO, ...NPM, ...PYPI].sort(), 'each part\'s folder')
  assert.deepEqual(got(proj('deep', ['a/b/c/d/Cargo.toml'])), [...CRATES].sort(), 'four folders down')
  // What doesn't count: installed packages, build output, hidden folders (.claude holds the engineers' worktrees), and too deep
  const noise = proj('noise', ['main.py', 'pyproject.toml', 'node_modules/x/package.json', 'target/Cargo.toml', '.venv/lib/go.mod', '.claude/worktrees/T-01/package.json', 'a/b/c/d/e/go.mod'])
  assert.deepEqual(got(noise), [...PYPI].sort())
  // A ticket that adds the project's first go.mod has it in its worktree: its next start gets Go's mirror
  const wt = proj('noise/.claude/worktrees/T-02', ['go.mod']); assert.deepEqual(got(noise, wt), [...GO, ...PYPI].sort())
  // No package files at all: a new project, whose first ticket picks the language, gets every registry; another language's only, none
  assert.deepEqual(got(proj('empty', ['README.md'])), [...PACKAGE_REGISTRIES].sort()); assert.deepEqual(got(null), [...PACKAGE_REGISTRIES].sort())
  assert.deepEqual(got(proj('ruby', ['Gemfile', 'app.rb'])), []); assert.deepEqual(got(proj('java', ['pom.xml'])), [])
  // Through the settings: a Python project's engineer, and its Launch helper, reach PyPI and not Go's mirror or npm
  const py = proj('settings', ['pyproject.toml', 'tests/test_a.py'])
  for (const role of ['engineer', 'launcher'] as const) {
    const d: string[] = (buildSettings(role, 'tok', { agentDir: tmp, repoPath: py, worktreeName: 'T-09', repoAllowlist: ['api.example.com'], localPorts: [3091] }) as any)
      .sandbox.network.allowedDomains
    assert.deepEqual(d, [`127.0.0.1:${config.PORTS.hooks}`, '127.0.0.1:3091', 'localhost:3091', '[::1]:3091', ...PYPI, 'api.example.com'], role)
  }
  const both = (buildSettings('engineer', 'tok', { agentDir: tmp, repoPath: py, repoAllowlist: ['pypi.org'] }) as any).sandbox.network.allowedDomains
  assert.equal(both.filter((h: string) => h === 'pypi.org').length, 1, 'once')
})

test('Bug 494: the sandbox hides Claude Code\'s logins and HQ\'s ids from an agent\'s commands, a second layer under the clean start', () => {
  const names = (buildSettings('engineer', 'tok', { agentDir: tmp }) as any).sandbox.credentials.envVars
  for (const n of ['HQ_AGENT_ID', 'HQ_BACKEND', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'GH_TOKEN', 'GITHUB_TOKEN']) {
    assert.ok(names.some((x: any) => x.name === n && x.mode === 'deny'), n)
  }
})

// Bug 529: a command that reached HQ's tmux server could type into the TPM, which has no sandbox, and read any agent's screen. Claude Code's sandbox
// refuses every Unix socket unless a setting opens them, and takes that setting from the user's own settings too (engineers load them). Bug 530: the
// Keychain is shut to their commands because they read nothing in home (blockReadsOutsideWorkingDirectories): its files are there.
test('Bugs 529, 530: engineers\' and the Launch helper\'s commands get no Unix socket outside the sandbox, nor the Keychain\'s files, nor a command outside it', () => {
  const keychains = path.join(os.homedir(), 'Library', 'Keychains')
  for (const role of ['engineer', 'launcher'] as const) {
    const s = buildSettings(role, 'tok', { agentDir: tmp }) as any
    assert.equal(s.sandbox.network.allowAllUnixSockets, false, `${role}: said, so a user's own true is overruled`)
    assert.equal('allowMachLookup' in s.sandbox.network, false, role)
    assert.deepEqual(s.sandbox.network.allowUnixSockets, [], `${role}: no worktree, no temp folder: no socket (Bug 561)`)
    assert.equal(s.sandbox.allowUnsandboxedCommands, false, role); assert.equal(s.permissions.blockReadsOutsideWorkingDirectories, true, role)
    const reads: string[] = s.sandbox.filesystem.allowRead
    assert.ok(!reads.some((p) => keychains === p || keychains.startsWith(`${p}/`) || p.startsWith(`${keychains}/`)), `${role}: ${reads.join(' ')}`)
  }
})

// Bug 561: a project whose tests listen on a Unix socket got "listen EPERM" in an engineer's sandbox. Claude Code 2.1.322 makes each allowUnixSockets entry
// a macOS `subpath` rule for bind and connect (a real engineer's own sockets there then worked; links, `..` and hard links out of them, HQ's tmux server
// and other programs' sockets stayed refused); Linux ignores the list. So: the session's own worktree and temp folder, by their real paths, and no more.
test('Bug 561: engineers\' and helpers\' commands may use Unix sockets in their own worktree and temp folder, never elsewhere nor in HQ\'s tmux folder', () => {
  const realRepo = fs.mkdtempSync(path.join(tmp, 'b561-')), repo = path.join(tmp, 'b561-link'); fs.symlinkSync(realRepo, repo) // a linked spelling
  const own = fs.mkdtempSync(path.join(tmp, 'b561tmp-')), ownLink = path.join(tmp, 'b561tmp-link'); fs.symlinkSync(own, ownLink)
  const wt = path.join(fs.realpathSync(realRepo), '.claude', 'worktrees', 'eng-1'), other = path.join(path.dirname(wt), 'eng-2')
  fs.mkdirSync(wt, { recursive: true }); fs.mkdirSync(other)
  const socks = (role: 'engineer' | 'launcher', tmpDir?: string) =>
    (buildSettings(role, 'tok', { agentDir: tmp, repoPath: repo, worktreeName: 'eng-1', ...(tmpDir ? { tmpDir } : {}) }) as any).sandbox.network
  const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR }
  try {
    delete process.env.TMUX; process.env.TMUX_TMPDIR = path.join(tmp, 'b561-tmux')
    for (const role of ['engineer', 'launcher'] as const) {
      const n = socks(role, ownLink)
      assert.deepEqual(n.allowUnixSockets, [wt, fs.realpathSync(own)], role); assert.equal(n.allowAllUnixSockets, false, role)
      // must NOT catch: what isn't the session's own stays shut (no entry holds it)
      const holds = (p: string) => n.allowUnixSockets.some((d: string) => p === d || p.startsWith(`${d}/`))
      for (const p of [fs.realpathSync(realRepo), other, os.homedir(), '/tmp', '/private/tmp', ENGINEER_CACHE, fs.realpathSync(process.env.HQ_HOME!), '/var/run/docker.sock'])
        assert.equal(holds(p), false, `${role}: ${p}`)
      // with no temp folder of its own (agents.ts agentTmp found something else there), its commands' TMPDIR is Claude Code's shared one: left out
      assert.deepEqual(socks(role).allowUnixSockets, [wt], role)
    }
    // HQ's own tmux folder in one of them (TMUX_TMPDIR, or the tmux HQ runs in): that folder is left out, the other kept
    process.env.TMUX_TMPDIR = own; assert.deepEqual(socks('engineer', own).allowUnixSockets, [wt])
    process.env.TMUX = `${path.join(wt, 'tmux-1', 'default')},1,0`; assert.deepEqual(socks('engineer', own).allowUnixSockets, [fs.realpathSync(own)])
  } finally { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v }
  // The TPM and the Architect run no commands: no sandbox, so nothing to open
  for (const role of ['tpm', 'architect'] as const) assert.equal((buildSettings(role, 'tok', { agentDir: tmp, repoPath: repo, tmpDir: own }) as any).sandbox, undefined, role)
})

test('Bugs 518, 531: the sandbox shuts the project\'s secret files (main checkout and worktree, both spellings); the branch\'s own .env.example stays readable', async () => {
  const { secretDenyReads, trackedSecrets, PROJECT_SECRET_GLOBS } = await import('./roles.ts')
  const real = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'b518-'))), repo = path.join(tmp, 'b518-link'); fs.symlinkSync(real, repo)
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: real })
  g('init', '-q', '-b', 'main')
  const put = (root: string, f: string, s = 'x') => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), s) }
  put(real, '.gitignore', '.env\n.env.local\n.npmrc\nsecrets/\n.claude/\n'); put(real, '.env.example', 'API_KEY='); put(real, 'api/.env.test', 'T=1')
  put(real, 'README.md'); put(real, 'secrets.py'); fs.symlinkSync('README.md', path.join(real, '.env.sym')) // a link git tracks: never opened by its name
  g('add', '-A'); g('commit', '-qm', 'init'); g('worktree', 'add', '-q', '-b', 't1', path.join(real, '.claude', 'worktrees', 'T-1'))
  const wt = path.join(real, '.claude', 'worktrees', 'T-1')
  for (const root of [real, wt]) { put(root, '.env', 'SECRET'); put(root, '.env.local', 'SECRET'); put(root, 'secrets/key.txt', 'SECRET'); put(root, '.npmrc', 'x') }
  for (const role of ['engineer', 'launcher'] as const) {
    const fsys = (buildSettings(role, 'tok', { agentDir: tmp, repoPath: repo, worktreeName: 'T-1' }) as any).sandbox.filesystem
    for (const r of [repo, real]) for (const glob of PROJECT_SECRET_GLOBS) assert.ok(fsys.denyRead.includes(`${r}/${glob}`), `${role} ${r}/${glob}`)
    // the globs, read as the sandbox reads them (`**` crosses dot folders): the worktree's copies and the main checkout's own, never an ordinary file
    const re = (p: string) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\0').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replaceAll('\0', '(?:.*/)?')}$`)
    const shut = (f: string) => fsys.denyRead.some((p: string) => re(p).test(f))
    for (const f of ['.env', '.env.local', 'secrets/key.txt', 'api/.env.test', '.claude/worktrees/T-1/.env', '.claude/worktrees/T-1/secrets/key.txt']) {
      assert.ok(shut(path.join(real, f)) && shut(path.join(repo, f)), `${role} ${f}`)
    }
    for (const f of ['README.md', 'secrets.py', 'src/env.ts', '.claude/worktrees/T-1/app.js']) assert.ok(!shut(path.join(real, f)), `${role} not ${f}`)
    // what git holds anyway may be read (else `git add -A` died on "unable to stat '.env.example'"), by both spellings; never an untracked file or a link
    for (const f of ['.env.example', 'api/.env.test']) assert.ok(fsys.allowRead.includes(path.join(wt, f)), `${role} ${f}`)
    for (const f of ['.env', '.env.local', 'secrets/key.txt', '.npmrc', '.env.sym']) assert.ok(!fsys.allowRead.some((p: string) => p.endsWith(`/T-1/${f}`)), `${role} not ${f}`)
    assert.ok(!fsys.allowRead.some((p: string) => p.startsWith(`${real}/.env`) || p.startsWith(`${repo}/.env`)), 'nothing of the main checkout\'s')
  }
  const lw = path.join(tmp, 'b518-wtlink'); fs.symlinkSync(wt, lw) // a worktree reached through a link: its files by both spellings
  assert.deepEqual(trackedSecrets(lw).sort(), [path.join(lw, '.env.example'), path.join(wt, '.env.example'), path.join(lw, 'api/.env.test'), path.join(wt, 'api/.env.test')].sort())
  assert.deepEqual(trackedSecrets(path.join(tmp, 'b518-none')), []); assert.deepEqual(trackedSecrets(null), []); assert.deepEqual(secretDenyReads(undefined), [])
  // the same settings on Linux and a Mac (nothing here depends on the platform); the TPM and Architect have no sandbox, as before
  assert.equal((buildSettings('tpm', 'tok', { agentDir: tmp, repoPath: repo }) as any).sandbox, undefined)
})

test('Bug 558: an engineer\'s own secret-named files in its worktree open to its sandbox (git add -A), nobody else\'s; the file tools still refuse them', async () => {
  const { secretReadRules, ownSecretReads, PROJECT_SECRET_GLOBS } = await import('./roles.ts')
  const real = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'b558-'))), repo = path.join(tmp, 'b558-link'); fs.symlinkSync(real, repo)
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: real })
  const wts = path.join(real, '.claude', 'worktrees'), wt = path.join(wts, 'T-1'); fs.mkdirSync(wt, { recursive: true })
  // Claude Code 2.1.322's sandbox on a Mac, as read from the profile it gave sandbox-exec (2026-12-04): a glob turns into a regex (a trailing `/**`
  // dropped; `**/` any folders, `*` within a name), a deny one shutting all under what it names too. A deny glob is opened again only for an allow glob
  // whose path, wildcards read as plain letters, the deny matches; a deny without wildcards (a relative `Read(.env)`) for none.
  const rx = (g: string, deny: boolean) => new RegExp(`^${g.replace(/\/\*\*$/, '').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\0')
    .replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replaceAll('\0', '(?:.*/)?')}${deny ? '(?:/.*)?' : ''}$`)
  const asText = (g: string) => g.replace(/[*?]+/g, 'x')
  for (const role of ['engineer', 'launcher'] as const) {
    const s = buildSettings(role, 'tok', { agentDir: tmp, repoPath: repo, worktreeName: 'T-1' }) as any
    const reads = s.permissions.deny.filter((r: string) => r.startsWith('Read(')).map((r: string) => r.slice(5, -1))
    // no relative rule (it became a sandbox rule on the worktree that no allow opens); the worktree and the project by their paths, both spellings
    for (const r of ['.env', '.env.*', '**/secrets/**']) assert.ok(!reads.includes(r), `${role} ${r}`)
    for (const r of secretReadRules([repo, wt], false)) assert.ok(s.permissions.deny.includes(r), `${role} ${r}`)
    const denies = [...s.sandbox.filesystem.denyRead, ...reads.filter((r: string) => r.startsWith('//')).map((r: string) => r.slice(1))]
    assert.ok(denies.every((d: string) => d.includes('*') || !d.startsWith(real) && !d.startsWith(repo)), `${role}: only globs on the project`)
    const allows: string[] = s.sandbox.filesystem.allowRead
    for (const g of ownSecretReads(repo, 'T-1')) assert.ok(allows.includes(g), `${role} ${g}`)
    const open = (f: string) => denies.filter((d: string) => rx(d, true).test(f))
      .every((d: string) => allows.some((a) => rx(a, false).test(f) && rx(d, true).test(asText(a))))
    // what the engineer makes in its worktree, by both spellings: readable, so `git add -A`, cat, its tests and rm work
    for (const f of ['.env', '.env.new', '.env.test', 'api/.env.test', 'tmp/secrets/fixture.txt', 'secrets', 'config/secrets/a/b.json', '.env.d/x']) {
      for (const root of [wt, path.join(repo, '.claude', 'worktrees', 'T-1')]) {
        assert.ok(denies.some((d: string) => rx(d, true).test(path.join(root, f))), `${role} ${f} is a secret name`)
        assert.ok(open(path.join(root, f)), `${role} ${root} ${f}`)
      }
    }
    // what stays shut: the main checkout's, another worktree's (one whose name starts the same too), HQ's test checkout of the ticket
    for (const f of ['.env', 'api/.env.local', 'secrets/key.txt', '.claude/worktrees/T-10/.env', '.claude/worktrees/hq-test-T-1/.env', '.claude/worktrees/T-2/secrets/k']) {
      for (const root of [real, repo]) assert.ok(!open(path.join(root, f)), `${role} not ${root} ${f}`)
    }
  }
  // the file tools: every secret file of the project, the worktree's own too, stays behind Bug 511's Read rules (absolute ones, any depth)
  const eng = (buildSettings('engineer', 'tok', { agentDir: tmp, repoPath: repo, worktreeName: 'T-1' }) as any).permissions.deny
  for (const g of PROJECT_SECRET_GLOBS) assert.ok(eng.includes(`Read(//${wt}/${g})`) && eng.includes(`Read(//${real}/${g})`), g)
  // no worktree (a session HQ starts in a folder of its own): the relative rules as before, and nothing opened
  const bare = buildSettings('engineer', 'tok', { agentDir: tmp, repoPath: repo }) as any
  assert.ok(bare.permissions.deny.includes('Read(.env)')); assert.deepEqual(ownSecretReads(repo, undefined), []); assert.deepEqual(ownSecretReads(undefined, 'T-1'), [])
  assert.ok(!bare.sandbox.filesystem.allowRead.some((a: string) => a.includes('.env')))
  for (const role of ['tpm', 'architect'] as const) assert.ok((buildSettings(role, 'tok', { agentDir: tmp, repoPath: repo }) as any).permissions.deny.includes('Read(.env)'), role)
})

test('Bug 522: every address HQ gives an agent for its hooks and tools servers names a host those servers take', async () => {
  const { buildMcp } = await import('./roles.ts'); const { agentRefusal } = await import('./uiguard.ts')
  const { hooks, mcp } = config.PORTS
  const given = (text: string) => [...text.matchAll(/https?:\/\/([^/\s'"\\]+)/g)].map((m) => m[1]!)
  const ok = (host: string, why: string) => {
    const port = Number(/:(\d+)$/.exec(host)?.[1])
    if (port === hooks || port === mcp) assert.equal(agentRefusal({ method: 'POST', headers: { host } }, port), null, `${why}: ${host}`)
  }
  // the settings and MCP config each role starts with: http hooks, the command hooks' URLs, the relay's
  let seen = 0
  for (const role of ['tpm', 'architect', 'engineer', 'launcher', 'tester'] as const) {
    for (const h of given(JSON.stringify(buildSettings(role, 'tok', { agentDir: tmp })))) { ok(h, role); seen++ }
  }
  for (const h of given(JSON.stringify(buildMcp(path.join(tmp, 'token'))))) { ok(h, 'mcp.json'); seen++ }
  assert.ok(seen >= 6, `found ${seen} addresses`)
  // and in the source: the mod's HQ_BACKEND, tmux's hooks (agents.ts), anything new that names either port
  const dir = new URL('.', import.meta.url)
  for (const f of fs.readdirSync(dir).filter((n) => /\.(ts|mjs)$/.test(n) && !n.endsWith('.test.ts'))) {
    const src = fs.readFileSync(new URL(f, dir), 'utf8')
    for (const m of src.matchAll(/https?:\/\/([^/\s'"`$]*):\$\{PORTS\.(hooks|mcp)\}/g)) ok(`${m[1]}:${config.PORTS[m[2] as 'hooks' | 'mcp']}`, f)
  }
})

// Bug 563: Claude Code's sandbox refuses to create any folder above a path it shuts (real 2.1.322 on a Mac: `mkdir .github` "Operation not permitted" in a
// project with none), so HQ makes `.github` in the worktree before an engineer starts; `.github/workflows` stays shut by both rules
test('Bug 563: HQ makes .github in the worktree (never through a link), git doesn\'t see it, and workflows stay shut', async () => {
  const { makeProtectedParents, sessionWorktree } = await import('./roles.ts')
  const real = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'b563-'))), repo = path.join(tmp, 'b563-link'); fs.symlinkSync(real, repo)
  const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...a], { cwd }).toString()
  g(real, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(real, 'a.txt'), 'x'); g(real, 'add', '-A'); g(real, 'commit', '-qm', 'init')
  const wt = path.join(real, '.claude', 'worktrees', 'T-1'); g(real, 'worktree', 'add', '-q', '-b', 'hq/f/T-1', wt, 'main')
  assert.equal(sessionWorktree(repo, 'T-1'), wt)
  assert.deepEqual(makeProtectedParents(repo, 'T-1', []), [])
  assert.ok(fs.lstatSync(path.join(wt, '.github')).isDirectory(), '.github made')
  assert.ok(!fs.existsSync(path.join(wt, '.github', 'workflows')), 'never the protected folder itself')
  assert.equal(g(wt, 'status', '--porcelain'), '', 'an empty folder: git sees nothing')
  assert.deepEqual(makeProtectedParents(repo, 'T-1', []), [], 'again: nothing to do')
  const s = buildSettings('engineer', 'tok', { agentDir: tmp, repoPath: repo, worktreeName: 'T-1' }) as any
  assert.ok(s.permissions.deny.includes('Edit(.github/workflows/**)')); assert.ok(s.sandbox.filesystem.denyWrite.includes(path.join(wt, '.github', 'workflows')))
  assert.ok(!s.sandbox.filesystem.denyWrite.includes(path.join(wt, '.github')) && !s.permissions.deny.some((r: string) => /^Edit\(\.github(\/\*\*)?\)$/.test(r)), '.github itself writable')
  // workflows allowed for the ticket: nothing to make
  const wt2 = path.join(real, '.claude', 'worktrees', 'T-2'); g(real, 'worktree', 'add', '-q', '-b', 'hq/f/T-2', wt2, 'main')
  assert.deepEqual(makeProtectedParents(repo, 'T-2', ['.github/workflows/**']), []); assert.ok(!fs.existsSync(path.join(wt2, '.github')))
  // a project's own .github that is a link or a file is left as it is, and said
  const away = path.join(tmp, 'b563-away'); fs.mkdirSync(away); fs.symlinkSync(away, path.join(wt2, '.github'))
  assert.deepEqual(makeProtectedParents(repo, 'T-2', []), ['.github']); assert.deepEqual(fs.readdirSync(away), [], 'nothing made through the link')
  fs.unlinkSync(path.join(wt2, '.github')); fs.writeFileSync(path.join(wt2, '.github'), 'x')
  assert.deepEqual(makeProtectedParents(repo, 'T-2', []), ['.github']); assert.equal(fs.readFileSync(path.join(wt2, '.github'), 'utf8'), 'x')
  // no worktree yet, or a worktree that is a link: nothing made
  assert.deepEqual(makeProtectedParents(repo, 'T-9', []), []); assert.ok(!fs.existsSync(path.join(real, '.claude', 'worktrees', 'T-9')))
  const elsewhere = path.join(tmp, 'b563-elsewhere'); fs.mkdirSync(elsewhere); fs.symlinkSync(elsewhere, path.join(real, '.claude', 'worktrees', 'T-3'))
  assert.deepEqual(makeProtectedParents(repo, 'T-3', []), []); assert.deepEqual(fs.readdirSync(elsewhere), [])
})

// Bug 564: with a `**/CLAUDE.md` sandbox rule an engineer's npm install left out a package's CLAUDE.md (real 2.1.322: "npm warn tar TAR_ENTRY_ERROR
// EPERM", exit 0). The sandbox rules now name the project's own folders (projectfolders.ts); the Edit rules are the bare names (any depth for the
// Write and Edit tools, the top only in the sandbox)
test('Bug 564: CLAUDE.md files and plugins: sandbox rules by the project\'s own folders, Edit rules by name; no git list keeps the old rules', () => {
  const real = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'b564-'))), repo = path.join(tmp, 'b564-link'); fs.symlinkSync(real, repo)
  const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...a], { cwd })
  g(real, 'init', '-q', '-b', 'main')
  for (const [f, t] of Object.entries({ 'package.json': '{}', '.gitignore': 'node_modules/\n', 'src/a.js': 'x', 'web/package.json': '{}', 'web/src/b.js': 'x',
    'web/src/CLAUDE.md': 'x' })) {
    fs.mkdirSync(path.dirname(path.join(real, f)), { recursive: true }); fs.writeFileSync(path.join(real, f), t)
  }
  g(real, 'add', '-A'); g(real, 'commit', '-qm', 'init')
  const wt = path.join(real, '.claude', 'worktrees', 'T-1'); g(real, 'worktree', 'add', '-q', '-b', 'hq/f/T-1', wt, 'main')
  fs.mkdirSync(path.join(wt, 'node_modules', 'pkg'), { recursive: true })
  for (const role of ['engineer', 'launcher'] as const) {
    const s = buildSettings(role, 'tok', { agentDir: tmp, repoPath: repo, worktreeName: 'T-1' }) as any
    const deny: string[] = s.permissions.deny, write: string[] = s.sandbox.filesystem.denyWrite
    for (const r of ['Edit(CLAUDE.md)', 'Edit(CLAUDE.local.md)', 'Edit(.claude-plugin)']) assert.ok(deny.includes(r), `${role} ${r}`)
    assert.ok(!deny.some((r) => r.includes('**/CLAUDE') || r.includes('**/.claude-plugin')), `${role}: no Edit rule for every depth (Claude Code makes it a sandbox one)`)
    const rel = write.filter((p) => /CLAUDE|claude-plugin/.test(p)).map((p) => path.relative(wt, p))
    assert.deepEqual(rel, ['.claude-plugin', '[w]eb/.claude-plugin', '[s]rc/**/.claude-plugin', '[w]eb/src/**/.claude-plugin', 'CLAUDE.md', 'CLAUDE.local.md',
      '[w]eb/CLAUDE.md', '[w]eb/CLAUDE.local.md', '[s]rc/**/CLAUDE.md', '[s]rc/**/CLAUDE.local.md', '[w]eb/src/**/CLAUDE.md', '[w]eb/src/**/CLAUDE.local.md',
      // each one the project has now by its own path too, on both systems (Linux's sandbox may skip a glob; Bug 588: the path keeps its folders in place)
      'web/src/CLAUDE.md'], role)
    assert.ok(write.every((d) => d.startsWith(wt + path.sep) || !/CLAUDE|claude-plugin/.test(d)), 'nothing outside its own worktree')
    assert.ok(deny.includes('Edit(.github/workflows/**)') && write.includes(path.join(wt, '.github', 'workflows')), 'the other kinds as before')
  }
  // allowed for the ticket: none of it
  const ok = buildSettings('engineer', 'tok', { agentDir: tmp, repoPath: repo, worktreeName: 'T-1', editOverrides: ['CLAUDE.md', '**/.claude-plugin/**'] }) as any
  assert.ok(!ok.permissions.deny.some((r: string) => /CLAUDE|claude-plugin/.test(r)) && !ok.sandbox.filesystem.denyWrite.some((d: string) => /CLAUDE|claude-plugin/.test(d)))
  // a folder name HQ can't put in a rule, or no worktree list: the rules for every depth, as before
  fs.mkdirSync(path.join(wt, 'odd[1]')); fs.writeFileSync(path.join(wt, 'odd[1]', 'a.js'), 'x')
  const old = buildSettings('engineer', 'tok', { agentDir: tmp, repoPath: repo, worktreeName: 'T-1' }) as any
  assert.ok(old.permissions.deny.includes('Edit(**/CLAUDE.md)') && old.sandbox.filesystem.denyWrite.includes(path.join(wt, '**/CLAUDE.md')))
  assert.ok(old.permissions.deny.includes('Edit(**/.claude-plugin/**)'))
  const none = buildSettings('engineer', 'tok', { agentDir: tmp, repoPath: repo, worktreeName: 'T-9' }) as any
  assert.ok(none.permissions.deny.includes('Edit(**/CLAUDE.md)') && none.sandbox.filesystem.denyWrite.includes(path.join(real, '.claude', 'worktrees', 'T-9', '**/CLAUDE.md')))
})

test('Bug 562: engineers\' and the Launch helper\'s Go builds stamp no commit, and Go may read its own counters folder, never write it', () => {
  // the folder on each system: a Mac's Application Support, else XDG_CONFIG_HOME when it is a full path, else ~/.config
  assert.equal(goTelemetryDir('darwin', '/h', '/x'), '/h/Library/Application Support/go/telemetry')
  // XDG_CONFIG_HOME unset: an undefined argument takes its default, process.env.XDG_CONFIG_HOME, which GitHub's Linux runners set (/home/runner/.config)
  const xdg = process.env.XDG_CONFIG_HOME; delete process.env.XDG_CONFIG_HOME
  try { assert.equal(goTelemetryDir('linux', '/h', undefined), '/h/.config/go/telemetry') } finally { if (xdg !== undefined) process.env.XDG_CONFIG_HOME = xdg }
  assert.equal(goTelemetryDir('linux', '/h', '/x/cfg'), '/x/cfg/go/telemetry')
  assert.equal(goTelemetryDir('linux', '/h', 'rel'), '/h/.config/go/telemetry')
  const saved = { GOFLAGS: process.env.GOFLAGS, HQ_AGENT_ENV: process.env.HQ_AGENT_ENV, HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
  try {
    const h = path.join(tmp, 'b562home'); fs.mkdirSync(h, { recursive: true }); process.env.HOME = h; process.env.XDG_CONFIG_HOME = path.join(h, 'xdg')
    delete process.env.HQ_AGENT_ENV; process.env.GOFLAGS = '-mod=vendor' // the user's own, not passed on: not the engineer's
    const dir = goTelemetryDir(), linked = path.join(h, 'linked-telemetry')
    for (const role of ['engineer', 'launcher'] as const) {
      const s = buildSettings(role, 'tok', { agentDir: tmp }) as any
      assert.equal(s.env.GOFLAGS, '-buildvcs=false', role)
      // what it must not catch: no Go here, nothing more to read, and nothing of Go's is ever writable
      assert.ok(!s.sandbox.filesystem.allowRead.some((r: string) => r.includes(`${path.sep}go${path.sep}`)), role)
    }
    fs.mkdirSync(linked, { recursive: true }); fs.mkdirSync(path.dirname(dir), { recursive: true }); fs.symlinkSync(linked, dir)
    for (const role of ['engineer', 'launcher'] as const) {
      const f = (buildSettings(role, 'tok', { agentDir: tmp }) as any).sandbox.filesystem
      assert.ok(f.allowRead.includes(dir) && f.allowRead.includes(fs.realpathSync(linked)), role) // both spellings
      assert.ok(!f.allowRead.includes(path.dirname(dir)) && !f.allowRead.includes(h), role) // the counters only: not Go's settings file beside them
      assert.ok(!f.allowWrite.some((w: string) => w.startsWith(h)), role)
    }
    process.env.HQ_AGENT_ENV = 'GOFLAGS' // passed on by the user: theirs first, HQ's last (Go takes the last of a flag given twice)
    assert.equal((buildSettings('engineer', 'tok', { agentDir: tmp }) as any).env.GOFLAGS, '-mod=vendor -buildvcs=false')
    assert.deepEqual(goEnv({ HQ_AGENT_ENV: 'GOFLAGS' }), { GOFLAGS: '-buildvcs=false' }) // passed on but unset
    assert.equal((buildSettings('tpm', 'tok', { agentDir: tmp }) as any).env, undefined) // the TPM runs no commands
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
})

test('Bug 555: an engineer has TaskStop, to stop a server it started with run_in_background, and its prompt says to use it, not kill', async () => {
  const { roleFlags, ENGINEER_TOOLS, ENGINEER_DISALLOWED } = await import('./roles.ts')
  const toolsOf = (f: string[]): string[] => f[f.indexOf('--tools') + 1]!.split(',')
  assert.ok(toolsOf(roleFlags('engineer', { worktreeName: 'eng-x', model: 'sonnet' })).includes('TaskStop')); assert.ok(!ENGINEER_DISALLOWED.includes('TaskStop'))
  const text = fs.readFileSync(path.join(import.meta.dirname, '..', 'roles', 'engineer.prompt.md'), 'utf8')
  assert.match(text, /start it with the Bash tool's run_in_background\. To stop it, or before you start it again, call TaskStop with the task ID/)
  assert.match(text, /Don't use `kill` or `pkill` on it/)
  // every Claude Code tool the prompt names (a CamelCase name: Bash, Read and the like read as plain words) is one the engineer has
  const builtIn = new Set([...ENGINEER_TOOLS, ...ENGINEER_DISALLOWED, 'TaskOutput', 'NotebookEdit', 'KillShell', 'TodoWrite'])
  const named = [...new Set(text.match(/\b[A-Z][a-z]+[A-Z]\w*\b/g) ?? [])].filter((w) => builtIn.has(w))
  assert.ok(named.includes('TaskStop') && named.includes('ExitPlanMode'), named.join(','))
  for (const w of named) assert.ok(ENGINEER_TOOLS.includes(w), `the engineer prompt names ${w}, which isn't in its --tools`)
  // not the Launch helper: it never restarts a test server, and HQ stops those (its prompt says so)
  assert.ok(!toolsOf(roleFlags('launcher', { worktreeName: 'launch-x', model: 'sonnet' })).includes('TaskStop'))
})
