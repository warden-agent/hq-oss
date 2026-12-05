// Bug 526: the page's "dismiss" for the test setup helper and the test steps helper names its project; one HQ doesn't have is refused, and nothing is
// written for it (a project folder under HQ's home). A real project's dismiss still marks it seen. Real SQLite in a temp HQ_HOME; no helper runs.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b526d-'))
process.env.HQ_HOME = path.join(root, 'hq')
after(() => fs.rmSync(root, { recursive: true, force: true }))
const { migrate, run } = await import('./db.ts')
migrate()
const { PATHS } = await import('./config.ts')
const { dismissSetup } = await import('./testsetup.ts')
const { dismissSteps } = await import('./teststeps.ts')
const { readSetup } = await import('./testsetupstore.ts')
const { readSteps } = await import('./teststepsstore.ts')

run("INSERT INTO repos(id, name, path, kind, default_branch, created_at) VALUES ('repo-b526', 'app', ?, 'local', 'main', ?)", root, Date.now())

test('a dismiss for a project HQ does not have is refused and writes nothing; a real one is marked seen', async () => {
  for (const id of ['repo-none', 'x'.repeat(40), '%2e%2e']) {
    await assert.rejects(dismissSetup(id), /unknown repo/, `setup ${id}`); await assert.rejects(dismissSteps(id), /unknown repo/, `steps ${id}`)
    assert.ok(!fs.existsSync(path.join(PATHS.projects, id)), id)
  }
  assert.equal((await dismissSetup('repo-b526')).seen, true); assert.equal(readSetup('repo-b526').seen, true) // what it must not catch
  assert.equal((await dismissSteps('repo-b526')).seen, true); assert.equal(readSteps('repo-b526').seen, true)
})
