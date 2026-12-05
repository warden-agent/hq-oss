// Types for safefs.mjs (Bug 484: files sandboxed code could have written, read and copied without following links).
import type fs from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'

export function isPlainFile(st: fs.Stats): boolean
export function plainFolder(dir: string): boolean
export function ownFolder(p: string): boolean
export function plainUnder(root: string, p: string): boolean
export function plainWay(root: string, rel: string): string | null
export function realUnder(root: string, p: string): boolean
export function readPlain(file: string, o?: { under?: string; encoding?: BufferEncoding }): string
export function readPlain(file: string, o: { under?: string; encoding: null }): Buffer
export function writePlain(file: string, data: string | Uint8Array, o?: { append?: boolean }): void
export function copyPlain(from: string, to: string, o?: { under?: string }): { copied: number; skipped: string[] }
export function openSqlitePlain(file: string): DatabaseSync
export function withSidecars(rel: string): string[]
export function stateHash(paths: string[], root: string): string
