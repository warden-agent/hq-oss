// Bug 577: one throw while drawing blanked HQ's whole page until a reload. Each part of the page that can fail on its own (the board, the side
// panel's tab, the app's pane, a box's popup, a top-bar menu, an agent's terminal, the top bar) now sits in an error boundary (frontend/src/
// Boundary.tsx) that says what failed in its place, with Try again and Reload page, and the page itself has a last-resort one. This checks the
// words (failwords.ts), the board that carries a throw from working it out (board.ts boardOr), and, by reading the page's code, that every part
// is wrapped and the test-only switch exists only in a test build. The fallbacks themselves were checked in a headless browser on a test HQ.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { register } from 'node:module'

// The frontend imports its own files without an extension (Vite finds them): the same here, for board.ts.
register(`data:text/javascript,${encodeURIComponent(`export async function resolve(s, c, next) {
  if (/^\\.\\.?\\//.test(s) && !/\\.[a-z]+$/.test(s)) { try { return await next(s + '.ts', c) } catch { /* not a .ts file */ } }
  return next(s, c) }`)}`)
;(globalThis as any).document ??= { createElement: () => ({ getContext: () => null }) }
const WORDS: string = '../../frontend/src/failwords.ts', BOARD: string = '../../frontend/src/board.ts' // plain strings: the backend's typecheck stays out
const { failWords, logCaught, shortError, SHORT_MAX } = await import(WORDS) as { SHORT_MAX: number; shortError: (e: unknown) => string
  failWords: (area: string, e: unknown) => { text: string; detail: string; retry: boolean }
  logCaught: (e: unknown, info: { componentStack?: string; errorBoundary?: unknown }, log: (...a: unknown[]) => void) => void }
const { boardOr } = await import(BOARD) as { boardOr: (build: () => any) => any }

const dir = new URL('../../frontend/src/', import.meta.url)
const src = (f: string) => fs.readFileSync(new URL(f, dir), 'utf8')
const AREAS = ['page', 'top', 'board', 'panel', 'app', 'popover', 'menu', 'terminal']

test('Bug 577: each part says in plain words what failed and that the rest still works; the page offers only Reload', () => {
  const seen = new Set<string>()
  for (const a of AREAS) {
    const w = failWords(a, new Error('boom'))
    assert.match(w.text, /hit an error and can't be shown\.$|still works\.$/); assert.equal(w.detail, 'boom'); seen.add(w.text)
    assert.equal(w.retry, a !== 'page'); assert.equal(/The rest of HQ still works/.test(w.text), a !== 'page')
  }
  assert.equal(seen.size, AREAS.length) // each part is named
  assert.equal(failWords('board', new Error('x')).text, "The board hit an error and can't be shown. The rest of HQ still works.")
})

test('Bug 577: the error shown is its first line, short; whatever was thrown, the words never throw themselves', () => {
  assert.equal(shortError(new TypeError("Cannot read properties of null (reading 'length')")), "Cannot read properties of null (reading 'length')")
  assert.equal(shortError(new Error('\n\n  first line  \nat Foo (x.js:1:2)\nat Bar')), 'first line')
  const long = shortError(new Error('a'.repeat(500)))
  assert.equal(long.length, SHORT_MAX); assert.ok(long.endsWith('…'))
  assert.equal(shortError('a plain string'), 'a plain string')
  assert.equal(shortError(null), 'null'); assert.equal(shortError(undefined), 'undefined')
  assert.equal(shortError(Object.create(null)), '') // String() of it throws
  assert.equal(shortError({ toString() { throw new Error('no') } }), '')
  assert.equal(shortError(Symbol('s')), 'Symbol(s)')
  assert.equal(shortError(new Error('')), 'Error') // nothing in the message: its name
  assert.equal(shortError(''), '')
})

test('Bug 577: the full error goes to the console once, naming the part it took down', () => {
  const lines: unknown[][] = [], err = new Error('boom')
  logCaught(err, { componentStack: '\n    at Flow', errorBoundary: { props: { area: 'board' } } }, (...a) => lines.push(a))
  logCaught(err, {}, (...a) => lines.push(a))
  assert.deepEqual(lines, [['HQ: the board failed while drawing and shows what failed in its place.', err, '\n    at Flow'],
    ['HQ: the page failed while drawing and shows what failed in its place.', err, '']])
})

test('Bug 577: a throw while working out the board gives a board with no boxes that carries it; a good board comes back as it was', () => {
  const err = new Error('bad value'), b = boardOr(() => { throw err })
  assert.equal(b.failed, err); assert.deepEqual([b.nodes, b.edges, b.fits, b.holds], [[], [], [], []])
  assert.equal(b.has('tpm'), false); assert.equal(b.attNode({}), null); assert.equal(b.agentNode('a1'), null)
  const good = { nodes: [{ id: 'tpm' }], edges: [], fits: [], has: () => true, attNode: () => null, agentNode: () => null, holds: [] }
  assert.equal(boardOr(() => good), good); assert.equal('failed' in good, false)
})

test('Bug 577: every part of the page that can fail on its own is wrapped, and the page has a last resort', () => {
  const main = src('main.tsx'), app = src('App.tsx')
  assert.match(main, /<Boundary area="page"><App \/><\/Boundary>/); assert.match(main, /onCaughtError: logCaught/)
  assert.match(app, /<Boundary area="top"[^>]*>\s*<header /)
  assert.match(app, /<Boundary area="board"[^>]*error=\{board\.failed\}><Graph /)
  assert.match(app, /boardOr\(\(\) => steady\(buildBoard\(/)
  assert.match(app, /<Boundary area="app"[^>]*><PreviewPane /)
  assert.match(app, /<Boundary area="panel"[^>]*>\{panel\.tab === 'agent'/)
  assert.match(app, /<Events [^\n]*\/>\}<\/Boundary><\/div>/) // the panel's Boundary holds all four tabs
  assert.match(src('Nodes.tsx'), /<Boundary area="popover">\{children\}<\/Boundary>/) // every popup goes through BoardPop
  assert.match(src('ui.tsx'), /<Boundary area="menu">\{\(\) => children\(/) // called inside it, so a throw in a menu's content is its own
  const term = src('Terminal.tsx')
  assert.match(term, /export function AgentTerminal\(p: Props\) \{[^\n]*\n\s*return <Boundary area="terminal" resetKey=\{p\.agentId\}><Term \{\.\.\.p\} \/><\/Boundary>/)
  assert.doesNotMatch(term, /export function Term\b/) // nothing draws a terminal without its Boundary
  const used = [...fs.readdirSync(dir).filter((f) => f.endsWith('.tsx')).flatMap((f) => [...src(f).matchAll(/<Boundary area="(\w+)"/g)].map((m) => m[1]!))]
  assert.deepEqual([...new Set(used)].sort(), [...AREAS].sort()) // every area has words, and every one with words is used
})

test('Bug 577: the switch that makes a part fail exists only in a test build', () => {
  const b = src('Boundary.tsx')
  assert.match(b, /const Trip = import\.meta\.env\.VITE_HQ_TEST_FAIL === '1' \? function Trip/)
  const others = fs.readdirSync(dir).filter((f) => /\.tsx?$/.test(f) && f !== 'Boundary.tsx' && src(f).includes('hq.test.fail'))
  assert.deepEqual(others, [])
  assert.equal(fs.readFileSync(new URL('../../.github/workflows/ci.yml', dir), 'utf8').includes('VITE_HQ_TEST_FAIL'), false) // CI builds HQ's own page
})
