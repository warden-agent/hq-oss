// Auto mode on screen: the switch in the top bar, the dialog that says what happens the moment it goes on, the banner when it stops,
// waits or finishes, and "Do the rest automatically" at every stop (it opens the same dialog). HQ does the work (backend auto.ts).
import { useEffect, useRef, useState } from 'react'
import { api, askUntilAnswered, errText, type State } from './api'
import { DO_REST, OPEN_AUTO, OPEN_SUMMARY, openAuto, openSummary, undoConfirm, useBusy } from './board'
import { Backdrop, Md } from './ui'
import { ghAccount } from './ghaccount.ts'
import { noAccount } from '../../backend/src/ghwords.ts'
import { yourTurn } from './needs.ts'
import { Findings } from './Findings'
import { stepsAskAt } from './stepsask.ts'

/** Bug 107: the saved test command Claude Code refused in an engineer's session, if HQ has seen that, and the ticket HQ opened to fix it. */
const refusedCmd = (repo: any): { cmd: string; ticket?: string } | null => { try { return repo.test_cmd_refused ? JSON.parse(repo.test_cmd_refused) : null } catch { return null } }
const runsOf = (all: State, repoId: string): any[] => (all.autoRuns ?? []).filter((r) => r.repo_id === repoId)
const latestRun = (all: State, repoId: string): any => runsOf(all, repoId).filter((r) => r.summary).sort((a, b) => b.started_at - a.started_at)[0]
const finishedNotice = (all: State, repoId: string): any => all.attention.find((a) => a.kind === `auto_finished:${repoId}`)
const switchTip = (base: string): string => `Auto mode: HQ starts tickets, approves plans, tests finished tickets on ${base} and merges them, with nobody pressing`
  + ' anything. The computer stays awake during a run, but closing a laptop\'s lid still sleeps it.' // Bug 210: the project's default branch

/** The top-bar switch. Off is instant: engineers finish their ticket and nothing new starts or merges. */
export function AutoSwitch({ repo }: { all: State; repo: any }) {
  const [busy, run] = useBusy()
  const on = !!repo.auto_mode, stopped = !!repo.auto_stopped_why
  const tone = stopped ? 'border-rose-500/60! text-rose-300!' : repo.auto_waiting ? 'border-amber-500/60! text-amber-300!' : on ? 'border-emerald-500/60! text-emerald-300!' : ''
  const label = stopped ? 'Auto stopped' : repo.auto_waiting ? 'Auto waiting' : on ? 'Auto on' : 'Auto off'
  return <button className={`btn whitespace-nowrap ${tone}`} role="switch" aria-checked={on} disabled={busy} title={`${switchTip(repo.default_branch ?? 'main')}${on ? ' Click to turn it off.' : ''}`}
    onClick={() => on ? run(() => api(`repos/${repo.id}/auto`, { on: false })) : openAuto(repo.id)}>{label}</button>
}
/** The summary and Undo once the banner has gone. Not while a run goes: undoing would pull main out from under it. */
export function LastRunBtn({ all, repo }: { all: State; repo: any }) {
  const last = latestRun(all, repo.id)
  if (!last || last.status === 'undone' || finishedNotice(all, repo.id) || runsOf(all, repo.id).some((r) => r.status === 'running')) return null
  return <button className="btn whitespace-nowrap" title="What auto mode did in its last run. You can undo it from there." onClick={() => openSummary(repo.id)}>Last run</button>
}
export function DoRestBtn({ repoId }: { repoId?: string }) {
  if (!repoId) return null
  return <button className="btn-sm nopan" title="Turn on auto mode: HQ carries on from here by itself" onClick={() => openAuto(repoId)}>{DO_REST}</button>
}

/** What goes on the moment auto mode does: the user sees it before it happens, because finished tickets merge. */
function autoPreview(all: State, repoId: string): string[] {
  const features = all.features.filter((f) => f.repo_id === repoId && f.status !== 'cancelled').map((f) => f.id)
  const tickets = all.tickets.filter((t) => features.includes(t.feature_id)), ids = tickets.map((t) => t.id)
  const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
  const plans = all.reviews.filter((r) => r.status === 'open' && ids.includes(r.ticket_id)).length
  const ready = yourTurn(all, repoId).start.length, done = tickets.filter((t) => t.status === 'pr_ready' || t.status === 'pr_open').length
  const base = all.repos.find((r) => r.id === repoId)?.default_branch ?? 'main'
  return [plans ? `${count(plans, 'plan')} approved` : '', ready ? `${count(ready, 'ticket')} started` : '',
    done ? `${count(done, 'finished ticket')} tested on ${base} and merged` : ''].filter(Boolean)
}
/** Bug 499: a command of the test steps HQ runs only once the user OKs it, and why. */
type Ask = { dir: string; what: 'install' | 'test'; cmd: string; why: string }
type StepsView = { steps: { parts: { dir: string; install?: string; test: string; engineers: boolean }[]; left_out: { path: string; why: string }[]; notes: string } | null
  by: string | null; checked: { sha: string; at: number } | null; working: boolean; state: string | null; note: string | null; saves: number; asks?: Ask[]; held?: Ask[] }
type StepsAct = 'dismiss' | 'ok' | 'no'
/** Bug 499: the commands that wait for the user's OK, a line each: where, what, the command whole, and why HQ asks. */
const Asks = ({ asks }: { asks: Ask[] }) => <ul className="flex flex-col gap-0.5">{asks.map((a) => <li key={`${a.dir} ${a.what} ${a.cmd}`} className="break-words">
  <span className="text-zinc-100">{a.dir === '.' ? 'top folder' : `${a.dir}/`}</span> {a.what === 'install' ? 'install (internet on)' : 'test command'}{' '}
  <span className="break-words font-mono text-zinc-200">{a.cmd}</span><span className="text-zinc-400"> · {a.why}</span></li>)}</ul>
const when = (at: number): string => new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
/** Bug 411: the project's test steps in the Auto box: the helper at work, the steps it worked out (a folder a line, what is left out and why), or why it
 *  couldn't. `own`: the field holds a command of the user's, which is what HQ runs then. */
function TestSteps({ ts, repo, own, doing, ask, askAt }: { ts: StepsView | undefined; repo: any; own: boolean; doing: Doing
  ask: (action?: StepsAct, cmds?: string[]) => Promise<void>; askAt: ReturnType<typeof stepsAskAt> }) {
  if (!ts) return null
  const busy = doing !== null
  const box = (tone: string, body: React.ReactNode) => <div className={`flex flex-col gap-1 break-words rounded-md border p-2 ${tone}`}>{body}</div>
  const row = (body: React.ReactNode) => <div className="flex flex-wrap items-center gap-x-2 gap-y-1">{body}</div>
  const stop = <button type="button" className="btn-sm" disabled={busy} onClick={() => void ask('dismiss')}>{doing === 'stop' ? 'Stopping…' : 'Stop Claude'}</button>
  // Bug 499: Claude's last save holds commands HQ doesn't run by itself: nothing of it runs until the user OKs them (or says no, and Claude tries again)
  const asks = ts.asks ?? []
  if (ts.working && ts.state === 'asking' && asks.length) return box('border-amber-500/40 bg-amber-950/30 text-amber-200', <>
    <span>Claude worked out test steps for {repo.name}. HQ runs {asks.length === 1 ? 'this' : 'these'} only once you OK {asks.length === 1 ? 'it' : 'them'}:</span>
    <Asks asks={asks} />
    {row(<><span className="min-w-0 grow text-amber-300/80">With your OK HQ checks the steps in its sandbox; with a No, Claude tries other steps.</span>
      <button type="button" className="btn-sm" disabled={busy} title="HQ runs them in its sandbox. An install runs with the internet on."
        onClick={() => void ask('ok', asks.map((a) => a.cmd))}>{doing === 'ok' ? 'Starting…' : 'OK, run them'}</button>
      <button type="button" className="btn-sm" disabled={busy} onClick={() => void ask('no', asks.map((a) => a.cmd))}>{doing === 'no' ? 'Sending…' : 'No'}</button>
      {stop}</>)}</>)
  if (ts.working) return box('border-amber-500/40 bg-amber-950/30 text-amber-200', row(<><span className="min-w-0 grow">{ts.state === 'checking'
    ? `HQ is running Claude's test steps for ${repo.name} in its sandbox (save ${ts.saves} of 4).` : `Claude is working out how to test ${repo.name} (once, a few minutes).`}</span>
    {stop}</>))
  const again = <button type="button" className="btn-sm" disabled={busy} onClick={() => void ask()}
    title="A one-off Claude Code session works the test steps out afresh. HQ checks them in its sandbox before using them.">
    {doing === 'ask' ? 'Starting…' : ts.steps ? 'Work it out again' : 'Ask Claude again'}</button>
  const failed = (ts.state === 'cant' || ts.state === 'failed') && box('border-amber-500/40 bg-amber-950/30 text-amber-200', row(<><span className="min-w-0 grow">
    {ts.state === 'cant' ? `Claude couldn't work out test steps HQ can run: ${ts.note}` : `Claude didn't finish the test steps: ${ts.note}`}
    {ts.steps ? ' HQ keeps the steps below.' : ' HQ tests with what its own rules find.'}</span>{askAt === 'ended' && again}</>))
  if (!ts.steps) return failed || null
  const s = ts.steps
  return <>{failed}{box('border-zinc-700 bg-zinc-950/40 text-zinc-300', <>
    {row(<><span className="min-w-0 grow text-zinc-400">{own ? 'With a command of your own HQ runs that, after these installs.' : 'HQ tests it with these steps.'}{' '}
      Worked out by Claude{ts.checked ? `, checked in HQ's sandbox ${when(ts.checked.at)}` : ''}.</span>{askAt === 'steps' && again}</>)}
    <ul className="flex flex-col gap-0.5">{s.parts.map((p) => <li key={`${p.dir} ${p.test}`}><span className="text-zinc-100">{p.dir === '.' ? 'top folder' : `${p.dir}/`}</span>{' '}
      <span className="font-mono text-zinc-300">{p.test}</span>{p.install ? <span className="text-zinc-500"> · installs with <span className="font-mono">{p.install}</span></span> : null}
      {!p.engineers && <span className="text-zinc-500"> · HQ runs this one itself: an engineer's session can't</span>}</li>)}</ul>
    {s.left_out.length > 0 && <ul className="flex flex-col gap-0.5 text-amber-300/80">{s.left_out.map((l) => <li key={l.path}>Not run: {l.path} · {l.why}</li>)}</ul>}
    {s.notes && <div className="text-zinc-500">{s.notes}</div>}
    {(ts.held ?? []).length > 0 && <div role="note" className="flex flex-col gap-1 rounded-md border border-amber-500/40 bg-amber-950/30 p-2 text-amber-200">
      <span>HQ doesn't test with these steps until you OK {ts.held!.length === 1 ? 'this' : 'these'}:</span><Asks asks={ts.held!} />
      {row(<><span className="min-w-0 grow" /><button type="button" className="btn-sm" disabled={busy} title="HQ runs them in its sandbox. An install runs with the internet on."
        onClick={() => void ask('ok', ts.held!.map((a) => a.cmd))}>{doing === 'ok' ? 'Saving…' : 'OK them'}</button></>)}</div>}</>)}</>
}
/** Bug 475: what the Auto box is sending, so only the button pressed says so (the rest are just dimmed): the main button's save, "Save command only",
 *  an ask to Claude for the test steps, or Stop Claude; Bug 499: the user's OK or No to test steps' commands. */
type Doing = 'save' | 'only' | 'ask' | 'stop' | 'ok' | 'no' | null
/** Turning auto mode on: what happens right now, and how HQ will test. */
export function AutoDialog({ all }: { all: State }) {
  const [repoId, setRepoId] = useState<string | null>(null)
  const [check, setCheck] = useState<{ custom: string | null; found: string | null; sandbox: string | null; not_run?: string[]; asks?: boolean
    stop?: string | null; no_tool?: string | null; odd?: number } | null>(null)
  const [cmd, setCmd] = useState(''), [doing, setDoing] = useState<Doing>(null), [err, setErr] = useState(''), [away, setAway] = useState(false)
  const repo = all.repos.find((r) => r.id === repoId), [uiTest, setUiTest] = useState<boolean | null>(null) // null: as the project has it
  const testing = uiTest ?? repo?.ui_test !== 'off', busy = doing !== null
  const filled = useRef(false) // the box's command came from HQ's first answer since it opened: a later answer leaves the field alone (it may have been cleared)
  const close = () => { setRepoId(null); setCheck(null); setErr(''); setAway(false); filled.current = false }
  useEffect(() => {
    const open = (e: Event) => { setRepoId((e as CustomEvent<string>).detail); setCmd(''); setCheck(null); setErr(''); setAway(false); setUiTest(null); filled.current = false }
    window.addEventListener(OPEN_AUTO, open); return () => window.removeEventListener(OPEN_AUTO, open)
  }, [])
  // Bug 464: HQ's answer changes when a test steps helper starts or ends (a stopped one's folders count as looked at, so the note's "the first time HQ tests
  // this project" no longer holds; saved steps change what HQ runs), so the box asks again then, without being closed
  const helperOn = !!(all.previews ?? []).find((x: any) => x.id === repoId)?.test_steps?.working
  // Bug 64: HQ may be restarting as the box opens. Closing the box stops the asking, so a late answer can't land on the next open. What was typed meanwhile stays.
  useEffect(() => repoId ? askUntilAnswered(`repos/${repoId}/auto-check`, { away: setAway, refused: (e) => setErr(errText(e)), answer: (c) => {
    setCheck(c); if (!filled.current) { filled.current = true; setCmd((t) => t || (c.custom ?? '')) }
  } }) : undefined, [repoId, helperOn])
  if (!repo) return null
  const now = autoPreview(all, repo.id), noTests = !!check && !check.found && !cmd.trim(), refused = !repo.auto_mode ? check?.sandbox : null
  const bad = refusedCmd(repo), cantRun = !!cmd.trim() && bad?.cmd === cmd.trim() // while the box holds that command: typing another one takes the line away
  // Bug 411: the tests the command HQ found runs nothing of (a backend/ beside the frontend/ its rules stopped at). Only while the box is empty: HQ can't
  // tell what the user's own command runs. A found command too long for the box is shown whole under it
  const skipped = check && !cmd.trim() ? check.not_run ?? [] : [], long = !cmd.trim() && (check?.found?.length ?? 0) > 44
  // Bug 403: the project's own tool (pnpm, Yarn, Bun) isn't installed, so HQ's first test would stop: said before auto goes on. A command of the user's own
  // doesn't need it to run the tests, but the packages still install with it
  const noTool = check ? (cmd.trim() ? check.stop : check.stop ?? check.no_tool) ?? null : null
  // The project's test steps (a helper worked them out, HQ checked them) and the helper at work on them, live from the page's state
  const ts: StepsView | undefined = (all.previews ?? []).find((x: any) => x.id === repo.id)?.test_steps, shown = !!ts?.steps && !cmd.trim()
  // Bug 440: one ask to Claude in the box, never two. Bug 502: none for a folder left out for its name alone (its steps couldn't name it either)
  const askAt = stepsAskAt(ts, skipped.length - (skipped.length ? check?.odd ?? 0 : 0))
  const askSteps = async (action?: StepsAct, cmds?: string[]) => {
    setDoing(action === 'dismiss' ? 'stop' : action ?? 'ask'); setErr('')
    try { await api(`repos/${repo.id}/test-steps`, action ? { action, ...(cmds ? { cmds } : {}) } : {}) } catch (e) { setErr(errText(e as Error)) } finally { setDoing(null) }
  }
  const go = async () => {
    setDoing('save'); setErr('')
    try {
      if (check && cmd.trim() !== (check.custom ?? '')) await api(`repos/${repo.id}/test-cmd`, { cmd })
      if (testing !== (repo.ui_test !== 'off')) await api(`repos/${repo.id}/ui-test`, { on: testing })
      await api(`repos/${repo.id}/auto`, { on: true }); close()
    } catch (e) { setErr(errText(e as Error)) } finally { setDoing(null) }
  }
  // Bug 411: HQ's check tells the user to set a test command that runs the folder it skipped, and this box was the only place to type one, with one button:
  // Turn on auto. With auto off, the command can now be saved by itself
  const changed = !!check && cmd.trim() !== (check.custom ?? '')
  const saveOnly = async () => {
    setDoing('only'); setErr('')
    try { await api(`repos/${repo.id}/test-cmd`, { cmd }); close() } catch (e) { setErr(errText(e as Error)) } finally { setDoing(null) }
  }
  return <Backdrop onClose={close} canClose={!busy}>
    <form role="dialog" aria-modal="true" aria-label="Turn on auto mode" onSubmit={(e) => { e.preventDefault(); void go() }}
      className="flex max-h-[90vh] w-[480px] max-w-full flex-col gap-3 overflow-y-auto rounded-lg border border-zinc-700 bg-zinc-900 p-4 text-xs text-zinc-400 shadow-xl">
      <div className="break-words text-sm font-medium text-zinc-100">{repo.auto_mode ? `How HQ tests ${repo.name}` : `Turn on auto mode for ${repo.name}?`}</div>
      {!repo.auto_mode && <div className="text-zinc-300">HQ carries on by itself: it starts tickets, approves plans,
        tests each finished ticket on {repo.default_branch} and merges it. The TPM makes product choices for you and lists them at the end. It only asks about things that are hard to undo.</div>}
      {refused && <div role="alert" className="break-words rounded-md border border-amber-500/40 bg-amber-950/30 p-2 text-amber-200">{refused}</div>}
      {now.length > 0 && !refused && <div className="flex flex-col gap-1 rounded-md border border-amber-500/30 bg-amber-950/30 p-2"><div className="text-amber-200">Right away:</div>
        <ul className="ml-4 list-disc break-words text-zinc-300">{now.map((x) => <li key={x}>{x}</li>)}</ul></div>}
      <label className="flex flex-col gap-1">Test command
        <input className="input" value={cmd} onChange={(e) => setCmd(e.target.value)} placeholder={check ? check.found ?? 'No tests found' : 'Looking…'} aria-label="Test command" /></label>
      {long && !shown && <div className="break-words text-zinc-500">HQ runs: <span className="font-mono text-zinc-400">{check!.found}</span></div>}
      {noTool && <div role="note" className="break-words rounded-md border border-amber-500/40 bg-amber-950/30 p-2 text-amber-200">
        {repo.auto_mode ? 'Auto mode stops at its next test' : 'Auto mode would stop at its first test'}: {noTool}</div>}
      <TestSteps ts={ts} repo={repo} own={!!cmd.trim()} doing={doing} ask={askSteps} askAt={askAt} />
      {noTests && !skipped.length && !ts?.working && <div className="text-amber-300/80">HQ found no tests here, so it will build but not merge. The TPM can add tests, or write a command above.</div>}
      {skipped.length > 0 && !ts?.working && <div role="note" className="flex flex-wrap items-center gap-x-2 gap-y-1 break-words text-amber-300/80"><span className="min-w-0 grow">
        {ts?.steps ? "HQ's test steps don't run the tests in" : noTests ? "HQ's own rules found no way to run the tests in" : "HQ's own rules don't run the tests in"}{' '}
        {skipped.join(', ')}. {check?.asks ? 'Claude works the test steps out the first time HQ tests this project (once, a few minutes). Or write a command above that runs them.'
          : noTests ? 'So it will build but not merge. Write a command above that runs them.' : 'Write a command above that runs them too.'}</span>
        {askAt === 'note' && <button type="button" className="btn-sm" disabled={busy} onClick={() => void askSteps()}
          title="A one-off Claude Code session reads the project and works out what to install and run in each folder. HQ checks its answer in its sandbox before using it.">
          {doing === 'ask' ? 'Starting…' : 'Work it out now'}</button>}</div>}
      <label className="flex items-start gap-2"><input type="checkbox" className="mt-0.5" checked={testing} onChange={(e) => setUiTest(e.target.checked)}
        aria-label="Test the app in a browser at the end of each run" />
        <span><span className="text-zinc-300">Test the app in a browser at the end of each run.</span> A tester that never sees the code tries about 30 everyday and odd
          things, and the run's summary lists where a person would get stuck. Nothing is changed for you. About $1–2 a run.</span></label>
      {cantRun && <div role="note" className="break-words text-amber-300/80">Claude Code refuses this command in an engineer's session, so engineers can't run the full tests.
        {bad?.ticket ? ` HQ opened ${bad.ticket} to fix it.` : ' With auto mode on, HQ opens a ticket that fixes it.'} Or write
        one that works above: the same line inside a script in the repo (an npm script, for one) does.</div>}
      {repo.kind === 'github' && repo.can_push !== 0 && <div className="break-words">{ghAccount(all) ? `Merges go to ${repo.default_branch} on GitHub as ${ghAccount(all)!.account}.`
        : noAccount('merge on GitHub')}</div>}
      {!refused && <div>Your computer stays awake during a run, but closing a laptop's lid still sleeps it.</div>}
      {away && <div role="status" className="text-amber-300/80">Can't reach HQ. It may be restarting. Trying again…</div>}
      {err && <div role="alert" className="break-words rounded-md border border-rose-500/40 bg-rose-950/30 p-2 text-rose-200">{err}</div>}
      <div className="flex flex-wrap justify-end gap-1.5"><button type="button" className="btn" onClick={close} disabled={busy}>Cancel</button>
        {!repo.auto_mode && changed && <button type="button" className="btn" disabled={busy} onClick={() => void saveOnly()}
          title={cmd.trim() ? 'Saves this as the test command and leaves auto mode off' : "Goes back to the command HQ finds itself, and leaves auto mode off"}>
          {doing === 'only' ? 'Saving…' : 'Save command only'}</button>}
        <button type="submit" className="btn btn-primary" autoFocus disabled={busy || !check || !!refused}>{doing === 'save' ? 'Saving…' : repo.auto_mode ? 'Save' : 'Turn on auto'}</button></div>
    </form>
  </Backdrop>
}

function SummaryDialog({ run, name, onClose, all }: { run: any; name: string; onClose: () => void; all: State }) {
  const [busy, go] = useBusy(), [err, setErr] = useState('') // shown in this box: the page's error strip is behind it
  const [asking, setAsking] = useState(false) // Undo's are-you-sure is up (Bug 341): a click outside leaves the summary alone; Escape closes only the top layer anyway (Bug 407).
  // Undo itself reads "Undoing…" and dims only once the user says yes, like Merge and Try it (Bug 366); useBusy drops a second press meanwhile
  const base = all.repos.find((r) => r.id === run.repo_id)?.default_branch ?? 'main'
  const sure = async () => { setErr(''); setAsking(true); try { return await undoConfirm(name) } finally { setAsking(false) } }
  const undo = () => go(() => api(`auto-runs/${run.id}/undo`, {}).then(onClose, (e: Error) => setErr(errText(e))), sure)
  return <Backdrop onClose={onClose} canClose={!busy && !asking} z="z-[80]">{/* under HQ's dialog: Undo's are-you-sure opens on top */}
    <div role="dialog" aria-modal="true" aria-label={`What auto mode did in ${name}`}
      className="flex max-h-[90vh] w-[560px] max-w-full flex-col gap-3 overflow-y-auto rounded-lg border border-zinc-700 bg-zinc-900 p-4 text-xs text-zinc-300 shadow-xl">
      <div className="break-words text-sm font-medium text-zinc-100">What auto mode did in {name}</div>
      <div className="break-words"><Md text={run.summary ?? ''} /></div>
      <Findings all={all.findings ?? []} repoId={run.repo_id} />
      {err && <div role="alert" className="break-words rounded-md border border-rose-500/40 bg-rose-950/30 p-2 text-rose-200">{err}</div>}
      <div className="flex flex-wrap justify-end gap-1.5">{(run.status === 'finished' || run.status === 'off') && run.start_sha && run.end_sha !== run.start_sha
        && <button className="btn" disabled={busy} title={`Put ${base} back where this run started. The work stays on its branches.`}
          onClick={undo}>{busy ? 'Undoing…' : 'Undo this run'}</button>}
        <button className="btn btn-primary" autoFocus disabled={busy || asking} onClick={onClose}>Close</button></div>
    </div>
  </Backdrop>
}
/** Under the top bar, when auto mode has something to say: stopped (and why), waiting, or finished. */
export function AutoBanner({ all, repo }: { all: State; repo: any }) {
  const [busy, run] = useBusy(), [shownId, setShownId] = useState<string | null>(null)
  const done = finishedNotice(all, repo.id), last = latestRun(all, repo.id), shown = runsOf(all, repo.id).find((r) => r.id === shownId)
  const proposed = repo.test_cmd_proposed ? JSON.parse(repo.test_cmd_proposed) as { now: string; left_out: string; why?: string } : null
  useEffect(() => {
    const open = (e: Event) => { if ((e as CustomEvent<string>).detail === repo.id) setShownId(latestRun(all, repo.id)?.id ?? null) }
    window.addEventListener(OPEN_SUMMARY, open); return () => window.removeEventListener(OPEN_SUMMARY, open)
  })
  /** Read: the alert is done with, here and in the ⚠ menu. Not if a newer run finished behind the dialog: that's still unread. */
  const closeSummary = () => { setShownId(null); if (done && shownId === last?.id) run(() => api(`attention/${done.id}/resolve`, {})) }
  const row = (tone: string, text: string, kids: React.ReactNode) => <div role="status" className={`flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-1 text-xs ${tone}`}>
    <span className="min-w-0 grow break-words">{text}</span><span className="flex flex-wrap gap-1">{kids}</span></div>
  return <>
    {repo.auto_stopped_why && row('border-rose-500/40 bg-rose-950/40 text-rose-200', `Auto mode stopped: ${repo.auto_stopped_why}`, <>
      <button className="btn-sm" disabled={busy} title="HQ looks again, and stops again if the reason is still there" onClick={() => run(() => api(`repos/${repo.id}/auto-resume`, {}))}>Resume</button>
      <button className="btn-sm" disabled={busy} onClick={() => run(() => api(`repos/${repo.id}/auto`, { on: false }))}>Turn off</button></>)}
    {!repo.auto_stopped_why && repo.auto_waiting && row('border-amber-500/40 bg-amber-950/30 text-amber-200', repo.auto_waiting,
      /^No tests/.test(repo.auto_waiting) ? <button className="btn-sm" onClick={() => openAuto(repo.id)}>Add a test command</button>
        : /wait for your OK in the Auto box/.test(repo.auto_waiting) ? <button className="btn-sm" onClick={() => openAuto(repo.id)}>Show them</button> : null)}
    {proposed && row('border-amber-500/40 bg-amber-950/30 text-amber-200', `A repair wants to change the test command to: ${proposed.now}. It leaves out: ${proposed.left_out}`
      + (proposed.why ? `. HQ didn't take it by itself: ${proposed.why}.` : ''), <>
      <button className="btn-sm" disabled={busy} onClick={() => run(() => api(`repos/${repo.id}/test-cmd-answer`, { use: true }))}>Use it</button>
      <button className="btn-sm" disabled={busy} onClick={() => run(() => api(`repos/${repo.id}/test-cmd-answer`, { use: false }))}>Keep the old one</button></>)}
    {done && last && row('border-emerald-500/40 bg-emerald-950/30 text-emerald-200', `Auto mode finished in ${repo.name}.`, <>
      <button className="btn-sm" onClick={() => openSummary(repo.id)}>Read the summary</button>
      <button className="btn-sm" disabled={busy} onClick={() => run(() => api(`attention/${done.id}/resolve`, {}))}>Dismiss</button></>)}
    {shown && <SummaryDialog run={shown} name={repo.name} onClose={closeSummary} all={all} />}
  </>
}
