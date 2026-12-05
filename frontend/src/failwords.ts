// Bug 577: what a part of the page that failed while drawing says in its place (Boundary.tsx). Plain words, short; the full error goes to
// the browser's console.

/** The parts of the page that fail on their own: the whole page (the last resort), the top bar, the board, the side panel's tab, the app's
 *  pane, a box's popup, a menu from the top bar, an agent's terminal. */
export type Area = 'page' | 'top' | 'board' | 'panel' | 'app' | 'popover' | 'menu' | 'terminal'
const NAMES: Record<Area, string> = { page: "HQ's page", top: 'The top bar', board: 'The board', panel: 'This tab', app: "The app's pane",
  popover: 'This popup', menu: 'This menu', terminal: 'This terminal' }
/** The longest error line shown on the page. */
export const SHORT_MAX = 140

/** The first line of what was thrown, at most SHORT_MAX characters; '' when it says nothing. Never throws, whatever was thrown (null, an object
 *  with no toString, a symbol). */
export function shortError(e: unknown): string {
  let s = ''
  try { s = e instanceof Error ? String(e.message || e.name) : typeof e === 'string' ? e : String(e) } catch { s = '' }
  const line = (s.split('\n').find((l) => l.trim()) ?? '').trim()
  return line.length > SHORT_MAX ? `${line.slice(0, SHORT_MAX - 1).trimEnd()}…` : line
}

/** What area `area` says once it failed: `text` names what failed, `detail` is the error's first line, and `retry` says whether it offers
 *  Try again (draws just that part again). The whole page offers only Reload: drawing it again is what a reload does. */
export function failWords(area: Area, e: unknown): { text: string; detail: string; retry: boolean } {
  const text = area === 'page' ? "HQ's page hit an error and can't be shown." : `${NAMES[area]} hit an error and can't be shown. The rest of HQ still works.`
  return { text, detail: shortError(e), retry: area !== 'page' }
}

/** The page's onCaughtError (main.tsx): the full error, its components and the area it took down, once, in the browser's console. */
export function logCaught(error: unknown, info: { componentStack?: string; errorBoundary?: unknown }, log: (...a: unknown[]) => void = console.error) {
  const props = (info.errorBoundary as { props?: { area?: unknown } } | undefined)?.props, area = typeof props?.area === 'string' ? props.area : 'page'
  log(`HQ: the ${area} failed while drawing and shows what failed in its place.`, error, info.componentStack ?? '')
}
