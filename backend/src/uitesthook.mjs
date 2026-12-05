// The UI tester's hooks (roles.ts testerSettings): Claude Code runs this before and after each browser step, with the hook's JSON on stdin, and reads what it
// prints. It passes the JSON to the tester's host (uitesthost.mjs) and prints the host's answer, as curl did before Bug 551. Bug 551: the host proves it is the
// run's host before the run's control token goes to it (hostcall.mjs), so an app that ended the host and listens on its port gets no token. When nothing
// proves itself, a step is not taken: the hook before it answers with a deny (the host keeps each scenario's budget, and can't any more), and the hook after
// it says nothing. Plain Node, no imports from HQ but hostcall.mjs.
//   node uitesthook.mjs <route: pre | post | post-failed> <the host's port> <the control header's file> <time limit, ms>
import fs from 'node:fs'
import { callHost, readControl } from './hostcall.mjs'

const [route = '', port = '', file = '', ms = ''] = process.argv.slice(2)
let input = ''; try { input = fs.readFileSync(0, 'utf8') } catch { /* no stdin */ }
const r = /^(pre|post|post-failed)$/.test(route) && /^\d{1,5}$/.test(port)
  ? await callHost(Number(port), route, input, readControl(file), Number(ms) || 10_000) : { refused: 'HQ gave this hook nothing it can use' }
if ('text' in r) process.stdout.write(r.text)
else if (route === 'pre') {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: `HQ didn't take this step: ${r.refused}. Stop now.` } }))
}
