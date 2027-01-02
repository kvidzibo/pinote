// What Pi sessions did on tasks, private to this computer. Never put it in task fields,
// phone transcripts or launch requests.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const BUSY_MS = 2000;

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

/** Work on a task selected by a person: total settled agent time in ms, the starts of runs still going, and whether settled work still needs a summary. */
export type TaskRun = { worked: number; running: number[]; finished: number | null; usd: number | null; partial: boolean; pending: boolean };
export type ChildUsage = { count: number; usd: number | null; partial: boolean };
export type ChildReport = { child: number; usd: number | null; partial: boolean };
/** A slash command used on an ordinary task. One sent while Pi was idle shares its ID, and so its time and cost, with the agent run it started. */
export type CommandUse = { id: string; task: number; command: string; args: string; started: number; queued: boolean };
/** `finished`: null while it goes on, undefined when unknown. */
export type RecordedCommand = CommandUse & { finished?: number | null; usd: number | null };
export type OrdinaryRun = { id: string; task: number; file: string; started: number; finished: number | null; usd: number | null };
/** A question of the agent and what it recommended, which the judge accepted for the user. */
export type Accepted = { question: string; answer: string };
/** The judge's answer for one stop of a task's agent. `model` is null when no model was asked, `commits` the head of each unmerged pull request,
 * `advice`: the user asked for it with Judge off or for a READ ONLY task, so its follow-ups are shown with any verdict and created once the user completes the task;
 * `diffs` the digest of each diff the judge read, `toRead` whether a finished task has something the user must read first: it is never completed without them. `answers`: what an agent that is sent back is told about its questions.
 * `worthKnowing`: what its agent disclosed about a finished task, one line each. */
export type Verdict = { verdict: 'finished' | 'send_back' | 'needs_user'; reason: string; model: string | null; thinking: string | null; usd: number | null; commits: Record<string, string>; diffs?: Record<string, string>; toRead?: true; advice?: true; answers?: Accepted[]; worthKnowing?: string[] };
/** `outdated`: the agent went on, a pull request got another commit, or the task was edited. */
export type TaskVerdict = Omit<Verdict, 'commits' | 'diffs' | 'toRead' | 'advice' | 'answers' | 'worthKnowing'> & { at: number; outdated: boolean };
/** A verdict that still counts. `content` tells the judged task from an edited one, `file` is the session it is about, `touched` whether
 * the user typed or sent something for the task since that agent stopped, `sends` how often it was sent back since the user's last message,
 * `compacting` whether a session compacts before it takes the reason, `complete` whether nothing is left but the user's review. Nothing is done about `advice`, nor if it is `untold` whether the user typed something. `interrupted`: its agent was, so it is judged only if the user asks. */
export type OpenVerdict = { task: number; run: string; verdict: Verdict['verdict']; reason: string; at: number; commits: Record<string, string>; diffs: Record<string, string>; content: string; file: string; sent: number | null; sends: number; touched: boolean; compacting: boolean; complete: boolean; toRead: boolean; advice: boolean; untold: boolean; interrupted: boolean; answers?: Accepted[] };
/** A pull request of a completed task: its merge commit and how its checks ended, if known. */
export type MergedPR = { url: string; merge?: string; checks?: 'passed' | 'failed' | 'pending' | 'none' };
/** What the judge did for a task it completed, or left to the user as Agent complete, since the task was completed before. `usd` is null when a price is unknown, `prs` missing
 * for a task completed before they were saved. `session`: `open` without a task, `busy` with another one, `gone` with its file. `sent`: what its session took. `runs`: when its agent worked, from start to end. */
export type FinishedTask = { run: string; at: number; reason: string; worthKnowing?: string[]; model: string | null; thinking: string | null; usd: number | null; verdicts: number;
  checked: boolean; prs?: MergedPR[]; sent: { at: number; reason: string }[]; runs: [number, number][]; session: 'open' | 'busy' | 'closed' | 'gone' };
/** Where an answer to a "Needs you" of the judge goes: the run it is about, and its session as for FinishedTask, with its ID in `resume` if it is closed. `sent`: an answer was sent, and the agent has not gone on yet. */
export type OpenQuestion = { run: string; session: FinishedTask['session']; resume?: string; sent?: true };
/** What Pinote did about one judgement. `why` can name pull requests by their address, and is never conversation text except for the judge's reason. */
export type JudgeStep = { at: number; step: 'asked' | 'waited' | 'try' | 'checked' | 'sent' | 'thought' | 'answered' | /** What is worth knowing. Read from the verdict, never saved. */ 'noted' | 'suggested' | 'dropped' | 'failed' | 'limit' | 'retry' | 'gave_up' | 'outdated' | 'changed' | 'held' | 'merged' | 'sent_back' | 'taken' | 'withdrawn' | 'complete' | 'created' | 'done' | 'started' | 'not_started' | 'alert';
  why?: string; verdict?: Verdict['verdict']; count?: number; of?: number; until?: number; task?: number; url?: string; /** Sent back without permission to save follow-up tasks: always, since the judge suggests them to the user. */ asks?: true; /** Follow-up tasks the judge suggested, as it ticked them, or those created from them. */ tasks?: { title: string; id?: number; ticked?: true }[]; /** Its session is compacted first, for this reason. */ compacts?: string; /** What it was told about its questions. */ answers?: Accepted[];
  prs?: { url: string; state: string; checks?: string; draft?: true }[]; worktrees?: { path: string; merged: boolean }[] };
/** One try to judge a stop. `verdict` and `reason` are the judge's own, also when they were never saved because the agent went on meanwhile. `session` is the ID of its Pi session. */
export type JudgeTry = { run: string; task: number; stopped: number; started: number; ended: number | null; model: string | null; thinking: string | null; usd: number | null;
  session: string | null; verdict: Verdict['verdict'] | null; reason: string | null; failure: string | null; steps: JudgeStep[] };
/** A try with what became of its verdict since. `verdict` and `reason` are then the current ones. `id` is negative for a verdict from before tries were saved. */
export type LoggedTry = JudgeTry & Pick<Verdict, 'worthKnowing'> & { id: number; outdated: boolean; commits: string[]; sent: number | null; taken: number | null; done: number | null; complete: boolean; /** The user typed or sent something since that agent stopped. */ touched: boolean };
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
// Two sessions can work on one task: the run that ended last counts, and only while no other one goes on.
const PASSED = `EXISTS (SELECT 1 FROM task_runs n WHERE n.task_id=r.task_id AND n.id<>r.id
  AND (n.finished IS NULL AND NOT gone(n.pid,n.identity) OR n.finished>r.finished OR n.finished=r.finished AND n.rowid>r.rowid))`;
/** Ends the content of a verdict whose agent was sent back. Without it, a Pi from before 0.162.0 would allow the agent to save follow-up tasks. */
const ASKS = ':asks';
/** Begins the content of a verdict whose session has to be compacted before it takes the reason, followed by the claim of the process that does so. A Pi that does not know this takes it for another task's. */
const COMPACT = 'compact', COMPACTS = /^compact(?:-([^:]+))?:/;
/** Comes next if the agent gets answers. A Pi that does not know this takes it for another task's, too, instead of leaving them out. */
const ANSWERS = 'answers:';
/** Begins the content of a verdict nothing may follow from. A desktop that does not know this takes it for another task's. */
const IDLE = 'idle:';
const plainContent = (content: unknown) => { const rest = String(content).replace(COMPACTS, ''), mark = [ANSWERS, IDLE].find(mark => rest.startsWith(mark)); return rest.slice(mark?.length ?? 0).split(':')[0]; };
/** Follows the content once the desktop weighed the session's prompt cache before it sent the reason. One that does not know this never did. */
const WEIGHED = ':weighed';
/** Begins the start time saved with an answer. Without it, a Pi from before 0.170.0 would take the answer for changes to a completed task. */
const USER_ANSWER = 'answer:';
/** One process compacting the session for one send-back. */
export type CompactClaim = { run: string; token: string };
const claimed = ({ content, sent, taken }: Record<string, unknown>, { token }: CompactClaim) => sent !== null && taken === null && COMPACTS.exec(String(content))?.[1] === token;
/** In `outdated`: a pull request got another commit, so the same stop is judged again. */
const JUDGE_AGAIN = 2;
const UNJUDGED = `SELECT s.* FROM task_stops s JOIN task_runs r ON r.id=s.run WHERE r.finished IS NOT NULL AND NOT ${PASSED}
  AND NOT EXISTS (SELECT 1 FROM task_verdicts v WHERE v.run=s.run AND v.outdated<>${JUDGE_AGAIN})`;
/** How long after /reload a run that waits for a background job can go on. Until then its end is none. */
export const RELOAD_MS = 60_000;
/** The same for a task the user asked to have judged: also a run that was interrupted or cut off by a crash, and one whose verdict no longer counts for any reason.
 * An end that nothing explains is that of a reload, or an interruption in an older Pi. */
const unjudgedAsked = (db: DatabaseSync) => `SELECT r.id AS run,r.task_id,coalesce(s.at,max(r.started,r.finished),r.started) AS at FROM task_runs r LEFT JOIN task_stops s ON s.run=r.id WHERE (r.finished IS NOT NULL OR gone(r.pid,r.identity)) AND NOT ${PASSED}
  AND (s.run IS NOT NULL OR r.finished IS NULL OR r.pid=${INTERRUPTED} OR r.finished<=${Date.now() - RELOAD_MS}${hasTable(db, 'verdict_acts') ? ' OR EXISTS (SELECT 1 FROM verdict_acts a WHERE a.run=r.id)' : ''})
  AND NOT EXISTS (SELECT 1 FROM task_runs n WHERE n.task_id=r.task_id AND n.id<>r.id AND n.started>coalesce(r.finished,r.started))
  AND NOT EXISTS (SELECT 1 FROM task_verdicts v WHERE v.run=r.id AND v.outdated=0)`;
/** What a verdict's column says about its pull requests, by URL, whether there is something to read, whether it is only advice, whether the user may have typed unnoticed, what it answers, and what is worth knowing. */
const judgedPRs = (row: Record<string, unknown>): Required<Pick<Verdict, 'commits' | 'diffs'>> & Pick<Verdict, 'answers' | 'worthKnowing'> & { toRead: boolean; advice: boolean; untold: boolean } => { const { diffs = {}, toRead, advice, untold, answers, worthKnowing, ...commits } = JSON.parse(String(row.commits)); return { commits, diffs, toRead: !!toRead, advice: !!advice, untold: !!untold, ...(answers && { answers }), ...(worthKnowing && { worthKnowing }) }; };
const hasTable = (db: DatabaseSync, name: string) => !!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
// Stops recorded by a Pi that does not tell what the user types have no row in verdict_acts: their verdicts are only shown.
// A row in judge_done without a time in verdict_acts means Agent complete. The first newer writer creates that table.
const openVerdict = (db: DatabaseSync) => `SELECT v.*,r.file,r.finished AS stopped,a.content,a.sent,a.taken,coalesce(max(i.typed,i.sent)>=r.finished,0) AS touched,coalesce(i.sent>=r.finished,0) AS answered,NOT EXISTS (SELECT 1 FROM task_stops s WHERE s.run=r.id) AS interrupted,
  ${hasTable(db, 'judge_done') ? 'EXISTS (SELECT 1 FROM judge_done d WHERE d.run=v.run)' : '0'} AS complete,
  (SELECT COUNT(*) FROM verdict_acts s WHERE s.task_id=v.task_id AND s.sent>coalesce(i.sent,0)) AS sends
  FROM task_verdicts v JOIN task_runs r ON r.id=v.run JOIN verdict_acts a ON a.run=v.run LEFT JOIN task_input i ON i.task_id=v.task_id
  WHERE v.outdated=0 AND a.done IS NULL AND NOT ${PASSED}
  AND NOT EXISTS (SELECT 1 FROM task_runs n WHERE n.task_id=r.task_id AND n.id<>r.id AND n.started>r.finished)`; // Also one a crash cut off: nobody judged what it left.

/** Whether such a verdict is about a task left to the user as Agent complete, with this content. */
const waitsForReview = (row: Record<string, unknown>, content: string | undefined) => !!row.complete && !row.answered && row.content === content;
/** Whether it is only advice on a task with this content, which the user sees until they complete it. */
const advises = (row: Record<string, unknown>, content: string | undefined) => !row.complete && judgedPRs(row).advice && plainContent(row.content) === content;

export class LocalStore {
  private db: DatabaseSync;
  private constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`PRAGMA busy_timeout=${BUSY_MS};
      PRAGMA journal_mode=WAL;
      -- Agents that a Manager launched, before backend 0.136.0. Only read now.
      CREATE TABLE IF NOT EXISTS executions (
        seq INTEGER PRIMARY KEY, launch_id TEXT UNIQUE NOT NULL, task_id INTEGER NOT NULL, manager_session TEXT NOT NULL,
        worker_session TEXT, pid INTEGER, revision TEXT NOT NULL, status TEXT NOT NULL, started INTEGER NOT NULL,
        reply TEXT, reply_to TEXT);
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
      -- Tasks the user asked to have judged once, until their next verdict.
      CREATE TABLE IF NOT EXISTS judge_requests (task_id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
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

  static open(database: string, create = false) {
    const path = LocalStore.path(database, create);
    if (!path) return;
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path);
    try { return new LocalStore(db); } catch (error) { db.close(); throw error; }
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

  /** A run ended before its agent was done. Like recordStop, this says that its Pi tells what the user types. */
  static recordInterruption(database: string, task: number, run: string) {
    const store = LocalStore.open(database, true)!;
    try { store.write(() => store.db.prepare("INSERT OR IGNORE INTO verdict_acts(run,task_id,content) VALUES(?,?,'')").run(run, task), true); }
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

  /** Those of these tasks whose agent stopped and was not judged since, or only before another commit. First those the user `asked` to have judged, also with an interrupted agent or any other outdated verdict. */
  static stops(database: string, tasks: number[], asked: number[] = []): { task: number; run: string; at: number }[] {
    const own = tasks.filter(task => asked.includes(task)), others = tasks.filter(task => !asked.includes(task));
    return LocalStore.judged(database, db => [...own.length ? db.prepare(unjudgedAsked(db) + ' AND r.task_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(own)) : [],
      ...db.prepare(UNJUDGED + ' AND s.task_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(others))]
      .map(row => ({ task: Number(row.task_id), run: String(row.run), at: Number(row.at) }))) ?? [];
  }
  /** Asks for one check of a task's last stop, or the next one, or with null takes that back. False if there was nothing to take back, or no such open task. */
  static requestJudge(database: string, task: number, at: number | null): boolean {
    if (at !== null && !LocalStore.openSince(database, [[task, at]]).length) return false;
    const store = LocalStore.open(database, true)!;
    try {
      return store.write(() => !!(at === null ? store.db.prepare('DELETE FROM judge_requests WHERE task_id=?').run(task)
        : store.db.prepare('INSERT OR REPLACE INTO judge_requests VALUES(?,?)').run(task, at)).changes);
    } finally { store.close(); }
  }
  /** When the user asked for a check of each task that had no verdict since. One that was completed or removed meanwhile no longer needs it, also if it is restored. */
  static judgeRequests(database: string): Map<number, number> {
    const rows = LocalStore.judged(database, db => db.prepare('SELECT * FROM judge_requests').all(), 'judge_requests');
    return new Map(LocalStore.openSince(database, (rows ?? []).map(row => [Number(row.task_id), Number(row.at)])));
  }
  /** Those of these tasks that are open and were not completed or removed since that time. */
  private static openSince(database: string, tasks: [number, number][]): [number, number][] {
    if (!tasks.length) return [];
    const notes = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(database, { readOnly: true });
    try {
      const open = notes.prepare(`SELECT 1 FROM notes WHERE id=? AND state NOT IN ('done','removed')
        AND NOT EXISTS (SELECT 1 FROM events WHERE note_id=notes.id AND action IN ('done','rm') AND julianday(occurred_at)>julianday(?))`);
      return tasks.filter(([id, at]) => open.get(id, new Date(at).toISOString()));
    } finally { notes.close(); }
  }

  /** Makes room for another verdict on a stop. The one outdated by a commit, or for any reason if the user `asked` for a check, keeps its cost, and what its session took, under a longer key. */
  static judgeAgain(database: string, run: string, asked = false) {
    const store = LocalStore.open(database), old = `${run}/${randomUUID()}`;
    try {
      store?.write(() => {
        if (!store.db.prepare(`UPDATE task_verdicts SET run=? WHERE run=? AND ${asked ? 'outdated<>0' : `outdated=${JUDGE_AGAIN}`}`).run(old, run).changes) return;
        for (const table of ['verdict_acts', 'judge_done']) store.db.prepare(`UPDATE ${table} SET run=? WHERE run=?`).run(old, run);
        // Nobody knows more about what the user typed now.
        store.db.prepare(`INSERT INTO verdict_acts(run,task_id,content) SELECT ?,a.task_id,'' FROM verdict_acts a JOIN task_verdicts v ON v.run=a.run WHERE a.run=? AND json_type(v.commits,'$.untold') IS NULL`).run(run, old);
      });
    } finally { store?.close(); }
  }
  /** False when the agent has gone on meanwhile, or this stop has its verdict. `also` is saved with it, or neither is. `asked`: the user asked for it, so the agent may have been interrupted, unless they took that back meanwhile. */
  static recordVerdict(database: string, task: number, run: string, { verdict, reason, model, thinking, usd, commits, diffs, toRead, advice, answers, worthKnowing }: Verdict, content: string, also?: () => void, asked = false): boolean {
    const store = LocalStore.open(database);
    try {
      return !!store?.write(() => {
        if (!LocalStore.withGone(store.db).prepare(asked ? unjudgedAsked(store.db) + ' AND r.id=?' : UNJUDGED + ' AND s.run=?').get(run)) return false;
        if (asked && !store.db.prepare('SELECT 1 FROM judge_requests WHERE task_id=?').get(task)) return false;
        // Without a row in verdict_acts, the run is from a Pi that does not tell what the user types, unless that crashed and left nothing to type in.
        const untold = asked && !!store.db.prepare(`SELECT 1 FROM task_runs r WHERE id=? AND pid<>${INTERRUPTED} AND NOT gone(pid,identity) AND NOT EXISTS (SELECT 1 FROM verdict_acts a WHERE a.run=r.id)`).get(run);
        store.db.prepare('INSERT INTO task_verdicts VALUES(?,?,?,?,?,?,?,?,?,0)').run(run, task, Date.now(), verdict, reason, model, thinking, usd, JSON.stringify({ ...commits, ...(diffs && Object.keys(diffs).length && { diffs }), ...(toRead && { toRead }), ...(advice && { advice }), ...(untold && { untold }), ...(answers?.length && { answers }), ...(worthKnowing?.length && { worthKnowing }) }));
        if (asked) {
          store.db.prepare("INSERT OR IGNORE INTO verdict_acts(run,task_id,content) VALUES(?,?,'')").run(run, task);
          // A crash whose session file is gone has no end yet. Later runs must count as later.
          store.db.prepare('UPDATE task_runs SET finished=started-1,pid=? WHERE id=? AND finished IS NULL').run(INTERRUPTED, run);
        }
        store.db.prepare('DELETE FROM judge_requests WHERE task_id=?').run(task);
        store.db.prepare('UPDATE verdict_acts SET content=? WHERE run=?').run((advice || untold ? IDLE : '') + content, run);
        also?.();
        return true;
      });
    } finally { store?.close(); }
  }

  /** The verdicts on these tasks that Pinote can act on. */
  static openVerdicts(database: string, tasks: number[]): OpenVerdict[] {
    return LocalStore.judged(database, db => db.prepare(openVerdict(db) + ' AND v.task_id IN (SELECT value FROM json_each(?)) ORDER BY v.at').all(JSON.stringify(tasks)).map(row => ({
      task: Number(row.task_id), run: String(row.run), verdict: row.verdict as Verdict['verdict'], reason: String(row.reason), at: Number(row.at), ...judgedPRs(row), content: plainContent(row.content),
      file: String(row.file), sent: row.sent === null ? null : Number(row.sent), sends: Number(row.sends), touched: !!row.touched, compacting: !!COMPACTS.exec(String(row.content))?.[1], complete: !!row.complete, interrupted: !!row.interrupted })), 'verdict_acts') ?? [];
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
      !!db.prepare('UPDATE verdict_acts SET sent=?,content=? WHERE run=? AND taken IS NULL AND sent IS NULL').run(Date.now(), (compact ? COMPACT + ':' : '') + (judgedPRs(row).answers ? ANSWERS : '') + plainContent(row.content) + WEIGHED + ASKS, run).changes);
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
  static takeSentBack(database: string, task: number, file: string, compacted = false, claim?: CompactClaim): { reason: string; answers?: Accepted[]; weighed: boolean; compact?: undefined; undo(): void } | { compact: CompactClaim; reason?: undefined; answers?: undefined; weighed?: undefined } | undefined {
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
    const { answers } = judgedPRs(waiting);
    if (take(Date.now())) return { reason: String(waiting.reason), ...(answers && { answers }), weighed: String(waiting.content).includes(WEIGHED), undo: () => { take(null); } };
  }
  /** What the judge accepted for the user, by task, oldest first: only what its agent was told. */
  static accepted(database: string): Record<string, (Accepted & { at: number })[]> {
    try {
      const found: Record<string, (Accepted & { at: number })[]> = {};
      for (const row of LocalStore.judged(database, db => db.prepare(`SELECT v.task_id,v.commits,a.taken FROM task_verdicts v JOIN verdict_acts a ON a.run=v.run
        WHERE a.taken IS NOT NULL AND json_type(v.commits,'$.answers') IS NOT NULL ORDER BY a.taken`).all(), 'verdict_acts') ?? [])
        (found[String(row.task_id)] ??= []).push(...judgedPRs(row).answers!.map(answer => ({ at: Number(row.taken), ...answer })));
      return found;
    } catch { return {}; /* An unavailable or older local store must not block the task list. */ }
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
  /** The stop whose verdict the user accepts by completing this task: it waits for that as Agent complete, or is only advice. */
  static reviewed(database: string, task: number, content: string): string | undefined {
    const row = LocalStore.judged(database, db => db.prepare(openVerdict(db) + ' AND v.task_id=?').all(task).find(row => waitsForReview(row, content) || advises(row, content)), 'verdict_acts');
    return row && String(row.run);
  }
  /** The stops of these tasks, given with their judged content, whose current verdict is only advice. */
  static advised(database: string, tasks: ReadonlyMap<number, string>): Map<number, string> {
    try {
      return new Map(LocalStore.judged(database, db => db.prepare(openVerdict(db) + ' AND v.task_id IN (SELECT value FROM json_each(?))').all(JSON.stringify([...tasks.keys()]))
        .flatMap((row): [number, string][] => advises(row, tasks.get(Number(row.task_id))) ? [[Number(row.task_id), String(row.run)]] : []), 'verdict_acts'));
    } catch { return new Map(); /* An unavailable or older local store must not block the task list. */ }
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
      const rows = db.prepare(`SELECT a.run,a.task_id,coalesce(a.done,v.at) AS done,v.reason,v.commits,v.model,v.thinking,v.at,r.file,${saved ? 'd.prs,d.checked' : 'NULL AS prs,NULL AS checked'},
        coalesce((SELECT MAX(done) FROM verdict_acts WHERE task_id=a.task_id AND done<coalesce(a.done,v.at)),0) AS earlier
        FROM verdict_acts a JOIN task_verdicts v ON v.run=a.run JOIN task_runs r ON r.id=a.run ${saved ? 'LEFT JOIN judge_done d ON d.run=a.run' : ''}
        WHERE ${waiting ? 'a.run IN (SELECT value FROM json_each(?))' : 'a.done=(SELECT MAX(done) FROM verdict_acts WHERE task_id=a.task_id)'}`).all(...waiting ? [JSON.stringify(waiting)] : []);
      return new Map(rows.map(row => {
        const all = verdicts.all(row.task_id, row.earlier, row.at), asked = all.filter(verdict => verdict.model !== null), { worthKnowing } = judgedPRs(row);
        return [Number(row.task_id), { run: String(row.run), at: Number(row.done), reason: String(row.reason), ...(worthKnowing && { worthKnowing }), model: row.model === null ? null : String(row.model),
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
  /** The session a run on this task was in, and the other task that session has open now. `pids`: the processes that have an open one, one with the task selected first. */
  private static freeSession(db: DatabaseSync, task: number, file: string): { state: FinishedTask['session']; session?: string; other?: number; pids?: number[] } {
    const saved = db.prepare('SELECT session FROM task_sessions WHERE file=? ORDER BY used DESC').get(file)?.session;
    if (saved === undefined) return { state: 'gone' };
    const live = db.prepare('SELECT * FROM task_sessions WHERE open>0 AND session=? ORDER BY open=1 DESC,used DESC').all(saved).filter(row => !dead(Number(row.pid), row.identity));
    const other = live.find(row => row.open === 1 && row.task_id !== task), session = String(saved);
    return other ? { state: 'busy', session, other: Number(other.task_id) } : live.length ? { state: 'open', session, pids: [...new Set(live.map(({ pid }) => Number(pid)))] } : { state: existsSync(file) ? 'closed' : 'gone', session };
  }
  /** What the judge left to the user and can be answered, of these tasks, given with their judged content. */
  static questions(database: string, started: ReadonlyMap<number, string>): Map<number, OpenQuestion> {
    try { return new Map(LocalStore.judged(database, db => db.prepare(openVerdict(db) + " AND v.verdict='needs_user' AND v.task_id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...started.keys()])).flatMap((row): [number, OpenQuestion][] => {
      const task = Number(row.task_id); if (plainContent(row.content) !== started.get(task)) return [];
      const { state, session } = LocalStore.freeSession(db, task, String(row.file));
      return [[task, { run: String(row.run), session: state, ...(state === 'closed' && { resume: session }), ...(LocalStore.textSent(database, task, Number(row.stopped)) && { sent: true }) }]];
    }), 'verdict_acts')); }
    catch { return new Map(); /* An unavailable or older local store must not block the task list. */ }
  }
  /** Where the user's changes to a task go that the judge completed last at the end of this run, and when that was. Without a time, it is still in progress: as Agent complete, or with a `question`, why the judge left it to the user when it was `asked`, about the task with that `content`. */
  static finishedSession(database: string, task: number, run: string): ReturnType<typeof LocalStore.freeSession> & { file: string; at?: number; question?: string; asked?: number; content?: string; sent?: boolean } | undefined {
    return LocalStore.judged(database, db => {
      const asked = db.prepare(openVerdict(db) + " AND v.run=? AND v.task_id=? AND v.verdict='needs_user'").get(run, task);
      if (asked) return { ...LocalStore.freeSession(db, task, String(asked.file)), file: String(asked.file), question: String(asked.reason), asked: Number(asked.at), content: plainContent(asked.content), sent: LocalStore.textSent(database, task, Number(asked.stopped)) };
      const row = db.prepare('SELECT r.file,a.done FROM verdict_acts a JOIN task_runs r ON r.id=a.run WHERE a.run=? AND a.done=(SELECT MAX(done) FROM verdict_acts WHERE task_id=?)').get(run, task) ??
        db.prepare(openVerdict(db) + ' AND v.run=? AND v.task_id=?').all(run, task).find(row => row.complete && !row.answered);
      return row && { ...LocalStore.freeSession(db, task, String(row.file)), file: String(row.file), ...(row.done !== undefined && { at: Number(row.done) }) };
    }, 'verdict_acts');
  }
  /** Leaves the user's text on a reopened task for its session, which takes it once it has the task again. `started`: that start of the task. `answer`: to what the judge left to the user.
   * Without a file, a new session gets the text another way, and it counts as taken. The result takes it all back, for a session that could not be opened. */
  static requestChanges(database: string, task: number, file: string | undefined, text: string, started: string, answer = false): () => void {
    const store = LocalStore.open(database, true)!, at = Date.now();
    let earlier: number | undefined, replaced: Record<string, unknown> | undefined;
    const undo = () => {
      const store = LocalStore.open(database);
      try {
        store?.write(() => {
          store.db.prepare('DELETE FROM requested_changes WHERE task_id=? AND file=? AND text=? AND (taken IS NULL OR taken=?)').run(task, file ?? '', text, at);
          if (replaced) store.db.prepare('INSERT OR IGNORE INTO requested_changes VALUES(?,?,?,?,?)').run(...['task_id', 'file', 'text', 'started', 'taken'].map(key => replaced![key] as string | number | null));
          if (earlier === undefined) store.db.prepare('DELETE FROM task_input WHERE task_id=? AND typed=? AND sent=?').run(task, at, at);
          else store.db.prepare('UPDATE task_input SET sent=? WHERE task_id=? AND sent=?').run(earlier, task, at);
        });
      } finally { store?.close(); }
    };
    try {
      store.write(() => {
        earlier = store.db.prepare('SELECT sent FROM task_input WHERE task_id=?').get(task)?.sent as number | undefined;
        replaced = store.db.prepare('SELECT * FROM requested_changes WHERE task_id=?').get(task);
        store.db.prepare('INSERT OR REPLACE INTO requested_changes VALUES(?,?,?,?,?)').run(task, file ?? '', text, (answer ? USER_ANSWER : '') + started, file === undefined ? at : null);
        // A message of the user, so the judge may send the agent back as often as before.
        store.db.prepare('INSERT INTO task_input VALUES(?,?,?) ON CONFLICT(task_id) DO UPDATE SET sent=excluded.sent').run(task, at, at);
      });
    } finally { store.close(); }
    return undo;
  }
  /** Texts left and not taken, or the last one of a `task` also if it was, of tasks still in progress since they were reopened for them. */
  private static waitingChanges(database: string, task?: number): { task: number; file: string; text: string; answer: boolean; taken: number | null }[] {
    const rows = LocalStore.judged(database, db => db.prepare(`SELECT * FROM requested_changes WHERE ${task === undefined ? 'taken IS NULL' : 'task_id=?'} ORDER BY started`).all(...task === undefined ? [] : [task]), 'requested_changes');
    if (!rows?.length) return [];
    const notes = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(database, { readOnly: true });
    try {
      const open = notes.prepare(`SELECT 1 FROM notes WHERE id=? AND state='in_progress' AND agent_status IS NULL AND ${LAST_START}=?`);
      return rows.flatMap(row => {
        const saved = String(row.started), answer = saved.startsWith(USER_ANSWER);
        return open.get(row.task_id!, answer ? saved.slice(USER_ANSWER.length) : saved) ? [{ task: Number(row.task_id), file: String(row.file), text: String(row.text), answer, taken: row.taken === null ? null : Number(row.taken) }] : [];
      });
    } finally { notes.close(); }
  }
  /** Text the user left for this session, with the task it is about: the one it has, if any. */
  static requestedChanges(database: string, file: string, selected?: number): { task: number; text: string; answer?: true } | undefined {
    const found = LocalStore.waitingChanges(database).find(row => row.file === file && (selected === undefined || row.task === selected));
    return found && { task: found.task, text: found.text, ...(found.answer && { answer: true }) };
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
  /** The tasks with such text, which another one would replace. */
  static untaken(database: string): number[] { try { return LocalStore.waitingChanges(database).map(row => row.task); } catch { return []; /* As for questions. */ } }
  /** Whether the user sent text for this task from the desktop after its agent `stopped`. It waits for its session, or that took it just now and the agent is about to go on. */
  static textSent(database: string, task: number, stopped: number): boolean {
    const [text] = LocalStore.waitingChanges(database, task);
    return !!text && (text.taken === null || text.taken >= stopped && Date.now() - text.taken <= TAKE_MS) && !!LocalStore.judged(database, db => db.prepare('SELECT 1 FROM task_input WHERE task_id=? AND sent>=?').get(task, stopped), 'task_input');
  }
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

  /** `again`: a pull request got another commit, or the verdict was not enough. An interrupted run is only judged again if the user asks. */
  static outdateVerdict(database: string, run: string, again = false) {
    const store = LocalStore.open(database);
    try { store?.write(() => store.db.prepare('UPDATE task_verdicts SET outdated=? WHERE run=?').run(again ? JUDGE_AGAIN : 1, run)); } finally { store?.close(); }
  }

  /** The latest verdict of every judged task. One that completed its task says nothing about it once it is started again. */
  static verdicts(database: string): Record<string, TaskVerdict & Pick<Verdict, 'worthKnowing'>> {
    try {
      return Object.fromEntries(LocalStore.judged(database, db => db.prepare(`SELECT v.*,${PASSED}${db.prepare("SELECT 1 FROM sqlite_master WHERE name='verdict_acts'").get() ? ' OR EXISTS (SELECT 1 FROM verdict_acts a WHERE a.run=v.run AND a.done IS NOT NULL)' : ''} AS passed
        FROM task_verdicts v JOIN task_runs r ON r.id=substr(v.run,1,instr(v.run||'/','/')-1) ORDER BY v.at`).all().map(row => { const { worthKnowing } = judgedPRs(row); return [String(row.task_id),
        { ...(worthKnowing && { worthKnowing }), verdict: row.verdict as Verdict['verdict'], reason: String(row.reason), model: row.model === null ? null : String(row.model), thinking: row.thinking === null ? null : String(row.thinking),
          usd: row.usd === null ? null : Number(row.usd), at: Number(row.at), outdated: !!row.outdated || !!row.passed }]; })) ?? []);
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
        outdated: row.now === null ? row.verdict !== null : !!row.outdated, commits: [], ...row.commits !== null && (({ commits, advice, untold, worthKnowing }) => ({ commits: advice || untold ? [] : Object.keys(commits), ...(worthKnowing && { worthKnowing }) }))(judgedPRs(row)), // Nothing follows from a merge after advice.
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

  /** When each agent that a Manager launched was. */
  static launches(database: string): { task: number; started: number }[] {
    const path = LocalStore.path(database, false);
    if (!path) return [];
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
    try { return db.prepare('SELECT task_id,started FROM executions').all().map(row => ({ task: Number(row.task_id), started: Number(row.started) })); }
    finally { db.close(); }
  }

  /** The sessions a running Pi has open, the runs on ordinary tasks in each session since then, and the task of each session a Manager launched. */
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

  // A task's settled runs, marking those since its last summary and those cut off by a crash, and the texts a summary may have left on the task. `keep` is one to return also if it saved nothing before that or its file is gone, and marked also if the user interrupted it.
  static settledRuns(database: string, task: number, keep?: string) {
    const store = LocalStore.open(database);
    try {
      const last = store?.db.prepare('SELECT finished,report,previous FROM task_summaries WHERE task_id=?').get(task);
      const rows = store?.db.prepare('SELECT * FROM task_runs WHERE task_id=?').all(task) ?? [];
      return { reports: [last?.report, last?.previous], runs: rows.flatMap(row => {
        // Its file may be missing, which hides nothing new.
        const end = LocalStore.runEnd(database, store!.db, row), finished = end === undefined && row.id === keep ? Number(row.started) : end;
        return finished == null ? [] : [{ file: String(row.file), started: Number(row.started), finished,
          fresh: end !== undefined && finished > Number(last?.finished ?? 0), interrupted: row.finished === null || row.pid === INTERRUPTED || row.id === keep && !store!.db.prepare('SELECT 1 FROM task_stops WHERE run=?').get(keep) }];
      }) };
    } finally { store?.close(); }
  }
  // Noted before the task gets the summary, so an interrupted save is not mistaken for an agent's own report.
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
  /** Tasks held by a running Pi now, with how many hold them. */
  static openTasks(database: string, tasks: number[]): Map<number, number> {
    if (!tasks.length) return new Map();
    try {
      const path = LocalStore.path(database, false);
      if (!path) return new Map();
      const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path, { readOnly: true });
      try {
        const read = db.prepare('SELECT pid,identity FROM task_sessions WHERE task_id=? AND open=1');
        return new Map(tasks.map((id): [number, number] => [id, read.all(id).filter(row => !dead(Number(row.pid), row.identity)).length]).filter(([, count]) => count));
      } finally { db.close(); }
    } catch { return new Map(); /* As for lostSessions. */ }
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
    // Never hold up manual input behind another writer.
    if (immediate) this.db.exec('PRAGMA busy_timeout=0');
    try { this.db.exec('BEGIN IMMEDIATE'); }
    finally { if (immediate) this.db.exec(`PRAGMA busy_timeout=${BUSY_MS}`); }
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}
