// Bug 505: the redactor's rules (redact.mjs), each one, and what none of them may touch. Every value here is made up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HIDDEN, envSecrets, redactDeep, redactText, redactUrl, secretName } from './redact.mjs'

const H = HIDDEN
/** Each line as written, and as it must be kept. */
const HIDES: [string, string][] = [
  // by name
  ['GITHUB_TOKEN=abc123def npm test', `GITHUB_TOKEN=${H} npm test`],
  ['export DB_PASSWORD=hunter22 && psql', `export DB_PASSWORD=${H} && psql`],
  ['API_KEY="s3cr3t value" node app.js', `API_KEY="${H}" node app.js`],
  ["PGPASSWORD='pw-1' psql", `PGPASSWORD='${H}' psql`],
  ['SMTP_PASS=letmein1 node mail.js', `SMTP_PASS=${H} node mail.js`],
  ['mytool --token abc123 --verbose', `mytool --token ${H} --verbose`],
  ['mytool --client-secret=xyz789', `mytool --client-secret=${H}`],
  ['{"username":"ann","password":"pw-in-json"}', `{"username":"ann","password":"${H}"}`],
  ['{"command":"API_KEY=\\"abc123\\" npm test"}', `{"command":"API_KEY=\\"${H}\\" npm test"}`],
  ['const apiKey = "not-a-shape-at-all"', `const apiKey = "${H}"`],
  ["curl -H 'X-Api-Key: k-123456' http://localhost:3000/", `curl -H 'X-Api-Key: ${H}' http://localhost:3000/`],
  ['Cookie: sid=abc; theme=dark', `Cookie: ${H}`],
  ['curl "http://localhost:3000/api/x?token=MADEUP-1&q=dune"', `curl "http://localhost:3000/api/x?token=${H}&q=dune"`],
  ['GET /maps?key=k-123&center=x', `GET /maps?key=${H}&center=x`],
  // by shape
  ['echo ghp_abcdefghijklmnopqrstuvwxyz0123456789', `echo ghp_${H}`],
  ['github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz', `github_pat_${H}`],
  ['key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz', `key is sk-${H}`],
  ['stripe sk_live_abcdefghijklmnop1234', `stripe sk_live_${H}`],
  ['slack xoxb-1234567890-abcdefghij', `slack xoxb-${H}`],
  ['aws AKIAIOSFODNN7EXAMPLE ok', `aws ${H} ok`],
  ['npm_abcdefghijklmnopqrstuvwxyz0123456789', `npm_${H}`],
  ['AIzaSyA-abcdefghijklmnopqrstuvwxyz1234567', `AIza${H}`],
  ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl here', `jwt ${H} here`],
  ['-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----', `-----BEGIN RSA PRIVATE KEY-----${H}-----END RSA PRIVATE KEY-----`],
  ['-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC', `-----BEGIN PRIVATE KEY-----${H}`], // cut off: the key's lines go
  ['-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg505\nlistening on 3000', `-----BEGIN PRIVATE KEY-----${H}\nlistening on 3000`], // no END: ordinary text after it stays
  ['PRIVATE_PEM="-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0\\n-----END PRIVATE KEY-----\\n" x', `PRIVATE_PEM="-----BEGIN PRIVATE KEY-----${H}-----END PRIVATE KEY-----\\n" x`],
  ['-----BEGIN PRIVATE KEY-----MIIEvQIBADANBgkqhkiG9w0-----END PRIVATE KEY----- ok', `-----BEGIN PRIVATE KEY-----${H}-----END PRIVATE KEY----- ok`],
  ['curl -H "Authorization: Basic dXNlcjpwYXNz" x', `curl -H "Authorization: Basic ${H}" x`],
  ['fetch(u, { headers: { authorization: "Bearer abcdefghijklmnop1234" } })', `fetch(u, { headers: { authorization: "Bearer ${H}" } })`],
  ['git clone https://ann:p4ss@git.example.com/r.git', `git clone https://ann:${H}@git.example.com/r.git`],
  ['DATABASE_URL=postgres://app:dbpw@localhost/db', `DATABASE_URL=postgres://app:${H}@localhost/db`],
]
/** Lines no rule may change: they hold things that look a bit like secrets and are not, or a secret's name without its value. */
const KEEPS = [
  'git log 3f1c2a9e8b7d6c5f4e3d2c1b0a9f8e7d6c5b4a39 -1', // a git sha
  'echo 123e4567-e89b-12d3-a456-426614174000', // a uuid
  'node --test --test-name-pattern "token refresh works" src/token.test.ts', // a test's name
  'shasum: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', // a file hash
  'echo aGVsbG8gd29ybGQgdGhpcyBpcyBhIGZpeHR1cmU= | base64 -d > fixture.bin', // a base64 fixture
  'gh auth status --token-file ./secrets/tok.txt', // a path to a secret, not the secret
  'input_tokens=1234 token_count=5 session_id=abc-1 max_tokens=8000', // counts and ids named after tokens
  'API_KEY=$API_KEY TOKEN=${TOKEN} SECRET="$(cat s)" npm test', // references, not values
  'PWD=/tmp/x CI=true NODE_ENV=production PORT=3000 npm test',
  '# tests 12\n# pass 11\n# fail 1\npass: 11 fail: 1', // a test report
  'mytool --password --other', // a flag with no value
  '{"key":"B-12","ticket":"t1","hasToken":true,"tokens":42}', // HQ's own fields: a ticket key, counts
  'GET /books?q=dune&page=2 → 200 (12ms)',
  'Authorization header missing', 'sk-short', 'task-sk-x',
  'Error: no -----BEGIN PRIVATE KEY----- line in cert.pem\nretrying', // a message that names the marker
  `TOKEN=${H} npm test`, // already hidden: a second pass changes nothing
]

test('Bug 505: each rule hides the value and keeps the words around it', () => {
  for (const [s, want] of HIDES) assert.equal(redactText(s), want, s)
})
test('Bug 505: what the rules must not catch: shas, uuids, test names, hashes, base64 fixtures, paths to a secret, counts, references, reports', () => {
  for (const s of KEEPS) assert.equal(redactText(s), s, s)
})
test('Bug 505: the same input always gives the same output, and a second pass changes nothing (HQ compares stored text with redact() of its own)', () => {
  for (const s of [...HIDES.map(([x]) => x), ...KEEPS]) { const once = redactText(s); assert.equal(redactText(once), once, s); assert.equal(redactText(s), once, s) }
})
test('Bug 505: a secret is told by the last word of its name', () => {
  for (const n of ['GITHUB_TOKEN', 'token', 'x-auth-token', 'apiKey', 'api_key', 'X-Api-Key', 'client_secret', 'aws_secret_access_key', 'PGPASSWORD', 'DB_PASS',
    'Authorization', 'set-cookie', 'refresh_token', 'X-Amz-Signature', 'credentials', 'PHPSESSID', 'jwt'])
    assert.equal(secretName(n), true, n)
  for (const n of ['token_file', 'tokenFile', 'session_id', 'sessionId', 'input_tokens', 'token_count', 'key', 'cache_key', 'sort_key', 'public_key', 'pass', 'bypass',
    'author', 'password_hash', 'tokenizer', 'PWD', 'code', 'sig'])
    assert.equal(secretName(n), false, n)
  assert.equal(secretName('key', { url: true }), true, "a URL's ?key= is an API key (Google's)"); assert.equal(secretName('sig', { url: true }), true)
  assert.equal(secretName('code', { url: true }), false, 'a code in a URL may be a product code')
})
test('Bug 505: a URL keeps its path and parameter names; a fragment of parameters is read the same way, a route in one stays', () => {
  assert.equal(redactUrl('/api/x?token=MADEUP&q=dune&api%5Fkey=k1&sig=z'), `/api/x?token=${H}&q=dune&api%5Fkey=${H}&sig=${H}`)
  assert.equal(redactUrl('/cb#access_token=abc&state=s1'), `/cb#access_token=${H}&state=s1`)
  assert.equal(redactUrl('/#/books/12?x'), '/#/books/12?x'); assert.equal(redactUrl('/books/12'), '/books/12'); assert.equal(redactUrl('/a?flag'), '/a?flag')
  assert.equal(redactUrl('/x?next=ghp_abcdefghijklmnopqrstuvwxyz0123456789'), `/x?next=ghp_${H}`, 'a shape in any parameter')
  assert.equal(redactUrl(`/x?token=${H}`), `/x?token=${H}`)
})
test('Bug 505: a JSON-like value keeps its shape: a secret-named key\'s string goes whole, every other string is read by the rules', () => {
  const v = { token: 'abc', input_tokens: 5, key: 'B-1', hasToken: true, nested: [{ password: 'x', cmd: 'TOKEN=abc ls', n: null }], at: 1 }
  assert.deepEqual(redactDeep(v), { token: H, input_tokens: 5, key: 'B-1', hasToken: true, nested: [{ password: H, cmd: `TOKEN=${H} ls`, n: null }], at: 1 })
  assert.deepEqual(Object.keys(redactDeep(v)), Object.keys(v))
  const when = new Date(0); assert.equal(redactDeep({ when }).when, when, 'not a plain object: left as it is')
  assert.equal(redactDeep({ token: '$GITHUB_TOKEN' }).token, '$GITHUB_TOKEN')
})
test('Bug 505: exact values the caller knows, and its own pass, go wherever they are; a short one would hide ordinary words and is skipped', () => {
  const known = { values: ['Zk3j9sLq8Xw2', 'abc'] }
  assert.equal(redactText('salt is Zk3j9sLq8Xw2, see abc', known), `salt is ${H}, see abc`)
  assert.equal(redactText('x MINE y', { also: (s) => s.replace('MINE', H) }), `x ${H} y`)
})
test('Bug 505: a .env\'s values worth looking for: secret-named, secret-shaped, long and random-looking, a password in a URL; not ports or modes', () => {
  const env = ['PORT=3000', 'NODE_ENV=development', 'DEBUG=true', 'APP_NAME="Larder List"', 'API_KEY=abc123', 'export SESSION_SALT=Zk3j9sLq8Xw2Pm4Rt7Yv',
    'DATABASE_URL=postgres://app:dbpa55word@localhost/db', "STRIPE='sk_test_abcdefghijklmnop1234'", 'HOME_URL=http://localhost:3000/app', 'REF=$OTHER',
    'SECRET= # nothing yet', '# API_TOKEN=commented'].join('\n')
  assert.deepEqual(envSecrets(env), ['abc123', 'Zk3j9sLq8Xw2Pm4Rt7Yv', 'dbpa55word', 'postgres://app:dbpa55word@localhost/db', 'sk_test_abcdefghijklmnop1234'])
})
test('Bug 505: the cost on a big hook payload is small (hq/CLAUDE.md "Waiting": nothing heavy on every hook)', () => {
  const big = { command: `cd /w && ${'npm test -- --grep "token refresh" '.repeat(230)}`, description: 'x'.repeat(4000), content: 'line = 1\n'.repeat(900) }
  const t0 = performance.now(); for (let i = 0; i < 100; i++) redactDeep(big); const each = (performance.now() - t0) / 100
  assert.ok(each < 5, `${each.toFixed(2)} ms a payload`)
})
