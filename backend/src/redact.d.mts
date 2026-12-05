// Types for redact.mjs (Bug 505: secrets kept out of what HQ writes down).
export type Known = { values?: string[]; also?: (text: string) => string }
export const HIDDEN: '[hidden]'
export function secretName(name: string, o?: { url?: boolean }): boolean
export function redactText(s: string, known?: Known): string
export function redactUrl(u: string, known?: Known): string
export function redactDeep<T>(v: T, known?: Known, key?: string): T
export function envSecrets(text: string): string[]
export function keyLine(line: string): boolean
export const KEY_LINES: number
