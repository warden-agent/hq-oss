// Bug 512: HQ's home holds everything HQ stored (its database), the UI token and the link that carries it, agents' tokens and the logs. It is
// the user's alone: the folder 0700 and what is in it the owner's only. Set here, on every start and for what earlier versions saved (a home made
// at 0755, a database at 0644). Never through a umask: the backend's umask also reaches what HQ, git and its agents write in the user's own repos
// and worktrees, which keep the user's own modes.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const real = (p: string): string => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }

/** HQ's database file, made if missing so SQLite opens it as it is: readable by its owner only. SQLite gives the `-wal` and `-shm` files it
 *  makes the main file's mode; ones an earlier version left are made private here. */
export function privateDb(file: string): void {
  fs.closeSync(fs.openSync(file, 'a', 0o600))
  for (const f of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) { try { fs.chmodSync(f, 0o600) } catch { /* not there */ } }
}

/** Writes `text` to `file` for its owner only, whole (a reader never sees half of it, and a link at `file` is replaced, not followed). Bug 513: a write
 *  that fails (a full disk) leaves `file` as it was and no temp file behind; one that worked is on the disk before it takes `file`'s name. */
export function writePrivate(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`
  fs.rmSync(tmp, { force: true }) // one a crashed start of the same pid left; 'wx' below then makes it new, never through a link
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600)
    try { fs.writeFileSync(fd, text); fs.fchmodSync(fd, 0o600); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    fs.renameSync(tmp, file)
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e }
}

/** Takes group and others' access off `home` and everything in it; the owner keeps its own bits (HQ's copy of Claude Code stays executable).
 *  Links are left alone and never followed (what one points at isn't HQ's), and so is what another account owns. Nothing at all happens when
 *  `home` is the user's home folder or a filesystem root (an HQ_HOME set so): those hold far more than HQ's. Returns what it changed. */
export function tightenHome(home: string): string[] {
  const top = real(home)
  if (top === path.parse(top).root || top === real(os.homedir())) return []
  const uid = process.getuid?.(), changed: string[] = [], todo = [top]
  while (todo.length) {
    const p = todo.pop()!
    let st: fs.Stats; try { st = fs.lstatSync(p) } catch { continue } // gone meanwhile
    if (st.isSymbolicLink() || (uid !== undefined && st.uid !== uid)) continue
    if (st.mode & 0o077) { try { fs.chmodSync(p, st.mode & 0o700); changed.push(p) } catch { /* the next start */ } }
    if (st.isDirectory()) { try { for (const n of fs.readdirSync(p)) todo.push(path.join(p, n)) } catch { /* unreadable: left as it is */ } }
  }
  return changed
}
