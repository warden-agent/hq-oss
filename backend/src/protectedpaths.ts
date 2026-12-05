// Bug 487: HQ's own check before it pushes or merges a ticket's branch, whatever the engineer's sandbox let through (protectedrules.ts says which
// files), the notice that tells the user why, and the user's Allow for one ticket. The callers: open_pr and Make PR (mergewatch.ts finishTicket,
// makePr, and the watcher's retry of a PR), the user's Merge and auto mode's merge (mergewatch.ts mergeNow, for local and GitHub repos alike).
import fs from 'node:fs'
import { git } from './reposync.ts'
import { attention, resolveKindForTicket } from './attention.ts'
import { emit } from './events.ts'
import { one } from './db.ts'
import { shq } from './util.ts'
import { getAgent } from './agents.ts'
import { sendMessage } from './delivery.ts'
import { FINISHED } from './readiness.ts'
import { getFeature, getRepo, getTicket, setTicket, type Ticket } from './records.ts'
import { mergeBase } from './conflicts.ts'
import { allowedKinds, notAllowed, PROTECTED, touchedWords, type Touched } from './protectedrules.ts'

export const PROTECTED_NOTICE = 'protected_files'

/** The files `head` changes since it left `base` (added, changed, deleted; a move counts under both names): what a merge of it brings, and what a push
 *  of it shows GitHub. Null when git can't tell (a missing ref). */
export async function changedFiles(repoPath: string, base: string, head: string): Promise<string[] | null> {
  const r = await listChanged(repoPath, base, head); return 'files' in r ? r.files : null
}
async function listChanged(repoPath: string, base: string, head: string): Promise<{ files: string[] } | { error: string }> {
  return git(repoPath, ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', `${base}...${head}`, '--'])
    .then((out) => ({ files: out.split('\0').filter(Boolean) }), (e: unknown) => ({ error: String((e as Error)?.message ?? e) }))
}
/** Why git couldn't list them, in the user's words: the folder or a branch that's gone says so (that's what the user can act on), else git's own first line. */
async function whyUnread(repoPath: string, base: { name: string; ref: string }, head: string, headName: string, error: string): Promise<string> {
  if (!fs.existsSync(repoPath)) return `the project's folder ${repoPath} is gone`
  const has = (ref: string) => git(repoPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).then(() => true, () => false)
  if (!await has(head)) return `its branch ${headName} is gone`
  if (!await has(base.ref)) return `${base.name} isn't in the project's git`
  return `git couldn't list the files ${headName} changes since ${base.name} (${error.split('\n')[0]!.trim().slice(0, 200) || 'no reason given'})`
}
/** The protected files `head` changes that the ticket (as it is now) isn't allowed to change; a string, git's reason, when git can't tell. */
export async function touchedBy(t: Pick<Ticket, 'id' | 'edit_overrides' | 'branch'>, repoPath: string, base: { name: string; ref: string }, head: string):
  Promise<Touched[] | string> {
  const r = await listChanged(repoPath, base.ref, head)
  if ('error' in r) return whyUnread(repoPath, base, head, t.branch ?? head, r.error)
  return notAllowed(r.files, (getTicket(t.id) ?? t).edit_overrides) // read after git: the user may have allowed some meanwhile
}

/** Why HQ won't do it, in the user's words (`user`: the Merge's error; `why`, without the ticket: auto mode's park) and the engineer's (open_pr's refusal). */
export type Refusal = { user: string; why: string; engineer: string }
/** mergeNow's refusal: auto mode parks the ticket on it (its `why`), where any other failed merge stops the project. */
export class ProtectedRefused extends Error { why: string; constructor(r: Refusal) { super(r.user); this.why = r.why } }
const VERB = { push: 'push or merge', merge: 'merge', pr: 'open a PR for' } as const
/** The one check before HQ pushes or merges `head` of ticket `t0`: null when it may. Otherwise the ticket's notice says which files (the page offers
 *  Allow for each kind), the Events tab has a line, and the words come back. Git failing to say is a refusal too: HQ never pushes what it couldn't
 *  look at. A clean branch closes an older notice: its files are gone from it. */
export async function protectedRefusal(t0: Ticket, repoPath: string, base: { name: string; ref: string }, head: string, doing: keyof typeof VERB):
  Promise<Refusal | null> {
  const touched = await touchedBy(t0, repoPath, base, head), t = getTicket(t0.id) ?? t0
  if (typeof touched === 'string') { // HQ never pushes or merges what it couldn't look at; the reason says what's wrong
    const why = `${touched}, so HQ couldn't check it for protected files. Nothing was changed.`
    return { user: `HQ won't ${VERB[doing]} ${t.key}: ${why}`, why, engineer: `HQ won't push or merge your branch: ${why} Call report_blocked with this message.` }
  }
  if (!touched.length) { resolveKindForTicket(PROTECTED_NOTICE, t.id); return null }
  const words = touchedWords(touched), files = touched.map((x) => x.file)
  attention(PROTECTED_NOTICE, `${t.key}: its branch changes files HQ protects: ${words}. HQ won't push or merge it while they're in it, unless you allow them `
    + `for ${t.key} here.`, { ticketId: t.id })
  emit({ agentId: t.assignee_agent_id, source: 'system', kind: 'ticket.protected_refused', payload: { ticket: t.id, key: t.key, doing, files: files.slice(0, 20),
    kinds: [...new Set(touched.map((x) => x.kind.allowAs))] } })
  const cmd = `git restore --staged --source=${base.name} -- ${files.slice(0, 20).map(shq).join(' ')}${files.length > 20 ? ' (and the rest of them)' : ''}`
  const why = `its branch changes files HQ protects: ${words}. If ${t.key} should change them, allow them on its notice; otherwise its engineer takes `
    + 'them out. Nothing was changed.'
  return {
    user: `HQ won't ${VERB[doing]} ${t.key}: ${why}`, why,
    engineer: `HQ won't push or merge your branch: it changes files HQ protects: ${words}. Only the user can allow those for ${t.key}. If ${t.key} doesn't `
      + `need them, take them out (${cmd}), commit, then call open_pr again. If it does, call report_blocked saying which files and why.`,
  }
}

/** A refusal HQ makes in the user's words (the API answers 409 with them). */
export class AllowRefused extends Error {}
/** The user allows one kind of protected file for one ticket (`allow` false: takes it back). Its engineers get the right to write them from their next
 *  start (Claude Code reads its sandbox once, as the session starts), and HQ pushes and merges them. When that clears the ticket's notice, a running
 *  engineer whose open_pr was refused for them hears to call it again. Twice is once. */
export async function allowProtected(ticketId: string, allowAs: string, allow: boolean): Promise<Ticket> {
  const t = getTicket(ticketId); if (!t) throw new AllowRefused('That ticket is no longer in HQ.')
  const kind = PROTECTED.find((k) => k.allowAs === allowAs); if (!kind) throw new AllowRefused(`HQ doesn't protect anything called ${allowAs}.`)
  if (t.status === 'merged' || t.status === 'cancelled') throw new AllowRefused(`${t.key} is ${t.status}: there is nothing left to allow.`)
  const cur = [...allowedKinds(t.edit_overrides)], next = allow ? [...new Set([...cur, allowAs])].sort() : cur.filter((x) => x !== allowAs)
  if (next.length === cur.length) return t
  setTicket(t.id, { edit_overrides: JSON.stringify(next) })
  emit({ agentId: null, source: 'ui', kind: allow ? 'ticket.protected_allowed' : 'ticket.protected_taken_back', payload: { ticket: t.id, key: t.key, kind: allowAs } })
  const open = one<{ id: string }>('SELECT id FROM needs_attention WHERE kind = ? AND ticket_id = ? AND resolved_at IS NULL', PROTECTED_NOTICE, t.id)
  const f = getFeature(t.feature_id), repo = f ? getRepo(f.repo_id) : undefined
  if (!allow || !open || !repo || !t.branch) return getTicket(t.id)!
  const touched = await touchedBy(t, repo.path, mergeBase(repo), `refs/heads/${t.branch}`); if (typeof touched === 'string' || touched.length) return getTicket(t.id)!
  resolveKindForTicket(PROTECTED_NOTICE, t.id)
  const now = getTicket(t.id), eng = now?.assignee_agent_id ? getAgent(now.assignee_agent_id) : undefined // read after git
  if (now && eng && eng.status !== 'exited' && !FINISHED.includes(now.status)) {
    sendMessage({ repoId: repo.id, featureId: now.feature_id, channel: 'dm', from: 'hq', to: eng.id, reason: 'fyi',
      body: `HQ: the user allowed ${now.key} to change ${kind.name}. Call open_pr again.` })
  }
  return getTicket(t.id)!
}
