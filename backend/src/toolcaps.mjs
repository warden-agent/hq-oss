// Bug 550: the longest list each of HQ's tools takes, in one place for every tools server: mcp.ts and findings.ts (the agents' tools), testermcp.mjs (the
// tester's and the first map's) and uitestmcp.mjs (the UI tester's). A list with no cap let one call of about 1 MiB carry 500,000 wrong items, and zod
// then made one issue per item (about 350 MB) and an error text as long. With a cap, zod checks the length first and answers in one short line.
// Each cap is far above any real use (the largest seen is in the comment), so only a broken or hostile call meets it. Where HQ has a smaller limit of its
// own (12 criteria, 4 choices), the cap sits above it, so a near miss still gets HQ's own words. The stores' shapes (apprun.ts, testsetupstore.ts,
// teststepsstore.ts) already had caps of their own and keep them.
// Plain Node, no imports: the tester's servers run inside HQ's test sandbox and import it by path, as they do appstart.mjs. Types: toolcaps.d.mts.

export const CAPS = Object.freeze({
  files: 200, // create_ticket expected_files (largest seen: 19)
  keys: 100, // ticket keys: depends_on, set_dependencies, set_merge_order (largest seen: 8)
  criteria: 50, // create_ticket, update_ticket_spec, create_fix_ticket: HQ takes at most 12 (criteria.ts MAX_CRITERIA) and says so up to here
  tests: 50, // open_pr: one per criterion (largest seen: 10)
  choices: 20, // ask_user: HQ takes at most 4 and says so up to here (largest seen: 3)
  screens: 50, // update_feature_map (largest seen: 1)
  lines: 100, // one screen's add or remove lines (largest seen: 7)
  tried: 100, // the tester's done: what it tried (it has 15 actions; the first map 40)
  problems: 50, // the tester's done: problems found
  steps: 100, // the steps that show one problem
  notes: 100, // the UI tester's finish_scenario: notes on one scenario
  findings: 50, // the UI tester's finish_scenario: findings in one scenario
})
