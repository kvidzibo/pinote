import { accessSync, constants, statSync } from 'node:fs';
import { Store, type Note, type Id } from './store.ts';
import { codepointCompare } from './compat.ts';
import { caseFold } from 'unicode-case-folding';
import { judgedContent, LocalStore } from '../../pi/extension/local-store.ts';
import { reviewLinks } from '../../pi/pull-requests.js';
import type { WorkerUsage } from '../../pi/extension/worker-usage.ts';
import { withDisplayLock, type Paths } from './runtime.ts';

function folder_available(folder: string | null): boolean {
  try { if (!folder || !statSync(folder).isDirectory()) return false; accessSync(folder, constants.R_OK | constants.X_OK); return true; }
  catch { return false; }
}
// Read the pickup and current launch in the same snapshot as the task. Never
// guess from updated_at (editable) or pi_sessions (all historical sessions).
function agentRuns(store: Store, notes: Note[], database: string) {
  if (!notes.some(n => n.agent_status && n.agent_status !== 'assigned')) return;
  const runs: Record<string, { started: number; finished: number | null; usage: WorkerUsage | null }> = {};
  const finishes = store.row("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_finishes'");
  const rows = store.query(`SELECT n.id, n.agent_status, e.occurred_at, ${finishes ? 'f.finished' : 'NULL AS finished'},
      coalesce(d.launch_id,r.launch_id) AS launch_id, coalesce(d.pi_session_id,r.pi_session_id) AS worker_session
    FROM notes n JOIN events e ON e.id=(SELECT MAX(id) FROM events WHERE note_id=n.id AND action='start')
    ${finishes ? 'LEFT JOIN agent_finishes f ON f.start_id=e.id' : ''}
    LEFT JOIN agent_dispatches d ON d.note_id=n.id AND n.agent_status!='complete'
    LEFT JOIN agent_reviews r ON r.note_id=n.id AND n.agent_status='complete'
    WHERE n.agent_status IN ('working','needs_input','complete')`);
  const usage = LocalStore.readUsage(database, rows.flatMap(r => r.launch_id && r.worker_session
    ? [{ task: r.id, launch_id: r.launch_id, worker_session: r.worker_session }] : []));
  for (const run of rows) {
    if (run.agent_status === 'complete' && !run.finished) continue;
    const started = Date.parse(run.occurred_at), finished = run.finished ? Date.parse(run.finished) : null;
    if (Number.isFinite(started) && (finished === null || finished >= started)) {
      runs[String(run.id)] = { started, finished, usage: usage.get(run.id) ?? null };
    }
  }
  return runs;
}

export class ReminderModel {
  readonly paths: Paths;
  constructor(paths: Paths) { this.paths = paths; }
  async snapshot(view: 'active' | 'archive' | 'scheduled') {
    const store = new Store(this.paths.database, { timeout: 0.1 });
    try {
      if (view === 'active') {
        if (store.hasAbandonedEdits()) await withDisplayLock(this.paths, false, () => store.recoverEdits());
        if (store.has_due()) await withDisplayLock(this.paths, false, () => store.activate_due());
      }
      // Pin one version after any active-view writes, without reserving the writer
      // lock. Release it before sorting or probing folders; close rolls back on error.
      store.connection.exec('BEGIN DEFERRED');
      const notes = view === 'active' ? store.notes() : view === 'archive' ? store.archived_notes() : store.scheduled_notes();
      // A sibling of notes: older protocol-1 clients validate task keys strictly.
      const runs = view === 'active' ? agentRuns(store, notes, this.paths.database) : undefined;
      const costs = view === 'scheduled' ? undefined : LocalStore.desktopCosts(store.connection, this.paths.database, view === 'archive');
      // A finished report waits for the user, not for its session.
      const lost = view === 'active' ? LocalStore.lostSessions(this.paths.database,
        notes.filter(n => n.state === 'in_progress' && n.agent_status !== 'complete').map(n => n.id)) : {};
      const openTasks = view === 'active' ? [...LocalStore.openTasks(this.paths.database, notes.filter(n => n.state === 'in_progress').map(n => Number(n.id)))] : [];
      const work = LocalStore.taskRuns(this.paths.database), taskRuns: typeof work = {}, unsummarized: Record<string, number> = {};
      for (const n of notes) if (!n.agent_status && work[String(n.id)]) taskRuns[String(n.id)] = work[String(n.id)];
      // Unless the user completed it again since.
      const judgeEnded = view === 'scheduled' ? new Map<number, { at: number; checked: boolean }>() : LocalStore.finishedAt(this.paths.database), completed = store.completed_at([...judgeEnded.keys()]);
      for (const [id, { at }] of judgeEnded) if (!((completed.get(id) ?? Infinity) <= at)) judgeEnded.delete(id);
      const unchecked = [...judgeEnded].filter(([, { checked }]) => !checked).map(([id]) => id);
      // In the active list, those that wait for the user's review as Agent complete.
      const starts = view === 'active' ? store.starts() : undefined;
      const started = starts ? new Map(notes.flatMap(n => n.state === 'in_progress' && !n.agent_status ? [[Number(n.id), judgedContent({ started: starts[String(n.id)], tag: n.tag, text: n.text, agent_notes: n.agent_notes })] as const] : [])) : undefined;
      const finishedTasks = (started ?? judgeEnded).size ? Object.fromEntries([...LocalStore.finishedTasks(this.paths.database, started)].filter(([id]) => started || judgeEnded.has(id)).map(([id, { at, runs, ...task }]) => [String(id), { ...task,
        // Before 0.123.0 only the links were known.
        prs: task.prs ?? (reviewLinks(notes.find(n => Number(n.id) === id)?.agent_notes ?? {}) ?? []).map(url => ({ url })), ...store.outcome(BigInt(id), at, runs) }])) : {};
      // A sibling, as older clients check the keys of a finished task.
      const suggested = started ? Object.fromEntries(Object.entries(finishedTasks).flatMap(([id, { run }]) => {
        const tasks = store.suggestions(BigInt(id), run).map(({ id, title, text, important, ticked, linked }) => ({ id, title, text, important, ticked, ...(linked && { linked }) }));
        return tasks.length ? [[id, tasks]] : [];
      })) : {};
      // Those of a task the user accepted. One the judge completed has them among the rest of what it left.
      const followUps = view === 'archive' ? Object.fromEntries([...store.created_follow_ups()].filter(([id]) => !finishedTasks[id] && notes.some(n => Number(n.id) === id))) : {};
      const judged = view === 'active' ? LocalStore.verdicts(this.paths.database) : {};
      const verdicts = Object.fromEntries(notes.flatMap(n => n.state === 'in_progress' && !n.agent_status && judged[String(n.id)] ? [[String(n.id), judged[String(n.id)]]] : []));
      // From each pickup by a Manager's worker to its report, waiting included: nothing else times that work.
      const known = view === 'archive' ? LocalStore.provenance(this.paths.database) : undefined;
      // Any other report is an agent's own, so a later run says nothing about its age.
      const generated = known && notes.filter(n => n.agent_report !== null && known.written[String(n.id)]?.includes(n.agent_report)).map(n => n.id);
      // Settled work after these reports got no summary of its own, so no run is pending.
      const outdated = known && notes.filter(n => n.agent_report !== null && known.passed[String(n.id)] === n.agent_report).map(n => n.id);
      const workerTasks = known && notes.filter(n => known.workers.has(Number(n.id))).map(n => n.id);
      const failed = view === 'archive' ? store.failed_ids() : [];
      const taskChildren = view === 'archive' ? LocalStore.taskChildren(this.paths.database) : {};
      const listed = new Set(notes.map(n => String(n.id)));
      for (const id of Object.keys(taskChildren)) if (!listed.has(id)) delete taskChildren[id];
      const workerTimes: Record<string, number> = {};
      if (view === 'archive' && store.row("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_finishes'"))
        for (const row of store.query(`SELECT n.id, e.occurred_at, f.finished FROM notes n JOIN events e ON e.note_id=n.id AND e.action='start'
            JOIN agent_finishes f ON f.start_id=e.id WHERE n.state IN ('done','removed')`)) {
          const elapsed = Date.parse(row.finished) - Date.parse(row.occurred_at);
          if (elapsed >= 0) workerTimes[String(row.id)] = (workerTimes[String(row.id)] ?? 0) + elapsed;
        }
      // Recently completed work. Turning summaries on must not send a backlog to the model.
      if (view === 'active') for (const [id, run] of Object.entries(work)) if (run.pending && !run.running.length &&
        store.query("SELECT 1 FROM notes WHERE id=? AND state='done' AND agent_status IS NULL AND julianday(updated_at)>julianday('now','-1 day')", BigInt(id)).length) unsummarized[id] = run.finished!;
      const folders = store.tag_folders(), chains = store.chains(), chainFinished = view === 'active' && chains.length ? store.chain_finished() : undefined;
      const latest = new Map(store.query('SELECT tag, MAX(created_at) AS latest FROM notes WHERE tag IS NOT NULL GROUP BY tag').map(r => [r.tag, r.latest]));
      store.connection.exec('COMMIT');
      const tags = Object.keys(folders)
        .sort((a, b) => codepointCompare(latest.get(a) ?? '', latest.get(b) ?? '') || codepointCompare(caseFold(a), caseFold(b)) || codepointCompare(a, b))
        .map(name => ({ name, folder: folders[name], available: folder_available(folders[name]) }));
      return { notes, tags, agentRuns: runs, ...(starts ? { starts, questions: store.questions() } : {}), ...lost, ...(openTasks.length ? { openTasks } : {}), ...(Object.keys(taskRuns).length ? { taskRuns } : {}), ...(Object.keys(unsummarized).length ? { unsummarized } : {}), ...(Object.keys(verdicts).length ? { verdicts } : {}), ...(chains.length ? { chains } : {}), ...(chainFinished?.size ? { chainFinished: Object.fromEntries([...chainFinished].map(([id, task]) => [String(id), task])) } : {}), ...(Object.keys(workerTimes).length ? { workerTimes } : {}), ...(Object.keys(taskChildren).length ? { taskChildren } : {}), ...(known ? { generated, outdated, workerTasks } : {}), ...(failed.length ? { failed } : {}), ...(unchecked.length ? { unchecked } : {}), ...(Object.keys(finishedTasks).length ? { finishedTasks } : {}), ...(Object.keys(suggested).length ? { suggested } : {}), ...(Object.keys(followUps).length ? { followUps } : {}), ...costs };
    } finally { store.close(); }
  }
  completed_ids(ids: Set<Id>): Set<Id> {
    if (!ids.size) return new Set();
    const store = new Store(this.paths.database, { timeout: 0.1 });
    try { return new Set(store.query(`SELECT id FROM notes WHERE state = 'done' AND id IN (${[...ids].map(() => '?').join(',')})`, ...ids).map(r => r.id)); }
    finally { store.close(); }
  }
}
