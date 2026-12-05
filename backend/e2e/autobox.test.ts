// The Auto box on the built page, in HQ's own headless browser, with fake agents (see harness.ts): what it says about the project's test steps as a
// helper starts and ends while the box stays open. Where the page isn't built or the browser isn't on the machine (the Docker image has none) the test
// skips and says why, as uisweep.test.ts does.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import type { Browser } from 'playwright-core'
import { headlessShell } from '../src/smoke.ts'
import { startHq, waitFor, sh, type Hq } from './harness.ts'
import { watchPolicy } from './pagecsp.ts'

const EXE = headlessShell()
const SKIP = !fs.existsSync(path.resolve(import.meta.dirname, '../../frontend/dist/index.html')) ? 'the page is not built (npm --workspace frontend run build)'
  : !EXE ? "HQ's browser is not on this machine" : false
let hq: Hq, browser: Browser
before(async () => {
  if (SKIP) return
  hq = await startHq({ env: { HQ_LOOK_RUNNER: path.join(import.meta.dirname, 'fake-look.mjs'), HQ_UITEST_BROWSER_EXE: '/usr/bin/false' } })
  browser = await (await import('playwright-core')).chromium.launch({ executablePath: EXE! })
})
after(async () => { await browser?.close(); await hq?.stop() })

// Bug 464: the box asked HQ what it would do (auto-check) only as it opened. After Stop Claude, the stopped helper's folders count as looked at and
// no helper starts by itself, but the open box still said Claude would work the steps out "the first time HQ tests this project".
test('Bug 464: after Stop Claude the open Auto box\'s note says what HQ does now, without closing the box', { skip: SKIP }, async () => {
  const dir = hq.repo('b464split'), T = "const t=require('node:test'),a=require('node:assert');"
  const files = { 'frontend/package.json': JSON.stringify({ name: 'frontend', private: true, scripts: { test: 'node --test' } }),
    'frontend/ok.test.js': `${T}t.test('opens',()=>a.ok(1))\n`, 'backend/pyproject.toml': '[project]\nname = "api"\nversion = "0.1.0"\n',
    'backend/tests/test_app.py': 'def test_answers():\n    assert True\n' }
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text) }
  sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'frontend and backend')
  const repo = (await hq.api('repos', { path: dir })).json
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } }), refused = await watchPolicy(page) // Bug 506
  try {
    await page.addInitScript((id) => localStorage.setItem('hq.repo', id), repo.id)
    await page.goto(`http://127.0.0.1:${hq.ports.ui}/?token=${fs.readFileSync(path.join(hq.hqHome, 'ui-token'), 'utf8').trim()}`)
    await page.getByRole('switch').first().click()
    const box = page.locator('form[role="dialog"]'), note = box.getByRole('note').filter({ hasText: "HQ's own rules" })
    await note.getByText('Claude works the test steps out the first time HQ tests this project').waitFor()
    await box.getByRole('button', { name: 'Work it out now', exact: true }).click()
    await box.getByRole('button', { name: 'Stop Claude' }).click()
    await box.getByText("Claude didn't finish the test steps: You stopped Claude before it finished.").waitFor()
    await waitFor('the note to say what HQ does now', async () => /Write a command above that runs them too\.$/.test((await note.innerText()).split('\n')[0]!.trim()))
    assert.equal(await note.getByText('the first time HQ tests this project').count(), 0)
    const s = await waitFor('the helper to exit', async () => { const st = await hq.state(); return st.agents.every((a: any) => a.role !== 'launcher' || a.status === 'exited') && st })
    assert.equal(s.previews.find((x: any) => x.id === repo.id).test_steps.working, false)
    assert.deepEqual(refused(), [])
  } finally { await page.close() }
})

// Bug 475: the box had one busy flag, so the main button read "Saving…" while a Stop Claude or Work it out now request was on its way (and after the
// box already showed the helper stopped). Each request is held here at the page's network until the button pressed is checked, so no timing is involved.
test('Bug 475: only the button pressed in the Auto box says it is busy', { skip: SKIP }, async () => {
  const dir = hq.repo('b475busy'), T = "const t=require('node:test'),a=require('node:assert');"
  const files = { 'frontend/package.json': JSON.stringify({ name: 'frontend', private: true, scripts: { test: 'node --test' } }),
    'frontend/ok.test.js': `${T}t.test('opens',()=>a.ok(1))\n`, 'backend/pyproject.toml': '[project]\nname = "api"\nversion = "0.1.0"\n',
    'backend/tests/test_app.py': 'def test_answers():\n    assert True\n' }
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text) }
  sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'frontend and backend')
  const repo = (await hq.api('repos', { path: dir })).json
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } }), refused = await watchPolicy(page) // Bug 506
  // The next POST to repos/<id>/<what> waits until the returned call lets it through (or fails it, as a lost connection would)
  const hold = async (what: string): Promise<(how: 'go' | 'fail') => void> => {
    let let_: (how: 'go' | 'fail') => void = () => {}; const held = new Promise<'go' | 'fail'>((r) => { let_ = r })
    await page.route(`**/api/repos/${repo.id}/${what}`, async (route) => (await held) === 'go' ? route.continue() : route.abort(), { times: 1 })
    return let_
  }
  try {
    await page.addInitScript((id) => localStorage.setItem('hq.repo', id), repo.id)
    await page.goto(`http://127.0.0.1:${hq.ports.ui}/?token=${fs.readFileSync(path.join(hq.hqHome, 'ui-token'), 'utf8').trim()}`)
    await page.getByRole('switch').first().click()
    const box = page.locator('form[role="dialog"]'), main = box.locator('button[type="submit"]'), btn = (name: string) => box.getByRole('button', { name, exact: true })
    await btn('Work it out now').waitFor()
    // Work it out now: it says so itself; the main button is dimmed but doesn't claim a save
    let go = await hold('test-steps'); await btn('Work it out now').click(); await btn('Starting…').waitFor()
    assert.equal((await main.innerText()).trim(), 'Turn on auto'); assert.equal(await main.isDisabled(), true)
    go('go'); await btn('Stop Claude').waitFor()
    // Stop Claude: the same
    go = await hold('test-steps'); await btn('Stop Claude').click(); await btn('Stopping…').waitFor()
    assert.equal((await main.innerText()).trim(), 'Turn on auto'); assert.equal(await main.isDisabled(), true)
    go('go'); await box.getByText("Claude didn't finish the test steps: You stopped Claude before it finished.").waitFor()
    await waitFor('the box to be free again', async () => !(await main.isDisabled()))
    assert.equal(await btn('Stopping…').count(), 0)
    // The main button's own save still says "Saving…" (failed here, so auto mode stays off and the box stays open)
    go = await hold('auto'); await main.click(); await btn('Saving…').waitFor(); go('fail'); await box.getByRole('alert').waitFor()
    assert.equal((await main.innerText()).trim(), 'Turn on auto')
    // Save command only: it says "Saving…" itself, the main button doesn't
    await box.getByLabel('Test command').fill('cd frontend && npm test')
    go = await hold('test-cmd'); await btn('Save command only').click(); await waitFor('Save command only to say it is saving',
      async () => (await box.locator('button[type="button"]', { hasText: 'Saving…' }).count()) === 1)
    assert.equal((await main.innerText()).trim(), 'Turn on auto')
    go('go'); await box.waitFor({ state: 'detached' })
    assert.equal((await hq.state()).repos.find((r: any) => r.id === repo.id).test_cmd, 'cd frontend && npm test')
    assert.deepEqual(refused(), [])
  } finally { await page.close() }
})
