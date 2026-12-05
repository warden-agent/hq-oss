// Bug 506: what every answer of the UI server says about how a browser may use it, and where the `?token=` link goes.
// Without these a page on the same host (any other port, which gets HQ's cookie for free) could show HQ inside a frame of its
// own and have the user click "Merge into main" or "Turn on auto" there; and the token stayed in the address bar, the history,
// synced browser data and screen shares.
import path from 'node:path'

/** HQ's page may load only what it needs, each part for one reason. Checked in a real browser on every view (e2e/uisweep.test.ts). */
export function pagePolicy(port: number): string {
  return [
    "default-src 'none'", // nothing that isn't named below
    "script-src 'self'", // the built bundle (/assets/index-*.js): no inline script, no eval
    // the built CSS, and the styles xterm.js (the agent terminals) writes while the page runs: <style> elements, and `style` attributes on
    // each row's cells (checked: without 'unsafe-inline' Chromium blocks both). React's `style` props are set through the DOM and need nothing
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self'", // the tab's icon (/favicon.svg)
    // the API and /api/hello on HQ's own origin, and its WebSocket (named as well: older Safari doesn't count ws: as 'self')
    `connect-src 'self' ws://127.0.0.1:${port}`,
    // the live preview shows the user's app, which HQ opens on localhost on one of its preview ports (and the app may move within localhost)
    'frame-src http://localhost:* http://127.0.0.1:*',
    "base-uri 'none'", // a <base> can't move where the page's links and scripts go
    "form-action 'none'", // the page's forms never submit: each is handled in the page
    "frame-ancestors 'none'", // no other page may show HQ inside a frame (X-Frame-Options says the same to older browsers)
  ].join('; ')
}

/** The headers on every answer of the UI server: the page, its files, the API's JSON, refusals, redirects and errors. */
export function uiHeaders(port: number, api: boolean): Record<string, string> {
  return {
    'content-security-policy': pagePolicy(port),
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff', // a file is only ever read as the type HQ says it is
    'referrer-policy': 'no-referrer', // no address of HQ's (and so no ?token=) goes to another site in a Referer
    'cross-origin-resource-policy': 'same-origin', // another port's page can't pull HQ's answers in with <script> or <img> and the cookie
    ...(api ? { 'cache-control': 'no-store' } : {}), // the API's answers hold the board's state: never kept by the browser
  }
}

/** Where a request that carries `?token=` goes instead: the same path and query without the token, on HQ's own address (never a bare path:
 *  one that starts `//` would name another host). */
export function withoutToken(url: URL, origin: string): string {
  const u = new URL(url.href); u.searchParams.delete('token')
  return `${origin}${u.pathname}${u.search}`
}

/** The answer to the `?token=` link: on to `to`, the address without the token. A redirect (302) as a rule. But the cookie is `SameSite=Strict`,
 *  and a browser doesn't send it on a redirect when the link was clicked on a page of another site (Chromium checked: the board then said "open the
 *  URL printed by the backend"); so then a page of HQ's own moves on to `to` itself (a refresh, which replaces the link's history entry), and that
 *  step comes from HQ's own site. `site`: the request's Sec-Fetch-Site. */
export function leaveTokenLink(to: string, site: string | undefined): { code: number; headers: Record<string, string>; body: string } {
  if (site !== 'cross-site') return { code: 302, headers: { location: to }, body: '' }
  const a = to.replace(/'/g, '%27').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
  return { code: 200, headers: { 'content-type': 'text/html; charset=utf-8' },
    body: `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0; url='${a}'"><title>HQ</title><p><a href="${a}">Open HQ</a></p>\n` }
}

/** Bug 526: the built page's file for a request's path: inside `dist` only (a sibling such as `dist-old` starts with the same letters, so a plain
 *  startsWith let it through), else null (the page then gets index.html). */
export function pageFile(dist: string, pathname: string): string | null {
  const file = path.join(dist, pathname === '/' ? 'index.html' : pathname)
  return file.startsWith(dist + path.sep) ? file : null
}

/** Bug 544: the sign-in cookie goes only with requests under `/api` (the API and the page's socket, `/api/ws`), never with a page load. A browser
 *  sends a cookie with every request to its host and path, whatever server answers: with `Path=/`, a reload while HQ was down handed it to any
 *  program on HQ's port (and so does a visit to `/` on any other port of 127.0.0.1). The page and its files need no sign-in; the page's own
 *  calls check that HQ is HQ before they go out again after HQ was away (Bug 491). Checked in a real browser in e2e/pagecookie.test.ts. */
export const COOKIE_PATH = '/api'
/** The paths of the page's socket: `/api/ws`, which the cookie goes with; `/ws` for tools that send the token themselves and a tab from before. */
export const WS_PATHS = ['/api/ws', '/ws']
const cookie = (value: string, p: string, gone = false) => `hq=${value}; Path=${p};${gone ? ' Max-Age=0;' : ''} SameSite=Strict; HttpOnly`
/** What drops a cookie on `/`: the one HQ set before Bug 544 (a session cookie, which a browser that brings its tabs back keeps). */
const dropOld = cookie('', '/', true)
/** The Set-Cookie headers that sign a browser in: the cookie on COOKIE_PATH, and the old one on `/` dropped. */
export const signInCookies = (token: string): string[] => [cookie(encodeURIComponent(token), COOKIE_PATH), dropOld]
/** The Set-Cookie headers that drop the sign-in, the old one on `/` too. */
export const signOutCookies = (): string[] => [cookie('', COOKIE_PATH, true), dropOld]
