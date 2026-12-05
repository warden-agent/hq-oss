// Bug 492: the GitHub account HQ acts as, in the words the backend and the page share. No imports: the page uses it too.

/** `folder`: the gh config folder HQ hands gh (GH_CONFIG_DIR); null: gh's own (the user's own login). `from`: HQ's start command or the page. */
export type GhAccount = { account: string; folder: string | null; from: 'env' | 'page' }
type Raw = { account?: unknown; folder?: unknown } | null | undefined

/** The account HQ acts as: the start command's (HQ_GITHUB_ACCOUNT) first, else the one chosen in the page (the `github_account` setting). null: none. */
export function chosenAccount(env: Raw, saved: Raw): GhAccount | null {
  for (const [v, from] of [[env, 'env'], [saved, 'page']] as const) {
    if (v && typeof v.account === 'string' && v.account) return { account: v.account, folder: typeof v.folder === 'string' && v.folder ? v.folder : null, from }
  }
  return null
}
/** Where the user sets it, for every refusal. */
export const SET_WORDS = 'choose one in + Project → GitHub account…, or start HQ with HQ_GITHUB_ACCOUNT set'
/** The plain refusal: no account, so HQ can't do `what` (e.g. "push T-2's branch"). */
export const noAccount = (what = 'work on GitHub'): string => `No GitHub account is set for HQ, so it can't ${what}: ${SET_WORDS}.`
