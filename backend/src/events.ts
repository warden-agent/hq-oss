// Append-only event log + in-process bus. Every inbound record (hook, mod, status line, system)
// goes through here, then reducers update state and the WS layer broadcasts patches.
import { EventEmitter } from 'node:events'
import { insert, now } from './db.ts'
import { scrubDeep } from './secrets.ts'

export type HqEvent = { id?: number; agentId: string | null; sessionId?: string | null; source: 'hook' | 'mod' | 'statusline' | 'system' | 'mcp' | 'ui'; kind: string; payload: Record<string, unknown>; at: number }
export const bus = new EventEmitter()
bus.setMaxListeners(100)

/** Bug 505: the payload is stored and passed on with its secrets hidden (secrets.ts): a command's token, a URL's ?token=, HQ's own tokens. */
export function emit(ev: Omit<HqEvent, 'at'> & { at?: number }): HqEvent {
  const full: HqEvent = { ...ev, payload: scrubDeep(ev.payload), at: ev.at ?? now() }
  full.id = insert('INSERT INTO events(agent_id, session_id, source, kind, payload, created_at) VALUES (?,?,?,?,?,?)',
    full.agentId, full.sessionId ?? null, full.source, full.kind, JSON.stringify(full.payload), full.at) // Bug 121: the Events tab joins its history and live lines by row id
  bus.emit('event', full)
  bus.emit(`event:${full.kind}`, full)
  return full
}

// Entity patches for the UI: { entity, id, patch } — emitted by reducers, consumed by ws.ts
export type Patch = { entity: string; id: string; patch: Record<string, unknown> | null }
export function patch(entity: string, id: string, p: Record<string, unknown> | null): void { bus.emit('patch', { entity, id, patch: p } satisfies Patch) }
