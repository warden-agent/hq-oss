// Bug 488: control characters in a message reached an agent's terminal as keys. HQ types a line with `send-keys -l` in pieces of 250
// (tmux.ts typeLine), and on 2.1.322 a piece that ends in a CR is Enter, a lone Ctrl-U clears the line, Ctrl-C clears the box and twice ends
// the session. Each is now a space wherever HQ types, and an agent's message is kept without them (line breaks and tabs stay).
// Real SQLite in a temp HQ_HOME; a stand-in tmux on PATH that writes down every call, so no real tmux is ever called.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-ctlchars-'))
process.env.HQ_HOME = path.join(root, 'hq')
const bin = path.join(root, 'bin'), log = path.join(root, 'tmux.log'); fs.mkdirSync(bin)
fs.writeFileSync(path.join(bin, 'tmux'), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n')\n`, { mode: 0o755 })
process.env.PATH = `${bin}:${process.env.PATH}`
delete process.env.TMUX; delete process.env.TMUX_PANE; process.env.TMUX_TMPDIR = root
const { migrate, run, one } = await import('./db.ts'); migrate()
const { cleanBody, interruptAndType, nextBatchFor, sendMessage } = await import('./delivery.ts')
const { getAgent } = await import('./agents.ts')
const tmux = await import('./tmux.ts')

const CTL = /[\x00-\x1f\x7f-\x9f]/
/** Every send-keys -l call since `from` lines in the log: [args after the socket]. */
const lines = (): string[][] => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => (JSON.parse(l) as string[]).slice(2)) : []
const typedSince = (n: number, session: string): string[] => lines().slice(n).filter((c) => c[0] === 'send-keys' && c[2] === session && c[3] === '-l').map((c) => c.at(-1)!)
const agent = (id: string, role: string): void => run(`INSERT INTO agents(id, role, repo_id, model_alias, tmux_session, cwd, token_hash, status, in_plan_mode, started_at)
  VALUES (?, ?, 'r1', 'sonnet', ?, ?, 'x', 'idle', 0, ?)`, id, role, `hq-${id}`, root, Date.now())
agent('tpm-1', 'tpm'); agent('eng-1', 'engineer'); agent('eng-2', 'engineer'); agent('tpm-2', 'tpm'); agent('eng-3', 'engineer')
const plain = 'Café 東京 👩‍👩‍👧 ok — naïve'  // accents, CJK, an emoji joined with ZWJ: all text, never touched

test('typeLine: a CR at the end of a piece, Ctrl-U, Ctrl-C, ESC, DEL and C1 go in as spaces; ordinary text is typed as it is', async () => {
  const n = lines().length
  const attack = `${'a'.repeat(249)}\r!touch /nowhere/x\x15\x03\x1b[A\x7f\x85\x9b tab\there ${plain}\u2028end`
  await tmux.typeLine('hq-x', attack)
  const typed = typedSince(n, 'hq-x')
  assert.ok(typed.length >= 2, `${typed.length} pieces`)
  for (const p of typed) assert.ok(!CTL.test(p), `a control character in ${JSON.stringify(p)}`)
  assert.ok(!typed[0]!.endsWith('\r') && typed[0]!.endsWith(' '), 'the piece that ended in a CR ends in a space')
  assert.equal(typed.join(''), attack.replace(/[\x00-\x1f\x7f-\x9f]/g, ' '))
  assert.equal(typed.join('').length, attack.length, 'one space for each: nothing else moves')
  assert.ok(typed.join('').includes(plain) && typed.join('').includes('\u2028end'), 'non-ASCII text and U+2028 (not Enter on 2.1.322) arrive intact')
  assert.deepEqual(lines().at(-1), ['send-keys', '-t', 'hq-x', 'Enter'])
})
test('typeLine: a line with no control character is typed exactly as before', async () => {
  const n = lines().length, text = `HQ message batch B-1: [fyi] from eng (id e-1) [msg m-1]: ${plain} -dash`
  await tmux.typeLine('hq-y', text)
  assert.equal(typedSince(n, 'hq-y').join(''), text)
})
test('sendKeys (the user\'s line, ui.ts): control characters as spaces too, and `--` so a line may start with a dash', async () => {
  const n = lines().length
  await tmux.sendKeys('hq-z', `-x\rabc\x15${plain}`)
  const c = lines().slice(n).filter((x) => x[0] === 'send-keys')
  assert.deepEqual(c[0], ['send-keys', '-t', 'hq-z', '-l', '--', `-x abc ${plain}`]); assert.deepEqual(c[1], ['send-keys', '-t', 'hq-z', 'Enter'])
})
test('no other file types into a terminal: every send-keys goes through tmux.ts', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url))
  const callers = fs.readdirSync(dir).filter((f) => /\.(ts|mjs|js)$/.test(f) && !/\.test\.ts$/.test(f) && f !== 'tmux.ts')
    .filter((f) => /send-keys/.test(fs.readFileSync(path.join(dir, f), 'utf8')))
  assert.deepEqual(callers, [])
  const own = fs.readFileSync(path.join(dir, 'tmux.ts'), 'utf8').split('\n').filter((l) => /'send-keys'.*'-l'/.test(l))
  assert.equal(own.length, 2); for (const l of own) assert.match(l, /typeable\(/) // typeLine and sendKeys
})

test('an agent\'s message is kept without control characters; its line breaks, tabs and non-ASCII text stay', () => {
  const m = sendMessage({ channel: 'dm', from: 'eng-1', to: 'tpm-1', reason: 'fyi', body: `status ok\r\n\tline two\r!x\x15\x1b[2J\x00\x7f\x9b ${plain}\u2028` })
  assert.equal(m.body, `status ok\n\tline two\n!x  [2J    ${plain}\u2028`)
  assert.equal(one<{ body: string }>('SELECT body FROM messages WHERE id = ?', m.id)!.body, m.body)
  const hq = sendMessage({ channel: 'dm', from: 'hq', to: 'eng-1', reason: 'fyi', body: 'HQ quoting\x1b]0;x\x07 text' })
  assert.equal(hq.body, 'HQ quoting ]0;x  text') // HQ's own notices quote agents' words: the same
  assert.equal(cleanBody('first\n\nsecond\tcol'), 'first\n\nsecond\tcol', 'ordinary text is left alone')
})
test('the user\'s own words are stored as they wrote them, and still typed without control characters', async () => {
  const body = `fix it\r!rm -rf x\x15 please ${plain}`
  const m = sendMessage({ channel: 'dm', from: 'user', to: 'tpm-2', reason: 'urgent', body })
  assert.equal(m.body, body)
  const n = lines().length
  await interruptAndType(getAgent('tpm-2')!, m)
  const typed = typedSince(n, 'hq-tpm-2').join('')
  assert.ok(!CTL.test(typed), JSON.stringify(typed)); assert.equal(typed, `fix it !rm -rf x  please ${plain}`)
})
test('typed delivery: the batch line has no control character, even for a message saved before the check', () => {
  run(`INSERT INTO messages(id, repo_id, channel, from_id, to_id, reason, body, created_at) VALUES ('msg-old', 'r1', 'dm', 'eng-1', 'eng-2', 'fyi', ?, ?)`,
    `old\r!touch x\x15\x03\ttab`, Date.now())
  const b = nextBatchFor(getAgent('eng-2')!, 'typed')!
  assert.ok(b && !CTL.test(b.text), JSON.stringify(b?.text))
  assert.match(b.text, /\[msg msg-old\]: > old !touch x {3}tab$/) // Bug 497: a body's lines are quoted
})
test('mod delivery: a multi-line message keeps its line breaks, and messages stay apart', () => {
  sendMessage({ channel: 'dm', from: 'eng-1', to: 'eng-3', reason: 'fyi', body: 'line one\nline two\r\nline three' })
  sendMessage({ channel: 'dm', from: 'tpm-1', to: 'eng-3', reason: 'answer', body: `second ${plain}` })
  const b = nextBatchFor(getAgent('eng-3')!, 'mod')!
  assert.match(b.text, /:\n> line one\n> line two\n> line three\n\n<<B-[0-9a-f]+ 2\/2>> \[answer\] from .*:\n> second /) // Bug 497: quoted, under marked headers
  assert.ok(b.text.includes(plain))
})
