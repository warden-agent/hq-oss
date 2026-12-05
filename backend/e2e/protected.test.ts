// Bug 487: an engineer's branch that changes protected files (Claude Code's settings and plugins, .mcp.json, git hooks, CI workflows, CLAUDE.md) is
// never pushed or merged unless the user allowed that kind of file for the ticket: open_pr refuses (nothing pushed), as do Make PR, the user's Merge
// (local and GitHub) and auto mode's merge (it parks the ticket). The ticket's notice says which files, and Allow on it is the user's say-so. Files that
// only look alike pass. The tests act as the engineer (fake Claude Code) and commit as it would; the sandbox's own refusal is checked on the real
// binary (a throwaway probe script), not here.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startHq, waitFor, sh, type Hq } from './harness.ts'

let hq: Hq, bin: string, state: string
before(async () => {
  bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-e2e-b487-'))); state = path.join(bin, 'gh-state.json')
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(import.meta.dirname, 'fake-gh.mjs'))} "$@"\n`, { mode: 0o755 })
  hq = await startHq({ env: { PATH: `${bin}:${process.env.PATH}`, FAKE_GH_STATE: state, HQ_GITHUB_ACCOUNT: 'hq-e2e-bot', HQ_AUTO_SOON_MS: '100', HQ_AUTO_TICK_MS: '500' } })
})
after(async () => { await hq?.stop(); fs.rmSync(bin, { recursive: true, force: true }) })

const BODY = 'Done.\n\n## Deviations from approved plan\nNone'
const tk = async (t: any) => (await hq.state()).tickets.find((x: any) => x.id === t.id)
const notices = async (t: any) => (await hq.state()).attention.filter((a: any) => a.kind === 'protected_files' && a.ticket_id === t.id && !a.resolved_at)
const engineer = (t: any) => waitFor(`an engineer on ${t.key}`, async () => (await hq.state()).agents.find((a: any) => a.role === 'engineer' && a.ticket_id === t.id &&
  a.status === 'working'))
const put = (dir: string, files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text) }
}
const commit = (dir: string, files: Record<string, string>, msg = 'work') => { put(dir, files); sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', msg) }
const allow = (t: any, kind: string, on = true) => hq.api(`tickets/${t.id}/protected`, { kind, allow: on })
async function openPr(e: any) {
  await hq.mcp(e.id, 'update_handoff', { kind: 'before_pr', text: 'done' }); return hq.mcp(e.id, 'open_pr', { title: 'Done', body: BODY })
}
/** A project whose main already has a CLAUDE.md and a CI workflow of its own, with one feature. */
async function project(name: string, files: Record<string, string> = {}) {
  const dir = hq.repo(name)
  commit(dir, { 'CLAUDE.md': '# Notes\n', '.github/workflows/ci.yml': 'on: push\n', ...files }, 'its own CI and notes')
  return { dir }
}
async function feature(dir: string, name: string) {
  const repo = (await hq.api('repos', { path: dir })).json
  const f = (await hq.api('features', { repoId: repo.id, title: name, request: `Build ${name}` })).json
  const ticket = async (title: string) => (await hq.api('tickets', { featureId: f.id, title, size: 'S', spec: `${title}.` })).json
  return { repo, f, ticket, wt: (t: any) => path.join(dir, '.claude', 'worktrees', t.key) }
}

test('Bug 487 (local repo): open_pr refuses protected files and says how to take them out; look-alikes pass; the user\'s Allow lets a ticket change them', async () => {
  const { dir } = await project('b487l'), p = await feature(dir, 'b487l')
  const t1 = await p.ticket('Notes')
  await hq.api(`tickets/${t1.id}/launch`, {}); const e1 = await engineer(t1)
  commit(p.wt(t1), { 'src/app.js': 'x\n', '.github/workflows/deploy.yml': 'on: push\n' })
  let r: any = await openPr(e1)
  assert.equal(r.isError, true, r.text)
  assert.match(r.text, /HQ won't push or merge your branch: it changes files HQ protects: \.github\/workflows\/deploy\.yml \(CI workflows \(\.github\/workflows\/\): GitHub runs them/)
  assert.match(r.text, /take them out \(git restore --staged --source=main -- '\.github\/workflows\/deploy\.yml'\), commit, then call open_pr again\. If it does, call report_blocked/)
  assert.notEqual((await tk(t1)).status, 'pr_ready')
  const [n] = await notices(t1)
  assert.match(n?.detail ?? '', /^T-01: its branch changes files HQ protects: \.github\/workflows\/deploy\.yml \(CI workflows/)
  const events = ((await hq.api(`agents/${e1.id}/events`)).json.events as any[]).map((x) => x.text)
  assert.ok(events.some((x) => /^HQ didn't push or merge T-01: its branch changes files HQ protects \(\.github\/workflows\/deploy\.yml\)/.test(x)), events.join('\n'))

  // What it must not catch: files that only look alike, and main's own CLAUDE.md and workflow, which the branch leaves alone
  sh(p.wt(t1), 'restore', '--staged', '--source=main', '--', '.github/workflows/deploy.yml'); fs.rmSync(path.join(p.wt(t1), '.github', 'workflows', 'deploy.yml'))
  commit(p.wt(t1), { '.github/dependabot.yml': 'version: 2\n', 'docs/CLAUDE.txt': 'x\n', 'src/claude/a.js': 'x\n', 'workflows/x.yml': 'x\n', 'claude.mdx': 'x\n',
    'notes/.claude.json.example': '{}\n' }, 'take it out')
  r = await openPr(e1); assert.equal(r.isError, false, r.text)
  assert.equal((await tk(t1)).status, 'pr_ready'); assert.deepEqual(await notices(t1), [], 'its notice went with the files')
  r = await hq.api(`tickets/${t1.id}/merge`, {}); assert.equal(r.status, 200, JSON.stringify(r.json))

  // A ticket whose job is its CLAUDE.md and Claude Code's settings: refused, then the user allows both kinds (the notice offers them)
  const t2 = await p.ticket('Rules')
  await hq.api(`tickets/${t2.id}/launch`, {}); const e2 = await engineer(t2)
  commit(p.wt(t2), { 'CLAUDE.md': '# Notes\nMore.\n', 'web/CLAUDE.md': 'web\n', '.claude/settings.json': '{}\n' })
  r = await openPr(e2); assert.equal(r.isError, true, r.text)
  const said = (await notices(t2))[0]?.detail ?? ''
  assert.match(said, /CLAUDE\.md, web\/CLAUDE\.md|\.claude\/settings\.json/); assert.match(said, /CLAUDE\.md files: /); assert.match(said, /Claude Code settings \(\.claude\/\): /)
  const told = async () => (await hq.state()).messages.filter((m: any) => m.from_id === 'hq' && m.to_id === e2.id && /allowed T-02/.test(m.body))
  assert.equal((await allow(t2, 'CLAUDE.md')).status, 200)
  assert.equal((await notices(t2)).length, 1, '.claude/ is still in the way'); assert.deepEqual(await told(), [], 'nothing it can act on yet')
  assert.equal((await allow(t2, '.claude/**')).status, 200)
  assert.deepEqual(await notices(t2), [])
  const [m] = await waitFor('the engineer to hear', async () => { const x = await told(); return x.length ? x : null })
  assert.equal(m.body, 'HQ: the user allowed T-02 to change Claude Code settings (.claude/). Call open_pr again.')
  assert.deepEqual(JSON.parse((await tk(t2)).edit_overrides), ['.claude/**', 'CLAUDE.md'])
  r = await openPr(e2); assert.equal(r.isError, false, r.text)

  // Taken back after open_pr: the user's Merge refuses it and changes nothing; allowed again, it merges
  assert.equal((await allow(t2, 'CLAUDE.md', false)).status, 200)
  const main = sh(dir, 'rev-parse', 'main')
  r = await hq.api(`tickets/${t2.id}/merge`, {}); assert.equal(r.status, 409)
  assert.match(r.json.error, /^HQ won't merge T-02: its branch changes files HQ protects: CLAUDE\.md, web\/CLAUDE\.md \(CLAUDE\.md files: .*\)\. If T-02 should change them, allow them on its notice/)
  assert.equal(sh(dir, 'rev-parse', 'main'), main); assert.equal((await notices(t2)).length, 1)
  assert.equal((await allow(t2, 'CLAUDE.md')).status, 200)
  r = await hq.api(`tickets/${t2.id}/merge`, {}); assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.equal(sh(dir, 'show', 'main:web/CLAUDE.md'), 'web')
  assert.equal((await allow(t2, 'CLAUDE.md', false)).status, 409, 'a merged ticket has nothing left to allow')
  assert.equal((await allow(t1, 'everything')).status, 409)

  // Allowed before its engineer starts: that engineer's sandbox lets it write them (and only them)
  const t3 = await p.ticket('CI'); assert.equal((await allow(t3, '.github/workflows/**')).status, 200)
  await hq.api(`tickets/${t3.id}/launch`, {}); const e3 = await engineer(t3)
  const s = JSON.parse(fs.readFileSync(path.join(hq.hqHome, 'agents', e3.id, 'settings.json'), 'utf8'))
  assert.ok(!s.permissions.deny.includes('Edit(.github/workflows/**)') && s.permissions.deny.includes('Edit(CLAUDE.md)'), s.permissions.deny.join(' '))
  const deny: string[] = s.sandbox.filesystem.denyWrite, wt3 = path.join(fs.realpathSync(dir), '.claude', 'worktrees', t3.key)
  assert.ok(deny.includes(path.join(wt3, 'CLAUDE.md')) && deny.includes(path.join(wt3, '.claude')), deny.join(' '))
  assert.ok(!deny.some((d) => d.includes('.github/workflows')), deny.join(' ')) // (a project folder named workflows/ gets its CLAUDE.md rule: Bug 564)
  // Bug 564: CLAUDE.md files by the project's own folders, so a package's own in node_modules installs; never one rule for every depth
  assert.ok(!deny.includes(path.join(wt3, '**/CLAUDE.md')) && deny.includes(path.join(wt3, '[s]rc/**/CLAUDE.md')), deny.join(' '))
  assert.ok(!s.permissions.deny.includes('Edit(**/CLAUDE.md)'), s.permissions.deny.join(' '))
  // Bugs 527, 528: and main, the user's checkout and what redirects git, in the repo's shared .git; never the ticket's own branch
  const dotGit = path.join(fs.realpathSync(dir), '.git')
  for (const p of ['refs/heads/main', 'HEAD', 'index', 'refs/tags', 'info']) assert.ok(deny.includes(path.join(dotGit, p)), p) // all there (Linux shuts only those)
  assert.ok(deny.includes(path.join(wt3, '.git')) && !deny.some((d) => d.startsWith(path.join(dotGit, 'refs', 'heads', 'hq'))), deny.join(' '))
  await hq.api(`agents/${e3.id}/stop`, {})
})

const gh = { read: () => JSON.parse(fs.readFileSync(state, 'utf8')), write: (s: unknown) => fs.writeFileSync(state, JSON.stringify(s)) }
const calls = () => { try { return fs.readFileSync(`${state}.log`, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) } catch { return [] } }

test('Bug 487 (GitHub repo): a refused open_pr pushes nothing; Make PR and Merge refuse a branch whose leave was taken back', async () => {
  const { dir } = await project('b487g'), bare = path.join(hq.root, 'bare', 'b487g.git')
  sh(hq.root, 'clone', '-q', '--bare', dir, bare)
  gh.write({ prs: {}, next: 1, bares: { 'e2e/b487g': bare } })
  sh(dir, 'remote', 'add', 'origin', 'git@github.com:e2e/b487g.git')
  fs.writeFileSync(path.join(hq.home, '.gitconfig'), `[url "file://${bare}"]\n\tinsteadOf = https://github.com/e2e/b487g.git\n`)
  const p = await feature(dir, 'b487g'); assert.equal(p.repo.kind, 'github')
  const t1 = await p.ticket('Hooks')
  await hq.api(`tickets/${t1.id}/launch`, {}); const e1 = await engineer(t1)
  commit(p.wt(t1), { 'a.txt': 'a\n', '.github/workflows/ci.yml': 'on: [push, pull_request]\n' })
  let r: any = await openPr(e1); assert.equal(r.isError, true, r.text)
  assert.equal(sh(bare, 'branch', '--list', 'hq/*'), '', 'nothing pushed')
  assert.ok(!calls().some((c) => c.includes('POST')))

  assert.equal((await allow(t1, '.github/workflows/**')).status, 200)
  r = await openPr(e1); assert.equal(r.isError, false, r.text)
  const t = await tk(t1); assert.equal(sh(bare, 'rev-parse', `refs/heads/${t.branch}`), sh(dir, 'rev-parse', `refs/heads/${t.branch}`)) // pushed now

  assert.equal((await allow(t1, '.github/workflows/**', false)).status, 200)
  r = await hq.api(`tickets/${t1.id}/make-pr`, {}); assert.equal(r.status, 409)
  assert.match(r.json.error, /^HQ won't open a PR for T-01: its branch changes files HQ protects: \.github\/workflows\/ci\.yml/)
  r = await hq.api(`tickets/${t1.id}/merge`, {}); assert.equal(r.status, 409)
  assert.match(r.json.error, /^HQ won't merge T-01: its branch changes files HQ protects: \.github\/workflows\/ci\.yml/)
  assert.ok(!calls().some((c) => c.includes('POST')), 'no PR opened'); assert.equal(gh.read().merged, undefined)
  await hq.api(`agents/${e1.id}/stop`, {})
})

test('Bug 487 (auto mode): a finished ticket whose protected files aren\'t allowed is parked, not merged; allowed, Try again merges it', async () => {
  const { dir } = await project('b487a', { 'package.json': JSON.stringify({ name: 'b487a', private: true, scripts: { test: 'node --test' } }),
    'test/ok.test.js': "require('node:test').test('ok',()=>{})\n" })
  const p = await feature(dir, 'b487a')
  await waitFor('the TPM', async () => (await hq.state()).agents.find((a: any) => a.id === p.f.tpm_agent_id && a.status === 'working'))
  const t1 = await p.ticket('Notes')
  await hq.api(`tickets/${t1.id}/launch`, {}); const e1 = await engineer(t1)
  assert.equal((await allow(t1, 'CLAUDE.md')).status, 200)
  commit(p.wt(t1), { 'CLAUDE.md': '# Notes\nAuto.\n' })
  await hq.hook(e1.id, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: `toolu_${e1.id}_1` }) // Bug 162
  const r = await openPr(e1); assert.equal(r.isError, false, r.text)
  assert.equal((await allow(t1, 'CLAUDE.md', false)).status, 200)
  const main = sh(dir, 'rev-parse', 'main')
  assert.equal((await hq.api(`repos/${p.repo.id}/auto`, { on: true })).status, 200)
  const parked = await waitFor('T-01 parked', async () => { const x = await tk(t1); return x?.auto_parked_why ? x : null }, 30_000)
  assert.match(parked.auto_parked_why, /^its branch changes files HQ protects: CLAUDE\.md \(CLAUDE\.md files: /)
  assert.equal(parked.status, 'pr_ready'); assert.equal(sh(dir, 'rev-parse', 'main'), main, 'nothing merged')
  assert.equal((await allow(t1, 'CLAUDE.md')).status, 200)
  assert.equal((await hq.api(`tickets/${t1.id}/auto-retry`, {})).status, 200)
  await waitFor('T-01 merged', async () => (await tk(t1))?.status === 'merged', 30_000)
  assert.equal(sh(dir, 'show', 'main:CLAUDE.md'), '# Notes\nAuto.')
  assert.equal((await hq.api(`repos/${p.repo.id}/auto`, { on: false })).status, 200)
})

// Bug 563: Claude Code's sandbox won't let an engineer make `.github` (it shuts every folder above .github/workflows), so HQ makes it, empty, in the
// worktree before the engineer starts. What the sandbox then lets through is checked on the real binary (with a throwaway probe)
test('Bug 563: in a project with no .github, the engineer\'s worktree has an empty one from the start, and an issue template passes open_pr', async () => {
  const dir = hq.repo('b563g'), p = await feature(dir, 'b563g')
  const t1 = await p.ticket('Templates')
  await hq.api(`tickets/${t1.id}/launch`, {}); const e1 = await engineer(t1)
  assert.ok(fs.lstatSync(path.join(p.wt(t1), '.github')).isDirectory()); assert.deepEqual(fs.readdirSync(path.join(p.wt(t1), '.github')), [])
  assert.equal(sh(p.wt(t1), 'status', '--porcelain'), '', 'git sees nothing'); assert.equal(fs.existsSync(path.join(dir, '.github')), false, 'the main checkout untouched')
  commit(p.wt(t1), { '.github/ISSUE_TEMPLATE/bug.md': 'bug\n', '.github/dependabot.yml': 'version: 2\n' })
  const r = await openPr(e1); assert.equal(r.isError, false, r.text); assert.equal((await tk(t1)).status, 'pr_ready')
  await hq.api(`agents/${e1.id}/stop`, {})
})
