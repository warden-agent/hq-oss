// Bug 512: HQ's home and what is in it are the owner's only (privatehome.ts), made so at each start and for what an earlier version left, and
// nothing outside it changes: not a link's target, not the user's repos (HQ sets no umask), not the user's home folder given as HQ_HOME.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b512-')))
process.env.HQ_HOME = path.join(tmp, 'fresh', 'hq') // a home that doesn't exist yet: config.ts makes it
const umaskBefore = process.umask()
const { PATHS } = await import('./config.ts')
const { db } = await import('./db.ts')
const { privateDb, tightenHome, writePrivate } = await import('./privatehome.ts')
after(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }) })

const mode = (p: string): number => fs.lstatSync(p).mode & 0o777
const put = (p: string, m: number, text = 'x'): string => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); fs.chmodSync(p, m); return p }

test('a new home: the folder and its first folders 0700, the database and its WAL files 0600, and no umask set', () => {
  for (const d of [PATHS.home, PATHS.agents, PATHS.logs, PATHS.bin, PATHS.roles, PATHS.workspaces]) assert.equal(mode(d), 0o700, d)
  db.exec('CREATE TABLE IF NOT EXISTS b512 (x); INSERT INTO b512 VALUES (1)') // WAL mode: SQLite makes -wal and -shm now
  for (const f of [PATHS.db, `${PATHS.db}-wal`, `${PATHS.db}-shm`]) assert.equal(mode(f), 0o600, f)
  assert.equal(process.umask(), umaskBefore, "HQ's code leaves the process's umask as the user had it")
  assert.deepEqual(tightenHome(PATHS.home), [], 'nothing left to tighten in a home HQ made')
})

test('a home an earlier version left readable: every loose file and folder tightened, owner bits kept (Claude Code stays executable)', () => {
  const home = path.join(tmp, 'old', 'hq'), outside = put(path.join(tmp, 'old', 'repo', 'index.js'), 0o644)
  const files = {
    db: put(path.join(home, 'hq.sqlite'), 0o644), wal: put(path.join(home, 'hq.sqlite-wal'), 0o644), log: put(path.join(home, 'logs', 'backend.log'), 0o644),
    claude: put(path.join(home, 'bin', 'claude-2.1.322'), 0o755), cmds: put(path.join(home, 'test-cmds.json'), 0o644),
    run: put(path.join(home, 'projects', 'r1', 'uitest', 'run1', 'api.jsonl'), 0o644), backup: put(path.join(home, 'backups', 'hq.sqlite.20261202'), 0o644),
    kept: put(path.join(home, 'agents', 'a1', 'token'), 0o600), note: put(path.join(home, 'archive', 'r1', 'SUMMARY.md'), 0o664),
  }
  fs.chmodSync(home, 0o755); fs.chmodSync(path.join(home, 'agents', 'a1'), 0o700); fs.chmodSync(path.join(home, 'agents'), 0o700)
  fs.symlinkSync(outside, path.join(home, 'projects', 'r1', 'link-to-repo')) // a link is never followed
  fs.symlinkSync(path.dirname(outside), path.join(home, 'workspaces-link'))
  const changed = tightenHome(home)
  assert.equal(mode(home), 0o700)
  for (const [k, f] of Object.entries(files)) assert.equal(mode(f), k === 'claude' ? 0o700 : 0o600, k)
  for (const d of ['logs', 'bin', 'projects', 'projects/r1/uitest/run1', 'backups', 'archive']) assert.equal(mode(path.join(home, d)), 0o700, d)
  assert.equal(mode(outside), 0o644, "a link's target outside the home is left alone"); assert.equal(mode(path.dirname(outside)), 0o755)
  assert.ok(!changed.includes(files.kept) && !changed.includes(path.join(home, 'agents')), 'what was private already is not counted')
  assert.ok(changed.includes(home) && changed.includes(files.log), changed.join('\n'))
  assert.deepEqual(tightenHome(home), [], 'twice changes nothing')
})

test("the user's home folder given as HQ's home is left as it is", () => {
  const was = process.env.HOME, fake = path.join(tmp, 'userhome'); put(path.join(fake, 'notes.txt'), 0o644); fs.chmodSync(fake, 0o755)
  process.env.HOME = fake
  try { assert.deepEqual(tightenHome(fake), []); assert.deepEqual(tightenHome(`${fake}/`), []) } finally { process.env.HOME = was }
  assert.equal(mode(fake), 0o755); assert.equal(mode(path.join(fake, 'notes.txt')), 0o644)
})

test('privateDb: an old 0644 database and its side files become 0600; a new one is made 0600', () => {
  const d = path.join(tmp, 'dbs'); fs.mkdirSync(d)
  const f = put(path.join(d, 'hq.sqlite'), 0o644, ''); put(`${f}-wal`, 0o644, ''); put(`${f}-shm`, 0o644, '')
  privateDb(f); for (const x of [f, `${f}-wal`, `${f}-shm`]) assert.equal(mode(x), 0o600, x)
  const n = path.join(d, 'new.sqlite'); privateDb(n); assert.equal(mode(n), 0o600); assert.equal(fs.statSync(n).size, 0)
})

test('writePrivate: the link file is 0600 and whole; a loose old one and a link in its place are replaced, never followed', () => {
  const d = path.join(tmp, 'link'); fs.mkdirSync(d)
  const f = path.join(d, 'ui-link'); writePrivate(f, 'http://127.0.0.1:1/?token=a\n')
  assert.equal(mode(f), 0o600); assert.equal(fs.readFileSync(f, 'utf8'), 'http://127.0.0.1:1/?token=a\n')
  fs.chmodSync(f, 0o644); writePrivate(f, 'b'); assert.equal(mode(f), 0o600); assert.equal(fs.readFileSync(f, 'utf8'), 'b')
  const target = put(path.join(tmp, 'elsewhere.txt'), 0o644, 'mine'); fs.rmSync(f); fs.symlinkSync(target, f)
  writePrivate(f, 'c'); assert.ok(!fs.lstatSync(f).isSymbolicLink()); assert.equal(fs.readFileSync(target, 'utf8'), 'mine'); assert.equal(mode(target), 0o644)
  assert.deepEqual(fs.readdirSync(d), ['ui-link'], 'no temp file left')
})

test("no HQ code sets a umask: it would reach the user's repos, worktrees and what agents write there", () => {
  const root = path.resolve(import.meta.dirname, '../..'), hits: string[] = []
  const files = [...fs.readdirSync(path.join(root, 'backend/src')).map((f) => `backend/src/${f}`), 'bin/start.mjs',
    ...fs.readdirSync(path.join(root, 'plugin'), { recursive: true }).map((f) => `plugin/${f}`)]
  for (const f of files) {
    if (!/\.(ts|mjs|js)$/.test(f) || f.endsWith('.test.ts')) continue
    if (/process\.umask\(\s*[^)\s]/.test(fs.readFileSync(path.join(root, f), 'utf8'))) hits.push(f)
  }
  assert.deepEqual(hits, [])
})
