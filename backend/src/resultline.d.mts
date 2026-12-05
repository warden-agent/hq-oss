// Types for resultline.mjs (Bug 501: HQ's sandboxed scripts give their results on their own stdout, signed with a key only they and HQ have).
export const MARK: string
export function newKey(): string
export function readKey(): string | null
export function readInput(): { key: string | null; more: string[] }
export const CONTROL_HEADER: string
export function sayer(key: string | null): ((kind: string, value: unknown) => Promise<void>) & { count: () => number }
export function lineOf(key: string | null, kind: string, n: number, value: unknown): string
export type ResultReader = { feed: (chunk: string) => void; last: (kind: string) => unknown; pop: (kind: string) => unknown; count: () => number }
export function resultReader(key: string, each?: (kind: string, value: unknown) => void): ResultReader
export function lastWords(output: string): string | undefined
