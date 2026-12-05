// Bug 506: HQ's page runs under a strict content policy (uiheaders.ts). Something the page starts to load or write that the policy doesn't allow
// is blocked quietly in the browser: a style that doesn't apply, a frame that stays blank. The tests that drive the page in a real browser watch
// for it with this, and fail on any.
import type { Page } from 'playwright-core'

/** Starts watching `page` (call before it loads) for the policy's refusals, in its own documents and across reloads. Returns what it saw so far. */
export async function watchPolicy(page: Page): Promise<() => string[]> {
  const seen: string[] = []
  await page.exposeFunction('__hqPolicyRefused', (what: string) => { seen.push(what) })
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => {
    void (window as unknown as { __hqPolicyRefused: (w: string) => void }).__hqPolicyRefused(
      `${e.violatedDirective} refused ${e.blockedURI || 'inline'} (${e.sourceFile.replace(/^.*\//, '')}:${e.lineNumber}) ${e.sample.slice(0, 60)}`)
  }))
  page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) seen.push(`console: ${m.text().slice(0, 200)}`) })
  return () => [...new Set(seen)]
}
