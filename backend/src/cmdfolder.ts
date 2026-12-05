// Bug 502: a folder's name in a shell line HQ builds, `(cd "web" && npm test)`: the shape HQ's rules (testrun.ts detectTests), a project's test steps
// (teststepsstore.ts) and the install before HQ's look at the app (smoke.ts, through testrun.ts testInstall) write, that engineers are told to run, and that
// the shared shell reader and the parts reader read back (refused.ts, testrun.ts testParts). Inside double quotes the shell still works out `$( )`,
// backticks and `$NAME`, and reads `\`: a branch that added a folder named `$(…)` with a test script got that run by HQ's test run. Such a name is refused,
// never quoted another way, so every command HQ has built and saved so far keeps its exact words. Pure: no imports (the page may word these too).

/** Characters no path HQ writes into a shell line or a sandbox's rules may hold: control characters, DEL and C1, the line and paragraph separators, and
 *  half a UTF-16 pair (a name that isn't valid text). JSON.stringify writes a control character as `\u0001`, which the shell doesn't read back as that
 *  character, nor do macOS's sandbox rules (spike 2026-12-03, macOS 15.6: a rule for `a\u0001b` named the folder `au0001b`, and the real one stayed
 *  readable; `\"`, `\\`, `\n` and accents they read right). */
export const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
/** Why the shell would read the folder `dir` (a path from the project's root) as something other than its name inside double quotes, in words for the
 *  user; null when it reads it as written. `!` is fine: a shell run with -c expands no history. Spaces, accents, dots and dashes are fine too. */
export function oddName(dir: string): string | null {
  if (typeof dir !== 'string' || !dir) return 'it has no name'
  if (CONTROL.test(dir)) return 'its name has a control character in it'
  if (/["\\$`]/.test(dir)) return 'its name has characters a shell would change'
  if (dir.startsWith('-')) return 'its name starts with "-", which cd reads as an option'
  return null
}
/** `run` in the folder `dir` of the project, as one shell line from its root: bare at the root, `(cd "web" && npm test)` in a folder. Throws for a name
 *  oddName refuses: whoever builds a line checks its folder first, and says why that folder is left out. */
export function partCmd(dir: string, run: string): string {
  if (dir === '.') return run
  const odd = oddName(dir); if (odd) throw new Error(`HQ puts no folder like ${JSON.stringify(dir)} in a command: ${odd}`)
  return `(cd ${JSON.stringify(dir)} && ${run})`
}
/** A folder for a person: `web/`, `the top folder`; a name oddName refuses comes quoted, its odd characters spelled out (`"$(x)"/`). */
export const folderWords = (dir: string): string => dir === '.' ? 'the top folder' : `${oddName(dir) ? JSON.stringify(dir) : dir}/`
/** A folder of tests HQ's rules leave out for its name, for a person: `"$(x)"/ (its name has …, so HQ puts it in no command)`. */
export const oddWords = (o: { dir: string; why: string }): string => `${folderWords(o.dir)} (${o.why}, so HQ puts it in no command)`
