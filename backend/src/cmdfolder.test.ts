// Bug 502: the folder names HQ puts into a shell line it builds (cmdfolder.ts), checked against real shells: every name it takes is read back as written,
// every name it refuses would be read as something else.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { CONTROL, folderWords, oddName, oddWords, partCmd } from './cmdfolder.ts'

/** Ordinary names, and names with characters double quotes keep as they are (globs, ;, &, |, brackets, a single quote, a tilde, `!`). */
const ORDINARY = ['api', 'my app', 'web-ui', 'pkg.v2', 'café', 'packages/core', 'a_b', 'v1.0', 'App Store', '日本', 'a!b', 'x*', '[ab]', 'a;b', 'a&b', 'a|b', '(x)',
  '{a,b}', "it's", '~x', '#x', 'a b  c', 'x=1', '%x', '@scope', 'a>b', 'a<b', 'é', '🙂']
/** Names a shell would change inside double quotes, or that `cd` would take for an option. */
const ODD = ['$(touch M)', '`touch M`', '$HOME', '${HOME}', 'a"b', 'a\\b', 'a\nb', 'a\rb', 'a\tb', 'a\u0001b', 'a\u001bb', 'a\u007fb', 'a\u0085b', 'a b', 'a\ud800b',
  '-P', '-', '--', '']

test('Bug 502: ordinary folder names go in a command as they always did, byte for byte', () => {
  for (const d of ORDINARY) { assert.equal(oddName(d), null, d); assert.equal(partCmd(d, 'npm test'), `(cd ${JSON.stringify(d)} && npm test)`, d) }
  assert.equal(partCmd('api', 'npm test'), '(cd "api" && npm test)'); assert.equal(partCmd('my app', 'npm ci'), '(cd "my app" && npm ci)')
  assert.equal(partCmd('café', 'npm test'), '(cd "café" && npm test)'); assert.equal(partCmd('.', 'npm test'), 'npm test')
  assert.equal(folderWords('web'), 'web/'); assert.equal(folderWords('.'), 'the top folder')
})
test('Bug 502: a name the shell would change, a control character or a leading "-" goes in no command, and the words say why', () => {
  for (const d of ODD) { assert.ok(oddName(d), JSON.stringify(d)); assert.throws(() => partCmd(d, 'npm test'), /HQ puts no folder like .* in a command/s, JSON.stringify(d)) }
  assert.match(oddName('$(touch M)')!, /characters a shell would change/); assert.match(oddName('a\u0001b')!, /control character/)
  assert.match(oddName('-P')!, /cd reads as an option/)
  assert.equal(oddWords({ dir: '$(x)', why: oddName('$(x)')! }), '"$(x)"/ (its name has characters a shell would change, so HQ puts it in no command)')
  assert.equal(folderWords('a\u0001b'), '"a\\u0001b"/') // spelled out, never the character itself
  assert.ok(CONTROL.test('a\u0001b') && !CONTROL.test('café') && !CONTROL.test('🙂')) // a whole UTF-16 pair is text
})

const shells = ['/bin/sh', '/bin/bash', '/bin/zsh'].filter((s) => fs.existsSync(s))
test('Bug 502: in real shells, every name HQ takes lands in the folder of that name and runs nothing; the names it refuses would not', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-cmdfolder-')))
  try {
    for (const d of ORDINARY) fs.mkdirSync(path.join(root, d), { recursive: true })
    for (const sh of shells) {
      for (const d of ORDINARY) {
        const out = execFileSync(sh, ['-c', partCmd(d, 'pwd')], { cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: root } }).replace(/\n$/, '')
        assert.equal(out, path.join(root, d), `${sh}: ${d}`)
      }
      for (const d of ['$(touch M)', '`touch M`', '$HOME']) { // what JSON's quotes alone would have done with the refused ones
        const line = `(cd ${JSON.stringify(d)} 2>/dev/null; pwd)`, out = execFileSync(sh, ['-c', line], { cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: root } })
        assert.ok(fs.existsSync(path.join(root, 'M')) || out.trim() !== path.join(root, d), `${sh}: ${d}`)
        fs.rmSync(path.join(root, 'M'), { force: true })
      }
    }
    assert.deepEqual(fs.readdirSync(root).sort(), [...new Set(ORDINARY.map((d) => d.split('/')[0]!))].sort()) // nothing else was made
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
