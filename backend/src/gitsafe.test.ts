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
import { allButSubmodules, gitExec, gitExecSync, overrides, parseConfigList, hardened, pins, redirects, FIXED, PER_COMMAND, NETWORK, type ConfigEntry } from './gitsafe.ts'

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
  assert.throws(() => overrides([e('local', 'url./tmp/x.pushinsteadof', 'https://github.com/')], 'push'), /won't push from here.*url\.\/tmp\/x\.pushinsteadof/)
  assert.deepEqual(overrides([e('global', 'url./tmp/x.insteadof', 'https://github.com/')], 'push'), [], "the user's own rewrite (HQ's GitHub tests) stays")
  assert.deepEqual(overrides([e('local', 'filter.a=b.textconvx', 'v')]), [], 'a name with = that runs nothing is no reason to refuse')
})
test('hardened: fixed settings first, then the overrides, the caller\'s options, the command and its own flags', () => {
  const listing = 'global\0user.name\nSam\0local\0core.sshcommand\nevil\0local\0core.bare\nfalse\0local\0x.novalue\0'
  assert.deepEqual(parseConfigList(listing).map((x) => [x.scope, x.key, x.value]),
    [['global', 'user.name', 'Sam'], ['local', 'core.sshcommand', 'evil'], ['local', 'core.bare', 'false'], ['local', 'x.novalue', null]])
  const args = hardened(['-C', '/w', '-c', 'credential.helper=', 'diff', '--stat', 'a', 'b'], listing)
  const pinned = pins(parseConfigList(listing)) // Bug 553: after the overrides, before the caller's options
  assert.deepEqual(args.slice(-(14 + pinned.length)), ['-c', 'core.sshcommand=ssh', ...pinned, '-C', '/w', '-c', 'credential.helper=', 'diff', '--no-ext-diff', '--no-textconv',
    '--submodule=short', '--ignore-submodules=dirty', '--stat', 'a', 'b'])
  assert.deepEqual(hardened(['status', '--porcelain'], '').slice(-3), ['status', '--ignore-submodules=dirty', '--porcelain']) // Bug 582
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

// Bug 542: settings in the repo's own config that move git's traffic (a proxy, TLS checks off, its own CA, an address rewrite, a remote named after an
// address) would take HQ's GitHub login with them. HQ refuses its network commands there; everything else, and the user's own config, is untouched.
test('redirects: which of the repo\'s own settings move git\'s traffic', () => {
  const moving = ['http.proxy', 'http.sslverify', 'http.sslcainfo', 'http.sslcapath', 'http.curloptresolve', 'http.pinnedpubkey', 'http.extraheader',
    'http.cookiefile', 'http.savecookies', 'http.sslbackend', 'http.proxysslcainfo', 'http.https://github.com/.proxy', 'http.https://*.com.sslverify',
    'url.http://x/.insteadof', 'url.http://x/.pushinsteadof', 'remote.https://github.com/o/r.git.url', 'remote.git@github.com:o/r.git.pushurl',
    'remote./tmp/r.git.url', 'remote...url', 'remote.https://github.com/o/r.git.proxy']
  for (const k of moving) {
    assert.deepEqual(redirects([e('local', k)]), [k], k)
    assert.deepEqual(redirects([e('worktree', k)]), [k], `${k} (worktree)`)
    assert.deepEqual(redirects([e('global', k), e('system', k), e('command', k)]), [], `${k}: the user's own stays`)
  }
  const harmless = ['http.postbuffer', 'http.version', 'http.lowspeedlimit', 'http.lowspeedtime', 'http.https://github.com/.postbuffer',
    'remote.origin.url', 'remote.origin.proxy', 'remote.up/stream.url', 'remote.origin.fetch', 'core.autocrlf', 'user.name', 'httpx.proxy']
  for (const k of harmless) assert.deepEqual(redirects([e('local', k)]), [], k)
  assert.deepEqual(redirects([e('local', 'http.proxy'), e('local', 'http.proxy')]), ['http.proxy'], 'each key once')
})
test('overrides: a network command is refused where the repo redirects git, any other command runs as before', () => {
  const hostile = [e('local', 'http.proxy', 'http://127.0.0.1:9'), e('local', 'http.sslverify', 'false')]
  for (const cmd of NETWORK) assert.throws(() => overrides(hostile, cmd), new RegExp(`won't ${cmd === 'push' ? 'push' : 'fetch'} from here.*http\\.proxy, http\\.sslverify`))
  for (const cmd of ['status', 'remote', 'rev-parse', 'merge', 'worktree', 'diff', null]) assert.deepEqual(overrides(hostile, cmd), [], String(cmd))
  const many = ['a', 'b', 'c', 'd', 'e'].map((x) => e('local', `url.http://${x}/.insteadof`))
  assert.throws(() => overrides(many, 'fetch'), /\(url\.http:\/\/a\/\.insteadof, url\.http:\/\/b\/\.insteadof, url\.http:\/\/c\/\.insteadof and 2 more\)/)
  assert.throws(() => overrides([e('local', `http.https://${'x'.repeat(200)}/.proxy`)], 'fetch'), (err: Error) => err.message.length < 400)
  assert.deepEqual(overrides([e('global', 'http.proxy', 'http://corp:3128'), e('local', 'http.postbuffer', '524288000')], 'fetch'), [])
})

/** A stand-in for someone else's server, on a port of its own: it records what reaches it (a proxy CONNECT or a plain request) and turns it away. */
async function recorder<T>(fn: (base: string, seen: string[]) => Promise<T>): Promise<T> {
  const seen: string[] = []
  const s = http.createServer((q, r) => { seen.push(`${q.method} ${q.url}`); r.writeHead(403); r.end() })
  s.on('connect', (q, sock) => { seen.push(`CONNECT ${q.url}`); sock.end('HTTP/1.1 403 No\r\n\r\n') })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  try { return await fn(`http://127.0.0.1:${(s.address() as { port: number }).port}`, seen) } finally { s.closeAllConnections(); s.close() }
}
const FAR = 'https://github.invalid/o/r.git' // never resolves: a call that slips through goes nowhere
test("the repo's own proxy, TLS settings, rewrite or address-named remote: plain git goes to that server, HQ's fetch and push go nowhere", async () => {
  await recorder(async (base, seen) => {
    const cases: [string, [string, string][]][] = [
      ['proxy, TLS checks off', [['http.proxy', base], ['http.sslVerify', 'false']]],
      ['proxy, its own CA file', [['http.proxy', base], ['http.sslCAInfo', path.join(root, 'ca.pem')]]],
      ['a proxy for github addresses only', [['http.https://github.invalid/.proxy', base]]],
      ['a rewrite on fetch', [[`url.${base}/.insteadOf`, 'https://github.invalid/']]],
      ['a remote named after the address', [[`remote.${FAR}.url`, `${base}/r.git`]]],
    ]
    for (const [name, settings] of cases) {
      const d = repo(); for (const [k, v] of settings) config(d, k, v)
      for (const args of [['ls-remote', FAR], ['fetch', FAR, 'main'], ['push', FAR, 'main:refs/heads/x']]) {
        seen.length = 0; await later(d, args, 'plain'); assert.ok(seen.length > 0, `${name}, ${args[0]}: plain git reached the stand-in (so the case is real)`)
        seen.length = 0
        const err = await new Promise<string>((res) => gitExec(args, { cwd: d, env, timeout: 20_000 }, (x, _o, errOut) => res(x ? errOut : 'ran')))
        assert.match(err, /won't (fetch|push) from here: this repo's own git config changes where git connects/, `${name}, ${args[0]}`)
        assert.deepEqual(seen, [], `${name}, ${args[0]}: HQ's git reached nothing`)
      }
      assert.match(safe(d, ['remote', 'get-url', 'origin']) + safe(d, ['status', '--porcelain']) + safe(d, ['rev-parse', 'main']), /[0-9a-f]{40}/,
        `${name}: HQ's local commands still run there`)
    }
  })
})
test("what still works: the user's own proxy, harmless http settings in the repo, a local fetch", async () => {
  await recorder(async (base, seen) => {
    const d = repo(); config(d, 'remote.origin.url', FAR)
    fs.appendFileSync(env.GIT_CONFIG_GLOBAL, `[http]\n\tproxy = ${base}\n`)
    try {
      seen.length = 0; await later(d, ['ls-remote', FAR], 'safe'); assert.deepEqual(seen, ['CONNECT github.invalid:443'], "the user's own proxy is used")
    } finally { fs.writeFileSync(env.GIT_CONFIG_GLOBAL, fs.readFileSync(env.GIT_CONFIG_GLOBAL, 'utf8').replace(/\[http\][^[]*$/, '')) }
  })
  const bare = path.join(root, 'b542-bare.git'); plain(root, ['init', '-q', '--bare', bare])
  const d = repo(); config(d, 'http.postBuffer', '524288000'); config(d, 'http.version', 'HTTP/1.1'); config(d, 'remote.up/stream.url', bare)
  gitExecSync(['push', '-q', bare, 'main:refs/heads/main'], { cwd: d, env })
  gitExecSync(['fetch', '-q', bare, '+refs/heads/main:refs/remotes/origin/main'], { cwd: d, env })
  gitExecSync(['fetch', '-q', '.', 'refs/remotes/origin/main:refs/heads/copy'], { cwd: d, env })
  assert.equal(safe(d, ['rev-parse', 'copy']), safe(d, ['rev-parse', 'main']))
  assert.match(safe(d, ['ls-remote', bare]), /refs\/heads\/main/)
})

// Bug 553: HQ reads the folder's config, then runs the command: two git processes, each reading the files again. Settings with one fixed name are on the
// command line whatever the read found (pins). Each case here makes the change land in that gap on purpose: the read is taken first, then the setting is
// planted, then the command runs with what the read gave. A command line built the old way (the read's overrides only) runs it.
test('pins: the user\'s own value or git\'s default, whatever the repo sets; GIT_SSH and GIT_SSH_COMMAND left as they are', () => {
  const val = (args: string[], key: string) => args.filter((a, i) => args[i - 1] === '-c' && a.startsWith(`${key}=`)).map((a) => a.slice(key.length + 1))
  const none = pins([])
  const defaults = [['core.sshcommand', 'ssh'], ['gpg.program', 'gpg'], ['gpg.openpgp.program', 'gpg'], ['gpg.x509.program', 'gpgsm'], ['gpg.ssh.program', 'ssh-keygen'],
    ['submodule.recurse', 'false']] as const
  for (const [k, v] of defaults) assert.deepEqual(val(none, k), [v], k)
  assert.deepEqual(pins([e('local', 'core.sshcommand', 'evil'), e('worktree', 'gpg.program', 'evil'), e('local', 'submodule.recurse', 'true')]), none, 'the repo\'s own count for nothing')
  const own = pins([e('system', 'gpg.program', 'gpg1'), e('global', 'gpg.openpgp.program', '/opt/gpg2'), e('global', 'core.sshcommand', 'ssh -i k'),
    e('command', 'submodule.recurse', null), e('local', 'gpg.program', 'evil')])
  assert.deepEqual([val(own, 'gpg.program'), val(own, 'gpg.openpgp.program'), val(own, 'core.sshcommand'), val(own, 'submodule.recurse')],
    [['/opt/gpg2'], ['/opt/gpg2'], ['ssh -i k'], ['true']], 'the user\'s own (the last one set of a setting with two names; no value: true)')
  for (const v of ['GIT_SSH', 'GIT_SSH_COMMAND']) assert.deepEqual(val(pins([], { [v]: '/x/ssh' }), 'core.sshcommand'), [], v)
})
test('a change between the read and the command: core.sshCommand and gpg.program planted in the gap run not', () => {
  const listing = (d: string) => execFileSync('git', [...FIXED, 'config', '--show-scope', '-z', '--list'], { cwd: d, env, encoding: 'utf8' })
  // the command line as it was built before: fixed settings and what the read found, no pins (these commands have no options before their word)
  const old = (args: string[], l: string) => [...FIXED, ...overrides(parseConfigList(l), args[0]!), args[0]!, ...(PER_COMMAND[args[0]!] ?? []), ...args.slice(1)]
  const ran = (d: string, args: string[], build: (a: string[], l: string, e: NodeJS.ProcessEnv) => string[]) => {
    const l = listing(d); plantings.get(d)!() // the read first, then the setting lands
    try { execFileSync('git', build(args, l, env), { cwd: d, env, stdio: 'ignore' }) } catch { /* ssh fails */ }
  }
  const plantings = new Map<string, () => void>()
  const ssh = path.join(root, 'sshbin553'); fs.mkdirSync(ssh, { recursive: true }); fs.writeFileSync(path.join(ssh, 'ssh'), '#!/bin/sh\nexit 255\n', { mode: 0o755 })
  const was = env.PATH; env.PATH = `${ssh}:${was}`
  try {
    const cases: [string, (d: string) => void, string[]][] = [
      ['ssh553', (d) => config(d, 'core.sshCommand', marker(d, 'ssh553', 'exit 255')), ['fetch', 'ssh://127.0.0.1:1/x', 'main']],
      ['gpg553', (d) => { config(d, 'merge.verifySignatures', 'true'); config(d, 'gpg.program', marker(d, 'gpg553', 'exit 1')) }, ['merge', '--ff-only', '-q', 'signed']],
    ]
    for (const [name, plant, args] of cases) {
      for (const [how, build] of [['old', old], ['now', hardened]] as const) {
        const d = repo(); signed(d); plantings.set(d, () => plant(d)); ran(d, args, build)
        assert.deepEqual(marked(d), how === 'old' ? [`marker-${name}`] : [], `${name}: ${how === 'old' ? 'the read alone missed it (so the case is real)' : 'pinned, it ran not'}`)
      }
    }
  } finally { env.PATH = was }
})
/** A commit on branch `signed` with a (made-up) signature, for merge.verifySignatures to check. */
function signed(d: string) {
  const head = (r: string) => plain(d, ['rev-parse', r]).trim(), sig = 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----'
  const body = `tree ${head('main^{tree}')}\nparent ${head('main')}\nauthor a <a@b> 1 +0000\ncommitter a <a@b> 1 +0000\n${sig}\n\nsigned\n`
  plain(d, ['branch', 'signed', plain(d, ['hash-object', '-t', 'commit', '-w', '--stdin'], body).trim()])
}
test("what the pins must not catch: the user's own ssh command and GIT_SSH still run, and a repo with none of these works as before", () => {
  const ssh = path.join(root, 'sshbin553b'); fs.mkdirSync(ssh, { recursive: true }); fs.writeFileSync(path.join(ssh, 'ssh'), '#!/bin/sh\nexit 255\n', { mode: 0o755 })
  const was = env.PATH; env.PATH = `${ssh}:${was}`
  const d = repo()
  try {
    fs.appendFileSync(env.GIT_CONFIG_GLOBAL, `[core]\n\tsshCommand = ${marker(d, 'own-ssh', 'exit 255')}\n`)
    try { safe(d, ['fetch', 'ssh://127.0.0.1:1/x', 'main']); assert.deepEqual(marked(d), ['marker-own-ssh']) }
    finally { fs.writeFileSync(env.GIT_CONFIG_GLOBAL, fs.readFileSync(env.GIT_CONFIG_GLOBAL, 'utf8').replace(/\[core\][^[]*$/, '')) }
    clear(d); env.GIT_SSH = marker(d, 'git-ssh', 'exit 255')
    try { safe(d, ['fetch', 'ssh://127.0.0.1:1/x', 'main']); assert.deepEqual(marked(d), ['marker-git-ssh']) } finally { delete env.GIT_SSH }
  } finally { env.PATH = was }
  clear(d); assert.equal(safe(d, ['merge', '--ff-only', '-q', 'b']), ''); assert.match(safe(d, ['status', '--porcelain']) + safe(d, ['log', '-1', '--format=%s']), /main/)
})
// Bug 553: the commands HQ runs in a test checkout, the one place a sandboxed program can still write while HQ's git runs (on a Mac, one a run left going
// can point the checkout's .git file at a folder of its own): with every setting of RULES and FIXED planted in the gap, ls-tree and grep run nothing.
test('a test checkout\'s .git pointed elsewhere between the read and the command: HQ\'s ls-tree and grep run nothing', () => {
  const d = repo(), wt = path.join(root, 'b553-wt'); plain(d, ['worktree', 'add', '-q', '--detach', wt, 'main'])
  const l = execFileSync('git', [...FIXED, 'config', '--show-scope', '-z', '--list'], { cwd: wt, env, encoding: 'utf8' })
  const evil = path.join(wt, 'evil.git'); fs.cpSync(path.join(d, '.git'), evil, { recursive: true }); fs.rmSync(path.join(evil, 'worktrees'), { recursive: true, force: true })
  const m = (k: string) => marker(d, k.replace(/\W/g, '_'))
  const keys = ['core.fsmonitor', 'core.sshCommand', 'core.alternateRefsCommand', 'filter.x.clean', 'filter.x.smudge', 'filter.x.process', 'diff.x.textconv', 'diff.x.command',
    'diff.external', 'merge.x.driver', 'gpg.program', 'core.pager', 'core.editor', 'sequence.editor', 'core.askPass', 'credential.helper', 'uploadpack.packObjectsHook']
  for (const k of keys) execFileSync('git', ['config', '-f', path.join(evil, 'config'), k, m(k)], { env })
  for (const [k, v] of [['submodule.recurse', 'true'], ['log.showSignature', 'true'], ['core.hooksPath', path.join(evil, 'hooks')], ['grep.fallbackToNoIndex', 'true']]) {
    execFileSync('git', ['config', '-f', path.join(evil, 'config'), k!, v!], { env })
  }
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${evil}\n`); fs.appendFileSync(path.join(wt, 'a.txt'), 'changed\n')
  for (const args of [['--no-optional-locks', '-c', 'core.quotepath=off', 'ls-tree', '-r', '--name-only', 'HEAD'], ['-C', wt, 'grep', '-I', '-l', '-z', '-w', '-F', '-e', '3000', '--', '.'],
    ['-C', wt, 'grep', '-I', '--null', '-w', '-F', '-e', 'PORT', '--', '.']]) {
    for (const build of [(a: string[]) => a, (a: string[]) => hardened(a, l, env)]) {
      try { execFileSync('git', build(args), { cwd: wt, env, stdio: 'ignore' }) } catch { /* grep finds nothing: exit 1 */ }
      if (build(['x']).length > 1) continue
      if (args.includes('grep')) assert.ok(marked(d).includes('marker-core_fsmonitor'), 'plain git grep ran the planted fsmonitor (so the case is real)')
      clear(d)
    }
  }
  assert.deepEqual(marked(d), [])
})

// Bug 582: a submodule's own config is out of gitsafe's read (its `.git` file sits in the worktree, its git folder in `<git dir>/modules`), and git runs
// a second git there: status, a worktree diff and `add -A` ask it whether its files changed (running its clean filter), and `--submodule=diff` (here
// the caller's own -c, as a user's ~/.gitconfig would set it) diffs it there with its own diff program. In an engineer-like linked worktree.
function withSubmodule(): { sup: string; wt: string; sub: string } {
  const src = path.join(root, `b582src${++n}`), sup = path.join(root, `b582sup${n}`), wt = path.join(root, `b582wt${n}`); fs.mkdirSync(src); fs.mkdirSync(sup)
  plain(src, ['init', '-q', '-b', 'main']); fs.writeFileSync(path.join(src, '.gitattributes'), 'f.txt filter=s diff=s\n'); fs.writeFileSync(path.join(src, 'f.txt'), 'hi\n')
  plain(src, ['add', '-A']); plain(src, ['commit', '-qm', 'sub'])
  plain(sup, ['init', '-q', '-b', 'main']); fs.writeFileSync(path.join(sup, 'a.txt'), 'a\n'); plain(sup, ['add', '-A']); plain(sup, ['commit', '-qm', 'one'])
  plain(sup, ['-c', 'protocol.file.allow=always', 'submodule', '-q', 'add', src, 'lib']); plain(sup, ['commit', '-qm', 'lib'])
  plain(sup, ['worktree', 'add', '-q', '-b', 'eng', wt]); plain(wt, ['-c', 'protocol.file.allow=always', 'submodule', '-q', 'update', '--init'])
  return { sup, wt, sub: path.join(wt, 'lib') }
}
test("a submodule's own filter and diff program: HQ's status, worktree diff, add (all but submodules), diff/log/show run neither", () => {
  const { wt, sub } = withSubmodule()
  for (const k of ['filter.s.clean', 'diff.external', 'diff.s.textconv']) config(sub, k, marker(wt, 'sub', k === 'filter.s.clean' ? 'exec cat' : 'exit 0'))
  // a submodule moved to a new commit on branch `moved`, for the diffs
  fs.writeFileSync(path.join(sub, 'g.txt'), 'g\n'); plain(sub, ['add', 'g.txt']); plain(sub, ['commit', '-qm', 'two']); plain(wt, ['checkout', '-qb', 'moved'])
  plain(wt, ['add', 'lib']); plain(wt, ['commit', '-qm', 'moved']); plain(wt, ['checkout', '-q', 'eng']); plain(wt, ['submodule', '-q', 'update'])
  const touch = () => fs.writeFileSync(path.join(sub, 'f.txt'), 'ho\n') // same size, new time: git must read it again, through the filter
  const cases: string[][] = [['status', '--porcelain'], ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], ['diff', '--name-only', 'HEAD'],
    ['-c', 'diff.submodule=diff', 'diff', 'eng', 'moved'], ['-c', 'diff.submodule=diff', 'log', '-p', '-1', 'moved'], ['-c', 'diff.submodule=diff', 'show', 'moved']]
  for (const args of cases) {
    touch(); clear(wt); plain(wt, args); assert.deepEqual(marked(wt), ['marker-sub'], `plain git ${args.join(' ')} ran it (so the case is real)`)
    touch(); clear(wt); safe(wt, args); assert.deepEqual(marked(wt), [], `HQ's git ${args.join(' ')} ran nothing`)
  }
  touch(); clear(wt); plain(wt, ['add', '-A', '--dry-run']); assert.deepEqual(marked(wt), ['marker-sub'], 'plain add -A ran it')
  touch(); clear(wt); fs.writeFileSync(path.join(wt, 'n.txt'), 'n\n')
  safe(wt, ['add', '-A', '--', ...allButSubmodules(safe(wt, ['ls-files', '-s', '-z']))]); assert.deepEqual(marked(wt), [], 'HQ\'s add ran nothing')
  assert.equal(safe(wt, ['diff', '--cached', '--name-only']), 'n.txt\n', 'the ordinary file is staged')
})
test('what the submodule rule must not catch: ordinary changes, and a submodule moved to another commit, still show; a project with one still works', () => {
  const { sup, wt, sub } = withSubmodule()
  assert.equal(safe(wt, ['status', '--porcelain']), '', 'a clean worktree with a submodule is clean')
  fs.writeFileSync(path.join(wt, 'a.txt'), 'b\n'); fs.writeFileSync(path.join(sub, 'f.txt'), 'changed inside\n')
  assert.equal(safe(wt, ['status', '--porcelain']), ' M a.txt\n', 'changes inside a submodule are its own business: not listed')
  fs.writeFileSync(path.join(sub, 'g.txt'), 'g\n'); plain(sub, ['add', 'g.txt']); plain(sub, ['commit', '-qm', 'two'])
  assert.equal(safe(wt, ['status', '--porcelain']), ' M a.txt\n M lib\n', 'a submodule moved to another commit is listed')
  assert.equal(safe(wt, ['diff', '--name-only', 'HEAD']), 'a.txt\nlib\n')
  safe(wt, ['add', '-A', '--', ...allButSubmodules(safe(wt, ['ls-files', '-s', '-z']))])
  assert.equal(safe(wt, ['diff', '--cached', '--name-only']), 'a.txt\n', 'add stages all but the submodule')
  safe(wt, ['commit', '-qm', 'work']); safe(wt, ['add', 'lib']); safe(wt, ['commit', '-qm', 'move lib'])
  assert.match(safe(wt, ['diff', 'main', 'eng']), /-Subproject commit [0-9a-f]{40}\n\+Subproject commit [0-9a-f]{40}/, "git's own submodule line in a diff")
  assert.equal(safe(wt, ['diff', '--stat', 'main', 'eng']).trim().split('\n').length, 3)
  assert.equal(safe(sup, ['merge', '--ff-only', '-q', 'eng']), ''); assert.equal(safe(sup, ['rev-parse', 'HEAD']), safe(wt, ['rev-parse', 'HEAD']))
  assert.equal(safe(sup, ['status', '--porcelain']), ' M lib\n', "main's own checkout of the submodule wasn't moved (HQ never recurses)")
})
test('allButSubmodules: every submodule left out by its literal path, from the top', () => {
  assert.deepEqual(allButSubmodules(''), ['.'])
  const ls = ['100644 aa 0\ta.txt', '160000 bb 0\tlib/x (1)', '160000 cc 0\t:odd*', '100644 dd 0\tlib2', ''].join('\0')
  assert.deepEqual(allButSubmodules(ls), ['.', ':(top,literal,exclude)lib/x (1)', ':(top,literal,exclude):odd*'])
})
