import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
export const id = (prefix: string): string => `${prefix}-${randomUUID().slice(0, 8)}`
export const sha = (s: string): string => createHash('sha256').update(s).digest('hex')
export const short = (s: string): string => sha(s).slice(0, 12)
/** POSIX shell single-quote quoting (printf %q equivalent for our purposes). */
export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`
/** Bug 575: a command Claude Code starts (an MCP server) begins in Claude Code's own folder, which HQ's sandboxes hide (the home), and the /bin/sh inside
 *  the sandbox then prints "getcwd: cannot access parent directories" on the server's stderr before anything else. This starts it from `dir` (a folder it
 *  may read) instead: a shell outside any sandbox moves there and becomes the command (`exec`: the same process, which Claude Code stops). */
export const startIn = (dir: string, c: { command: string; args: string[] }): { command: string; args: string[] } =>
  ({ command: '/bin/sh', args: ['-c', 'cd -- "$0" && exec "$@"', dir, c.command, ...c.args] })
/** The path with its links resolved, or as given when it can't be (it doesn't exist yet). */
export const real = (p: string): string => { try { return fs.realpathSync(p) } catch { return p } }
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
/** A TCP port: a whole number from 1 to 65535. */
export const isPort = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535
/** `v` as a port, checked where it goes into a command, a URL, a settings file or a sandbox profile; anything else throws (Bug 486: a "port" read from a
 *  file sandboxed code could write was put into a shell command). `what` names it in the error. */
export function asPort(v: unknown, what: string): number {
  if (!isPort(v)) throw new Error(`${what} isn't a port number (1–65535): ${String(JSON.stringify(v)).slice(0, 40)}`)
  return v
}
export function j<T>(s: string | null | undefined, fallback: T): T { try { return s ? (JSON.parse(s) as T) : fallback } catch { return fallback } }
/** Bug 507: a request's body is read in reqguard.ts, which stops at the limit; here too for the code that imports it from here. */
export { readJson, TooLarge } from './reqguard.ts'
/** A JSON body as an object ({} when it's missing or isn't one). */
export const asObject = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
