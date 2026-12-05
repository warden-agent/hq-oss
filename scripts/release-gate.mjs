// Bug 524: the first job of .github/workflows/release.yml, which decides whether this run may publish to npm at all. `node scripts/release-gate.mjs`
// reads package.json and what GitHub says about the run (env: EVENT, REF, CONFIRM, REPO_PRIVATE), prints why, and writes `publish=true|false`,
// `version` and `dist_tag` to $GITHUB_OUTPUT. It publishes nothing itself. A run that must not publish ends one of two ways:
//   green, publish=false: package.json still says "private": true (HQ has no npm name of its own yet, Bug 496), so a GitHub Release made for
//     any other reason does nothing;
//   red: the tag isn't v<package.json's version>, a manual run's typed confirmation isn't that version, or the repository is private (npm makes
//     provenance only for a public one, so `npm publish --provenance` would fail after the checks had run).
import fs from 'node:fs'
import path from 'node:path'

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** Whether this run publishes. `pkg`: package.json; `event`: github.event_name; `ref`: github.ref; `confirm`: what a manual run typed;
 *  `repoPrivate`: github.event.repository.private as text ('false' only for a public repository). Returns { publish, message, version?, distTag? }
 *  or { error } for a run that is a mistake. */
export function releaseGate({ pkg, event, ref, confirm, repoPrivate }) {
  if (pkg.private !== false && pkg.private !== undefined) {
    return { publish: false, message: 'package.json says "private": true: nothing is published. Set "private": false once HQ has its own npm name (Bug 496).' }
  }
  const v = String(pkg.version ?? '')
  if (!VERSION.test(v)) return { error: `package.json's version "${v}" isn't a plain release version (1.2.3 or 1.2.3-beta.1)` }
  if (event !== 'release' && event !== 'workflow_dispatch') return { error: `this workflow publishes only from a GitHub Release or a manual run, not "${event}"` }
  if (ref !== `refs/tags/v${v}`) {
    return { error: `the run is on ${ref || 'no ref'}, not on the tag v${v}: a release is the tag v<package.json's version>, so tag that commit v${v}`
      + (event === 'workflow_dispatch' ? ' and run the workflow from the tag' : '') }
  }
  // JSON.stringify: what was typed goes into the log as one quoted line, never as a line GitHub would read as a command
  if (event === 'workflow_dispatch' && confirm !== v) return { error: `the confirmation typed was ${JSON.stringify(confirm ?? '')}, not the version ${v}: nothing published` }
  if (repoPrivate !== 'false') return { error: 'this repository is private: npm makes provenance only for a public repository, so publish from the public copy' }
  return { publish: true, message: `publishing ${pkg.name}@${v}`, version: v, distTag: v.includes('-') ? 'next' : 'latest' }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === import.meta.filename) {
  const root = path.resolve(import.meta.dirname, '..'), pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const { EVENT: event, REF: ref, CONFIRM: confirm, REPO_PRIVATE: repoPrivate, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: summary } = process.env
  const r = releaseGate({ pkg, event, ref, confirm, repoPrivate }), text = r.error ?? r.message
  if (summary) fs.appendFileSync(summary, `${r.error ? 'Not published: ' : ''}${text}\n`)
  if (r.error) { console.error(`::error::${text}`); process.exit(1) }
  console.log(text)
  if (out) fs.appendFileSync(out, `publish=${r.publish}\nversion=${r.version ?? ''}\ndist_tag=${r.distTag ?? ''}\n`)
}
