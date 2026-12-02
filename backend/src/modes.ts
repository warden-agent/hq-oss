// Modes: which Claude models a project's agents and HQ's own checks run on (config.ts MODES: base, default, pro). The user picks one per project in the
// Models menu. The pick is read each time something starts (roles.ts modelFor), so it reaches whatever starts from then on. A running agent keeps the model
// its session started on: the menu lists those and offers each a fresh start (freshstart.ts: a handoff note, then a new session on the new model; 11 and
// 13 s on real 2.1.322 sessions, 2026-12-02). HQ never switches a running session's model itself: its model guard treats any switch inside a session as a
// fallback (modelguard.ts).
import { MODE_NAMES, type Mode } from './config.ts'
import { run, setSetting } from './db.ts'
import { emit, patch } from './events.ts'
import { getRepo } from './records.ts'

/** Puts a project on `mode`. Thrown, in words for the user: no such project or mode. The same mode again changes nothing and reports nothing. */
export function setMode(repoId: string, mode: unknown): { mode: Mode } {
  const repo = getRepo(repoId); if (!repo) throw new Error('HQ has no such project.')
  const to = MODE_NAMES.find((m) => m === mode); if (!to) throw new Error(`A project's mode is one of ${MODE_NAMES.join(', ')}.`)
  if (repo.model_mode === to) return { mode: to }
  run('UPDATE repos SET model_mode = ? WHERE id = ?', to, repoId); patch('repo', repoId, { model_mode: to })
  // the next project the user adds starts on it (repos.ts addRepo)
  setSetting('model_mode', to); patch('setting', 'model_mode', { value: to })
  emit({ agentId: null, source: 'ui', kind: 'mode.changed', payload: { repo: repoId, from: repo.model_mode, to } })
  return { mode: to }
}
