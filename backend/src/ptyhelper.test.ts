// node-pty ships its macOS spawn-helper with no execute permission and its install step doesn't set it, so a reinstall broke every
// terminal view with "posix_spawnp failed" (Bug 60). The root package's postinstall sets it, and must never fail an install. Bug 521: off Windows it
// also removes node-pty's Windows builds (about 58 MB of debug symbols), which nothing here loads.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'

const repo = path.join(import.meta.dirname, '..', '..'), script = path.join(repo, 'scripts', 'fix-pty-helper.mjs')
const run = (root: string, file = script) => execFileSync(process.execPath, [file, ...(root ? [root] : [])], { encoding: 'utf8' })
const helper = (root: string, platform: string) => {
  const pty = path.join(root, 'node_modules', 'node-pty'), f = path.join(pty, 'prebuilds', platform, 'spawn-helper')
  fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x', { mode: 0o644 })
  fs.writeFileSync(path.join(pty, 'package.json'), JSON.stringify({ name: 'node-pty', version: '1.1.0', main: 'lib/index.js' })); return f
}
const executable = (f: string) => (fs.statSync(f).mode & 0o111) === 0o111

test('Bug 60: the postinstall makes every macOS helper executable and leaves anything else alone', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-pty-')), arm = helper(root, 'darwin-arm64'), x64 = helper(root, 'darwin-x64'), other = helper(root, 'linux-x64')
  run(root)
  assert.ok(executable(arm)); assert.ok(executable(x64)); assert.equal(fs.statSync(other).mode & 0o111, 0)
})

test('Bug 521: off Windows the Windows builds go, and nothing else: the macOS ones, any other platform\'s, a file, a link and what it points to', {
  skip: process.platform === 'win32' ? 'on Windows they are what node-pty loads' : false }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-pty-')), arm = helper(root, 'darwin-arm64'), linux = helper(root, 'linux-x64')
  const prebuilds = path.join(root, 'node_modules', 'node-pty', 'prebuilds'), win = [helper(root, 'win32-x64'), helper(root, 'win32-arm64')]
  fs.writeFileSync(path.join(win[0]!, '..', 'pty.pdb'), 'symbols')
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-pty-elsewhere-')), kept = path.join(elsewhere, 'pty.pdb'); fs.writeFileSync(kept, 'not node-pty\'s')
  fs.symlinkSync(elsewhere, path.join(prebuilds, 'win32-ia32')); fs.writeFileSync(path.join(prebuilds, 'win32-notes.txt'), 'a file')
  run(root)
  for (const f of win) assert.equal(fs.existsSync(path.dirname(f)), false, f)
  assert.ok(executable(arm)); assert.ok(fs.existsSync(linux))
  assert.ok(fs.lstatSync(path.join(prebuilds, 'win32-ia32')).isSymbolicLink()); assert.equal(fs.readFileSync(kept, 'utf8'), 'not node-pty\'s') // a link is never followed
  assert.ok(fs.existsSync(path.join(prebuilds, 'win32-notes.txt')))
})

test('Bug 521: in this checkout node-pty has no Windows builds after the install, and still starts a terminal', {
  skip: process.platform === 'win32' ? 'on Windows they are what node-pty loads' : false }, async () => {
  const req = createRequire(path.join(repo, 'noop.js')), dir = path.dirname(req.resolve('node-pty/package.json'))
  assert.deepEqual(fs.readdirSync(path.join(dir, 'prebuilds')).filter((d) => d.startsWith('win32-')), [])
  const pty = req('node-pty') as typeof import('node-pty'), p = pty.spawn('/bin/echo', ['pty-ok'], {})
  let out = ''; p.onData((d) => { out += d })
  const code = await new Promise<number>((resolve) => p.onExit(({ exitCode }) => resolve(exitCode)))
  assert.equal(code, 0); assert.match(out, /pty-ok/)
})

test('with no prebuilds at all (Linux compiles node-pty) it does nothing and doesn\'t fail the install', () => {
  assert.doesNotThrow(() => run(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-pty-'))))
})

test('Bug 496: in an installed copy of the package it finds node-pty where npm hoisted it, with no folder given', () => {
  // <app>/node_modules/<HQ's package>/scripts/fix-pty-helper.mjs, and node-pty one node_modules up (npx, or a project that depends on HQ)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-pty-')), arm = helper(root, 'darwin-arm64')
  const copy = path.join(root, 'node_modules', 'hq-package', 'scripts', 'fix-pty-helper.mjs'); fs.mkdirSync(path.dirname(copy), { recursive: true })
  fs.copyFileSync(script, copy)
  run('', copy)
  assert.ok(executable(arm))
})

test('Bug 496: node-pty in the package\'s own node_modules (a global install) comes before a hoisted one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-pty-')), outer = helper(root, 'darwin-arm64'), pkg = path.join(root, 'node_modules', 'hq-package')
  const own = helper(pkg, 'darwin-arm64'), copy = path.join(pkg, 'scripts', 'fix-pty-helper.mjs'); fs.mkdirSync(path.dirname(copy), { recursive: true })
  fs.copyFileSync(script, copy)
  run('', copy)
  assert.ok(executable(own)); assert.equal(fs.statSync(outer).mode & 0o111, 0) // only the one Node will load
})

test('the root package really runs it after an install', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
  assert.match(pkg.scripts.postinstall ?? '', /scripts\/fix-pty-helper\.mjs/)
})
