// A stand-in for HQ's look at the app (src/smokerun.mjs) in e2e tests, which have no browser: HQ runs this instead when HQ_LOOK_RUNNER names it, in the same
// sandbox and the same throwaway checkout. What it "sees" is whatever the checkout's look.json says (a smokerules.ts Seen), so a test decides what the app
// looks like on main and on a ticket's branch by committing that file; with none, one clean page. `wait`: a file in the checkout it waits for first, so a
// test can hold a look where it is. It says what it saw as smokerun.mjs does: a signed line on its own stdout, with the key HQ gave it on stdin (Bug 501).
import fs from 'node:fs'
import { readKey, sayer } from '../src/resultline.mjs'
const say = sayer(readKey())
const page = (o = {}) => ({ path: '/', title: 'App', text: 20, things: 1, console: [], errors: [], failed: [], bad: [], outside: [], ...o })
let seen = { kind: 'looked', pages: [page()], ms: 5 }, wait = null
try {
  const own = JSON.parse(fs.readFileSync('look.json', 'utf8')); wait = own.wait ?? null
  seen = own.kind ? { ...own, wait: undefined } : { kind: 'looked', ms: 5, pages: (own.pages ?? [{}]).map(page) }
} catch { /* none: a clean app */ }
while (wait && !fs.existsSync(wait)) await new Promise((r) => setTimeout(r, 100))
await say('look', seen)
