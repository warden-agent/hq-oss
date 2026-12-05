// HQ backend configuration: paths, ports, defaults. State lives under ~/.hq.
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { CHECKED_VERSION } from './claudeversion.ts'
import { keepSecret, readSecret, TOKEN_SHAPE, type Kept } from './secretfile.ts'

export const HQ_HOME = process.env.HQ_HOME ?? path.join(os.homedir(), '.hq')
export const PATHS = {
  home: HQ_HOME,
  db: path.join(HQ_HOME, 'hq.sqlite'),
  agents: path.join(HQ_HOME, 'agents'),          // per-agent dirs: settings.json, mcp.json, token, launch.sh, plans/
  workspaces: path.join(HQ_HOME, 'workspaces'),  // materialized per-role read views
  archive: path.join(HQ_HOME, 'archive'),        // cleared projects: per repo and time, FEATURE.md, handoff notes, SUMMARY.md
  projects: path.join(HQ_HOME, 'projects'),      // per repo: CONTEXT.md, a new project's first request (repos.context_doc_path)
  roles: path.join(HQ_HOME, 'roles'),            // role prompt files
  logs: path.join(HQ_HOME, 'logs'),
  bin: path.join(HQ_HOME, 'bin'),
  plugin: path.join(HQ_HOME, 'plugin'),          // the hq mod (copied from the repo at setup)
  uiToken: path.join(HQ_HOME, 'ui-token'),
  uiLink: path.join(HQ_HOME, 'ui-link'),         // the link that signs the user in (the token in it), 0600, written at each start: never printed (Bug 512)
  testCmds: path.join(HQ_HOME, 'test-cmds.json'), // each project's test command, for the Bash hook to read while HQ is down (Bug 112, heavy.ts saveTestCmds)
}
// the owner's only (Bug 512); privatehome.ts makes what is already there so at each start
for (const p of [PATHS.home, PATHS.agents, PATHS.workspaces, PATHS.roles, PATHS.logs, PATHS.bin]) fs.mkdirSync(p, { recursive: true, mode: 0o700 })
/** The folder of HQ's package caches (npm's, pnpm's, Yarn's, Bun's, uv's, pip's, Go's, cargo's, Corepack's), with one folder per project in it (Bug 517,
 *  cachedirs.ts: made, checked and split there). Not under $HOME: Claude Code ignores a --settings sandbox allowWrite under a denied read path, and engineers
 *  can't read home (spike 2026-10-29). One per HQ, named by its home, as AGENT_TMP. By its parent's real path, since the sandbox compares real paths; the
 *  folder itself is never followed (a link put there is refused, never taken for where it points). */
export const ENGINEER_CACHE = (() => {
  const p = path.resolve(process.env.HQ_ENGINEER_CACHE
    ?? path.join(os.tmpdir(), `hq-cache-${createHash('sha256').update(path.resolve(HQ_HOME)).digest('hex').slice(0, 6)}`))
  try { return path.join(fs.realpathSync(path.dirname(p)), path.basename(p)) } catch { return p }
})()

/** Each agent's own temp folder is this followed by its id: Claude Code's scratch files and every command's TMPDIR go there
 *  (`CLAUDE_CODE_TMPDIR`), so what a killed test run leaves goes when the agent does instead of piling up in the shared
 *  /tmp/claude-<uid> (Bug 81). Claude Code ignores one longer than about 30 bytes for its commands (it keeps sockets inside), and
 *  says so only in its debug log: /tmp/hq123456-launch-abcdefghij, 31 bytes, still worked on 2.1.300 and 2.1.322. So flat in /tmp,
 *  with a prefix per HQ (an isolated HQ shares /tmp): /tmp/hq6ae1a5-launch-1234abcd is 29. Tests give their own with HQ_AGENT_TMP, or
 *  give a folder with HQ_AGENT_TMP_DIR (scripts/own-tmp.mjs: the test run's own), where the prefix is still this HQ's (Bug 572): each test
 *  file is an HQ of its own (its own HQ_HOME), and one's sweep (sweepAgentTmp) must never take another's running agents' folders. */
export const AGENT_TMP = process.env.HQ_AGENT_TMP
  || path.join(process.env.HQ_AGENT_TMP_DIR || '/tmp', `hq${createHash('sha256').update(path.resolve(HQ_HOME)).digest('hex').slice(0, 6)}-`)
export const agentTmpDir = (agentId: string): string => AGENT_TMP + agentId

export const PORTS = {
  ui: Number(process.env.HQ_UI_PORT ?? 4780),      // REST + WebSocket + static UI
  hooks: Number(process.env.HQ_HOOKS_PORT ?? 4781), // http hooks ingress
  mcp: Number(process.env.HQ_MCP_PORT ?? 4782),     // HTTP MCP server "hq"
}
export const BIND = '127.0.0.1'
// The GitHub account the backend acts as has no default: the user chooses it (ghaccount.ts, Bug 492).
/** The Claude Code HQ's agents run: HQ's own copy of the version it was checked on (claudeversion.ts, Bug 97), in ~/.hq/bin. HQ_CLAUDE_VERSION picks another
 *  version's copy and HQ_CLAUDE_BIN any binary; HQ then says its agents run a version it wasn't checked on (claudecheck.ts). */
export const PINNED_VERSION = process.env.HQ_CLAUDE_VERSION ?? CHECKED_VERSION
export const CLAUDE_BIN_GIVEN = !!process.env.HQ_CLAUDE_BIN
export const CLAUDE_BIN = process.env.HQ_CLAUDE_BIN || path.join(PATHS.bin, `claude-${PINNED_VERSION}`)

// Default tunables; persisted/overridable through the `settings` table.
export const DEFAULTS = {
  concurrency_cap: 2,
  revision_cap: 2,
  gate_timeout_s: 1800,
  gate_answer_margin_s: 60,
  stuck_working_min: 10,
  stuck_idle_min: 45,
  bg_stall_min: 10, // a run an agent waits on in the background that uses no CPU and writes nothing this long is frozen (Bug 96)
  context_limit: 150_000, // the TPM's context warning; engineers get ENGINEER_LIMIT of it
  context_action: 'warn', // at the limit: 'warn' (a notice) or 'auto' (a fresh start once the current step ends)
  after_fresh_start: 'continue', // after a clicked Fresh start: 'continue' (a new session starts at once) or 'wait' (Resume)
  pause_five_hour_pct: 80,
  pause_seven_day_pct: 90,
  dm_per_hour: 6,
  dm_per_peer_min: 5,
  team_per_hour: 6, // Bug 550: messages to the whole team, per sending agent (delivery.ts teamAllowed)
  events_retention_days: 30,
  models: { tpm: 'opus', architect: 'opus', engineer_s: 'sonnet', engineer_ml: 'opusplan', launcher: 'sonnet', tester: 'sonnet' },
  takeover_lock_s: 120,
  batch_receive_s: 30, // a batch the mod hasn't reported getting by then is handed out again
  opusplan_switch_window_s: 15,
  // The mode a new project starts on: the one the user picked last, for any project (modes.ts). So someone who works on Base isn't handed an Opus TPM by
  // the next project they add. `models` above is Default's table; on Default, a saved `models` setting still comes first, as before modes
  model_mode: 'default',
  test_timeout_min: 15, // auto mode's test of a finished ticket on main
  heavy_at_once: 1, // builds and full test runs at the same time on this machine, engineers' and HQ's own together (Bug 76)
  app_look: 'on', // auto mode opens the app in a headless browser before each merge (smoke.ts); 'off': it merges on the tests alone
  plan_check: 'on', // auto mode has a fresh reader check each plan against the ticket's criteria (plancheck.ts); 'off': it approves every plan at once
  diff_check: 'on', // auto mode has a fresh reader check a risky ticket's changes before it merges (diffcheck.ts); 'off': it merges on the tests alone
  // Bug 495: after auto mode merges, the preview keeps running what it ran and offers "Restart on main" ('wait'): code nobody has read doesn't start on this
  // machine, outside HQ's sandbox, by itself. 'restart': it restarts on main by itself, as after the user's own merge
  preview_after_auto: 'wait',
  tester: 'on', // as an auto run ends, a code-blind tester uses the app in a browser (uitester.ts); 'off': the run ends without it. A project can turn it off too
  // Bug 371, the owner's call: with auto mode off, a started ticket whose spec or criteria change after its plan was handed in goes back to a new plan the user
  // approves before its engineer builds on (replan.ts); 'off': its engineer builds the change on the plan approved before (the change was the user's own request)
  replan_on_change: 'on',
  // Bugs 412, 415, the owner's call: on a Mac, agents' sandbox blocks macOS's certificate checker (trustd), and pip and Go check every download with it, so
  // they can't download there ("OSStatus -26276"; uv, npm and cargo carry their own list and can). 'on' lets agents' sandbox use it (Claude Code's
  // sandbox.enableWeakerNetworkIsolation): pip and Go work, but trustd fetches what a certificate names from any host, a way out the allowlist doesn't cover
  sandbox_system_certs: 'off',
}
/** How long a build or test run waits for its turn before it goes ahead anyway (heavy.ts). An engineer's Bash hook may be held this long, so its time limit is a little more. */
export const TURN_WAIT_S = Number(process.env.HQ_TURN_WAIT_S) || 1200
/** Bug 85: how long an agent's request for HQ's OK waits for a backend that's down (hookwait.mjs) before the agent is told to stop and wait.
 *  Bug 112: and how long an engineer's build or test run waits for one (turnwait.mjs) before it goes ahead without a turn. */
export const HQ_AWAY_WAIT_S = Number(process.env.HQ_AWAY_WAIT_S) || 600
/** How long Claude Code lets a Bash command run: its own `timeout` (ms) within Claude Code's limits, 2 minutes when it gives none. */
export function bashLimitMs(timeout: unknown): number {
  const def = Number(process.env.BASH_DEFAULT_TIMEOUT_MS) || 120_000, max = Number(process.env.BASH_MAX_TIMEOUT_MS) || 600_000
  return Math.min(Math.max(Number(timeout) || def, 1000), max)
}

/** A project's mode: which Claude models its agents and HQ's own checks run on. The user picks one per project (the Models menu); nothing else differs. */
export type Mode = 'base' | 'default' | 'pro'
export const MODE_NAMES: readonly Mode[] = ['base', 'default', 'pro']
/** Every job HQ picks a model for. `architect` is the reader of the plan check and the change check (checker.ts), `checker` the backend checker's,
 *  `launcher` the Launch helper's, `test_steps` and `test_setup` the two test helpers', `tester` the ticket check's and the UI tester's. */
export type ModelKey = 'tpm' | 'architect' | 'engineer_s' | 'engineer_ml' | 'launcher' | 'tester' | 'test_steps' | 'test_setup' | 'checker'
/** Each mode's models, the owner's picks (2026-12-02). Default is what HQ ran before there were modes. Base has no Opus anywhere, for a small Claude plan:
 *  an M/L engineer still plans first, on Sonnet. Pro plans on Fable and builds on Opus: Claude Code 2.1.322 has no setting that plans on one and builds on
 *  the other besides `opusplan` (Opus, then Sonnet), so a Pro engineer plans and builds on Opus. No Haiku in any mode: not good enough to build with. The
 *  small helpers stay on Sonnet (the test steps helper's steps were checked on Sonnet only). */
export const MODES: Record<Mode, Record<ModelKey, string>> = {
  base: { tpm: 'sonnet', architect: 'sonnet', engineer_s: 'sonnet', engineer_ml: 'sonnet', launcher: 'sonnet', tester: 'sonnet', test_steps: 'sonnet',
    test_setup: 'sonnet', checker: 'sonnet' },
  default: { ...DEFAULTS.models, test_steps: 'sonnet', test_setup: 'opus', checker: 'opus' },
  pro: { tpm: 'fable', architect: 'fable', engineer_s: 'opus', engineer_ml: 'opus', launcher: 'sonnet', tester: 'sonnet', test_steps: 'sonnet',
    test_setup: 'opus', checker: 'opus' },
}
/** The mode in `v`, or Default for anything else (a project saved before modes, a value nobody should have stored). */
export const modeOr = (v: unknown): Mode => MODE_NAMES.find((m) => m === v) ?? 'default'

/** Settings the user picks from a short list (the UI offers only these, and the API takes nothing else). */
export const CHOICES: Record<string, readonly (string | number)[]> = {
  model_mode: MODE_NAMES,
  context_limit: [100_000, 150_000, 200_000], context_action: ['warn', 'auto'], after_fresh_start: ['continue', 'wait'], app_look: ['on', 'off'],
  plan_check: ['on', 'off'], diff_check: ['on', 'off'], tester: ['on', 'off'], replan_on_change: ['on', 'off'], sandbox_system_certs: ['off', 'on'],
  preview_after_auto: ['wait', 'restart'],
}
/** An engineer's context warning for each TPM preset: about two-thirds, since an engineer's context fills with stale code and
 *  test output that a fresh session reads again from the files. */
export const ENGINEER_LIMIT: Record<number, number> = { 100_000: 65_000, 150_000: 100_000, 200_000: 130_000 }
/** The longest handoff note (characters) HQ takes from each role; a longer one is refused, never cut. */
export const NOTE_CAP: Record<'tpm' | 'engineer', number> = { tpm: 5000, engineer: 2500 }

const ROLES = ['tpm', 'architect', 'engineer', 'launcher']
/** Why `value` can't be stored as setting `key`, or null. The settings API takes only these, so a typo can't break launches. */
export function validSetting(key: string, value: unknown): string | null {
  if (key === 'paused_roles') return Array.isArray(value) && value.every((r) => ROLES.includes(r)) ? null : `paused_roles must be a list of ${ROLES.join(', ')}`
  if (!Object.hasOwn(DEFAULTS, key)) return `unknown setting '${key}'`
  const choices = CHOICES[key]; if (choices) return choices.includes(value as never) ? null : `${key} must be one of ${choices.join(', ')}`
  const def = DEFAULTS[key as keyof typeof DEFAULTS]
  if (typeof def === 'number') {
    if (key === 'concurrency_cap' || key === 'revision_cap' || key === 'heavy_at_once') return Number.isInteger(value) && (value as number) >= 1 ? null : `${key} must be a whole number of at least 1`
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? null : `${key} must be a number of at least 0`
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return `${key} must be an object like ${JSON.stringify(def)}`
  for (const k of Object.keys(def)) { const v = (value as Record<string, unknown>)[k]; if (typeof v !== 'string' || !v.trim()) return `${key}.${k} must be a model name` }
  return null
}

/** A token: 24 random bytes as base64url, 32 characters (secretfile.ts TOKEN_SHAPE). */
export function newToken(): string { return randomBytes(24).toString('base64url') }
let ui: Kept | null = null
/** HQ's UI token, kept in its file (Bug 513): taken only in newToken's shape, so an empty file (a full disk on the first start), spaces or a short word
 *  is made again and the user told (index.ts); a good one is never touched. Read once per start; throws SecretUnwritable when it can't be written. */
export function uiTokenKept(): Kept { return ui ??= keepSecret(PATHS.uiToken, TOKEN_SHAPE, newToken, 'the token that signs you in') }
export const uiToken = (): string => uiTokenKept().value
/** The UI token as its file holds it, without making one: null when there is none of its shape (secrets.ts, which only looks). */
export const readUiToken = (): string | null => readSecret(PATHS.uiToken, TOKEN_SHAPE)
