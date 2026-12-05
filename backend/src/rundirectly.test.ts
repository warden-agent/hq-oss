// scripts/run-directly.mjs: how a CI check script knows it was run, not imported by a test (Bug 569). On a Mac the temp folder
// /var/folders/… is a link to /private/var/folders/…, and a check run from a linked folder compared the two forms, saw "imported",
// did nothing and passed. These run a small probe through a real folder and through a link to it, on any OS.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const scripts = path.resolve(import.meta.dirname, '../../scripts')

/** A folder with the helper and a probe that prints whether it was run, a script that imports the probe, and a link to the folder. */
function probeTree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-rundirectly-')), real = path.join(dir, 'real'), link = path.join(dir, 'link')
  fs.mkdirSync(real); fs.symlinkSync(real, link)
  fs.copyFileSync(path.join(scripts, 'run-directly.mjs'), path.join(real, 'run-directly.mjs'))
  fs.writeFileSync(path.join(real, 'probe.mjs'), "import { runDirectly } from './run-directly.mjs'\nconsole.log(`probe run: ${runDirectly(import.meta)}`)\n")
  fs.writeFileSync(path.join(real, 'importer.mjs'), "await import('./probe.mjs')\n")
  return { dir, real, link }
}
const node = (...args: string[]) => spawnSync(process.execPath, args, { encoding: 'utf8' })

test('a script run by its own path, or through a linked folder, knows it was run', () => {
  const { dir, real, link } = probeTree()
  try {
    for (const p of [path.join(real, 'probe.mjs'), path.join(link, 'probe.mjs')]) {
      const r = node(p); assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, 'probe run: true\n', p)
    }
    const rel = spawnSync(process.execPath, ['probe.mjs'], { cwd: link, encoding: 'utf8' }); assert.equal(rel.stdout, 'probe run: true\n', 'by a relative path')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a script imported by another script, or from code with no script file, does not count as run', () => {
  const { dir, real, link } = probeTree()
  try {
    for (const p of [path.join(real, 'importer.mjs'), path.join(link, 'importer.mjs')]) assert.equal(node(p).stdout, 'probe run: false\n', p)
    const e = node('--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(path.join(link, 'probe.mjs')).href)})`)
    assert.equal(e.status, 0, e.stderr); assert.equal(e.stdout, 'probe run: false\n', 'node -e: no script file')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('every check script asks run-directly.mjs, none compares process.argv[1] itself', () => {
  const files = fs.readdirSync(scripts).filter((f) => f.endsWith('.mjs') && f !== 'run-directly.mjs')
  const guarded = files.filter((f) => /\brunDirectly\(import\.meta\)/.test(fs.readFileSync(path.join(scripts, f), 'utf8')))
  for (const f of ['tmux-socket.mjs', 'git-calls.mjs', 'fixed-waits.mjs', 'pack-check.mjs', 'pack-build.mjs', 'release-gate.mjs']) assert.ok(guarded.includes(f), f)
  for (const f of files) assert.doesNotMatch(fs.readFileSync(path.join(scripts, f), 'utf8'), /process\.argv\[1\]\)?\s*===|===\s*import\.meta\.filename/, f)
})
