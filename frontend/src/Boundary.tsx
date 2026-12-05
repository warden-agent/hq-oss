import { Component, Fragment, type ReactNode } from 'react'
import { failWords, type Area } from './failwords.ts'

/** Test builds only, for Bug 577's UI check: a page built with VITE_HQ_TEST_FAIL=1 makes every area named in its localStorage `hq.test.fail`
 *  (comma-separated) throw while drawing. HQ's own build is made without it, so this is null there and the bundler leaves it out (build.test.ts). */
const Trip = import.meta.env.VITE_HQ_TEST_FAIL === '1' ? function Trip({ area }: { area: Area }) {
  let on = ''; try { on = localStorage.getItem('hq.test.fail') ?? '' } catch { /* no storage: nothing fails */ }
  if (on.split(',').includes(area)) throw new Error(`Test failure in the ${area} (hq.test.fail)`)
  return null
} : null
/** Draws a render function's result, so what it throws is caught by the Boundary around it (a menu's content). */
const Draw = ({ draw }: { draw: () => ReactNode }) => draw()
/** Throws an error found before drawing (board.ts boardOr), so the Boundary around it shows it. */
const Throw = ({ error }: { error: unknown }): ReactNode => { throw error }
const PLACE: Record<Area, string> = { page: 'flex h-screen items-center justify-center p-4', top: 'border-b border-zinc-800 px-3 py-1.5',
  board: 'flex h-full items-center justify-center p-4', panel: 'flex h-full items-center justify-center p-4', app: 'flex h-full items-center justify-center p-4',
  popover: 'hq-pop', menu: 'w-72 max-w-[calc(100vw-16px)]', terminal: 'p-3' }

type Props = { area: Area; children: ReactNode | (() => ReactNode)
  /** A change (another project, another agent picked) draws the area again by itself. */
  resetKey?: string | number | null
  /** An error found before drawing: the area shows it. */
  error?: unknown }
type S = { failed: boolean; error: unknown; n: number; key: Props['resetKey'] }
/** Bug 577: a part of the page that throws while drawing shows what failed in its place, with Try again (draws just that part again) and Reload
 *  page, and the rest of the page goes on working. The full error goes to the browser's console (failwords.ts logCaught). */
export class Boundary extends Component<Props, S> {
  state: S = { failed: false, error: null, n: 0, key: this.props.resetKey }
  static getDerivedStateFromError(error: unknown): Partial<S> { return { failed: true, error } }
  static getDerivedStateFromProps(p: Props, s: S): Partial<S> | null { return p.resetKey === s.key ? null : { key: p.resetKey, failed: false, error: null } }
  render() {
    const { area, children, error } = this.props
    if (!this.state.failed) return <Fragment key={this.state.n}>{Trip && <Trip area={area} />}
      {error !== undefined ? <Throw error={error} /> : typeof children === 'function' ? <Draw draw={children} /> : children}</Fragment>
    const w = failWords(area, this.state.error)
    return <div className={PLACE[area]}><div role="alert" className="flex max-w-md flex-col gap-1.5 text-xs wrap-anywhere">
      <div className="text-rose-200">{w.text}</div>
      {w.detail && <div className="font-mono text-[11px] text-zinc-500" title="The full error is in the browser's console">{w.detail}</div>}
      <div className="flex flex-wrap gap-2">
        {w.retry && <button className="btn" onClick={() => this.setState((s) => ({ failed: false, error: null, n: s.n + 1 }))}>Try again</button>}
        <button className="btn" title="Reloads the whole page: anything typed and not sent is lost" onClick={() => location.reload()}>Reload page</button></div>
    </div></div>
  }
}
