import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { onAsk, useBusy, type StopAsk } from './board'
import { api, askUntilAnswered, errBody, errText, onError, withError, type ErrMsg } from './api'
import { projectSlug } from '../../backend/src/projectname.ts'
import { clock } from './testruns.ts'
import { mdBlocks, mdInline } from './md.ts'
import { backdropCloses, confirmPressCounts } from './backdrop.ts'
import { useEscape } from './layers.ts'
import { IDN_WORDS, isIdn, ownHosts, REGISTRY_RULE } from '../../backend/src/downloads.ts'
import type { GhAccount } from '../../backend/src/ghwords.ts'
import { ghAccount } from './ghaccount.ts'
import { Boundary } from './Boundary.tsx'

const statusColor: Record<string, string> = { working: 'bg-emerald-500/20 text-emerald-300', idle: 'bg-zinc-700/50 text-zinc-300', plan_review: 'bg-amber-500/20 text-amber-300', blocked: 'bg-rose-500/20 text-rose-300', paused: 'bg-rose-500/20 text-rose-300', launching: 'bg-sky-500/20 text-sky-300', exited: 'bg-zinc-800 text-zinc-500',
  planning: 'bg-sky-500/20 text-sky-300', implementing: 'bg-emerald-500/20 text-emerald-300', awaiting_answer: 'bg-amber-500/20 text-amber-300', pr_ready: 'bg-indigo-500/20 text-indigo-300', pr_open: 'bg-indigo-500/20 text-indigo-300', resolving: 'bg-amber-500/20 text-amber-300', merged: 'bg-emerald-500/30 text-emerald-200' }
export const Pill = ({ s, label, className = '' }: { s: string; label?: string; className?: string }) => <span className={`pill shrink-0 whitespace-nowrap ${statusColor[s] ?? 'bg-zinc-800 text-zinc-300'} ${className}`}>{label ?? s}</span>
/** Bug 106: the dot in front of something going on right now (HQ's own test run). It moves while the run goes and is still while it waits its turn. 6px and a 4px
 *  gap: board.ts DOT. */
export const LiveDot = ({ on }: { on: boolean }) => <span aria-hidden="true"
  className={`mr-1 inline-block size-1.5 rounded-full align-middle ${on ? 'bg-emerald-400 motion-safe:animate-pulse' : 'bg-sky-400'}`} />
/** How long something has been going (0:42), counted here once a second: the state it comes from doesn't change meanwhile. */
export function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t) }, [])
  return <span className="tabular-nums">{clock(now - since)}</span>
}
/** An agent's message as it means it: **bold** and `code` shown as such, "## Heading" lines in bold and ``` fences as code blocks (Bug 256),
 *  not raw markdown. A code block wraps its long lines, so nothing in it is hidden off to the side and the page never scrolls sideways. */
export function Md({ text }: { text: string }) {
  const code = (t: string, key: number) => <code key={key} className="rounded bg-zinc-950/60 px-0.5 text-[0.95em]">{t}</code>
  const inline = (line: string) => mdInline(line).map((p, i) => p.kind === 'bold' ? <strong key={i}>{p.text}</strong>
    : p.kind === 'code' ? p.bold ? <strong key={i}>{code(p.text, i)}</strong> : code(p.text, i) : p.text)
  return <div className="whitespace-pre-wrap break-words">{mdBlocks(text).map((b, i) => b.kind === 'code'
    ? <pre key={i} className="my-0.5 whitespace-pre-wrap rounded border border-zinc-700/70 bg-zinc-950/60 px-1.5 py-1 font-mono text-[0.95em] [overflow-wrap:anywhere]">
      {b.lines.join('\n') || '\u00a0'}</pre>
    : <div key={i} className={b.head ? 'font-semibold' : ''}>{b.text ? inline(b.text) : '\u00a0'}</div>)}</div>
}
/** Text with its URLs turned into short links (attention items carry "Create PR" links that are too long to show). */
export const Linked = ({ text }: { text: string }) => <>{String(text).split(/(https?:\/\/\S+)/).map((p, i) => /^https?:\/\//.test(p) ? <a key={i} className="text-indigo-300 underline" href={p} target="_blank" rel="noreferrer">open ↗</a> : p)}</>
/** A small action button: disabled while its request runs, so a double-click sends one request; errors are shown. `ask`: HQ's dialog
 *  before `run` (false: cancelled); the button keeps its own label while the dialog is up (Bug 315). */
export function ActBtn({ label, busyLabel, run, ask, primary, disabled, title }: { label: string; busyLabel?: string; run: () => Promise<unknown>
  ask?: () => Promise<boolean>; primary?: boolean; disabled?: boolean; title?: string }) {
  const [busy, go] = useBusy()
  return <button className={`btn-sm nopan ${primary ? 'btn-primary' : ''}`} disabled={disabled || busy} title={title} onClick={() => go(run, ask)}>{busy ? busyLabel ?? label : label}</button>
}
/** A button with a dropdown under it. Closes on a click elsewhere (pointerdown: the graph swallows mousedown) or Escape. */
export function Menu({ label, title, className = 'btn', align = 'right', children }: { label: React.ReactNode; title?: string; className?: string; align?: 'left' | 'right'; children: (close: () => void) => React.ReactNode }) {
  const [open, setOpen] = useState(false); const ref = useRef<HTMLDivElement>(null), pop = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { // keep the menu inside the window: a button near the edge (a wrapped header) would push it off screen
    const el = pop.current; if (!open || !el) return
    el.style.transform = ''; Object.assign(el.style, { top: '', bottom: '', marginBottom: '', maxHeight: '', overflowY: '' }); const r = el.getBoundingClientRect()
    const dx = r.right > innerWidth - 8 ? innerWidth - 8 - r.right : r.left < 8 ? 8 - r.left : 0; if (dx) el.style.transform = `translateX(${dx}px)`
    // and up and down: a button low in the window (the preview pane's ⚙) opens it upwards when there's more room above, and it scrolls when it's taller than that
    const btn = ref.current?.getBoundingClientRect(), below = innerHeight - 8 - r.top, above = (btn?.top ?? 0) - 12
    if (r.bottom > innerHeight - 8 && btn) {
      if (above > below) Object.assign(el.style, { top: 'auto', bottom: '100%', marginBottom: '4px' })
      Object.assign(el.style, { maxHeight: `${Math.max(120, Math.max(above, below))}px`, overflowY: 'auto' })
    }
  }, [open])
  useEffect(() => {
    if (!open) return
    const down = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', down, true); return () => document.removeEventListener('pointerdown', down, true)
  }, [open])
  useEscape(() => setOpen(false), open)
  return <div ref={ref} className="relative">
    <button className={className} title={title} aria-expanded={open} onClick={() => setOpen((o) => !o)}>{label}</button>
    {open && <div ref={pop} className={`absolute top-full z-50 mt-1 rounded-lg border border-zinc-700 bg-zinc-900 p-2 shadow-xl ${align === 'right' ? 'right-0' : 'left-0'}`}>
      <Boundary area="menu">{() => children(() => setOpen(false))}</Boundary></div>}
  </div>
}
/** Errors from actions (showError), newest first, so it's the oldest that scrolls out of view; each with ×, at most three at a time. Replaces alert(). In the page's
 *  flow under the top bar, so it pushes the board down and never sits over a control, and menus open over it (Bug 56). No timer: a long refusal could go before it's read.
 *  The same words again are one bar, not two (Bug 267); a bar goes once its request works or HQ answers again (Bug 278, api.ts showError), or once what it
 *  was about has gone or come right (Bug 305, api.ts outdatedBar). */
export function ErrorBar() {
  const [msgs, setMsgs] = useState<ErrMsg[]>([]); const n = useRef(0)
  useEffect(() => {
    onError({ add: (m) => { const id = ++n.current; setMsgs((x) => withError(x, { ...m, id })) }, clear: (gone) => setMsgs((x) => x.some(gone) ? x.filter((y) => !gone(y)) : x) })
    return () => onError(null)
  }, [])
  if (!msgs.length) return null
  return <div className="mx-auto my-1 flex max-h-[30vh] w-[640px] max-w-[90vw] flex-col gap-1 overflow-y-auto" role="alert">{[...msgs].reverse().map((m) =>
    <div key={m.id} className="flex items-start gap-2 rounded-md border border-rose-500/50 bg-rose-950 px-3 py-2 text-xs text-rose-200 shadow-xl">
      <span className="min-w-0 grow whitespace-pre-wrap break-words">{m.text}</span><button className="btn-sm shrink-0" title="Dismiss" onClick={() => setMsgs((x) => x.filter((y) => y.id !== m.id))}>×</button></div>)}</div>
}
/** The dark backdrop behind each of HQ's dialogs. A press on it (not on the box) closes the dialog, but not one in the first half second: that is the second
 *  click of a double click on the button that opened it (Bug 252). `wrap-anywhere`: a long word with no spaces (a project name, a path) wraps inside the box
 *  instead of running past its edge (Bug 253). `canClose` false: the dialog is busy and stays. Escape closes it too, while it's the top layer (Bug 407). */
export function Backdrop({ onClose, canClose = true, z = 'z-[90]', children }: { onClose: () => void; canClose?: boolean; z?: string; children: React.ReactNode }) {
  const opened = useRef(Infinity) // Infinity until it's on screen: no press closes it before then
  useEffect(() => { opened.current = performance.now() }, [])
  useEscape(onClose, true, canClose)
  return <div className={`fixed inset-0 ${z} flex items-center justify-center bg-black/50 p-4 wrap-anywhere`}
    onPointerDown={(e) => { if (e.target === e.currentTarget && canClose && backdropCloses(opened.current, performance.now())) onClose() }}>{children}</div>
}
/** HQ's dialog (stopOthers, freshConfirm and clearConfirm in board.ts): what a switch or start stops, which agents save a handoff
 *  note and stop (and which stay, and why), or a plain question. Enter confirms, Escape or a click outside cancels; on a `danger`
 *  question (Clear project) Cancel has the focus, so only a click on the red button goes ahead. Bug 390: its buttons ignore the rest of the
 *  double click that opened it (backdrop.ts confirmPressCounts). */
export function StopDialog() {
  const [q, setQ] = useState<(StopAsk & { resolve: (go: boolean) => void }) | null>(null)
  useEffect(() => { onAsk((x) => new Promise((resolve) => setQ({ ...x, resolve }))); return () => onAsk(null) }, [])
  const done = (go: boolean) => { q?.resolve(go); setQ(null) }
  const press = (go: boolean) => (e: React.MouseEvent) => { if (confirmPressCounts(e.detail)) done(go) }
  if (!q) return null
  const list = (xs: string[]) => <ul className="ml-4 list-disc break-words text-zinc-300">{xs.map((x) => <li key={x}>{x}</li>)}</ul>
  return <Backdrop onClose={() => done(false)}>
    <div role="dialog" aria-modal="true" aria-label={q.title}
      className="flex max-h-[90vh] w-[480px] max-w-full flex-col gap-3 overflow-y-auto rounded-lg border border-zinc-700 bg-zinc-900 p-4 text-xs text-zinc-400 shadow-xl">
      <div className="break-words text-sm font-medium text-zinc-100">{q.title}</div>
      {q.body && <div className="text-zinc-300">{q.body}</div>}
      {q.apps.length > 0 && <div className="flex flex-col gap-1"><div>This stops:</div>{list(q.apps)}</div>}
      {q.parks.length > 0 && <div className="flex flex-col gap-1.5 rounded-md border border-sky-500/30 bg-sky-950/30 p-2">
        <div className="text-sky-200">{q.leaving ? `These save a handoff note and stop. They pick up from it when you come back to ${q.leaving}:` : q.danger ? 'These save a handoff note, then stop:' : 'These agents:'}</div>{list(q.parks)}</div>}
      {q.stays.length > 0 && <div className="flex flex-col gap-1.5 rounded-md border border-amber-500/30 bg-amber-950/30 p-2">
        <div className="text-amber-200">{q.staysHead ?? 'These keep running:'}</div>{list(q.stays)}</div>}
      <div className="flex flex-wrap justify-end gap-1.5"><button className="btn" autoFocus={!!q.danger} onClick={press(false)}>Cancel</button>
        <button className={`btn ${q.danger ? 'border-rose-500/60! bg-rose-950/40! text-rose-200!' : 'btn-primary'}`} autoFocus={!q.danger} onClick={press(true)}>{q.go}</button></div>
    </div>
  </Backdrop>
}

/** New project…: a name, where it goes, and GitHub or not. HQ makes the folder and repo itself (backend newproject.ts). */
export function NewProjectDialog({ onClose, onMade }: { onClose: () => void; onMade: (repoId: string) => void }) {
  const [setup, setSetup] = useState<{ parent: string; account: string | null; githubReady: boolean } | null>(null)
  const [name, setName] = useState(''), [parent, setParent] = useState(''), [github, setGithub] = useState(false)
  const [busy, setBusy] = useState<null | 'pick' | 'make' | 'add'>(null), [err, setErr] = useState('')
  const [away, setAway] = useState(false)
  const [offer, setOffer] = useState<{ path: string; name: string; repoId: string | null; inside: boolean } | null>(null) // Bug 65: the repo already there
  const working = busy === 'make' || busy === 'add'
  // Bug 51: HQ may be restarting as the box opens, so keep asking until it answers
  useEffect(() => askUntilAnswered('repos/new-setup', { away: setAway, answer: (x) => { setSetup(x); setParent((p) => p || x.parent) }, refused: (e) => setErr(errText(e)) }), [])
  const slug = projectSlug(name), ok = !!slug && !!parent.trim() && !busy
  /** A new name or place: what was offered for the old one no longer applies. */
  const where = (set: (v: string) => void, v: string) => { set(v); if (offer) { setOffer(null); setErr('') } }
  const choose = () => {
    if (busy) return; setBusy('pick')
    api('repos/pick-folder', { start: parent }).then((r) => { if (r.path) where(setParent, r.path) }).catch((e) => setErr(errText(e))).finally(() => setBusy(null))
  }
  const make = (nested = false) => {
    if (!ok) return; setErr(''); setOffer(null); setBusy('make')
    api('repos/new', { name, parent, github, nested }).then((r) => onMade(r.id), (e) => { setOffer(errBody(e).existing ?? null); setErr(errText(e)); setBusy(null) })
  }
  const addIt = () => {
    if (!offer || busy) return; setErr(''); setBusy('add')
    api('repos', { path: offer.path }).then((r) => onMade(r.id), (e) => { setErr(errText(e)); setBusy(null) })
  }
  const opt = (on: boolean, label: string, off = false) => <label className={`flex items-start gap-2 ${off ? 'text-zinc-600' : 'cursor-pointer text-zinc-200'}`}>
    <input type="radio" name="np-where" className="mt-0.5" checked={github === on} disabled={off || working} onChange={() => setGithub(on)} />
    <span className="min-w-0 break-words">{label}</span></label>
  return <Backdrop onClose={onClose} canClose={!working}>
    <form role="dialog" aria-modal="true" aria-label="New project" onSubmit={(e) => { e.preventDefault(); if (offer) addIt(); else make() }}
      className="flex max-h-[90vh] w-[480px] max-w-full flex-col gap-3 overflow-y-auto rounded-lg border border-zinc-700 bg-zinc-900 p-4 text-xs text-zinc-400 shadow-xl">
      <div className="text-sm font-medium text-zinc-100">New project</div>
      <label className="flex flex-col gap-1">Name<input className="input" autoFocus value={name} onChange={(e) => where(setName, e.target.value)} placeholder="e.g. Budget tracker" /></label>
      <div className="flex flex-col gap-1">Where
        <div className="flex gap-1.5"><input className="input min-w-0" value={parent} onChange={(e) => where(setParent, e.target.value)} placeholder="Folder the project goes in" />
          <button type="button" className="btn shrink-0" onClick={choose} disabled={!!busy}>{busy === 'pick' ? 'Choosing…' : 'Choose…'}</button></div>
        {slug && parent.trim() && (!offer || offer.inside) && <div className="break-all text-zinc-500">Makes {parent.trim().replace(/\/+$/, '')}/{slug}</div>}</div>
      <div className="flex flex-col gap-1.5">Put it on GitHub?
        {opt(false, 'No, just this Mac')}
        {opt(true, `Yes, a private repo on ${setup?.account ?? 'GitHub'}`, !setup?.githubReady)}
        {setup && !setup.githubReady && <div className="break-words text-amber-300/80">{setup.account ? `HQ isn't logged in to GitHub as ${setup.account}, so it can only make local projects.`
          : 'No GitHub account is set for HQ, so it can only make local projects. To choose one: + Project → GitHub account….'}</div>}</div>
      {away && <div role="status" className="text-amber-300/80">Can't reach HQ. It may be restarting. Trying again…</div>}
      {err && <div role="alert" className="break-words rounded-md border border-rose-500/40 bg-rose-950/30 p-2 text-rose-200">{err}</div>}
      <div className="flex flex-wrap justify-end gap-1.5"><button type="button" className="btn" onClick={onClose} disabled={working}>Cancel</button>
        {offer?.inside && <button type="button" className="btn" onClick={() => make(true)} disabled={!ok}>Create here anyway</button>}
        {offer ? <button type="submit" className="btn btn-primary min-w-0 break-words" disabled={!!busy}>
          {busy === 'add' ? 'Adding…' : offer.repoId ? `Open ${offer.name}` : `Add ${offer.name} to HQ`}</button>
          : <button type="submit" className="btn btn-primary" disabled={!ok}>{busy === 'make' ? (github ? 'Making it on GitHub…' : 'Making it…') : 'Create'}</button>}</div>
    </form>
  </Backdrop>
}

const ghWhere = (a: GhAccount) => a.folder ? `its gh login in ${a.folder}` : 'your own gh login'
/** Bug 492: + Project → GitHub account…: which account HQ pushes, opens and merges PRs as. There is no default: the user's own gh login (its name
 *  read from gh, never guessed), or another account and the folder gh keeps its login in, checked with gh before it's saved. */
export function GithubAccountDialog({ state, onClose }: { state: { defaults?: Record<string, any>; settings?: Record<string, any> }; onClose: () => void }) {
  const cur = ghAccount(state)
  const [own, setOwn] = useState<string | null | undefined>(undefined) // undefined: not looked yet; null: gh couldn't say
  const [account, setAccount] = useState(''), [folder, setFolder] = useState('')
  const [busy, setBusy] = useState<null | 'look' | 'own' | 'other' | 'forget'>(null), [err, setErr] = useState('')
  const send = (what: NonNullable<typeof busy>, body: Record<string, unknown>) => {
    if (busy) return; setErr(''); setBusy(what)
    api('github-account', body).then((r) => { if (what === 'look') setOwn(r.own ?? null); else if (what === 'other') { setAccount(''); setFolder('') } }, (e) => setErr(errText(e)))
      .finally(() => setBusy(null))
  }
  const head = (t: string) => <div className="font-semibold text-zinc-300">{t}</div>
  return <Backdrop onClose={onClose} canClose={!busy}>
    <form role="dialog" aria-modal="true" aria-label="GitHub account" onSubmit={(e) => { e.preventDefault(); if (account.trim() && folder.trim()) send('other', { account, folder }) }}
      className="flex max-h-[90vh] w-[520px] max-w-full flex-col gap-3 overflow-y-auto rounded-lg border border-zinc-700 bg-zinc-900 p-4 text-xs text-zinc-400 shadow-xl">
      <div className="text-sm font-medium text-zinc-100">GitHub account</div>
      <div>HQ pushes finished tickets' branches and opens and merges their PRs on GitHub as one account you choose. Agents never get its login. Projects
        only on this Mac don't need one.</div>
      <div role="status" className={`break-words rounded-md border p-2 ${cur ? 'border-zinc-700 text-zinc-300' : 'border-amber-500/40 text-amber-200'}`}>
        {!cur ? 'No account is set, so HQ does nothing on GitHub: GitHub projects wait until you choose one.'
          : <>HQ acts as <span className="font-semibold text-zinc-100">{cur.account}</span> ({ghWhere(cur)}){cur.from === 'env'
            ? ", set by HQ_GITHUB_ACCOUNT in HQ's start command. Change it there and restart HQ." : '.'}</>}</div>
      {cur?.from !== 'env' && <>
        <div className="flex flex-col gap-1.5">{head('Your own gh login')}
          <div>HQ then works on GitHub as you, with everything your login may do there.</div>
          {own === undefined ? null : own ? <div>gh is logged in as <span className="font-semibold text-zinc-100">{own}</span>.</div>
            : <div className="text-amber-300/80">gh can't say which account it's logged in as (not logged in, or GitHub can't be reached). Run gh auth login in a terminal.</div>}
          <div className="flex flex-wrap gap-1.5"><button type="button" className="btn" disabled={!!busy} onClick={() => send('look', { look: true })}>
            {busy === 'look' ? 'Asking gh…' : own === undefined ? 'Ask gh who I am' : 'Ask again'}</button>
            {own && <button type="button" className="btn btn-primary min-w-0 break-words" disabled={!!busy || cur?.account === own && !cur.folder}
              onClick={() => send('own', { own: true, login: own })}>{busy === 'own' ? 'Saving…' : `Use ${own}`}</button>}</div></div>
        <div className="flex flex-col gap-1.5">{head('Another account')}
          <div>Safer: an account of its own, with Write access only to the repos HQ works on. Log it in to gh in a folder of its own first
            (<span className="break-all text-zinc-300">GH_CONFIG_DIR=&lt;folder&gt; gh auth login</span>); HQ checks gh is logged in there as it.</div>
          <label className="flex flex-col gap-1">Its GitHub login<input className="input" value={account} onChange={(e) => { setAccount(e.target.value); setErr('') }}
            placeholder="e.g. my-hq-bot" maxLength={40} autoComplete="off" /></label>
          <label className="flex flex-col gap-1">The folder gh keeps its login in<input className="input" value={folder} onChange={(e) => { setFolder(e.target.value); setErr('') }}
            placeholder="e.g. ~/.config/gh-my-hq-bot" autoComplete="off" /></label>
          <div className="flex justify-end"><button type="submit" className="btn btn-primary" disabled={!account.trim() || !folder.trim() || !!busy}>
            {busy === 'other' ? 'Checking with gh…' : 'Use this account'}</button></div></div></>}
      {err && <div role="alert" className="break-words rounded-md border border-rose-500/40 bg-rose-950/30 p-2 text-rose-200">{err}</div>}
      <div className="flex flex-wrap justify-end gap-1.5">
        {cur?.from === 'page' && <button type="button" className="btn text-rose-300!" disabled={!!busy} onClick={() => send('forget', { forget: true })}
          title="HQ stops working on GitHub until you choose an account again">{busy === 'forget' ? 'Stopping…' : `Stop using ${cur.account}`}</button>}
        <button type="button" className="btn" onClick={onClose} disabled={!!busy}>Close</button></div>
    </form>
  </Backdrop>
}

/** Bug 425: + Project → Downloads: the extra hosts this project's agents may download from, which the user allows here or on a "Download refused"
 *  notice and removes here. A change reaches each agent at its next start (Claude Code reads the list when its session starts). */
export function DownloadsDialog({ repo, onClose }: { repo: any; onClose: () => void }) {
  const [host, setHost] = useState(''), [busy, setBusy] = useState<string | null>(null), [err, setErr] = useState('')
  const hosts = ownHosts(repo.network_allowlist) // Escape closes it through Backdrop's layer (Bug 407)
  const send = (h: string, allow: boolean) => {
    if (busy) return; setErr(''); setBusy(allow ? '+' : h)
    api(`repos/${repo.id}/allowed-hosts`, { host: h, allow }).then(() => { if (allow) setHost('') }, (e) => setErr(errText(e))).finally(() => setBusy(null))
  }
  return <Backdrop onClose={onClose}>
    <form role="dialog" aria-modal="true" aria-label={`Downloads for ${repo.name}`} onSubmit={(e) => { e.preventDefault(); if (host.trim()) send(host, true) }}
      className="flex max-h-[90vh] w-[480px] max-w-full flex-col gap-3 overflow-y-auto rounded-lg border border-zinc-700 bg-zinc-900 p-4 text-xs text-zinc-400 shadow-xl">
      <div className="break-words text-sm font-medium text-zinc-100">Downloads for {repo.name}</div>
      <div>Agents work in a sandbox that lets them download packages only from the registries the project's files call for ({REGISTRY_RULE}). These hosts are
        allowed for {repo.name} too:</div>
      {hosts.length ? <ul className="flex flex-col gap-1">{hosts.map((h) => <li key={h} className="flex items-center gap-2 rounded-md border border-zinc-800 px-2 py-1">
        <span className="min-w-0 grow break-all text-zinc-200">{h}{isIdn(h) && <span className="block break-normal wrap-break-word text-amber-300/90">{IDN_WORDS}</span>}</span>
        <button type="button" className="btn-sm shrink-0" disabled={!!busy} title={`Agents started from now on can't download from ${h}`} onClick={() => send(h, false)}>
          {busy === h ? 'Removing…' : 'Remove'}</button></li>)}</ul>
        : <div className="text-zinc-500">None yet. When an agent is refused a download, HQ's "Download refused" notice names the host and has an Allow button for it.</div>}
      <div className="flex gap-1.5"><input className="input min-w-0" value={host} onChange={(e) => { setHost(e.target.value); setErr('') }} placeholder="A host, like github.com"
        aria-label="Host to allow" maxLength={260} />
        <button type="submit" className="btn btn-primary shrink-0" disabled={!host.trim() || !!busy}>{busy === '+' ? 'Allowing…' : 'Allow'}</button></div>
      {err && <div role="alert" className="break-words rounded-md border border-rose-500/40 bg-rose-950/30 p-2 text-rose-200">{err}</div>}
      <div className="text-zinc-500">One host at a time, by its full name: github.com doesn't cover api.github.com. A change reaches each agent the next time it starts, so an
        engineer that's running now needs a Fresh start (on its box, or in Sessions) to get it.</div>
      <div className="flex justify-end"><button type="button" className="btn" onClick={onClose}>Close</button></div>
    </form>
  </Backdrop>
}
