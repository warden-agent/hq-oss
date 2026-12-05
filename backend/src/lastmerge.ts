// Bug 539: how many tests ran in HQ's run of the last ticket that merged into main, kept with the project (repos.last_merge_test), so auto mode can tell a
// ticket whose run went quiet. A ticket's branch can change what the test command runs (package.json's "test" set to `true`, or a script that prints
// nothing): HQ's run then passes with no count, the ticket's criteria read "couldn't confirm", and every later ticket merged untested too. Kept with the
// project and not read off its merged tickets, so a Clear (which deletes the tickets) doesn't wipe it.
import { one, run } from './db.ts'
import { j } from './util.ts'
import { getFeature, getRepo, type MergeTest, type Repo, type Ticket } from './records.ts'
import { countWords, type Counts } from './testcounts.ts'

/** What one part of a command run part by part counted (testrun.ts PartRan, without its command): its folder, and its counts (null: none HQ could read). */
export type PartCount = { dir: string; counts: Counts | null }
/** The run behind the project's last merge: the ticket, the command HQ ran, what it counted (null: nothing HQ could read), each part's when it ran part by
 *  part, and when it merged. `held`: the user merged a ticket HQ held back for a quiet run, so that run is what later ones are measured against. */
export type LastMerge = { key: string; test: string; counts: Counts | null; parts?: PartCount[]; at: number; held?: true }
/** What a run counted, for the comparison: the whole run's counts and, run part by part, each part's. */
export type Counted = { test: string; counts: Counts | null; parts?: PartCount[] }

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim()
/** Tests that really ran: passed, failed, xfailed and xpassed (Bug 443). Skipped and todo tests didn't run. */
export const testsRan = (c: Counts | null | undefined): number => c ? c.passed + c.failed + (c.xfailed ?? 0) + (c.xpassed ?? 0) : 0
/** The parts of a run, as kept: folder and counts. */
export const partCounts = (parts: { dir: string; counts: Counts | null }[] | undefined): PartCount[] | undefined =>
  parts?.length ? parts.map((p) => ({ dir: p.dir, counts: p.counts })) : undefined

/** The project's last merge HQ has a count for, or null: none yet (a new project, or one whose tickets all merged before HQ kept this). */
export const lastMerge = (repo: Pick<Repo, 'last_merge_test'>): LastMerge | null => {
  const m = j<LastMerge | null>(repo.last_merge_test, null); return m && typeof m.test === 'string' && typeof m.at === 'number' ? m : null
}
/** How `now` went quiet next to `was` (the last merge's run, of ticket `key`), in words that follow "but", or null: it didn't. A run that counted no test
 *  that ran, or none HQ could read, while the last merge's run counted some. Run part by part: a part that counted some then and none now, though the others
 *  still count. A part that isn't in the run any more (its folder has no tests now) isn't one: deleted tests are a change of their own, said elsewhere
 *  (criteria.ts, diffcheck.ts). */
export function quietWhy(was: Counted & { key: string }, now: Counted): string | null {
  const none = (c: Counts | null): string => c ? `no test ran in it (${countWords(c)})` : 'it printed no count of tests that HQ can read'
  if (testsRan(was.counts) && !testsRan(now.counts)) return `${none(now.counts)}, while ${was.key}, the last ticket merged, ran ${countWords(was.counts!)}`
  for (const p of was.parts ?? []) {
    const n = now.parts?.find((x) => x.dir === p.dir), where = p.dir === '.' ? 'the top folder' : `${p.dir}/`
    if (testsRan(p.counts) && n && !testsRan(n.counts)) return `in ${where} ${none(n.counts)}, while ${was.key}, the last ticket merged, ran ${countWords(p.counts!)} there`
  }
  return null
}
/** Bug 539: why auto mode doesn't merge a ticket whose passing run `r` went quiet, for the user, or null: it may merge. Only against the last merge's run of
 *  the same command when the user has a command of their own (a change of it is theirs: a new command starts afresh). Without one HQ picks the command from
 *  the branch's own files (a lockfile makes `npm test` into `yarn test`), so any earlier run counts. */
export function quietRun(repo: Pick<Repo, 'last_merge_test' | 'test_cmd'>, r: Counted): string | null {
  const was = lastMerge(repo); if (!was) return null
  const custom = repo.test_cmd?.trim(); if (custom && squash(was.test) !== squash(custom)) return null
  const how = quietWhy(was, r); if (!how) return null
  return `HQ's run of \`${r.test.length > 120 ? `${r.test.slice(0, 117)}...` : r.test}\` passed, but ${how}. Its branch may have changed what the tests run, `
    + 'so HQ didn\'t merge it. If the tests are meant to run that way now, merge it yourself: HQ then takes that as the new normal. If not, have it fixed, '
    + 'then press Try again.'
}

/** Keeps `m`, the record of a ticket that just merged, as the project's last merge: a run HQ tested it with (auto mode's, or the user's "Have HQ test this"
 *  on the very commit they merged), or the user's own merge of a ticket auto mode held back for a quiet run (heldRun). A merge HQ ran nothing on otherwise
 *  (the user's plain Merge, or one outside HQ) says nothing about the tests, so the last count stays. An older record never replaces a newer one. */
export function keepLastMerge(t: Ticket, m: MergeTest): void {
  const repo = getRepo(getFeature(t.feature_id)?.repo_id ?? ''); if (!repo) return
  const held = m.ran === 'none' ? heldRun(t) : null
  const rec: LastMerge | null = m.ran === 'pass' ? { key: t.key, test: m.test, counts: m.counts, ...(m.parts?.length ? { parts: m.parts } : {}), at: m.at }
    : held ? { key: t.key, ...held, at: m.at, held: true } : null
  if (!rec) return
  const cur = lastMerge(repo); if (cur && cur.at > rec.at) return
  run('UPDATE repos SET last_merge_test = ? WHERE id = ?', JSON.stringify(rec), repo.id)
}
/** The quiet run auto mode held `t` back for, when that is why it is parked now (its last park, with the park still on): null otherwise. */
function heldRun(t: Ticket): Counted | null {
  if (!t.auto_parked_why) return null
  const e = one<{ payload: string }>("SELECT payload FROM events WHERE kind = 'auto.parked' AND json_extract(payload, '$.ticket') = ? ORDER BY id DESC LIMIT 1", t.id)
  const q = j<{ quiet?: Counted }>(e?.payload, {}).quiet
  return q && typeof q.test === 'string' ? { test: q.test, counts: q.counts ?? null, ...(q.parts?.length ? { parts: q.parts } : {}) } : null
}
