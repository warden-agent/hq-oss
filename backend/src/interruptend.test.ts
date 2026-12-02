// Bug 451: an agent stopped while its turn was interrupted (Escape in its terminal, Bug 110) kept `interrupted_at` after it ended, after a restart too.
// Every way an agent ends passes through agents.ts update with status 'exited': that write clears it, and nothing sets it on an ended agent again.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.HQ_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-interruptend-'))
const { migrate, run } = await import('./db.ts')
const { update, getAgent } = await import('./agents.ts')
const { bus } = await import('./events.ts')
migrate()

const agent = (id: string, status: string): void => run("INSERT INTO agents(id, role, model_alias, token_hash, status, started_at) VALUES (?, 'engineer', 'opus', 'h', ?, 0)", id, status)

test('an agent that ends loses its interrupt, and the page hears it; one that goes on keeps it', () => {
  const patches: Record<string, unknown>[] = []
  const onPatch = (p: { entity: string; id: string; patch: Record<string, unknown> }) => { if (p.entity === 'agent' && p.id === 'b451a') patches.push(p.patch) }
  bus.on('patch', onPatch)
  try {
    agent('b451a', 'idle'); update('b451a', { interrupted_at: 5 })
    update('b451a', { last_event_at: 7 }); update('b451a', { status: 'idle' }); update('b451a', { status: 'working' })
    assert.equal(getAgent('b451a')!.interrupted_at, 5, 'only an end clears it (a turn that ends normally is hooks.ts / turnEnded)')
    update('b451a', { status: 'exited', ended_at: 9, ended_why: 'stopped' })
    assert.equal(getAgent('b451a')!.interrupted_at, null)
    assert.equal(patches.at(-1)!.interrupted_at, null, 'the page drops its copy too')
  } finally { bus.off('patch', onPatch) }
})

test('a late interrupt for an agent that has ended is not written; the rest of that write is', () => {
  agent('b451b', 'exited')
  update('b451b', { interrupted_at: 11, mod_seen_at: 12 })
  const a = getAgent('b451b')!
  assert.deepEqual([a.interrupted_at, a.mod_seen_at], [null, 12])
  agent('b451c', 'idle'); update('b451c', { interrupted_at: 13 }); assert.equal(getAgent('b451c')!.interrupted_at, 13, 'a live one still gets it')
})
