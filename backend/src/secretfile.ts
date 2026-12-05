// Bug 513: HQ's secrets kept in files (the UI token, the hello key, each agent's tmux token) and every check of a secret someone presents. Two rules,
// each only here:
// 1. A secret is taken from its file only in the shape HQ writes it (its length and alphabet). Anything else (an empty file a full disk left, spaces,
//    a few characters) counts as no secret: HQ makes a new one and writes it whole (privatehome.ts writePrivate), or says why it can't and doesn't start.
// 2. A presented secret matches only a stored one that is the same and not empty, so an empty or missing value never passes, whatever HQ holds.
//    In constant time, so how long a refusal takes says nothing about how much of a guess was right.
import { timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import { writePrivate } from './privatehome.ts'

/** config.ts newToken's shape: 24 random bytes as base64url, 32 characters. The UI token, agents' tokens and their tmux tokens. */
export const TOKEN_SHAPE = /^[A-Za-z0-9_-]{32}$/
/** hello.ts's key: 32 random bytes as hex. */
export const KEY_SHAPE = /^[0-9a-f]{64}$/

/** Whether `presented` is `stored`: both non-empty strings, the same length and the same bytes (compared in constant time). */
export function sameSecret(presented: unknown, stored: unknown): boolean {
  if (typeof presented !== 'string' || typeof stored !== 'string' || !presented || !stored) return false
  const a = Buffer.from(presented), b = Buffer.from(stored)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** The secret in `file` (spaces and line ends around it dropped) when it has `shape`; null when the file is missing, unreadable or holds anything else. */
export function readSecret(file: string, shape: RegExp): string | null {
  let s: string; try { s = fs.readFileSync(file, 'utf8').trim() } catch { return null }
  return shape.test(s) ? s : null
}

/** A secret HQ keeps: its value, and whether HQ just made it: 'new' (there was no file) or 'bad' (the file held no secret of its shape). */
export type Kept = { value: string; made: 'new' | 'bad' | null }
/** Why HQ can't start: it couldn't write a secret it needs. The message is for the user, whole. */
export class SecretUnwritable extends Error {}

/** The secret in `file`, or a new one from `make` written there for its owner alone. A good file is left as it is, byte for byte. `what` names the
 *  secret in the message of the SecretUnwritable thrown when the new one can't be written (a full disk): the old file is then left as it was. */
export function keepSecret(file: string, shape: RegExp, make: () => string, what: string): Kept {
  const value = readSecret(file, shape); if (value) return { value, made: null }
  let had = false; try { fs.lstatSync(file); had = true } catch { /* no file: a first start */ }
  const fresh = make(); if (!shape.test(fresh)) throw new Error(`a new ${what} is not in its own shape`) // HQ's own mistake, never the user's
  try { writePrivate(file, fresh) } catch (e) {
    const why = (e as NodeJS.ErrnoException).code === 'ENOSPC' ? 'the disk is full' : (e as Error).message
    throw new SecretUnwritable(`HQ can't start: it couldn't save ${what} in ${file} (${why}). Make room or fix that file, then start HQ again.`)
  }
  return { value: fresh, made: had ? 'bad' : 'new' }
}
