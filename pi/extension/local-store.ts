// Private to the local CLI and Pi. Never put responses in task fields, phone
// transcripts or launch requests. The one-shot Kitty launch ID names an execution.
import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

type Outcome = 'response' | 'error' | 'interrupted' | 'exited';
type Execution = {
  launch_id: string; task_id: number; manager_session: string; worker_session: string | null;
  status: 'starting' | 'running' | 'idle' | 'queued' | 'closed'; revision: string; pid: number;
};
type Event = { event_id: string; outcome: Outcome; text: string; at: number };
export type Binding = { launch_id: string; worker_session: string };

export class LocalStore {
  private db: DatabaseSync;
  private constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`PRAGMA busy_timeout=2000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS executions (
        launch_id TEXT PRIMARY KEY, task_id INTEGER NOT NULL, manager_session TEXT NOT NULL,
        worker_session TEXT, pid INTEGER, revision TEXT NOT NULL, status TEXT NOT NULL,
        reply TEXT, reply_to TEXT);
      CREATE INDEX IF NOT EXISTS owners ON executions(manager_session,status);
      CREATE INDEX IF NOT EXISTS tasks ON executions(task_id);
      CREATE TABLE IF NOT EXISTS responses (
        event_id TEXT PRIMARY KEY, launch_id TEXT NOT NULL REFERENCES executions(launch_id),
        outcome TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL,
        seen INTEGER NOT NULL DEFAULT 0, notified INTEGER NOT NULL DEFAULT 0);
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
    this.db.prepare(`INSERT INTO executions(launch_id,task_id,revision,manager_session,status)
      VALUES(?,?,?,?,'starting')`).run(launch, task, revision, manager);
  }

  cancel(launch: string) {
    this.db.prepare("DELETE FROM executions WHERE launch_id=? AND status='starting'").run(launch);
  }

  bind(key: Binding, task: number, revision: string) {
    return !!this.db.prepare(`UPDATE executions SET worker_session=?,pid=?,status='running'
      WHERE launch_id=? AND task_id=? AND revision=? AND status='starting' AND manager_session<>?`)
      .run(key.worker_session, process.pid, key.launch_id, task, revision, key.worker_session).changes;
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
    for (const row of this.db.prepare(`SELECT launch_id,worker_session,pid FROM executions
      WHERE manager_session=? AND status IN ('running','idle','queued')`).all(manager)) {
      try { process.kill(Number(row.pid), 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') this.finish(row as Binding, 'exited');
      }
    }
  }

  notifications(manager: string) {
    return this.db.prepare(`SELECT task_id,launch_id,event_id,outcome FROM executions JOIN responses USING(launch_id)
      WHERE manager_session=? AND notified=0 AND seen=0 ORDER BY responses.rowid LIMIT 32`).all(manager);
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
      const run = this.latest(task);
      if (!run || run.manager_session !== manager) return;
      const { launch_id, worker_session, status } = run;
      const events = this.db.prepare(`SELECT event_id,outcome,text,at FROM responses WHERE launch_id=? AND
        (seen=0 OR rowid=(SELECT max(rowid) FROM responses WHERE launch_id=?)) ORDER BY rowid`)
        .all(launch_id, launch_id) as Event[];
      this.db.prepare('UPDATE responses SET seen=1 WHERE launch_id=? AND seen=0').run(launch_id);
      return { task_id: task, launch_id, manager_session: manager, worker_session, status, events };
    });
  }

  queue(task: number, manager: string, revision: string, text: string) {
    return this.write(() => {
      const run = this.latest(task);
      if (!run || run.manager_session !== manager || run.status !== 'idle' || run.revision !== revision) return;
      const event = this.db.prepare('SELECT event_id,seen FROM responses WHERE launch_id=? ORDER BY rowid DESC LIMIT 1').get(run.launch_id);
      if (!event?.seen) return;
      this.db.prepare("UPDATE executions SET status='queued',reply=?,reply_to=? WHERE launch_id=?")
        .run(text, event.event_id, run.launch_id);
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
