// The Models menu (top bar): the project's mode, which is the Claude models its agents and HQ's checks run on (Base, Default, Pro), and the running agents
// a change of mode hasn't reached. A pick is saved at once and counts for everything that starts from then on. A running agent keeps the model it started
// on: "Switch them now" gives each a fresh start (a handoff note, then a new session on the new model).
import { api, showError, type Agent, type State } from './api'
import { freshBlocker, modeConfirm, useBusy } from './board'
import { Menu } from './ui'
import { behind, MODE_LABEL, MODE_ORDER, modeButton, modeLine, modeOr, modelName, modeParts, ownDefault, tableOf, type Mode } from './modes.ts'

const nameOf = (a: Agent): string => a.display_name ?? a.id
export function ModeMenu({ state, repo }: { state: State; repo: any }) {
  const [busy, run] = useBusy()
  const mode = modeOr(repo.model_mode), late = behind(state, repo), own = ownDefault(state)
  // one already writing its note is on its way: neither to switch nor left behind
  const moving = late.some((x) => x.agent.fresh_start_at), can = late.filter((x) => !freshBlocker(x.agent, state))
  const cant = late.filter((x) => !x.agent.fresh_start_at && freshBlocker(x.agent, state))
  const pick = (m: Mode) => { if (m !== mode) run(() => api(`repos/${repo.id}/mode`, { mode: m })) }
  const switchNow = () => run(async () => {
    const failed: string[] = [] // one that can't have its fresh start any more (it ended, a dialog opened) doesn't hold up the others
    for (const x of can) await api(`agents/${x.agent.id}/fresh-start`, { then: 'continue' }).catch((e: Error) => failed.push(`${nameOf(x.agent)}: ${e.message}`))
    if (failed.length) showError(`Not switched: ${failed.join(' ')}`)
  }, () => modeConfirm(can.map((x) => nameOf(x.agent)), cant.map((x) => `${nameOf(x.agent)}: ${freshBlocker(x.agent, state)}`), MODE_LABEL[mode]))
  const tone = late.length ? 'border-amber-500/50! text-amber-300!' : '', one = late.length === 1
  return <Menu label={modeButton(mode, late.length)} title="Which Claude models work on this project" className={`btn whitespace-nowrap ${tone}`}>{() =>
    <div className="flex max-h-[75vh] w-[400px] max-w-[90vw] flex-col gap-3 overflow-y-auto text-xs text-zinc-400">
      <div>Which Claude models work on <span className="break-words text-zinc-200">{repo.name}</span>. A bigger model plans and builds better, and uses up your Claude plan's limits faster.</div>
      <div className="flex flex-col gap-1.5" role="radiogroup" aria-label="Mode">{MODE_ORDER.map((m) => {
        const on = m === mode
        return <button key={m} role="radio" aria-checked={on} disabled={busy} onClick={() => pick(m)}
          className={`flex flex-col gap-1 rounded-md border p-2 text-left disabled:opacity-60 ${on ? 'border-indigo-500/60 bg-indigo-950/40' : 'border-zinc-800 hover:bg-zinc-800/60'}`}>
          <div className="flex flex-wrap items-baseline gap-x-2"><span className="font-semibold text-zinc-100">{MODE_LABEL[m]}</span>
            {on && <span className="text-indigo-300">this project's mode</span>}</div>
          <div className="break-words text-zinc-300">{modeLine(m, m === 'default' && own)}</div>
          <div className="break-words text-zinc-500">{modeParts(tableOf(state, m)).map((p) => `${p.who}: ${p.what}`).join(' · ')}</div>
        </button> })}</div>
      {late.length === 0 ? <div className="text-zinc-500">A change counts for every agent that starts from then on.</div>
        : <div className="flex flex-col gap-1.5 rounded-md border border-amber-500/30 bg-amber-950/20 p-2">
          <div className="text-amber-200">{one ? 'This agent is' : 'These agents are'} still on the model {one ? 'it' : 'they'} started with.
            An agent keeps its model until its session ends.</div>
          {late.map((x) => { const moving = !!x.agent.fresh_start_at, why = moving ? null : freshBlocker(x.agent, state); return <div key={x.agent.id} className="break-words text-zinc-300">
            <span className="text-zinc-100">{nameOf(x.agent)}</span>
            <div>Now: {modelName(x.on)}. On {MODE_LABEL[mode]}: {modelName(x.next)}.</div>
            {moving && <div className="text-sky-300">Switching: it is writing its handoff note.</div>}
            {why && <div className="text-zinc-500">Can't switch right now. {why}</div>}</div> })}
          <div className="flex flex-wrap items-center gap-2">
            <button className="btn btn-primary" disabled={busy || !can.length} onClick={switchNow}
              title={can.length ? 'Each one writes a short handoff note, and a new session takes over on the new model' : moving ? 'Under way' : 'None of them can hand over right now'}>
              {busy || (!can.length && moving) ? 'Switching…' : can.length > 1 ? `Switch ${can.length} now` : 'Switch now'}</button>
            <span className="min-w-0 flex-1 basis-40 text-zinc-500">Each writes a short handoff note and a new session takes over, usually in under a minute.</span></div>
        </div>}
      <div className="text-zinc-500">A project you add starts on the mode you picked last.</div>
    </div>}</Menu>
}
