// Bug 524: the rules every GitHub workflow in .github/workflows keeps (checked here on each file, as GitHub can't run them while the account
// has no Actions minutes), and scripts/release-gate.mjs, which decides whether a release run may publish to npm.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
// @ts-expect-error a plain script, no types
import { releaseGate } from '../../scripts/release-gate.mjs'

const dir = path.resolve(import.meta.dirname, '../../.github/workflows')
const indent = (l: string) => l.length - l.trimStart().length

/** What a workflow file breaks: an action not pinned to a commit (with its release in a comment), a checkout that keeps git's token, a job with
 *  no time limit, write access anywhere but an id-token in a job behind an environment, a stored secret, or a trigger that runs a stranger's PR
 *  with the repository's own rights. Line by line: the files keep to GitHub's usual two-space layout. */
export function workflowProblems(file: string, text: string): string[] {
  const lines = text.split('\n'), out: string[] = [], at = (i: number) => `${file}:${i + 1}`
  /** The lines of the block that starts at line `i`: those after it, deeper than `col`, up to the first that isn't. */
  const block = (i: number, col: number) => {
    let k = i + 1
    while (k < lines.length && (!lines[k]!.trim() || lines[k]!.trimStart().startsWith('#') || indent(lines[k]!) > col)) k++
    return lines.slice(i + 1, k)
  }
  lines.forEach((l, i) => {
    if (/^\s*(pull_request_target|workflow_run)\s*:/.test(l) || /^on:.*\b(pull_request_target|workflow_run)\b/.test(l)) {
      out.push(`${at(i)} runs on pull_request_target or workflow_run: a stranger's PR would run with the repository's rights`)
    }
    if (/\$\{\{\s*secrets\./.test(l)) out.push(`${at(i)} reads a stored secret: publishing goes through npm's trusted publishing, and CI needs none`)
    const m = /^(\s*)(-\s+)?uses:\s*(\S+)\s*(#.*)?$/.exec(l)
    if (!m) return
    const [, lead, dash, ref, comment] = m
    if (ref!.startsWith('./')) return // a workflow of this repository, at the same commit
    if (!/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(ref!)) out.push(`${at(i)} ${ref} isn't pinned to a full commit SHA`)
    else if (!/^#\s*v\d+\.\d+\.\d+\b/.test(comment ?? '')) out.push(`${at(i)} ${ref} has no "# vX.Y.Z" comment naming the release it is`)
    if (!/^actions\/checkout@/.test(ref!)) return
    const dashCol = dash ? lead!.length : lead!.length - 2
    let s = i; while (s >= 0 && !(indent(lines[s]!) === dashCol && /^\s*- /.test(lines[s]!))) s--
    const step = [lines[s] ?? '', ...block(s, dashCol)]
    if (!step.some((x) => /^\s*persist-credentials:\s*false\b/.test(x))) out.push(`${at(i)} checks out with persist-credentials left on: git's token stays in .git/config`)
  })
  const top = lines.findIndex((l) => /^permissions:/.test(l))
  if (top < 0) out.push(`${file}: no top-level permissions: every job would get the repository's default token rights`)
  const jobsAt = lines.findIndex((l) => /^jobs:/.test(l))
  for (let i = jobsAt + 1; jobsAt >= 0 && i < lines.length; i++) {
    const h = /^ {2}([\w-]+):\s*(#.*)?$/.exec(lines[i]!)
    if (!h) continue
    const job = block(i, 2), name = `${file} job ${h[1]}`
    if (!job.some((x) => /^ {4}(timeout-minutes:\s*\d+|uses:)/.test(x))) out.push(`${name} has no timeout-minutes: a hung step would hold it six hours`)
    const p = job.findIndex((x) => /^ {4}permissions:/.test(x))
    if (p >= 0) {
      for (const x of block(i + 1 + p, 4)) {
        const g = /^\s*([\w-]+):\s*(\w+)/.exec(x); if (!g || g[2] !== 'write') continue
        if (g[1] !== 'id-token') out.push(`${name} asks for ${g[1]}: write`)
        else if (!job.some((y) => /^ {4}environment:/.test(y))) out.push(`${name} asks for id-token: write without an environment to hold it`)
      }
    }
  }
  for (const l of top >= 0 ? [lines[top]!, ...block(top, 0)] : []) if (/\bwrite\b/.test(l.replace(/#.*/, ''))) out.push(`${file}: top-level permissions give write access`)
  return out
}

test('every workflow pins its actions to commits, keeps no git token, has time limits and asks for no write access it does not need', () => {
  const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))
  assert.deepEqual(files.sort(), ['ci.yml', 'release.yml'])
  for (const f of files) assert.deepEqual(workflowProblems(f, fs.readFileSync(path.join(dir, f), 'utf8')), [], f)
  const ci = fs.readFileSync(path.join(dir, 'ci.yml'), 'utf8')
  assert.match(ci, /^ {2}group: ci-\$\{\{ github\.event_name == 'pull_request' && github\.ref \|\| github\.run_id \}\}$/m) // a PR's runs share a group, main's don't
  assert.match(ci, /^ {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m)
  assert.match(ci, /^ {6}- name: No known high or critical advisory in what HQ ships\n {8}run: npm audit --omit=dev --audit-level=high$/m)
  const rel = fs.readFileSync(path.join(dir, 'release.yml'), 'utf8')
  assert.match(rel, /npm publish "\$1" --provenance --access public --tag "\$DIST_TAG"/)
  assert.match(rel, /^ {10}set -- \.\/release-package\/\*\.tgz /m) // the tarball as a path: without ./ npm took it for a GitHub repo and cloned it
  assert.equal(rel.match(/npm publish/g)!.length, 1)
  assert.equal(rel.match(/^ {4}if: needs\.gate\.outputs\.publish == 'true'/gm)!.length, 3) // ci, pack and publish wait on the gate
})

test('the workflow rules catch each way of breaking them', () => {
  const sha = 'a'.repeat(40), job = (steps: string, extra = '    timeout-minutes: 5\n') => `on:\n  pull_request:\npermissions:\n  contents: read\njobs:\n  j:\n${extra}    steps:\n${steps}`
  const ok = `      - uses: actions/checkout@${sha} # v4.4.0\n        with:\n          persist-credentials: false\n`
  assert.deepEqual(workflowProblems('w', job(ok)), [])
  assert.deepEqual(workflowProblems('w', job('      - uses: actions/checkout@v4\n        with:\n          persist-credentials: false\n')),
    ['w:9 actions/checkout@v4 isn\'t pinned to a full commit SHA'])
  assert.deepEqual(workflowProblems('w', job(`      - uses: actions/setup-node@${sha}\n`)), [`w:9 actions/setup-node@${sha} has no "# vX.Y.Z" comment naming the release it is`])
  assert.deepEqual(workflowProblems('w', job(`      - uses: actions/checkout@${sha} # v4.4.0\n      - run: x\n        with:\n          persist-credentials: false\n`)),
    ['w:9 checks out with persist-credentials left on: git\'s token stays in .git/config'])
  assert.deepEqual(workflowProblems('w', job(`      - uses: actions/checkout@${sha} # v4.4.0\n        with:\n          persist-credentials: true\n`)),
    ['w:9 checks out with persist-credentials left on: git\'s token stays in .git/config'])
  assert.deepEqual(workflowProblems('w', job(ok, '')), ['w job j has no timeout-minutes: a hung step would hold it six hours'])
  assert.deepEqual(workflowProblems('w', job(ok, '    timeout-minutes: 5\n    permissions:\n      contents: write\n')), ['w job j asks for contents: write'])
  assert.deepEqual(workflowProblems('w', job(ok, '    timeout-minutes: 5\n    permissions:\n      id-token: write\n')), ['w job j asks for id-token: write without an environment to hold it'])
  assert.deepEqual(workflowProblems('w', job(ok).replace('  contents: read', '  contents: write')), ['w: top-level permissions give write access'])
  assert.deepEqual(workflowProblems('w', job(ok).replace('permissions:\n  contents: read\n', '')), ['w: no top-level permissions: every job would get the repository\'s default token rights'])
  assert.deepEqual(workflowProblems('w', job(ok).replace('  pull_request:', '  pull_request_target:')),
    ['w:2 runs on pull_request_target or workflow_run: a stranger\'s PR would run with the repository\'s rights'])
  assert.deepEqual(workflowProblems('w', job(`${ok}      - run: npm publish\n        env:\n          NODE_AUTH_TOKEN: \${{ secrets.NPM_TOKEN }}\n`)),
    ['w:14 reads a stored secret: publishing goes through npm\'s trusted publishing, and CI needs none'])
})

test('what the workflow rules leave alone: a local reusable workflow, uses: under a named step, comments, id-token behind an environment', () => {
  const sha = 'b'.repeat(40)
  const text = ['# uses: actions/checkout@v4 in a comment is not a step', 'on:', '  workflow_call:', 'permissions:', '  contents: read', 'jobs:',
    '  ci:', '    uses: ./.github/workflows/ci.yml', '  publish:', '    runs-on: ubuntu-latest', '    timeout-minutes: 10', '    environment: npm',
    '    permissions:', '      contents: read', '      id-token: write # trusted publishing', '    steps:', '      - name: Check out',
    `        uses: actions/checkout@${sha} # v4.4.0`, '        with:', '          fetch-depth: 1', '', '          persist-credentials: false',
    '      - run: echo "uses: x" # a run line naming uses: is not a step', ''].join('\n')
  assert.deepEqual(workflowProblems('w', text), [])
})

test('a release run publishes only a public, tagged, confirmed version', () => {
  const pkg = { name: '@someone/hq', version: '0.1.0', private: false }
  const pub = { pkg, event: 'release', ref: 'refs/tags/v0.1.0', confirm: '', repoPrivate: 'false' }
  assert.deepEqual(releaseGate(pub), { publish: true, message: 'publishing @someone/hq@0.1.0', version: '0.1.0', distTag: 'latest' })
  assert.equal(releaseGate({ ...pub, event: 'workflow_dispatch', confirm: '0.1.0' }).publish, true)
  const pre = releaseGate({ ...pub, pkg: { ...pkg, version: '0.2.0-beta.1' }, ref: 'refs/tags/v0.2.0-beta.1' })
  assert.equal(pre.distTag, 'next') // a pre-release never becomes what `npm install` picks
  // HQ today: private, so nothing runs, whatever else the run says
  for (const p of [{ ...pkg, private: true }, { ...pkg, private: 'true' }, { name: 'hq', version: '0.0.1', private: true }]) {
    const r = releaseGate({ ...pub, pkg: p, ref: 'refs/heads/main', repoPrivate: 'true' })
    assert.equal(r.publish, false); assert.equal(r.error, undefined); assert.match(r.message, /"private": true: nothing is published/)
  }
  const err = (o: object) => releaseGate({ ...pub, ...o }).error ?? ''
  assert.match(err({ ref: 'refs/tags/v0.0.9' }), /^the run is on refs\/tags\/v0\.0\.9, not on the tag v0\.1\.0/)
  assert.match(err({ ref: 'refs/heads/main', event: 'workflow_dispatch', confirm: '0.1.0' }), /not on the tag v0\.1\.0: .* and run the workflow from the tag$/)
  assert.match(err({ ref: 'refs/tags/0.1.0' }), /not on the tag v0\.1\.0/)
  assert.match(err({ event: 'workflow_dispatch', confirm: '0.1' }), /^the confirmation typed was "0\.1", not the version 0\.1\.0/)
  assert.match(err({ event: 'workflow_dispatch', confirm: undefined }), /^the confirmation typed was "", not/)
  assert.match(err({ event: 'workflow_dispatch', confirm: '0.1.0\n::warning::x' }), /typed was "0\.1\.0\\n::warning::x"/) // one line in the log
  assert.match(err({ event: 'push' }), /^this workflow publishes only from a GitHub Release or a manual run, not "push"/)
  assert.match(err({ repoPrivate: 'true' }), /this repository is private: npm makes provenance only for a public repository/)
  assert.match(err({ repoPrivate: '' }), /this repository is private/) // not known to be public: no publish
  assert.match(err({ pkg: { ...pkg, version: 'latest' }, ref: 'refs/tags/vlatest' }), /isn't a plain release version/)
})
