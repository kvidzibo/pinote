import { accessSync, constants, statSync } from 'node:fs';
import { Store, type Id } from './store.ts';
import { codepointCompare } from './compat.ts';
import { caseFold } from 'unicode-case-folding';
import { judgedContent, LocalStore } from '../../pi/extension/local-store.ts';
import { reviewLinks } from '../../pi/pull-requests.js';
import { withDisplayLock, type Paths } from './runtime.ts';

function folder_available(folder: string | null): boolean {
  try { if (!folder || !statSync(folder).isDirectory()) return false; accessSync(folder, constants.R_OK | constants.X_OK); return true; }
  catch { return false; }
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
      const lost = view === 'active' ? LocalStore.lostSessions(this.paths.database, notes.filter(n => n.state === 'in_progress').map(n => n.id)) : {};
      const openTasks = view === 'active' ? [...LocalStore.openTasks(this.paths.database, notes.filter(n => n.state === 'in_progress').map(n => Number(n.id)))].flatMap(([id, count]) => Array<number>(count).fill(id)) : [];
      const work = LocalStore.taskRuns(this.paths.database), taskRuns: typeof work = {}, unsummarized: Record<string, number> = {};
      for (const n of notes) if (work[String(n.id)]) taskRuns[String(n.id)] = work[String(n.id)];
      // Unless the user completed it again since.
      const judgeEnded = view === 'scheduled' ? new Map<number, { at: number; checked: boolean }>() : LocalStore.finishedAt(this.paths.database), completed = store.completed_at([...judgeEnded.keys()]);
      for (const [id, { at }] of judgeEnded) if (!((completed.get(id) ?? Infinity) <= at)) judgeEnded.delete(id);
      const unchecked = [...judgeEnded].filter(([, { checked }]) => !checked).map(([id]) => id);
      // In the active list, those that wait for the user's review as Agent complete.
      const starts = view === 'active' ? store.starts() : undefined;
      const started = starts ? new Map(notes.flatMap(n => n.state === 'in_progress' ? [[Number(n.id), judgedContent({ started: starts[String(n.id)], tag: n.tag, text: n.text, agent_notes: n.agent_notes })] as const] : [])) : undefined;
      // A sibling, as older clients check the keys of a verdict and of a finished task.
      const worthKnowing: Record<string, string[]> = {}, apart = <T extends { worthKnowing?: string[] }>(id: string, { worthKnowing: known, ...rest }: T) => { if (known) worthKnowing[id] = known; return rest; };
      const finishedTasks = (started ?? judgeEnded).size ? Object.fromEntries([...LocalStore.finishedTasks(this.paths.database, started)].filter(([id]) => started || judgeEnded.has(id)).map(([id, { at, runs, ...task }]) => [String(id), { ...apart(String(id), task),
        // Before 0.123.0 only the links were known.
        prs: task.prs ?? (reviewLinks(notes.find(n => Number(n.id) === id)?.agent_notes ?? {}) ?? []).map(url => ({ url })), ...store.outcome(BigInt(id), at, runs) }])) : {};
      // Verdicts the user only wanted to see, with Judge off or on a READ ONLY task, by the run they are about.
      const advised = started?.size ? Object.fromEntries([...LocalStore.advised(this.paths.database, started)].map(([id, run]) => [String(id), run])) : {};
      // A sibling, as older clients check the keys of a finished task.
      const about: Record<string, string> = { ...advised, ...Object.fromEntries(Object.entries(finishedTasks).map(([id, { run }]) => [id, run])) };
      const suggested = started ? Object.fromEntries(Object.entries(about).flatMap(([id, run]) => {
        const tasks = store.suggestions(BigInt(id), run).map(({ id, title, text, important, ticked, linked }) => ({ id, title, text, important, ticked, ...(linked && { linked }) }));
        return tasks.length ? [[id, tasks]] : [];
      })) : {};
      // By suggestion. A sibling too: an older app that still runs would refuse the whole list for a key it does not know.
      const suggestedFiles = Object.fromEntries(Object.entries(suggested).flatMap(([id]) => store.suggestions(BigInt(id), about[id]).flatMap(({ id, files }) => files ? [[String(id), files.map(({ name, path, problem }) => ({ name, path, ...(problem && { problem }) }))]] : [])));
      // Those of a task the user accepted. One the judge completed has them among the rest of what it left.
      const followUps = view === 'archive' ? Object.fromEntries([...store.created_follow_ups()].filter(([id]) => !finishedTasks[id] && notes.some(n => Number(n.id) === id))) : {};
      const judged = view === 'scheduled' ? {} : LocalStore.verdicts(this.paths.database);
      // What the judge did not complete itself, the user did, after the last verdict.
      if (view === 'archive') for (const { id, state } of notes) if (state === 'done' && judged[String(id)]?.outdated === false) apart(String(id), judged[String(id)]);
      const verdicts = Object.fromEntries(notes.flatMap(n => n.state === 'in_progress' && judged[String(n.id)] ? [[String(n.id), apart(String(n.id), judged[String(n.id)])]] : []));
      const questions = Object.fromEntries(started ? LocalStore.questions(this.paths.database, new Map([...started].filter(([id]) => verdicts[String(id)]?.verdict === 'needs_user' && !verdicts[String(id)].outdated))) : []);
      const untaken = started ? LocalStore.untaken(this.paths.database) : [];
      const answers = view === 'scheduled' ? {} : LocalStore.accepted(this.paths.database), accepted = Object.fromEntries(notes.flatMap(n => answers[String(n.id)] ? [[String(n.id), answers[String(n.id)]]] : []));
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
      // Recently completed work. Turning summaries on must not send a backlog to the model.
      if (view === 'active') for (const [id, run] of Object.entries(work)) if (run.pending && !run.running.length &&
        store.query("SELECT 1 FROM notes WHERE id=? AND state='done' AND julianday(updated_at)>julianday('now','-1 day')", BigInt(id)).length) unsummarized[id] = run.finished!;
      const folders = store.tag_folders(), chains = store.chains(), chainFinished = view === 'active' && chains.length ? store.chain_finished() : undefined;
      const latest = new Map(store.query('SELECT tag, MAX(created_at) AS latest FROM notes WHERE tag IS NOT NULL GROUP BY tag').map(r => [r.tag, r.latest]));
      store.connection.exec('COMMIT');
      const tags = Object.keys(folders)
        .sort((a, b) => codepointCompare(latest.get(a) ?? '', latest.get(b) ?? '') || codepointCompare(caseFold(a), caseFold(b)) || codepointCompare(a, b))
        .map(name => ({ name, folder: folders[name], available: folder_available(folders[name]) }));
      return { notes, tags, ...(starts ? { starts } : {}), ...lost, ...(openTasks.length ? { openTasks } : {}), ...(Object.keys(taskRuns).length ? { taskRuns } : {}), ...(Object.keys(unsummarized).length ? { unsummarized } : {}), ...(Object.keys(verdicts).length ? { verdicts } : {}), ...(chains.length ? { chains } : {}), ...(chainFinished?.size ? { chainFinished: Object.fromEntries([...chainFinished].map(([id, task]) => [String(id), task])) } : {}), ...(Object.keys(taskChildren).length ? { taskChildren } : {}), ...(known ? { generated, outdated, workerTasks } : {}), ...(failed.length ? { failed } : {}), ...(unchecked.length ? { unchecked } : {}), ...(Object.keys(finishedTasks).length ? { finishedTasks } : {}), ...(Object.keys(suggested).length ? { suggested } : {}), ...(Object.keys(suggestedFiles).length ? { suggestedFiles } : {}), ...(Object.keys(advised).length ? { advised } : {}), ...(Object.keys(questions).length ? { questions } : {}), ...(untaken.length ? { untaken } : {}), ...(Object.keys(followUps).length ? { followUps } : {}), ...(Object.keys(accepted).length ? { accepted } : {}), ...(Object.keys(worthKnowing).length ? { worthKnowing } : {}) };
    } finally { store.close(); }
  }
  completed_ids(ids: Set<Id>): Set<Id> {
    if (!ids.size) return new Set();
    const store = new Store(this.paths.database, { timeout: 0.1 });
    try { return new Set(store.query(`SELECT id FROM notes WHERE state = 'done' AND id IN (${[...ids].map(() => '?').join(',')})`, ...ids).map(r => r.id)); }
    finally { store.close(); }
  }
}
