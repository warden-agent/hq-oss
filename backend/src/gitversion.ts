// Bug 567: HQ checks git's version at start-up, as it checks its ports (Bug 118), and stops with a plain message when git is too old or missing.
// Without it, an old git started HQ as usual and then failed every git step with git's own words ("unknown option `show-scope'", a merge-tree
// usage line), which never say that git is too old or which version HQ needs.
import fs from 'node:fs'
import path from 'node:path'
import { gitVersionLine } from './gitsafe.ts'

/** The oldest git HQ works with: `git merge-tree --write-tree` (with `--name-only`, `--no-messages`), how HQ merges a branch into main and builds
 *  the commit its tests run on (localmerge.ts), came in 2.38. The others HQ relies on are older: `rev-parse --path-format` 2.31, `init -b` 2.28,
 *  `config --show-scope` 2.26 (gitsafe.ts reads each folder's config with it before every git call). Raise this when HQ uses something newer. */
export const GIT_MIN = [2, 38] as const
const MIN_TEXT = GIT_MIN.join('.')

/** [major, minor, patch] from `git --version`'s line ("git version 2.39.5 (Apple Git-154)", "git version 2.43.0.windows.1"), or null. */
export function parseGitVersion(line: string): [number, number, number] | null {
  const m = /^git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(line.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null
}
const older = (v: readonly number[], min: readonly number[]): boolean => {
  for (let i = 0; i < min.length; i++) if ((v[i] ?? 0) !== min[i]) return (v[i] ?? 0) < min[i]!
  return false
}

/** The first `git` on PATH that can run, as the backend's own calls find it, or null. */
export function gitOnPath(PATH = process.env.PATH ?? ''): string | null {
  for (const dir of PATH.split(path.delimiter)) {
    if (!dir) continue
    const p = path.join(dir, 'git'); try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p } catch { /* not here */ }
  }
  return null
}

const HOW = [
  'To update git:',
  '  macOS: brew install git (Homebrew, brew.sh), then open a new terminal: `which git` must name Homebrew\'s, not /usr/bin/git.',
  '         Or update the Command Line Tools in System Settings > Software Update (macOS 13 or later gets git 2.39 or later).',
  '  Linux: install your package manager\'s git; if it is still older (Ubuntu 22.04 has 2.34), add the git-core PPA first:',
  '         sudo add-apt-repository ppa:git-core/ppa && sudo apt update && sudo apt install git',
  'Then start HQ again (`git --version` says which version you have).',
]
const WHY = `HQ merges branches with \`git merge-tree --write-tree\`, which came in git ${MIN_TEXT}; an older git fails at HQ's git steps.`

/** What `git --version` gave: its line, or why it didn't run (`code` ENOENT: no git at all). */
export type GitLook = { line: string } | { code?: string; error: string }
/** What the user reads when git won't do: `stop` ends the start-up. `stop` false: HQ couldn't tell the version, says so and starts. */
export function gitProblem(look: GitLook, where: string | null): { stop: boolean; text: string } | null {
  const at = where ? ` (${where})` : ''
  if (!('line' in look)) {
    if (look.code === 'ENOENT') {
      return { stop: true, text: [`HQ can't start: it needs git ${MIN_TEXT} or later, and there is no git on its PATH.`, WHY,
        ...HOW.map((l) => l.replace('To update git:', 'To install git:'))].join('\n') }
    }
    const said = look.error.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('Command failed')).at(0) ?? look.error.trim()
    return { stop: true, text: [`HQ can't start: it needs git ${MIN_TEXT} or later, and \`git --version\`${at} failed: ${said}`, WHY, ...HOW].join('\n') }
  }
  const v = parseGitVersion(look.line)
  if (!v) return { stop: false, text: `HQ couldn't tell git's version from \`git --version\`${at}: ${JSON.stringify(look.line.slice(0, 200))}. It needs git ${MIN_TEXT} or later.` }
  if (!older(v, GIT_MIN)) return null
  return { stop: true, text: [`HQ can't start: it needs git ${MIN_TEXT} or later, and the git it found${at} is ${v.join('.')}.`, WHY, ...HOW].join('\n') }
}

/** Runs `git --version` with `env`'s PATH and says what's wrong with it, or null when git will do. */
export function gitAtStart(env: NodeJS.ProcessEnv = process.env): { stop: boolean; text: string } | null {
  let look: GitLook
  try { look = { line: gitVersionLine(env) } } catch (e) {
    const err = e as NodeJS.ErrnoException & { stderr?: string }
    look = { code: err.code, error: `${err.stderr ?? ''}\n${err.message}` }
  }
  return gitProblem(look, gitOnPath(env.PATH))
}
