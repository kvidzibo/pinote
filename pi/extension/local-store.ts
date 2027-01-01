// Private to the local CLI and Pi. Never put responses in task fields, phone
// transcripts or launch requests. The one-shot Kitty launch ID names an execution.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { validWorkerUsage, type WorkerUsage } from './worker-usage.ts';
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pendingPRs, recordPRs, type PRItem, type PRNotice } from './pr-events.ts';

const BUSY_MS = 2000;
const START_MS = 120_000;
const HEARTBEAT_MS = 15_000;

// kill(pid, 0) alone cannot distinguish a reused PID after a restart.
export function processIdentity(pid: number) {
  try {
    if (process.platform === 'linux') {
      // Field 22 is ticks since boot. The parenthesized comm can include
      // spaces and ')' so count fields only after the final closing paren.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      if (/^\d+$/.test(start)) return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() + ':' + start;
    } else if (process.platform === 'darwin') {
      return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='],
        { encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
    }
  } catch { /* Unknown identity is not evidence of death. */ }
}

// Uncertainty counts as alive: only a missing or replaced process is proof of death.
export function dead(pid: number, identity: unknown) {
  try { process.kill(pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  const current = identity && processIdentity(pid);
  return !!current && current !== identity;
}

/** When a run whose process died ended: its last entry in the session file, or undefined without one. Read from the end: these files can be huge. */
function lastEntry(file: string, from: number, before: number) {
  const fd = openSync(file, 'r');
  // Pi adds queued messages to a run within milliseconds. Later ones are from someone who reopened the session.
  let end: number | undefined, added: number | undefined, later: number | undefined;
  const reopened = (at: number) => added !== undefined && added - at > 1000;
  try {
    let rest = Buffer.alloc(0);
    for (let start = fstatSync(fd).size; start > 0;) {
      const length = Math.min(start, 1 << 20), chunk = Buffer.alloc(length);
      readSync(fd, chunk, 0, length, start -= length);
      const text = Buffer.concat([chunk, rest]), cut = start ? text.indexOf(10) : -1;
      if (start && cut < 0) { rest = text; continue; } // Still inside one line.
      rest = text.subarray(0, Math.max(0, cut));
      for (const line of text.toString('utf8', cut + 1).split('\n').reverse()) {
        let entry;
        try { entry = JSON.parse(line); }
        catch { if (line.trim()) added = later; continue; } // Cut off by a crash, perhaps with a message added to it.
        const at = Date.parse(entry?.timestamp);
        if (at < from) return reopened(from) ? undefined : end;
        // Reopening also adds entries of other types. Pinote's own context can come at any time, as after compaction.
        if (entry?.type !== 'message' && entry?.type !== 'custom_message' || entry.customType === 'pinote-context' || !(at < before)) continue;
        if (end === undefined || reopened(at)) end = at;
        added = ['assistant', 'toolResult'].includes(entry.message?.role) ? undefined : at;
        later = at;
      }
    }
    return reopened(from) ? undefined : end;
  } finally { closeSync(fd); }
}
// The pid of a run that ended because its process died, before its start if it saved nothing. Older versions read it as a run without a price.
const INTERRUPTED = 0;

// Shared with the dispatch reservation check. The listener only reads notes;
// the authoritative slot and revision checks still run in the CLI transaction.
export const capacitySQL = `SELECT max_parallel, capacity_epoch, (SELECT count(*) FROM notes n
      LEFT JOIN agent_dispatches d ON d.note_id=n.id
      WHERE n.agent_status IN ('working','needs_input') OR (d.note_id IS NOT NULL AND d.pi_session_id IS NULL)) AS occupied,
      (SELECT count(*) FROM notes WHERE agent_status='needs_input') AS waiting
      FROM agent_limits`;

type Manager = { session: string | null; token: string | null; pid: number | null; heartbeat: number; capacity_epoch: number };
type Wake = { task_id: number; revision: string; outcome: 'assigned' | 'reply'; launch_id: string | null };
type WakeNotice = Wake & { event_id: string };
export type Outcome = 'response' | 'error' | 'interrupted' | 'settled' | 'exited';
type Execution = {
  launch_id: string; task_id: number; manager_session: string; worker_session: string | null;
  status: 'starting' | 'running' | 'idle' | 'review' | 'paused' | 'queued' | 'closed' | 'detached' | 'retired'; revision: string;
};
type Notice = { event_id: string; launch_id: string; task_id: number; outcome: Outcome };
type Event = Omit<Notice, 'task_id'> & { worker_session: string | null; text: string; at: number };
export type Binding = { launch_id: string; worker_session: string };
export type Activity = 'busy' | 'settled' | 'interrupted';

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
        (n.agent_status IN ('assigned','working','needs_input') AND d.launch_id=? AND d.pi_session_id=?))`)
      .get(task, key.launch_id, key.worker_session, key.launch_id, key.worker_session);
    if (!row) return;
    if (row.state === 'done') return row.agent_accepted === 1 ? 'accepted' : undefined;
    return row.agent_status === 'complete' ? 'review' : 'active';
  } finally { notes.close(); }
}

// An empty group has no charge to add. Missing prices in a nonempty
// group make the known subtotal a lower bound, not a free run.
function subtotal(prices: (number | null)[]) {
  let usd: number | null = null, partial = false;
  for (const price of prices) {
    if (price === null) { partial = true; continue; }
    const sum: number = (usd ?? 0) + price;
    if (Number.isFinite(sum)) usd = sum;
    else partial = true;
  }
  return { usd, partial };
}
type Subtotal = ReturnType<typeof subtotal>;
/** Work on a task selected by a person: total settled agent time in ms, the starts of runs still going, and whether settled work still needs a summary. */
export type TaskRun = { worked: number; running: number[]; finished: number | null; usd: number | null; partial: boolean; pending: boolean };
export type ChildUsage = { count: number; usd: number | null; partial: boolean };
export type ChildReport = { child: number; usd: number | null; partial: boolean };
/** A slash command used on an ordinary task. One sent while Pi was idle shares its ID, and so its time and cost, with the agent run it started. */
export type CommandUse = { id: string; task: number; command: string; args: string; started: number; queued: boolean };
/** `finished`: null while it goes on, undefined when unknown. */
export type RecordedCommand = CommandUse & { finished?: number | null; usd: number | null };
export type OrdinaryRun = { id: string; task: number; file: string; started: number; finished: number | null; usd: number | null };
/** The judge's answer for one stop of a task's agent. `model` is null when no model was asked, `commits` the head of each unmerged pull request,
 * `diffs` the digest of each diff the judge read, `toRead` whether a finished task has something the user must read first: it is never completed without them. */
export type Verdict = { verdict: 'finished' | 'send_back' | 'needs_user'; reason: string; model: string | null; thinking: string | null; usd: number | null; commits: Record<string, string>; diffs?: Record<string, string>; toRead?: true };
/** `outdated`: the agent went on, a pull request got another commit, or the task was edited. */
export type TaskVerdict = Omit<Verdict, 'commits' | 'diffs' | 'toRead'> & { at: number; outdated: boolean };
/** A verdict that still counts. `content` tells the judged task from an edited one, `file` is the session it is about, `touched` whether
 * the user typed or sent something for the task since that agent stopped, `sends` how often it was sent back since the user's last message,
 * `compacting` whether a session compacts before it takes the reason, `complete` whether nothing is left but the user's review. */
export type OpenVerdict = { task: number; run: string; verdict: Verdict['verdict']; reason: string; at: number; commits: Record<string, string>; diffs: Record<string, string>; content: string; file: string; sent: number | null; sends: number; touched: boolean; compacting: boolean; complete: boolean; toRead: boolean };
/** A pull request of a completed task: its merge commit and how its checks ended, if known. */
export type MergedPR = { url: string; merge?: string; checks?: 'passed' | 'failed' | 'pending' | 'none' };
/** What the judge did for a task it completed, or left to the user as Agent complete, since the task was completed before. `usd` is null when a price is unknown, `prs` missing
 * for a task completed before they were saved. `session`: `open` without a task, `busy` with another one, `gone` with its file. `sent`: what its session took. `runs`: when its agent worked, from start to end. */
export type FinishedTask = { run: string; at: number; reason: string; model: string | null; thinking: string | null; usd: number | null; verdicts: number;
  checked: boolean; prs?: MergedPR[]; sent: { at: number; reason: string }[]; runs: [number, number][]; session: 'open' | 'busy' | 'closed' | 'gone' };
/** What Pinote did about one judgement. `why` can name pull requests by their address, and is never conversation text except for the judge's reason. */
export type JudgeStep = { at: number; step: 'waited' | 'try' | 'checked' | 'sent' | 'thought' | 'answered' | 'suggested' | 'dropped' | 'failed' | 'limit' | 'retry' | 'gave_up' | 'outdated' | 'changed' | 'held' | 'merged' | 'sent_back' | 'taken' | 'withdrawn' | 'complete' | 'created' | 'done' | 'started' | 'not_started' | 'alert';
  why?: string; verdict?: Verdict['verdict']; count?: number; of?: number; until?: number; task?: number; url?: string; /** Sent back without permission to save follow-up tasks: always, since the judge suggests them to the user. */ asks?: true; /** Follow-up tasks the judge suggested, as it ticked them, or those created from them. */ tasks?: { title: string; id?: number; ticked?: true }[]; /** Its session is compacted first, for this reason. */ compacts?: string;
  prs?: { url: string; state: string; checks?: string; draft?: true }[]; worktrees?: { path: string; merged: boolean }[] };
/** One try to judge a stop. `verdict` and `reason` are the judge's own, also when they were never saved because the agent went on meanwhile. `session` is the ID of its Pi session. */
export type JudgeTry = { run: string; task: number; stopped: number; started: number; ended: number | null; model: string | null; thinking: string | null; usd: number | null;
  session: string | null; verdict: Verdict['verdict'] | null; reason: string | null; failure: string | null; steps: JudgeStep[] };
/** A try with what became of its verdict since. `verdict` and `reason` are then the current ones. `id` is negative for a verdict from before tries were saved. */
export type LoggedTry = JudgeTry & { id: number; outdated: boolean; commits: string[]; sent: number | null; taken: number | null; done: number | null; complete: boolean; /** The user typed or sent something since that agent stopped. */ touched: boolean };
/** How many steps one try keeps. */
const MAX_STEPS = 300;
/** Where the judge's Pi sessions are, beside the database. */
export const judgeSessions = (database: string) => join(dirname(realpathSync.native(database)), 'judge-sessions');
/** How long a session may need to open and take the reason it was sent back for. */
export const TAKE_MS = 5 * 60_000;
/** How the last run of a task's own agent goes, or when it ended. */
export type AgentStop = { run: string; file: string; working: boolean; at: number; touched: boolean };
/** When a task was started last. A verdict from before that is about other work. */
export const LAST_START = "coalesce((SELECT MAX(occurred_at) FROM events WHERE note_id=notes.id AND action='start'),'')";
/** Names what a verdict is about: the task as it was started, its tag, which decides the folder, text and fields. */
export const judgedContent = ({ started, tag, text, agent_notes }: { started: string; tag: string | null; text: string; agent_notes: unknown }) =>
  createHash('sha256').update(JSON.stringify([started, tag, text, agent_notes])).digest('hex');
export type TaskCosts = { manager: Subtotal; earlier: Subtotal; total: Subtotal };

// A follow-up invalidates the previous total until the new turn settles.
const costQuery = `SELECT launch_id,pid,CASE WHEN status IN ('idle','review','paused','closed','retired') THEN usd END AS usd
  FROM worker_costs JOIN executions USING(launch_id) WHERE launch_id=?`;
function estimate(path: string, row: Record<string, unknown> | undefined) {
  const usd = row?.usd;
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) return null;
  return row?.pid && existsSync(busyFile(path, String(row.launch_id))) ? null : usd;
}

// Two sessions can work on one task: the run that ended last counts, and only while no other one goes on.
const PASSED = `EXISTS (SELECT 1 FROM task_runs n WHERE n.task_id=r.task_id AND n.id<>r.id
  AND (n.finished IS NULL AND NOT gone(n.pid,n.identity) OR n.finished>r.finished OR n.finished=r.finished AND n.rowid>r.rowid))`;
/** Ends the content of a verdict whose agent was sent back. Without it, a Pi from before 0.162.0 would allow the agent to save follow-up tasks. */
const ASKS = ':asks';
/** Begins the content of a verdict whose session has to be compacted before it takes the reason, followed by the claim of the process that does so. A Pi that does not know this takes it for another task's. */
const COMPACT = 'compact', COMPACTS = /^compact(?:-([^:]+))?:/;
const plainContent = (content: unknown) => String(content).replace(COMPACTS, '').split(':')[0];
/** Follows the content once the desktop weighed the session's prompt cache before it sent the reason. One that does not know this never did. */
const WEIGHED = ':weighed';
/** One process compacting the session for one send-back. */
export type CompactClaim = { run: string; token: string };
const claimed = ({ content, sent, taken }: Record<string, unknown>, { token }: CompactClaim) => sent !== null && taken === null && COMPACTS.exec(String(content))?.[1] === token;
/** In `outdated`: a pull request got another commit, so the same stop is judged again. */
const JUDGE_AGAIN = 2;
const UNJUDGED = `SELECT s.* FROM task_stops s JOIN task_runs r ON r.id=s.run WHERE r.finished IS NOT NULL AND NOT ${PASSED}
  AND NOT EXISTS (SELECT 1 FROM task_verdicts v WHERE v.run=s.run AND v.outdated<>${JUDGE_AGAIN})`;
/** What a verdict's column says about its pull requests, by URL, and whether there is something to read. */
const judgedPRs = (row: Record<string, unknown>): Required<Pick<Verdict, 'commits' | 'diffs'>> & { toRead: boolean } => { const { diffs = {}, toRead, ...commits } = JSON.parse(String(row.commits)); return { commits, diffs, toRead: !!toRead }; };
const hasTable = (db: DatabaseSync, name: string) => !!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
// Stops recorded by a Pi that does not tell what the user types have no row in verdict_acts: their verdicts are only shown.
// A row in judge_done without a time in verdict_acts means Agent complete. The first newer writer creates that table.
const openVerdict = (db: DatabaseSync) => `SELECT v.*,r.file,a.content,a.sent,a.taken,coalesce(max(i.typed,i.sent)>=r.finished,0) AS touched,coalesce(i.sent>=r.finished,0) AS answered,
  ${hasTable(db, 'judge_done') ? 'EXISTS (SELECT 1 FROM judge_done d WHERE d.run=v.run)' : '0'} AS complete,
  (SELECT COUNT(*) FROM verdict_acts s WHERE s.task_id=v.task_id AND s.sent>coalesce(i.sent,0)) AS sends
  FROM task_verdicts v JOIN task_runs r ON r.id=v.run JOIN verdict_acts a ON a.run=v.run LEFT JOIN task_input i ON i.task_id=v.task_id
  WHERE v.outdated=0 AND a.done IS NULL AND NOT ${PASSED}
  AND NOT EXISTS (SELECT 1 FROM task_runs n WHERE n.task_id=r.task_id AND n.started>r.finished)`; // Also one a crash cut off: nobody judged what it left.

/** Whether such a verdict is about a task left to the user as Agent complete, with this content. */
const waitsForReview = (row: Record<string, unknown>, content: string | undefined) => !!row.complete && !row.answered && row.content === content;

// A contended writer cannot revoke an earlier settlement in SQLite yet.
// This launch-specific fence contains only lifecycle metadata, never text.
function busyFile(path: string, launch: string) {
  return path + '.' + encodeURIComponent(launch) + '.busy';
}

export class LocalStore {
  private db: DatabaseSync;
  private readonly path: string;
  private constructor(db: DatabaseSync, path: string) {
    this.db = db;
    this.path = path;
    db.exec(`PRAGMA busy_timeout=${BUSY_MS};
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS executions (
        seq INTEGER PRIMARY KEY, launch_id TEXT UNIQUE NOT NULL, task_id INTEGER NOT NULL, manager_session TEXT NOT NULL,
        worker_session TEXT, pid INTEGER, revision TEXT NOT NULL, status TEXT NOT NULL, started INTEGER NOT NULL,
        reply TEXT, reply_to TEXT);
      CREATE INDEX IF NOT EXISTS owners ON executions(manager_session,status);
      CREATE INDEX IF NOT EXISTS tasks ON executions(task_id);
      CREATE TABLE IF NOT EXISTS manager_costs (
        task_id INTEGER NOT NULL, event_id TEXT NOT NULL, usd REAL, PRIMARY KEY(task_id,event_id));
      CREATE TABLE IF NOT EXISTS worker_costs (
        launch_id TEXT PRIMARY KEY REFERENCES executions(launch_id) ON DELETE CASCADE, usd REAL);
      CREATE TABLE IF NOT EXISTS worker_usage (
        launch_id TEXT PRIMARY KEY REFERENCES executions(launch_id) ON DELETE CASCADE, usage TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS responses (
        seq INTEGER PRIMARY KEY, event_id TEXT UNIQUE NOT NULL, launch_id TEXT NOT NULL REFERENCES executions(launch_id),
        outcome TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL,
        seen INTEGER NOT NULL DEFAULT 0, notified INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS timeline ON responses(launch_id);
      CREATE TABLE IF NOT EXISTS silent_exits (
        launch_id TEXT PRIMARY KEY REFERENCES executions(launch_id) ON DELETE CASCADE);
      CREATE TRIGGER IF NOT EXISTS silence_late_exit AFTER INSERT ON responses
        WHEN NEW.outcome='exited' AND EXISTS (SELECT 1 FROM silent_exits WHERE launch_id=NEW.launch_id)
        BEGIN
          UPDATE responses SET notified=1 WHERE seq=NEW.seq;
          DELETE FROM silent_exits WHERE launch_id=NEW.launch_id;
        END;
      CREATE TABLE IF NOT EXISTS queue_manager (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), session TEXT, token TEXT, pid INTEGER,
        heartbeat INTEGER NOT NULL, capacity_epoch INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS wakes (
        manager TEXT NOT NULL, task_id INTEGER NOT NULL, revision TEXT NOT NULL, outcome TEXT NOT NULL,
        event_id TEXT UNIQUE NOT NULL, notified INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0,
        folder TEXT, failed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(manager,task_id));
      CREATE TABLE IF NOT EXISTS pr_events (
        seq INTEGER PRIMARY KEY, launch_id TEXT NOT NULL REFERENCES executions(launch_id) ON DELETE CASCADE,
        url TEXT NOT NULL, event_id TEXT UNIQUE NOT NULL, snapshot TEXT NOT NULL, changes TEXT NOT NULL,
        work INTEGER NOT NULL, notified INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS pr_history ON pr_events(launch_id,url);
      CREATE TABLE IF NOT EXISTS verified_reports (
        launch_id TEXT PRIMARY KEY REFERENCES executions(launch_id) ON DELETE CASCADE, event_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS review_channels (
        launch_id TEXT PRIMARY KEY REFERENCES executions(launch_id) ON DELETE CASCADE,
        parked INTEGER NOT NULL DEFAULT 0, wake_epoch INTEGER NOT NULL DEFAULT -1);
      CREATE TABLE IF NOT EXISTS worker_processes (
        launch_id TEXT PRIMARY KEY REFERENCES executions(launch_id) ON DELETE CASCADE, identity TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS last_messages (
        launch_id TEXT PRIMARY KEY REFERENCES executions(launch_id) ON DELETE CASCADE, revision TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_sessions (
        task_id INTEGER NOT NULL, session TEXT NOT NULL, file TEXT NOT NULL, pid INTEGER NOT NULL, identity TEXT,
        open INTEGER NOT NULL, used INTEGER NOT NULL, PRIMARY KEY(task_id,session,pid));
      CREATE TABLE IF NOT EXISTS agent_turns (pid INTEGER PRIMARY KEY, identity TEXT);
      CREATE TABLE IF NOT EXISTS task_runs (
        id TEXT PRIMARY KEY, task_id INTEGER NOT NULL, file TEXT NOT NULL, pid INTEGER NOT NULL, identity TEXT,
        started INTEGER NOT NULL, finished INTEGER, usd REAL);
      CREATE INDEX IF NOT EXISTS task_run ON task_runs(task_id);
      CREATE TABLE IF NOT EXISTS command_runs (
        id TEXT PRIMARY KEY, task_id INTEGER NOT NULL, command TEXT NOT NULL, arguments TEXT NOT NULL,
        started INTEGER NOT NULL, queued INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tag_changes (previous TEXT NOT NULL, tag TEXT, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS task_children (
        run TEXT NOT NULL, child INTEGER NOT NULL, task_id INTEGER NOT NULL, usd REAL, partial INTEGER NOT NULL,
        PRIMARY KEY(run,child));
      CREATE TABLE IF NOT EXISTS child_launches (
        launch_id TEXT PRIMARY KEY REFERENCES executions(launch_id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS open_child_runs (run TEXT PRIMARY KEY, task_id INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS task_summaries (task_id INTEGER PRIMARY KEY, finished INTEGER NOT NULL, report TEXT, previous TEXT);
      CREATE TABLE IF NOT EXISTS passed_reports (task_id INTEGER PRIMARY KEY, report TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_stops (run TEXT PRIMARY KEY, task_id INTEGER NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS task_verdicts (
        run TEXT PRIMARY KEY, task_id INTEGER NOT NULL, at INTEGER NOT NULL, verdict TEXT NOT NULL, reason TEXT NOT NULL,
        model TEXT, thinking TEXT, usd REAL, commits TEXT NOT NULL, outdated INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS verdict_task ON task_verdicts(task_id);
      CREATE TABLE IF NOT EXISTS verdict_acts (
        run TEXT PRIMARY KEY, task_id INTEGER NOT NULL, content TEXT NOT NULL, sent INTEGER, taken INTEGER, done INTEGER);
      CREATE TABLE IF NOT EXISTS judge_done (run TEXT PRIMARY KEY, task_id INTEGER NOT NULL, prs TEXT, checked INTEGER);
      CREATE TABLE IF NOT EXISTS judge_log (
        id INTEGER PRIMARY KEY, run TEXT NOT NULL, task_id INTEGER NOT NULL, stopped INTEGER NOT NULL, started INTEGER NOT NULL, ended INTEGER, model TEXT, thinking TEXT, usd REAL,
        session TEXT, verdict TEXT, reason TEXT, failure TEXT, steps TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS judge_log_run ON judge_log(run);
      CREATE TABLE IF NOT EXISTS requested_changes (
        task_id INTEGER PRIMARY KEY, file TEXT NOT NULL, text TEXT NOT NULL, started TEXT NOT NULL, taken INTEGER);
      CREATE TABLE IF NOT EXISTS close_requests (pid INTEGER PRIMARY KEY, session TEXT NOT NULL, task_id INTEGER NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS task_input (task_id INTEGER PRIMARY KEY, typed INTEGER NOT NULL, sent INTEGER NOT NULL);`);
  }

  /** Undefined when missing; throws for a file that is not safe to open. */
  static path(database: string, create: boolean) {
    const path = realpathSync.native(database) + '.local.db';
    if (create) {
      try { closeSync(openSync(path, 'wx', 0o600)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error('Unsafe local database');
    return path;
  }

  /** The highest task ID with local history, or 0. */
  static lastTask(database: string) {
    const path = LocalStore.path(database, false);
    if (!path) return 0;
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
    try {
      db.exec(`PRAGMA busy_timeout=${BUSY_MS}`);
      const tables = db.prepare(`SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c
        WHERE m.type='table' AND c.name='task_id'`).all();
      return Math.max(0, ...tables.map(({ name }) => Number(db.prepare(`SELECT max(task_id) AS last FROM "${name}"`).get()!.last)));
    } finally { db.close(); }
  }

  // The task stays reserved for reconciliation. Only a durable exit receipt
  // for the exact current dispatch discounts a slot, never a closed inbox.
  static releasedSlots(notes: DatabaseSync, database: string, local?: LocalStore) {
    // Parked reviews and their queued corrections already cost zero slots.
    const dispatches = notes.prepare(`SELECT note_id,launch_id,manager_session,pi_session_id
      FROM agent_dispatches JOIN notes ON notes.id=note_id
      WHERE pi_session_id IS NULL OR agent_status IN ('working','needs_input')`).all();
    if (!dispatches.length) return 0;
    const path = local ? undefined : LocalStore.path(database, false);
    const db = local?.db ?? (path && new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true }));
    if (!db) return 0;
    try {
      // Pi binds before agent work records pi_session_id. In that window
      // require a bound worker in the sidecar, never just a launch timeout.
      const exited = db.prepare(`SELECT 1 FROM executions JOIN responses USING(launch_id)
        WHERE task_id=? AND launch_id=? AND manager_session=? AND worker_session=coalesce(?,worker_session)
          AND outcome='exited'`);
      return dispatches.filter(d => exited.get(d.note_id, d.launch_id, d.manager_session ?? '', d.pi_session_id)).length;
    } finally { if (!local) db.close(); }
  }

  static open(database: string, create = false) {
    const path = LocalStore.path(database, create);
    if (!path) return;
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path);
    try { return new LocalStore(db, path); } catch (error) { db.close(); throw error; }
  }

  close() { this.db.close(); }

  // Record the one task this process has open in a Pi session; null when it has none, undefined when the
  // session closes. `open`: 1 with the task selected, 2 with the session still open without it, 0 closed.
  // Everything in this process's other sessions is closed.
  // Several processes can have the same session open. `used` is the last turn or selection, not the close.
  static openTask(database: string, session: string, file: string, task: number | null | undefined) {
    const store = LocalStore.open(database, typeof task === 'number');
    if (!store) return;
    try {
      store.write(() => {
        store.db.prepare('UPDATE task_sessions SET open=CASE WHEN session=? THEN 2 ELSE 0 END WHERE pid=? AND NOT (session=? AND task_id IS ?)')
          .run(task === undefined ? null : session, process.pid, session, task ?? null);
        if (task === undefined) return;
        const identity = processIdentity(process.pid) ?? null;
        if (task === null) {
          // A session reopened without a task has no row for this process yet: its earlier tasks must still see it open.
          store.db.prepare(`INSERT OR REPLACE INTO task_sessions SELECT task_id,session,?,?,?,2,MAX(used)
            FROM task_sessions WHERE session=? GROUP BY task_id`).run(file, process.pid, identity, session);
          store.db.prepare('DELETE FROM task_sessions WHERE session=? AND open=0').run(session);
          return;
        }
        store.db.prepare('DELETE FROM task_sessions WHERE task_id=? AND session=? AND (open=0 OR pid=?)').run(task, session, process.pid);
        store.db.prepare('INSERT INTO task_sessions VALUES(?,?,?,?,?,1,?)')
          .run(task, session, file, process.pid, identity, Date.now());
      }, true);
    } finally { store.close(); }
  }

  /** Whether this process's agent is in a turn, on any task or none. */
  static recordTurn(database: string, working: boolean) {
    const store = LocalStore.open(database);
    try {
      store?.write(() => {
        if (working) store.db.prepare('INSERT OR REPLACE INTO agent_turns VALUES(?,?)').run(process.pid, processIdentity(process.pid) ?? null);
        else store.db.prepare('DELETE FROM agent_turns WHERE pid=?').run(process.pid);
      }, true);
    } finally { store?.close(); }
  }

  // One agent run on an ordinary task, written when it starts and again when it settles.
  static recordRun(database: string, run: OrdinaryRun) {
    const store = LocalStore.open(database, true)!;
    try {
      store.write(() => store.db.prepare(`INSERT INTO task_runs VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET finished=excluded.finished,usd=excluded.usd`)
        .run(run.id, run.task, run.file, process.pid, processIdentity(process.pid) ?? null, run.started, run.finished, run.usd), true);
    } finally { store.close(); }
  }

  /** A run ended, and nothing it started can wake its agent. */
  static recordStop(database: string, task: number, run: string, at = Date.now()) {
    const store = LocalStore.open(database, true)!;
    try {
      store.write(() => {
        store.db.prepare('INSERT OR IGNORE INTO task_stops VALUES(?,?,?)').run(run, task, at);
        store.db.prepare("INSERT OR IGNORE INTO verdict_acts(run,task_id,content) VALUES(?,?,'')").run(run, task);
      }, true);
    }
    finally { store.close(); }
  }

  private static judged<T>(database: string, read: (db: DatabaseSync) => T, table = 'task_verdicts'): T | undefined {
    const path = LocalStore.path(database, false);
    if (!path) return;
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
    // Created by the first newer writer.
    try { return hasTable(db, table) ? read(LocalStore.withGone(db)) : undefined; }
    finally { db.close(); }
  }

  /** Those of these tasks whose agent stopped and was not judged since, or only before another commit. */
  static stops(database: string, tasks: number[]): { task: number; run: string; at: number }[] {
    return LocalStore.judged(database, db => db.prepare(UNJUDGED + ' AND s.task_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(tasks))
      .map(row => ({ task: Number(row.task_id), run: String(row.run), at: Number(row.at) }))) ?? [];
  }

  /** Makes room for another verdict on a stop. The one outdated by a commit keeps its cost, and what its session took, under a longer key. */
  static judgeAgain(database: string, run: string) {
    const store = LocalStore.open(database), old = `${run}/${randomUUID()}`;
    try {
      store?.write(() => {
        if (!store.db.prepare('UPDATE task_verdicts SET run=? WHERE run=? AND outdated=?').run(old, run, JUDGE_AGAIN).changes) return;
        store.db.prepare('UPDATE verdict_acts SET run=? WHERE run=?').run(old, run);
        store.db.prepare("INSERT INTO verdict_acts(run,task_id,content) SELECT ?,task_id,'' FROM verdict_acts WHERE run=?").run(run, old);
      });
    } finally { store?.close(); }
  }
  /** False when the agent has gone on meanwhile, or this stop has its verdict. `also` is saved with it, or neither is. */
  static recordVerdict(database: string, task: number, run: string, { verdict, reason, model, thinking, usd, commits, diffs, toRead }: Verdict, content: string, also?: () => void): boolean {
    const store = LocalStore.open(database);
    try {
      return !!store?.write(() => {
        if (!LocalStore.withGone(store.db).prepare(UNJUDGED + ' AND s.run=?').get(run)) return false;
        store.db.prepare('INSERT INTO task_verdicts VALUES(?,?,?,?,?,?,?,?,?,0)').run(run, task, Date.now(), verdict, reason, model, thinking, usd, JSON.stringify({ ...commits, ...(diffs && Object.keys(diffs).length && { diffs }), ...(toRead && { toRead }) }));
        store.db.prepare('UPDATE verdict_acts SET content=? WHERE run=?').run(content, run);
        also?.();
        return true;
      });
    } finally { store?.close(); }
  }

  /** The verdicts on these tasks that Pinote can act on. */
  static openVerdicts(database: string, tasks: number[]): OpenVerdict[] {
    return LocalStore.judged(database, db => db.prepare(openVerdict(db) + ' AND v.task_id IN (SELECT value FROM json_each(?)) ORDER BY v.at').all(JSON.stringify(tasks)).map(row => ({
      task: Number(row.task_id), run: String(row.run), verdict: row.verdict as Verdict['verdict'], reason: String(row.reason), at: Number(row.at), ...judgedPRs(row), content: plainContent(row.content),
      file: String(row.file), sent: row.sent === null ? null : Number(row.sent), sends: Number(row.sends), touched: !!row.touched, compacting: !!COMPACTS.exec(String(row.content))?.[1], complete: !!row.complete })), 'verdict_acts') ?? [];
  }

  /** Changes an open verdict; false when it no longer counts. */
  private static actOn(database: string, run: string, act: (db: DatabaseSync, row: Record<string, unknown>) => boolean): boolean {
    const store = LocalStore.open(database);
    try {
      return !!store?.write(() => {
        const row = LocalStore.withGone(store.db).prepare(openVerdict(store.db) + ' AND v.run=?').get(run);
        return !!row && act(store.db, row);
      });
    } finally { store?.close(); }
  }
  /** `sent`: only while that is when it was sent, or last renewed. */
  static changeVerdict(database: string, run: string, verdict: Verdict['verdict'], reason: string, sent?: number): boolean {
    return LocalStore.actOn(database, run, (db, row) => (sent === undefined || row.sent === sent) && !!db.prepare('UPDATE task_verdicts SET verdict=?,reason=? WHERE run=?').run(verdict, reason.slice(0, 1000), run).changes);
  }
  /** Leaves the reason for the task's session to take. `compact`: once that session is compacted. */
  static sendBack(database: string, run: string, compact = false): boolean {
    return LocalStore.actOn(database, run, (db, row) => row.verdict === 'send_back' && !row.touched &&
      !!db.prepare('UPDATE verdict_acts SET sent=?,content=? WHERE run=? AND taken IS NULL AND sent IS NULL').run(Date.now(), (compact ? COMPACT + ':' : '') + plainContent(row.content) + WEIGHED + ASKS, run).changes);
  }
  /** Takes a reason back that no session has taken yet. `unclaimed`: nor compacts for. */
  static takeBack(database: string, run: string, unclaimed = false): boolean {
    return LocalStore.actOn(database, run, (db, row) => row.verdict === 'send_back' && !row.touched && !(unclaimed && COMPACTS.exec(String(row.content))?.[1]) &&
      !!db.prepare('UPDATE verdict_acts SET sent=NULL,content=? WHERE run=? AND taken IS NULL AND sent IS NOT NULL').run(plainContent(row.content), run).changes);
  }
  /** A session that compacts before it takes the reason still works on it: the five minutes start again. False once the reason was withdrawn, also if it was sent anew, or the user typed: it must not count as sent after that. */
  static compacting(database: string, claim: CompactClaim): boolean {
    return LocalStore.actOn(database, claim.run, (db, row) => !row.touched && claimed(row, claim) && !!db.prepare('UPDATE verdict_acts SET sent=? WHERE run=?').run(Date.now(), claim.run).changes);
  }
  /** That session could not be compacted, so the task needs the user, unless the reason was withdrawn meanwhile. */
  static notCompacted(database: string, claim: CompactClaim, cause: string) {
    const { run } = claim; let why = '';
    const changed = LocalStore.actOn(database, run, (db, row) => {
      if (row.verdict !== 'send_back' || !claimed(row, claim)) return false;
      why = `Its Pi session was not compacted (${cause}): ${row.reason}`.slice(0, 1000);
      return !!db.prepare("UPDATE task_verdicts SET verdict='needs_user',reason=? WHERE run=?").run(why, run).changes;
    });
    if (changed) LocalStore.addStep(database, run, { at: Date.now(), step: 'changed', verdict: 'needs_user', why });
  }
  /** Why the agent of this session was sent back to the task, once; `undo` when it could not be told. Only `compact`, a claim nobody else gets, if the session has to be compacted first. Ask again with that `claim` afterwards.
   * `compacted`: it is already. `weighed`: the desktop decided about a cache miss. */
  static takeSentBack(database: string, task: number, file: string, compacted = false, claim?: CompactClaim): { reason: string; weighed: boolean; compact?: undefined; undo(): void } | { compact: CompactClaim; reason?: undefined; weighed?: undefined } | undefined {
    const waiting = LocalStore.judged(database, db => db.prepare(openVerdict(db) + " AND v.task_id=? AND r.file=? AND v.verdict='send_back' AND a.sent IS NOT NULL AND a.taken IS NULL").get(task, file), 'verdict_acts');
    const inTime = () => Date.now() - Number(waiting!.sent) <= TAKE_MS;
    if (!waiting || waiting.touched || !inTime()) return;
    // The desktop may be closed, so nobody else notices that the task was edited or ended.
    const notes = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(database, { readOnly: true });
    try {
      const row = notes.prepare(`SELECT tag,text,agent_notes,${LAST_START} AS started FROM notes WHERE id=? AND state='in_progress' AND agent_status IS NULL`).get(task);
      if (!row || judgedContent({ started: String(row.started), tag: row.tag as string | null, text: String(row.text), agent_notes: JSON.parse(String(row.agent_notes)) }) !== plainContent(waiting.content)) return;
    } finally { notes.close(); }
    const run = String(waiting.run), compact = COMPACTS.exec(String(waiting.content));
    if (compact && (compact[1] ? compact[1] !== claim?.token : !compacted)) {
      const token = randomUUID();
      // Its five minutes start again: the session may have been busy or closed until now.
      return !compact[1] && LocalStore.actOn(database, run, (db, row) => row.verdict === 'send_back' && row.content === waiting.content && row.sent === waiting.sent && row.taken === null && !row.touched &&
        !!db.prepare('UPDATE verdict_acts SET content=?,sent=? WHERE run=?').run(String(row.content).replace(COMPACTS, `${COMPACT}-${token}:`), Date.now(), run).changes) ? { compact: { run, token } } : undefined;
    }
    const take = (at: number | null) => LocalStore.actOn(database, run, (db, row) => row.verdict === 'send_back' && !row.touched &&
      row.sent === waiting.sent && (at === null || inTime()) && // The desktop may have withdrawn it meanwhile.
      !!db.prepare('UPDATE verdict_acts SET taken=? WHERE run=? AND (taken IS NULL)=?').run(at, run, Number(at !== null)).changes);
    if (take(Date.now())) return { reason: String(waiting.reason), weighed: String(waiting.content).includes(WEIGHED), undo: () => { take(null); } };
  }
  /** When the judge sent this session's agent back to the task it has open, unless the user sent something since. */
  static sentBackAt(database: string, session: string): number | undefined {
    const row = LocalStore.judged(database, db => hasTable(db, 'task_input') ? db.prepare(`SELECT MAX(a.taken) AS at FROM task_sessions s JOIN verdict_acts a ON a.task_id=s.task_id JOIN task_runs r ON r.id=a.run AND r.file=s.file
      LEFT JOIN task_input i ON i.task_id=s.task_id WHERE s.session=? AND s.open=1 AND a.taken>coalesce(i.sent,0)`).get(session) : undefined, 'verdict_acts');
    return row?.at == null ? undefined : Number(row.at);
  }
  /** Completes the task for the judge if it still may, and notes that. No session can add input or a run meanwhile. With `review`, it is left to the user as Agent complete, and `complete` only tells whether it still may. One with something to read is only ever left. */
  static finish(database: string, task: number, run: string, content: string, prs: MergedPR[], complete: () => boolean, review = false): boolean {
    return LocalStore.actOn(database, run, (db, row) => row.task_id === task && row.verdict === 'finished' && !row.touched && !row.complete && row.content === content && (review || !judgedPRs(row).toRead) &&
      complete() && !!db.prepare('INSERT INTO judge_done VALUES(?,?,?,NULL)').run(run, task, JSON.stringify(prs)).changes &&
      (review || !!db.prepare('UPDATE verdict_acts SET done=? WHERE run=?').run(Date.now(), run).changes));
  }
  /** The stop whose verdict the user accepts by completing this task: it waits for that as Agent complete. */
  static reviewed(database: string, task: number, content: string): string | undefined {
    const row = LocalStore.judged(database, db => db.prepare(openVerdict(db) + ' AND v.task_id=?').all(task).find(row => waitsForReview(row, content)), 'verdict_acts');
    return row && String(row.run);
  }
  /** When the judge completed tasks last, and whether the user has checked them: for every refresh of the list. */
  static finishedAt(database: string): Map<number, { at: number; checked: boolean }> {
    try {
      return new Map(LocalStore.judged(database, db => db.prepare(`SELECT a.task_id,MAX(a.done) AS done,${hasTable(db, 'judge_done') ? 'd.checked FROM verdict_acts a LEFT JOIN judge_done d ON d.run=a.run' : 'NULL AS checked FROM verdict_acts a'}
        WHERE a.done IS NOT NULL GROUP BY a.task_id`).all().map(row => [Number(row.task_id), { at: Number(row.done), checked: row.checked !== null }] as const), 'verdict_acts'));
    } catch { return new Map(); /* An unavailable or older local store must not block the task list. */ }
  }
  /** The tasks the judge completed, by ID, or those of `started`, given with their judged content, it left to the user as Agent complete. Whether they are still completed, only their own store knows. */
  static finishedTasks(database: string, started?: ReadonlyMap<number, string>): Map<number, FinishedTask> {
    try { return LocalStore.judged(database, db => {
      const saved = hasTable(db, 'judge_done'), runs = db.prepare('SELECT started,finished FROM task_runs WHERE task_id=? AND finished<=?');
      const verdicts = db.prepare('SELECT v.*,a.taken FROM task_verdicts v JOIN verdict_acts a ON a.run=v.run WHERE v.task_id=? AND v.at>? AND v.at<=? ORDER BY v.at');
      const waiting = started && db.prepare(openVerdict(db) + ' AND v.task_id IN (SELECT value FROM json_each(?))').all(JSON.stringify([...started.keys()])).flatMap(row => waitsForReview(row, started.get(Number(row.task_id))) ? [row.run] : []);
      const rows = db.prepare(`SELECT a.run,a.task_id,coalesce(a.done,v.at) AS done,v.reason,v.model,v.thinking,v.at,r.file,${saved ? 'd.prs,d.checked' : 'NULL AS prs,NULL AS checked'},
        coalesce((SELECT MAX(done) FROM verdict_acts WHERE task_id=a.task_id AND done<coalesce(a.done,v.at)),0) AS earlier
        FROM verdict_acts a JOIN task_verdicts v ON v.run=a.run JOIN task_runs r ON r.id=a.run ${saved ? 'LEFT JOIN judge_done d ON d.run=a.run' : ''}
        WHERE ${waiting ? 'a.run IN (SELECT value FROM json_each(?))' : 'a.done=(SELECT MAX(done) FROM verdict_acts WHERE task_id=a.task_id)'}`).all(...waiting ? [JSON.stringify(waiting)] : []);
      return new Map(rows.map(row => {
        const all = verdicts.all(row.task_id, row.earlier, row.at), asked = all.filter(verdict => verdict.model !== null);
        return [Number(row.task_id), { run: String(row.run), at: Number(row.done), reason: String(row.reason), model: row.model === null ? null : String(row.model),
          thinking: row.thinking === null ? null : String(row.thinking), usd: asked.some(verdict => verdict.usd === null) ? null : asked.reduce((sum, verdict) => sum + Number(verdict.usd), 0),
          verdicts: all.length, checked: row.checked !== null, ...(row.prs !== null && { prs: JSON.parse(String(row.prs)) as MergedPR[] }),
          sent: all.flatMap(verdict => verdict.taken === null ? [] : [{ at: Number(verdict.taken), reason: String(verdict.reason) }]),
          runs: runs.all(row.task_id, row.done).map(run => [Number(run.started), Number(run.finished)] as [number, number]), session: LocalStore.freeSession(db, Number(row.task_id), String(row.file)).state }];
      }));
    }, 'verdict_acts') ?? new Map(); }
    catch { return new Map(); /* An unavailable or older local store must not block the task list. */ }
  }
  /** Notes whether the user has checked a task the judge completed; false when it was not completed by this run. */
  static checkFinished(database: string, task: number, run: string, checked: boolean): boolean {
    const store = LocalStore.open(database);
    try {
      return !!store?.write(() => !!store.db.prepare('SELECT 1 FROM verdict_acts WHERE run=? AND task_id=? AND done IS NOT NULL').get(run, task) &&
        !!store.db.prepare(`INSERT INTO judge_done VALUES(?,?,NULL,?) ON CONFLICT(run) DO UPDATE SET checked=excluded.checked`).run(run, task, checked ? Date.now() : null).changes);
    } finally { store?.close(); }
  }
  /** The session of a completed task, and the other task that session has open now. */
  private static freeSession(db: DatabaseSync, task: number, file: string): { state: FinishedTask['session']; session?: string; other?: number } {
    const saved = db.prepare('SELECT session FROM task_sessions WHERE file=? ORDER BY used DESC').get(file)?.session;
    if (saved === undefined) return { state: 'gone' };
    const live = db.prepare('SELECT * FROM task_sessions WHERE open>0 AND session=?').all(saved).filter(row => !dead(Number(row.pid), row.identity));
    const other = live.find(row => row.open === 1 && row.task_id !== task), session = String(saved);
    return other ? { state: 'busy', session, other: Number(other.task_id) } : { state: live.length ? 'open' : existsSync(file) ? 'closed' : 'gone', session };
  }
  /** Where the user's changes to a task go that the judge completed last at the end of this run, and when that was. Without a time, it is still in progress as Agent complete. */
  static finishedSession(database: string, task: number, run: string): ReturnType<typeof LocalStore.freeSession> & { file: string; at?: number } | undefined {
    return LocalStore.judged(database, db => {
      const row = db.prepare('SELECT r.file,a.done FROM verdict_acts a JOIN task_runs r ON r.id=a.run WHERE a.run=? AND a.done=(SELECT MAX(done) FROM verdict_acts WHERE task_id=?)').get(run, task) ??
        db.prepare(openVerdict(db) + ' AND v.run=? AND v.task_id=?').all(run, task).find(row => row.complete && !row.answered);
      return row && { ...LocalStore.freeSession(db, task, String(row.file)), file: String(row.file), ...(row.done !== undefined && { at: Number(row.done) }) };
    }, 'verdict_acts');
  }
  /** Leaves the user's text on a reopened task for its session, which takes it once it has the task again. `started`: that start of the task.
   * Without a file, a new session gets the text another way. The result takes it all back, for a session that could not be opened. */
  static requestChanges(database: string, task: number, file: string | undefined, text: string, started: string): () => void {
    const store = LocalStore.open(database, true)!, at = Date.now();
    let earlier: number | undefined;
    const undo = () => {
      const store = LocalStore.open(database);
      try {
        store?.write(() => {
          if (file !== undefined) store.db.prepare('DELETE FROM requested_changes WHERE task_id=? AND file=? AND text=? AND taken IS NULL').run(task, file, text);
          if (earlier === undefined) store.db.prepare('DELETE FROM task_input WHERE task_id=? AND typed=? AND sent=?').run(task, at, at);
          else store.db.prepare('UPDATE task_input SET sent=? WHERE task_id=? AND sent=?').run(earlier, task, at);
        });
      } finally { store?.close(); }
    };
    try {
      store.write(() => {
        earlier = store.db.prepare('SELECT sent FROM task_input WHERE task_id=?').get(task)?.sent as number | undefined;
        if (file !== undefined) store.db.prepare('INSERT OR REPLACE INTO requested_changes VALUES(?,?,?,?,NULL)').run(task, file, text, started);
        // A message of the user, so the judge may send the agent back as often as before.
        store.db.prepare('INSERT INTO task_input VALUES(?,?,?) ON CONFLICT(task_id) DO UPDATE SET sent=excluded.sent').run(task, at, at);
      });
    } finally { store.close(); }
    return undo;
  }
  /** Texts left and not taken, of tasks still in progress since they were reopened for them. */
  private static waitingChanges(database: string): { task: number; file: string; text: string }[] {
    const rows = LocalStore.judged(database, db => db.prepare('SELECT * FROM requested_changes WHERE taken IS NULL ORDER BY started').all(), 'requested_changes');
    if (!rows?.length) return [];
    const notes = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(database, { readOnly: true });
    try {
      const open = notes.prepare(`SELECT 1 FROM notes WHERE id=? AND state='in_progress' AND agent_status IS NULL AND ${LAST_START}=?`);
      return rows.filter(row => open.get(row.task_id!, row.started!)).map(row => ({ task: Number(row.task_id), file: String(row.file), text: String(row.text) }));
    } finally { notes.close(); }
  }
  /** Text the user left for this session, with the task it is about: the one it has, if any. */
  static requestedChanges(database: string, file: string, selected?: number): { task: number; text: string } | undefined {
    const found = LocalStore.waitingChanges(database).find(row => row.file === file && (selected === undefined || row.task === selected));
    return found && { task: found.task, text: found.text };
  }
  /** Marks that text as taken, once; `undo` when it could not be told. */
  static takeChanges(database: string, task: number, file: string, undo = false): boolean {
    const store = LocalStore.open(database);
    try {
      return !!store?.write(() => !!store.db.prepare('UPDATE requested_changes SET taken=? WHERE task_id=? AND file=? AND (taken IS NULL)=?').run(undo ? null : Date.now(), task, file, Number(!undo)).changes);
    } finally { store?.close(); }
  }
  /** Whether text left for the session of this task still waits. */
  static changesWait(database: string, task: number): boolean { return LocalStore.waitingChanges(database).some(row => row.task === task); }
  /** Asks the running Pis that have this task selected to close once it is done. The result takes that back, for a task that was not accepted. */
  static requestClose(database: string, task: number): { sessions: number; undo: () => void } {
    const store = LocalStore.open(database), at = Date.now();
    try {
      const sessions = store?.write(() => {
        const open = store.db.prepare('SELECT * FROM task_sessions WHERE task_id=? AND open=1').all(task).filter(row => !dead(Number(row.pid), row.identity));
        for (const row of open) store.db.prepare('INSERT OR REPLACE INTO close_requests VALUES(?,?,?,?)').run(row.pid!, row.session!, task, at);
        return open.length;
      }) ?? 0;
      return { sessions, undo: () => {
        const store = sessions ? LocalStore.open(database) : undefined;
        try { store?.write(() => store.db.prepare('DELETE FROM close_requests WHERE task_id=? AND at=?').run(task, at)); } finally { store?.close(); }
      } };
    } finally { store?.close(); }
  }
  /** The accepted task this process was asked to close its session for, once it is done and no longer selected. Another selection, or a task that is not done, withdraws the request. */
  static takeClose(database: string, session: string, selected?: number): number | undefined {
    const asked = LocalStore.judged(database, db => db.prepare('SELECT * FROM close_requests WHERE pid=?').get(process.pid), 'close_requests');
    if (!asked || asked.task_id === selected) return;
    const notes = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(database, { readOnly: true });
    let after: number;
    // Accepting completes the task right after asking. A later completion is another one, after an accept that failed or was undone.
    try { after = Date.parse(String(notes.prepare("SELECT (SELECT MAX(occurred_at) FROM events WHERE note_id=notes.id AND action='done') AS at FROM notes WHERE id=? AND state='done'").get(asked.task_id!)?.at)) - Number(asked.at); }
    finally { notes.close(); }
    const store = LocalStore.open(database);
    try {
      const taken = store?.write(() => store.db.prepare('DELETE FROM close_requests WHERE pid=? AND task_id=? AND at=?').run(process.pid, asked.task_id!, asked.at!).changes);
      return taken && after >= 0 && after <= 10_000 && selected === undefined && asked.session === session && Date.now() - Number(asked.at) <= TAKE_MS ? Number(asked.task_id) : undefined;
    } finally { store?.close(); }
  }
  /** The user typed, or sent, something in a session with this task selected. */
  static recordInput(database: string, task: number, at: number, sent: boolean) {
    // On every key: only the first since an agent stopped, in any session, needs a write.
    if (!sent && LocalStore.judged(database, db => db.prepare(`SELECT 1 FROM task_input WHERE task_id=? AND max(typed,sent)>=
      coalesce((SELECT MAX(finished) FROM task_runs WHERE task_id=task_input.task_id),0)
      AND NOT EXISTS (SELECT 1 FROM task_runs WHERE task_id=task_input.task_id AND finished IS NULL)`).get(task), 'task_input')) return;
    const store = LocalStore.open(database, true)!;
    try {
      store.write(() => store.db.prepare(`INSERT INTO task_input VALUES(?,?,?)
        ON CONFLICT(task_id) DO UPDATE SET typed=max(typed,excluded.typed),sent=max(sent,excluded.sent)`).run(task, at, sent ? at : 0), true);
    } finally { store.close(); }
  }
  /** The last run of the task's own agent: still at work, also while a background job will wake it, or when it ended and whether the user typed or sent something since. */
  static lastStop(database: string, task: number): AgentStop | undefined { return LocalStore.lastStops(database, [task]).get(task); }
  /** The same for each of these tasks that had one. */
  static lastStops(database: string, tasks: number[]): Map<number, AgentStop> {
    return new Map(LocalStore.judged(database, db => {
      const last = db.prepare('SELECT * FROM task_runs WHERE task_id=? ORDER BY finished IS NULL AND NOT gone(pid,identity) DESC,coalesce(finished,started) DESC,rowid DESC LIMIT 1');
      const input = hasTable(db, 'task_input') ? db.prepare('SELECT max(typed,sent) AS at FROM task_input WHERE task_id=?') : undefined;
      return tasks.flatMap((task): [number, AgentStop][] => {
        const row = last.get(task);
        if (!row) return [];
        const ended = LocalStore.runEnd(database, db, row), at = ended ?? Number(row.started);
        return [[task, { run: String(row.id), file: String(row.file), working: ended === null, at, touched: Number(input?.get(task)?.at || 0) >= at }]];
      });
    }, 'task_runs'));
  }
  /** When a Pi session last had a turn on each of these tasks, or selected it. */
  static sessionsUsed(database: string, tasks: number[]): Map<number, number> {
    return new Map(LocalStore.judged(database, db => db.prepare('SELECT task_id,max(used) AS used FROM task_sessions WHERE task_id IN (SELECT value FROM json_each(?)) GROUP BY task_id').all(JSON.stringify(tasks))
      .map((row): [number, number] => [Number(row.task_id), Number(row.used)]), 'task_sessions'));
  }
  /** The session saved in this file: open with the task, closed, or gone with its file. `elsewhere`: a running Pi has the session
   * open without the task, or the task open in another session. */
  static sessionState(database: string, task: number, file: string): { session?: string; state: 'open' | 'closed' | 'gone' | 'elsewhere' } {
    const path = LocalStore.path(database, false);
    if (!path) return { state: 'gone' };
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
    try {
      const saved = db.prepare('SELECT session FROM task_sessions WHERE file=? ORDER BY used DESC').get(file)?.session;
      const live = db.prepare('SELECT * FROM task_sessions WHERE open>0 AND (task_id=? AND open=1 OR session=?)').all(task, saved ?? null).filter(row => !dead(Number(row.pid), row.identity));
      const session = saved === undefined ? {} : { session: String(saved) };
      if (live.some(row => row.task_id === task && row.open === 1 && row.file === file)) return { ...session, state: 'open' };
      if (live.length) return { ...session, state: 'elsewhere' };
      return { ...session, state: saved !== undefined && existsSync(file) ? 'closed' : 'gone' };
    } finally { db.close(); }
  }

  /** The commits behind the verdicts on these tasks that still count. */
  static judgedCommits(database: string, tasks: number[]): { task: number; run: string; commits: Record<string, string> }[] {
    return LocalStore.judged(database, db => db.prepare(`SELECT v.* FROM task_verdicts v JOIN task_runs r ON r.id=v.run
      WHERE v.task_id IN (SELECT value FROM json_each(?)) AND v.outdated=0 AND v.commits<>'{}' AND NOT ${PASSED}`).all(JSON.stringify(tasks)).map(row => ({ task: Number(row.task_id), run: String(row.run), commits: judgedPRs(row).commits }))) ?? [];
  }

  /** For PASSED. A run cut off by a crash has no end when its session file is gone too. */
  private static withGone(db: DatabaseSync) {
    db.function('gone', (pid, identity) => Number(dead(Number(pid), identity)));
    return db;
  }

  /** `commit`: a pull request got another one. */
  static outdateVerdict(database: string, run: string, again = false) {
    const store = LocalStore.open(database);
    try { store?.write(() => store.db.prepare('UPDATE task_verdicts SET outdated=? WHERE run=?').run(again ? JUDGE_AGAIN : 1, run)); } finally { store?.close(); }
  }

  /** The latest verdict of every judged task. One that completed its task says nothing about it once it is started again. */
  static verdicts(database: string): Record<string, TaskVerdict> {
    try {
      return Object.fromEntries(LocalStore.judged(database, db => db.prepare(`SELECT v.*,${PASSED}${db.prepare("SELECT 1 FROM sqlite_master WHERE name='verdict_acts'").get() ? ' OR EXISTS (SELECT 1 FROM verdict_acts a WHERE a.run=v.run AND a.done IS NOT NULL)' : ''} AS passed
        FROM task_verdicts v JOIN task_runs r ON r.id=substr(v.run,1,instr(v.run||'/','/')-1) ORDER BY v.at`).all().map(row => [String(row.task_id),
        { verdict: row.verdict as Verdict['verdict'], reason: String(row.reason), model: row.model === null ? null : String(row.model), thinking: row.thinking === null ? null : String(row.thinking),
          usd: row.usd === null ? null : Number(row.usd), at: Number(row.at), outdated: !!row.outdated || !!row.passed }])) ?? []);
    } catch { return {}; /* An unavailable or older local store must not block the task list. */ }
  }

  /** Adds a try to judge a stop, or saves it again under its ID. */
  static saveTry(database: string, { run, task, stopped, started, ended, model, thinking, usd, session, verdict, reason, failure, steps }: JudgeTry, id: number | null = null): number {
    const store = LocalStore.open(database, true)!;
    try {
      return store.write(() => Number(store.db.prepare('INSERT OR REPLACE INTO judge_log VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, run, task, stopped, started, ended, model, thinking, usd, session, verdict, reason, failure, JSON.stringify(steps)).lastInsertRowid));
    } finally { store.close(); }
  }
  /** Adds what happened after a stop was judged to its newest try. */
  static addStep(database: string, run: string, step: JudgeStep) {
    const store = LocalStore.open(database);
    try {
      store?.write(() => store.db.prepare(`UPDATE judge_log SET steps=json_insert(steps,'$[#]',json(?))
        WHERE id=(SELECT MAX(id) FROM judge_log WHERE run=?) AND json_array_length(steps)<${MAX_STEPS}`).run(JSON.stringify(step), run));
    } finally { store?.close(); }
  }
  /** Every try, newest first, and the verdicts from before tries were saved; only the one with this ID if there is one. */
  static tries(database: string, id?: number): LoggedTry[] {
    return LocalStore.judged(database, db => {
      const text = (value: unknown) => value === null ? null : String(value), number = (value: unknown) => value === null ? null : Number(value), logged = hasTable(db, 'judge_log');
      const acts = hasTable(db, 'verdict_acts'), input = hasTable(db, 'task_input'), complete = hasTable(db, 'judge_done') ? 'EXISTS (SELECT 1 FROM judge_done d WHERE d.run=v.run)' : '0';
      const verdict = `v.verdict AS now,v.reason AS now_reason,v.at AS now_at,v.usd AS now_usd,v.commits,v.outdated<>0 OR ${PASSED} AS outdated,${acts ? 'a.sent,a.taken,a.done' : 'NULL AS sent,NULL AS taken,NULL AS done'},${complete} AS complete,${input ? 'coalesce(max(i.typed,i.sent)>=r.finished,0)' : '0'} AS touched`;
      // Another commit gives the verdict before it a longer key. A verdict is saved a moment before its try ends; a try that a crash cut off never does.
      const base = "substr(v.run,1,instr(v.run||'/','/')-1)", more = `LEFT JOIN task_runs r ON r.id=${base} ${acts ? 'LEFT JOIN verdict_acts a ON a.run=v.run' : ''} ${input ? 'LEFT JOIN task_input i ON i.task_id=v.task_id' : ''}`, own = `${base}=l.run AND v.at>=l.started AND (v.at<=l.ended OR l.ended IS NULL AND NOT EXISTS (SELECT 1 FROM judge_log n WHERE n.run=l.run AND n.id>l.id))`;
      const rows = [
        ...logged && !(id! < 0) ? db.prepare(`SELECT l.*,${verdict} FROM judge_log l LEFT JOIN task_verdicts v ON v.task_id=l.task_id AND ${own} ${more} ${id === undefined ? '' : 'WHERE l.id=?'}`).all(...id === undefined ? [] : [id]) : [],
        ...!(id! > 0) ? db.prepare(`SELECT -v.rowid AS id,${base} AS run,v.task_id,coalesce(s.at,v.at) AS stopped,v.at AS started,v.at AS ended,v.model,v.thinking,v.usd,NULL AS session,v.verdict,v.reason,NULL AS failure,'[]' AS steps,${verdict}
          FROM task_verdicts v ${more} LEFT JOIN task_stops s ON s.run=${base} WHERE ${logged ? `NOT EXISTS (SELECT 1 FROM judge_log l WHERE ${own})` : '1'} ${id === undefined ? '' : 'AND v.rowid=?'}`).all(...id === undefined ? [] : [-id]) : []];
      return rows.map(row => ({ id: Number(row.id), run: String(row.run), task: Number(row.task_id), stopped: Number(row.stopped), started: Number(row.started), ended: number(row.ended ?? row.now_at), model: text(row.model), thinking: text(row.thinking), usd: number(row.usd ?? row.now_usd),
        session: text(row.session), verdict: (row.now ?? row.verdict) as JudgeTry['verdict'], reason: text(row.now_reason ?? row.reason), failure: text(row.failure), steps: JSON.parse(String(row.steps)) as JudgeStep[],
        // Without a saved verdict, the agent went on before there was one.
        outdated: row.now === null ? row.verdict !== null : !!row.outdated, commits: row.commits === null ? [] : Object.keys(judgedPRs(row).commits),
        sent: number(row.sent), taken: number(row.taken), done: number(row.done), complete: !!row.complete, touched: !!row.touched })).sort((a, b) => b.started - a.started || b.id - a.id);
    }) ?? [];
  }
  /** Whether there is anything in the judge log. */
  static anyTry(database: string): boolean {
    try { return !!LocalStore.judged(database, db => ['task_verdicts', 'judge_log'].some(name => hasTable(db, name) && db.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get())); }
    catch { return false; /* Busy. */ }
  }
  static recordCommand(database: string, use: CommandUse) {
    const store = LocalStore.open(database, true)!;
    try {
      store.write(() => store.db.prepare('INSERT OR IGNORE INTO command_runs VALUES(?,?,?,?,?,?)')
        .run(use.id, use.task, use.command, use.args, use.started, Number(use.queued)), true);
    } finally { store.close(); }
  }

  /** A tag renamed, or deleted with null: its earlier runs follow it, even without any task left to tell. */
  static recordTagChange(database: string, previous: string, tag: string | null) {
    const store = LocalStore.open(database, true)!;
    try { store.write(() => store.db.prepare('INSERT INTO tag_changes VALUES(?,?,?)').run(previous, tag, Date.now())); }
    finally { store.close(); }
  }

  static tagChanges(database: string): { previous: string; tag: string | null; at: number }[] {
    const path = LocalStore.path(database, false);
    if (!path) return [];
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
    try {
      // Created by the first newer writer.
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='tag_changes'").get()) return [];
      return db.prepare('SELECT * FROM tag_changes ORDER BY rowid').all().map(row => ({ previous: String(row.previous), tag: row.tag === null ? null : String(row.tag), at: Number(row.at) }));
    } finally { db.close(); }
  }

  /** When each assigned agent was launched. */
  static launches(database: string): { task: number; started: number }[] {
    const path = LocalStore.path(database, false);
    if (!path) return [];
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
    try { return db.prepare('SELECT task_id,started FROM executions').all().map(row => ({ task: Number(row.task_id), started: Number(row.started) })); }
    finally { db.close(); }
  }

  /** The sessions a running Pi has open, the runs on ordinary tasks in each session since then, and the task of each assigned agent's session. */
  static sessionTasks(database: string, since: number) {
    const open: { session: string; task: number | null; working: boolean }[] = [];
    const runs = new Map<string, { task: number; started: number; finished: number }[]>(), assigned = new Map<string, number>();
    const path = LocalStore.path(database, false);
    if (!path) return { open, runs, assigned };
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
    try {
      const has = db.prepare('SELECT 1 FROM sqlite_master WHERE name=?');
      if (!has.get('task_sessions') || !has.get('task_runs')) return { open, runs, assigned };
      for (const row of db.prepare('SELECT worker_session,task_id FROM executions WHERE worker_session IS NOT NULL').all()) assigned.set(String(row.worker_session), Number(row.task_id));
      const sessions = new Map<string, string>(), seen = new Set<string>();
      // The selected task comes before others the session still has open.
      for (const row of db.prepare('SELECT * FROM task_sessions ORDER BY open=1 DESC,used DESC').all()) {
        const session = String(row.session), file = String(row.file);
        sessions.set(file, session);
        if (!row.open || seen.has(session) || dead(Number(row.pid), row.identity)) continue;
        seen.add(session);
        open.push({ session, task: row.open === 1 ? Number(row.task_id) : null,
          working: !!db.prepare('SELECT 1 FROM task_runs WHERE file=? AND pid=? AND finished IS NULL').get(file, row.pid) });
      }
      for (const row of db.prepare('SELECT task_id,file,started,finished FROM task_runs WHERE finished IS NULL OR finished>=? ORDER BY started').all(since)) {
        const session = sessions.get(String(row.file));
        if (session) runs.set(session, [...runs.get(session) ?? [], { task: Number(row.task_id), started: Number(row.started), finished: row.finished === null ? Infinity : Number(row.finished) }]);
      }
      return { open, runs, assigned };
    } finally { db.close(); }
  }

  static commandRuns(database: string): RecordedCommand[] {
    const path = LocalStore.path(database, false);
    if (!path) return [];
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
    try {
      // Created by the first newer writer.
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='command_runs'").get()) return [];
      const run = db.prepare('SELECT * FROM task_runs WHERE id=?');
      return db.prepare('SELECT * FROM command_runs').all().map(row => {
        const work = run.get(row.id);
        return { id: String(row.id), task: Number(row.task_id), command: String(row.command), args: String(row.arguments), started: Number(row.started), queued: !!row.queued,
          finished: work && LocalStore.runEnd(database, db, work), usd: work && work.usd !== null ? Number(work.usd) : null };
      });
    } finally { db.close(); }
  }

  /** When a run ended: null while it goes on, undefined if its process died and its session file has nothing from it. */
  private static runEnd(database: string, db: DatabaseSync, row: Record<string, unknown>) {
    const started = Number(row.started);
    let end = Number(row.finished);
    if (row.finished === null) {
      if (!dead(Number(row.pid), row.identity)) return null;
      const id = String(row.id), file = String(row.file);
      // A later run can continue the same file.
      const next = db.prepare('SELECT min(started) AS started FROM task_runs WHERE file=? AND started>?').get(file, started)?.started;
      try { end = lastEntry(file, started, Number(next ?? Infinity)) ?? started - 1; } catch { return; } // Gone or unreadable.
      // Each refresh is a new process: keep the end, so the file is read once.
      let store: LocalStore | undefined;
      try {
        store = LocalStore.open(database);
        store?.write(() => store!.db.prepare('UPDATE task_runs SET finished=?,pid=? WHERE id=? AND finished IS NULL').run(end, INTERRUPTED, id), true);
      } catch { /* Busy: the next refresh tries again. */ } finally { store?.close(); }
    } else if (row.pid !== INTERRUPTED) return end;
    return end >= started ? end : undefined;
  }

  // Every ordinary task with recorded runs. A run whose process died ends at its last entry, without a price.
  static taskRuns(database: string): Record<string, TaskRun> {
    const runs: Record<string, TaskRun> = {}, incomplete = new Set<string>();
    try {
      const path = LocalStore.path(database, false);
      if (!path) return runs;
      const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
      try {
        const covered = new Map<string, number>();
        for (const row of db.prepare('SELECT task_id,finished FROM task_summaries').all()) covered.set(String(row.task_id), Number(row.finished));
        for (const row of db.prepare('SELECT * FROM task_runs ORDER BY started').all()) {
          const id = String(row.task_id), finished = LocalStore.runEnd(database, db, row);
          if (finished === undefined) { incomplete.add(id); continue; }
          const run = runs[id] ??= { worked: 0, running: [], finished: null, usd: null, partial: false, pending: false };
          if (finished === null) { run.running.push(Number(row.started)); continue; }
          run.worked += Math.max(0, finished - Number(row.started));
          run.finished = Math.max(run.finished ?? 0, finished);
          run.pending = run.finished > (covered.get(id) ?? 0);
          if (row.usd === null) run.partial = true; else run.usd = (run.usd ?? 0) + Number(row.usd);
        }
        for (const id of incomplete) if (runs[id]) runs[id].partial = true;
      } finally { db.close(); }
    } catch { /* An unavailable or older local store must not block the task list. */ }
    return runs;
  }

  // The Pi Child tasks one agent run reported. A repeated report replaces its earlier one, unless a late retry has a less complete price.
  static recordChildren(database: string, task: number, run: string, children: ChildReport[]) {
    const store = LocalStore.open(database, true)!;
    try {
      store.write(() => {
        const save = store.db.prepare(`INSERT INTO task_children VALUES(?,?,?,?,?)
          ON CONFLICT(run,child) DO UPDATE SET usd=coalesce(excluded.usd,usd),partial=excluded.partial WHERE excluded.partial<=task_children.partial`);
        for (const { child, usd, partial } of children) save.run(run, child, task, usd, Number(partial));
      }, true);
    } finally { store.close(); }
  }

  /** An assigned agent's run stays open, and its task's Pi Child cost a lower bound, until its report is in or none is coming. */
  static openChildren(database: string, task: number, run: string, open: boolean) {
    const store = LocalStore.open(database);
    try {
      store?.write(() => {
        if (open) store.db.prepare('INSERT OR IGNORE INTO open_child_runs VALUES(?,?)').run(run, task);
        else store.db.prepare('DELETE FROM open_child_runs WHERE run=?').run(run);
      }, true);
    } finally { store?.close(); }
  }

  /** An assigned agent's session used Pi Child in work that is not recorded, so its launches no longer count as complete. */
  static missChildren(database: string, session: string) {
    const store = LocalStore.open(database);
    try {
      store?.write(() => { store.db.prepare('DELETE FROM child_launches WHERE launch_id IN (SELECT launch_id FROM executions WHERE worker_session=?)').run(session); }, true);
    } finally { store?.close(); }
  }

  private static childUsage(db: DatabaseSync): Record<string, ChildUsage> {
    return Object.fromEntries(db.prepare('SELECT task_id,COUNT(*) AS count,SUM(usd) AS usd,MAX(partial) AS partial FROM task_children GROUP BY task_id').all()
      .map(row => [String(row.task_id), { count: Number(row.count), usd: row.usd === null ? null : Number(row.usd), partial: !!row.partial }]));
  }

  /** The Pi Child tasks of every task that used any. Their price is in no agent price. */
  static taskChildren(database: string): Record<string, ChildUsage> {
    try {
      const path = LocalStore.path(database, false);
      if (!path) return {};
      const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
      try { return LocalStore.childUsage(db); } finally { db.close(); }
    } catch { return {}; /* An unavailable or older local store must not block the task list. */ }
  }

  // A task's settled runs, marking those since its last summary and those cut off by a crash, and the texts a summary may have left on the task.
  static settledRuns(database: string, task: number) {
    const store = LocalStore.open(database);
    try {
      const last = store?.db.prepare('SELECT finished,report,previous FROM task_summaries WHERE task_id=?').get(task);
      const rows = store?.db.prepare('SELECT * FROM task_runs WHERE task_id=?').all(task) ?? [];
      return { reports: [last?.report, last?.previous], runs: rows.flatMap(row => {
        const finished = LocalStore.runEnd(database, store!.db, row);
        return finished == null ? [] : [{ file: String(row.file), started: Number(row.started), finished,
          fresh: finished > Number(last?.finished ?? 0), interrupted: row.finished === null || row.pid === INTERRUPTED }];
      }) };
    } finally { store?.close(); }
  }
  // Noted before the task gets the summary, so an interrupted save is not mistaken for a worker's report.
  static summarizing(database: string, task: number, report: string, previous: string | null) {
    const store = LocalStore.open(database);
    try {
      store?.write(() => store.db.prepare(`INSERT INTO task_summaries VALUES(?,0,?,?)
        ON CONFLICT(task_id) DO UPDATE SET report=excluded.report,previous=excluded.previous`).run(task, report, previous));
    } finally { store?.close(); }
  }
  /** Who worked on tasks: the reports a summary model wrote, saved or replaced, those that work followed without a new
   *  summary, and the tasks any Manager's agent picked up. */
  static provenance(database: string): { written: Record<string, unknown[]>; passed: Record<string, unknown>; workers: Set<number> } | undefined {
    try {
      const path = LocalStore.path(database, false); if (!path) return;
      const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
      try {
        return { written: Object.fromEntries(db.prepare('SELECT task_id,report,previous FROM task_summaries').all().map(row => [String(row.task_id), [row.report, row.previous]])),
          // Created by the first newer writer.
          passed: db.prepare("SELECT 1 FROM sqlite_master WHERE name='passed_reports'").get() ? Object.fromEntries(db.prepare('SELECT task_id,report FROM passed_reports').all().map(row => [String(row.task_id), row.report])) : {},
          workers: new Set(db.prepare('SELECT DISTINCT task_id FROM executions WHERE worker_session IS NOT NULL').all().map(row => Number(row.task_id))) };
      } finally { db.close(); }
    } catch { return; } // An unavailable or older local store must not block the task list.
  }
  /** Work until `finished` needs no other summary; `kept` is a report from before it that stays. */
  static summarized(database: string, task: number, finished: number, kept: string | null = null) {
    const store = LocalStore.open(database);
    try {
      store?.write(() => {
        if (kept === null) store.db.prepare('DELETE FROM passed_reports WHERE task_id=?').run(task);
        else store.db.prepare('INSERT OR REPLACE INTO passed_reports VALUES(?,?)').run(task, kept);
        store.db.prepare(`INSERT INTO task_summaries(task_id,finished) VALUES(?,?)
          ON CONFLICT(task_id) DO UPDATE SET finished=max(finished,excluded.finished)`).run(task, finished);
      });
    } finally { store?.close(); }
  }

  // Started tasks whose recorded Pi sessions are all gone, with the most recently used
  // one Pi can reopen: it saves no file before the first reply. Tasks never opened in a
  // tracked session are unknown, not lost. `liveSessions` names those a running Pi still has
  // open without the task: resuming one makes a second writer.
  /** Tasks held by a running Pi now. */
  static openTasks(database: string, tasks: number[]): Set<number> {
    if (!tasks.length) return new Set();
    try {
      const path = LocalStore.path(database, false);
      if (!path) return new Set();
      const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
      try {
        const read = db.prepare('SELECT pid,identity FROM task_sessions WHERE task_id=? AND open=1');
        return new Set(tasks.filter(id => read.all(id).some(row => !dead(Number(row.pid), row.identity))));
      } finally { db.close(); }
    } catch { return new Set(); /* As for lostSessions. */ }
  }
  /** Tasks open in a Pi session whose agent is in a turn now. */
  static workingTasks(database: string, tasks: number[]): Set<number> | undefined {
    if (!tasks.length) return new Set();
    try {
      const path = LocalStore.path(database, false);
      if (!path) return new Set();
      const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
      try {
        const read = db.prepare('SELECT pid,t.identity FROM task_sessions JOIN agent_turns t USING(pid) WHERE task_id=? AND open=1');
        return new Set(tasks.filter(id => read.all(id).some(row => !dead(Number(row.pid), row.identity))));
      } finally { db.close(); }
    } catch { return; /* Unknown, for example while the store is locked. */ }
  }
  static lostSessions(database: string, tasks: bigint[]): { lostSessions?: Record<string, string>; liveSessions?: string[] } {
    if (!tasks.length) return {};
    try {
      const path = LocalStore.path(database, false);
      if (!path) return {};
      const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
      try {
        const read = db.prepare('SELECT session,file,pid,identity,open FROM task_sessions WHERE task_id=? ORDER BY used DESC');
        const holders = db.prepare('SELECT pid,identity FROM task_sessions WHERE session=? AND open>0');
        const lost: Record<string, string> = {}, live = new Set<string>();
        for (const id of tasks) {
          const rows = read.all(id);
          if (rows.some(row => row.open === 1 && !dead(Number(row.pid), row.identity))) continue;
          const last = rows.find(row => existsSync(String(row.file)));
          if (!last) continue;
          lost[String(id)] = String(last.session);
          if (holders.all(last.session).some(row => !dead(Number(row.pid), row.identity))) live.add(String(last.session));
        }
        return { ...(Object.keys(lost).length ? { lostSessions: lost } : {}), ...(live.size ? { liveSessions: [...live] } : {}) };
      } finally { db.close(); }
    } catch { return {}; /* An unavailable or older local store must not block the task list. */ }
  }

  private write<T>(fn: () => T, immediate = false): T {
    // Never hold up manual input behind a Manager waiting on the notes lock.
    if (immediate) this.db.exec('PRAGMA busy_timeout=0');
    try { this.db.exec('BEGIN IMMEDIATE'); }
    finally { if (immediate) this.db.exec(`PRAGMA busy_timeout=${BUSY_MS}`); }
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
    // Only a lost heartbeat from a connected process or a reported disconnect.
    // An expired Kitty handoff (no PID, nonzero timestamp) needs manual review.
    const reconnect = state === 'disconnected' && (pid != null || heartbeat === 0);
    return { state, session, token, reconnect } as const;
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

  cancelManager(token: string, reconnect = false) {
    // A definite reconnect failure isn't Stop. Expire this handoff so a
    // subsequent assignment can try again, unless Stop already revoked it.
    if (reconnect) this.db.prepare('UPDATE queue_manager SET heartbeat=0 WHERE token=? AND pid IS NULL').run(token);
    else this.db.prepare('UPDATE queue_manager SET token=NULL WHERE token=? AND pid IS NULL').run(token);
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

  ownsLaunch(manager: string) {
    return !!this.db.prepare('SELECT 1 FROM executions WHERE manager_session=? LIMIT 1').get(manager);
  }

  recordUsage(key: Binding, usage: WorkerUsage) {
    if (!validWorkerUsage(usage)) return;
    this.write(() => {
      this.db.prepare(`INSERT OR REPLACE INTO worker_usage
        SELECT launch_id,? FROM executions WHERE launch_id=? AND worker_session=?`)
        .run(JSON.stringify(usage), key.launch_id, key.worker_session);
    }, true);
  }

  // Use only the authoritative current dispatch or retained review binding.
  // A missing, older or locked sidecar must not interrupt the task list.
  static readUsage(database: string, launches: (Binding & { task: bigint })[]) {
    const result = new Map<bigint, WorkerUsage>();
    if (!launches.length) return result;
    let db: DatabaseSync | undefined;
    try {
      const path = LocalStore.path(database, false);
      if (!path) return result;
      db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
      const read = db.prepare(`SELECT usage,status FROM worker_usage JOIN executions USING(launch_id)
        WHERE launch_id=? AND task_id=? AND worker_session=?`);
      for (const key of launches) {
        const row = read.get(key.launch_id, key.task, key.worker_session);
        if (typeof row?.usage !== 'string') continue;
        let usage: unknown;
        try { usage = JSON.parse(row.usage); } catch { continue; }
        if (!validWorkerUsage(usage)) continue;
        if (usage.review === 'running' && row.status !== 'running') usage.review = 'incomplete';
        result.set(key.task, usage);
      }
    } catch { /* Optional telemetry only. */ }
    finally { db?.close(); }
    return result;
  }

  recordManagerCost(task: number, event: string, usd: number | null) {
    this.write(() => {
      this.db.prepare(`INSERT INTO manager_costs(task_id,event_id,usd) VALUES(?,?,?)
        ON CONFLICT(task_id,event_id) DO UPDATE SET usd=excluded.usd WHERE manager_costs.usd IS NULL`).run(task, event, usd);
    }, true);
  }

  tracksCost(launch: string) {
    return !!this.db.prepare('SELECT 1 FROM worker_costs WHERE launch_id=?').get(launch);
  }

  workerCost(launch: string, manager: string) {
    return estimate(this.path, this.db.prepare(costQuery + ' AND manager_session=?').get(launch, manager));
  }

  // Only an authoritative dispatch or retained review can supply the latest
  // estimate. History also has to match a session actually recorded on the note.
  static desktopCosts(notes: DatabaseSync, database: string, archive: boolean) {
    const tasks = notes.prepare(archive
      ? `SELECT note_id,launch_id,pi_session_id FROM agent_reviews JOIN notes ON id=note_id WHERE state='done'`
      : `SELECT n.id AS note_id,n.pi_sessions,coalesce(d.launch_id,r.launch_id) AS launch_id,
           coalesce(d.pi_session_id,r.pi_session_id) AS pi_session_id
         FROM notes n LEFT JOIN agent_dispatches d ON d.note_id=n.id AND n.agent_status!='complete'
         LEFT JOIN agent_reviews r ON r.note_id=n.id AND n.agent_status='complete'
         WHERE n.agent_status IS NOT NULL`).all();
    if (!tasks.length) return;
    try {
      const path = LocalStore.path(database, false);
      if (!path) return;
      const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
      try {
        db.exec('BEGIN');
        const lookup = db.prepare(costQuery + ' AND task_id=? AND worker_session=?');
        const workers = db.prepare(`SELECT e.launch_id,worker_session,pid,status,usd FROM executions e
          LEFT JOIN worker_costs USING(launch_id) WHERE task_id=? AND worker_session IS NOT NULL ORDER BY seq DESC`);
        const turns = db.prepare("SELECT 1 FROM sqlite_master WHERE name='manager_costs'").get()
          ? db.prepare('SELECT usd FROM manager_costs WHERE task_id=?') : undefined;
        const workerCosts: Record<string, number | null> = {}, taskCosts: Record<string, TaskCosts> = {};
        // Without the table no launch is known to record its Pi Child tasks: leave the usage unknown.
        const children = !archive && db.prepare("SELECT 1 FROM sqlite_master WHERE name='open_child_runs'").get() ? LocalStore.childUsage(db) : undefined;
        const unrecorded = new Set(children && db.prepare(`SELECT DISTINCT task_id FROM executions
          WHERE worker_session IS NOT NULL AND launch_id NOT IN (SELECT launch_id FROM child_launches)
          UNION SELECT task_id FROM open_child_runs`).all().map(row => String(row.task_id)));
        const taskChildren: Record<string, ChildUsage> = {};
        for (const { note_id, launch_id, pi_session_id, pi_sessions } of tasks) {
          const id = String(note_id);
          const row = pi_session_id && lookup.get(launch_id, note_id, pi_session_id);
          if (row) workerCosts[id] = estimate(path, row);
          if (archive) continue;
          if (children) {
            const used = children[id] ?? { count: 0, usd: null, partial: false };
            taskChildren[id] = { ...used, partial: used.partial || unrecorded.has(id) };
          }
          // Each worker price is a replacement session total, without Pi Child.
          // Never add usage snapshots or count a resumed session twice.
          const sessions = new Set<string>(JSON.parse(String(pi_sessions)));
          sessions.delete(String(pi_session_id));
          const prior: (number | null)[] = [];
          for (const run of workers.all(note_id)) {
            if (run.launch_id === launch_id || !sessions.delete(String(run.worker_session))) continue;
            prior.push(['idle','review','paused','closed','retired'].includes(String(run.status)) ? estimate(path, run) : null);
          }
          const charges = turns?.all(note_id).map(turn => estimate(path, turn)) ?? [];
          if (!charges.length && !prior.length && !pi_session_id) continue;
          if (!charges.length && (row || prior.length)) charges.push(null); // Pre-telemetry Manager.
          const latest = pi_session_id ? [workerCosts[id] ?? null] : [];
          taskCosts[id] = { manager: subtotal(charges), earlier: subtotal(prior), total: subtotal([...charges, ...prior, ...latest]) };
        }
        return { workerCosts: Object.keys(workerCosts).length ? workerCosts : undefined,
          taskCosts: Object.keys(taskCosts).length ? taskCosts : undefined, ...(children && { taskChildren }) };
      } finally { db.close(); }
    } catch { /* An unavailable or older local inbox must not block task previews. */ }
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

  // Serialize inspection and retirement with turn starts and takeover.
  settle<T extends { waiting_for_prs?: boolean }>(launch: string, complete: boolean, apply: () => T) {
    return this.write(() => {
      const result = apply();
      if (complete && result.waiting_for_prs) {
        // Keep the reservation live. A fresh private turn or exit invalidates
        // the saved report even if the Manager has read the newer event.
        this.db.prepare(`INSERT OR REPLACE INTO verified_reports
          SELECT launch_id,event_id FROM responses WHERE launch_id=? ORDER BY seq DESC LIMIT 1`).run(launch);
      } else if (complete) this.park(launch);
      return result;
    });
  }

  // Only the worker can advertise support. A new CLI can be managing an
  // older Pi tab which will drop its listener as soon as review starts.
  supportsReview(launch: string) {
    return !!this.db.prepare('SELECT 1 FROM review_channels WHERE launch_id=?').get(launch);
  }

  // Block watcher and nested turns without revoking the managed inbox.
  // A takeover is never reconnected, even after a verified settlement.
  private park(launch: string) {
    if (this.supportsReview(launch) && this.db.prepare(`UPDATE executions SET status='review'
        WHERE launch_id=? AND manager_session<>'' AND status='idle'`).run(launch).changes)
      this.db.prepare('UPDATE review_channels SET parked=1 WHERE launch_id=?').run(launch);
    else this.retire(launch);
  }

  // Connected completion suppresses the normal shutdown notice. After a
  // disconnect, stop settlement signals but still account for the real exit.
  retire(launch: string) {
    // Older workers left a PID behind even when they recorded their exit.
    const awaiting = `status IN ('closed','detached','retired') AND pid IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM responses r WHERE r.launch_id=executions.launch_id AND r.outcome='exited')`;
    this.db.prepare(`UPDATE executions SET reply=NULL,
      status=CASE WHEN ${awaiting} THEN 'retired' ELSE 'closed' END,
      pid=CASE WHEN ${awaiting} THEN pid END WHERE launch_id=?`).run(launch);
  }

  // Unassign also ends manager notifications. Preserve the response history
  // and any outstanding process tracking, but don't wake the old owner.
  unassign(launch: string) {
    this.write(() => {
      this.db.prepare(`UPDATE executions SET reply=NULL,
        status=CASE WHEN pid IS NULL THEN 'closed' ELSE 'retired' END WHERE launch_id=?`).run(launch);
      this.db.prepare('UPDATE responses SET notified=1 WHERE launch_id=?').run(launch);
      this.db.prepare(`INSERT OR IGNORE INTO silent_exits SELECT launch_id FROM executions
        WHERE launch_id=? AND pid IS NOT NULL`).run(launch);
    });
  }

  // Only current dispatches need their owner, including reservations before
  // pickup and exited workers awaiting verification. Never infer this from slots.
  managerStatus(notes: DatabaseSync) {
    const current = this.managerState();
    if (current.state === 'running' || current.state === 'starting') return current;
    return this.write(() => {
      // A reconnect or another start may have won the inbox lock.
      const { state, session } = this.managerState();
      if (state === 'running' || state === 'starting') return { state, session };
      if (!session) return { state: 'stopped', session: null } as const;
      const launches = notes.prepare('SELECT launch_id FROM agent_dispatches WHERE manager_session=?')
        .all(session).map(row => row.launch_id);
      const obsolete = `FROM executions WHERE manager_session=? AND launch_id NOT IN (SELECT value FROM json_each(?))`;
      const active = JSON.stringify(launches);
      // Acknowledge only the notification. Keep the receipt, unread history
      // and process tracking intact, even for a replacement on the same task.
      this.db.prepare(`UPDATE responses SET notified=1 WHERE outcome='exited' AND seen=0 AND notified=0
        AND launch_id IN (SELECT launch_id ${obsolete})`).run(session, active);
      // A detached tab can outlive even the next Manager. Let the real exit
      // (including one written by an older Pi process) consume this marker.
      this.db.prepare(`INSERT OR IGNORE INTO silent_exits SELECT launch_id ${obsolete}
        AND (pid IS NOT NULL OR status='starting')
        AND NOT EXISTS (SELECT 1 FROM responses r WHERE r.launch_id=executions.launch_id AND outcome='exited')`)
        .run(session, active);
      return launches.length || pendingPRs(this.db, notes, session).length ? { state: 'disconnected', session } as const : { state: 'stopped', session: null } as const;
    });
  }

  // Only the original runtime can hand off the live inbox on /reload. Validate
  // both records: neither the Pi transcript nor a PID grants ownership.
  ownsDispatch(database: string, key: Binding, task: number, manager: string) {
    if (this.pendingActivity(key.launch_id)) return false;
    const run = this.db.prepare(`SELECT identity FROM executions LEFT JOIN worker_processes USING(launch_id)
      WHERE launch_id=? AND task_id=? AND manager_session=? AND worker_session=? AND pid=?
        AND status IN ('running','idle','review','paused','queued')
        AND seq=(SELECT max(seq) FROM executions WHERE task_id=?)`)
      .get(key.launch_id, task, manager, key.worker_session, process.pid, task);
    if (!run || (run.identity && run.identity !== processIdentity(process.pid))) return false;
    const notes = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(database, { readOnly: true });
    try {
      return !!notes.prepare(`SELECT 1 FROM agent_dispatches d JOIN notes n ON n.id=d.note_id
        WHERE note_id=? AND launch_id=? AND pi_session_id=? AND coalesce(manager_session,'')=?
          AND agent_status IN ('working','needs_input','complete','assigned')`).get(task, key.launch_id, key.worker_session, manager);
    } finally { notes.close(); }
  }

  // A detached session may recover lifecycle signals only.
  disconnected(worker: string) {
    const row = this.db.prepare(`SELECT launch_id,worker_session,task_id,status,identity FROM executions
      LEFT JOIN worker_processes USING(launch_id)
      WHERE worker_session=? AND pid=? ORDER BY seq DESC LIMIT 1`).get(worker, process.pid) as (Execution & { identity: string | null }) | undefined;
    if (row?.identity && row.identity !== processIdentity(process.pid)) return;
    if (row && (['closed','detached','retired'].includes(row.status) || this.pendingActivity(row.launch_id)))
      return { launch_id: row.launch_id, worker_session: worker, task_id: row.task_id };
  }

  // Serialize publication with every way an idle worker can resume. A failed
  // revision/merge check must leave the worker eligible for its next turn.
  publishReview<T>(launch: string, publish: () => T) {
    const owner = this.db.prepare('SELECT manager_session FROM executions WHERE launch_id=?').get(launch);
    if (owner) this.reap(String(owner.manager_session));
    return this.write(() => {
      if (this.pendingActivity(launch) || this.db.prepare(`SELECT 1 FROM executions e WHERE launch_id=? AND (
          status NOT IN ('idle','closed') OR (status='closed' AND NOT EXISTS (
            SELECT 1 FROM verified_reports v WHERE v.launch_id=e.launch_id AND v.event_id=(
              SELECT event_id FROM responses r WHERE r.launch_id=e.launch_id ORDER BY seq DESC LIMIT 1))))`).get(launch)) return;
      const review = publish();
      this.park(launch);
      return review;
    });
  }

  beginWatcher(key: Binding) {
    if (this.pendingActivity(key.launch_id)) return false;
    return !!this.db.prepare(`UPDATE executions SET status='running' WHERE launch_id=? AND worker_session=? AND status='idle'
      AND seq=(SELECT max(e.seq) FROM executions e WHERE e.task_id=executions.task_id)`)
      .run(key.launch_id, key.worker_session).changes;
  }

  bind(key: Binding, task: number, revision: string) {
    if (!this.db.prepare('SELECT 1 FROM executions WHERE launch_id=?').get(key.launch_id)) return;
    const identity = processIdentity(process.pid);
    return this.write(() => {
      const bound = this.db.prepare(`UPDATE executions SET worker_session=?,pid=?,status='running'
        WHERE launch_id=? AND task_id=? AND revision=? AND status='starting' AND manager_session<>? AND started>=?`)
        .run(key.worker_session, process.pid, key.launch_id, task, revision, key.worker_session, Date.now() - START_MS).changes;
      if (bound) this.db.prepare('INSERT INTO review_channels(launch_id) VALUES(?)').run(key.launch_id);
      if (bound) this.db.prepare('INSERT INTO child_launches(launch_id) VALUES(?)').run(key.launch_id);
      if (bound && identity) this.db.prepare('INSERT INTO worker_processes VALUES(?,?)').run(key.launch_id, identity);
      return !!bound;
    });
  }

  boundManager(launch: string, worker: string) {
    return this.db.prepare(`SELECT manager_session FROM executions WHERE launch_id=? AND worker_session=? AND status='running'`)
      .get(launch, worker)?.manager_session as string | undefined;
  }

  // Standalone launches have no inbox. Keep only lifecycle receipts, already
  // acknowledged, for the same review and capacity checks as managed launches.
  private record(launch: string, outcome: Outcome, text = '', event: string = randomUUID()) {
    this.db.prepare(`INSERT INTO responses(event_id,launch_id,outcome,text,at,seen,notified)
      SELECT ?,launch_id,?,CASE WHEN manager_session='' THEN '' ELSE ? END,?,manager_session='',manager_session=''
      FROM executions WHERE launch_id=?`).run(event, outcome, text, Date.now(), launch);
  }

  // One result per running turn. Closing a session is a separate event even
  // if its last response is unread. Never let an exit replace the response.
  finish(key: Binding, outcome: Outcome, text = '', revision?: string, cost: number | null = null) {
    const recorded = this.write(() => {
      // Replace the whole-session snapshot, never add it to a prior turn.
      // A lost running turn invalidates the estimate; an idle exit preserves it.
      this.db.prepare(`UPDATE worker_costs SET usd=? WHERE launch_id=(
        SELECT launch_id FROM executions WHERE launch_id=? AND worker_session=? AND status='running')`)
        .run(cost, key.launch_id, key.worker_session);
      const closing = revision === undefined;
      // Disconnect revokes delivery but retains the original process identity.
      // Exit clears it atomically, fencing a concurrent reaper.
      const exit = outcome === 'exited';
      if (exit) {
        // Shutdown or a reaper can win the race with the activity retry.
        // Commit the confirmed phase and exit in order in this transaction.
        const pending = this.marker(key);
        if (pending) this.applyActivity(key, pending.reconnect ? 'busy' : pending.phase, pending.id);
      }
      const guard = exit ? `pid IS NOT NULL AND NOT EXISTS
          (SELECT 1 FROM responses r WHERE r.launch_id=executions.launch_id AND r.outcome='exited')`
        : closing ? "status IN ('running','idle','review','paused','queued')" : "status='running'";
      const changed = this.db.prepare(`UPDATE executions SET status=?,revision=coalesce(?,revision),reply=NULL
        ${exit ? ',pid=NULL' : ''} WHERE launch_id=? AND worker_session=? AND ${guard} RETURNING manager_session`)
        .get(closing ? 'closed' : outcome === 'interrupted' ? 'paused' : 'idle', revision ?? null, key.launch_id, key.worker_session);
      if (changed && (changed.manager_session || closing)) this.record(key.launch_id, outcome, text);
      return !!changed;
    }, (outcome === 'interrupted' || outcome === 'error') && revision === undefined);
    if (recorded && outcome === 'exited') rmSync(this.busyFile(key.launch_id), { force: true });
  }

  private busyFile(launch: string) { return busyFile(this.path, launch); }

  pendingActivity(launch: string) {
    const file = this.busyFile(launch);
    if (!existsSync(file)) return false;
    // A crash after the exit COMMIT can leave its marker behind. That
    // immutable launch can never resume, even if cleanup fails again.
    if (!this.db.prepare("SELECT 1 FROM responses WHERE launch_id=? AND outcome='exited'").get(launch)) return true;
    try { rmSync(file, { force: true }); } catch { /* The receipt is authoritative. */ }
    return false;
  }

  // Never hold this gate while acquiring the inbox or notes lock. It covers
  // just the final marker check + COMMIT. Process death releases it.
  withActivityLock(action: () => void, timeout = BUSY_MS) {
    const path = this.path + '.activity.lock';
    closeSync(openSync(path, 'a', 0o600));
    const gate = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path);
    try {
      gate.exec(`PRAGMA busy_timeout=${timeout}; BEGIN EXCLUSIVE`);
      action();
    } finally { gate.close(); }
  }

  // Publish intent without waiting on *either* database. If a report already
  // passed its final check, let that COMMIT finish before Pi starts new work.
  // Otherwise the marker prevents the report. Never block Pi's event loop.
  async beforeManualWork(key: Binding) {
    while (this.pendingActivity(key.launch_id)) {
      try { this.withActivityLock(() => {}, 0); return; }
      catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error;
        await delay(25);
      }
    }
  }

  defer(key: Binding, phase: Activity, reconnect = false) {
    const id = randomUUID(), file = this.busyFile(key.launch_id), tmp = file + '.' + id;
    writeFileSync(tmp, [phase, id, reconnect ? 'reconnect' : ''].join(':'), { mode: 0o600, flag: 'wx' });
    try { renameSync(tmp, file); }
    catch (error) { rmSync(tmp, { force: true }); throw error; }
  }

  private marker(key: Binding) {
    if (!this.pendingActivity(key.launch_id)) return;
    const [value, id, flag] = readFileSync(this.busyFile(key.launch_id), 'utf8').split(':');
    const phase: Activity = value === 'settled' || value === 'interrupted' ? value : 'busy';
    return { phase, id: id || randomUUID(), reconnect: flag === 'reconnect' };
  }

  deferred(key: Binding) { return this.marker(key)?.phase; }

  // A lock refusal can precede even the first interruption. Record that
  // transition once, before any subsequent settlement or confirmed exit.
  private recoverDisconnect(key: Binding, pid?: number) {
    if (this.db.prepare(`UPDATE executions SET status='closed',reply=NULL
        WHERE launch_id=? AND worker_session=? AND pid=coalesce(?,pid) AND status IN ('idle','review','paused','running','queued')`)
        .run(key.launch_id, key.worker_session, pid ?? null).changes)
      this.record(key.launch_id, 'interrupted');
  }

  // Activity after takeover is metadata only. Never reopen the inbox, read
  // manual turns or confuse a quiet session with a successful delivery.
  private applyActivity(key: Binding, phase: Activity, pendingId?: string, pid?: number) {
    if (pendingId) {
      // A process can die between COMMIT and unlink. The marker's own
      // event ID prevents the reaper from replaying that settlement twice.
      if (this.db.prepare('SELECT 1 FROM responses WHERE event_id=?').get(pendingId)) return;
      this.recoverDisconnect(key, pid);
    }
    const current = `launch_id=? AND worker_session=? AND pid=coalesce(?,pid)
      AND seq=(SELECT max(seq) FROM executions e WHERE e.task_id=executions.task_id)`;
    const binding = [key.launch_id, key.worker_session, pid ?? null];
    const change = this.db.prepare(`UPDATE executions SET status=? WHERE ${current} AND status=?
      AND (manager_session='' OR EXISTS (SELECT 1 FROM responses r WHERE r.launch_id=executions.launch_id AND outcome='response'))`);
    // A whole turn can finish before the busy write gets the lock.
    if (pendingId || phase === 'busy') {
      // Private work invalidates active estimates, not a completed report.
      this.db.prepare(`UPDATE worker_costs SET usd=NULL WHERE launch_id=(
        SELECT launch_id FROM executions WHERE ${current} AND status='closed')
        AND launch_id NOT IN (SELECT launch_id FROM review_channels WHERE parked=1)`).run(...binding);
      change.run('detached', ...binding, 'closed');
    }
    if (phase !== 'busy' && change.run('closed', ...binding, 'detached').changes)
      this.record(key.launch_id, phase, '', pendingId);
  }

  detached(key: Binding, phase: Activity) {
    const pending = this.marker(key);
    try {
      this.write(() => this.applyActivity(key, phase, pending?.id, process.pid), true);
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== 5) throw error;
      this.defer(key, phase);
      return false;
    }
    if (pending) rmSync(this.busyFile(key.launch_id), { force: true });
    return true;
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
    // Capacity is profile-wide even when an individual dispatcher is away.
    // Recording exit does not give the observer access to the owner's inbox.
    for (const row of this.db.prepare(`SELECT launch_id,worker_session,pid,identity FROM executions
      LEFT JOIN worker_processes USING(launch_id) WHERE pid IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM responses r WHERE r.launch_id=executions.launch_id AND outcome='exited')`).all()) {
      if (dead(Number(row.pid), row.identity)) this.finish(row as Binding, 'exited');
    }
  }

  exited(task: number, launch: string, manager: string, worker: string) {
    return !!this.db.prepare(`SELECT 1 FROM executions JOIN responses USING(launch_id)
      WHERE task_id=? AND launch_id=? AND manager_session=? AND worker_session=? AND outcome='exited'`)
      .get(task, launch, manager, worker);
  }

  // A manager may inspect a run without reading or acknowledging its response.
  inspect(launch: string, manager: string) {
    const row = this.db.prepare(`SELECT status AS worker_state, reply_to,
      (SELECT event_id FROM responses r WHERE r.launch_id=e.launch_id ORDER BY seq DESC LIMIT 1) AS last_event_id,
      (SELECT outcome FROM responses r WHERE r.launch_id=e.launch_id ORDER BY seq DESC LIMIT 1) AS last_outcome,
      (SELECT count(*) FROM responses r WHERE r.launch_id=e.launch_id AND seen=0) AS unread
      FROM executions e WHERE launch_id=? AND manager_session=?`).get(launch, manager);
    if (row && row.last_outcome !== 'exited' && this.pendingActivity(launch)) row.worker_state = 'detached';
    return row;
  }

  // Called by the desktop before committing the matching watcher result. A
  // crash between databases retries the check, not the same transition.
  recordPRs(task: number, launch: string, items: PRItem[]) {
    this.write(() => {
      const run = this.latest(task);
      if (run?.launch_id === launch && run.manager_session && run.worker_session) recordPRs(this.db, launch, items);
    });
  }

  prNotices(database: string, manager: string): PRNotice[] {
    if (!this.db.prepare(`SELECT 1 FROM pr_events JOIN executions USING(launch_id)
        WHERE manager_session=? AND notified=0 LIMIT 1`).get(manager)) return [];
    const notes = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(database, { readOnly: true });
    try { return pendingPRs(this.db, notes, manager); }
    finally { notes.close(); }
  }

  notifications(manager: string) {
    return this.db.prepare(`SELECT task_id,launch_id,event_id,outcome FROM executions JOIN responses USING(launch_id)
      WHERE manager_session=? AND notified=0 AND seen=0 ORDER BY responses.seq LIMIT 32`).all(manager) as Notice[];
  }

  // An attached assignment is review feedback, not a new launch. Unlike
  // a Needs input reply it has no slot until the owner resumes the worker.
  queueNotices(database: string, manager: string, token?: string): WakeNotice[] {
    if (!token && !this.db.prepare(`SELECT 1 FROM executions WHERE manager_session=? AND
        (status IN ('idle','review','paused') OR (status='closed' AND pid IS NULL))`).get(manager)) return [];
    const notes = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(database, { readOnly: true });
    let free = 0, epoch = 0, pending: (Wake & { folder: string | null; needs_slot: number })[];
    try {
      notes.exec('BEGIN');
      if (![13, 14, 15, 16, 17].includes(Number(notes.prepare('PRAGMA user_version').get()!.user_version))) return [];
      pending = notes.prepare(`SELECT n.id AS task_id, d.launch_id, n.agent_status='assigned' AS needs_slot,
        CASE WHEN n.agent_status='assigned' AND d.pi_session_id IS NULL THEN 'assigned' ELSE 'reply' END AS outcome,
        coalesce(d.reply_revision,n.updated_at) AS revision,
        CASE WHEN d.launch_id IS NULL THEN t.default_folder END AS folder
        FROM notes n LEFT JOIN agent_dispatches d ON d.note_id=n.id LEFT JOIN tags t ON t.name=n.tag
        WHERE (? AND n.agent_status='assigned')
           OR (n.agent_status IN ('working','assigned') AND d.manager_session=? AND d.reply_revision IS NOT NULL)
        ORDER BY n.id`).all(token ? 1 : 0, manager) as typeof pending;
      if (token || pending.some(item => item.needs_slot)) {
        const counts = notes.prepare(capacitySQL).get()!;
        const released = LocalStore.releasedSlots(notes, database, this);
        // On later completion the notes epoch replaces this temporary credit.
        epoch = Number(counts.capacity_epoch) + released;
        free = Math.max(0, Number(counts.max_parallel) - Number(counts.occupied) + released);
      }
    } finally { notes.close(); }
    return this.write(() => {
      const owner = this.manager();
      if (token ? owner?.token !== token || owner.session !== manager : owner?.session === manager) return [];
      // A nested worker result can settle an unrelated turn at the new
      // revision. Only a queued follow-up is evidence of delivery.
      const waiting = this.db.prepare(`SELECT 1 FROM executions LEFT JOIN last_messages m USING(launch_id)
        WHERE launch_id=? AND (m.revision IS NULL OR m.revision<?)
          AND ((manager_session=? AND status IN ('idle','review','paused')) OR (? AND EXISTS
            (SELECT 1 FROM responses r WHERE r.launch_id=executions.launch_id AND outcome='exited')))`);
      const previous = new Map(this.db.prepare('SELECT * FROM wakes WHERE manager=?').all(manager)
        .map(row => [row.task_id, row]));
      const result: WakeNotice[] = [];
      for (const { folder, needs_slot, ...item } of pending) {
        // A busy worker or a full queue delays delivery, but must not
        // discard an existing receipt (or a failed-launch suppression).
        const prior = previous.get(item.task_id);
        previous.delete(item.task_id);
        if (needs_slot && !free) continue;
        if (item.outcome === 'assigned' ? item.launch_id : !waiting.get(item.launch_id, item.revision, manager, needs_slot)) continue;
        // A different launch may have taken the last slot after notification.
        // Ordinary owners have no queue lease, so remember their wake per launch.
        const capacity = needs_slot && !prior?.failed && (token ? epoch !== owner?.capacity_epoch :
          this.db.prepare('UPDATE review_channels SET wake_epoch=? WHERE launch_id=? AND wake_epoch<>?')
            .run(epoch, item.launch_id, epoch).changes);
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
  claimNotices(manager: string, events: (Notice | WakeNotice | PRNotice)[], worker?: Binding, token?: string) {
    if (!events.length) return [];
    return this.write(() => {
      if (!this.allowsManager(manager, token)) return [];
      // A nested dispatch can wake an idle worker. Reserve its next response
      // atomically with the notices, without racing a queued parent reply.
      if (worker && (this.pendingActivity(worker.launch_id) || !this.db.prepare(`SELECT 1 FROM executions
          WHERE launch_id=? AND worker_session=? AND status='idle'
          AND seq=(SELECT max(e.seq) FROM executions e WHERE e.task_id=executions.task_id)`)
        .get(worker.launch_id, manager))) return [];
      const now = Date.now();
      const claim = this.db.prepare(`UPDATE responses SET lease=? WHERE event_id=? AND lease<=? AND seen=0 AND notified=0
        AND launch_id IN (SELECT launch_id FROM executions WHERE manager_session=?)`);
      const wake = this.db.prepare('UPDATE wakes SET lease=? WHERE event_id=? AND lease<=? AND notified=0 AND manager=?');
      const pr = this.db.prepare(`UPDATE pr_events SET lease=? WHERE event_id=? AND lease<=? AND notified=0
        AND launch_id IN (SELECT launch_id FROM executions WHERE manager_session=?)`);
      const fresh = events.filter(event => (event.outcome === 'pr' ? pr : event.outcome === 'assigned' || event.outcome === 'reply' ? wake : claim)
        .run(now + 30000, event.event_id, now, manager).changes);
      // Reserve one unknown price per task in the claim transaction. Shared
      // wakes, crashes and failed settlements must leave a partial total.
      if (token && fresh.length) {
        const reserve = this.db.prepare('INSERT OR IGNORE INTO manager_costs(task_id,event_id) VALUES(?,?)');
        const seen = new Set<number>();
        for (const { task_id, event_id } of fresh) {
          if (!seen.has(task_id)) reserve.run(task_id, event_id);
          seen.add(task_id);
        }
      }
      if (worker && fresh.length) this.db.prepare("UPDATE executions SET status='running' WHERE launch_id=?").run(worker.launch_id);
      return fresh;
    });
  }

  notified(manager: string, id: string) {
    this.db.prepare(`UPDATE pr_events SET notified=1 WHERE event_id=? AND launch_id IN
      (SELECT launch_id FROM executions WHERE manager_session=?)`).run(id, manager);
    // Retain only the latest snapshot for comparison once delivery is durable.
    this.db.prepare(`DELETE FROM pr_events WHERE event_id=? AND notified=1 AND EXISTS
      (SELECT 1 FROM pr_events p WHERE p.launch_id=pr_events.launch_id AND p.url=pr_events.url AND p.seq>pr_events.seq)`).run(id);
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
      const { launch_id, worker_session } = run;
      const status = run.status === 'retired' ? 'closed'
        : this.pendingActivity(launch_id) ? 'detached' : run.status;
      // Keep the actual report readable through disconnect, settlement and exit.
      // Unread events from an older launch remain individually identified.
      const events = this.db.prepare(`SELECT event_id,launch_id,worker_session,outcome,text,at FROM responses r
        JOIN executions USING(launch_id) WHERE task_id=? AND manager_session=? AND
        (seen=0 OR r.seq IN (SELECT max(seq) FROM responses WHERE launch_id=? GROUP BY
          CASE WHEN ? THEN outcome ELSE '' END)) ORDER BY r.seq`)
        .all(task, manager, launch_id, status === 'closed' || status === 'detached' || status === 'paused' ? 1 : 0) as Event[];
      this.db.prepare(`UPDATE responses SET seen=1 WHERE seen=0 AND launch_id IN
        (SELECT launch_id FROM executions WHERE task_id=? AND manager_session=?)`).run(task, manager);
      const cost = queueManager ? { estimated_worker_cost_usd: this.workerCost(launch_id, manager) } : {};
      return { task_id: task, launch_id, manager_session: manager, worker_session,
        status: status === 'detached' ? 'closed' : status, ...(status === 'detached' && { detached_busy: true }), events, ...cost };
    });
  }

  pendingReply(launch: string, replyRevision: string | null) {
    return !!replyRevision && !this.db.prepare('SELECT 1 FROM last_messages WHERE launch_id=? AND revision>=?').get(launch, replyRevision);
  }

  private reviewed(launch: string) {
    if (this.pendingActivity(launch)) return;
    const event = this.db.prepare('SELECT event_id,seen FROM responses WHERE launch_id=? ORDER BY seq DESC LIMIT 1').get(launch);
    return event?.seen ? event.event_id as string : undefined;
  }

  answer<T>(task: number, manager: string, token: string | undefined, launch: string, event: string, record: (worker: string, exited: boolean) => T) {
    return this.write(() => {
      if (!this.allowsManager(manager, token)) return;
      const run = this.latest(task);
      if (!run || run.manager_session !== manager || run.launch_id !== launch ||
          !run.worker_session || this.reviewed(launch) !== event) return;
      // A reviewed exit permits recording a correction for a replacement,
      // never resuming a question or treating a manual disconnect as exit.
      const exited = run.status === 'closed' && this.exited(task, launch, manager, run.worker_session);
      if (!exited && !['idle', 'paused', 'review'].includes(run.status)) return;
      return record(run.worker_session, exited);
    });
  }

  queue(task: number, manager: string, revision: string, text: string, target?: { launch: string; token?: string; event?: string; replyRevision?: string | null; feedback?: string | null; resume?: (worker: string) => string; clarify?: (worker: string) => string; prEvent?: string; prLinks?: string[] }) {
    return this.write(() => {
      if (!this.allowsManager(manager, target?.token)) return;
      const run = this.latest(task);
      if (!run || run.manager_session !== manager || !run.worker_session || !['idle', 'paused', 'review'].includes(run.status)) return;
      if (target && run.launch_id !== target.launch) return;
      // A human answer changes the task revision. Only an explicit reply to
      // the last read event, against the freshly checked revision, may resume.
      const pending = this.pendingReply(run.launch_id, target?.replyRevision ?? null);
      if ((run.status === 'review' || target?.resume) && !pending) return;
      if (!target?.event && (run.status === 'paused' || run.revision !== revision || pending)) return;
      // While an answer is pending, forward only the winning feedback.
      // Later turns are identified by their reviewed event, not by text.
      if (pending && target?.feedback != null && text !== target.feedback) return;
      const event = this.reviewed(run.launch_id);
      if (!event || (target?.event !== undefined && event !== target.event)) return;
      if (target?.clarify || target?.prEvent !== undefined) {
        if (!target.event || pending || run.status !== 'idle' || this.pendingActivity(run.launch_id)) return;
      }
      if (target?.clarify) {
        if (target.prEvent !== undefined) return;
        // Withdraw the report under the same inbox lock as publishReview.
        // Delivery must check the new working revision, not the saved one.
        revision = target.clarify(run.worker_session);
      } else if (target?.prEvent !== undefined) {
        // Consume the current issue together with the worker reservation. A
        // stale event, removed link or concurrent retry cannot start a turn.
        if (!this.db.prepare(`UPDATE pr_events SET work=0 WHERE event_id=? AND launch_id=? AND work<>0
          AND url IN (SELECT value FROM json_each(?)) AND NOT EXISTS
          (SELECT 1 FROM pr_events p WHERE p.launch_id=pr_events.launch_id AND p.url=pr_events.url AND p.seq>pr_events.seq)`)
          .run(target.prEvent, run.launch_id, JSON.stringify(target.prLinks ?? [])).changes) return;
      }
      // Acquire the notes slot only after validating ownership, event and
      // exact feedback. A rollback here leaves the durable reply pending.
      if (target?.resume) revision = target.resume(run.worker_session);
      if (run.status === 'review') this.db.prepare('UPDATE review_channels SET parked=0 WHERE launch_id=?').run(run.launch_id);
      this.db.prepare("UPDATE executions SET status='queued',revision=?,reply=?,reply_to=? WHERE launch_id=?")
        .run(revision, text, event, run.launch_id);
      this.db.prepare('INSERT OR REPLACE INTO last_messages(launch_id,revision) VALUES(?,?)').run(run.launch_id, revision);
      return { launch_id: run.launch_id, reply_to: event, status: 'queued' };
    });
  }

  queued(key: Binding) {
    return this.db.prepare("SELECT revision,reply,reply_to FROM executions WHERE launch_id=? AND worker_session=? AND status='queued'")
      .get(key.launch_id, key.worker_session) as { revision: string; reply: string; reply_to: string } | undefined;
  }

  // Commit before calling Pi. An uncertain send must never replay on restart.
  take(key: Binding, event: string) {
    if (this.pendingActivity(key.launch_id)) return false;
    return !!this.db.prepare(`UPDATE executions SET status='running',reply=NULL WHERE launch_id=? AND worker_session=?
      AND status='queued' AND reply_to=? AND rowid=(SELECT max(e.rowid) FROM executions e WHERE e.task_id=executions.task_id)`)
      .run(key.launch_id, key.worker_session, event).changes;
  }
}
