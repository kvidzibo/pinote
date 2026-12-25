// Private to the local CLI and Pi. Never put responses in task fields, phone
// transcripts or launch requests. The one-shot Kitty launch ID names an execution.
import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

const START_MS = 120_000;
const HEARTBEAT_MS = 15_000;

// Shared with the dispatch reservation check. The listener only reads notes;
// the authoritative slot and revision checks still run in the CLI transaction.
export const capacitySQL = `SELECT max_parallel, capacity_epoch, (SELECT count(*) FROM notes n
      LEFT JOIN agent_dispatches d ON d.note_id=n.id
      WHERE n.agent_status IN ('working','needs_input') OR d.note_id IS NOT NULL) AS occupied,
      (SELECT count(*) FROM notes WHERE agent_status='needs_input') AS waiting
      FROM agent_limits`;

type Manager = { session: string | null; token: string | null; pid: number | null; heartbeat: number; capacity_epoch: number };
type Wake = { task_id: number; revision: string; outcome: 'assigned' | 'reply'; launch_id: string | null };
type WakeNotice = Wake & { event_id: string };
export type Outcome = 'response' | 'error' | 'interrupted' | 'exited';
type Execution = {
  launch_id: string; task_id: number; manager_session: string; worker_session: string | null;
  status: 'starting' | 'running' | 'idle' | 'queued' | 'closed'; revision: string;
};
type Notice = { event_id: string; launch_id: string; task_id: number; outcome: Outcome };
type Event = Omit<Notice, 'task_id'> & { worker_session: string | null; text: string; at: number };
export type Binding = { launch_id: string; worker_session: string };

// Read the authoritative review, not a manager's current lease or the most
// recent execution for a task. Only human acceptance sets agent_accepted.
export function workerReview(database: string, task: number, key: Binding) {
  const notes = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(database, { readOnly: true });
  try {
    const row = notes.prepare(`SELECT n.agent_status, n.agent_accepted, n.state
      FROM notes n LEFT JOIN agent_reviews r ON r.note_id=n.id
      LEFT JOIN agent_dispatches d ON d.note_id=n.id
      WHERE n.id=? AND (
        (r.launch_id=? AND r.pi_session_id=?) OR
        (n.agent_status IN ('working','needs_input') AND d.launch_id=? AND d.pi_session_id=?))`)
      .get(task, key.launch_id, key.worker_session, key.launch_id, key.worker_session);
    if (!row) return;
    if (row.state === 'done' && row.agent_accepted === 1) return 'accepted';
    return row.agent_status === 'complete' ? 'review' : 'active';
  } finally { notes.close(); }
}

export class LocalStore {
  private db: DatabaseSync;
  private constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`PRAGMA busy_timeout=2000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS executions (
        seq INTEGER PRIMARY KEY, launch_id TEXT UNIQUE NOT NULL, task_id INTEGER NOT NULL, manager_session TEXT NOT NULL,
        worker_session TEXT, pid INTEGER, revision TEXT NOT NULL, status TEXT NOT NULL, started INTEGER NOT NULL,
        reply TEXT, reply_to TEXT);
      CREATE INDEX IF NOT EXISTS owners ON executions(manager_session,status);
      CREATE INDEX IF NOT EXISTS tasks ON executions(task_id);
      CREATE TABLE IF NOT EXISTS worker_costs (
        launch_id TEXT PRIMARY KEY REFERENCES executions(launch_id) ON DELETE CASCADE, usd REAL);
      CREATE TABLE IF NOT EXISTS responses (
        seq INTEGER PRIMARY KEY, event_id TEXT UNIQUE NOT NULL, launch_id TEXT NOT NULL REFERENCES executions(launch_id),
        outcome TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL,
        seen INTEGER NOT NULL DEFAULT 0, notified INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS timeline ON responses(launch_id);
      CREATE TABLE IF NOT EXISTS queue_manager (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), session TEXT, token TEXT, pid INTEGER,
        heartbeat INTEGER NOT NULL, capacity_epoch INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS wakes (
        manager TEXT NOT NULL, task_id INTEGER NOT NULL, revision TEXT NOT NULL, outcome TEXT NOT NULL,
        event_id TEXT UNIQUE NOT NULL, notified INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0,
        folder TEXT, failed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(manager,task_id));
      CREATE TABLE IF NOT EXISTS last_messages (
        launch_id TEXT PRIMARY KEY REFERENCES executions(launch_id) ON DELETE CASCADE, revision TEXT NOT NULL);`);
  }

  static open(database: string, create = false) {
    const path = realpathSync.native(database) + '.local.db';
    if (create) {
      try { closeSync(openSync(path, 'wx', 0o600)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error('Unsafe local database');
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path);
    try { return new LocalStore(db); } catch (error) { db.close(); throw error; }
  }

  close() { this.db.close(); }

  private write<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private manager() {
    return this.db.prepare('SELECT * FROM queue_manager').get() as Manager | undefined;
  }

  managerState() {
    const { session = null, token = null, pid, heartbeat = 0 } = this.manager() ?? {};
    const state = !token ? 'stopped' : Date.now() - heartbeat > (pid ? HEARTBEAT_MS : START_MS)
      ? 'disconnected' : pid ? 'running' : 'starting';
    return { state, session, token } as const;
  }

  startManager(session: string | null = null) {
    return this.write(() => {
      const current = this.managerState();
      if (current.state === 'starting' || current.state === 'running') throw new Error('Queue manager already active.');
      if (session !== null && session !== current.session) throw new Error('Queue manager session changed.');
      const token = randomUUID();
      this.db.prepare(`INSERT INTO queue_manager(singleton,session,token,heartbeat) VALUES(1,?,?,?)
        ON CONFLICT(singleton) DO UPDATE SET session=excluded.session,token=excluded.token,pid=NULL,heartbeat=excluded.heartbeat`)
        .run(session, token, Date.now());
      return { token, session };
    });
  }

  cancelManager(token: string) {
    this.db.prepare('UPDATE queue_manager SET token=NULL WHERE token=? AND pid IS NULL').run(token);
  }

  stopManager(token: string) {
    this.db.prepare('UPDATE queue_manager SET token=NULL,pid=NULL WHERE token=?').run(token);
  }

  connectManager(token: string, session: string) {
    const now = Date.now();
    return !!this.db.prepare(`UPDATE queue_manager SET session=?,pid=?,heartbeat=?
      WHERE token=? AND pid IS NULL AND heartbeat>=? AND (session IS NULL OR session=?)`)
      .run(session, process.pid, now, token, now - START_MS, session).changes;
  }

  heartbeat(token: string, session: string) {
    const now = Date.now();
    const owner = this.manager();
    if (owner?.token !== token || owner.pid !== process.pid || owner.session !== session) return false;
    if (now - owner.heartbeat < 5000) return true;
    return !!this.db.prepare(`UPDATE queue_manager SET heartbeat=?
      WHERE session=? AND token=? AND pid=? AND heartbeat>=?`)
      .run(now, session, token, process.pid, now - HEARTBEAT_MS).changes;
  }

  disconnectManager(token: string, reload: boolean) {
    this.db.prepare('UPDATE queue_manager SET pid=NULL,heartbeat=? WHERE token=? AND pid=?')
      .run(reload ? Date.now() : 0, token, process.pid);
  }

  // A stopped or superseded tab must not dispatch on its next shell call.
  allowsManager(manager: string, token?: string) {
    const current = this.managerState();
    return token ? current.session === manager && current.state === 'running' && current.token === token
      : current.session !== manager;
  }

  reserve(launch: string, task: number, revision: string, manager: string, queueManager = false) {
    this.write(() => {
      this.db.prepare(`INSERT INTO executions(launch_id,task_id,revision,manager_session,status,started)
        VALUES(?,?,?,?,'starting',?)`).run(launch, task, revision, manager, Date.now());
      if (queueManager) this.db.prepare('INSERT INTO worker_costs(launch_id) VALUES(?)').run(launch);
    });
  }

  tracksCost(launch: string) {
    return !!this.db.prepare('SELECT 1 FROM worker_costs WHERE launch_id=?').get(launch);
  }

  workerCost(launch: string, manager: string) {
    const row = this.db.prepare(`SELECT usd FROM worker_costs JOIN executions USING(launch_id)
      WHERE launch_id=? AND manager_session=? AND status IN ('idle','closed')`).get(launch, manager);
    return typeof row?.usd === 'number' && Number.isFinite(row.usd) && row.usd >= 0 ? row.usd : null;
  }

  cancel(launch: string) {
    this.write(() => {
      // Definite failure frees capacity for other work. Don't create a
      // repeated retry loop for this same assignment and project folder.
      this.db.prepare(`UPDATE wakes SET failed=1 WHERE outcome='assigned' AND (task_id,revision) IN
        (SELECT task_id,revision FROM executions WHERE launch_id=? AND status='starting')`).run(launch);
      // Reaping may already have closed an unattached standalone launch.
      this.db.prepare(`DELETE FROM executions WHERE launch_id=? AND (status='starting'
        OR (manager_session='' AND worker_session IS NULL AND status='closed'))`).run(launch);
    });
  }

  // Normal completion isn't a worker failure. Suppress the later disconnect
  // notice, but retain the final result for the dispatching session.
  retire(launch: string) {
    this.db.prepare("UPDATE executions SET status='closed',reply=NULL WHERE launch_id=?").run(launch);
  }

  // Serialize publication with every way an idle worker can resume. A failed
  // revision/merge check must leave the worker eligible for its next turn.
  publishReview<T>(launch: string, publish: () => T) {
    const owner = this.db.prepare('SELECT manager_session FROM executions WHERE launch_id=?').get(launch);
    if (owner) this.reap(String(owner.manager_session));
    return this.write(() => {
      if (this.db.prepare("SELECT 1 FROM executions WHERE launch_id=? AND status NOT IN ('idle','closed')").get(launch)) return;
      const review = publish();
      this.retire(launch);
      return review;
    });
  }

  beginWatcher(key: Binding) {
    return !!this.db.prepare("UPDATE executions SET status='running' WHERE launch_id=? AND worker_session=? AND status='idle'")
      .run(key.launch_id, key.worker_session).changes;
  }

  bind(key: Binding, task: number, revision: string) {
    if (!this.db.prepare('SELECT 1 FROM executions WHERE launch_id=?').get(key.launch_id)) return;
    return !!this.db.prepare(`UPDATE executions SET worker_session=?,pid=?,status='running'
      WHERE launch_id=? AND task_id=? AND revision=? AND status='starting' AND manager_session<>? AND started>=?`)
      .run(key.worker_session, process.pid, key.launch_id, task, revision, key.worker_session, Date.now() - START_MS).changes;
  }

  boundManager(launch: string, worker: string) {
    return this.db.prepare(`SELECT manager_session FROM executions WHERE launch_id=? AND worker_session=? AND status='running'`)
      .get(launch, worker)?.manager_session as string | undefined;
  }

  // One result per running turn. Closing a session is a separate event even
  // if its last response is unread. Never let an exit replace the response.
  finish(key: Binding, outcome: Outcome, text = '', revision?: string, cost: number | null = null) {
    this.write(() => {
      // Replace the whole-session snapshot, never add it to a prior turn.
      // A lost running turn invalidates the estimate; an idle exit preserves it.
      this.db.prepare(`UPDATE worker_costs SET usd=? WHERE launch_id=(
        SELECT launch_id FROM executions WHERE launch_id=? AND worker_session=? AND status='running')`)
        .run(cost, key.launch_id, key.worker_session);
      const closing = revision === undefined;
      const changed = this.db.prepare(`UPDATE executions SET status=?,revision=coalesce(?,revision),reply=NULL
        WHERE launch_id=? AND worker_session=? AND ${closing ? "status<>'closed'" : "status='running'"} RETURNING manager_session`)
        .get(closing ? 'closed' : 'idle', revision ?? null, key.launch_id, key.worker_session);
      // An empty owner tracks standalone activity only. Never save its replies.
      if (changed?.manager_session) this.db.prepare(`INSERT INTO responses(event_id,launch_id,outcome,text,at)
        VALUES(?,?,?,?,?)`).run(randomUUID(), key.launch_id, outcome, text, Date.now());
    });
  }

  // A PID is only evidence of death, never permission to address a session.
  reap(manager: string) {
    // A failed handoff (including a process that never loaded the extension)
    // has no PID. Report a timeout, not proof of exit or permission to retry.
    const cutoff = Date.now() - START_MS;
    for (const { launch_id } of this.db.prepare(`SELECT launch_id FROM executions
      WHERE manager_session=? AND status='starting' AND started<?`).all(manager, cutoff)) {
      this.write(() => {
        if (this.db.prepare("UPDATE executions SET status='closed' WHERE launch_id=? AND status='starting'").run(launch_id).changes && manager)
          this.db.prepare(`INSERT INTO responses(event_id,launch_id,outcome,text,at) VALUES(?,?,'error','',?)`)
            .run(randomUUID(), launch_id, Date.now());
      });
    }
    for (const row of this.db.prepare(`SELECT launch_id,worker_session,pid FROM executions
      WHERE manager_session=? AND status IN ('running','idle','queued')`).all(manager)) {
      try { process.kill(Number(row.pid), 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') this.finish(row as Binding, 'exited');
      }
    }
  }

  // A manager may inspect a run without reading or acknowledging its response.
  inspect(launch: string, manager: string) {
    return this.db.prepare(`SELECT status AS worker_state, reply_to,
      (SELECT count(*) FROM responses r WHERE r.launch_id=e.launch_id AND seen=0) AS unread
      FROM executions e WHERE launch_id=? AND manager_session=?`).get(launch, manager);
  }

  notifications(manager: string) {
    return this.db.prepare(`SELECT task_id,launch_id,event_id,outcome FROM executions JOIN responses USING(launch_id)
      WHERE manager_session=? AND notified=0 AND seen=0 ORDER BY responses.seq LIMIT 32`).all(manager) as Notice[];
  }

  // An assignment is actionable only with a free slot and no reservation.
  // Human replies belong to the original dispatcher, even at the limit.
  queueNotices(database: string, manager: string, token?: string): WakeNotice[] {
    if (!token && !this.db.prepare("SELECT 1 FROM executions WHERE manager_session=? AND status='idle'").get(manager)) return [];
    const notes = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(database, { readOnly: true });
    let free = 0, epoch = 0, pending: (Wake & { folder: string | null })[];
    try {
      notes.exec('BEGIN');
      if (![13, 14, 15, 16].includes(Number(notes.prepare('PRAGMA user_version').get()!.user_version))) return [];
      if (token) {
        const counts = notes.prepare(capacitySQL).get()!;
        epoch = Number(counts.capacity_epoch);
        free = Math.max(0, Number(counts.max_parallel) - Number(counts.occupied));
      }
      pending = notes.prepare(`SELECT n.id AS task_id, d.launch_id,
        CASE WHEN n.agent_status='assigned' THEN 'assigned' ELSE 'reply' END AS outcome,
        coalesce(d.reply_revision,n.updated_at) AS revision,
        CASE WHEN d.launch_id IS NULL THEN t.default_folder END AS folder
        FROM notes n LEFT JOIN agent_dispatches d ON d.note_id=n.id LEFT JOIN tags t ON t.name=n.tag
        WHERE (? AND n.agent_status='assigned')
           OR (n.agent_status='working' AND d.manager_session=? AND d.reply_revision IS NOT NULL)
        ORDER BY n.id`).all(token ? 1 : 0, manager) as typeof pending;
    } finally { notes.close(); }
    return this.write(() => {
      const owner = this.manager();
      if (token ? owner?.token !== token || owner.session !== manager : owner?.session === manager) return [];
      // A nested worker result can settle an unrelated turn at the new
      // revision. Only a queued follow-up is evidence of delivery.
      const waiting = this.db.prepare(`SELECT 1 FROM executions LEFT JOIN last_messages m USING(launch_id)
        WHERE launch_id=? AND manager_session=? AND status='idle' AND (m.revision IS NULL OR m.revision<?)`);
      const previous = new Map(this.db.prepare('SELECT * FROM wakes WHERE manager=?').all(manager)
        .map(row => [row.task_id, row]));
      const result: WakeNotice[] = [];
      for (const { folder, ...item } of pending) {
        // A busy worker or a full queue delays delivery, but must not
        // discard an existing receipt (or a failed-launch suppression).
        const prior = previous.get(item.task_id);
        previous.delete(item.task_id);
        if (item.outcome === 'assigned' ? !free || item.launch_id : !waiting.get(item.launch_id, manager, item.revision)) continue;
        const capacity = item.outcome === 'assigned' && !prior?.failed && epoch !== owner?.capacity_epoch;
        if (!capacity && prior?.revision === item.revision && prior.outcome === item.outcome && prior.folder === folder) {
          if (!prior.notified) result.push({ ...item, event_id: String(prior.event_id) });
          continue;
        }
        const event_id = randomUUID();
        this.db.prepare('INSERT OR REPLACE INTO wakes(manager,task_id,revision,outcome,event_id,folder) VALUES(?,?,?,?,?,?)')
          .run(manager, item.task_id, item.revision, item.outcome, event_id, folder);
        result.push({ ...item, event_id });
      }
      for (const id of previous.keys()) this.db.prepare('DELETE FROM wakes WHERE manager=? AND task_id=?').run(manager, id);
      if (token && epoch !== owner?.capacity_epoch) this.db.prepare('UPDATE queue_manager SET capacity_epoch=?').run(epoch);
      return result;
    });
  }

  // Two copies of the same manager session must not both wake for a result.
  // A crash before Pi journals the message leaves a short, recoverable lease.
  claimNotices(manager: string, events: (Notice | WakeNotice)[], worker?: Binding, token?: string) {
    if (!events.length) return [];
    return this.write(() => {
      if (!this.allowsManager(manager, token)) return [];
      // A nested dispatch can wake an idle worker. Reserve its next response
      // atomically with the notices, without racing a queued parent reply.
      if (worker && !this.db.prepare("SELECT 1 FROM executions WHERE launch_id=? AND worker_session=? AND status='idle'")
        .get(worker.launch_id, manager)) return [];
      const now = Date.now();
      const claim = this.db.prepare(`UPDATE responses SET lease=? WHERE event_id=? AND lease<=? AND seen=0 AND notified=0
        AND launch_id IN (SELECT launch_id FROM executions WHERE manager_session=?)`);
      const wake = this.db.prepare('UPDATE wakes SET lease=? WHERE event_id=? AND lease<=? AND notified=0 AND manager=?');
      const fresh = events.filter(event => (event.outcome === 'assigned' || event.outcome === 'reply' ? wake : claim)
        .run(now + 30000, event.event_id, now, manager).changes);
      if (worker && fresh.length) this.db.prepare("UPDATE executions SET status='running' WHERE launch_id=?").run(worker.launch_id);
      return fresh;
    });
  }

  notified(manager: string, id: string) {
    this.db.prepare('UPDATE wakes SET notified=1 WHERE event_id=? AND manager=?').run(id, manager);
    this.db.prepare(`UPDATE responses SET notified=1 WHERE event_id=? AND launch_id IN
      (SELECT launch_id FROM executions WHERE manager_session=?)`).run(id, manager);
  }

  private latest(task: number) {
    return this.db.prepare('SELECT * FROM executions WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(task) as Execution | undefined;
  }

  response(task: number, manager: string, queueManager = false) {
    return this.write(() => {
      const run = this.db.prepare(`SELECT * FROM executions WHERE task_id=? AND manager_session=? ORDER BY seq DESC LIMIT 1`)
        .get(task, manager) as Execution | undefined;
      if (!run) return;
      const { launch_id, worker_session, status } = run;
      // Unread events survive a replacement launch. Repeat the latest result
      // (and a subsequent disconnect) even if the previous CLI output was lost.
      const events = this.db.prepare(`SELECT event_id,launch_id,worker_session,outcome,text,at FROM responses r
        JOIN executions USING(launch_id) WHERE task_id=? AND manager_session=? AND
        (seen=0 OR r.seq IN (SELECT seq FROM responses WHERE launch_id=? ORDER BY seq DESC LIMIT ?)) ORDER BY r.seq`)
        .all(task, manager, launch_id, status === 'closed' ? 2 : 1) as Event[];
      this.db.prepare(`UPDATE responses SET seen=1 WHERE seen=0 AND launch_id IN
        (SELECT launch_id FROM executions WHERE task_id=? AND manager_session=?)`).run(task, manager);
      const cost = queueManager ? { estimated_worker_cost_usd: this.workerCost(launch_id, manager) } : {};
      return { task_id: task, launch_id, manager_session: manager, worker_session, status, events, ...cost };
    });
  }

  pendingReply(launch: string, replyRevision: string | null) {
    return !!replyRevision && !this.db.prepare('SELECT 1 FROM last_messages WHERE launch_id=? AND revision>=?').get(launch, replyRevision);
  }

  queue(task: number, manager: string, revision: string, text: string, target?: { launch: string; event?: string; replyRevision?: string | null }) {
    return this.write(() => {
      const run = this.latest(task);
      if (!run || run.manager_session !== manager || run.status !== 'idle') return;
      if (target && run.launch_id !== target.launch) return;
      // A human answer changes the task revision. Only an explicit reply to
      // the last read event, against the freshly checked revision, may resume.
      if (!target?.event && (run.revision !== revision || this.pendingReply(run.launch_id, target?.replyRevision ?? null))) return;
      const event = this.db.prepare('SELECT event_id,seen FROM responses WHERE launch_id=? ORDER BY rowid DESC LIMIT 1').get(run.launch_id);
      if (!event?.seen || (target?.event !== undefined && event.event_id !== target.event)) return;
      this.db.prepare("UPDATE executions SET status='queued',revision=?,reply=?,reply_to=? WHERE launch_id=?")
        .run(revision, text, event.event_id, run.launch_id);
      this.db.prepare('INSERT OR REPLACE INTO last_messages(launch_id,revision) VALUES(?,?)').run(run.launch_id, revision);
      return { launch_id: run.launch_id, reply_to: event.event_id, status: 'queued' };
    });
  }

  queued(key: Binding) {
    return this.db.prepare("SELECT revision,reply,reply_to FROM executions WHERE launch_id=? AND worker_session=? AND status='queued'")
      .get(key.launch_id, key.worker_session) as { revision: string; reply: string; reply_to: string } | undefined;
  }

  // Commit before calling Pi. An uncertain send must never replay on restart.
  take(key: Binding, event: string) {
    return !!this.db.prepare(`UPDATE executions SET status='running',reply=NULL WHERE launch_id=? AND worker_session=?
      AND status='queued' AND reply_to=? AND rowid=(SELECT max(e.rowid) FROM executions e WHERE e.task_id=executions.task_id)`)
      .run(key.launch_id, key.worker_session, event).changes;
  }
}
