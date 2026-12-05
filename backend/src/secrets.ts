// Bug 505: what HQ stores and shows (the events log, an agent's activity line, recordings HQ writes itself) goes through scrub(): redact.mjs's rules, plus
// HQ's own secrets by value. Those are its UI token and every agent's token (live or revoked): newToken's shape, 32 characters of base64url, found by hash,
// so nothing else of that shape is touched and a token that leaked into a log (Bug 510's mod error) reads as [hidden].
// Events from before this were written whole: scrubStoredEvents() goes over them once, a batch at a time, and keeps how far it got.
import { getSetting, one, q, run, setSetting } from './db.ts'
import { readUiToken } from './config.ts'
import { sha } from './util.ts'
import { HIDDEN, redactDeep, redactText, type Known } from './redact.mjs'

const TOKEN_LIKE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])/g
let uiHash: string | null | undefined
const uiTokenHash = (): string | null => {
  if (uiHash === undefined) { const t = readUiToken(); uiHash = t ? sha(t) : null } // Bug 513: none of a token's shape is no token
  return uiHash
}
/** One of HQ's own tokens? An agent's, by its hash in the agents table (only words of a token's shape get here: rare), or the UI token. */
const ours = (word: string): boolean => {
  const h = sha(word)
  if (h === uiTokenHash()) return true
  try { return !!one('SELECT 1 AS x FROM agents WHERE token_hash = ? LIMIT 1', h) } catch { return false }
}
const HQ: Known = { also: (s) => s.replace(TOKEN_LIKE, (w) => ours(w) ? HIDDEN : w) }

/** A text with its secrets hidden: redact.mjs's rules and HQ's own tokens. */
export const scrub = (s: string): string => redactText(s, HQ)
/** A JSON-like value (an event's payload) with its secrets hidden, its shape kept. */
export const scrubDeep = <T>(v: T): T => redactDeep(v, HQ)

const BATCH = 500
/** Bug 505: the events written before HQ hid secrets in them, scrubbed once at start-up: in batches of BATCH rows, each its own tick (other work goes
 *  between), oldest first, up to the last event the first start found (later ones were scrubbed as they were written). How far it got is a setting, so a
 *  restart goes on from there. Resolves with the rows it changed. */
export function scrubStoredEvents(o: { batch?: number; tick?: (fn: () => void) => void } = {}): Promise<number> {
  type Mark = { upTo: number; done: number }
  let mark = getSetting<Mark | null>('events_scrubbed', null)
  if (!mark) { mark = { upTo: one<{ id: number | null }>('SELECT MAX(id) AS id FROM events')?.id ?? 0, done: 0 }; setSetting('events_scrubbed', mark) }
  const tick = o.tick ?? ((fn) => { setImmediate(fn) }), size = o.batch ?? BATCH
  let changed = 0
  return new Promise((resolve) => {
    const step = (): void => {
      const m = mark!
      if (m.done >= m.upTo) return resolve(changed)
      try {
        const rows = q<{ id: number; payload: string }>('SELECT id, payload FROM events WHERE id > ? AND id <= ? ORDER BY id LIMIT ?', m.done, m.upTo, size)
        for (const r of rows) {
          let p: unknown; try { p = JSON.parse(r.payload) } catch { continue }
          const s = JSON.stringify(scrubDeep(p)); if (s !== r.payload) { run('UPDATE events SET payload = ? WHERE id = ?', s, r.id); changed++ }
        }
        m.done = rows.length ? rows.at(-1)!.id : m.upTo; setSetting('events_scrubbed', m)
      } catch { return resolve(changed) } // the database is closing: the next start goes on
      tick(step)
    }
    step()
  })
}
