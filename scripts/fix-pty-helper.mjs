// node-pty 1.1.0 ships its macOS spawn-helper without the execute permission and its own install step doesn't set it, so after any
// reinstall every terminal view fails with "posix_spawnp failed" (Bug 60). Runs as the root package's postinstall, so it must never fail
// an install. Linux compiles node-pty, so there's nothing to do there. `node scripts/fix-pty-helper.mjs [folder]`: node-pty as Node finds it
// from that folder (default: this script's), wherever npm put it: in the checkout's node_modules, or, in an installed copy of the published
// package, its own node_modules or one above it that npm hoisted it to (Bug 496).
// Bug 521: node-pty also ships its Windows builds with their debug symbols (prebuilds/win32-*: about 58 MB of its 62). HQ doesn't run on
// Windows, and node-pty loads only prebuilds/<platform>-<arch> (or, on Linux, what it compiled), so off Windows those folders are removed.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

try {
  const from = createRequire(path.join(path.resolve(process.argv[2] ?? import.meta.dirname), 'noop.js'))
  const prebuilds = path.join(path.dirname(from.resolve('node-pty/package.json')), 'prebuilds')
  for (const d of fs.readdirSync(prebuilds, { withFileTypes: true })) {
    const at = path.join(prebuilds, d.name)
    if (d.name.startsWith('darwin-')) { const helper = path.join(at, 'spawn-helper'); if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755) }
    // a real folder only, never through a link; one that won't go is only space
    else if (process.platform !== 'win32' && d.name.startsWith('win32-') && d.isDirectory()) try { fs.rmSync(at, { recursive: true, force: true }) } catch { /* kept */ }
  }
} catch { /* no node-pty, no prebuilds, or a folder we can't change: the terminal says what's wrong when it's opened */ }
