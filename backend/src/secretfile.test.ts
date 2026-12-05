// Bug 513: HQ's secrets on disk are taken only in the shape HQ writes them, anything else is made again (written whole, or HQ says why it can't), and a
// presented secret never matches when it, or what HQ holds, is empty. The UI token through config.ts, as index.ts and ui.ts read it.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b513-'))
process.env.HQ_HOME = path.join(root, 'hq'); fs.mkdirSync(process.env.HQ_HOME)
fs.writeFileSync(path.join(process.env.HQ_HOME, 'ui-token'), '') // what a full disk on the first start left
const { KEY_SHAPE, keepSecret, readSecret, sameSecret, SecretUnwritable, TOKEN_SHAPE } = await import('./secretfile.ts')
const { newToken, PATHS, readUiToken, uiToken, uiTokenKept } = await import('./config.ts')
after(() => { fs.rmSync(root, { recursive: true, force: true }) })

const mode = (f: string) => fs.statSync(f).mode & 0o777
const leftovers = (dir: string) => fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))
/** Not a secret: what a file may hold that HQ never wrote. */
const ODD = ['', ' ', '  \n', '\n\n', 'abcde', 'x'.repeat(31), 'x'.repeat(33), `${'x'.repeat(31)}=`, `${'x'.repeat(31)}+`, `${'x'.repeat(16)} ${'x'.repeat(15)}`,
  'é'.repeat(32), 'null', 'undefined']

test("the shapes: every token newToken makes is a token's shape, and nothing else is; the hello key's likewise", () => {
  for (let i = 0; i < 500; i++) assert.match(newToken(), TOKEN_SHAPE)
  for (const t of ODD) assert.doesNotMatch(t, TOKEN_SHAPE, JSON.stringify(t))
  assert.match('ab'.repeat(32), KEY_SHAPE)
  for (const k of ['', 'ab'.repeat(31), 'ab'.repeat(33), 'AB'.repeat(32), 'g'.repeat(64)]) assert.doesNotMatch(k, KEY_SHAPE, k)
})

test('sameSecret: the same non-empty value matches; empty, missing, another type or another length never does, on either side', () => {
  const t = newToken()
  assert.equal(sameSecret(t, t), true); assert.equal(sameSecret(t, `${t}`), true)
  for (const [a, b] of [['', ''], [undefined, ''], ['', undefined], [null, null], [undefined, undefined], ['', t], [t, ''], [t, null], [null, t], [t, undefined],
    [t, t.slice(1)], [t.slice(1), t], [t, `${t}x`], [t, newToken()], [[t], t], [t, [t]], [{ toString: () => t }, t], [1, 1]] as [unknown, unknown][]) {
    assert.equal(sameSecret(a, b), false, `${JSON.stringify(a)} / ${JSON.stringify(b)}`)
  }
  assert.equal(sameSecret('é', 'é'), true, 'by its bytes'); assert.equal(sameSecret('é', 'é'), false)
})

test("readSecret: the file's secret without the spaces around it; null for a missing file, a folder, or anything not of its shape", () => {
  const f = path.join(root, 'r'), t = newToken()
  assert.equal(readSecret(f, TOKEN_SHAPE), null)
  fs.writeFileSync(f, `${t}\n`); assert.equal(readSecret(f, TOKEN_SHAPE), t)
  fs.writeFileSync(f, `  ${t}\r\n`); assert.equal(readSecret(f, TOKEN_SHAPE), t)
  for (const s of ODD) { fs.writeFileSync(f, s); assert.equal(readSecret(f, TOKEN_SHAPE), null, JSON.stringify(s)) }
  assert.equal(readSecret(root, TOKEN_SHAPE), null, 'a folder')
})

test('keepSecret, what it must not catch: a good file is kept byte for byte (its line end, its mode, its inode), so no link changes at a deploy', () => {
  const f = path.join(root, 'kept'), t = newToken(); fs.writeFileSync(f, `${t}\n`, { mode: 0o600 })
  const was = fs.statSync(f)
  assert.deepEqual(keepSecret(f, TOKEN_SHAPE, newToken, 'a token'), { value: t, made: null })
  const now = fs.statSync(f)
  assert.equal(fs.readFileSync(f, 'utf8'), `${t}\n`); assert.equal(now.ino, was.ino); assert.equal(now.mtimeMs, was.mtimeMs); assert.equal(mode(f), 0o600)
})

test("keepSecret: no file is a first start ('new'); a file with no secret of its shape is made again ('bad'), 0600, whole, a link replaced not followed", () => {
  const dir = fs.mkdtempSync(path.join(root, 'k-')), f = path.join(dir, 'ui-token')
  const first = keepSecret(f, TOKEN_SHAPE, newToken, 'a token'); assert.equal(first.made, 'new'); assert.match(first.value, TOKEN_SHAPE)
  assert.equal(fs.readFileSync(f, 'utf8'), first.value); assert.equal(mode(f), 0o600)
  for (const s of ODD) {
    fs.writeFileSync(f, s); fs.chmodSync(f, 0o644)
    const k = keepSecret(f, TOKEN_SHAPE, newToken, 'a token')
    assert.equal(k.made, 'bad', JSON.stringify(s)); assert.match(k.value, TOKEN_SHAPE); assert.equal(fs.readFileSync(f, 'utf8'), k.value); assert.equal(mode(f), 0o600)
  }
  const target = path.join(dir, 'elsewhere'); fs.writeFileSync(target, 'mine'); fs.rmSync(f); fs.symlinkSync(target, f)
  const k = keepSecret(f, TOKEN_SHAPE, newToken, 'a token'); assert.equal(k.made, 'bad', 'a link to something else is no token')
  assert.ok(!fs.lstatSync(f).isSymbolicLink()); assert.equal(fs.readFileSync(target, 'utf8'), 'mine')
  const key = keepSecret(path.join(dir, 'hello-key'), KEY_SHAPE, () => 'ab'.repeat(32), 'a key'); assert.deepEqual(key, { value: 'ab'.repeat(32), made: 'new' })
  assert.deepEqual(leftovers(dir), [])
})

test("keepSecret: one it can't write throws SecretUnwritable with the whole reason, leaves what was there as it was, and no temp file", () => {
  const dir = fs.mkdtempSync(path.join(root, 'w-')), f = path.join(dir, 'ui-token')
  fs.mkdirSync(f); fs.writeFileSync(path.join(f, 'inside'), 'x') // a folder where the file should be: rename can't replace it
  assert.throws(() => keepSecret(f, TOKEN_SHAPE, newToken, 'the token that signs you in'), (e: Error) => e instanceof SecretUnwritable
    && e.message.startsWith(`HQ can't start: it couldn't save the token that signs you in in ${f} (`) && /Make room or fix that file, then start HQ again\.$/.test(e.message))
  assert.ok(fs.statSync(f).isDirectory()); assert.deepEqual(leftovers(dir), [])
  const shut = fs.mkdtempSync(path.join(root, 's-')), g = path.join(shut, 'ui-token'); fs.writeFileSync(g, ''); fs.chmodSync(shut, 0o500) // no new file can go in
  if (process.getuid?.() !== 0) try { // (root writes there anyway: a Docker run of the suite)
    assert.throws(() => keepSecret(g, TOKEN_SHAPE, newToken, 'a token'), SecretUnwritable)
    assert.equal(fs.readFileSync(g, 'utf8'), ''); assert.deepEqual(leftovers(shut), [])
  } finally { fs.chmodSync(shut, 0o700) }
  assert.throws(() => keepSecret(path.join(dir, 'x'), TOKEN_SHAPE, () => '', 'a token'), /not in its own shape/, "HQ never writes a secret of the wrong shape itself")
  assert.ok(!fs.existsSync(path.join(dir, 'x')))
})

test("the UI token: an empty ui-token gives a new token, said once ('bad'), read once per start; readUiToken only looks", () => {
  const k = uiTokenKept(); assert.equal(k.made, 'bad'); assert.match(k.value, TOKEN_SHAPE)
  assert.equal(fs.readFileSync(PATHS.uiToken, 'utf8'), k.value); assert.equal(mode(PATHS.uiToken), 0o600)
  assert.equal(uiToken(), k.value); assert.equal(uiTokenKept(), k, 'the same answer all start long: the link and the server agree')
  assert.equal(readUiToken(), k.value)
  fs.writeFileSync(PATHS.uiToken, 'abcde'); assert.equal(readUiToken(), null, 'no token of its shape is no token'); assert.equal(fs.readFileSync(PATHS.uiToken, 'utf8'), 'abcde')
  fs.writeFileSync(PATHS.uiToken, k.value)
})
