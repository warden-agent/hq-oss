// Modes (the Models menu): which Claude models a project's agents and HQ's checks run on. The tables are the backend's (config.ts MODES, sent as
// `defaults.modes`); this turns them into the menu's words and works out which running agents a change of mode hasn't reached. No DOM: tested from the
// backend's tests, as fit.ts is.
type Agent = Record<string, any> & { id: string; role: string; status: string }
type S = { agents: Agent[]; tickets: any[]; settings: Record<string, any>; defaults: Record<string, any> }
export type Mode = 'base' | 'default' | 'pro'
export const MODE_ORDER: readonly Mode[] = ['base', 'default', 'pro']
export const MODE_LABEL: Record<Mode, string> = { base: 'Base', default: 'Default', pro: 'Pro' }
type Table = Record<string, string | undefined>

/** The mode in `v`, or Default: a project or an agent from before modes ran on Default's models. */
export const modeOr = (v: unknown): Mode => MODE_ORDER.find((m) => m === v) ?? 'default'
/** The models of `mode` here, as the backend picks them (roles.ts modelsOf): on Default the user's saved `models` setting comes first. */
export function tableOf(s: Pick<S, 'settings' | 'defaults'>, mode: Mode): Table {
  const t: Table = s.defaults.modes?.[mode] ?? {}
  return mode === 'default' ? { ...t, ...(s.settings.models ?? {}) } : t
}
/** Whether the user has saved models of their own for Default (the `models` setting, from before modes): its line then says so instead of naming Opus and Sonnet. */
export function ownDefault(s: Pick<S, 'settings' | 'defaults'>): boolean {
  const base: Table = s.defaults.modes?.default ?? {}, saved: Table = s.settings.models ?? {}
  return Object.keys(saved).some((k) => saved[k] !== base[k])
}
const NAMES: Record<string, string> = { opus: 'Opus', sonnet: 'Sonnet', fable: 'Fable', haiku: 'Haiku' }
/** A model as the menu names it. `opusplan` is Claude Code's own setting that plans on Opus and builds on Sonnet; a full model id is shown as it is. */
export const modelName = (m: string | undefined): string => !m ? 'not set' : m === 'opusplan' ? 'Opus to plan, Sonnet to build' : NAMES[m] ?? m
const names = (ms: (string | undefined)[]): string => [...new Set(ms.map(modelName))].join(' and ')

/** One mode in a sentence, for its button. */
export function modeLine(mode: Mode, own = false): string {
  if (mode === 'base') return 'Sonnet does everything. Uses up your Claude plan the slowest.'
  if (mode === 'pro') return 'Fable plans and checks, Opus builds. Uses up your Claude plan the fastest.'
  return own ? 'The models you saved yourself.' : 'Opus plans and checks, Sonnet builds.'
}
/** Who runs on what in a mode, from its table, so the menu can't say something the backend doesn't do. */
export function modeParts(t: Table): { who: string; what: string }[] {
  const eng = t.engineer_ml === 'opusplan' ? 'plan on Opus, build on Sonnet' : modelName(t.engineer_ml)
  const small = t.engineer_s === t.engineer_ml ? '' : `; small tickets on ${modelName(t.engineer_s)}`
  return [{ who: 'TPM', what: modelName(t.tpm) }, { who: 'Engineers', what: `${eng}${small}` }, { who: "HQ's checks", what: names([t.architect, t.checker]) },
    { who: 'Helpers', what: names([t.launcher, t.tester, t.test_steps, t.test_setup]) }]
}

const sentBack = (t: any): boolean => t.status === 'resolving' || (t.status === 'awaiting_answer' && t.prior_status === 'resolving')
/** The model a new session taking over from `a` would start on in `mode` (tickets.ts startEngineer: a sent-back ticket's engineer runs on the small
 *  tickets' model). Null: not a TPM or an engineer with a ticket, so nothing takes over from it. */
export function nextModel(a: Agent, s: S, mode: Mode): string | null {
  const t = tableOf(s, mode)
  if (a.role === 'tpm') return t.tpm ?? null
  const ticket = a.role === 'engineer' ? s.tickets.find((x) => x.id === a.ticket_id) : null; if (!ticket) return null
  return (ticket.size === 'S' || sentBack(ticket) ? t.engineer_s : t.engineer_ml) ?? null
}
export type Behind = { agent: Agent; on: string; next: string }
/** The project's running TPM and engineers that started under another mode and would run on a different model under this one. A session keeps the model
 *  it started on, so these stay as they are until each has a fresh start. One whose model is the same in both modes (a small ticket's engineer between
 *  Base and Default) isn't behind: a fresh start would change nothing. */
export function behind(s: S, repo: { id: string; model_mode?: string } | null): Behind[] {
  if (!repo) return []
  const mode = modeOr(repo.model_mode)
  return s.agents.filter((a) => a.status !== 'exited' && a.repo_id === repo.id && modeOr(a.model_mode) !== mode)
    .map((a) => ({ agent: a, on: String(a.model_alias ?? ''), next: nextModel(a, s, mode) }))
    .filter((x): x is Behind => !!x.next && x.next !== x.on)
}
/** The top bar's button: the mode, and how many running agents it hasn't reached. */
export const modeButton = (mode: Mode, late: number): string => `Models: ${MODE_LABEL[mode]}${late ? ` · ${late} not switched` : ''}`
