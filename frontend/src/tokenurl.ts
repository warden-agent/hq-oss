/** Bug 506: the address without its `?token=`. HQ answers the link with a redirect that drops it; this is for a tab or a kept page that still
 *  shows one (opened before that, or put back by the browser). Null when there's nothing to drop. */
export function addressWithoutToken(href: string): string | null {
  const u = new URL(href); if (!u.searchParams.has('token')) return null
  u.searchParams.delete('token'); return `${u.pathname}${u.search}${u.hash}`
}
