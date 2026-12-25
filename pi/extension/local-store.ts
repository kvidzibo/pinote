// Private to the local CLI and Pi. Never put responses in task fields, phone
// transcripts or launch requests. The one-shot Kitty launch ID names an execution.
import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

const START_MS = 120_000;
export type Outcome = 'response' | 'error' | 'interrupted' | 'exited';
type Execution = {
  launch_id: string; task_id: number; manager_session: string; worker_session: string | null;
  status: 'starting' | 'running' | 'idle' | 'queued' | 'closed'; revision: string;
};
type Notice = { event_id: string; launch_id: string; task_id: number; outcome: Outcome };
type Event = Omit<Notice, 'task_id'> & { worker_session: string | null; text: string; at: number };
export type Binding = { launch_id: string; worker_session: string };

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
      CREATE TABLE IF NOT EXISTS responses (
        seq INTEGER PRIMARY KEY, event_id TEXT UNIQUE NOT NULL, launch_id TEXT NOT NULL REFERENCES executions(launch_id),
        outcome TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL,
        seen INTEGER NOT NULL DEFAULT 0, notified INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS timeline ON responses(launch_id);`);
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

  reserve(launch: string, task: number, revision: string, manager: string) {
    this.db.prepare(`INSERT INTO executions(launch_id,task_id,revision,manager_session,status,started)
      VALUES(?,?,?,?,'starting',?)`).run(launch, task, revision, manager, Date.now());
  }

  cancel(launch: string) {
    this.db.prepare("DELETE FROM executions WHERE launch_id=? AND status='starting'").run(launch);
  }

  // Normal completion isn't a worker failure. Suppress the later disconnect
  // notice, but retain the final result for the dispatching session.
  retire(launch: string) {
    this.db.prepare("UPDATE executions SET status='closed',reply=NULL WHERE launch_id=?").run(launch);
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
  finish(key: Binding, outcome: Outcome, text = '', revision?: string) {
    this.write(() => {
      const closing = revision === undefined;
      const changed = this.db.prepare(`UPDATE executions SET status=?,revision=coalesce(?,revision),reply=NULL
        WHERE launch_id=? AND worker_session=? AND ${closing ? "status<>'closed'" : "status='running'"}`)
        .run(closing ? 'closed' : 'idle', revision ?? null, key.launch_id, key.worker_session);
      if (changed.changes) this.db.prepare(`INSERT INTO responses(event_id,launch_id,outcome,text,at)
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
        if (this.db.prepare("UPDATE executions SET status='closed' WHERE launch_id=? AND status='starting'").run(launch_id).changes)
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

  // Two copies of the same manager session must not both wake for a result.
  // A crash before Pi journals the message leaves a short, recoverable lease.
  claimNotices(manager: string, events: Notice[], worker?: Binding) {
    if (!events.length) return [];
    return this.write(() => {
      // A nested dispatch can wake an idle worker. Reserve its next response
      // atomically with the notices, without racing a queued parent reply.
      if (worker && !this.db.prepare("SELECT 1 FROM executions WHERE launch_id=? AND worker_session=? AND status='idle'")
        .get(worker.launch_id, manager)) return [];
      const now = Date.now();
      const claim = this.db.prepare(`UPDATE responses SET lease=? WHERE event_id=? AND lease<=? AND seen=0 AND notified=0
        AND launch_id IN (SELECT launch_id FROM executions WHERE manager_session=?)`);
      const fresh = events.filter(event => claim.run(now + 30000, event.event_id, now, manager).changes);
      if (worker && fresh.length) this.db.prepare("UPDATE executions SET status='running' WHERE launch_id=?").run(worker.launch_id);
      return fresh;
    });
  }

  notified(manager: string, id: string) {
    this.db.prepare(`UPDATE responses SET notified=1 WHERE event_id=? AND launch_id IN
      (SELECT launch_id FROM executions WHERE manager_session=?)`).run(id, manager);
  }

  private latest(task: number) {
    return this.db.prepare('SELECT * FROM executions WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(task) as Execution | undefined;
  }

  response(task: number, manager: string) {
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
      return { task_id: task, launch_id, manager_session: manager, worker_session, status, events };
    });
  }

  queue(task: number, manager: string, revision: string, text: string, target?: { launch: string; event?: string }) {
    return this.write(() => {
      const run = this.latest(task);
      if (!run || run.manager_session !== manager || run.status !== 'idle') return;
      if (target && run.launch_id !== target.launch) return;
      // A human answer changes the task revision. Only an explicit reply to
      // the last read event, against the freshly checked revision, may resume.
      if (!target?.event && run.revision !== revision) return;
      const event = this.db.prepare('SELECT event_id,seen FROM responses WHERE launch_id=? ORDER BY rowid DESC LIMIT 1').get(run.launch_id);
      if (!event?.seen || (target?.event !== undefined && event.event_id !== target.event)) return;
      this.db.prepare("UPDATE executions SET status='queued',revision=?,reply=?,reply_to=? WHERE launch_id=?")
        .run(revision, text, event.event_id, run.launch_id);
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
