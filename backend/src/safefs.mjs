// Files that sandboxed code could have written or replaced, as HQ reads, writes and copies them (Bug 484). A scenario, the UI tester's host, HQ's look at the
// app and its tester all run sandboxed in a throwaway checkout and leave their results there; the backend, which isn't sandboxed, then reads or copies them.
// A link they planted there (`result.json` → a secret, `start-output.log` → the user's git config) must never be followed: here only regular files and
// folders count, a file is opened with O_NOFOLLOW, and a file with another name somewhere (a hard link) is refused too.
// Plain Node, no imports from HQ: the sandboxed scripts (recorder.mjs) use it as well. Types: safefs.d.mts.
import fs from 'node:fs'
import path from 'node:path'

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = fs.constants

/** A regular file with no other name: not a link, a folder, a pipe or a device, and not a hard link to a file elsewhere. */
export const isPlainFile = (st) => st.isFile() && st.nlink === 1

/** Whether `dir` is a real folder now, not a link to one (the folders above it may be links: /tmp is one on macOS). Bug 509: a run on a Mac may swap the
 *  checkout it ran in for a link, so a checkout HQ made counts only while this holds; plainUnder checks what is below its root, never the root itself. */
export const plainFolder = (dir) => { try { return fs.lstatSync(dir).isDirectory() } catch { return false } }
/** Bug 526: whether `p` is a real folder (not a link) of this user's. What HQ and its test runs sweep out of /tmp by name (`hq-run-tmp-<pid>-`,
 *  `hqt-<pid>-`) is everyone's to make there: another user's, or a link to somewhere else, is never removed or looked into. */
export const ownFolder = (p) => { try { const st = fs.lstatSync(p); return st.isDirectory() && st.uid === process.getuid?.() } catch { return false } }
const outside = (rel) => rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)

/** Whether `p` is `root` or inside it with no link anywhere below `root` (every part exists and is a real folder, the last a real folder or file). `root`
 *  itself is HQ's own and may sit under a link (/tmp is one on macOS). */
export function plainUnder(root, p) {
  const rel = path.relative(path.resolve(root), path.resolve(p))
  if (rel === '') return true
  if (outside(rel)) return false
  let at = path.resolve(root)
  const parts = rel.split(path.sep)
  for (const [i, part] of parts.entries()) {
    at = path.join(at, part)
    let st; try { st = fs.lstatSync(at) } catch { return false }
    if (st.isSymbolicLink() || (i < parts.length - 1 && !st.isDirectory())) return false
  }
  return true
}

/** Bug 509: makes the folder `rel` below `root`, and each folder on the way, as real folders, never through a link (HQ writes in it next, and a link on the
 *  way would take the write somewhere else). Null when they are all real folders now; else the first part of the way that isn't (relative to `root`, '.'
 *  for `root` itself, `rel` when it leads out of `root`), and nothing is made past it. */
export function plainWay(root, rel) {
  if (!plainFolder(root)) return '.'
  const r = path.relative(path.resolve(root), path.resolve(root, rel)); if (r === '') return null
  if (outside(r)) return rel
  let at = path.resolve(root); const parts = r.split(path.sep)
  for (const [i, part] of parts.entries()) {
    at = path.join(at, part)
    try { fs.mkdirSync(at, { mode: 0o755 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
    if (!fs.lstatSync(at).isDirectory()) return parts.slice(0, i + 1).join('/')
  }
  return null
}
/** Bug 509: whether `p` is `root` or inside it by its real path: links followed, so one in the tree that points elsewhere in it counts, and one that
 *  leads out doesn't. `root` itself must be a real folder. For where a sandboxed run starts: its sandbox lets it write the folder it starts in, by that
 *  folder's real path. */
export function realUnder(root, p) {
  if (!plainFolder(root)) return false
  try { const r = path.relative(fs.realpathSync(root), fs.realpathSync(p)); return r === '' || !outside(r) } catch { return false }
}

/** Opens a regular file to read without following a link at its name; throws when it is anything else. Non-blocking, so a pipe planted under the name
 *  can't hang the backend. */
function openPlain(file) {
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    if (!isPlainFile(fs.fstatSync(fd))) throw Object.assign(new Error(`not a plain file: ${file}`), { code: 'ENOTPLAIN' })
    return fd
  } catch (e) { fs.closeSync(fd); throw e }
}

/** Writes all of `data` to `fd`. */
function writeAll(fd, data) {
  const b = typeof data === 'string' ? Buffer.from(data) : data
  for (let at = 0; at < b.length;) at += fs.writeSync(fd, b, at, b.length - at)
}

/** Given `under` (a checkout sandboxed code ran in): `under` is a real folder and nothing between it and `p` is a link (Bug 509). */
const plainIn = (under, p) => plainFolder(under) && plainUnder(under, p)
/** A file's contents, only when it is a plain file (and, given `under`, no folder between there and it, nor `under` itself, is a link). Throws like
 *  readFileSync otherwise. */
export function readPlain(file, o = {}) {
  if (o.under !== undefined && !plainIn(o.under, file)) throw Object.assign(new Error(`a link on the way to ${file}`), { code: 'ENOTPLAIN' })
  const fd = openPlain(file)
  try { return fs.readFileSync(fd, o.encoding === null ? undefined : (o.encoding ?? 'utf8')) } finally { fs.closeSync(fd) }
}

/** Writes (or with `append`, adds to) a file without following a link at its name, and refuses a hard link. A new file is made when there is none. */
export function writePlain(file, data, o = {}) {
  const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK | (o.append ? O_APPEND : 0), 0o644)
  try {
    if (!isPlainFile(fs.fstatSync(fd))) throw Object.assign(new Error(`not a plain file: ${file}`), { code: 'ENOTPLAIN' })
    if (!o.append) fs.ftruncateSync(fd, 0)
    writeAll(fd, data)
  } finally { fs.closeSync(fd) }
}

/** Copies `from` (a folder or a file) to `to`, taking only regular files and folders: links, pipes, sockets, devices and hard-linked files are left out
 *  (listed in `skipped`, relative to `from`). Each file is made new at `to` (O_EXCL), so a copy never writes through anything already there. `under`: `from`
 *  counts only when no folder between that root and it, nor the root itself, is a link. Nothing is copied when `from` itself is missing or not plain (`copied` 0). */
export function copyPlain(from, to, o = {}) {
  const out = { copied: 0, skipped: [] }
  if (o.under !== undefined && !plainIn(o.under, from)) { out.skipped.push('.'); return out }
  const walk = (src, dst, rel) => {
    let st; try { st = fs.lstatSync(src) } catch { return }
    if (st.isDirectory()) {
      try { fs.mkdirSync(dst, { mode: 0o755 }) } catch (e) { if (e.code !== 'EEXIST' || !fs.lstatSync(dst).isDirectory()) throw e }
      for (const n of fs.readdirSync(src).sort()) walk(path.join(src, n), path.join(dst, n), rel ? `${rel}/${n}` : n)
      return
    }
    if (!isPlainFile(st)) { out.skipped.push(rel || '.'); return }
    let fd; try { fd = openPlain(src) } catch { out.skipped.push(rel || '.'); return } // replaced meanwhile
    let data; try { data = fs.readFileSync(fd) } finally { fs.closeSync(fd) }
    const w = fs.openSync(dst, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o644)
    try { writeAll(w, data) } finally { fs.closeSync(w) }
    out.copied++
  }
  let top; try { top = fs.lstatSync(from) } catch { return out }
  if (!top.isDirectory() && !isPlainFile(top)) { out.skipped.push('.'); return out }
  fs.mkdirSync(path.dirname(path.resolve(to)), { recursive: true }) // HQ's own folder
  walk(from, to, '')
  return out
}

/** Opens a SQLite file read-only, only when it and its -wal, -shm and -journal files are plain files (or absent): SQLite opens those by name and writes the
 *  -shm one even when reading. Throws otherwise. */
export function openSqlitePlain(file) {
  for (const f of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) {
    let st; try { st = fs.lstatSync(f) } catch { if (f === file) throw new Error(`no such file: ${file}`); continue }
    if (!isPlainFile(st)) throw Object.assign(new Error(`not a plain file: ${f}`), { code: 'ENOTPLAIN' })
  }
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  return new DatabaseSync(file, { readOnly: true })
}
