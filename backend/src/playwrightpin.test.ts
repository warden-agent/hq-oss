// Bug 521: which Playwright HQ runs. HQ downloads one browser, the Chromium its own playwright-core names (smoke.ts shellDir, ensureBrowser), and hands it
// by path to the UI tester's Playwright MCP (uitester.ts, --executable-path), whose own Playwright is pinned by @playwright/mcp and is always a nightly
// build. So the two must name the same Chromium, or the tester drives a browser its Playwright wasn't built for, or a second one is downloaded.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const req = createRequire(import.meta.url)
type Pkg = { version: string; dependencies?: Record<string, string> }
const pkgAt = (dir: string): Pkg => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as Pkg
/** The folder of playwright-core as Node finds it from `from` (a file). */
const coreFrom = (from: string): string => path.dirname(createRequire(from).resolve('playwright-core/package.json'))
const shell = (core: string): string | undefined => (JSON.parse(fs.readFileSync(path.join(core, 'browsers.json'), 'utf8')) as
  { browsers: { name: string; revision: string }[] }).browsers.find((b) => b.name === 'chromium-headless-shell')?.revision

const hqCore = coreFrom(import.meta.filename), mcp = path.dirname(req.resolve('@playwright/mcp/package.json'))
/** Every playwright-core the MCP loads: its own, and the one its `playwright` package loads. */
const mcpCores = [coreFrom(path.join(mcp, 'cli.js')), coreFrom(createRequire(path.join(mcp, 'cli.js')).resolve('playwright/package.json'))]

test('the UI tester\'s Playwright MCP drives the same Chromium HQ downloads: one browser, the one its Playwright was built for', () => {
  const ours = shell(hqCore); assert.ok(ours, 'playwright-core names no headless Chromium')
  for (const c of mcpCores) assert.equal(shell(c), ours, `${path.relative(mcp, c) || c} (Playwright ${pkgAt(c).version}) names another Chromium than HQ's playwright-core ${pkgAt(hqCore).version}`)
})

test('HQ\'s own playwright-core is a release, pinned exactly; @playwright/mcp is pinned exactly too', () => {
  const root = pkgAt(path.join(import.meta.dirname, '..', '..')).dependencies ?? {}
  assert.match(root['playwright-core'] ?? '', /^\d+\.\d+\.\d+$/, 'a release, not a nightly (-alpha) or beta build, and no range: the browser revision follows it')
  assert.equal(pkgAt(hqCore).version, root['playwright-core'])
  assert.match(root['@playwright/mcp'] ?? '', /^\d+\.\d+\.\d+$/)
})
