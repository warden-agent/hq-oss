import { chosenAccount, type GhAccount } from '../../backend/src/ghwords.ts'

/** Bug 492: the GitHub account HQ acts as, read from where it is set: HQ's start command (HQ_GITHUB_ACCOUNT) first, else the page's choice. null: none. */
export const ghAccount = (s: { defaults?: Record<string, any>; settings?: Record<string, any> } | null | undefined): GhAccount | null =>
  chosenAccount(s?.defaults?.github_env, s?.settings?.github_account)
