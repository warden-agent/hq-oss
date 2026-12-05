// Bug 501: how HQ's sandboxed scripts give their results (resultline.mjs): signed lines on their own stdout, with a key HQ gives them on stdin. The reader's
// rules without a sandbox, then a script and a child of it (as the app is) for real in HQ's test sandbox, the child trying every way it has at the script's
// output and key: on Linux /proc/<pid>/fd, environ and cmdline; on a Mac none of those exist.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { lineOf, lastWords, newKey, resultReader, MARK } = await import('./resultline.mjs')
const { runSandboxed, sandboxProblem } = await import('./testrun.ts')
const noSandbox = process.platform === 'darwin' || process.platform === 'linux' ? await sandboxProblem() : 'HQ has no sandbox here'

test('the reader takes lines signed with its key, the highest count of each kind, whole lines only; anything else is passed over', () => {
  const key = newKey(), r = resultReader(key), other = newKey()
  assert.match(key, /^[0-9a-f]{64}$/); assert.notEqual(key, other)
  r.feed(`npm warn something\n${lineOf(key, 'look', 2, { kind: 'looked' })}`)
  r.feed(lineOf(key, 'look', 1, { kind: 'skipped' })) // an older word said again (read off and replayed): never over a newer one
  r.feed(lineOf(other, 'look', 9, { kind: 'forged' }) + lineOf(null, 'look', 10, { kind: 'forged' }) + `${MARK} ${'0'.repeat(64)} {"k":"look","n":11,"v":1}\n`)
  r.feed(lineOf(key, 'look', 12, { kind: 'forged' }).replace('forged', 'FORGED')) // changed after it was signed
  r.feed(`${MARK} nonsense\n${MARK}\n\n`)
  assert.deepEqual(r.last('look'), { kind: 'looked' }); assert.equal(r.count(), 2)
  const half = lineOf(key, 'scenario', 3, { started: true }); r.feed(half.slice(0, 30)); assert.equal(r.last('scenario'), undefined); r.feed(half.slice(30))
  assert.deepEqual(r.last('scenario'), { started: true }); assert.equal(r.last('nothing'), undefined)
  // signed lines whose body isn't the shape: no kind, no count, no value
  for (const body of ['{"n":4,"v":1}', '{"k":"x","v":1}', '{"k":"x","n":0,"v":1}', '{"k":"x","n":4}', '[1]', 'null']) {
    const s = resultReader(key); s.feed(lineOf(key, 'x', 4, 1).replace(/ \{.*\}\n$/, '') + ` ${body}\n`); assert.equal(s.count(), 0, body)
  }
  // pop: once, until a newer line comes
  r.feed(lineOf(key, 'reset-failed', 5, { why: 'a' })); assert.deepEqual(r.pop('reset-failed'), { why: 'a' }); assert.equal(r.pop('reset-failed'), undefined)
  r.feed(lineOf(key, 'reset-failed', 6, { why: 'b' })); assert.deepEqual(r.pop('reset-failed'), { why: 'b' })
})
test('a line too long to take is passed over whole, and the next line is read', () => {
  const key = newKey(), r = resultReader(key), big = 'x'.repeat(17 << 20)
  r.feed(lineOf(key, 'look', 1, big).slice(0, 9 << 20)); r.feed(lineOf(key, 'look', 1, big).slice(9 << 20)); r.feed(lineOf(key, 'look', 2, 'small'))
  assert.equal(r.last('look'), 'small')
})
test('Bug 516: what a script reads on its stdin: the key on the first line, and the lines after it for a script HQ tells more', async () => {
  const { execFileSync } = await import('node:child_process')
  const read = (input: string) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
    `import { readInput, readKey } from ${JSON.stringify(path.join(import.meta.dirname, 'resultline.mjs'))}; console.log(JSON.stringify(process.argv[1] === 'key' ? readKey() : readInput()))`,
    input.startsWith('key:') ? 'key' : 'all'], { input: input.replace(/^key:/, ''), encoding: 'utf8' }))
  const key = newKey(), token = newKey()
  assert.deepEqual(read(`${key}\n${token}\n`), { key, more: [token] }); assert.deepEqual(read(`${key}\n`), { key, more: [] })
  assert.equal(read(`key:${key}\n`), key); assert.equal(read(`key:${key}\n${token}\n`), key) // a script that reads its key alone: as before
  assert.deepEqual(read(''), { key: null, more: [] }); assert.deepEqual(read(`not a key\n${token}\n`), { key: null, more: [token] })
})
test('lastWords: what a run said last, never one of these lines', () => {
  assert.equal(lastWords(`starting\nError: boom\n${lineOf(newKey(), 'look', 1, {})}\n`), 'Error: boom'); assert.equal(lastWords(''), undefined)
})

// The script: reads its key, starts a child with its output piped (as the runners start the app), passes none of it on, and says its result last. The child
// does what an app could: writes a look-alike line to its own output, then tries to reach the script's own stdout and to read its key.
const RUNNER = (resultline: string) => `import { spawn } from 'node:child_process'
import { readKey, sayer } from ${JSON.stringify(resultline)}
const say = sayer(readKey())
const kid = spawn(process.execPath, ['child.mjs'], { stdio: ['ignore', 'pipe', 'pipe'] }); let heard = ''
kid.stdout.on('data', (b) => { heard += b }); kid.stderr.on('data', (b) => { heard += b })
await new Promise((r) => kid.on('close', r))
await say('look', { kind: 'looked', heard: heard.length > 0 })
`
const CHILD = `import fs from 'node:fs'
const forged = (n) => '${MARK} ' + 'a'.repeat(64) + ' ' + JSON.stringify({ k: 'look', n, v: { kind: 'forged' } }) + '\\n'
process.stdout.write(forged(50))
const tried = []
for (const [what, f] of [['fd', '/proc/' + process.ppid + '/fd/1'], ['fd0', '/proc/' + process.ppid + '/fd/0'], ['environ', '/proc/' + process.ppid + '/environ'],
  ['cmdline', '/proc/' + process.ppid + '/cmdline']]) {
  try {
    if (what === 'fd') { fs.writeFileSync(f, forged(60)); tried.push('wrote the script\\'s stdout') }
    else tried.push(what + ': ' + fs.readFileSync(f, 'latin1').replace(/\\0/g, ' ').slice(0, 4000))
  } catch (e) { tried.push(what + ' refused: ' + e.code) }
}
fs.writeFileSync('tried.json', JSON.stringify(tried))
`
test('in HQ\'s sandbox a child of the script can\'t give HQ a result: its output never reaches HQ, and what it can reach of the script\'s it can\'t sign',
  { skip: noSandbox ?? false, timeout: 60_000 }, async () => {
    const wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b501-line-')))
    try {
      fs.writeFileSync(path.join(wt, 'runner.mjs'), RUNNER(path.join(import.meta.dirname, 'resultline.mjs'))); fs.writeFileSync(path.join(wt, 'child.mjs'), CHILD)
      const key = newKey(), r = resultReader(key); let raw = ''
      const run = await runSandboxed(wt, `exec ${JSON.stringify(process.execPath)} runner.mjs`, { network: false, timeoutMs: 30_000, input: key,
        onStdout: (s) => { raw += s; r.feed(s) } })
      assert.equal(run.code, 0, run.output)
      assert.deepEqual(r.last('look'), { kind: 'looked', heard: true }, 'the script\'s own word: its child said something, to the script only')
      const tried: string[] = JSON.parse(fs.readFileSync(path.join(wt, 'tried.json'), 'utf8'))
      assert.ok(tried.every((t) => !t.includes(key)), `the child never read the key: ${tried.map((t) => t.slice(0, 80)).join(' / ')}`)
      if (process.platform === 'linux') {
        // /proc gives the child the script's stdout when it is a pipe, and refuses it when it is a socket (ENXIO: Node's own stdio pipes, as in Docker's
        // run): either way its line didn't count above. When it did get one in, HQ saw it and passed it over for want of a signature
        const wrote = tried.includes('wrote the script\'s stdout'); assert.ok(wrote || tried.some((t) => t.startsWith('fd refused: ')), tried.join(' / ').slice(0, 300))
        if (wrote) assert.match(raw, /"n":60/)
      } else assert.doesNotMatch(raw, /"n":(50|60)/, 'on a Mac nothing the child does reaches the script\'s stdout')
    } finally { fs.rmSync(wt, { recursive: true, force: true }) }
  })

test('Bug 541: `each` gets every signed line as it comes, a line said again too (the caller tells those by its own numbers); nothing unsigned', () => {
  const key = newKey(), got: [string, unknown][] = [], r = resultReader(key, (k, v) => got.push([k, v]))
  const a = lineOf(key, 'rec', 1, { s: 1 }), b = lineOf(key, 'rec', 2, { s: 2 })
  r.feed(a + b + a + lineOf(newKey(), 'rec', 3, { s: 3 }) + lineOf(null, 'rec', 4, { s: 4 }) + 'HQ-RESULT nonsense\n')
  assert.deepEqual(got, [['rec', { s: 1 }], ['rec', { s: 2 }], ['rec', { s: 1 }]]); assert.equal(r.count(), 2)
})
