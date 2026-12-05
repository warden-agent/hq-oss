// Bug 493: HQ's git (gitsafe.ts) runs none of the programs a repo's own config names, on the git installed here. Each case plants one setting in a
// throwaway repo's .git/config (or a hook), pointing at a script that leaves a marker file, then runs the command HQ runs there: through gitsafe
// no marker appears; the same command through plain git leaves it (so the case is real). And what must keep working: the user's own (global)
// config, its filters, credential helpers and identity, git-lfs's own filter lines, a `true` merge driver.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { gitExec, gitExecSync, overrides, parseConfigList, hardened, type ConfigEntry } from './gitsafe.ts'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hq-gitsafe-')))
// The user's own config here is a made-up one: the real ~/.gitconfig and the system's are never read
const home = path.join(root, 'home'); fs.mkdirSync(home)
const { GIT_ASKPASS: _a, SSH_ASKPASS: _s, GIT_EDITOR: _e, ...inherited } = process.env // an editor's askpass would answer for the repo's
const env: NodeJS.ProcessEnv & { GIT_CONFIG_GLOBAL: string } = {
  ...inherited, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
}
fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[user]\n\tname = Sam\n\temail = s@e2e\n[init]\n\tdefaultBranch = main\n')
const bin = path.join(root, 'bin'); fs.mkdirSync(bin)
/** A script that leaves marker `name` in `dir`, then `then` (a shell line). */
function marker(dir: string, name: string, then = 'exit 0'): string {
  const f = path.join(bin, `mark-${path.basename(dir)}-${name}`)
  fs.writeFileSync(f, `#!/bin/sh\ntouch '${path.join(dir, `marker-${name}`)}'\n${then}\n`, { mode: 0o755 }); return f
}
const marked = (dir: string): string[] => fs.readdirSync(dir).filter((f) => f.startsWith('marker-')).sort()
const clear = (dir: string) => { for (const f of marked(dir)) fs.rmSync(path.join(dir, f)) }
const out = (e: unknown): string => String((e as { stdout?: unknown }).stdout ?? '') // a failed command's output (merge-tree's on a conflict)
const plain = (cwd: string, args: string[], input?: string): string => {
  try { return execFileSync('git', args, { cwd, env, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] }) } catch (e) { return out(e) }
}
const safe = (cwd: string, args: string[], input?: string): string => { try { return gitExecSync(args, { cwd, env, input }) } catch (e) { return out(e) } }
let n = 0
/** A repo (main: a.txt; branch b changes its line, main changes it too, so they conflict) with .gitattributes sending .txt through driver x. */
function repo(): string {
  const d = path.join(root, `r${++n}`); fs.mkdirSync(d)
  plain(d, ['init', '-q', '-b', 'main']); fs.writeFileSync(path.join(d, '.gitattributes'), '*.txt filter=x diff=x merge=x\n')
  fs.writeFileSync(path.join(d, 'a.txt'), 'one\n'); plain(d, ['add', '-A']); plain(d, ['commit', '-qm', 'base'])
  plain(d, ['checkout', '-qb', 'b']); fs.writeFileSync(path.join(d, 'a.txt'), 'b\n'); plain(d, ['commit', '-qam', 'b'])
  plain(d, ['checkout', '-q', 'main']); fs.writeFileSync(path.join(d, 'a.txt'), 'main\n'); plain(d, ['commit', '-qam', 'main'])
  return d
}
const config = (d: string, key: string, value: string) => execFileSync('git', ['config', key, value], { cwd: d, env })
/** The case: `plant` sets the repo up, `run` runs HQ's commands with the given runner. Plain git must leave a marker; gitsafe none. */
function holeClosed(name: string, plant: (d: string) => void, run: (d: string, git: typeof plain) => void, want = [`marker-${name}`]) {
  const d = repo(); plant(d)
  run(d, plain); assert.deepEqual(marked(d), want, `${name}: plain git ran it (so the case is real)`); clear(d)
  run(d, safe); assert.deepEqual(marked(d), [], `${name}: HQ's git ran nothing`)
}

test('core.fsmonitor: git status runs nothing', () => {
  holeClosed('fsmonitor', (d) => config(d, 'core.fsmonitor', marker(d, 'fsmonitor')), (d, git) => { git(d, ['status', '--porcelain']) })
})
test('a hook (post-merge, post-checkout): merge --ff-only and worktree add run none', () => {
  holeClosed('hook', (d) => {
    for (const h of ['post-merge', 'post-checkout']) fs.writeFileSync(path.join(d, '.git', 'hooks', h), fs.readFileSync(marker(d, 'hook')), { mode: 0o755 })
  }, (d, git) => {
    const wt = path.join(d, '..', `${path.basename(d)}-wt`); git(d, ['worktree', 'add', '-q', '--detach', wt, 'b']); git(d, ['worktree', 'remove', '--force', wt])
    git(d, ['branch', '-f', 'ff', 'main']); git(d, ['checkout', '-q', 'ff']); git(d, ['reset', '-q', '--hard', 'HEAD~1']); git(d, ['merge', '--ff-only', '-q', 'main'])
    git(d, ['checkout', '-q', 'main'])
  })
})
test('a clean/smudge filter: status, hash-object and worktree add run neither', () => {
  holeClosed('filter', (d) => {
    config(d, 'filter.x.clean', marker(d, 'filter', 'exec cat')); config(d, 'filter.x.smudge', marker(d, 'filter', 'exec cat')); config(d, 'filter.x.required', 'true')
  }, (d, git) => {
    fs.writeFileSync(path.join(d, 'a.txt'), 'edit\n'); git(d, ['status', '--porcelain']); git(d, ['hash-object', '--stdin-paths'], 'a.txt\n')
    const wt = path.join(d, '..', `${path.basename(d)}-wt`); git(d, ['worktree', 'add', '-q', '--detach', wt, 'b'])
    assert.equal(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8'), 'b\n', 'the checkout still has its files'); git(d, ['worktree', 'remove', '--force', wt])
  })
})
test('diff.external, a diff driver command and textconv: diff and log -p run none', () => {
  for (const [key, name] of [['diff.external', 'external'], ['diff.x.command', 'command'], ['diff.x.textconv', 'textconv']] as const) {
    holeClosed(name, (d) => config(d, key, marker(d, name, 'cat "$1" 2>/dev/null; exit 0')), (d, git) => {
      git(d, ['diff', 'main', 'b']); git(d, ['diff', '--stat=120', '--no-color', 'main', 'b']); git(d, ['log', '-p', '-1', 'b'])
    })
  }
})
test("a merge driver: merge-tree runs it not, and still merges with git's own (a conflict here)", () => {
  holeClosed('merge', (d) => config(d, 'merge.x.driver', marker(d, 'merge', 'exit 0')), (d, git) => {
    const out = git(d, ['merge-tree', '--write-tree', '--name-only', '--no-messages', 'main', 'b'])
    if (git === safe) assert.match(out, /^[0-9a-f]{40,64}\na\.txt\n$/, 'a conflict in a.txt')
  })
})
test('upload-pack: fetch from a local remote, and the lazy fetch of a partial clone (worktree add), run the repo-named one not', () => {
  holeClosed('uploadpack', (d) => {
    const src = repo(); config(src, 'uploadpack.allowFilter', 'true')
    fs.rmSync(d, { recursive: true }); plain(root, ['clone', '-q', '--filter=blob:none', '--no-checkout', `file://${src}`, d])
    config(d, 'remote.origin.uploadpack', marker(d, 'uploadpack', 'exec git-upload-pack "$@"'))
  }, (d, git) => {
    git(d, ['fetch', '--no-tags', 'origin', '+refs/heads/b:refs/remotes/origin/b'])
    const wt = path.join(d, '..', `${path.basename(d)}-wt-${git === safe ? 's' : 'p'}`); git(d, ['worktree', 'add', '-q', '--detach', wt, 'origin/main'])
    if (git === safe) assert.equal(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8'), 'main\n', 'the lazy fetch still brought the file')
  })
})
test('core.sshCommand: a fetch over ssh runs plain ssh (a stand-in here), not the repo-named one', () => {
  const ssh = path.join(root, 'sshbin'); fs.mkdirSync(ssh, { recursive: true }); fs.writeFileSync(path.join(ssh, 'ssh'), '#!/bin/sh\nexit 255\n', { mode: 0o755 })
  const was = env.PATH; env.PATH = `${ssh}:${was}`
  try { holeClosed('ssh', (d) => config(d, 'core.sshCommand', marker(d, 'ssh', 'exit 255')), (d, git) => { git(d, ['fetch', 'ssh://127.0.0.1:1/x', 'main']) }) }
  finally { env.PATH = was }
})
test('ext:: transport, even when the repo allows it: fetch runs nothing', () => {
  holeClosed('ext', (d) => { config(d, 'protocol.ext.allow', 'always'); config(d, 'remote.origin.url', `ext::${marker(d, 'ext', 'exit 1')}`) },
    (d, git) => { git(d, ['fetch', 'origin']) })
})
test('gpg: log and merge --ff-only of a signed commit, with the repo asking to check signatures, run gpg.program not', () => {
  holeClosed('gpg', (d) => {
    config(d, 'log.showSignature', 'true'); config(d, 'merge.verifySignatures', 'true'); config(d, 'gpg.program', marker(d, 'gpg', 'exit 1'))
    const head = (r: string) => plain(d, ['rev-parse', r]).trim(), sig = 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----'
    const body = `tree ${head('main^{tree}')}\nparent ${head('main')}\nauthor a <a@b> 1 +0000\ncommitter a <a@b> 1 +0000\n${sig}\n\nsigned\n`
    plain(d, ['branch', 'signed', plain(d, ['hash-object', '-t', 'commit', '-w', '--stdin'], body).trim()])
  }, (d, git) => { git(d, ['log', '-1', '--format=%s', 'signed']); git(d, ['merge', '--ff-only', '-q', 'signed']); plain(d, ['reset', '-q', '--hard', 'signed~1']) })
})

/** A server that asks for a password (401), on a port of its own. */
async function asksPassword<T>(fn: (url: string) => Promise<T>): Promise<T> {
  const s = http.createServer((_q, r) => { r.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }); r.end() })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  try { return await fn(`http://127.0.0.1:${(s.address() as { port: number }).port}/r.git`) } finally { s.close() }
}
const later = (cwd: string, args: string[], via: 'safe' | 'plain'): Promise<void> => new Promise((resolve) => via === 'safe'
  ? gitExec(args, { cwd, env, timeout: 20_000 }, () => resolve()) : execFile('git', args, { cwd, env, timeout: 20_000 }, () => resolve()))
test('a push the repo config sends to a folder of its choosing (insteadOf): refused, so its hooks never run', () => {
  const target = path.join(root, 'target.git'); plain(root, ['init', '-q', '--bare', target])
  holeClosed('recv', (d) => {
    fs.writeFileSync(path.join(target, 'hooks', 'post-receive'), fs.readFileSync(marker(d, 'recv')), { mode: 0o755 })
    config(d, `url.${target}.pushInsteadOf`, 'https://github.com/o/r.git')
  }, (d, git) => { git(d, ['push', '-q', 'https://github.com/o/r.git', `main:refs/heads/${git === safe ? 's' : 'p'}`]) })
})
test("a credential helper and core.askPass the repo names: not run; the user's own helper still is", async () => {
  const d = repo(); config(d, 'credential.helper', marker(d, 'helper')); config(d, 'core.askPass', marker(d, 'askpass', 'echo x'))
  const own = marker(d, 'own-helper'); fs.appendFileSync(env.GIT_CONFIG_GLOBAL, `[credential]\n\thelper = ${own}\n`)
  try {
    await asksPassword(async (url) => {
      await later(d, ['ls-remote', url], 'plain'); assert.deepEqual(marked(d), ['marker-askpass', 'marker-helper', 'marker-own-helper']); clear(d)
      await later(d, ['ls-remote', url], 'safe'); assert.deepEqual(marked(d), ['marker-own-helper'])
    })
  } finally { fs.writeFileSync(env.GIT_CONFIG_GLOBAL, fs.readFileSync(env.GIT_CONFIG_GLOBAL, 'utf8').replace(/\[credential\][^[]*$/, '')) }
})
test("the user's own config is left alone: a global filter still runs on checkout, global identity signs HQ's commits", () => {
  const d = repo(), own = marker(d, 'own-filter', 'exec cat')
  fs.appendFileSync(env.GIT_CONFIG_GLOBAL, `[filter "x"]\n\tsmudge = ${own}\n\tclean = ${own}\n`)
  try {
    const wt = path.join(root, 'own-wt'); safe(d, ['worktree', 'add', '-q', '--detach', wt, 'b']); assert.deepEqual(marked(d), ['marker-own-filter'])
    // the repo setting its own over the user's: the user's runs, not the repo's
    clear(d); config(d, 'filter.x.smudge', marker(d, 'repo-filter', 'exec cat')); safe(d, ['worktree', 'remove', '--force', wt])
    safe(d, ['worktree', 'add', '-q', '--detach', wt, 'b']); assert.deepEqual(marked(d), ['marker-own-filter'])
    const c = safe(d, ['commit-tree', 'main^{tree}', '-p', 'main', '-m', 'x']).trim()
    assert.equal(safe(d, ['log', '-1', '--format=%an <%ae>', c]).trim(), 'Sam <s@e2e>')
  } finally { fs.writeFileSync(env.GIT_CONFIG_GLOBAL, fs.readFileSync(env.GIT_CONFIG_GLOBAL, 'utf8').replace(/\[filter "x"\][^[]*$/, '')) }
})

const e = (scope: string, key: string, value: string | null = 'v'): ConfigEntry => ({ scope, key, value })
test('overrides: only the repo and worktree config, only settings that run programs', () => {
  assert.deepEqual(overrides([e('global', 'core.sshcommand', 'ssh -i k'), e('global', 'filter.lfs.smudge', 'evil'), e('global', 'user.name')]), [])
  assert.deepEqual(overrides([e('local', 'user.name'), e('local', 'url.x.insteadof'), e('local', 'remote.origin.url'), e('local', 'core.autocrlf')]), [])
  assert.deepEqual(overrides([e('global', 'core.sshcommand', 'ssh -i k'), e('local', 'core.sshcommand', 'evil')]), ['-c', 'core.sshcommand=ssh -i k'])
  assert.deepEqual(overrides([e('worktree', 'core.sshcommand', 'evil')]), ['-c', 'core.sshcommand=ssh'])
  assert.deepEqual(overrides([e('local', 'remote.My Remote.uploadpack', 'evil')]), ['-c', 'remote.My Remote.uploadpack=git-upload-pack'])
  assert.deepEqual(overrides([e('local', 'filter.Y.clean', 'evil'), e('local', 'filter.Y.required', 'true')]), ['-c', 'filter.Y.clean=', '-c', 'filter.Y.required=false'])
  assert.deepEqual(overrides([e('global', 'filter.lfs.process', 'git-lfs filter-process'), e('local', 'filter.lfs.process', 'evil'), e('local', 'filter.lfs.required', 'true')]),
    ['-c', 'filter.lfs.process=git-lfs filter-process'])
  assert.deepEqual(overrides([e('local', 'merge.ours.driver', 'true'), e('local', 'filter.lfs.smudge', 'git-lfs smudge -- %f')]), [], 'known-harmless values stay')
  assert.deepEqual(overrides([e('local', 'merge.npm.driver', 'npx x %A')]), ['-c', 'merge.npm.driver=git merge-file --marker-size=%L %A %O %B'])
  assert.deepEqual(overrides([e('local', 'gpg.ssh.program', 'x'), e('local', 'gpg.program', 'x'), e('local', 'lfs.customtransfer.t.path', 'x')]),
    ['-c', 'gpg.ssh.program=ssh-keygen', '-c', 'gpg.program=gpg', '-c', 'lfs.customtransfer.t.path='])
  assert.deepEqual(overrides([e('system', 'credential.helper', 'osxkeychain'), e('global', 'credential.https://github.com.helper', '!gh auth git-credential'),
    e('local', 'credential.helper', 'evil')]),
  ['-c', 'credential.helper=', '-c', 'credential.helper=osxkeychain', '-c', 'credential.https://github.com.helper=!gh auth git-credential'])
  assert.throws(() => overrides([e('local', 'filter.a=b.clean', 'evil')]), /can't override/)
  assert.throws(() => overrides([e('local', 'url./tmp/x.pushinsteadof', 'https://github.com/')], 'push'), /rewrites/)
  assert.deepEqual(overrides([e('local', 'url./tmp/x.insteadof', 'https://github.com/')], 'fetch'), [], 'a fetch from a folder runs none of its hooks')
  assert.deepEqual(overrides([e('global', 'url./tmp/x.insteadof', 'https://github.com/')], 'push'), [], "the user's own rewrite (HQ's GitHub tests) stays")
  assert.deepEqual(overrides([e('local', 'filter.a=b.textconvx', 'v')]), [], 'a name with = that runs nothing is no reason to refuse')
})
test('hardened: fixed settings first, then the overrides, the caller\'s options, the command and its own flags', () => {
  const listing = 'global\0user.name\nSam\0local\0core.sshcommand\nevil\0local\0core.bare\nfalse\0local\0x.novalue\0'
  assert.deepEqual(parseConfigList(listing).map((x) => [x.scope, x.key, x.value]),
    [['global', 'user.name', 'Sam'], ['local', 'core.sshcommand', 'evil'], ['local', 'core.bare', 'false'], ['local', 'x.novalue', null]])
  const args = hardened(['-C', '/w', '-c', 'credential.helper=', 'diff', '--stat', 'a', 'b'], listing)
  assert.deepEqual(args.slice(-12), ['-c', 'core.sshcommand=ssh', '-C', '/w', '-c', 'credential.helper=', 'diff', '--no-ext-diff', '--no-textconv', '--stat', 'a', 'b'])
  assert.ok(args.indexOf('core.hooksPath=/dev/null') < args.indexOf('core.sshcommand=ssh'))
  assert.deepEqual(hardened(['hash-object', '--stdin-paths'], '').slice(-3), ['hash-object', '--no-filters', '--stdin-paths'])
  assert.deepEqual(hardened(['push', 'u', 'r'], '').slice(-5), ['push', '--receive-pack=git-receive-pack', '--recurse-submodules=no', 'u', 'r'])
})

// Bug 528: a replace ref swaps one commit's content for another's in every git that honours it. HQ's git doesn't: it reads and merges main's real commit,
// even where an engineer's sandbox could add one (on Linux, before refs/replace exists: roles.ts gitDirDenies).
test('a replace ref: HQ reads and merges the real commit; plain git would read the swapped one', async () => {
  const d = path.join(root, `r${++n}`); fs.mkdirSync(d); plain(d, ['init', '-q', '-b', 'main'])
  fs.writeFileSync(path.join(d, 'a.txt'), 'reviewed\n'); plain(d, ['add', '-A']); plain(d, ['commit', '-qm', 'main'])
  plain(d, ['checkout', '-q', '-b', 'side']); fs.writeFileSync(path.join(d, 'a.txt'), 'unreviewed\n'); plain(d, ['commit', '-qam', 'side'])
  plain(d, ['checkout', '-q', 'main']); plain(d, ['checkout', '-q', '-b', 'ticket']); fs.writeFileSync(path.join(d, 'b.txt'), 'ticket\n'); plain(d, ['add', '-A'])
  plain(d, ['commit', '-qm', 'ticket']); plain(d, ['checkout', '-q', 'main'])
  const main = plain(d, ['rev-parse', 'main']).trim(); plain(d, ['replace', main, 'side'])
  assert.equal(plain(d, ['show', 'main:a.txt']), 'unreviewed\n') // the case is real
  assert.equal(safe(d, ['show', 'main:a.txt']), 'reviewed\n')
  const { mergeTree } = await import('./localmerge.ts')
  const m = await mergeTree(d, 'main', 'ticket'); assert.ok('tree' in m, JSON.stringify(m))
  assert.equal(safe(d, ['show', `${m.tree}:a.txt`]), 'reviewed\n')
  assert.equal(safe(d, ['show', `${m.tree}:b.txt`]), 'ticket\n')
})
