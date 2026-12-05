// The GitHub account HQ acts as (Bug 492). There is no default: until the user chooses one, HQ does nothing on GitHub and says so
// where they meet it, and local projects work as ever. Two ways to choose, the start command first:
//  - HQ_GITHUB_ACCOUNT (its login), with HQ_GH_CONFIG_DIR, the folder gh keeps that account's login in (without it, gh's own folder);
//  - the page (+ Project → GitHub account…), saved as the `github_account` setting: the user's own gh login, read from gh itself, or
//    another account and its gh folder, which HQ checks with gh before saving.
// HQ never guesses an account from files on the Mac: the name comes from where it was set, and a login comes from `gh api user`.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { getSetting, setSetting } from './db.ts'
import { patch } from './events.ts'
import { githubLogin } from './github.ts'
import type { SyncOpts } from './reposync.ts'
import { chosenAccount, noAccount, type GhAccount } from './ghwords.ts'
export { noAccount, SET_WORDS, type GhAccount } from './ghwords.ts'

const KEY = 'github_account'
export class NoGithubAccount extends Error {}

const tilde = (p: string): string => p.replace(/^~(?=$|\/)/, os.homedir())
/** The account HQ_GITHUB_ACCOUNT names, read when asked (so a test or a restart with other values sees them). */
export function envAccount(): Omit<GhAccount, 'from'> | null {
  const account = process.env.HQ_GITHUB_ACCOUNT?.trim(), dir = process.env.HQ_GH_CONFIG_DIR?.trim()
  return account ? { account, folder: dir ? path.resolve(tilde(dir)) : null } : null
}
const saved = (): unknown => { try { return getSetting<unknown>(KEY, null) } catch { return null } } // no settings table: a unit test's unmigrated DB
/** The account HQ acts as, or null when none is set. The start command's comes first (the page reads it the same way). */
export const githubAccount = (): GhAccount | null => chosenAccount(envAccount(), saved() as Parameters<typeof chosenAccount>[1])
/** What HQ hands its GitHub plumbing, or a NoGithubAccount saying what it can't do. */
export function ghOpts(what?: string): SyncOpts {
  const a = githubAccount(); if (!a) throw new NoGithubAccount(noAccount(what))
  return { ghConfigDir: a.folder, account: a.account }
}
export const ghOptsOrNull = (): SyncOpts | null => { const a = githubAccount(); return a ? { ghConfigDir: a.folder, account: a.account } : null }
/** GitHub logins ignore case. */
export const sameLogin = (a: string | null | undefined, b: string | null | undefined): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase()

/** gh's own config folder: where the user's own login is, which no agent or test run may read whichever account HQ uses. */
export function ownGhFolders(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  return [env.GH_CONFIG_DIR, env.XDG_CONFIG_HOME && path.join(env.XDG_CONFIG_HOME, 'gh'), path.join(home, '.config', 'gh')]
    .filter((p): p is string => !!p && path.isAbsolute(p))
}
/** Every gh folder that holds a login HQ knows of: gh's own and the chosen account's. Sandboxes hide them all. */
export const ghFolders = (): string[] => [...new Set([...ownGhFolders(), ...[githubAccount()?.folder].filter((p): p is string => !!p)])]

type Login = (o: SyncOpts) => Promise<string | null>
/** The login gh has in its own folder (the user's own), or null when gh can't say (not logged in, not installed, GitHub out of reach). */
export const ownLogin = (login: Login = githubLogin): Promise<string | null> => login({ ghConfigDir: null, account: '' })

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/
export type Choice = { own: true; login?: string } | { own?: false; account: string; folder: string }
/** The user's choice from the page, checked with gh before it is saved: their own gh login (`login`: the name the page showed them, which must
 *  still be gh's), or another account whose login gh has in `folder`. Refused while HQ_GITHUB_ACCOUNT sets it. */
export async function chooseAccount(c: Choice, login: Login = githubLogin): Promise<GhAccount> {
  if (envAccount()) throw new Error("HQ_GITHUB_ACCOUNT in HQ's start command sets HQ's GitHub account: change it there and restart HQ.")
  let v: Omit<GhAccount, 'from'>
  if (c.own) {
    const l = await ownLogin(login)
    if (!l) throw new Error("gh can't say which account it's logged in as (not logged in, or GitHub can't be reached). Run gh auth login in a terminal, then try again.")
    if (c.login && !sameLogin(l, c.login)) throw new Error(`gh is logged in as ${l} now, not ${c.login}. Look again, then choose.`)
    v = { account: l, folder: null }
  } else {
    const name = String(c.account ?? '').trim().replace(/^@/, ''), raw = String(c.folder ?? '').trim()
    if (!LOGIN.test(name)) throw new Error('Give the account\'s GitHub login: letters, digits and single dashes, up to 39.')
    if (!raw) throw new Error("Give the folder gh keeps that account's login in.")
    const dir = path.resolve(tilde(raw))
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`${dir} isn't a folder. Log that account in with GH_CONFIG_DIR=${dir} gh auth login, then try again.`)
    const l = await login({ ghConfigDir: dir, account: name })
    if (!l) throw new Error(`gh isn't logged in in ${dir} (or GitHub can't be reached). Run GH_CONFIG_DIR=${dir} gh auth login, then try again.`)
    if (!sameLogin(l, name)) throw new Error(`gh in ${dir} is logged in as ${l}, not ${name}.`)
    v = { account: l, folder: fs.realpathSync(dir) }
  }
  setSetting(KEY, v); patch('setting', KEY, { value: v })
  return { ...v, from: 'page' }
}
/** Stop using the page's choice: GitHub work stops until another is chosen. */
export function forgetAccount(): void {
  if (envAccount()) throw new Error("HQ_GITHUB_ACCOUNT in HQ's start command sets HQ's GitHub account: change it there and restart HQ.")
  setSetting(KEY, null); patch('setting', KEY, { value: null })
}
