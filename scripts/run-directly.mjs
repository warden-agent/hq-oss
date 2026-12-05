// Whether a script was run (`node scripts/x.mjs`) rather than imported by a test: `if (runDirectly(import.meta)) { … }`.
// It compares real paths on both sides (Bug 569). A folder on the way can be a link: on a Mac the temp folder /var/folders/… is
// /private/var/folders/…, and Node names the script by its real path but leaves process.argv[1] as typed. A plain compare then
// says "imported", and a check run from such a folder does nothing and passes.
import fs from 'node:fs'

const real = (p) => { try { return fs.realpathSync(p) } catch { return null } }
/** True when the module whose `import.meta` this is is the script node was started with. */
export const runDirectly = (meta) => { const started = process.argv[1] ? real(process.argv[1]) : null; return started !== null && started === real(meta.filename) }
