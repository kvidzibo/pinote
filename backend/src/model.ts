import { accessSync, constants, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Store, NoteError, type Note, type Id } from './store.ts';
import { validate_tag } from './compat.ts';
import { caseFold } from 'unicode-case-folding';
import { LocalStore } from '../../pi/extension/local-store.ts';
import type { WorkerUsage } from '../../pi/extension/worker-usage.ts';
import { resolvePath, withDisplayLock, type Paths } from './runtime.ts';

function folder_available(folder: string | null): boolean {
  try { if (!folder || !statSync(folder).isDirectory()) return false; accessSync(folder, constants.R_OK | constants.X_OK); return true; }
  catch { return false; }
}
const compare = (a: string, b: string): number => {
  const aa = Array.from(a, c => c.codePointAt(0)!); const bb = Array.from(b, c => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(aa.length, bb.length); i++) if (aa[i] !== bb[i]) return aa[i] - bb[i];
  return aa.length - bb.length;
};
export interface TransitionResult { notes: Note[]; changed: boolean; completed_ids: Set<Id> }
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
  private read<T>(action: (store: Store) => T): T { const store = new Store(this.paths.database, { timeout: 0.1 }); try { return action(store); } finally { store.close(); } }
  private write<T>(action: (store: Store) => T): Promise<T> { return withDisplayLock(this.paths, false, () => this.read(action)); }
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
      const workerCosts = view === 'scheduled' ? undefined : LocalStore.previewCosts(store.connection, this.paths.database, view === 'archive');
      const folders = store.tag_folders();
      const latest = new Map(store.query('SELECT tag, MAX(created_at) AS latest FROM notes WHERE tag IS NOT NULL GROUP BY tag').map(r => [r.tag, r.latest]));
      store.connection.exec('COMMIT');
      const tags = Object.keys(folders)
        .sort((a, b) => compare(latest.get(a) ?? '', latest.get(b) ?? '') || compare(caseFold(a), caseFold(b)) || compare(a, b))
        .map(name => ({ name, folder: folders[name], available: folder_available(folders[name]) }));
      return { notes, tags, agentRuns: runs, workerCosts };
    } finally { store.close(); }
  }
  completed_ids(ids: Set<Id>): Set<Id> {
    if (!ids.size) return new Set();
    return this.read(s => new Set(s.query(`SELECT id FROM notes WHERE state = 'done' AND id IN (${[...ids].map(() => '?').join(',')})`, ...ids).map(r => r.id)));
  }
  schedule(note: Note, when: string): Promise<boolean> { return this.write(s => s.schedule(note.id, when, { expected_updated_at: note.updated_at })); }
  release(note: Note): Promise<boolean> {
    if (note.state !== 'scheduled') throw new NoteError('Only scheduled reminders can be moved back early.');
    return this.write(s => s.transition(note.id, 'restore', { expected_states: new Set(['scheduled']), expected_updated_at: note.updated_at }));
  }
  set_tag_folder(name: string, folder: string | null): Promise<boolean> { return this.write(s => s.set_tag_folder(name, folder)); }
  create_tag(name: string, options: { folder?: string | null; note?: Note } = {}): Promise<string> {
    const validated = validate_tag(name); if (validated === null) throw new NoteError('Tag name cannot be empty.');
    return this.write(s => { if (!options.note) return s.create_tag(validated, { folder: options.folder });
      s.set_tag(options.note.id, validated, { expected_updated_at: options.note.updated_at, folder: options.folder }); return s.get(options.note.id).tag!; });
  }
  rename_tag(old: string, name: string): Promise<boolean> { return this.write(s => s.rename_tag(old, name)); }
  delete_tag(name: string, archive = false): Promise<boolean> { return this.write(s => s.delete_tag(name, archive)); }
  add(text: string, options: { tag?: string | null } = {}): Promise<Id> { return this.write(s => s.add(text, options)); }
  edit(note: Note, text: string): Promise<boolean> { return this.write(s => s.edit(note.id, text, { expected_updated_at: note.updated_at })); }
  set_tag(note: Note, tag: string | null): Promise<boolean> { return this.write(s => s.set_tag(note.id, tag, { expected_updated_at: note.updated_at })); }
  transition(id: Id, action: string, options: { expected_state?: string } = {}): Promise<TransitionResult> {
    const states: Record<string, Set<string>> = { start: new Set(['active']), reset: new Set(['in_progress']), done: new Set(['in_progress']), rm: new Set(['active', 'in_progress']) };
    if (!Object.hasOwn(states, action)) throw new NoteError('The checklist only supports Start, Reset, Done, and Remove.');
    if (options.expected_state !== undefined) {
      if (!states[action].has(options.expected_state) && !(action === 'done' && options.expected_state === 'active')) throw new NoteError('This action is not available for the displayed task state.');
      states[action] = new Set([options.expected_state]);
    }
    return this.write(s => { const changed = s.transition(id, action, { expected_states: states[action] }); return { notes: s.notes(), changed, completed_ids: new Set() }; });
  }
  restore(note: Note): Promise<boolean> {
    if (!['done', 'removed'].includes(note.state)) throw new NoteError('Only completed or removed tasks can be restored from the archive.');
    return this.write(s => s.transition(note.id, 'restore', { expected_states: new Set([note.state]), expected_updated_at: note.updated_at }));
  }
}
export function application_id(paths: Paths): string { return 'io.github.kvidzibo.pinote.g' + createHash('sha256').update(resolvePath(paths.database)).digest('hex').slice(0, 32); }
