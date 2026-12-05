// Bug 505: secrets kept out of what HQ writes down: the events log, the recorder's logs and the timelines built from them. One small rule set:
// - By NAME: the value of anything whose name says it is a secret: NAME=value, --name value, "name": "value", a `name: value` header or YAML line, a
//   URL's ?name=value, a JSON key's string. The name's LAST word decides (secretName): token, secret, password, passwd, passphrase, apikey, auth,
//   authorization, cookie, signature, credential(s), jwt, a word ending in one of those (PGPASSWORD, csrftoken), "<api|private|secret|access|…> key", or
//   pass after another word (DB_PASS).
//   So `--token-file path`, `session_id`, `input_tokens` and `token_count` keep their values. In a URL a bare `key` or `sig` counts too (Google's
//   ?key=, a signed link's sig=).
// - By SHAPE: well-known token prefixes (ghp_ and the other GitHub ones, github_pat_, sk-, sk_live_, xox?-, AKIA/ASIA, npm_, AIza), JWTs, PEM private
//   keys, the value after Authorization: or Bearer, and the password in scheme://user:pass@host.
// - By VALUE: exact strings the caller knows to be secret (`known.values`: the app's .env values in the recorder) and a caller's own pass (`known.also`:
//   the backend's own tokens).
// A value is replaced by HIDDEN; its name, the words around it, and a URL's path and parameter names stay, so what reads the text still can. The same input
// always gives the same output and a second pass changes nothing, so HQ compares what it stored with redact() of what it has now.
// Not a value: an empty one, a reference ($VAR, ${VAR}, $(…)), or HIDDEN itself.
// Plain Node, no imports from HQ: the recorder runs inside HQ's test sandbox and imports it, as it does safefs.mjs. Types: redact.d.mts.

export const HIDDEN = '[hidden]'

const wordsOf = (name) => String(name).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
const LAST = /^(?:[a-z0-9]*(?:token|secret|password|passwd|passphrase|apikey|credentials?|cookie|signature|privatekey|sessionid|sessid)|auth|authorization|jwt)$/
const KEYED = new Set(['api', 'private', 'secret', 'access', 'signing', 'encryption', 'master', 'client', 'account', 'auth', 'session', 'license', 'app'])
/** Does this name (an env var, a flag, a JSON key, a header, a URL parameter) say its value is a secret? `url`: a URL's parameter. */
export function secretName(name, o = {}) {
  const w = wordsOf(name), last = w.at(-1)
  if (!last) return false
  if (LAST.test(last) || (last === 'pass' && w.length > 1)) return true // DB_PASS; not a test report's "pass: 3"
  if (last === 'key' && w.length > 1 && KEYED.has(w.at(-2))) return true
  return !!o.url && w.length === 1 && (last === 'key' || last === 'sig')
}

const isRef = (v) => /^\$[{(\w]/.test(v)
/** A value as written (maybe in quotes, maybe in JSON-escaped quotes), hidden. */
function hide(v) {
  if (!v || v === HIDDEN || isRef(v)) return v
  for (const q of ['\\"', '"', "'"]) {
    if (v.length >= 2 * q.length && v.startsWith(q) && v.endsWith(q)) {
      const inner = v.slice(q.length, -q.length); return !inner || inner === HIDDEN || isRef(inner) ? v : `${q}${HIDDEN}${q}`
    }
  }
  return HIDDEN
}
const VALUE = String.raw`(\\"(?:[^"\\]|\\[^"])*\\"|"(?:[^"\\]|\\.)*"|'[^']*'|\$\{[^}\s]*\}|\$\([^)]*\)|[^\s"'\x60;|&<>(){},\\#]+)`
const BEGIN = /-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----/g, END = /^[ \t]*-----END ([A-Z0-9 ]*)PRIVATE KEY-----/, SEP = /\r?\n|\\n/y
/** A line of a PEM key's body: base64 (40 characters or more, 16 or more with a digit, + or /, or ending in =), or a Proc-Type/DEK-Info header. Not "listening". */
export const keyLine = (l) => /^[ \t]*(?:(?:Proc-Type|DEK-Info):.*|[A-Za-z0-9+/]{40,}={0,2}|(?=[A-Za-z0-9+/]*[0-9+/])[A-Za-z0-9+/]{16,}={0,2}|[A-Za-z0-9+/]+={1,2})[ \t]*$/.test(l)
/** The most body lines a key may have (a 4096-bit RSA key has about 52 of 64 characters). */
export const KEY_LINES = 120
/** Every private key in `t`, hidden: the BEGIN line, then each line of key material after it (lines end in a newline or a written \n, as in a .env), up to
 *  its END line. A key whose END never comes ends at the first line that isn't key material, or after KEY_LINES: what follows is ordinary text, kept. A text
 *  that only mentions the BEGIN marker is left as it is. */
function hidePem(t) {
  let out = '', from = 0
  /** From `start` (just after the marker): where the key's lines end, and its END line if it came. A line counts when `body` says so. */
  const scan = (start, body) => {
    let at = start
    for (let n = 0; n <= KEY_LINES; n++) {
      const here = END.exec(t.slice(at)); if (here) return { at: at + here[0].length, end: here }
      SEP.lastIndex = at; const sep = SEP.exec(t); if (!sep || n === KEY_LINES) break
      const next = at + sep[0].length, stop = t.slice(next).search(/\r?\n|\\n/), line = t.slice(next, stop < 0 ? t.length : next + stop)
      if (END.test(line)) { at = next; continue }
      if (!body(line)) break
      at = next + line.length
    }
    return { at, end: null }
  }
  for (const m of t.matchAll(BEGIN)) {
    if (m.index < from) continue
    let start = m.index + m[0].length
    if (t.startsWith(HIDDEN, start)) start += HIDDEN.length
    const inline = /^[A-Za-z0-9+/]+={0,2}(?=\r?\n|\\n|-----END|$)/.exec(t.slice(start)); if (inline) start += inline[0].length // a key on one line
    // any base64 lines up to an END line are the key's; with no END, only lines that look like key material (keyLine)
    const whole = scan(start, (l) => /^[ \t]*[A-Za-z0-9+/]+={0,2}[ \t]*$/.test(l)), { at, end } = whole.end ? whole : scan(start, keyLine)
    if (!end && at === m.index + m[0].length) continue // only the marker, no key after it (a message that names it): nothing to hide
    out += `${t.slice(from, m.index)}-----BEGIN ${m[1]}PRIVATE KEY-----${HIDDEN}${end ? `-----END ${end[1]}PRIVATE KEY-----` : ''}`; from = at
  }
  return out + t.slice(from)
}
const USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@"'\\]+):([^\s/@"'\\]+)@/gi
const AUTH = /\b((?:proxy-)?authorization\\?["']?[ \t]*[:=][ \t]*\\?["']?(?:(?:bearer|basic|token|digest|negotiate)[ \t]+)?)([^\s"'\\,;]+)/gi
const BEARER = /\b(bearer[ \t]+)([A-Za-z0-9._~+/=-]{16,})/gi
/** Well-known shapes: [pattern, how much of the match to keep in front of HIDDEN]. */
const SHAPES = [
  /(?<![\w-])(gh[pousr]_)[A-Za-z0-9]{20,}/g, /(?<![\w-])(github_pat_)[A-Za-z0-9_]{20,}/g, /(?<![\w-])(sk-)[A-Za-z0-9_-]{20,}/g,
  /(?<![\w-])((?:sk|rk)_(?:live|test)_)[A-Za-z0-9]{16,}/g, /(?<![\w-])(xox[baprs]-)[A-Za-z0-9-]{10,}/g, /(?<![A-Za-z0-9])()(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g,
  /(?<![\w-])(npm_)[A-Za-z0-9]{36}/g, /(?<![\w-])(AIza)[0-9A-Za-z_-]{35,}/g, /(?<![\w-])()eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g,
]
const ASSIGN = new RegExp(String.raw`(?<![\w.$-])(-{0,2}[A-Za-z_][\w.-]*)(=|[ \t]*[=:][ \t]*(?=\\?["']))${VALUE}`, 'g')
const JSONKEY = new RegExp(String.raw`(\\?")([A-Za-z_][\w.-]*)\1([ \t]*:[ \t]*)(\\"(?:[^"\\]|\\[^"])*\\"|"(?:[^"\\]|\\.)*")`, 'g')
const FLAG = new RegExp(String.raw`(?<![\w-])(--[A-Za-z][\w-]*)([ \t]+)${VALUE}`, 'g')
const LINE = /(^|[\s"'])((?:[A-Za-z_][\w-]*)):[ \t]*([^\r\n]*)/gm
/** A secret's name, but not Authorization's: AUTH keeps its scheme word (Bearer, Basic) and hides what follows. */
const named = (name, url = false) => secretName(name, { url }) && !/authorization$/i.test(name)
const known = new WeakMap()
/** One pattern for every exact value worth looking for (six characters or more: a shorter one would hide ordinary words), longest first. */
function valuesPattern(k) {
  if (!k?.values?.length) return null
  if (!known.has(k)) {
    const vs = [...new Set(k.values.filter((v) => typeof v === 'string' && v.length >= 6 && v !== HIDDEN))].sort((a, b) => b.length - a.length)
    known.set(k, vs.length ? new RegExp(vs.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null)
  }
  return known.get(k)
}

/** A text with every secret it holds replaced by HIDDEN (see the top of this file). `known`: { values?: exact secrets, also?: (text) => text }. */
export function redactText(s, k) {
  if (typeof s !== 'string' || !s) return s
  let t = s
  if (k?.also) t = k.also(t)
  const vp = valuesPattern(k); if (vp) t = t.replace(vp, HIDDEN)
  if (t.includes('PRIVATE KEY-----')) t = hidePem(t)
  t = t.replace(USERINFO, (m, head, pass) => pass === HIDDEN || isRef(pass) ? m : `${head}:${HIDDEN}@`)
  t = t.replace(AUTH, (m, head, v) => `${head}${hide(v)}`).replace(BEARER, (m, head) => `${head}${HIDDEN}`)
  for (const re of SHAPES) t = t.replace(re, (_m, keep) => `${keep}${HIDDEN}`)
  t = t.replace(ASSIGN, (m, name, eq, v, at, all) => named(name.replace(/^-+/, ''), /[?&]/.test(all.charAt(at - 1))) ? `${name}${eq}${hide(v)}` : m)
  t = t.replace(JSONKEY, (m, q, name, colon, v) => named(name) ? `${q}${name}${q}${colon}${hide(v)}` : m)
  t = t.replace(FLAG, (m, flag, gap, v) => secretName(flag.slice(2)) && !v.startsWith('-') ? `${flag}${gap}${hide(v)}` : m)
  t = t.replace(LINE, (m, pre, name, rest) => {
    if (!named(name) || !rest.trim()) return m
    // a cookie line holds several values: all of it goes; anything else, its first word
    if (/cookie$/i.test(name)) return rest.trim() === HIDDEN ? m : `${pre}${name}: ${HIDDEN}`
    const v = /^[^\s"'\\,;]*/.exec(rest)[0]; return v ? `${pre}${name}: ${hide(v)}${rest.slice(v.length)}` : m
  })
  return t
}

/** `a=1&b=2` with each secret value hidden: by its name, or by what redactText finds in it. */
function params(q, k) {
  return q.split('&').map((pair) => {
    const eq = pair.indexOf('='); if (eq < 0) return redactText(pair, k)
    let name = pair.slice(0, eq); try { name = decodeURIComponent(name.replace(/\+/g, ' ')) } catch { /* as written */ }
    const v = pair.slice(eq + 1)
    return secretName(name, { url: true }) && v && v !== HIDDEN ? `${pair.slice(0, eq)}=${HIDDEN}` : `${pair.slice(0, eq)}=${redactText(v, k)}`
  }).join('&')
}
/** A URL, or a path with its query (`/api/x?token=…&q=dune`): its path and parameter names kept, the value of each secret one hidden. A fragment of
 *  parameters (`#access_token=…`) is read the same way; a route in one (`#/books/12`) stays. */
export function redactUrl(u, k) {
  if (typeof u !== 'string' || !u) return u
  const hash = u.indexOf('#'), body = hash >= 0 ? u.slice(0, hash) : u, frag = hash >= 0 ? u.slice(hash + 1) : null
  const at = body.indexOf('?'), head = redactText(at < 0 ? body : body.slice(0, at), k)
  return `${head}${at < 0 ? '' : `?${params(body.slice(at + 1), k)}`}${frag === null ? '' : `#${frag.includes('=') ? params(frag, k) : redactText(frag, k)}`}`
}

const plain = (v) => { if (!v || typeof v !== 'object') return false; const p = Object.getPrototypeOf(v); return p === Object.prototype || p === null }
/** A JSON-like value with every string in it redacted, and the string under a secret-named key hidden whole. Its shape stays: the same keys, in order. */
export function redactDeep(v, k, key) {
  if (typeof v === 'string') return typeof key === 'string' && secretName(key) ? hide(v) : redactText(v, k)
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, k))
  if (plain(v)) return Object.fromEntries(Object.entries(v).map(([n, x]) => [n, redactDeep(x, k, n)]))
  return v
}

/** The values of a .env file worth looking for word for word: a secret-named one, one with a secret's shape, a long random-looking one, and the password
 *  inside a URL. Not PORT=3000 or NODE_ENV=production: hiding those would make the app's own log unreadable. */
export function envSecrets(text) {
  const out = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*=\s*(.*)$/.exec(line); if (!m) continue
    let v = m[2].trim()
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1); else v = v.replace(/(^|\s+)#.*$/, '')
    if (!v || isRef(v)) continue
    const pass = /^[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:([^\s/@]+)@/i.exec(v)?.[1]
    if (pass) out.push(pass)
    const random = v.length >= 16 && /^[A-Za-z0-9_\-+/=.]+$/.test(v) && /\d/.test(v) && /[A-Za-z]/.test(v) && !/^[./]/.test(v)
    if (secretName(m[1]) || random || redactText(v) !== v) out.push(v)
  }
  return out
}
