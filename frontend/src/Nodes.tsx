// The graph's boxes: the project's TPM (always on top, with a box to write to it: Bug 52), one per feature, one per ticket. Each
// carries its own buttons; longer things (the plan, attention items, the conversation with the TPM) open in a popover pinned
// under the box (BoardPop: it doesn't scale with zoom, stays inside the visible board and over the zoom buttons, Bug 120).
// Opening one goes through focus(), which first pans the box near the top of the pane so the popover has room below it.
import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Handle, Position, useStore, type Node, type NodeProps } from '@xyflow/react'
import { alertFrom, answerAsk, api, beforeChange, pausedBy, type State } from './api'
import { askLabels, askText, cancelConfirm, featureCancelText, mergeConfirm, removeText, startLabel, startText, tryConfirm, turnOn, waitingOn } from './board'
import { actLabel, answerReview, fixWhy, kindLabel, freshBlocker, freshConfirm, freshOffered, localOnly, OPEN_PREVIEW, ticketLabel, tpmSend, ticketTone, useBoard, useBusy, useRevisionCap,
  type Act, type FeatureView, type FixWhy, type Line, type TicketView, type TpmView, type Tone } from './board'
import { Boundary } from './Boundary.tsx'
import { goodNews, plainNews, ticketBase, turnQuestionText, type Question, type Turn } from './needs.ts'
import { MORE } from './reply.ts'
import { mergeTestOf, mergeTestWords } from './testruns.ts'
import { DoRestBtn } from './Auto'
import type { Agent } from './api'
import { ActBtn, Elapsed, Linked, LiveDot, Md, Pill } from './ui'
import { ghAccount } from './ghaccount.ts'
import { sendHere, sentHere, useAtEnd } from './atend.ts'
import { placePop } from './fit'
import { openDone } from './donefold'
import { byKind, criteriaOf, KIND_HEADING } from '../../backend/src/criteria.ts'
import { hostProblem, IDN_WORDS, isIdn, ownHosts, refusedHosts } from '../../backend/src/downloads.ts'
import { allowedKinds, kindsNamed, type ProtectedKind } from '../../backend/src/protectedrules.ts'
import { mergedWith } from '../../backend/src/trialwords.ts'
import { allSteps, canSend, changedWords, checkButton, checkFacts, checkHeadline, checkOf, checksOf, checkTone, fixBack, outOfDate, roundOf, STEP_NAME, unseenOnly,
  type HqCheck, type Tone as CheckTone } from '../../backend/src/hqcheckrules.ts'

const tone: Record<Tone, string> = { plain: 'text-zinc-200', muted: 'text-zinc-400', amber: 'text-amber-300', rose: 'text-rose-300', sky: 'text-sky-300', emerald: 'text-emerald-300', indigo: 'text-indigo-300' }
const POP = 'nodrag nopan nowheel' // popovers: the wheel scrolls them and a drag in them doesn't pan the graph
/** A popover pinned to box `id` (Bug 120): inside the visible board (left of the side panel, inside the window) wherever the box is,
 *  as the view moves and the pane changes size: up to `want` px wide, under the box or over it (fit.ts placePop). Its height limit is
 *  the CSS variable --pop-h, which the panel inside takes as its max-height so its body scrolls and its buttons stay in view.
 *  Drawn over the board in its wrapper (Graph.tsx), above everything in it: the zoom buttons (z-index 5) sat over everything in the
 *  boxes' layer (4), NodeToolbar included, and covered the corner of Approve (Bug 120); the edge pills ("↓ 1 more") sat over the
 *  popover (Bug 379). The layer it sits in clips it to the board, like the board itself. Keeps NodeToolbar's class, which ownClick
 *  (Graph.tsx) looks for. Rendered only while open: it follows every pan.
 *  Bug 379: on a board too short for it (a short window with the app pane open under the board) it was cut to a strip one line tall;
 *  there it grows down over the app pane (placePop `spill`), and its layer stops clipping. The same layer either way, so nothing in
 *  the popover (a half-written note) is lost when that changes.
 *  Bug 432: a box's popover keeps off the TPM box (its Your turn, Start, its write box) where it can: it measures its full height and
 *  placePop moves it beside its box clear of the TPM, else over its own box (the popover has what the box's buttons do). */
function BoardPop({ id, want, children }: { id: string; want: number; children: React.ReactNode }) {
  const n = useStore((s) => s.nodeLookup.get(id)), [tx, ty, zoom] = useStore((s) => s.transform), root = useStore((s) => s.domNode)
  const w = useStore((s) => s.width), h = useStore((s) => s.height), tpm = useStore((s) => id === 'tpm' ? undefined : s.nodeLookup.get('tpm'))
  const ref = useRef<HTMLDivElement>(null), [need, setNeed] = useState(0)
  useLayoutEffect(() => { // Bug 432: the popover's full height, for placePop to keep it off the TPM box; again when its content changes size
    const el = ref.current; if (!el) return
    const measure = () => setNeed((was) => { const now = fullHeight(el); return Math.abs(now - was) > 1 ? now : was }), seen = new ResizeObserver(measure)
    measure(); for (const e of [el, ...el.querySelectorAll(':scope > * > *, :scope > * > * > *')]) seen.observe(e)
    return () => seen.disconnect()
  })
  if (!n || !root) return null
  const at = (m: NonNullable<typeof n>) => ({ x: m.internals.positionAbsolute.x * zoom + tx, y: m.internals.positionAbsolute.y * zoom + ty,
    w: (m.measured.width ?? 0) * zoom, h: (m.measured.height ?? 0) * zoom })
  const under = Math.max(0, window.innerHeight - root.getBoundingClientRect().bottom)
  const p = placePop(at(n), want, w, h, under, tpm && at(tpm), need)
  const style = { position: 'absolute', left: 0, top: 0, width: p.width, pointerEvents: 'auto', '--pop-h': `${p.maxHeight}px`,
    transform: `translate(${p.left}px, ${p.y}px)${p.above ? ' translateY(-100%)' : ''}` }
  return createPortal(<div className="pointer-events-none absolute inset-0 z-20" style={{ overflow: p.spill ? 'visible' : 'hidden' }}>
    <div ref={ref} className={`react-flow__node-toolbar ${POP}`} style={style as React.CSSProperties}><Boundary area="popover">{children}</Boundary></div></div>,
    root.parentElement ?? root) // Bug 577: a popup that fails says so in its place; the board stays
}
/** How tall popover `el` would be with no height limit (Bug 432): its height now plus what its panel and the panel's parts hide
 *  and scroll (a part with a limit of its own, like Chat's list, only up to that limit). */
function fullHeight(el: HTMLElement): number {
  let more = 0
  for (const e of [...el.children].flatMap((c) => [c, ...c.children]) as HTMLElement[]) {
    const own = parseFloat(getComputedStyle(e).maxHeight), cap = e.parentElement === el || Number.isNaN(own) ? Infinity : own
    more += Math.max(0, Math.min(e.scrollHeight, cap) - e.clientHeight)
  }
  return el.offsetHeight + more
}
/** Edge anchors. Every box has top in/out and bottom out/in (messages run both ways); tickets add left in / right out for
 *  dependencies. Always rendered (React Flow measures them once) and invisible; nothing can be connected by hand. */
function Anchors({ sides }: { sides?: boolean }) {
  const h = (type: 'source' | 'target', position: Position, id: string) => <Handle type={type} position={position} id={id} isConnectable={false} className="hq-anchor" />
  return <>{h('target', Position.Top, 't')}{h('source', Position.Top, 'ts')}{h('source', Position.Bottom, 'b')}{h('target', Position.Bottom, 'bt')}{sides && <>{h('target', Position.Left, 'in')}{h('source', Position.Right, 'out')}</>}</>
}
/** A box's lines: each one or two rows, as the layout measured (board.ts fitLines); longer text ends in … with the rest on hover.
 *  A line with more to it (Bug 124) ends with a link that `onMore` opens; it sits beside the text, so cutting the text never hides it. */
const Lines = ({ lines, onMore }: { lines: Line[]; onMore?: () => void }) => <>{lines.map((l, i) => {
  const cut = l.rows === 2 ? 'line-clamp-2 h-8 break-words' : 'h-4 truncate'
  if (l.more && onMore) return <div key={i} className={`flex items-end gap-1 ${l.rows === 2 ? 'h-8' : 'h-4'} ${tone[l.tone]}`}>
    <span className={`min-w-0 ${cut}`} title={l.tip ?? l.text}>{l.text}</span>
    <button className="nopan h-4 shrink-0 whitespace-nowrap text-indigo-300 hover:underline" title="The whole reply is in Chat" onClick={onMore}>{MORE}</button></div>
  return <div key={i} className={`${cut} ${tone[l.tone]}`} title={l.tip ?? l.text}>
    {l.since === undefined ? l.text : <><LiveDot on={l.dot !== 'waiting'} />{l.text}{'\u00a0·\u00a0'}<Elapsed since={l.since} /></>}</div>
})}</>
const Acts = ({ children }: { children: React.ReactNode }) => <div className="mt-1.5 flex flex-wrap gap-1">{children}</div>
/** "Your turn" (Bug 43, on the TPM box since Bug 52): what the project waits on the user for, with the buttons right there: each
 *  question the TPM asked (a button per choice, Answer… to write a reply of their own) and the tickets ready to start. A choice
 *  answers it even while the TPM is stopped: the answer starts it again. Sized by board.ts turnH. */
function TurnBox({ turn, repoId, answer }: { turn: Turn; repoId: string; answer: () => void }) {
  const b = useBoard()
  return <div className="nopan mt-1.5 flex cursor-auto flex-col gap-1 rounded-md border border-amber-500/60 bg-amber-950/40 p-1.5 text-amber-100">
    <div className="text-[10px] font-semibold tracking-wide text-amber-300 uppercase">Your turn</div>
    {turn.asks.map((a) => <div key={a.id} className="contents">
      <div className="break-words">{askText(a)}</div>
      <div className="flex flex-wrap gap-1">{askLabels(a).map((l) => l === 'Answer…'
        ? <button key={l} className="btn-sm" title="Write your own answer in the box below" onClick={answer}>{l}</button>
        : <ActBtn key={l} primary label={l} busyLabel="Sending…" title={`Answer "${l}"`} run={() => answerAsk(a.id, l)} />)}</div>
    </div>)}
    {(turn.questions ?? []).map((x) => <div key={x.id} className="contents">
      <div className="line-clamp-3 break-words" title={turnQuestionText(x)}>{turnQuestionText(x)}</div>
      <div className="flex"><button className="btn-sm btn-primary" title={`Read ${x.key}'s question and answer it`} onClick={() => b.focus(`t:${x.ticketId}`, 'question')}>
        Read question</button></div>
    </div>)}
    {turn.start.length > 0 && <>
      <div className="break-words">{startText(turn.start, turn.asks.length > 0)}</div>
      <div className="flex"><ActBtn primary={!turn.asks.length} label={startLabel(turn.start)} busyLabel="Starting…" run={() => api(`repos/${repoId}/start-ready`, {})}
        title="Start an engineer on each ready ticket, up to the parallel limit" /></div></>}
    {!turn.auto && <div className="flex"><DoRestBtn repoId={repoId} /></div>}
  </div>
}
function Card({ id, border, ring = '', className = '', children }: { id: string; border: string; ring?: string; className?: string; children: React.ReactNode }) {
  const b = useBoard()
  return <div className={`hq-card ${ring} ${b.selected === id ? 'outline-2 outline-offset-2 outline-indigo-400/80' : ''} ${className}`} style={{ borderColor: border }}>{children}</div>
}
/** ✕ in a box's header: remove the ticket or cancel the feature, after HQ's dialog says what stops (Bug 50: not the browser's box,
 *  and visible without hovering). The TPM can remove a ticket too (cancel_ticket), after the user's "Remove it". */
function CancelBtn({ tip, title, body, go, path }: { tip: string; title: string; body: string; go: string; path: string }) {
  const [busy, run] = useBusy()
  return <button className="nopan shrink-0 rounded px-1 text-[10px] leading-4 text-zinc-400 hover:bg-rose-500/20 hover:text-rose-300 disabled:opacity-40" disabled={busy} title={tip}
    aria-label={tip} onClick={() => run(() => api(path, {}), () => cancelConfirm(title, body, go))}>✕</button>
}
/** ⟳ in a box's header: fresh start its running TPM or engineer (it writes a handoff note; a new session takes over). */
export function FreshBtn({ a, label }: { a: Agent | null; label?: string }) {
  const b = useBoard(); const [busy, run] = useBusy()
  if (!a || !freshOffered(a, b.state)) return null
  const why = freshBlocker(a, b.state), name = a.display_name ?? a.id
  const go = () => run(() => api(`agents/${a.id}/fresh-start`, {}), () => freshConfirm(b.state, [name]))
  if (label) return <button className="btn-sm nopan" disabled={busy || !!why} title={why ?? `Fresh start ${name}`} onClick={go}>{label}</button>
  return <button className="nopan shrink-0 rounded px-1 text-[10px] leading-4 text-zinc-500 hover:bg-sky-500/20 hover:text-sky-300 disabled:opacity-40" disabled={busy || !!why}
    title={why ?? `Fresh start ${name}: it writes a short handoff note, and a new session takes over with a clean context`} onClick={go}>⟳</button>
}
function AttChip({ id, items }: { id: string; items: any[] }) {
  const b = useBoard(); if (!items.length) return null
  const open = b.pop?.node === id && b.pop.kind === 'attention', ok = items.every((a) => goodNews(a.kind)) // only good news: green, not red
  const look = ok ? 'bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30' : 'bg-rose-500/20 text-rose-300 hover:bg-rose-500/30'
  return <button className={`nopan shrink-0 rounded px-1 text-[10px] leading-4 ${look}`}
    title={ok ? 'News: click for details' : 'Needs you: click for details'} onClick={() => open ? b.setPop(null) : b.focus(id, 'attention')}>{ok ? '✓' : '⚠'} {items.length}</button>
}
/** Fix conflicts: HQ checks again, then the ticket's engineer (or a fresh one on the same branch) merges main in. `why` tests: Fix tests,
 *  for one auto mode sent back for its tests whose fix stalled: the same instructions again, with what the tests printed (Bug 84).
 *  `why` change: Build the change, for one whose spec the TPM changed after it was finished and whose engineer stopped before building it. */
export function FixAct({ t, why, base }: { t: any; why?: FixWhy; base: string }) {
  // Bug 373: nothing failed there, so the button doesn't say its tests did
  if (why === 'unseen') return <ActBtn primary label="Fix tests" busyLabel="Starting…" run={() => api(`tickets/${t.id}/fix-conflicts`, {})}
    title={"Its tests passed, but HQ didn't see every test named for its criteria run, and its engineer stopped before sorting that out. HQ sends it the list again;"
      + ' if that engineer has stopped, a new one starts on the same branch.'} />
  if (why === 'review') return <ActBtn primary label="Fix what it found" busyLabel="Starting…" run={() => api(`tickets/${t.id}/fix-conflicts`, {})}
    title={'Its tests passed, but a fresh reader of its changes found problems, and its engineer stopped before fixing them. HQ sends it the findings again; if that'
      + ' engineer has stopped, a new one starts on the same branch.'} />
  if (why === 'look') return <ActBtn primary label="Fix the app" busyLabel="Starting…" run={() => api(`tickets/${t.id}/fix-conflicts`, {})}
    title={'Its tests passed, but the app had problems when HQ opened it with this ticket merged in, and its engineer stopped before fixing them. HQ sends it what it'
      + ' saw again; if that engineer has stopped, a new one starts on the same branch.'} />
  if (why === 'change') return <ActBtn primary label="Build the change" busyLabel="Starting…" run={() => api(`tickets/${t.id}/fix-conflicts`, {})}
    title={'Its spec changed after it was finished, and its engineer stopped before building the change. HQ sends the instructions again;'
      + ' if that engineer has stopped, a new one starts on the same branch.'} />
  if (why === 'tests') return <ActBtn primary label="Fix tests" busyLabel="Starting…" run={() => api(`tickets/${t.id}/fix-conflicts`, {})}
    title={`Its tests failed or never finished when HQ tested it ${mergedWith(base)}, and its engineer stopped before fixing them. HQ sends it what the tests printed again;`
      + ' if that engineer has stopped, a new one starts on the same branch.'} />
  return <ActBtn primary label="Fix conflicts" busyLabel="Starting…" run={() => api(`tickets/${t.id}/fix-conflicts`, {})}
    title={`HQ checks the branch against ${base} again. If it still conflicts, its engineer merges ${base} in, keeps both sides, runs the tests and commits;`
      + ' if that engineer has stopped, a new one starts on the same branch. You merge it afterwards.'} />
}
/** A run the agent waits on in the background that has done nothing for minutes (Bug 96): HQ stops it and tells the agent what to run instead. */
const StopRunAct = ({ agentId }: { agentId: string }) => <ActBtn primary label="Stop it and tell the engineer" busyLabel="Stopping…"
  run={() => api(`agents/${agentId}/stop-frozen-runs`, {})}
  title="HQ stops the frozen run (the agent is woken when it ends) and tells the agent to run only its own tests, with a time limit: HQ runs the full suite at merge." />
/** Bug 587: a push that failed when its engineer finished: HQ pushes what the engineer handed in again, and the ticket goes on (backend pushAgain). */
const PushAgainAct = ({ ticketId }: { ticketId: string }) => <ActBtn primary label="Push again" busyLabel="Pushing…"
  run={() => api(`tickets/${ticketId}/push-again`, {})}
  title={"HQ pushes the commit its engineer handed in once more, as HQ's GitHub account, and the ticket goes on as if the first push had worked. Sort out "
    + 'what the notice says first (the account\'s access, gh\'s login). If it fails again, the notice keeps the latest reason.'} />
/** Attention items with ✓ (and Show, in the top-bar menu). A merge conflict also gets Fix conflicts, a frozen run Stop it. */
/** A stop or a question that stays until it's answered: ticking it away would hide a project that's still stopped (Bug 63). Resume, Turn off or Use it clear it. */
const answerOnly = (kind: string): boolean => /^(auto_stopped|test_cmd_proposed):/.test(kind)
export const ResumeRoleAct = ({ role }: { role: string }) => <ActBtn primary label="Resume" busyLabel="Resuming…" run={() => api(`roles/${role}/resume`, {})}
  title={`Lets every ${role === 'tpm' ? 'TPM' : role} work again: the ones HQ stopped carry on from where they were, on the model each is on now, `
    + 'and get the messages that waited.'} />
const FIX_KINDS = new Set(['merge_conflict', 'fix_stalled', 'look_stalled', 'review_stalled', 'change_stalled']) // notices with the ticket's fix button
export function AttentionList({ items, show, s }: { items: any[]; show?: (a: any) => (() => void) | null
  s: Pick<State, 'agents' | 'repos' | 'features' | 'tickets' | 'settings'> }) {
  return <div className="flex flex-col gap-1">{items.map((a) => { const go = show?.(a), paused = pausedBy(a, s)
    return <div key={a.id} className="rounded-md border border-zinc-800 bg-zinc-950/60 p-2 text-xs">
    <div className="flex items-start justify-between gap-2"><span className={`min-w-0 break-words font-medium ${goodNews(a.kind) ? 'text-emerald-300' : plainNews(a.kind) ? 'text-sky-300' : 'text-rose-300'}`}>{kindLabel(a.kind)}</span><span className="flex shrink-0 gap-1">
      {FIX_KINDS.has(a.kind) && a.ticket_id && <FixAct t={{ id: a.ticket_id }} base={ticketBase(s, a.ticket_id)} why={a.kind === 'fix_stalled' ? fixWhy(s.tickets.find((x) => x.id === a.ticket_id)) ?? 'tests' : a.kind === 'look_stalled' ? 'look' : a.kind === 'review_stalled' ? 'review' : a.kind === 'change_stalled' ? 'change' : undefined} />}{a.kind === 'bg_stalled' && a.agent_id && <StopRunAct agentId={a.agent_id} />}
      {a.kind === 'push_failed' && a.ticket_id && <PushAgainAct ticketId={a.ticket_id} />}
      {paused && <ResumeRoleAct role={paused} />}{go && <button className="btn-sm" onClick={go}>Show</button>}{!answerOnly(a.kind) && !paused && <ActBtn label="✓" title="Done: hide it" run={() => api(`attention/${a.id}/resolve`, {})} />}</span></div>
    <div className="mt-1 break-words text-zinc-400"><Linked text={a.detail} /></div>
    {a.kind === 'download_refused' && <HostActs a={a} s={s} />}
    {a.kind === 'protected_files' && <ProtectedActs a={a} s={s} />}
    {(() => { const from = alertFrom(a, s); return from && <div className="mt-1 break-words text-zinc-500">{from.line}</div> })()}</div> })}</div>
}
/** Bug 425: a refused download's hosts, each with Allow for the project, or once allowed (here, in + Project → Downloads or another tab), what its agent
 *  still needs: Claude Code reads the sandbox's list when a session starts, so a running engineer gets it at a Fresh start. */
function HostActs({ a, s }: { a: any; s: Pick<State, 'agents' | 'repos' | 'features' | 'tickets'> }) {
  const ag = s.agents.find((x) => x.id === a.agent_id), t = s.tickets.find((x) => x.id === a.ticket_id)
  const repoId = ag?.repo_id ?? s.features.find((f) => f.id === (t?.feature_id ?? ag?.feature_id))?.repo_id, repo = s.repos.find((r) => r.id === repoId)
  const hosts = refusedHosts(String(a.detail ?? '')); if (!repo || !hosts.length) return null
  const own = ownHosts(repo.network_allowlist), up = !!ag && ag.status !== 'exited', name = ag?.display_name ?? ag?.id ?? 'The agent'
  return <div className="mt-1.5 flex flex-col items-start gap-1">{hosts.map((h) => {
    if (own.includes(h)) {
      return <div key={h} className="flex max-w-full flex-wrap items-center gap-1.5"><span className="min-w-0 break-words text-sky-300">{h} is allowed for {repo.name} now. {up
        ? `${name} started before that, so it still can't download from there: ${ag!.role === 'engineer' ? 'a Fresh start gives it the new list.' : 'it gets it the next time it starts.'}`
        : 'Agents started from now on can download from it.'}</span>{up && <FreshBtn a={ag!} label="Fresh start" />}</div>
    }
    const bad = hostProblem(h)
    if (bad) return <div key={h} className="max-w-full break-all text-zinc-500">HQ can't allow {h}: {bad}</div>
    return <div key={h} className="flex max-w-full flex-col items-start gap-0.5"><AllowBtn repo={repo} host={h} />
      {isIdn(h) && <span className="max-w-full break-words text-amber-300/90">{h} {IDN_WORDS}</span>}</div>
  })}</div>
}
/** Bug 487: the kinds of protected file a refusal names, each with Allow for its ticket, or once allowed, what its engineer still needs: Claude Code reads
 *  its sandbox once, as a session starts, so a running engineer can write them only after a Fresh start (HQ pushes and merges them at once). */
function ProtectedActs({ a, s }: { a: any; s: Pick<State, 'agents' | 'tickets'> }) {
  const t = s.tickets.find((x) => x.id === a.ticket_id); if (!t) return null
  const kinds = kindsNamed(String(a.detail ?? '')), ok = allowedKinds(t.edit_overrides)
  const eng = s.agents.find((x) => x.id === t.assignee_agent_id && x.status !== 'exited')
  return <div className="mt-1.5 flex flex-col items-start gap-1">{kinds.map((k) => ok.has(k.allowAs)
    ? <div key={k.allowAs} className="flex flex-wrap items-center gap-1.5"><span className="min-w-0 break-words text-sky-300">{k.name}: allowed for {t.key}.{eng
      ? ` ${eng.display_name ?? eng.id} started before that, so its sandbox still stops it writing them: a Fresh start lets it.` : ''}</span>
      {eng && <FreshBtn a={eng} label="Fresh start" />}</div>
    : <ProtectedAllow key={k.allowAs} t={t} k={k} />)}</div>
}
export function ProtectedAllow({ t, k, label }: { t: any; k: ProtectedKind; label?: string }) {
  return <ActBtn primary={!label} label={label ?? `Allow ${k.name} for ${t.key}`} busyLabel="Allowing…" run={() => api(`tickets/${t.id}/protected`, { kind: k.allowAs })}
    title={`Only if ${t.key} should change them: ${k.why}. HQ then pushes and merges ${t.key}'s changes to them, and its engineers may write them from their next `
      + 'start. Take it back on its Ticket tab.'} />
}
function AllowBtn({ repo, host }: { repo: any; host: string }) {
  const [busy, go] = useBusy()
  return <button className="btn-sm btn-primary nopan max-w-full whitespace-normal! break-all text-left" disabled={busy}
    title={`${host} is the name the agent's command asked for, as Claude Code reported it: allow it only if you know ${repo.name} needs it. Every agent of `
      + `${repo.name} may then download from it from its next start (a running engineer needs a Fresh start). See or remove it under + Project → Downloads.`}
    onClick={() => go(() => api(`repos/${repo.id}/allowed-hosts`, { host }))}>{busy ? 'Allowing…' : `Allow ${host} for this project`}</button>
}
/** A box's notices, under it. Only while it has some: a reply can clear the last one, and an empty popover has no chip to close it. */
function AttPop({ id, open, items }: { id: string; open: boolean; items: any[] }) {
  const b = useBoard()
  return !open || !items.length ? null : <BoardPop id={id} want={380}>
    <div className="hq-pop max-h-[var(--pop-h,70vh)] w-full overflow-y-auto"><AttentionList items={items} s={b.state} /></div></BoardPop>
}
/** A plan's "In plain words" section (engineers start their plans with one, for the user) and everything else. */
function splitPlan(text: string): { plain: string; rest: string } {
  const m = /^#{1,3}\s*in plain words\s*$/im.exec(text); if (!m) return { plain: '', rest: text }
  const after = text.slice(m.index + m[0].length), next = /^#{1,3}\s/m.exec(after)
  const plain = (next ? after.slice(0, next.index) : after).trim()
  return { plain, rest: (text.slice(0, m.index) + (next ? after.slice(next.index) : '')).trim() }
}
/** The plan under review with Approve / Revise. On a box it closes with × or Esc; in the top-bar menu it has no ×. Its header and
 *  its note box and buttons always show; the plan between them scrolls (Bug 120). The plan is markdown, shown as such (Bug 304). */
export function ReviewPanel({ r, label, onDone }: { r: any; label: string; onDone?: () => void }) {
  const [msg, setMsg] = useState(''); const [busy, run] = useBusy(); const cap = useRevisionCap(); const b = useBoard()
  const repoId = b.state.features.find((f) => f.id === b.state.tickets.find((t) => t.id === r.ticket_id)?.feature_id)?.repo_id, repo = b.state.repos.find((x) => x.id === repoId)
  const autoIsOn = !!repo?.auto_mode
  const answer = (verdict: 'approve' | 'revise') => run(() => answerReview(r, verdict, msg).then(() => onDone?.()))
  const capped = (r.revises_used ?? 0) >= cap
  const { plain, rest } = splitPlan(String(r.plan_text ?? ''))
  const reviseTitle = capped ? `Sent back ${r.revises_used} times already: approve it or cancel the ticket`
    : msg.trim() ? 'Send the blocking issues back to the engineer' : 'Write the blocking issues first'
  return <div className="hq-pop flex max-h-[var(--pop-h,70vh)] w-full flex-col border-amber-500/40!">
    <div className="flex items-center gap-2"><span className="min-w-0 grow truncate font-medium text-amber-300" title={label}>{label}</span>{onDone && <button className="btn" title="Close (Esc)" onClick={onDone}>×</button>}</div>
    {!autoIsOn && beforeChange(b.state.tickets.find((t) => t.id === r.ticket_id), r.round) && <div className="mt-1 shrink-0 break-words text-xs text-amber-300">
      Written before its engineer read the change to the spec: approving it still leaves a new plan for the change to come. Revise asks for that now.</div>}
    <div className="min-h-0 overflow-y-auto">
      {plain && <div className="mt-2"><div className="text-zinc-400">In plain words</div>{/* Bug 130: says it sums up the plan */}
        <div className="mt-1 rounded-md bg-zinc-800/60 p-2 text-[13px] leading-5 text-zinc-100"><Md text={plain} /></div></div>}
      <details className="mt-2" open={!plain}><summary className="cursor-pointer text-zinc-400">{plain ? 'Technical details' : 'The plan'}</summary>
        <div className="mt-1 rounded-md border border-zinc-800 bg-zinc-950 p-2 text-[11px] text-zinc-300"><Md text={rest} /></div></details></div>
    {repo?.clearing_at ? <div className="mt-2 shrink-0 break-words text-xs text-zinc-400">{repo.name} is being cleared: its engineer was stopped, and this plan can't be approved
      or sent back now.</div> /* Bug 231: HQ refuses an answer, so no buttons */
      : <>{capped ? <div className="mt-2 text-xs text-rose-300">Sent back {r.revises_used} times already, the limit. Approve it, or cancel the ticket with ✕.</div>
      : <textarea className="input mt-2 h-16 shrink-0 text-xs!" placeholder="What should change? In your own words, e.g. 'keep the old colours' (needed for Revise)" value={msg} onChange={(e) => setMsg(e.target.value)} />}
    <div className="mt-2 flex shrink-0 flex-wrap gap-1"><button className="btn btn-primary" disabled={busy} onClick={() => answer('approve')}>Approve</button>
      <button className="btn" disabled={busy || capped || !msg.trim()} title={reviseTitle} onClick={() => answer('revise')}>Revise</button>
      {repoId && !autoIsOn && <DoRestBtn repoId={repoId} />}</div></>}
  </div>
}

const drafts = new Map<string, string>() // what the user is writing to each project's TPM, kept while they look at another repo
/** The project's TPM (Bug 52): always on top of the board, even with nothing on it, with a box to write to it. A message to a TPM
 *  that isn't running starts it (or brings it back from its note) with the message; a new project's first one is its description.
 *  ⟳ gives it a fresh session; Chat shows the conversation; Your turn has its questions and what's ready to start. */
export function TpmNode({ id, data }: NodeProps<Node<{ view: TpmView }>>) {
  const b = useBoard(); const v = data.view, repo = v.repo, pop = b.pop?.node === id ? b.pop.kind : null
  const focus = () => (document.getElementById('hq-tpm-input') as HTMLTextAreaElement | null)?.focus()
  const chat = () => b.focus(id, 'talk')
  return <Card id={id} border={v.border} className="cursor-default!"><Anchors />
    <div className="flex h-4 items-center gap-1"><span className="shrink-0 font-semibold">TPM</span>
      <span className="min-w-0 truncate text-zinc-500" title={repo?.name}>· {repo?.name ?? 'no project'}</span><span className="grow" />
      <AttChip id={id} items={v.att} /><FreshBtn a={v.tpm} /></div>
    <Lines lines={v.lines} onMore={chat} />
    {turnOn(v.turn) && repo && <TurnBox turn={v.turn} repoId={repo.id} answer={focus} />}
    <TpmInput key={repo?.id ?? 'none'} v={v} chat={pop === 'talk'} toggleChat={() => pop === 'talk' ? b.setPop(null) : chat()} />
    <AttPop id={id} open={pop === 'attention'} items={v.att} />
    {pop === 'talk' && <BoardPop id={id} want={520}><TalkPanel v={v} onDone={() => b.setPop(null)} /></BoardPop>}
  </Card>
}

/** The TPM box's message box. Keyed by the project: the same box shows every project's TPM, and each keeps its own draft. */
function TpmInput({ v, chat, toggleChat }: { v: TpmView; chat: boolean; toggleChat: () => void }) {
  const repo = v.repo, [text, setText] = useState(() => drafts.get(repo?.id) ?? ''); const [busy, run] = useBusy()
  const edit = (t: string) => { setText(t); if (repo) drafts.set(repo.id, t) }
  const off = !repo || !!repo.clearing_at, how = tpmSend(v)
  const send = () => { if (text.trim() && !off) run(() => sendHere(() => api(`repos/${repo.id}/message`, { body: text }), (r) => r.message?.id)
    .then(() => { setText(''); drafts.delete(repo.id) })) }
  return <div className="nodrag nopan nowheel mt-1.5 flex flex-col gap-1">
      <textarea id="hq-tpm-input" className="input h-11 resize-none text-xs!" disabled={off} value={text} onChange={(e) => edit(e.target.value)}
        placeholder={!repo ? 'Add a project first (top bar)' : repo.clearing_at ? `${repo.name} is being cleared` : v.empty ? 'What are you building? Say it in your own words'
          : 'Ask the TPM for something new, or anything else (Enter sends)'}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } }} />
      <div className="flex h-[22px] gap-1">
        <button className="btn-sm btn-primary" disabled={off || busy || !text.trim()} onClick={send}
          title={how.tip}>{busy ? 'Sending…' : how.label}</button>
        <button className={`btn-sm ${chat ? 'btn-primary' : ''}`} disabled={!repo} onClick={toggleChat}>Chat</button>
        {localOnly(repo) && <span className="min-w-0 truncate self-center text-[10px] text-zinc-500" title="HQ can't push to this repo">local edits only</span>}
      </div>
    </div>
}

/** A feature: one request the TPM is working on, a branch of the board. ✕ cancels its unmerged tickets (the TPM stays). */
export function FeatureNode({ id, data }: NodeProps<Node<{ view: FeatureView }>>) {
  const b = useBoard(); const v = data.view, f = v.f
  const pop = b.pop?.node === id ? b.pop.kind : null
  return <Card id={id} border={v.border}><Anchors />
    <div className="flex h-4 items-center gap-1"><span className={`min-w-0 truncate ${v.done ? 'text-emerald-300' : 'font-semibold'}`} title={`${f.handle ?? ''} ${f.title}`}>
      {v.done ? '✓ ' : ''}{f.title}</span><span className="shrink-0 text-zinc-500">{f.handle}</span><span className="grow" />
      <AttChip id={id} items={v.att} />
      {!v.done && f.status !== 'cancelled' && !b.state.repos.find((r) => r.id === f.repo_id)?.clearing_at // HQ refuses it during a Clear (Bug 347)
        && <CancelBtn tip="Cancel this feature…" title={`Cancel "${f.title}"?`} go="Cancel feature" path={`features/${f.id}/cancel`}
        body={featureCancelText(v, b.state)} />}</div>
    {v.done ? <><DoneLine v={v} /><Lines lines={v.lines.slice(1)} /></> : <Lines lines={v.lines} />}
    <AttPop id={id} open={pop === 'attention'} items={v.att} />
  </Card>
}
/** A done feature's first line, "✓ done · all N merged", with the link that shows its tickets on the board or folds them away (Bug 164). */
function DoneLine({ v }: { v: FeatureView }) {
  const l = v.lines[0]!, n = v.total
  return <div className={`flex h-4 items-center gap-1 ${tone[l.tone]}`}><span className="min-w-0 truncate" title={l.tip ?? l.text}>{l.text}</span>
    <button className="nopan h-4 shrink-0 whitespace-nowrap text-indigo-300 hover:underline" aria-expanded={!v.collapsed} onClick={() => openDone(v.f.id, v.collapsed)}
      title={v.collapsed ? `Show its ${n === 1 ? 'ticket' : `${n} tickets`} on the board: click one for its Ticket tab` : 'Fold its tickets back into this box'}>
      {v.collapsed ? 'show tickets' : 'hide tickets'}</button></div>
}
/** You and the project's TPM: its replies (taken from the end of each of its turns) and what you sent it, newest last, across its
 *  sessions. Write in the TPM box; its terminal (click the box) has everything else. It opens at the newest (Bug 255) and stays there
 *  as replies come in, unless you scrolled up to read: then it stays where you are and says a new reply is below. */
function TalkPanel({ v, onDone }: { v: TpmView; onDone: () => void }) {
  const b = useBoard(); const tpms = new Set(v.tpmIds)
  const talk = b.state.messages.filter((m) => (m.from_id === 'user' && tpms.has(m.to_id)) || (tpms.has(m.from_id) && m.to_id === 'user'))
    .sort((x, y) => x.created_at - y.created_at).slice(-12)
  const last = talk.at(-1), { ref, onScroll, unseen, toEnd } = useAtEnd(last?.id, last?.from_id === 'user' && sentHere(last.id))
  return <div className="hq-pop flex max-h-[var(--pop-h,80vh)] w-full flex-col gap-2">
    <div className="flex items-center gap-2"><span className="min-w-0 grow truncate font-medium">You and the TPM · {v.repo?.name}</span>
      <button className="btn" title="Close (Esc)" onClick={onDone}>×</button></div>
    <div ref={ref} onScroll={onScroll} className="flex max-h-[50vh] min-h-0 flex-col gap-2 overflow-y-auto">
      {!talk.length && <div className="text-zinc-500">Nothing yet. Write to the TPM in its box; its answers show up here.</div>}
      {talk.map((m) => <div key={m.id} className={`rounded-md p-2 ${m.from_id === 'user' ? 'ml-8 bg-indigo-950/60 text-indigo-100' : 'mr-8 bg-zinc-800/70 text-zinc-200'}`}>
        <div className="mb-0.5 text-[10px] text-zinc-500">{m.from_id === 'user' ? 'You' : 'TPM'} · {new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
        <Md text={m.body} /></div>)}
    </div>
    {unseen && <button className="btn-sm self-center" onClick={toEnd}>New reply below ↓</button>}
  </div>
}

export function TicketNode({ id, data }: NodeProps<Node<{ view: TicketView }>>) {
  const b = useBoard(); const v = data.view, t = v.t
  const pop = b.pop?.node === id ? b.pop.kind : null
  const attPop = <AttPop id={id} open={pop === 'attention'} items={v.att} />
  const tested = v.compact ? mergeTestWords(mergeTestOf(t)) : null // what HQ ran on it before it merged (Bug 126)
  if (v.compact) return <Card id={id} border={v.border}><Anchors sides />
    <div className="flex h-4 items-center gap-1"><span className="min-w-0 truncate text-emerald-300" title={`${t.key}: ${t.title}`}>✓ {t.key}</span>
      <span className="shrink-0 text-zinc-500">· merged</span>
      {tested && <span className={`shrink-0 ${tested.passed ? 'text-emerald-400/80' : 'text-amber-300/80'}`}
      title={`${tested.long.replace(/\.$/, '')}. Click the box for the details.`}>· {tested.box}</span>}<span className="grow" />
      {t.pr_url && t.pr_number ? <a className="nopan shrink-0 text-indigo-300 underline" href={t.pr_url} target="_blank" rel="noreferrer">PR #{t.pr_number} ↗</a> : null}<AttChip id={id} items={v.att} /></div>
    {attPop}
  </Card>
  const eng = v.eng ?? b.state.agents.find((a) => a.id === v.review?.agent_id)
  return <Card id={id} border={v.border} ring={v.review && !v.hqPlan ? 'ring-2 ring-amber-400/60' : ''}><Anchors sides />
    <div className="flex h-4 items-center gap-1"><span className="min-w-0 truncate font-semibold" title={t.key}>{t.key}</span><span className="shrink-0 text-zinc-500">{t.size}</span><span className="grow" />
      <AttChip id={id} items={v.att} /><FreshBtn a={v.eng} />
      {t.status !== 'merged' && t.status !== 'cancelled' && !v.clearing && <CancelBtn tip={`Remove ${t.key}…`} title={`Remove ${t.key}?`} go="Remove" path={`tickets/${t.id}/cancel`}
        body={removeText(t, v.eng, waitingOn(b.state, t))} />}<Pill s={ticketTone(t, v.eng, v.gap)} label={ticketLabel(t, v.hqPlan, v.clearing, v.back, v.eng, v.gap)}
          className="py-0! text-[10px]! leading-4!" /></div>
    <div className={v.titleRows === 2 ? 'line-clamp-2 h-8 break-words' : 'h-4 truncate'} title={t.title}>{t.title}</div>
    {v.crit && <button className="nopan block h-4 max-w-full truncate text-left text-indigo-300 hover:underline" title={`${v.crit}. Click to read them: they say what "done" means for ${t.key}.`}
      onClick={() => pop === 'criteria' ? b.setPop(null) : b.focus(id, 'criteria')}>{v.crit} ›</button>}
    <Lines lines={v.lines} />
    {v.acts.length > 0 && <Acts>{v.acts.map((a, i) => <TicketAct key={i} a={a} v={v} id={id} />)}</Acts>}
    {pop === 'review' && v.review && <BoardPop id={id} want={520}><ReviewPanel r={v.review} onDone={() => b.setPop(null)}
      label={`Plan R-${v.review.round} · ${t.key}${eng ? ` · ${eng.display_name ?? eng.id}` : ''}`} /></BoardPop>}
    {pop === 'question' && v.question && <BoardPop id={id} want={380}><QuestionPanel x={v.question} v={v} onDone={() => b.setPop(null)} /></BoardPop>}
    {pop === 'criteria' && v.crit && <BoardPop id={id} want={420}><CriteriaPanel t={t} onDone={() => b.setPop(null)} /></BoardPop>}
    {pop === 'check' && checkOf(t) && <BoardPop id={id} want={480}><CheckPanel v={v} onDone={() => b.setPop(null)} /></BoardPop>}
    {attPop}
  </Card>
}
/** A ticket's acceptance criteria, split by kind (Tester & Checker Part 1): what "done" means for it. Before it starts, with auto off, the user reads them here
 *  and asks the TPM for any change; once it has started, they're the engineer's to meet. Closes with × or Esc. */
function CriteriaPanel({ t, onDone }: { t: any; onDone: () => void }) {
  const started = t.status !== 'queued' || !!t.assignee_agent_id
  return <div className="hq-pop flex max-h-[var(--pop-h,70vh)] w-full flex-col gap-2">
    <div className="flex items-center gap-2"><span className="min-w-0 grow truncate font-medium text-zinc-200" title={`${t.key}: ${t.title}`}>{t.key}: what "done" means</span>
      <button className="btn" title="Close (Esc)" onClick={onDone}>×</button></div>
    <div className="min-h-0 overflow-y-auto text-xs leading-5">{byKind(criteriaOf(t)).map((g) => <div key={g.kind} className="mb-2 last:mb-0">
      <div className="font-semibold text-zinc-400">{KIND_HEADING[g.kind]}</div>
      <ul className="mt-0.5 space-y-1">{g.list.map((c) => <li key={c.id} className="break-words text-zinc-200"><span className="font-semibold">{c.id}</span> · {c.text}</li>)}</ul></div>)}</div>
    <div className="text-xs text-zinc-400">{started ? 'Its engineer builds and tests each one. To change them, ask the TPM.'
      : 'Read them before you start it. To change one, tell the TPM.'}</div>
  </div>
}
function TicketAct({ a, v, id }: { a: Act; v: TicketView; id: string }) {
  const b = useBoard()
  if (a.kind === 'launch') return <ActBtn label={actLabel(a)} busyLabel="Launching…" title="Start an engineer on this ticket now" run={() => api(`tickets/${v.t.id}/launch`, {})} />
  if (a.kind === 'read-plan') { const open = b.pop?.node === id && b.pop.kind === 'review'; return <button className="btn-sm nopan" onClick={() => open ? b.setPop(null) : b.focus(id, 'review')}>{open ? 'Hide plan' : 'Read plan'}</button> }
  if (a.kind === 'read-question') { const open = b.pop?.node === id && b.pop.kind === 'question'
    return <button className={`btn-sm nopan ${v.question?.to_target === 'user' ? 'btn-primary' : ''}`} onClick={() => open ? b.setPop(null) : b.focus(id, 'question')}>
      {open ? 'Hide question' : 'Read question'}</button> }
  if (a.kind === 'resume') return <ActBtn primary={a.parked} label="Resume" busyLabel="Starting…" run={() => api(`tickets/${v.t.id}/resume`, {})}
    title={a.parked ? 'A new engineer picks up from the handoff note the last one left, on the same branch'
      : 'Its engineer stopped: start a new one on the same branch, briefed with what git shows'} />
  if (a.kind === 'approve') return <ActBtn primary label="Approve" busyLabel="Approving…" title="Approve the plan without opening it" run={() => answerReview(v.review, 'approve')} />
  if (a.kind === 'try') return <TryAct on={a.on} t={v.t} />
  if (a.kind === 'do-rest') return <DoRestBtn repoId={b.repo?.id} />
  if (a.kind === 'check') return <CheckAct v={v} id={id} />
  if (a.kind === 'auto-retry') return <ActBtn primary label="Try again" busyLabel="Trying…" title="Auto mode gives this ticket another go" run={() => api(`tickets/${v.t.id}/auto-retry`, {})} />
  return <MergeAct a={a} t={v.t} />
}
/** The colour of "Have HQ test this" as its check stands: green all passed, red something failed, amber HQ couldn't finish, grey out of date, sky the
 *  engineer's fix of what the user sent back is in, to test again (Bug 401). */
const CHECK_TONE: Record<CheckTone, string> = { plain: '', green: 'border-emerald-500/60! bg-emerald-600/60! hover:bg-emerald-500/70! text-white!',
  red: 'border-rose-500/60! bg-rose-600/60! hover:bg-rose-500/70! text-white!', amber: 'border-amber-500/60! bg-amber-600/50! hover:bg-amber-500/60! text-white!',
  grey: 'text-zinc-400!', sky: 'border-sky-400/70! bg-sky-600/60! hover:bg-sky-500/70! text-white!' }
/** "Have HQ test this" (backend hqcheck.ts): starts HQ's check of this finished ticket; once there is one, it says how it's going or how it went, in its
 *  colour, and opens the results. */
function CheckAct({ v, id }: { v: TicketView; id: string }) {
  const b = useBoard(), btn = checkButton(v.t, true), open = b.pop?.node === id && b.pop.kind === 'check'
  if (!btn) return null
  if (btn.start) return <ActBtn label={btn.label} busyLabel="Starting…" title={btn.tip} run={() => api(`tickets/${v.t.id}/check`, {})} />
  return <button className={`btn-sm nopan inline-flex items-center gap-1 ${CHECK_TONE[btn.tone]}`} title={btn.tip} aria-expanded={open}
    onClick={() => open ? b.setPop(null) : b.focus(id, 'check')}>{btn.label === 'Testing…' && <LiveDot on />}{btn.label}</button>
}
const STEP_MARK = { pass: ['✓', 'text-emerald-400'], fail: ['✗', 'text-rose-400'], skipped: ['–', 'text-zinc-500'], running: ['●', 'text-emerald-300 animate-pulse'],
  waiting: ['·', 'text-zinc-600'], not_run: ['·', 'text-zinc-600'] } as const
const LINE_TONE = { ok: 'text-emerald-300/90', bad: 'text-rose-300', plain: 'text-zinc-300' } as const
const HEAD_TONE: Record<CheckTone, string> = { plain: 'text-zinc-200', green: 'text-emerald-300', red: 'text-rose-300', amber: 'text-amber-300', grey: 'text-zinc-400',
  sky: 'text-sky-300' }
const hm = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
/** When a check began: the time, with the day when that isn't today. */
const checkWhen = (c: HqCheck): string => new Date(c.started_at).toDateString() === new Date().toDateString() ? hm(c.started_at)
  : `${new Date(c.started_at).toLocaleDateString([], { month: 'short', day: 'numeric' })} ${hm(c.started_at)}`
/** One check in a line, for a list of them: its round (Bug 401), when, how it ended in its colour, and the rest of the round: when it was sent to the
 *  engineer, and when the engineer came back with its fix (HQ keeps that for a send of its tests). `n`: its round (roundOf). */
export function CheckLine({ c, n }: { c: HqCheck; n: number }) {
  return <><span className="font-semibold text-zinc-300">Round {n}</span><span className="text-zinc-400"> · {checkWhen(c)} · </span>
    <span className={HEAD_TONE[checkTone(c)]}>{checkHeadline(c)}</span>
    {c.sent_at ? <span className="text-sky-300"> → sent to its engineer {hm(c.sent_at)}{c.back ? <> → its engineer back {hm(c.back.at)}</> : null}</span> : null}</>
}
/** Bug 401: what came back from a round the user sent to its engineer, first in its results once the ticket is finished again: when it went, when the engineer
 *  finished, the files it changed and what it wrote (none of that for a send of its conflicts: HQ keeps it for its tests only). */
function BackFrom({ t, c, n }: { t: any; c: HqCheck; n: number }) {
  return <div className="rounded-md border border-sky-500/50 bg-sky-950/40 p-2 text-xs">
    <div className="break-words text-[13px] font-medium text-sky-200">Round {n}: its engineer is back with a fix</div>
    <div className="mt-0.5 break-words text-zinc-300">You sent it what HQ found{c.sent_at ? ` at ${hm(c.sent_at)}` : ''}.{' '}
      {c.back ? <>It finished {t.key} again at {hm(c.back.at)} and {changedWords(c.back.files, c.back.more)}.{c.back.note ? ' What it wrote about it:' : ' It wrote no note about it.'}</>
        : <>It has finished {t.key} again.</>}</div>
    {c.back?.note && <div className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded bg-zinc-950/70 p-1.5 text-zinc-300">{c.back.note}</div>}
    <div className="mt-1 break-words text-sky-300">Test again to check what it has now: round {n + 1}.</div></div>
}
/** One check's results: how it went, what it tested, what became of it once it was sent to the engineer (Bug 373: when that engineer finished again, the
 *  files it changed and what it wrote, which used to stay in its terminal), then each check in order with what it saw. `old`: the ticket was finished again
 *  since this, its latest check. `head`: its heading line too (not under a line that says it already). Tests that passed with named ones unseen are amber
 *  with a "?", never the red ✗ of a failed test. */
export function CheckResults({ t, c, old = false, head = true }: { t: any; c: HqCheck; old?: boolean; head?: boolean }) {
  const going = c.state === 'running', soft = unseenOnly(c), n = roundOf(t, c)
  // Bug 401: the engineer's fix of this round is back: that leads, and what this round found (about older code now) folds away under it
  if (old && fixBack(t, c)) return <><BackFrom t={t} c={c} n={n} />
    <details className="text-xs"><summary className="cursor-pointer break-words text-indigo-300">What round {n} found, on the older code ›</summary>
      <div className="mt-1 flex flex-col gap-2"><Found t={t} c={c} n={n} going={going} soft={soft} old={false} head sent={false} /></div></details></>
  return <Found t={t} c={c} n={n} going={going} soft={soft} old={old} head={head} sent />
}
/** One round's own results (CheckResults): its heading, what it tested, whether it went to the engineer (`sent`) and came back, and each check's lines. */
function Found({ t, c, n, going, soft, old, head, sent }: { t: any; c: HqCheck; n: number; going: boolean; soft: boolean; old: boolean; head: boolean; sent: boolean }) {
  return <><div>{head && <div className={`break-words font-medium ${old ? 'text-amber-300' : HEAD_TONE[checkTone(c)]}`}>
    <span className="text-zinc-400">Round {n} · </span>{checkHeadline(c)}</div>}
    <div className="break-words text-xs text-zinc-400">{checkFacts(c)}{going && <> · going for <Elapsed since={c.started_at} /></>}</div>
    {old && <div className="mt-1 break-words text-xs text-amber-300">
      {t.key}'s engineer finished it again after this test, so these results are about older code. Test again to check what it has now.</div>}
    {sent && c.sent_at && <div className="mt-1 text-xs text-sky-300">Sent to its engineer at {hm(c.sent_at)}.</div>}
    {sent && c.back && <div className="mt-1 break-words text-xs text-zinc-300"><span className="text-sky-300">Its engineer finished it again at {hm(c.back.at)}</span> and{' '}
      {changedWords(c.back.files, c.back.more)}.{c.back.note ? ' What it wrote about it:' : ' It wrote no note about it.'}
      {c.back.note && <div className="mt-0.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded bg-zinc-950/70 p-1.5 text-zinc-300">{c.back.note}</div>}</div>}</div>
    <ol className="space-y-1.5 text-xs leading-5">{allSteps(c).map((s) => {
      const amber = soft && s.state === 'fail', [mark, tone] = amber ? ['?', 'text-amber-300'] : STEP_MARK[s.state]
      return <li key={s.kind} className="break-words"><span className={`inline-block w-4 font-semibold ${tone}`}>{mark}</span><span className="font-semibold text-zinc-200">{STEP_NAME[s.kind]}</span>
        <span className="text-zinc-400"> · </span><span className={amber ? 'text-amber-200' : s.state === 'fail' ? 'text-rose-200' : 'text-zinc-300'}>{s.words}</span>
        {'lines' in s && s.lines?.length ? <ul className="ml-4 mt-0.5 space-y-0.5">{s.lines.map((l, i) =>
          <li key={i} className={amber && l.tone === 'bad' ? 'text-amber-300' : LINE_TONE[l.tone]}>{l.text}</li>)}</ul> : null}
        {'output' in s && s.output ? <details className="ml-4 mt-0.5"><summary className="cursor-pointer text-indigo-300">What it printed ›</summary>
          <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded bg-zinc-950/70 p-1.5 text-[11px] leading-4 text-zinc-300">{s.output}</pre></details> : null}
      </li>
    })}</ol></>
}
/** HQ's check of a ticket: how it went (or how far it has got), each check in order with what it saw, and what the user can do next: stop it, test again, send
 *  what failed to the engineer, merge. Bug 373: HQ keeps the earlier tests too, listed under the results; a click shows one, with no buttons (they act on the
 *  latest). Closes with × or Esc. */
function CheckPanel({ v, onDone }: { v: TicketView; onDone: () => void }) {
  const t = v.t, all = checksOf(t), [pick, setPick] = useState<string | null>(null)
  const c = all.find((x) => x.id === pick) ?? all[0]!, latest = c === all[0], going = latest && c.state === 'running'
  const finished = t.status === 'pr_ready' || t.status === 'pr_open', merge = v.acts.find((a) => a.kind === 'merge')
  // Bug 401: once the ticket is finished again since its latest round (the engineer's fix is back, or any new open_pr), Test again is the next step, not Merge
  const again = finished && outOfDate(t, all[0]!), n = roundOf(t, all[0]!)
  return <div className="hq-pop flex max-h-[var(--pop-h,70vh)] w-full flex-col gap-2">
    <div className="flex items-center gap-2"><span className="min-w-0 grow truncate font-medium text-zinc-200" title={`${t.key}: ${t.title}`}>{t.key}: HQ's test · round {roundOf(t, c)}</span>
      <button className="btn" title="Close (Esc)" onClick={onDone}>×</button></div>
    <div className="flex min-h-0 flex-col gap-2 overflow-y-auto">
      {!latest && <div className="break-words text-xs text-sky-300">An earlier round, from {checkWhen(c)}.{' '}
        <button className="nopan text-indigo-300 hover:underline" onClick={() => setPick(null)}>Back to the latest ›</button></div>}
      <CheckResults t={t} c={c} old={latest && outOfDate(t, c)} />
      {all.length > 1 && <div className="text-xs"><div className="font-semibold text-zinc-400">Every round of {t.key}, newest first</div>
        <ul className="mt-0.5 space-y-0.5">{all.map((x, i) => <li key={x.id} className="break-words">
          <button className={`nopan text-left hover:underline ${x.id === c.id ? 'font-semibold' : ''}`} aria-current={x.id === c.id}
            title={x.id === c.id ? 'Shown above' : 'Show this test’s results'} onClick={() => setPick(i === 0 ? null : x.id)}>
            <span className="text-zinc-500">{x.id === c.id ? '▸ ' : ''}</span><CheckLine c={x} n={roundOf(t, x)} /></button></li>)}</ul></div>}
    </div>
    {latest && <div className="flex flex-wrap gap-1">
      {going ? <ActBtn label="Stop" busyLabel="Stopping…" title="Stop HQ's test now. Nothing is kept from it but what it has already said." run={() => api(`tickets/${t.id}/check-stop`, {})} />
        : <>
          {canSend(t, c) && <ActBtn primary label="Send to engineer" busyLabel="Sending…" run={() => api(`tickets/${t.id}/check-send`, {})}
            title={c.send?.kind === 'conflicts' ? `Its engineer merges ${c.base} in and fixes the conflicts (as Fix conflicts does)`
              : unseenOnly(c) ? "The list of tests HQ didn't see goes to its engineer (a fresh one starts if it has stopped): it makes them show up in HQ's run, or says why they"
                + ' already do. It calls open_pr again when done; then test it again.'
              : 'What failed goes to its engineer to fix (a fresh one starts if it has stopped). It calls open_pr again when done; then test it again.'} />}
          {finished && <ActBtn primary={again} label="Test again" busyLabel="Starting…" run={() => api(`tickets/${t.id}/check`, {}).then(() => setPick(null))}
            title={`HQ tests the ticket as it is now, from the start: round ${n + 1}. These results are kept: they stay in the list here.`} />}
          {merge && <MergeAct a={again && merge.kind === 'merge' ? { ...merge, soft: true } : merge} t={t} />}</>}
    </div>}
  </div>
}
/** The question a ticket's engineer asked (Bug 129): whom, when, and all of it. One for the user has a box to answer it: the answer goes to the
 *  engineer and takes the ticket back to work. One for the TPM or another agent is theirs to answer; the user can still write to the engineer
 *  in its Agent tab. Closes with × or Esc, and by itself once the question is answered. */
function QuestionPanel({ x, v, onDone }: { x: Question; v: TicketView; onDone: () => void }) {
  const [text, setText] = useState(''); const [busy, run] = useBusy(), you = x.to_target === 'user', to = v.eng?.id ?? x.from_agent_id
  const at = new Date(x.asked_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  const send = () => { if (text.trim()) run(() => api(`agents/${to}/message`, { body: text, reason: 'answer' }).then(() => { setText(''); onDone() })) }
  return <div className={`hq-pop flex max-h-[var(--pop-h,70vh)] w-full flex-col gap-2 ${you ? 'border-amber-500/40!' : ''}`}>
    <div className="flex items-center gap-2"><span className="min-w-0 grow truncate font-medium text-amber-300">{v.t.key}'s engineer asked {v.askedWho} · {at}</span>
      <button className="btn" title="Close (Esc)" onClick={onDone}>×</button></div>
    <div className="max-h-[40vh] min-h-0 overflow-y-auto rounded-md bg-zinc-800/60 p-2 text-[13px] leading-5 text-zinc-100"><Md text={x.body} /></div>
    {you ? <>
      <textarea className="input h-16 shrink-0 text-xs!" placeholder="Your answer, in your own words (Enter sends)" value={text} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } }} />
      <div className="flex gap-1"><button className="btn btn-primary" disabled={busy || !text.trim()} onClick={send}>{busy ? 'Sending…' : 'Send answer'}</button></div></>
      : <div className="text-xs text-zinc-400">Waiting for {v.askedWho} to answer. {v.t.key} goes back to work once {v.askedWho === 'the TPM' ? 'it does' : 'they do'}.
        To add something yourself, write to the engineer in its Agent tab.</div>}
  </div>
}
/** Try it (Bug 22): the preview runs this ticket's version, with a copy of your data, so you can look before merging; Back to main
 *  returns to main. Merging the ticket goes back to main by itself. */
function TryAct({ on, t }: { on: boolean; t: any }) {
  const b = useBoard(), repoId = b.state.features.find((f) => f.id === t.feature_id)?.repo_id
  if (!repoId) return null
  if (on) return <ActBtn label="Back to main" busyLabel="Switching…" title="Show main in the preview again" run={() => api(`previews/${repoId}/start`, { ticket: null })} />
  const go = async () => { window.dispatchEvent(new Event(OPEN_PREVIEW)); await api(`previews/${repoId}/start`, { ticket: t.id }) }
  return <ActBtn label="Try it" busyLabel="Starting…" run={go} ask={() => tryConfirm(b.state, repoId, t)}
    title={`Run ${t.key}'s unmerged version in the preview before it merges: on your machine, outside HQ's sandbox, with a copy of your settings and data.`} />
}
/** Merge into main after an are-you-sure (local repos: HQ merges; GitHub: HQ opens and merges the PR, Bug 45; either refuses and says
 *  why), Make PR, the PR link, or Fix conflicts. On the box and in the ⚠ menu. */
export function MergeAct({ a, t }: { a: Act; t: any }) {
  const { state } = useBoard()
  if (a.kind === 'fix') return <FixAct t={t} why={a.why} base={ticketBase(state, t.id)} />
  if (a.kind === 'merge') {
    return <ActBtn primary={!a.soft} label={`Merge into ${a.into}`} busyLabel="Merging…" run={() => api(`tickets/${t.id}/merge`, {})}
      ask={() => mergeConfirm(t, a, ghAccount(state)?.account ?? "HQ's GitHub account")} title={a.github
      ? `HQ ${a.pr ? `merges PR #${a.pr}` : 'opens a PR and merges it'} on GitHub. If GitHub won't, or ${t.key} conflicts with ${a.into}, nothing changes and HQ tells you why.`
      : `HQ merges ${t.branch} into ${a.into} in your checkout. If that isn't safe it changes nothing and tells you why.`} />
  }
  if (a.kind === 'make-pr') {
    return <ActBtn label="Make PR" busyLabel="Opening…" title="Open a pull request on GitHub to look at first; nothing is merged" run={() => api(`tickets/${t.id}/make-pr`, {})} />
  }
  if (a.kind === 'link') return <a className={`btn-sm nopan ${a.primary ? 'btn-primary' : ''}`} href={a.href} target="_blank" rel="noreferrer">{a.label}</a>
  return null
}
