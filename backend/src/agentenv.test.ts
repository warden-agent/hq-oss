// Bug 494: agents start with a clean environment. launch.sh is run here by the bash agents run it with, with a planted environment of made-up values.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { AGENT_ENV, cleanStart, heldNames, keeps, QUIET, quietEnv, SANDBOX_HIDDEN, userNames } from './agentenv.ts'
import * as tmux from './tmux.ts'
import { shellEnvNames } from './tmux.ts'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-b494-'))
/** What an agent's Claude Code gets when launch.sh runs in a terminal with `env`: launch.sh as agents.ts writes it, its command printing the environment. */
function started(env: Record<string, string>, own: Record<string, string> = {}, extra: string[] = []): Record<string, string> {
  const file = path.join(root, `launch-${Math.random().toString(36).slice(2)}.sh`), out = `${file}.out`, show = `${file}.cjs`
  fs.writeFileSync(show, `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env))`)
  const lines = ['#!/bin/bash', ...Object.entries(own).map(([k, v]) => `export ${k}='${v}'`), ...cleanStart(Object.keys(own), `'${process.execPath}' '${show}'`, extra)]
  fs.writeFileSync(file, lines.join('\n') + '\n')
  execFileSync('/bin/bash', [file], { env })
  return JSON.parse(fs.readFileSync(out, 'utf8'))
}
const SHELL = { HOME: '/home/u', USER: 'u', LOGNAME: 'u', PATH: '/usr/bin:/bin', SHELL: '/bin/zsh', LANG: 'en_US.UTF-8', LC_CTYPE: 'UTF-8', TERM: 'tmux-256color',
  TMUX: '/tmp/x/default,1,0', TMPDIR: '/var/folders/x/T/', HTTPS_PROXY: 'http://proxy.example:3128', NODE_EXTRA_CA_CERTS: '/etc/corp.pem', RUSTUP_HOME: '/opt/rustup',
  NVM_DIR: '/home/u/.nvm', JAVA_HOME: '/opt/jdk', XDG_CONFIG_HOME: '/home/u/.config', ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_API_KEY: 'sk-made-up-494',
  CLAUDE_CONFIG_DIR: '/home/u/.claude-work', DISABLE_TELEMETRY: '1' }
const SECRETS = { NPM_TOKEN: 'npm_madeup494', OPENAI_API_KEY: 'sk-openai-madeup', DATABASE_URL: 'postgres://u:pw494@db/app', AWS_SECRET_ACCESS_KEY: 'aws-madeup',
  AWS_ACCESS_KEY_ID: 'AKIAMADEUP', GH_TOKEN: 'ghp_madeup', SSH_AUTH_SOCK: '/tmp/ssh-x/agent.1', VSCODE_GIT_IPC_AUTH_TOKEN: 'vsc-madeup', GIT_SSH_COMMAND: 'ssh -i k',
  npm_config__authToken: 'npm-cfg-madeup', CLAUDE_CODE_SESSION_ID: 'parent-session', CLAUDE_CODE_MESSAGING_TOKEN: 'parent-token', CLAUDE_EFFORT: 'xhigh',
  NODE_OPTIONS: '--require /tmp/evil.js', GOPROXY: 'direct', MULTI_LINE_SECRET: 'line1\nOTHER=line2' }

test('Bug 494: an agent starts with the shell names its tools need and HQ\'s own, and none of the rest', () => {
  const got = started({ ...SHELL, ...SECRETS }, { HQ_AGENT_ID: 'eng-1', CLAUDE_CODE_TMPDIR: '/tmp/hqx-eng-1', PORT: '15400' })
  for (const [k, v] of Object.entries(SHELL)) assert.equal(got[k], v, k) // what must NOT be held back: login, PATH, terminal, proxy, certificates, toolchains
  assert.equal(got.HQ_AGENT_ID, 'eng-1'); assert.equal(got.CLAUDE_CODE_TMPDIR, '/tmp/hqx-eng-1'); assert.equal(got.PORT, '15400')
  for (const k of Object.keys(SECRETS)) assert.equal(got[k], undefined, k)
  assert.equal(got.OTHER, undefined, 'a line of a value is no setting of its own')
  assert.deepEqual(got.HQ_ENV_HELD!.split(',').sort(), Object.keys(SECRETS).sort(), 'names only, as heldNames says them')
  for (const v of Object.values(SECRETS)) assert.ok(!JSON.stringify(got).includes(v), `no value: ${v}`)
  assert.deepEqual(heldNames({ ...SHELL, ...SECRETS, PWD: '/x', SHLVL: '1' }, ['HQ_AGENT_ID'], []), Object.keys(SECRETS).sort(), 'the Events tab says the same')
})

test('Bug 494: values go on whole (line breaks, quotes, $), and HQ\'s own win over the terminal\'s', () => {
  const got = started({ PATH: '/usr/bin:/bin', LC_X: 'a\nb "c" $d `e`', HQ_AGENT_ID: 'from-the-shell' }, { HQ_AGENT_ID: 'eng-2' })
  assert.equal(got.LC_X, 'a\nb "c" $d `e`'); assert.equal(got.HQ_AGENT_ID, 'eng-2'); assert.equal(got.HQ_ENV_HELD, '')
})

test('Bug 494: Bedrock\'s and Vertex\'s logins go on only while Claude Code uses them; the sandbox hides every login from commands', () => {
  const aws = { AWS_ACCESS_KEY_ID: 'AKIAMADEUP', AWS_SECRET_ACCESS_KEY: 'madeup', AWS_REGION: 'us-east-1' }
  assert.equal(started({ PATH: '/bin', ...aws }).AWS_SECRET_ACCESS_KEY, undefined)
  const bedrock = started({ PATH: '/bin', ...aws, CLAUDE_CODE_USE_BEDROCK: '1' })
  for (const [k, v] of Object.entries(aws)) assert.equal(bedrock[k], v, k)
  assert.equal(started({ PATH: '/bin', GOOGLE_APPLICATION_CREDENTIALS: '/k.json' }).GOOGLE_APPLICATION_CREDENTIALS, undefined)
  assert.equal(started({ PATH: '/bin', GOOGLE_APPLICATION_CREDENTIALS: '/k.json', CLAUDE_CODE_USE_VERTEX: '1' }).GOOGLE_APPLICATION_CREDENTIALS, '/k.json')
  assert.equal(keeps('AWS_REGION', {}, []), false); assert.equal(keeps('AWS_REGION', { CLAUDE_CODE_USE_BEDROCK: '1' }, []), true)
  for (const n of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'AWS_BEARER_TOKEN_BEDROCK', 'GOOGLE_APPLICATION_CREDENTIALS',
    'HQ_AGENT_ID', 'HQ_BACKEND', 'HQ_TOKEN_FILE', 'GH_TOKEN', 'GITHUB_TOKEN']) assert.ok(SANDBOX_HIDDEN.includes(n), n)
  assert.ok(!SANDBOX_HIDDEN.some((n) => n.includes('*')), 'Claude Code\'s list takes whole names')
  for (const r of AGENT_ENV) assert.ok(r.why.length > 20, `${r.names[0]} says why`)
})

test('Bug 494: HQ_AGENT_ENV passes names on purpose (and NAME_* for a family); a typo stops HQ instead of breaking a build quietly', () => {
  assert.deepEqual(userNames('NPM_TOKEN, MY_*  DATABASE_URL,'), ['NPM_TOKEN', 'MY_*', 'DATABASE_URL']); assert.deepEqual(userNames(''), []); assert.deepEqual(userNames(undefined), [])
  assert.throws(() => userNames('NPM_TOKEN,$HOME'), /HQ_AGENT_ENV: "\$HOME" isn't a name of an environment variable/)
  assert.throws(() => userNames('A-B,*'), /"A-B", "\*" aren't names/)
  const got = started({ PATH: '/bin', NPM_TOKEN: 'npm_madeup', MY_ONE: '1', MY_TWO: '2', OTHER: 'x' }, {}, ['NPM_TOKEN', 'MY_*'])
  assert.equal(got.NPM_TOKEN, 'npm_madeup'); assert.equal(got.MY_ONE, '1'); assert.equal(got.MY_TWO, '2'); assert.equal(got.OTHER, undefined); assert.equal(got.HQ_ENV_HELD, 'OTHER')
  assert.deepEqual(heldNames({ NPM_TOKEN: '1', MY_ONE: '1', OTHER: '1' }, [], ['NPM_TOKEN', 'MY_*']), ['OTHER'])
})

test('Bug 494: the names of tmux\'s environment are read quote by quote: a line of a value that looks like a setting is no name of its own', async () => {
  const text = 'HOME="/h"; export HOME;\nMULTI="line1\nFAKE_NAME=x; export FAKE_NAME;\n\\"; export Q;\nline3"; export MULTI;\nunset SSH_AUTH_SOCK;\nE=""; export E;\n'
  assert.deepEqual(shellEnvNames(text), [['HOME', true], ['MULTI', true], ['SSH_AUTH_SOCK', false], ['E', true]])
  // On a tmux server of this test's own (through tmux.ts, which names its socket), started with a value that holds a line shaped like a setting
  const dir = fs.mkdtempSync('/tmp/hq494t-'); delete process.env.TMUX; delete process.env.TMUX_PANE; process.env.TMUX_TMPDIR = dir
  process.env.B494_WEIRD = 'a "b" \\ $c\nNOT_A_NAME=1; export NOT_A_NAME;\nend'
  try { await tmux.tmux('-V') } catch { return } // no tmux here
  try {
    tmux.prepareSocket(); await tmux.newSession('b494', 'sleep 30', { cwd: dir })
    const names = await tmux.paneEnvNames('b494')
    assert.ok(names.includes('B494_WEIRD') && names.includes('PATH'), names.join(' ')); assert.ok(!names.includes('NOT_A_NAME'), names.join(' '))
  } finally { await tmux.tmux('kill-server').catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); delete process.env.B494_WEIRD }
})

test('Bug 523: HQ sets none of Claude Code\'s switches for sending less by itself, and hands on each one HQ was started with', () => {
  assert.deepEqual(quietEnv({ PATH: '/bin', HOME: '/home/u', CLAUDECODE: '1' }), {}) // nothing set: HQ adds nothing, as before
  const mine = { DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: 'true', DO_NOT_TRACK: '1', DISABLE_ERROR_REPORTING: '' } // '' is not set
  assert.deepEqual(quietEnv({ ...mine, PATH: '/bin', NPM_TOKEN: 'npm_madeup523' }), { DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: 'true', DO_NOT_TRACK: '1' })
  // HQ in a tmux server started without them (the live HQ runs in the user's own): the agent still gets them, as HQ's own settings in launch.sh
  const own = quietEnv(mine), got = started({ PATH: '/usr/bin:/bin', HOME: '/home/u' }, { HQ_AGENT_ID: 'eng-523', ...own })
  for (const [k, v] of Object.entries(own)) assert.equal(got[k], v, k)
  assert.equal(got.DISABLE_ERROR_REPORTING, undefined); assert.equal(got.HQ_ENV_HELD, '')
  // and the terminal's own still go on by the allow-list, when HQ wasn't started with them
  assert.equal(started({ PATH: '/bin', DISABLE_TELEMETRY: '1' }, { HQ_AGENT_ID: 'eng-523' }).DISABLE_TELEMETRY, '1')
  assert.ok(QUIET.every((n) => keeps(n, {}, [])), 'every one is on the allow-list too')
  assert.ok(!QUIET.some((n) => SANDBOX_HIDDEN.includes(n)), 'none is a login: commands may see them')
})
