// Bug 541: HQ writes a recording's files itself (actions.jsonl, api.jsonl, browser.jsonl, snaps.jsonl, console-refs.jsonl, server.log), in its own folder,
// from the lines the recorder told it on the signed channel of the script it runs in (recorder.mjs `tell`, resultline.mjs). They used to be files the
// recorder wrote in the throwaway checkout, where the app under test runs and can write too: an app could take its 500 out of api.jsonl, and a finding
// about that 500 read "fixed" on its replay (findingrules.ts judgeInCode), or hide it from the backend checker.
// Each line names its folder (`f`: '' or a scenario's id), the folder's era (`e`: a scenario started again begins anew) and its number there (`s`). A line
// said again (on Linux a process can read the script's stdout, and say what it read again) is written once. A recording counts only when every line the
// script said it had came (`complete`), and each snapshot copy HQ takes still has the hash the recorder told (`snapshotsHold`).
import fs from 'node:fs'
import path from 'node:path'
import { isPlainFile, stateHash } from './safefs.mjs'
import { asObject } from './util.ts'

/** The files of a recording, by the name the recorder gives each line's file. */
export const REC_FILES: Record<string, string> = { actions: 'actions.jsonl', api: 'api.jsonl', browser: 'browser.jsonl', snaps: 'snaps.jsonl',
  'console-refs': 'console-refs.jsonl', server: 'server.log' }
const TAG = /^[A-Za-z0-9_-]{0,64}$/, HASH = /^[0-9a-f]{64}$/, MAX_LINE = 1 << 20
const { O_WRONLY, O_CREAT, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = fs.constants
const whole = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0

export type RecordingSink = {
  /** One line the recorder told (resultReader's `each` for kind 'rec'): written to its folder's file, once. Anything that isn't one is passed over. */
  take: (v: unknown) => void
  /** Whether the folder `tag` has every line the script said it had (`said`: recorder.mjs `said()`, { e, lines }), of that era. */
  complete: (tag: string, said: unknown) => boolean
  /** Whether each snapshot of the folder `tag` that HQ copied into `dir`/snapshots has the hash the recorder told for it, `paths` the state paths. */
  snapshotsHold: (tag: string, dir: string, paths: string[]) => boolean
  /** Closes the files. Lines that come later open them again. */
  close: () => void
}
type Folder = { e: number; dir: string; seen: Set<number>; fds: Map<string, number>; snaps: Map<number, string> }

/** A sink for one run's recordings. `folderOf(tag)`: HQ's own folder for a recorder's folder, or null for one HQ keeps nothing of (the UI tester's host
 *  records between scenarios too). The folder is HQ's: no sandboxed run can write there. Its files start empty, and again with each new era. */
export function recordingSink(folderOf: (tag: string) => string | null): RecordingSink {
  const folders = new Map<string, Folder>()
  const shut = (f: Folder): void => { for (const fd of f.fds.values()) { try { fs.closeSync(fd) } catch { /* closed */ } } f.fds.clear() }
  const begin = (tag: string, e: number): Folder | null => {
    const dir = folderOf(tag); if (!dir) return null
    const had = folders.get(tag); if (had) shut(had)
    fs.mkdirSync(dir, { recursive: true }); for (const name of Object.values(REC_FILES)) fs.rmSync(path.join(dir, name), { force: true })
    const f: Folder = { e, dir, seen: new Set(), fds: new Map(), snaps: new Map() }; folders.set(tag, f); return f
  }
  const fdOf = (f: Folder, file: string): number => {
    let fd = f.fds.get(file); if (fd !== undefined) return fd
    fd = fs.openSync(path.join(f.dir, REC_FILES[file]!), O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_NONBLOCK, 0o644)
    if (!isPlainFile(fs.fstatSync(fd))) { fs.closeSync(fd); throw new Error(`not a plain file: ${REC_FILES[file]}`) }
    f.fds.set(file, fd); return fd
  }
  return {
    take(v) {
      const o = asObject(v), { f: tag, e, s, file, line } = o
      if (typeof tag !== 'string' || !TAG.test(tag) || !whole(e) || !whole(s) || s < 1 || typeof file !== 'string' || !Object.hasOwn(REC_FILES, file)) return
      if (typeof line !== 'string' || line.length > MAX_LINE) return
      let f = folders.get(tag)
      if (!f || e > f.e) { const made = begin(tag, e); if (!made) return; f = made }
      if (e < f.e || f.seen.has(s)) return
      const snap = asObject(o.snap)
      try { fs.writeSync(fdOf(f, file), `${line.replace(/\n/g, ' ')}\n`) } catch { return } // not written: so not seen, and the recording isn't whole
      f.seen.add(s)
      if (file === 'snaps' && whole(snap.n) && typeof snap.hash === 'string' && HASH.test(snap.hash)) f.snaps.set(snap.n, snap.hash)
    },
    complete(tag, said) {
      const f = folders.get(tag), o = asObject(said)
      if (!f || o.e !== f.e || !whole(o.lines)) return false
      for (let i = 1; i <= o.lines; i++) if (!f.seen.has(i)) return false
      return true
    },
    snapshotsHold(tag, dir, paths) {
      const f = folders.get(tag); if (!f) return false
      for (const [n, hash] of f.snaps) if (stateHash(paths, path.join(dir, 'snapshots', String(n).padStart(4, '0'))) !== hash) return false
      return true
    },
    close() { for (const f of folders.values()) shut(f) },
  }
}
