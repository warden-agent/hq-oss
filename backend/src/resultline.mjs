// How HQ's own scripts inside its test sandbox (smokerun.mjs, scenariorun.mjs, uitesthost.mjs and the e2e stand-ins for them) give HQ their results (Bug 501).
// Not a file in the checkout: the app under test, its installs and its tests run in the same sandbox, and could write a passing one. A result is one line on
// the script's own stdout, which nothing the script starts writes to (each part's output is piped to the script and kept, never passed on):
//   HQ-RESULT <signature> <json: { k: kind, n: count, v: value }>
// signed with a key HQ makes for the run and gives the script on its stdin, which the script reads whole before it starts anything. Not on its command line or
// in its environment: sandboxed code can read both of another process of the same user (spike 2026-12-03, macOS: sysctl KERN_PROCARGS2 from inside HQ's test
// sandbox). On Linux a process can open another's stdout through /proc/<pid>/fd/1 and write a line of its own there, or read one off: without the key it can
// neither sign a line nor change one it read. `n` counts the script's lines: for each kind the line with the highest wins, so a line read off and said again
// can only be an older word of the script's, never one it didn't say. Plain Node, no imports from HQ.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'

export const MARK = 'HQ-RESULT'
/** The longest line HQ takes: a UI tester's scenario with its log (12,000 characters an answer) is well under it. */
const MAX_LINE = 16 << 20
const KEY = /^[0-9a-f]{64}$/
const sign = (key, json) => createHmac('sha256', Buffer.from(key, 'hex')).update(json).digest('hex')

/** A new key for one run: what HQ writes to the script's stdin. */
export const newKey = () => randomBytes(32).toString('hex')

/** The script's side: what HQ gave it on its stdin, read whole before it starts anything: its key on the first line (null when none came, stdin empty or
 *  not a key: then what it says is signed with nothing HQ knows, and HQ takes none of it), and the lines after it, for a script HQ tells more (the UI
 *  tester's host: the token its callers must show, Bug 516). Stdin can be read once: a script calls this or readKey, once. */
export function readInput() {
  let s = ''; try { s = fs.readFileSync(0, 'utf8') } catch { /* no stdin */ }
  const [first = '', ...more] = s.split('\n').map((l) => l.trim())
  return { key: KEY.test(first) ? first : null, more: more.filter(Boolean) }
}
/** The script's side: its key alone (readInput). */
export const readKey = () => readInput().key
/** Bug 516: the header with which HQ, the tester's hooks and its scenario tools show the UI tester's host (uitesthost.mjs) the run's control token. */
export const CONTROL_HEADER = 'x-hq-control'
/** The script's side: `say(kind, value)` writes one signed line to stdout and resolves once it is out of this process (a script that exits next loses
 *  nothing). `say.count()`: how many lines it has said. */
export function sayer(key) {
  let n = 0
  const say = (kind, value) => new Promise((resolve) => { process.stdout.write(lineOf(key, kind, ++n, value), () => resolve()) })
  say.count = () => n
  return say
}

/** One line as a script says it: its `n`th, of `kind`, signed with `key` (null: signed with nothing, as a script with no key says it). */
export function lineOf(key, kind, n, value) {
  const json = JSON.stringify({ k: kind, n, v: value })
  return `${MARK} ${key ? sign(key, json) : '-'} ${json}\n`
}

/** HQ's side: reads a script's stdout as it comes (`feed`, runSandboxed's onStdout) and keeps, of each kind, the value of the signed line with the highest
 *  count. Anything else on stdout (unsigned, signed with another key, cut off, not JSON, too long) is passed over. `last(kind)`: that value (undefined:
 *  none). `count`: the highest count seen, any kind. `pop(kind)`: `last` once, then forgotten until a newer line of the kind comes. `each(kind, value)`:
 *  called with every signed line as it comes, for a stream of them (a recording's lines, Bug 541: the caller tells one said again by its own numbers). */
export function resultReader(key, each) {
  const latest = new Map(); let rest = '', skipping = false, count = 0
  const line = (l) => {
    if (!l.startsWith(`${MARK} `)) return
    const a = l.indexOf(' ', MARK.length + 1); if (a < 0) return
    const sig = l.slice(MARK.length + 1, a), json = l.slice(a + 1)
    if (!/^[0-9a-f]{64}$/.test(sig)) return
    const want = Buffer.from(sign(key, json), 'hex'); if (!timingSafeEqual(want, Buffer.from(sig, 'hex'))) return
    let o; try { o = JSON.parse(json) } catch { return }
    if (!o || typeof o.k !== 'string' || !Number.isSafeInteger(o.n) || o.n < 1 || !('v' in o)) return
    each?.(o.k, o.v)
    const had = latest.get(o.k); if (!had || o.n > had.n) latest.set(o.k, { n: o.n, v: o.v })
    count = Math.max(count, o.n)
  }
  return {
    feed(chunk) {
      rest += chunk
      for (let i = rest.indexOf('\n'); i >= 0; i = rest.indexOf('\n')) {
        const l = rest.slice(0, i); rest = rest.slice(i + 1)
        if (skipping) { skipping = false; continue } // the end of a line too long to take
        line(l)
      }
      if (rest.length > MAX_LINE) { rest = ''; skipping = true }
    },
    last: (kind) => latest.get(kind)?.v,
    pop(kind) { const v = latest.get(kind); if (!v || v.taken) return undefined; v.taken = true; return v.v },
    count: () => count,
  }
}
/** The last line of a run's output that isn't one of these results: what it said last, in its own words, when it gave no result. */
export const lastWords = (output) => output.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith(`${MARK} `)).at(-1)
