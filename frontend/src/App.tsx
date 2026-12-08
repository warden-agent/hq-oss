import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { agentPill, agentPlanWait, answerAsk, api, clearErrors, connectWs, endedLine, jsonList, menuActivity, nextHoldEnd, noteLine, onDialog, outdatedBar, pausedBy, roleWord,
  busyWords, helloKeyNow, setLink, showError, shownStatus, waitLine,
  type Agent, type State, type WsMsg } from './api'
import { whoIsThere } from './hello'
import { AgentTerminal } from './Terminal'
import { Boundary } from './Boundary'
import { Graph, type Focus } from './Graph'
import { AttentionList, CheckLine, CheckResults, FreshBtn, MergeAct, ProtectedAllow, ResumeRoleAct, ReviewPanel } from './Nodes'
import { allowedKinds, PROTECTED } from '../../backend/src/protectedrules.ts'
import { BoardCtx, buildBoard, clearConfirm, ctxLimit, ctxShare, forRepo, freshBlocker, freshConfirm, kTok, liveEngineer, localOnly, mergeActs, OPEN_PREVIEW, stopOthers, ticketLabel, ticketTone,
  freshGap, noteTakers, parkWords, removeConfirm, openAuto, openSummary, boardKeeper, boardOr, turnOn, useBoard, type Board, type Pop, type PopKind } from './board'
import { ActBtn, DownloadsDialog, Elapsed, ErrorBar, GithubAccountDialog, LiveDot, Md, Menu, NewProjectDialog, Pill, StopDialog } from './ui'
import { ghAccount } from './ghaccount.ts'
import { useEscape } from './layers.ts'
import { mergeTestOf, mergeTestWords, runWords } from './testruns.ts'
import { byKind, criteriaOf, flagLines, KIND_HEADING, proofOf, proofWords } from '../../backend/src/criteria.ts'
import { checkOf, checksOf, fixBack, outOfDate, roundOf } from '../../backend/src/hqcheckrules.ts'
import { lookWords } from '../../backend/src/smokerules.ts'
import { diffCheckOf, diffCheckWords, planCheckOf, planCheckWords } from '../../backend/src/checks.ts'
import { messageRoute } from '../../backend/src/msgroute.ts'
import { autoRetries, nextMover } from '../../backend/src/mover.ts'
import { agentHeader, pauseAt, usageParts } from './usage.ts'
import { LaunchBtn, PreviewPane } from './Preview'
import { clampH, forgetPrefs, rightWidth, usePreviewPrefs } from './previewPrefs'
import { fitsRight, mainWidth, panelWidth, rightWidthIn, PANEL_DEFAULT } from './layout'
import { openDone, useOpenDone } from './donefold'
import { useAlerts } from './alerts'
import { AlertsLine } from './AlertsLine'
import { askedWho, claudeLine, clearingPlan, goodNews, hqAnswersPlan, keysText, splitNeeds, ticketQuestion, turnQuestionText, uncountedQuestions, yourTurn, type Need } from './needs.ts'
import { AutoBanner, AutoDialog, AutoSwitch, DoRestBtn, LastRunBtn } from './Auto'
import { ModeMenu } from './Mode'
import { Events } from './Events'
import { MapBtn } from './FeatureMap'
import { eventLog } from './eventlog.ts'
import { deliveryMark, teamMark } from './msgmark.ts'
import { sendHere } from './atend.ts'

type Tab = 'agent' | 'ticket' | 'messages' | 'events'
type Sel = { node: string | null; agentId: string | null; ticketId: string | null }

/** The screen: a thin top bar (repo, parallel limit, agents, preview, ⚠), the graph, and a resizable panel on the right for the
 *  clicked box's terminal or ticket, messages and events. Everything about one feature or ticket lives on its box in the graph.
 *  The live preview of the picked repo's app shares the graph's cell: below it (Desktop) or to its right (Phone). */
const agentsUp = (s: State): number => s.agents.filter((a) => a.status !== 'exited').length
/** What's at work: running agents, and HQ's own test runs (Bug 106: with every engineer finished and stopped, HQ testing a ticket read as "0 live"). */
const live = (s: State): number => agentsUp(s) + (s.testRuns?.length ?? 0)
const liveTip = (s: State): string => { const a = agentsUp(s), r = s.testRuns?.length ?? 0
  return `${a} agent${a === 1 ? '' : 's'} running here${r ? `, and ${r === 1 ? 'a test run' : `${r} test runs`} of HQ's own` : ''}` }

/** Bug 48: the build this tab runs (its hashed script, as the backend names it), null under `vite dev`. */
const OWN_BUILD = document.querySelector('script[type=module][src*="/assets/index-"]')?.getAttribute('src')?.split('/').pop() ?? null
/** HQ was updated since this tab loaded: the backend serves another build. An old tab looks fine but talks to the new backend
 *  with old rules (the Bug 45 merge button opened GitHub instead of merging). */
const outdated = (build: string | null | undefined): boolean => !!build && !!OWN_BUILD && build !== OWN_BUILD
/** At most one automatic reload per build: if the page it brings back still differs (a build HQ hasn't caught up with), the banner
 *  shows instead of a reload loop. */
function reloadOnce(build: string): boolean {
  try { if (sessionStorage.getItem('hq.reloadedFor') === build) return false; sessionStorage.setItem('hq.reloadedFor', build); return true } catch { return false }
}
/** Would a reload lose something: an open dialog, or text typed into a box. */
const busy = (): boolean => !!document.querySelector('[role=dialog]')
  || [...document.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>('textarea, input[type=text], input:not([type])')].some((el) => el.value.trim() !== '')
function UpdatedBar() {
  return <div role="status" className={'fixed bottom-3 left-1/2 z-[100] flex w-[520px] max-w-[90vw] -translate-x-1/2 items-center gap-2 rounded-md '
    + 'border border-indigo-500/50 bg-indigo-950 px-3 py-2 text-xs text-indigo-100 shadow-xl'}>
    <span className="min-w-0 grow">HQ was updated. Reload to use the new version (finish what you're typing first).</span>
    <button className="btn-sm shrink-0" onClick={() => location.reload()}>Reload</button></div>
}

export default function App() {
  const [all, setState] = useState<State | null>(null) // everything HQ sends; `state` below is the picked repo's share
  const [ws, setWs] = useState<WebSocket | null>(null)
  const [events] = useState(eventLog) // Bug 98: outside App's state, so an event line redraws only the Events list
  const [sel, setSel] = useState<Sel>({ node: null, agentId: null, ticketId: null })
  const [repoId, setRepoId] = useState<string | null>(() => { try { return localStorage.getItem(REPO_KEY) } catch { return null } })
  const [pop, setPop] = useState<Pop>(null)
  const [focusReq, setFocusReq] = useState<Focus>(null)
  const [panel, setPanel] = useState<{ open: boolean; tab: Tab }>(() => ({ open: readOpen(), tab: 'messages' }))
  // The panel's width as the user chose it; it's drawn through panelWidth, so a narrow window doesn't overwrite the choice (Bug 154)
  const [panelW, setPanelW] = useState(() => { try { return Number(localStorage.getItem(PANEL_KEY)) || PANEL_DEFAULT } catch { return PANEL_DEFAULT } })
  const [win, setWin] = useState(() => ({ w: window.innerWidth, h: window.innerHeight })) // the panes are sized from it, so a resize redraws
  useEffect(() => { const r = () => setWin({ w: window.innerWidth, h: window.innerHeight }); window.addEventListener('resize', r); return () => window.removeEventListener('resize', r) }, [])
  useEscape(() => setPop(null), !!pop) // a box's popover is a layer: Escape over a confirm it opened closes only the confirm (Bug 407)
  const [now, setNow] = useState(() => Date.now()) // the board's clock: "held · until 14:12" expires without a state change
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 15_000); return () => clearInterval(t) }, [])
  const [conn, setConn] = useState<'connecting' | 'open' | 'token' | 'down' | 'other'>('connecting')
  const [updated, setUpdated] = useState(false) // HQ now serves a newer UI, but reloading would lose an open dialog or a draft
  const feeds = useRef(new Map<string, (d: string) => void>())
  useEffect(() => {
    let sock: WebSocket | null = null, retry = 0, delay = 1500, stopped = false
    // Patches and events are applied together, at most ~10 times a second: every hook patches its agent, and each state
    // change rebuilds the whole graph. A snapshot replaces whatever was still waiting.
    const queue: WsMsg[] = []; let flushAt = 0
    const flush = () => {
      flushAt = 0; const batch = queue.splice(0)
      const patches = batch.filter((m) => m.type === 'patch'), evs = batch.flatMap((m) => m.type === 'event' ? [m.event] : [])
      if (patches.length) setState((s) => s ? patches.reduce(applyPatch, s) : s)
      if (evs.length) events.add(evs)
    }
    // Bug 491: once HQ gave this page its key, HQ proves itself before the socket or /api/state (both send the cookie by themselves) go out again: while
    // HQ is down another program may be on its port. One that can't prove it gets nothing, and the page says so and keeps asking HQ.
    const later = () => { retry = window.setTimeout(() => void reconnect(), delay); delay = Math.min(delay * 2, 10_000) }
    const reconnect = async () => {
      const key = helloKeyNow()
      if (key) { const who = await whoIsThere(key); if (stopped) return; if (who !== 'hq') { setConn(who === 'other' ? 'other' : 'down'); return later() } }
      open()
    }
    const open = () => {
      let opened = false
      sock = connectWs((m: WsMsg) => {
        if (m.type === 'snapshot') {
          setLink(true, m.data.hello); queue.length = 0; clearTimeout(flushAt); flushAt = 0; setState(m.data)
          if (outdated(m.data.build)) { if (busy() || !reloadOnce(m.data.build!)) setUpdated(true); else location.reload() }
        }
        else if (m.type === 'patch' || m.type === 'event') { queue.push(m); flushAt ||= window.setTimeout(flush, 100) }
        else if (m.type === 'term') feeds.current.get(m.agentId)?.(m.data)
      }, (w) => { opened = true; delay = 1500; setLink(true); setConn('open'); setWs(w); clearErrors((m) => !!m.away) }) // Bug 278: HQ is back, so "Can't reach HQ" is out of date
      sock.onclose = () => {
        if (stopped) return
        setLink(false)
        // Bug 106: HQ's own test runs end with the backend, so with no word from it none is shown as going (their clocks would tick on). The next snapshot says what runs.
        setState((s) => s?.testRuns?.length ? { ...s, testRuns: [] } : s)
        // Why: a page whose token HQ doesn't accept gets 401 from the API; otherwise the backend is away (or restarting).
        const why = () => fetch('/api/state').then((r) => setConn(r.status === 401 ? 'token' : opened ? 'connecting' : 'down'), () => setConn('down'))
        const key = helloKeyNow()
        if (!key) void why(); else void whoIsThere(key).then((who) => { if (stopped) return; if (who === 'hq') void why(); else setConn(who === 'other' ? 'other' : 'down') })
        later()
      }
    }
    open(); return () => { stopped = true; clearTimeout(retry); clearTimeout(flushAt); sock?.close() }
  }, [events]) // the log never changes: once
  const before = useRef<State | null>(null) // Bug 305: a red bar goes once what it was about has gone or come right, in this tab or another
  useEffect(() => { if (all) clearErrors((m) => outdatedBar(m, before.current, all)); before.current = all }, [all])
  const feed = useCallback((agentId: string, cb: (d: string) => void) => { feeds.current.set(agentId, cb); return () => { feeds.current.delete(agentId) } }, [])
  const repoNow = all ? all.repos.find((r) => r.id === repoId) ?? all.repos[all.repos.length - 1] ?? null : null
  const state = useMemo(() => all && forRepo(all, repoNow?.id ?? null), [all, repoNow?.id]) // each repo is its own slate
  const holdEnd = state ? nextHoldEnd(state.agents, now) : null // Bug 228: a held line goes when its hold ends, not up to 15 s later
  useEffect(() => { if (holdEnd === null) return; const t = setTimeout(() => setNow(Date.now()), holdEnd - Date.now() + 50); return () => clearTimeout(t) }, [holdEnd])
  const [steady] = useState(boardKeeper) // Bug 98: boxes that came out the same are last time's, so only a changed box is redrawn
  const opened = useOpenDone() // Bug 164: done features the user opened
  // Bug 577: a throw while working out the board leaves it with no boxes and shows on the board (its Boundary), not as a blank page
  const board = useMemo(() => state ? boardOr(() => steady(buildBoard(state, now, state.repos.find((r) => r.id === repoNow?.id) ?? null, opened))) : null,
    [state, now, repoNow?.id, steady, opened])
  const showNeed = useRef<(n: Need) => void>(() => {}) // set below, once the board is known
  const needs = useAlerts(all, (n) => showNeed.current(n))
  // A clicked notification opens its box when it's in the repo on screen; another repo's is only named (switching parks agents).
  useEffect(() => {
    showNeed.current = (n: Need) => {
      if (!all || !board || (n.repoId && n.repoId !== repoNow?.id)) return
      const r = 'review' in n.ref ? all.reviews.find((x) => x.id === (n.ref as { review: string }).review) : null
      const a = 'attention' in n.ref ? all.attention.find((x) => x.id === (n.ref as { attention: string }).attention) : null
      if (a?.kind === `auto_finished:${repoNow?.id}`) return openSummary(repoNow!.id) // it has no box: what it's about is the summary
      // nor these: they're about the test command (Bugs 107, 500)
      if (a?.kind === `test_cmd_refused:${repoNow?.id}` || a?.kind === `test_cmd_unasked:${repoNow?.id}`) return openAuto(repoNow!.id)
      if (a && /^repo_teststeps(_ok|_ask)?:/.test(a.kind) && a.kind.endsWith(`:${repoNow?.id}`)) return openAuto(repoNow!.id) // nor these: the test steps are in that box (Bug 411)
      if (a?.kind === `repo_testsetup_ask:${repoNow?.id}`) return void window.dispatchEvent(new Event(OPEN_PREVIEW)) // Bug 508: its question is in the preview pane
      const node = r ? `t:${r.ticket_id}` : 'ticket' in n.ref ? `t:${n.ref.ticket}` : 'tpm' in n.ref ? 'tpm' : a ? board.attNode(a) : null
      if (!node || !board.has(node)) return
      const kind = r ? 'review' : a ? 'attention' : null
      setFocusReq({ node, n: Date.now() }); setPop(kind ? { node, kind } : null)
    }
  })
  const [prefs, setPrefs] = usePreviewPrefs(repoNow?.id ?? null)
  // A box's Try it shows the preview pane
  useEffect(() => { const show = () => setPrefs({ open: true }); window.addEventListener(OPEN_PREVIEW, show); return () => window.removeEventListener(OPEN_PREVIEW, show) })
  const pv = repoNow ? (state?.previews ?? []).find((x) => x.id === repoNow.id) ?? null : null
  const pvMissing = !!repoNow && !pv // a repo added since the snapshot: fetch its preview row
  useEffect(() => { if (pvMissing && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'snapshot' })) }, [pvMissing, ws])
  const focus = useCallback((node: string, kind?: PopKind) => { setFocusReq({ node, n: Date.now() }); setPop(kind ? { node, kind } : null) }, [])
  const ctx = useMemo(() => state && { state, repo: repoNow, pop, setPop, focus, selected: sel.node }, [state, repoNow, pop, focus, sel.node])
  // Bug 512: the backend no longer prints its link; HQ's start command shows it, and it is in HQ's home (the page can't know an HQ_HOME)
  const connText = conn === 'token'
    ? "This page isn't signed in to HQ, or HQ no longer takes its sign-in. Open HQ's link: HQ's start command prints it, and it is in the file ui-link in HQ's folder (~/.hq/ui-link)."
    : conn === 'down' ? "Can't reach the HQ backend. Retrying…"
    : conn === 'other' ? "Another program is answering on HQ's port, not HQ. This page won't send it your login; it waits for HQ." : conn === 'connecting' && state ? 'Reconnecting to HQ…' : ''
  if (!state || !board || !ctx) return <div className={`p-8 ${conn === 'token' || conn === 'down' || conn === 'other' ? 'text-rose-300' : 'text-zinc-400'}`}>{connText || 'Connecting to HQ…'}</div>
  const repo = repoNow, { here, elsewhere } = splitNeeds(needs, repo?.id ?? null)
  /** Picking another repo stops the other repos' apps (after HQ's stop dialog, which can stop the old repo's agents too) and is
   *  remembered across reloads. */
  const switchRepo = async (id: string) => {
    if (id === repo?.id || !(await stopOthers(all!, id, { title: `Switch to ${all!.repos.find((r) => r.id === id)?.name ?? 'that repo'}?`, go: 'Switch' }, repo?.id ?? null))) return
    setRepoId(id); try { localStorage.setItem(REPO_KEY, id) } catch { /* private window: the pick just isn't remembered */ }
    // Coming back: work parked when the user left picks up from its handoff notes, unless they chose to press Resume themselves. Asked
    // every time (Bug 350): HQ may still be asking for those notes, which this page can't know yet, and then each picks up once its note is in.
    const clearing = !!all!.repos.find((r) => r.id === id)?.clearing_at // its work is being archived, not picked up
    if (!clearing && (all!.settings.after_fresh_start ?? all!.defaults.after_fresh_start) !== 'wait') api(`repos/${id}/resume`, {}).catch((e) => showError(e))
  }
  /** A project removed from HQ. Not switchRepo: there's nothing left to park, and the project it lands on wasn't picked, so its parked work stays parked. */
  const removed = (id: string, next: string | null) => {
    setRepoId(next); try { if (next) localStorage.setItem(REPO_KEY, next); else localStorage.removeItem(REPO_KEY) } catch { /* private window */ }
    setSel({ node: null, agentId: null, ticketId: null }); setPop(null); forgetPrefs(id)
  }
  const selAgent = state.agents.find((a) => a.id === sel.agentId) ?? null, selTicket = state.tickets.find((t) => t.id === sel.ticketId) ?? null
  const showPanel = (open: boolean, tab?: Tab) => { setPanel((p) => ({ open, tab: tab ?? p.tab })); saveOpen(open) }
  /** A feature box opens its TPM; a ticket box opens its running engineer, or the ticket itself when nobody is on it. */
  const selectNode = (id: string) => {
    if (id === 'tpm') { const t = repo?.tpm_agent_id ? state.agents.find((a) => a.id === repo.tpm_agent_id) : undefined // its terminal, else the conversation
      setSel({ node: id, agentId: t?.id ?? null, ticketId: null }); showPanel(true, t && t.status !== 'exited' ? 'agent' : 'messages') }
    else if (id.startsWith('f:')) { setSel({ node: id, agentId: null, ticketId: null }); showPanel(true, 'messages') // the feature's messages
      const ts = state.tickets.filter((t) => t.feature_id === id.slice(2) && t.status !== 'cancelled') // done: shows its tickets again (Bug 164)
      if (ts.length && ts.every((t) => t.status === 'merged') && !board.has(`t:${ts[0]!.id}`)) openDone(id.slice(2)) }
    else if (id.startsWith('t:')) { const t = state.tickets.find((x) => x.id === id.slice(2)); if (!t) return; const eng = liveEngineer(t, state); setSel({ node: id, agentId: eng?.id ?? t.assignee_agent_id ?? null, ticketId: t.id }); showPanel(true, eng ? 'agent' : 'ticket') }
  }
  const pickAgent = (a: Agent) => { setSel({ node: board.agentNode(a.id), agentId: a.id, ticketId: a.ticket_id ?? null }); showPanel(true, 'agent') }
  /** Bug 237: a helper with no box (Launch, test setup): its history in the Events tab, from the banner where it works. */
  const helperEvents = (id: string) => { setSel({ node: null, agentId: id, ticketId: null }); showPanel(true, 'events') }
  // Bug 167: the graph and the app pane share what the side panel leaves; with too little room the pane shows below the graph
  const panelPx = panelWidth(panelW, win.w), room = mainWidth(win.w, panel.open ? panelPx : null), roomRight = fitsRight(room)
  const pvOpen = !!repo && !!pv && prefs.open, pvBelow = prefs.dock === 'bottom' || !roomRight, pvW = rightWidthIn(prefs.w, room)
  const tabLabel: Record<Tab, string> = { agent: `Agent${selAgent ? `: ${selAgent.display_name ?? selAgent.id}` : ''}`, ticket: `Ticket${selTicket ? `: ${selTicket.key}` : ''}`, messages: 'Messages', events: 'Events' }
  return <BoardCtx.Provider value={ctx}>
    {updated && <UpdatedBar />}
    <StopDialog />
    <AutoDialog all={all!} />
    <div className="grid h-screen grid-rows-[auto_minmax(0,1fr)]">
      <div>
      {/* Bug 577: each part of the page that can fail on its own shows what failed in its place (Boundary.tsx); the rest goes on */}
      <Boundary area="top" resetKey={repo?.id ?? null}>
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-zinc-800 px-3 py-1.5 text-xs">
        <h1 className="font-semibold tracking-wide text-zinc-400">HQ <span className="text-zinc-600" title={liveTip(state)}>· {live(state)} live
          {live(all!) > live(state) ? ` (+${live(all!) - live(state)} in other repos)` : ''}</span></h1>
        <RepoBar state={state} all={all!} repo={repo} onRepo={switchRepo} onRemoved={removed} now={now} />
        {connText && <span className="text-rose-300" role="status">{connText}</span>}
        <ParallelLimit state={all!} /* the limit counts engineers in every repo */ />
        <TestLimit state={all!} />
        {repo && <AutoSwitch all={all!} repo={repo} />}
        {repo && <ModeMenu state={state} repo={repo} />}
        {repo && <LastRunBtn all={all!} repo={repo} />}
        {repo && <MapBtn all={all!} repo={repo} />}
        <TestingNow state={state} />
        <Sessions state={state} repo={repo} />
        <span className="grow" />
        <AgentsMenu state={state} selected={sel.agentId} onPick={pickAgent} />
        {repo && <LaunchBtn all={all!} repo={repo} p={pv} open={prefs.open} setOpen={(open) => setPrefs({ open })} />}
        <button className={`btn ${panel.open ? 'btn-primary' : ''}`} title="Show or hide the panel on the right" onClick={() => showPanel(!panel.open)}>Panel</button>
        <Elsewhere all={all!} repo={repo} needs={elsewhere} onRepo={switchRepo} />
        <Bell state={state} board={board} count={here.length} />
      </header>
      {repo && <AutoBanner all={all!} repo={repo} />}</Boundary>
      <ErrorBar />
      </div>
      <div className="grid min-h-0" style={{ gridTemplateColumns: panel.open ? `minmax(0,1fr) 6px ${panelPx}px` : 'minmax(0,1fr)' }}>
        <main className="grid min-h-0 min-w-0" style={!pvOpen ? { gridTemplateRows: 'minmax(0,1fr)' } : pvBelow ? { gridTemplateRows: `minmax(0,1fr) 6px ${clampH(prefs.h)}px` } : { gridTemplateColumns: `minmax(0,1fr) 6px ${pvW}px` }}>
          <div className="min-h-0 min-w-0"><Boundary area="board" resetKey={repo?.id ?? null} error={board.failed}><Graph nodes={board.nodes} edges={board.edges} fits={board.fits}
            holds={board.holds} focus={focusReq} onSelect={selectNode} onPane={() => setPop(null)} /></Boundary></div>
          {pvOpen && <><Splitter dir={pvBelow ? 'row' : 'col'} label="Resize preview" size={pvBelow ? clampH(prefs.h) : pvW} def={pvBelow ? Math.round(window.innerHeight * 0.45) : rightWidth(prefs.device)}
            set={(n) => { const c = pvBelow ? clampH(n) : rightWidthIn(n, room); setPrefs(pvBelow ? { h: c } : { w: c }, false); return c }} save={(n) => setPrefs(pvBelow ? { h: n } : { w: n })} />
            <Boundary area="app" resetKey={repo?.id ?? null}><PreviewPane all={all!} p={pv} repo={repo} prefs={prefs} setPrefs={setPrefs} ws={ws} feed={feed} onRepo={switchRepo}
              roomRight={roomRight} onEvents={helperEvents} /></Boundary></>}
        </main>
        {panel.open && <><Splitter dir="col" label="Resize panel" size={panelPx} def={PANEL_DEFAULT} set={(w) => { const c = panelWidth(w, win.w); setPanelW(c); return c }} save={(w) => { try { localStorage.setItem(PANEL_KEY, String(w)) } catch { /* private window: width just isn't remembered */ } }} />
          <aside className="flex min-h-0 min-w-0 flex-col gap-2 p-2">
            {/* Bugs 270, 290: the tabs wrap to a second row when the panel is narrow, and a long agent name wraps inside its tab: nothing is cut */}
            <div className="flex items-start gap-1 text-xs"><div className="flex min-w-0 grow flex-wrap gap-1">{(['agent', 'ticket', 'messages', 'events'] as Tab[]).map((t) =>
              <button key={t} className={`btn ${t === 'agent' ? 'min-w-0 max-w-full text-left wrap-anywhere' : 'shrink-0 whitespace-nowrap'} ${panel.tab === t ? 'btn-primary' : ''}`}
                onClick={() => showPanel(true, t)}>{tabLabel[t]}</button>)}</div>
              <button className="btn shrink-0" title="Close the panel" onClick={() => showPanel(false)}>×</button></div>
            <div className="min-h-0 grow"><Boundary area="panel" resetKey={`${panel.tab} ${sel.node} ${sel.agentId} ${sel.ticketId}`}>{panel.tab === 'agent' ? (selAgent ? <AgentPane a={selAgent} ws={ws} feed={feed} /> : <div className="p-4 text-sm text-zinc-500">Click a box on the graph to see its agent here.</div>)
              : panel.tab === 'ticket' ? <TicketInfo t={selTicket} state={state} />
              : panel.tab === 'messages' ? <Messages state={state} featureId={sel.node?.startsWith('f:') ? sel.node.slice(2) : selTicket?.feature_id ?? null} />
              : <Events log={events} agent={selAgent} ticketKey={selTicket?.key ?? null} ws={ws} />}</Boundary></div>
          </aside></>}
      </div>
    </div>
  </BoardCtx.Provider>
}
const same = (a: unknown, b: unknown): boolean => a === b || (typeof a === 'object' && typeof b === 'object' && a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b))
/** One patch on the state. Bug 98: one that changes nothing gives back the same state, so nothing is worked out or drawn again. */
function applyPatch(s: State, m: { entity: string; id: string; patch: Record<string, any> | null }): State {
  if (m.entity === 'setting') return same(s.settings[m.id], m.patch?.value) ? s : { ...s, settings: { ...s.settings, [m.id]: m.patch?.value } }
  const key = ({ agent: 'agents', ticket: 'tickets', feature: 'features', message: 'messages', review: 'reviews', attention: 'attention', repo: 'repos', preview: 'previews',
    ask: 'asks', question: 'questions', auto_run: 'autoRuns', test_run: 'testRuns', map: 'maps', finding: 'findings' } as Record<string, keyof State>)[m.entity]
  if (!key) return s
  const list = (s[key] as any[]) ?? []; const i = list.findIndex((x) => x.id === m.id)
  if (m.entity === 'repo' && i < 0 && !m.patch?.name) return s // a late change to a project just removed from HQ
  let next: any[]
  if (m.patch === null) next = list.filter((x) => x.id !== m.id)
  else if (i >= 0) { if (Object.entries(m.patch).every(([k, v]) => k in list[i] && same(list[i][k], v))) return s; next = list.map((x) => x.id === m.id ? { ...x, ...m.patch } : x) }
  else next = [{ id: m.id, ...m.patch }, ...list]
  if (key === 'attention') next = next.filter((x) => !x.resolved_at)
  if (key === 'asks' || key === 'questions') next = next.filter((x) => !x.answered_at)
  if (key === 'messages' && next.length > 500) next = next.slice(0, 500) // newest first; the snapshot starts with 300
  return { ...s, [key]: next }
}
const REPO_KEY = 'hq.repo', PANEL_KEY = 'hq.panelW', OPEN_KEY = 'hq.panelOpen'
const readOpen = () => { try { return localStorage.getItem(OPEN_KEY) !== '0' } catch { return true } }
const saveOpen = (open: boolean) => { try { localStorage.setItem(OPEN_KEY, open ? '1' : '0') } catch { /* private window: just not remembered */ } }
/** Drag strip in front of a pane that sits to its right (`col`) or below it (`row`). Drag, arrow keys (16px; ←/↑ grow the pane)
 *  or double-click (back to `def`). `set` clamps and shows a size and returns it; `save` keeps it, once the drag ends. */
function Splitter({ dir, size, set, save, def, label }: { dir: 'col' | 'row'; size: number; set: (n: number) => number; save: (n: number) => void; def: number; label: string }) {
  const [dragging, setDragging] = useState(false)
  const from = useRef({ pos: 0, size: 0 }) // where the drag started, so a click without moving leaves the size alone
  const pos = (e: React.PointerEvent) => dir === 'col' ? e.clientX : e.clientY
  const at = (e: React.PointerEvent) => from.current.size + from.current.pos - pos(e)
  // hq-dragging: no text selection, and frames (the preview) don't swallow the pointer mid-drag
  const end = (e: React.PointerEvent) => { if (!dragging) return; setDragging(false); document.body.classList.remove('hq-dragging'); document.body.style.cursor = ''; save(set(at(e))) }
  return <div role="separator" aria-orientation={dir === 'col' ? 'vertical' : 'horizontal'} aria-label={label} aria-valuenow={size} tabIndex={0} title="Drag to resize · double-click to reset"
    className={`group flex justify-center outline-none ${dir === 'col' ? 'cursor-col-resize' : 'cursor-row-resize flex-col'}`}
    onPointerDown={(e) => { if (e.button !== 0) return; e.preventDefault(); from.current = { pos: pos(e), size }; e.currentTarget.setPointerCapture(e.pointerId); setDragging(true); document.body.classList.add('hq-dragging'); document.body.style.cursor = dir === 'col' ? 'col-resize' : 'row-resize' }}
    onPointerMove={(e) => { if (dragging) set(at(e)) }}
    onPointerUp={end} onPointerCancel={end}
    onDoubleClick={() => save(set(def))}
    onKeyDown={(e) => { const d = ['ArrowLeft', 'ArrowUp'].includes(e.key) ? 16 : ['ArrowRight', 'ArrowDown'].includes(e.key) ? -16 : 0; if (d) { e.preventDefault(); save(set(size + d)) } }}>
    <div className={`${dir === 'col' ? 'w-px' : 'h-px'} ${dragging ? 'bg-indigo-500' : 'bg-zinc-800 group-hover:bg-indigo-500/70 group-focus-visible:bg-indigo-500'}`} />
  </div>
}
/** Repo picker, sync status, Sync, Clear… and + Project (New project…, Add repo…). */
function RepoBar({ state, all, repo, onRepo, onRemoved, now }: { state: State; all: State; repo: any | null; onRepo: (id: string) => void
  onRemoved: (id: string, next: string | null) => void; now: number }) {
  const [busy, setBusy] = useState<null | 'pick' | 'add' | 'sync' | 'clear' | 'remove'>(null), [making, setMaking] = useState(false)
  const [hostsFor, setHostsFor] = useState<string | null>(null) // Bug 425: + Project → Downloads, for this project
  const [choices, setChoices] = useState<{ in: string; repos: { path: string; name: string; github: string | null }[] } | null>(null) // a picked folder held several repos
  const [ghOpen, setGhOpen] = useState(false) // Bug 492: + Project → GitHub account…
  const gh = ghAccount(all), account = gh?.account ?? "HQ's GitHub account"
  const addRepo = () => { if (busy) return; setBusy('pick'); setChoices(null); api('repos/pick', {}).then((r) => { if (r.choose) setChoices({ in: r.in, repos: r.choose }); else if (!r.cancelled) onRepo(r.id) }).catch((e) => showError(e)).finally(() => setBusy(null)) }
  const choose = (p: string) => { if (busy) return; setBusy('add'); setChoices(null); api('repos', { path: p }).then((r) => onRepo(r.id)).catch((e) => showError(e)).finally(() => setBusy(null)) }
  const sync = () => { if (!repo || busy) return; setBusy('sync'); api(`repos/${repo.id}/sync`, {}).catch((e) => showError(e)).finally(() => setBusy(null)) }
  const clear = async () => {
    if (!repo || busy || !(await clearConfirm(all, repo))) return
    setBusy('clear'); await api(`repos/${repo.id}/clear`, {}).catch((e) => showError(e)).finally(() => setBusy(null))
  }
  const remove = async () => {
    if (!repo || busy || !(await removeConfirm(all, repo))) return
    const next = all.repos.filter((r) => r.id !== repo.id).at(-1)?.id ?? null
    setBusy('remove'); await api(`repos/${repo.id}/remove`, { landing: next }).then(() => onRemoved(repo.id, next), (e) => showError(e)).finally(() => setBusy(null))
  }
  const noting = repo?.clearing_at ? noteTakers(all, repo).length : 0 // Bug 313: everyone HQ asks, from the start, not each as it's reached
  const ago = (t: number) => { const m = Math.round((now - t) / 60_000); return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago` }
  const failed = repo?.kind === 'github' && !repo.sync_ok
  const status = !repo ? '' : busy === 'sync' ? 'Syncing…' : !repo.kind ? 'Not synced yet' : repo.kind === 'local' ? 'Local only · nothing to pull' : failed ? 'GitHub · sync failed' : localOnly(repo) ? `GitHub (read only) · ${repo.sync_detail.replace(/local (\S+) has commits not on GitHub, not pulled$/, 'local $1 has your merges')}` : `GitHub · ${gh?.account ?? 'no account set'} · ${repo.sync_detail}`
  const when = repo?.synced_at && busy !== 'sync' ? ` · ${ago(repo.synced_at)}` : ''
  return <div className="flex min-w-0 items-center gap-1.5">
    {state.repos.length > 0 && <select className="input w-auto! max-w-48 py-0.5! text-xs!" value={repo?.id} title={repo?.path} onChange={(e) => onRepo(e.target.value)}>{state.repos.map((r) => <option key={r.id} value={r.id} title={r.path}>{r.name}</option>)}</select>}
    {repo && (failed && busy !== 'sync' ? <Menu label={`${status}${when}`} align="left" className="btn border-rose-500/50! text-rose-300!">{(close) => <div className="flex w-80 max-w-[90vw] flex-col gap-2 text-xs text-rose-200"><div className="break-words">{repo.sync_detail}</div>
        {!gh && <button className="btn self-start" onClick={() => { close(); setGhOpen(true) }}>GitHub account…</button>}</div>}</Menu>
      : <span className="max-w-52 truncate text-zinc-500" title={`${status}${when}`}>{status}{when}</span>)}
    {localOnly(repo) && <Menu label="Local edits only" align="left" className="btn border-indigo-500/50! text-indigo-300!">{() => <div className="w-80 text-xs text-indigo-200">
      {account} can't push to {repo.name}, so HQ works on it locally: finished tickets get Merge into {repo.default_branch}, which merges them into your local checkout. Nothing is pushed and no PRs are opened.</div>}</Menu>}
    {repo && <button className="btn" onClick={sync} disabled={!!busy}>Sync</button>}
    {repo && (repo.clearing_at || busy === 'clear'
      ? <span className="max-w-52 truncate text-rose-300" role="status" title="Each agent that was mid-work writes a handoff note (up to 3 minutes); then the board is archived and deleted.">
        Clearing…{noting ? ` ${noting} note${noting === 1 ? '' : 's'} to go` : ''}</span>
      : <button className="btn" onClick={() => void clear()} disabled={!!busy} title={`Clear ${repo.name}: archive and delete its board, and start fresh`}>Clear…</button>)}
    {making && <NewProjectDialog onClose={() => setMaking(false)} onMade={(id) => { setMaking(false); onRepo(id) }} />}
    {repo && hostsFor === repo.id && <DownloadsDialog repo={repo} onClose={() => setHostsFor(null)} />}
    {ghOpen && <GithubAccountDialog state={all} onClose={() => setGhOpen(false)} />}
    <div className="relative">{busy === 'pick' || busy === 'add' || busy === 'remove'
      ? <button className="btn" disabled>{busy === 'pick' ? 'Choose a folder…' : busy === 'add' ? 'Adding…' : 'Removing…'}</button>
      : <Menu label="+ Project" align="left" title="Start a new project, add a repo you already have, or take this one off HQ's list">{(close) => <div className="flex w-64 flex-col gap-1 text-xs">
        <button className="btn text-left" disabled={!!busy} onClick={() => { close(); setMaking(true) }}>
          New project…<div className="text-zinc-500">A new folder and repo, on this Mac or on GitHub too</div></button>
        <button className="btn text-left" disabled={!!busy} onClick={() => { close(); addRepo() }}>
          Add repo…<div className="text-zinc-500">A folder that's already a git repo</div></button>
        <button className="btn break-words text-left" onClick={() => { close(); setGhOpen(true) }}>
          GitHub account…<div className="text-zinc-500">{gh ? `HQ works on GitHub as ${gh.account}` : 'None set: HQ does nothing on GitHub until you choose one'}</div></button>
        {repo && <button className="btn break-words text-left" onClick={() => { close(); setHostsFor(repo.id) }}>
          Downloads for {repo.name}…<div className="text-zinc-500">Hosts its agents may download from, besides the usual package sites</div></button>}
        {repo && <button className="btn break-words text-left text-rose-300!" disabled={!!busy || !!repo.clearing_at} onClick={() => { close(); void remove() }}>
          Remove {repo.name} from HQ…<div className="text-zinc-500">Takes it off this list. Its folder stays as it is</div></button>}</div>}</Menu>}
      {choices && <div className="absolute left-0 top-full z-50 mt-1 flex w-72 flex-col gap-1 rounded-lg border border-zinc-700 bg-zinc-900 p-2 shadow-xl"><div className="text-zinc-400">Several repos in {choices.in.split('/').pop()}. Pick one:</div>
        {choices.repos.map((c) => <button key={c.path} className="btn text-left" title={c.path} onClick={() => choose(c.path)}>{c.name} <span className="text-zinc-500">· {c.github ?? 'local'}</span></button>)}
        <button className="btn" onClick={() => setChoices(null)}>Cancel</button></div>}</div>
  </div>
}
function ParallelLimit({ state }: { state: State }) {
  const [draft, setDraft] = useState<number | null>(null) // shown until the next snapshot carries the saved value
  const cap = draft ?? Number(state.settings.concurrency_cap ?? state.defaults.concurrency_cap ?? 2)
  const busy = busyWords(state, cap) // Bug 437: an engineer interrupted or stopped by the pause isn't busy, and is named after the figure
  const set = (n: number) => { if (!Number.isInteger(n) || n < 1) return; setDraft(n); api('settings', { key: 'concurrency_cap', value: n }).catch((e) => showError(e)) }
  return <div className="flex items-center gap-1.5 text-zinc-400" title="How many engineers may work at the same time">Engineers at once <input type="number" min={1} max={10} className="input w-14! py-0.5! text-xs!" value={cap} onChange={(e) => set(Number(e.target.value))} /><span className="text-zinc-600" title={busy.tip}>{busy.text}</span></div>
}
/** Bug 76: how many builds and full test runs go at once on this computer, engineers' own and HQ's together. The rest wait their turn, and their boxes say so. */
function TestLimit({ state }: { state: State }) {
  const [draft, setDraft] = useState<number | null>(null) // shown until the next snapshot carries the saved value
  const cap = draft ?? Number(state.settings.heavy_at_once ?? state.defaults.heavy_at_once ?? 1)
  const engs = state.agents.filter((a) => a.status !== 'exited' && String(a.activity ?? '').startsWith('Waiting its turn')).length
  const hq = (state.testRuns ?? []).filter((r) => r.state === 'waiting').length, waiting = engs + hq // HQ's own test runs wait in the same line (Bug 106)
  const who = [engs ? `${engs} engineer${engs === 1 ? '' : 's'}` : '', hq ? `${hq === 1 ? 'a test run' : `${hq} test runs`} of HQ's own` : ''].filter(Boolean).join(' and ')
  const set = (n: number) => { if (!Number.isInteger(n) || n < 1) return; setDraft(n); api('settings', { key: 'heavy_at_once', value: n }).catch((e) => showError(e)) }
  const why = 'How many builds and full test runs may run at the same time on this computer. The others wait their turn, so the computer stays usable'
  return <div className="flex items-center gap-1.5 text-zinc-400" title={why}>
    Test runs at once <input type="number" min={1} max={10} aria-label="Test runs at once" className="input w-14! py-0.5! text-xs!" value={cap} onChange={(e) => set(Number(e.target.value))} />
    {waiting > 0 && <span className="text-zinc-600" title={`${who} ${waiting === 1 ? 'is' : 'are'} waiting for a turn`}>{waiting} waiting</span>}</div>
}
/** Bug 106: HQ's own test runs in this project, in the top bar, while they go: what HQ is testing and for how long, or that the run waits its turn. A run with
 *  no ticket (main's own tests as an auto run starts) has no box to say it, and a finished ticket's box may be off screen. */
function TestingNow({ state }: { state: State }) {
  return <>{(state.testRuns ?? []).map((r) => {
    const t = state.tickets.find((x) => x.id === r.ticket_id), base = state.repos.find((x) => x.id === r.repo_id)?.default_branch ?? 'main'
    const text = runWords(r, t?.key ?? null, base).bar, going = r.state === 'running'
    const tip = going ? `${text}, in its sandbox. Engineers' builds and full test runs wait their turn meanwhile.`
      : `${text}: builds and full test runs go a few at a time ("Test runs at once"), and this one is in line.`
    return <span key={r.id} className={`whitespace-nowrap ${going ? 'text-emerald-300' : 'text-sky-300'}`} title={tip}><LiveDot on={going} />{text} · <Elapsed since={r.since} /></span>
  })}</>
}
/** Every agent, including ones with no box on the graph (exited, architects, engineers on cancelled tickets). */
function AgentsMenu({ state, selected, onPick }: { state: State; selected: string | null; onPick: (a: Agent) => void }) {
  const running = state.agents.filter((a) => a.status !== 'exited').length
  return <Menu label={`Agents · ${running} running`} title="Every agent, including stopped ones and ones with no box on the graph">{(close) => <div className="flex max-h-[75vh] w-80 flex-col gap-1 overflow-y-auto">
    {state.claude && (() => { const c = claudeLine(state.claude); return <div className={`break-words px-1 text-[11px] ${c.warn ? 'text-amber-300' : 'text-zinc-500'}`}>{c.text}</div> })()}
    {!state.agents.length && <div className="p-1 text-xs text-zinc-500">No agents yet.</div>}
    {state.agents.map((a) => { const w = waitLine(a, state); return <button key={a.id} onClick={() => { onPick(a); close() }} className={`card w-full p-2! text-left text-xs ${selected === a.id ? 'border-indigo-500/60!' : ''}`}>
      <div className="flex items-center justify-between gap-2"><span className="min-w-0 truncate font-medium" title={a.display_name ?? a.id}>{a.display_name ?? a.id}</span>
        <Pill s={shownStatus(a, state)} label={agentPill(a, state)} /></div>
      <div className="mt-1 text-zinc-500">{a.role} · {a.model_live ?? a.model_alias}{a.in_plan_mode ? ' · plan' : ''}{a.steps_total ? ` · step ${a.steps_done}/${a.steps_total}` : ''}</div>
      {noteLine(a) && <div className="mt-1 break-words text-sky-300">{noteLine(a)}</div>/* as its box says: it writes its handoff note (Bug 287) */}
      {a.status === 'exited' ? (() => { const e = endedLine(a, state); return e && <div className="mt-1 break-words text-zinc-500">{e}</div> })()
        : (() => { const line = menuActivity(a, state), gate = a.status === 'plan_review' ? agentPlanWait(a, state) : null
          // whom its plan waits on: you (amber), or HQ's check (sky), as on its box; nobody once its review has closed (Bug 234)
          const tone = onDialog(a) ? 'text-rose-300' : !gate || gate.closed ? 'text-zinc-400' : gate.hq ? 'text-sky-300' : 'text-amber-300'
          return line && <div className={`mt-1 truncate ${tone}`} title={line}>{line}</div> })()}
      {w && <div className={`mt-1 ${w.held ? 'text-amber-300' : 'text-zinc-400'}`}>{w.text}</div>}
    </button> })}</div>}</Menu>
}
/** What other projects need, beside ⚠ (Bug 63): ⚠ is about this project, and a project stopped elsewhere has to be impossible to miss. Stopped comes from the
 *  project itself, not a notice. Go is the picker's switch, so its stop dialog still protects agents. */
function Elsewhere({ all, repo, needs, onRepo }: { all: State; repo: any | null; needs: Need[]; onRepo: (id: string) => void }) {
  const stopped = all.repos.filter((r) => r.id !== repo?.id && r.auto_stopped_why)
  const others = needs.filter((n) => !('attention' in n.ref && String(all.attention.find((a) => a.id === (n.ref as { attention: string }).attention)?.kind).startsWith('auto_stopped:')))
  if (!stopped.length && !others.length) return null
  const label = stopped.length ? `${stopped.length === 1 ? stopped[0].name : `${stopped.length} projects`} stopped${others.length ? ` +${others.length}` : ''}` : `+${others.length} elsewhere`
  const row = (key: string, text: string, id: string, close: () => void, tone: string) => <div key={key} className="flex items-start gap-2 rounded-md border border-zinc-800 p-2">
    <span className={`min-w-0 grow break-words ${tone}`}>{text}</span><button className="btn-sm shrink-0" title="Go to this project" onClick={() => { close(); onRepo(id) }}>Go</button></div>
  return <Menu label={label} title="What your other projects need" className={`btn ${stopped.length ? 'border-rose-500/50! text-rose-300!' : 'border-amber-500/50! text-amber-300!'}`}>{(close) =>
    <div className="flex max-h-[75vh] w-[440px] max-w-[90vw] flex-col gap-1.5 overflow-y-auto text-xs"><div className="font-semibold text-zinc-400">Other projects</div>
      {stopped.map((r) => row(`stopped:${r.id}`, `${r.name}: auto mode stopped. ${r.auto_stopped_why}`, r.id, close, 'text-rose-300'))}
      {others.map((n) => row(n.key, n.text, n.repoId!, close, 'text-zinc-300'))}</div>}</Menu>
}
/** Everything that needs the user: open plan reviews, finished tickets waiting for their merge (shown until they're merged, so
 *  nothing to tick away), then every attention item. Show pans to the box; a review whose ticket has no box gets its form right here.
 *  `count` is what the tab title counts for this project (Bug 63), so plain information in the list doesn't light it up. */
function Bell({ state, board, count: alerts }: { state: State; board: Board; count: number }) {
  const b = useBoard()
  const reviews = state.reviews.filter((r) => r.status === 'open' && !hqAnswersPlan(state, r) && !clearingPlan(state, r)) // on auto: HQ's to answer; during a Clear: nobody's
    .sort((x, y) => (y.opened_at ?? 0) - (x.opened_at ?? 0))
  const base = (t: any) => { const f = state.features.find((x) => x.id === t.feature_id); return { cancelled: f?.status === 'cancelled', branch: state.repos.find((r) => r.id === f?.repo_id)?.default_branch ?? 'main' } }
  // whose merge it is: not on auto (HQ's), nor during a Clear (HQ refuses it, Bug 311): the box's rule (backend mover.ts)
  const merges = state.tickets.flatMap((t) => { const f = base(t), acts = f.cancelled || (b.repo && nextMover(b.repo, t) !== 'user') ? [] : mergeActs(t, f.branch, liveEngineer(t, state));
    return acts.length ? [{ t, acts }] : [] })
  const repo = b.repo, turn = repo ? yourTurn(state, repo.id) : { asks: [], start: [] } // Bug 43, on the project's TPM since Bug 52
  // Bug 195: a paused role with no notice here that carries its Resume (the notice is another project's: a pause is for every project; or the role
  // was paused in the settings): its own row, so the way out is always in this menu, as each stopped box says
  const pausedHere = (state.settings.paused_roles ?? [] as string[]).filter((r: string) => !state.attention.some((a) => pausedBy(a, state) === r))
  const count = alerts + pausedHere.length
  const n = turn.asks.length + (turn.start.length ? 1 : 0) + uncountedQuestions(state, turn).length + reviews.length + merges.length + state.attention.length + pausedHere.length
  const good = n > 0 && state.attention.filter((a) => goodNews(a.kind)).length === n // only good news: green, not red
  const showT = (close: () => void) => <button className="btn-sm shrink-0" onClick={() => { b.focus('tpm'); close() }}>Show</button>
  /** Where a notice's Show goes: this project's finished run has its summary, a test command engineers can't run the box it's written in (Bug 107), anything else its box. */
  const showAtt = (a: any, close: () => void) => {
    if (repo && a.kind === `auto_finished:${repo.id}`) return () => { openSummary(repo.id); close() }
    if (repo && (a.kind === `test_cmd_refused:${repo.id}` || a.kind === `test_cmd_unasked:${repo.id}` || a.kind === `repo_teststeps:${repo.id}`
      || a.kind === `repo_teststeps_ok:${repo.id}`
      || a.kind === `repo_teststeps_ask:${repo.id}`)) return () => { openAuto(repo.id); close() }
    if (repo && a.kind === `repo_testsetup_ask:${repo.id}`) return () => { window.dispatchEvent(new Event(OPEN_PREVIEW)); close() } // Bug 508: in the preview pane
    const node = board.attNode(a); return node ? () => { b.focus(node, 'attention'); close() } : null
  }
  const tone = good ? 'border-emerald-500/50! text-emerald-300!' : count ? 'border-rose-500/50! text-rose-300!' : ''
  return <Menu label={good ? `✓ ${n}` : count ? `⚠ ${count}` : n ? `ℹ ${n}` : '⚠ 0'} title="Plan reviews and things that need you" className={`btn ${tone}`}>{(close) => <div className="flex max-h-[75vh] w-[440px] max-w-[90vw] flex-col gap-2 overflow-y-auto text-xs">
    <AlertsLine />
    {!n && <div className="p-1 text-zinc-500">Nothing needs you right now.</div>}
    {repo && !repo.auto_mode && (turn.asks.length > 0 || turn.start.length > 0 || reviews.length > 0 || merges.length > 0) && <div className="flex justify-end"><DoRestBtn repoId={repo.id} /></div>}
    {turnOn(turn) && <div className="font-semibold text-zinc-400">Your turn</div>}
    {turnOn(turn) && <div className="flex flex-col gap-1.5 rounded-md border border-amber-500/40 p-2">
      {turn.asks.map((a) => <div key={a.id} className="flex flex-col gap-1">
        <div className="flex items-start gap-2"><span className="min-w-0 grow break-words text-amber-200">The TPM asked: {a.question}</span>{showT(close)}</div>
        {a.choices.length > 0 && <div className="flex flex-wrap gap-1">
          {a.choices.map((c) => <ActBtn key={c} primary label={c} busyLabel="Sending…" run={() => answerAsk(a.id, c)} />)}</div>}</div>)}
      {(turn.questions ?? []).map((x) => <div key={x.id} className="flex items-start gap-2"><span className="min-w-0 grow break-words text-amber-200">{turnQuestionText(x)}</span>
        {board.has(`t:${x.ticketId}`) && <button className="btn-sm shrink-0" onClick={() => { b.focus(`t:${x.ticketId}`, 'question'); close() }}>Show</button>}</div>)}
      {turn.start.length > 0 && <div className="flex items-center gap-2">
        <span className="min-w-0 grow break-words text-amber-200">{keysText(turn.start)} {turn.start.length > 1 ? 'are' : 'is'} ready to start</span>
        <ActBtn primary label="Start" busyLabel="Starting…" run={() => api(`repos/${repo.id}/start-ready`, {})} />{showT(close)}</div>}
    </div>}
    {pausedHere.map((role: string) => <div key={role} className="flex items-start gap-2 rounded-md border border-rose-500/40 p-2">
      <span className="min-w-0 grow break-words text-rose-200">{roleWord(role)} are paused, in every project: HQ stopped the ones at work and holds their messages.</span>
      <ResumeRoleAct role={role} /></div>)}
    {reviews.length > 0 && <div className="font-semibold text-zinc-400">Plan reviews</div>}
    {reviews.map((r) => {
      const t = state.tickets.find((x) => x.id === r.ticket_id), eng = state.agents.find((a) => a.id === r.agent_id)
      const label = `Plan R-${r.round} · ${t?.key ?? r.ticket_id}${eng ? ` · ${eng.display_name ?? eng.id}` : ''}`, node = `t:${r.ticket_id}`
      return board.has(node) ? <div key={r.id} className="flex items-center gap-2 rounded-md border border-zinc-800 p-2"><span className="min-w-0 grow truncate text-amber-300" title={label}>{label}</span><button className="btn-sm" onClick={() => { b.focus(node, 'review'); close() }}>Show</button></div>
        : <ReviewPanel key={r.id} r={r} label={label} />
    })}
    {merges.length > 0 && <div className="font-semibold text-zinc-400">Waiting for you to merge</div>}
    {merges.map(({ t, acts }) => { const node = `t:${t.id}`; return <div key={t.id} className="flex items-center gap-2 rounded-md border border-zinc-800 p-2"><span className="min-w-0 grow truncate text-indigo-300" title={`${t.key}: ${t.title}`}>{t.key} · {t.title}</span>
      {acts.map((a, i) => <MergeAct key={i} a={a} t={t} />)}{board.has(node) && <button className="btn-sm" onClick={() => { b.focus(node); close() }}>Show</button>}</div> })}
    {state.attention.length > 0 && <div className="font-semibold text-zinc-400">Attention</div>}
    <AttentionList items={state.attention} show={(a) => showAtt(a, close)} s={state} />
  </div>}</Menu>
}
function TicketInfo({ t, state }: { t: any | null; state: State }) {
  if (!t) return <div className="p-4 text-sm text-zinc-500">Click a ticket box to see its details here.</div>
  const f = state.features.find((x) => x.id === t.feature_id), deps = jsonList(t.deps), files = jsonList(t.expected_files), ask = ticketQuestion(state, t)
  const repo = state.repos.find((r) => r.id === f?.repo_id), park = parkWords(t, repo), clearing = !!repo?.clearing_at
  // HQ refuses Try again during a Clear (Bug 335) and with auto mode off (Bug 364), so the tab doesn't offer it then, as the box doesn't
  const retry = !!repo && autoRetries(repo), gap = freshGap(t, state) // Bug 476: as its box's pill says
  // break-words: a long run with no spaces (a path in a stack trace) wraps instead of making the tab scroll sideways (Bug 144)
  return <div className="h-full overflow-y-auto break-words pr-1 text-xs">
    <div className="flex items-center gap-2"><span className="font-semibold">{t.key}</span><span className="text-zinc-500">{t.size}</span>
      <Pill s={ticketTone(t, liveEngineer(t, state), gap)} label={ticketLabel(t, state.reviews.some((r) => r.ticket_id === t.id && r.status === 'open' && hqAnswersPlan(state, r)),
        clearingPlan(state, { ticket_id: t.id }), !!repo && nextMover(repo, t) === 'user' && fixBack(t, checkOf(t)), liveEngineer(t, state), gap)} /></div>
    <div className="mt-1 text-sm text-zinc-200">{t.title}</div>
    {/* Bug 349: why auto mode parked it and what comes next, as its box says; Try again here too while auto mode can take it (Bug 364), as on its box */}
    {park && <div className="mt-2 rounded-md border border-rose-900 p-2">
      <div className="font-semibold text-rose-300">Parked by auto mode</div><div className="mt-0.5 text-rose-200">{park.why}</div>
      {clearing ? <div className="mt-1 text-zinc-400">The project is being cleared: nothing starts until that's done.</div> : <>
        <div className="mt-1 text-zinc-400">{park.next}</div>
        {retry && <div className="mt-1.5"><ActBtn primary label="Try again" busyLabel="Trying…" title="Auto mode gives this ticket another go"
          run={() => api(`tickets/${t.id}/auto-retry`, {})} /></div>}</>}</div>}
    <dl className="mt-2 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 text-zinc-400">
      {ask && <><dt>Question</dt><dd className="break-words text-amber-200">asked {askedWho(ask, state.agents)}: {ask.body}</dd></>}
      <dt>Feature</dt><dd className="text-zinc-300">{f?.title ?? '—'}</dd>
      <dt>Depends on</dt><dd className="text-zinc-300">{deps.join(', ') || '—'}</dd>
      <dt>Expected files</dt><dd className="break-all font-mono text-zinc-300">{files.join(', ') || '—'}</dd>
      <dt>Branch</dt><dd className="select-all break-all font-mono text-zinc-300">{t.branch ?? '—'}</dd>
      <dt>Protected files</dt><dd><ProtectedRow t={t} /></dd>
      {t.pr_url && <><dt>PR</dt><dd><a className="text-indigo-300 underline" href={t.pr_url} target="_blank" rel="noreferrer">{t.pr_number ? `#${t.pr_number}` : 'open'} ↗</a></dd></>}
    </dl>
    {t.status === 'merged' && <MergeTests key={`${t.id}:${t.merge_test}`} t={t} />}
    <HqTests t={t} />
    <Criteria t={t} />
    <Readers t={t} state={state} />
    <div className="mt-3 font-semibold text-zinc-400">Spec</div>
    <div className="mt-1 text-[11px] text-zinc-300"><Md text={t.spec || '—'} /></div>{/* Bug 304: specs are markdown (HQ's own too) */}
    <HandoffNote scope={`resume:ticket:${t.id}`} stamp={`${t.parked_at}:${t.assignee_agent_id}`} />
  </div>
}
/** Bug 487: the kinds of protected file the user allowed this ticket to change (HQ refuses to push or merge any other), each with Take back, and Allow for
 *  the rest, folded away: a ticket whose job is a CI workflow or a CLAUDE.md gets its leave here before its engineer starts. */
function ProtectedRow({ t }: { t: any }) {
  const ok = allowedKinds(t.edit_overrides), open = t.status !== 'merged' && t.status !== 'cancelled', rest = PROTECTED.filter((k) => !ok.has(k.allowAs))
  return <div className="flex flex-col items-start gap-1">
    {PROTECTED.filter((k) => ok.has(k.allowAs)).map((k) => <div key={k.allowAs} className="flex flex-wrap items-center gap-1.5">
      <span className="min-w-0 break-words text-amber-200">{k.name}: allowed</span>
      {open && <ActBtn label="Take back" busyLabel="Taking back…" run={() => api(`tickets/${t.id}/protected`, { kind: k.allowAs, allow: false })}
        title={`HQ refuses to push or merge ${t.key} again while its branch changes them; engineers started from now on can't write them`} />}</div>)}
    {!ok.size && <span className="text-zinc-300">none allowed</span>}
    {open && rest.length > 0 && <details><summary className="cursor-pointer text-zinc-500">Allow some for {t.key}…</summary>
      <div className="mt-1 flex flex-col items-start gap-1">{rest.map((k) => <ProtectedAllow key={k.allowAs} t={t} k={k} label={`Allow ${k.name}`} />)}</div></details>}
  </div>
}
const TONE = { ok: 'text-emerald-300', look: 'text-amber-300', none: 'text-zinc-500' } as const
/** Bug 373: every "Have HQ test this" of the ticket that HQ still has, newest first, each a line that opens its results: what it found, whether it went to the
 *  engineer, and what the engineer did about it. Here whatever the ticket's status is: its box has the button only while it's finished and unmerged, so a
 *  ticket sent back to its engineer, or merged, had nowhere to read why. Nothing for a ticket HQ never tested this way. */
function HqTests({ t }: { t: any }) {
  const all = checksOf(t); if (!all.length) return null
  return <><div className="mt-3 font-semibold text-zinc-400">HQ's tests of it</div>
    <div className="mt-1 space-y-1">{all.map((c, i) => <details key={c.id} className="rounded-md border border-zinc-800 px-2 py-1">
      <summary className="cursor-pointer break-words"><CheckLine c={c} n={roundOf(t, c)} /></summary>
      <div className="mt-1 flex flex-col gap-2 pb-1"><CheckResults t={t} c={c} old={i === 0 && outOfDate(t, c)} head={false} /></div></details>)}</div></>
}
/** A ticket's acceptance criteria, each with the test its engineer named for it at open_pr and how that test did in HQ's own run, then what git flagged about
 *  the finished work (deleted tests, files outside the plan). Nothing for a ticket with neither. */
function Criteria({ t }: { t: any }) {
  const list = criteriaOf(t), p = proofOf(t), flags = p ? flagLines(p.flags) : []
  if (!list.length && !flags.length) return null
  return <>
    {list.length > 0 && <><div className="mt-3 font-semibold text-zinc-400">Acceptance criteria</div>
      {byKind(list).map((g) => <div key={g.kind} className="mt-1"><div className="text-zinc-500">{KIND_HEADING[g.kind]}</div>
      <ul className="mt-0.5 space-y-1.5">{g.list.map((c) => { const named = p?.tests.filter((e) => e.criterion === c.id) ?? []
        return <li key={c.id}><div className="break-words text-zinc-300"><span className="font-semibold">{c.id}</span> · {c.text}</div>
          {(named.length ? named : [undefined]).map((e, i) => { const w = proofWords(e); return <div key={i} className={`break-words ${TONE[w.tone]}`}>{w.text}</div> })}</li> })}</ul></div>)}</>}
    {flags.length > 0 && <><div className="mt-3 font-semibold text-zinc-400">Worth a look in its changes</div>
      <ul className="mt-1 space-y-0.5 text-amber-300">{flags.map((l) => <li key={l} className="break-words">{l}</li>)}</ul></>}
  </>
}
/** What auto mode's two fresh readers said about a ticket (checks.ts): its plan against the criteria before it was built, and its changes before it merged.
 *  Nothing for a ticket neither has read. The plan check shown is the one that sent a plan back, if any did, else the newest. */
function Readers({ t, state }: { t: any; state: State }) {
  const plans = state.reviews.filter((r) => r.ticket_id === t.id).map((r) => planCheckOf(r.plan_check)).filter((c) => !!c)
  const plan = planCheckWords(plans.find((c) => c.state === 'sent_back') ?? plans[0] ?? null), diff = diffCheckWords(diffCheckOf(t), t)
  if (!plan && !diff) return null
  const part = (w: NonNullable<typeof plan>, key: string) => <div key={key} className="mt-1"><div className={`break-words ${TONE[w.tone]}`}>{w.text}</div>
    {w.findings.length > 0 && <ul className="mt-0.5 space-y-0.5 text-zinc-300">{w.findings.map((f, i) => <li key={i} className="break-words">
      <span className="font-semibold">{f.about}</span> · {f.problem}</li>)}</ul>}</div>
  return <><div className="mt-3 font-semibold text-zinc-400">A second reader</div>{plan && part(plan, 'plan')}{diff && part(diff, 'diff')}</>
}
/** Bug 126: what HQ ran on a merged ticket before it merged, and how it ended, with the run's output a click away (fetched only then: it can be 8,000 characters).
 *  Keyed by the ticket and its record, so another ticket or a new record starts closed. */
function MergeTests({ t }: { t: any }) {
  const m = mergeTestOf(t), words = mergeTestWords(m), [out, setOut] = useState<string | null>(null), [open, setOpen] = useState(false)
  const look = m?.ran === 'pass' ? lookWords(m.look) : null // HQ's look at the app, right after those tests
  const show = () => { setOpen(!open); if (out === null) api<any[]>(`docs?scope=${encodeURIComponent(`ticket:${t.id}`)}`).then((r) =>
    setOut(r.find((d) => d.key === 'merge_test_output')?.text ?? ''), () => setOut('')) }
  return <><div className="mt-3 font-semibold text-zinc-400">Tests before it merged</div>
    {!words ? <div className="mt-1 text-zinc-500">HQ has no record: it merged before HQ kept one.</div>
      : <div className={`mt-1 ${words.passed ? 'text-emerald-300' : 'text-amber-300'}`}>{words.long}</div>}
    {m?.ran === 'pass' && look && <div className={`mt-1 break-words ${TONE[look.tone]}`}>{look.long}</div>}
    {m?.ran === 'pass' && <>
      <div className="mt-1 text-zinc-400">Ran: <span className="select-all break-all font-mono text-zinc-300">{m.test}</span></div>
      <button className="btn-sm mt-1" onClick={show}>{open ? 'Hide output' : 'Show output'}</button>
      {open && <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border border-zinc-800 p-2 text-[11px] text-zinc-300">
        {out === null ? 'Loading…' : out || 'HQ kept no output for this run.'}</pre>}
    </>}</>
}
function AgentPane({ a, ws, feed }: { a: any; ws: WebSocket | null; feed: (id: string, cb: (d: string) => void) => () => void }) {
  const [text, setText] = useState(''); const { state } = useBoard()
  // Bug 161: an exited agent's tab shows why and when it ended, with no Stop and no figure from its last session
  const { who, stop } = agentHeader(a, ctxLimit(state, a.role), endedLine(a, state)), usage = usageParts(a, pauseAt(state.settings, state.defaults))
  // Bug 174: a stopped agent's box says where a message goes (the session that takes its place), or has none when nothing will
  const route = messageRoute(a, state.tickets.find((t) => t.id === a.ticket_id), state.repos.find((r) => r.id === a.repo_id))
  // cleared at once (a second click sends nothing), and put back if HQ refuses it (a stale tab of an agent nothing comes after: 409)
  const send = (how: { reason?: string; urgent?: boolean }) => { const body = text; if (!body.trim()) return; setText('')
    sendHere(() => api(`agents/${a.id}/message`, { body, ...how }), (m) => m.id).catch((x) => { setText((t) => t || body); showError(x) }) }
  // Bug 270: wrap-anywhere: a long name with no spaces (the TPM is "TPM <project>") wraps in the header and the lines under the terminal
  return <div className="flex h-full flex-col gap-2 wrap-anywhere">
    <div className="flex flex-wrap items-center gap-2 text-xs"><span className="min-w-0 font-semibold">{a.display_name ?? a.id}</span>
      <Pill s={shownStatus(a, state)} label={agentPill(a, state)} />
      <span className="grow" /><FreshBtn a={a} label="Fresh start" />{stop && <button className="btn" onClick={() => api(`agents/${a.id}/stop`, {})}>Stop</button>}
      <span className="basis-full text-zinc-500">{who}{usage.map((u) => <span key={u.key}>{'\u00a0· '}{/* a wrap never starts a line with the dot */}
        <span className="cursor-help whitespace-nowrap" title={u.tip}>{u.text}</span></span>)}</span></div>
    <div className="min-h-0 grow overflow-hidden rounded-md border border-zinc-800">{a.status !== 'exited' ? <AgentTerminal agentId={a.id} ws={ws} feed={feed} /> : <div className="p-4 text-zinc-500">Exited.</div>}</div>
    {'none' in route ? <div className="text-xs text-zinc-500">It has stopped, so a message can't reach it. {route.none}</div>
      : <>{'next' in route && <div className="text-xs text-zinc-500">It has stopped: a message here goes to {route.next}, once one starts.</div>}
        {/* the header names the agent and the line above says who gets it, so the hint stays short enough for a narrow panel; Send and Urgent
            go under the box when there's no room beside it */}
        <form className="flex flex-wrap gap-1" onSubmit={(e) => { e.preventDefault(); send({ reason: 'fyi' }) }}>
          <input className="input min-w-0 grow basis-56" placeholder={'next' in route ? 'Message (sent once one starts)' : 'Message (delivered when idle)'}
            value={text} onChange={(e) => setText(e.target.value)} />
          <button className="btn btn-primary">Send</button>
          {/* Urgent interrupts a running turn; a stopped agent has none */}
          {'live' in route && <button type="button" className="btn" onClick={() => send({ urgent: true })}>Urgent</button>}</form></>}
  </div>
}
/** Messages, newest first. "Yours" (the default): what you sent and what agents said to you (the TPM's replies included); "Everything"
 *  adds HQ's notices and the agents' messages to each other. With a feature's box picked, only that feature's. */
function Messages({ state, featureId }: { state: State; featureId: string | null }) {
  const [all, setAll] = useState(false)
  // Bug 579: a team message shows once, as its team row; each teammate's copy of it only in its mark (MsgMark)
  const msgs = useMemo(() => [...state.messages].filter((m) => !m.team_of && (!featureId || m.feature_id === featureId) && (all || m.from_id === 'user' || m.to_id === 'user'))
    .sort((a, b) => b.created_at - a.created_at).slice(0, 80), [state.messages, all, featureId])
  const name = (id: string) => id === 'user' ? 'You' : id === 'hq' ? 'HQ' : (state.agents.find((a) => a.id === id)?.display_name ?? id)
  const what = featureId ? state.features.find((f) => f.id === featureId)?.title : null
  return <div className="flex h-full flex-col gap-2 text-xs">
    <div className="flex flex-wrap items-center gap-1"><button className={`btn ${!all ? 'btn-primary' : ''}`} onClick={() => setAll(false)}>Yours</button>
      <button className={`btn ${all ? 'btn-primary' : ''}`} onClick={() => setAll(true)} title="Also HQ's notices and the agents' messages to each other">Everything</button>
      {what && <span className="min-w-0 text-zinc-500 wrap-anywhere">· {what}</span>}</div>
    {/* Bug 270: a long name with no spaces (the TPM is "TPM <project>") wraps in a message's "from → to" line instead of running out of the panel */}
    <div className="min-h-0 grow overflow-y-auto wrap-anywhere">{!msgs.length && <div className="p-4 text-sm text-zinc-500">No messages yet.</div>}
      {msgs.map((m) => <div key={m.id} className="mb-2"><div className="text-zinc-500">{name(m.from_id)} → {m.to_id ? name(m.to_id) : 'the team'}{all ? ` [${m.reason}]` : ''}
        {' '}<MsgMark m={m} copies={m.delivery_method === 'team' ? state.messages.filter((c) => c.team_of === m.id) : null} name={name} /> · {new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
        <div className="text-zinc-300"><Md text={m.body} /></div></div>)}</div>
  </div>
}
/** Bug 187: a dropped or undelivered message has its own mark, never the delivered "·"; the hover says what each mark means. */
function MsgMark({ m, copies, name }: { m: any; copies: any[] | null; name: (id: string) => string }) {
  const k = copies ? teamMark(copies, name) : deliveryMark(m), tone = k.kind === 'dropped' ? 'text-amber-400' : k.kind === 'failed' ? 'text-rose-400' : ''
  return <span data-mark={k.kind} title={k.title} className={`cursor-help ${tone}`}>{k.text}</span>
}
/** The handoff note the last engineer left for the next one (fresh start), read-only; refetched when the ticket's engineer changes. */
function HandoffNote({ scope, stamp }: { scope: string; stamp: string }) {
  const [note, setNote] = useState<string | null>(null)
  useEffect(() => { let on = true; api<any[]>(`docs?scope=${encodeURIComponent(scope)}`).then((r) => { if (on) setNote(r[0]?.text ?? null) }, () => {}); return () => { on = false } }, [scope, stamp])
  if (!note) return null
  return <><div className="mt-3 font-semibold text-zinc-400">Handoff note <span className="font-normal text-zinc-600">(left at its last fresh start)</span></div>
    <div className="mt-1 text-[11px] text-zinc-300"><Md text={note} /></div></>
}
const CTX_PICKS = [100_000, 150_000, 200_000]
const shareTone = (share: number | null, [over, near, calm]: [string, string, string]) => share !== null && share >= 1 ? over : share !== null && share >= 0.8 ? near : calm
/** Sessions: how full each agent's context is, the limit (a preset, never typed), what happens at it, what follows a Fresh
 *  start, and Fresh start one or all. The label warns when an agent is near or past its limit. */
function Sessions({ state, repo }: { state: State; repo: any | null }) {
  const set = (key: string, value: unknown) => api('settings', { key, value }).catch((e) => showError(e))
  const setting = (key: string, def: unknown) => state.settings[key] ?? state.defaults[key] ?? def
  const pick = Number(setting('context_limit', 150_000)), action = setting('context_action', 'warn'), after = setting('after_fresh_start', 'continue')
  const agents = state.agents.filter((a) => a.status !== 'exited' && (a.role === 'tpm' || a.role === 'engineer'))
    .map((a) => ({ a, share: ctxShare(a, state) })).sort((x, y) => (y.share ?? -1) - (x.share ?? -1))
  const near = agents.filter((x) => (x.share ?? 0) >= 0.8).length, worst = agents[0]?.share ?? null
  const can = agents.filter((x) => !freshBlocker(x.a, state)), names = can.map((x) => x.a.display_name ?? x.a.id)
  const all = async () => {
    if (repo && can.length && await freshConfirm(state, names)) await api(`repos/${repo.id}/fresh-start-all`, {}).catch((e) => showError(e))
  }
  const radio = (key: string, cur: string, opts: [string, string][]) => <div className="flex flex-col gap-1">{opts.map(([v, label]) =>
    <label key={v} className="flex cursor-pointer items-start gap-2 text-zinc-300">
      <input type="radio" className="mt-0.5" checked={cur === v} onChange={() => set(key, v)} /><span>{label}</span></label>)}</div>
  const head = (text: string) => <div className="font-semibold text-zinc-300">{text}</div>
  const labelTone = shareTone(near ? worst : null, ['border-rose-500/50! text-rose-300!', 'border-amber-500/50! text-amber-300!', ''])
  return <Menu label={`Sessions${near ? ` · ${near} near limit` : ''}`} title="How full each agent's memory is, and fresh starts" className={`btn ${labelTone}`}>{(close) =>
    <div className="flex max-h-[75vh] w-[400px] max-w-[90vw] flex-col gap-3 overflow-y-auto text-xs text-zinc-400">
      <div>Agents get slower and sloppier as their memory (context) fills up. A <span className="text-zinc-200">fresh start</span> has one write
        a short handoff note and hand over to a new session with a clean memory.</div>
      <div className="flex flex-col gap-1.5">{head('Limit')}
        <div className="flex flex-wrap gap-1">{CTX_PICKS.map((n) =>
          <button key={n} className={`btn ${pick === n ? 'btn-primary' : ''}`} onClick={() => set('context_limit', n)}>{kTok(n)}</button>)}</div>
        <div className="text-zinc-500">TPM {kTok(pick)} · engineers {kTok(ctxLimit(state, 'engineer') ?? pick)} (set for you: their memory fills with old code and test output)</div></div>
      <div className="flex flex-col gap-1.5">{head('When an agent reaches its limit')}
        {radio('context_action', action, [['warn', 'Warn me (a ⚠ notice; I press Fresh start)'], ['auto', 'Fresh start it automatically, once its current step is done']])}</div>
      <div className="flex flex-col gap-1.5">{head('After I press Fresh start')}
        {radio('after_fresh_start', after, [['continue', 'A new session picks up right away'], ['wait', 'Wait until I press Resume']])}</div>
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2"><span className="font-semibold text-zinc-300">Running in {repo?.name ?? 'this repo'}</span><span className="grow" />
          <button className="btn" disabled={!can.length} onClick={() => { close(); void all() }}
            title={can.length ? 'Fresh start every TPM and engineer here that can have one now' : 'Nothing here can have a fresh start right now'}>Fresh start all</button></div>
        {!agents.length && <div className="text-zinc-500">No TPM or engineer is running here.</div>}
        {agents.map(({ a, share }) => <SessionRow key={a.id} a={a} share={share} limit={ctxLimit(state, a.role)!} />)}</div>
    </div>}</Menu>
}
function SessionRow({ a, share, limit }: { a: Agent; share: number | null; limit: number }) {
  const text = a.fresh_start_at ? 'writing its note…' : a.context_tokens ? `${kTok(a.context_tokens)} / ${kTok(limit)}` : 'not measured yet'
  return <div className="flex flex-col gap-1 rounded-md border border-zinc-800 p-2">
    <div className="flex flex-wrap items-center gap-2"><span className="min-w-0 grow break-words text-zinc-200">{a.display_name ?? a.id}</span>
      <span className={share === null ? 'text-zinc-600' : shareTone(share, ['text-rose-300', 'text-amber-300', 'text-zinc-400'])}>{text}</span>
      <FreshBtn a={a} label="Fresh start" /></div>
    <div className="h-1 overflow-hidden rounded bg-zinc-800">
      <div className={`h-full ${shareTone(share, ['bg-rose-500', 'bg-amber-500', 'bg-zinc-500'])}`} style={{ width: `${Math.min(100, Math.round((share ?? 0) * 100))}%` }} /></div>
  </div>
}
