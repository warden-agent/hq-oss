// Stand-in for the part of Claude Code that runs HQ's mod: it loads the real plugin/hooks/register.js (a fresh copy each time, since
// the mod keeps its state in the module's own variables) and gives it a `$`. The network calls are real; the clock and the prompt
// box are the test's, so a test decides when the mod's 1.5 s clock ticks and when a prompt goes in. No Claude Code, no tokens.
// Bug 566: a hot reload, as 2.1.322 does one (a deploy rewrites the mod): `unload()` ends the old copy (its clock stops, and nothing it
// was waiting for comes back to it: an open request stays open at the server, its answer never reaches the old copy), and a new copy
// is started with the same `state`, the session's `$.state`, which outlives the reload as the engine's does.
import fs from 'node:fs'
import path from 'node:path'

const SOURCE = fs.readFileSync(path.resolve(import.meta.dirname, '../../plugin/hooks/register.js'), 'utf8')
let copies = 0

export type ModHost = Awaited<ReturnType<typeof startMod>>
/** The session's `$.state` (2.1.322): values by `<plugin>/<key>`, each with its version. One per session; a reloaded copy is given the same. */
export type ModState = Map<string, { value: unknown; version: number }>
export const modState = (): ModState => new Map()
/** Starts the mod as a session's start does. `backend`: HQ's hooks server. `submit`: what `$.prompt.submit` does with a batch's
 *  text; like Claude Code's it resolves once the prompt has gone in (which waits for the agent to be idle), or rejects. */
export async function startMod(o: { backend: string; agentId: string; tokenFile: string; submit: (text: string) => Promise<unknown>; state?: ModState | null }) {
  const mod = await import(`data:text/javascript;base64,${Buffer.from(`${SOURCE}\n// copy ${++copies}`).toString('base64')}`)
  const hooks = new Map<string, (...a: any[]) => any>(); mod.register((event: string, hook: (...a: any[]) => any) => hooks.set(event, hook))
  const ticks: (() => void)[] = [], over = new AbortController()
  let asks = 0, ended = 0, unanswered = 0, hellos = 0, gone = false
  const state = o.state ?? modState(), never = new Promise<never>(() => {}) // `state: null`: a Claude Code with no $.state
  /** What the engine does with an unloaded copy's waits: they never settle, so none of its code runs again. */
  const live = <T>(p: Promise<T>): Promise<T> => p.then((v) => gone ? never : v, (e) => gone ? never : Promise.reject(e))
  const held = new Map<string, Promise<void>>() // Bug 578: reports of these kinds wait here before they go (as if HQ were slow to answer the hello)
  const env: Record<string, string> = { HQ_BACKEND: o.backend, HQ_AGENT_ID: o.agentId, HQ_TOKEN_FILE: o.tokenFile, HOME: path.dirname(o.tokenFile) }
  const $ = {
    env: { get: async (name: string) => env[name] },
    fs: { read: async (file: string) => fs.readFileSync(file, 'utf8') },
    session: { id: async () => 'fake', model: async () => 'fake', cwd: async () => process.cwd(), usage: async () => ({}) },
    ui: { log: () => {} },
    clock: { every: (_ms: number, fn: () => void) => { ticks.push(fn); return { cancel: () => {} } } },
    prompt: { submit: (input: { text: string }) => live(o.submit(input.text)) },
    state: o.state === null ? undefined : { // only the mod's own plugin's values may be written (the engine refuses another's); JSON data only
      get: async (ref: { plugin: string; key: string }) => {
        const v = state.get(`${ref.plugin}/${ref.key}`); return v ? { value: JSON.parse(JSON.stringify(v.value)), version: v.version } : { version: 0 }
      },
      set: async (ref: { plugin: string; key: string }, value: unknown) => {
        if (gone) return never
        if (ref.plugin !== 'hq') throw new Error(`HooksError: $.state.set: ${ref.plugin}'s value is not this plugin's`)
        const k = `${ref.plugin}/${ref.key}`, version = (state.get(k)?.version ?? 0) + 1; state.set(k, { value: JSON.parse(JSON.stringify(value)), version })
        return { isSet: true, version }
      },
    },
    http: { fetch: (url: string, init?: RequestInit) => gone ? never : live((async () => {
      const next = /\/next\?/.test(url); if (next) asks++ // counted as the mod calls, before anything goes over the network
      if (/\/hello\?/.test(url)) hellos++
      const gate = /\/mod\/event$/.test(url) ? held.get(String(JSON.parse(String(init?.body ?? '{}')).kind)) : undefined; if (gate) await gate
      try { const r = await fetch(url, { ...init, signal: over.signal }); return { status: r.status, ok: r.ok, headers: {}, text: await r.text() } }
      catch (e) { unanswered++; throw new Error(`HooksError: hq: $.http.fetch(${url}) failed: ${String(e)}`) } // Claude Code's (2.1.322) names the URL
      finally { if (next) ended++ }
    })()) },
  }
  await hooks.get('session.start')!($, {}, async (e: unknown) => e)
  return {
    /** One tick of the mod's clock. */
    tick: (): void => { if (!gone) for (const f of ticks) f() },
    /** Bug 566: the engine drops this copy for a new one (a hot reload): its clock stops and nothing it waits for comes back to it. Its
     *  open requests stay open at the server, as the real engine leaves them (2.1.322). Start the new copy with the same `state`. */
    unload: (): void => { gone = true },
    /** The session's `$.state`, to give a reloaded copy. */
    state,
    /** How many `next` requests the mod has sent so far. */
    asks: (): number => asks,
    /** How many of them have ended: answered, refused or failed. */
    ended: (): number => ended,
    /** How many times the mod has asked the server to prove it is HQ (Bug 510: before each request that carries its token). */
    hellos: (): number => hellos,
    /** How many of the mod's requests of any kind got no answer (HQ away). */
    unanswered: (): number => unanswered,
    /** One of Claude Code's events, as the mod's hooks get it (e.g. `turn.complete`). */
    fire: (event: string, e: object): Promise<unknown> => hooks.get(event)!($, e, async (x: unknown) => x),
    /** A model request of a turn (`turn.step`, a streaming hook), answered with `result` (e.g. `{ toolUses: [{ name: 'Read' }] }`). */
    step: async (e: object, result: object): Promise<void> => {
      const g = hooks.get('turn.step')!($, e, async function* () { yield* []; return result }); while (!(await g.next()).done) { /* to its end */ }
    },
    /** Bug 578: the mod's reports of this kind (e.g. `turn.start`) are held on their way to HQ until the returned function is called. */
    hold: (kind: string): (() => void) => { let go = (): void => {}; held.set(kind, new Promise<void>((r) => { go = r })); return () => { held.delete(kind); go() } },
    /** The session is over: its open requests end. */
    stop: (): void => over.abort(),
  }
}
