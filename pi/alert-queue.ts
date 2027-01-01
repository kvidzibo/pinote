import type { DatabaseSync } from 'node:sqlite';
import { dead, processIdentity } from './extension/local-store.ts';

/** The alert session: one Pi session in Kitty that works off watcher alerts of any task, one at a time.
 * The desktop fills the queue and opens the session; the session takes the jobs and reports how they ended.
 *
 * queued → working → needs_you (it asked the user) → working …
 *                  → unsolved (it stopped without a fix) or fixed (it reported one; the next PR check decides).
 * closed, missing and removed jobs wait for the user: their session was closed, never started, or they were taken out.
 * Alerts left for a task's own agent are no jobs: see OwnAlert. */
export type AlertState = 'queued' | 'working' | 'needs_you' | 'unsolved' | 'fixed' | 'closed' | 'missing' | 'removed';
export type AlertOutcome = 'needs_you' | 'unsolved' | 'fixed';
/** `why`: for 'unsolved', that agents tried too often and this one was not sent. */
export type AlertJob = { taskId: number; seq: number; state: AlertState; ids: string[]; messages: string[]; note?: string; why?: 'limit'; changed: number };
/** An alert that the task's own agent was given. A PR's is followed until the PR gets another commit, also through a new alert about the same `problem`; `prior` is the ID before that. `asked`: the user
 * chose that agent. `failed`: it stopped, and a later check found the problem again. Only the desktop changes these. */
export type OwnAlert = { taskId: number; id: string; url?: string; head?: string; problem?: string; prior?: string; given: number; asked: boolean; failed: boolean };
/** How the session's last turn on a task ended. 'unreported': it was closed or reloaded before that. */
export type AlertAttempt = { at: string; outcome: AlertOutcome | 'unreported'; note?: string; transcript?: string };
/** A pull request with a conflict that was sent to an agent, until it is merged or given up. `waits`: it is held instead,
 * until the pull request with that URL is merged. `asked`: the user sent it with 'send all', rather than the setting.
 * `fixed`: when the session reported a fix, once the task has a later job that says nothing about it. `since`: its age among the
 * PR alerts, which a new commit does not change. `again`: an agent had an earlier alert of this pull request. */
export type AlertConflict = { taskId: number; url: string; id: string; waits?: string; asked: boolean; fixed?: number; since?: number; again?: boolean };
export type AlertModel = { model?: string; thinking?: string };
export const ACTIVE: readonly AlertState[] = ['queued', 'working', 'needs_you'];
/** What is sent without the user for one task within a day, unless set otherwise: a fix that fails again must not repeat without end. */
export const AUTO_ATTEMPTS = 3;
const DAY = 86_400_000, START_MS = 60_000;
type Row = Record<string, unknown>;

export class AlertQueue {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }
  static schema = `
    CREATE TABLE IF NOT EXISTS fw_alert_jobs (task_id INTEGER PRIMARY KEY, seq INTEGER NOT NULL, state TEXT NOT NULL, ids TEXT NOT NULL, messages TEXT NOT NULL, note TEXT, changed INTEGER NOT NULL, why TEXT);
    CREATE TABLE IF NOT EXISTS fw_alert_own (task_id INTEGER NOT NULL, id TEXT NOT NULL, url TEXT, head TEXT, problem TEXT, prior TEXT, given INTEGER NOT NULL, asked INTEGER NOT NULL, failed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(task_id,id));
    CREATE TABLE IF NOT EXISTS fw_alert_sent (task_id INTEGER NOT NULL, id TEXT NOT NULL, PRIMARY KEY(task_id,id));
    CREATE TABLE IF NOT EXISTS fw_alert_sends (task_id INTEGER NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS fw_alert_conflicts (task_id INTEGER NOT NULL, url TEXT NOT NULL, id TEXT NOT NULL, waits TEXT, asked INTEGER NOT NULL DEFAULT 0, fixed INTEGER, since INTEGER, again INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(task_id,url));
    CREATE TABLE IF NOT EXISTS fw_alert_attempts (task_id INTEGER PRIMARY KEY, at INTEGER NOT NULL, outcome TEXT, note TEXT, file TEXT);
    CREATE TABLE IF NOT EXISTS fw_alert_session (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER, identity TEXT, file TEXT, starting INTEGER NOT NULL DEFAULT 0, model TEXT, thinking TEXT);
    INSERT OR IGNORE INTO fw_alert_session(id) VALUES (1);`;
  transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = run(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  jobs(): AlertJob[] {
    return (this.db.prepare('SELECT * FROM fw_alert_jobs ORDER BY seq').all() as Row[]).map(row => ({ taskId: Number(row.task_id), seq: Number(row.seq), state: row.state as AlertState,
      ids: JSON.parse(String(row.ids)), messages: JSON.parse(String(row.messages)), ...(row.note ? { note: String(row.note) } : {}), ...(row.why ? { why: row.why as AlertJob['why'] } : {}), changed: Number(row.changed) }));
  }
  own(taskId: number): OwnAlert[] {
    return (this.db.prepare('SELECT * FROM fw_alert_own WHERE task_id=? ORDER BY given').all(taskId) as Row[]).map(row => ({ taskId, id: String(row.id), ...(row.url ? { url: String(row.url) } : {}), ...(row.head ? { head: String(row.head) } : {}), ...(row.problem ? { problem: String(row.problem) } : {}), ...(row.prior ? { prior: String(row.prior) } : {}),
      given: Number(row.given), asked: !!row.asked, failed: !!row.failed }));
  }
  /** Follows an alert that the own agent is given. */
  give({ taskId, id, url, head, problem, prior, given, asked, failed }: OwnAlert): void {
    this.db.prepare('INSERT OR REPLACE INTO fw_alert_own VALUES (?,?,?,?,?,?,?,?,?)').run(taskId, id, url ?? null, head ?? null, problem ?? null, prior ?? null, given, Number(asked), Number(failed));
    this.db.prepare('INSERT OR IGNORE INTO fw_alert_sent VALUES (?,?)').run(taskId, id);
  }
  /** Before the own agent took it, nobody worked on it either. */
  withdraw(taskId: number, id: string): void {
    if (this.db.prepare('DELETE FROM fw_releases WHERE task_id=? AND id=? AND delivered=0').run(taskId, id).changes) this.untouched(taskId, [id]);
    this.unfollow(taskId, id);
  }
  unfollow(taskId: number, id: string): void { this.db.prepare('DELETE FROM fw_alert_own WHERE task_id=? AND id=?').run(taskId, id); }
  /** Differs once anybody did something about a task's alerts. */
  mark(taskId: number): string { return JSON.stringify([this.job(taskId)?.changed, this.own(taskId).map(({ id, given, failed }) => [id, given, failed])]); }
  job(taskId: number): AlertJob | undefined { return this.jobs().find(job => job.taskId === taskId); }
  put(job: Omit<AlertJob, 'seq' | 'changed'>): void {
    this.db.prepare(`INSERT OR REPLACE INTO fw_alert_jobs(task_id,seq,state,ids,messages,note,changed,why)
      VALUES (?,(SELECT COALESCE(MAX(seq),0)+1 FROM fw_alert_jobs),?,?,?,?,?,?)`)
      .run(job.taskId, job.state, JSON.stringify(job.ids), JSON.stringify(job.messages), job.note ?? null, Date.now(), job.why ?? null);
    const sent = this.db.prepare('INSERT OR IGNORE INTO fw_alert_sent VALUES (?,?)');
    for (const id of job.ids) sent.run(job.taskId, id);
  }
  /** Alerts of this task an agent was given at any time. Each is sent once without the user, who decides after that. */
  sent(taskId: number): Set<string> { return new Set((this.db.prepare('SELECT id FROM fw_alert_sent WHERE task_id=?').all(taskId) as { id: string }[]).map(({ id }) => id)); }
  /** Leaves these alerts to the task's own agent. */
  release(taskId: number, ids: readonly string[]): void {
    const job = this.job(taskId), rest = job?.ids.filter(id => !ids.includes(id)) ?? [];
    if (!rest.length) this.drop(taskId);
    else this.db.prepare('UPDATE fw_alert_jobs SET ids=? WHERE task_id=?').run(JSON.stringify(rest), taskId);
  }
  /** Only from one of the given states: the user or the session may have moved it meanwhile. */
  move(taskId: number, from: readonly AlertState[], state: AlertState, note?: string): boolean {
    return this.db.prepare(`UPDATE fw_alert_jobs SET state=?,note=?,changed=? WHERE task_id=? AND state IN (${from.map(() => '?').join()})`)
      .run(state, note?.slice(0, 1000) || null, Date.now(), taskId, ...from).changes > 0;
  }
  take(job: AlertJob, ids: string[], messages: string[]): void {
    this.untouched(job.taskId, job.ids.filter(id => !ids.includes(id)));
    this.db.prepare("UPDATE fw_alert_jobs SET state='working',note=NULL,ids=?,messages=?,changed=? WHERE task_id=?").run(JSON.stringify(ids), JSON.stringify(messages), Date.now(), job.taskId);
  }
  /** Once, for what the session had before conflicts were recorded: others wait for those too. */
  adoptConflicts(): void {
    this.db.exec(`INSERT OR IGNORE INTO fw_alert_conflicts(task_id,url,id,since)
      SELECT notice.task_id,notice.url,notice.id,notice.rowid FROM fw_alert_jobs AS job, json_each(job.ids) AS sent
      JOIN fw_pr_notices AS notice ON notice.task_id=job.task_id AND notice.id=sent.value
      JOIN fw_jobs AS saved ON saved.task_id=notice.task_id AND saved.watcher_id=notice.watcher_id
      WHERE job.state IN ('queued','working','needs_you','fixed') AND (json_extract(saved.job,'$.result.state')='conflict' OR EXISTS
        (SELECT 1 FROM json_each(saved.job,'$.result.items') AS item WHERE json_extract(item.value,'$.url')=notice.url AND json_extract(item.value,'$.state')='conflict'))
      ORDER BY job.seq,notice.rowid`);
  }
  /** In the order they were first sent or held. */
  conflicts(): AlertConflict[] {
    return (this.db.prepare('SELECT * FROM fw_alert_conflicts ORDER BY rowid').all() as Row[]).map(row => ({ taskId: Number(row.task_id), url: String(row.url), id: String(row.id),
      ...(row.waits ? { waits: String(row.waits) } : {}), asked: !!row.asked, ...(row.fixed ? { fixed: Number(row.fixed) } : {}), ...(row.since ? { since: Number(row.since) } : {}), ...(row.again ? { again: true } : {}) }));
  }
  keep({ taskId, url, id, waits, asked, fixed, again }: AlertConflict): void {
    this.db.prepare('INSERT INTO fw_alert_conflicts VALUES (?,?,?,?,?,?,(SELECT rowid FROM fw_pr_notices WHERE id=?),?) ON CONFLICT(task_id,url) DO UPDATE SET id=excluded.id,waits=excluded.waits,asked=excluded.asked,fixed=excluded.fixed,again=excluded.again').run(taskId, url, id, waits ?? null, Number(asked), fixed ?? null, id, Number(!!again));
  }
  forget({ taskId, url }: Pick<AlertConflict, 'taskId' | 'url'>): void { this.db.prepare('DELETE FROM fw_alert_conflicts WHERE task_id=? AND url=?').run(taskId, url); }
  /** Dropped before a turn: nobody works on these, so nothing waits for them, unless an earlier turn did. */
  private untouched(taskId: number, ids: readonly string[]): void {
    this.db.prepare('DELETE FROM fw_alert_conflicts WHERE task_id=? AND waits IS NULL AND again=0 AND id IN (SELECT value FROM json_each(?))').run(taskId, JSON.stringify(ids));
  }
  /** How the session's last turn on this task ended. */
  attempt(taskId: number): AlertAttempt | undefined {
    const last = this.db.prepare('SELECT * FROM fw_alert_attempts WHERE task_id=?').get(taskId) as Row | undefined;
    return last && { at: new Date(Number(last.at)).toISOString(), outcome: (last.outcome ?? 'unreported') as AlertAttempt['outcome'],
      ...(last.note ? { note: String(last.note) } : {}), ...(last.file ? { transcript: String(last.file) } : {}) };
  }
  /** Without an outcome: a turn on this task began. */
  attempted(taskId: number, outcome?: AlertOutcome, note?: string): void {
    this.db.prepare('INSERT OR REPLACE INTO fw_alert_attempts VALUES (?,?,?,?,?)').run(taskId, Date.now(), outcome ?? null, note?.slice(0, 1000) || null, this.session().file ?? null);
  }
  drop(taskId: number): void {
    const job = this.job(taskId); if (job?.state === 'queued') this.untouched(taskId, job.ids);
    this.db.prepare('DELETE FROM fw_alert_jobs WHERE task_id=?').run(taskId);
  }
  /** Jobs of tasks no longer in progress go, so that an open question on one does not hold up the queue. A turn still running reports first. */
  tidy(started: ReadonlySet<number>): void {
    for (const job of this.jobs()) if (job.state !== 'working' && !started.has(job.taskId)) this.drop(job.taskId);
    for (const table of ['fw_alert_sent', 'fw_alert_attempts', 'fw_alert_own'])
      for (const { task_id: id } of this.db.prepare(`SELECT DISTINCT task_id FROM ${table}`).all() as { task_id: number }[])
        if (!started.has(id)) this.db.prepare(`DELETE FROM ${table} WHERE task_id=?`).run(id);
  }
  /** Whether this task may be sent once more today without the user, to either agent; if so, it counts. */
  allowAuto(taskId: number, tries = AUTO_ATTEMPTS): boolean {
    this.db.prepare('DELETE FROM fw_alert_sends WHERE at<?').run(Date.now() - DAY);
    if (Number(this.db.prepare('SELECT COUNT(*) AS n FROM fw_alert_sends WHERE task_id=?').get(taskId)!.n) >= tries) return false;
    this.db.prepare('INSERT INTO fw_alert_sends VALUES (?,?)').run(taskId, Date.now());
    return true;
  }
  /** Jobs that only wait for the user go back to nobody, so 'send all' takes them again. */
  forgetReturned(): void {
    this.transaction(() => {
      this.db.exec("DELETE FROM fw_alert_jobs WHERE state IN ('closed','missing','removed'); DELETE FROM fw_alert_sent");
      const sent = this.db.prepare('INSERT OR IGNORE INTO fw_alert_sent VALUES (?,?)');
      for (const { taskId, ids } of this.jobs()) for (const id of ids) sent.run(taskId, id);
      this.db.exec('INSERT OR IGNORE INTO fw_alert_sent SELECT task_id,id FROM fw_alert_own');
    });
  }

  session(): AlertModel & { state: 'open' | 'starting' | 'closed'; pid?: number; file?: string; missing: boolean } {
    const row = this.db.prepare('SELECT * FROM fw_alert_session').get() as Row;
    const pid = row.pid === null ? undefined : Number(row.pid), open = pid !== undefined && !dead(pid, row.identity);
    return { state: open ? 'open' : Number(row.starting) > Date.now() ? 'starting' : 'closed', missing: pid === undefined,
      ...(pid !== undefined ? { pid } : {}), ...(row.file ? { file: String(row.file) } : {}),
      ...(row.model ? { model: String(row.model) } : {}), ...(row.thinking ? { thinking: String(row.thinking) } : {}) };
  }
  /** What the next alert runs on. */
  use({ model, thinking }: AlertModel): void {
    this.db.prepare('UPDATE fw_alert_session SET model=?,thinking=? WHERE model IS NOT ? OR thinking IS NOT ?').run(model ?? null, thinking ?? null, model ?? null, thinking ?? null);
  }
  /** False when one is open or opening already. Jobs of the session before this one go back to the user first. */
  starting(): boolean {
    return this.transaction(() => {
      if (this.session().state !== 'closed') return false;
      this.settle(); this.db.prepare('UPDATE fw_alert_session SET pid=NULL,identity=NULL,starting=?').run(Date.now() + START_MS);
      return true;
    });
  }
  notStarted(): void { this.db.prepare('UPDATE fw_alert_session SET starting=0').run(); }
  /** Whether this process is the alert session: launched as one, or already registered before /reload or /new.
   * A Pi that opened late does not replace the one that was opened after it. After /resume of another conversation it is one no more. */
  register(launched: boolean, file: string | undefined, reload: boolean, resumed = false): boolean {
    return this.transaction(() => {
      if (!resumed || !this.mine() || this.session().file === file) return this.claim(launched, file, reload);
      this.db.prepare("UPDATE fw_alert_jobs SET state='closed',note=NULL,changed=? WHERE state IN ('queued','working','needs_you')").run(Date.now());
      this.db.exec('UPDATE fw_alert_session SET pid=NULL,identity=NULL,file=NULL');
      return false;
    });
  }
  private claim(launched: boolean, file: string | undefined, reload: boolean): boolean {
    if (!this.mine() && (!launched || this.session().state === 'open')) return false;
    this.db.prepare('UPDATE fw_alert_session SET pid=?,identity=?,file=?,starting=0').run(process.pid, processIdentity(process.pid) ?? null, file ?? null);
    // Another conversation cannot finish what an earlier one began. After /reload only an open question remains.
    if (reload) this.db.prepare("UPDATE fw_alert_jobs SET state='unsolved',note='The session was reloaded before it reported a result.',changed=? WHERE state='working'").run(Date.now());
    else this.db.prepare("UPDATE fw_alert_jobs SET state='closed',note=NULL,changed=? WHERE state IN ('working','needs_you')").run(Date.now());
    return true;
  }
  mine(): boolean { const row = this.db.prepare('SELECT pid,identity FROM fw_alert_session').get() as Row; return row.pid === process.pid && !dead(process.pid, row.identity); }
  /** Without a session nobody works on its jobs. */
  settle(): void {
    if (!this.jobs().some(job => ACTIVE.includes(job.state))) return;
    const { state, missing } = this.session();
    if (state === 'closed') this.db.prepare("UPDATE fw_alert_jobs SET state=?,note=NULL,changed=? WHERE state IN ('queued','working','needs_you')").run(missing ? 'missing' : 'closed', Date.now());
  }
}
