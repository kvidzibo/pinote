import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, lstatSync, openSync, closeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { parseFooterConfig, readConfigDocument } from './footer-config.ts';
import { discoverFieldWatchers, TASK_EVENTS, type FieldWatcher } from './field-watchers.ts';
import { watcherPullRequests, reviewLinks } from './pull-requests.js';
import { FAILURE_CAUSES, recheckSeconds } from './pr-batch.js';
import { notesVersion, RECHECK_MS } from './notes-version.ts';
import { LocalStore, TAKE_MS } from './extension/local-store.ts';
import { ACTIVE, AlertQueue, AUTO_ATTEMPTS, type AlertConflict, type AlertModel, type AlertOutcome, type OwnAlert } from './alert-queue.ts';
import { prRepository, prsOverlap, type ComparedPR } from './pr-overlap.ts';
import { getStateDir } from './config-path.js';
import { describeFailure } from './failure-cause.ts';
import { fieldText, type FieldValue } from './field-values.ts';

const exec = promisify(execFile);
const integer = z.number().int().nonnegative().safe();
const field = z.string().min(1).max(128);
// A list arrives joined by newlines: up to the 32 KiB a task's fields may hold.
const value = z.string().max(32768).nullable();
const Event = z.object({ id: integer, taskId: integer.positive(), field,
  event: z.enum(['added', 'changed', 'removed']), value, previousValue: value }).strict();
const Batch = z.object({ cursor: integer, events: z.array(Event).max(3200) }).strict();
const TaskEventSchema = z.object({ id: integer, taskId: integer.positive(), event: z.enum(TASK_EVENTS), fields: z.record(z.string(), z.string()) }).strict();
const TaskBatch = z.object({ cursor: integer, events: z.array(TaskEventSchema).max(1000) }).strict();
const sha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/).optional();
const digest = z.string().regex(/^[0-9a-f]{64}$/).optional();
const observation = z.object({
  head: sha, merge: sha, base: sha, target: z.string().max(256).optional(), draft: z.boolean().optional(),
  mergeable: z.enum(['yes', 'no', 'unknown']).optional(), checks: digest, failures: digest,
  pending: integer.optional(), failed: integer.optional(), passed: integer.optional(),
  requests: digest, comments: digest, reviews: digest, inline: digest, hasFeedback: z.boolean().optional(),
  decision: z.enum(['none', 'approved', 'changes_requested', 'review_required']).optional(),
}).strict();
const SingleFieldResult = z.object({
  observation: observation.optional(),
  // Bundled PR watchers only: logged, then removed before the result is saved.
  cause: z.enum(FAILURE_CAUSES).optional(),
  state: z.string().min(1).max(64).optional(), summary: z.string().max(1000).optional(),
  diff: z.object({ additions: integer, deletions: integer }).strict().optional(),
  display: z.object({ strikethrough: z.boolean().optional(), color: z.enum(['accent', 'muted', 'text', 'warning', 'error', 'success']).optional() }).strict().optional(),
  notification: z.object({ key: z.string().min(1).max(256), message: z.string().min(1).max(1000) }).strict().optional(),
  recheckAfterSeconds: z.number().int().min(10).max(86400).nullable().optional(),
}).strict();
const resultItems = z.array(SingleFieldResult.extend({ url: z.string().url().max(2048) }).strict());
export const FieldResult = SingleFieldResult.extend({ items: resultItems.max(64).optional() }).strict();
const PRFieldResult = FieldResult.extend({ items: resultItems.max(256).optional() });
export type FieldResult = z.infer<typeof FieldResult>;
type FieldEvent = z.infer<typeof Event>;
type Job = { watcherId: string; managerLaunch?: string; githubHost?: string; fullPRs?: boolean; event: FieldEvent; result?: FieldResult; due: number | null; attempts: number; /** Consecutive failed checks, including failed items. */ failures?: number; checkedAt?: string; begunAt?: number; stale?: boolean };
/** `field` is `task:<event>` for a task event and `app:startup` (without a task) for the startup event; neither is retried. */
export type WatcherFailureLog = { watcher: string; watcherId: string; taskId: number | null; field: string; reason: string; causes?: string[]; lastSuccess: string | null; retryAt: string | null };
/** The scheduler itself failed, rather than one check. `error` comes from describeFailure. */
export type SchedulerFailureLog = { operation: 'step' | 'task event intake' | 'watcher run'; watcher?: string; watcherId?: string; error: string };
class FieldHandlerFailure extends Error {}
class NoteCommandFailure extends Error {}
export type FieldStatus = { watcherId: string; field: string; value: string; result: FieldResult; checkedAt?: string; /** When that check began: what changed later may be missing from its result. */ begunAt?: number; stale: boolean };
export type FieldNotice = { id: string; taskId: number; field: string; message: string; receiptIds?: string[] };
// Watchers see a list in its text form, as the CLI's field events report it.
type Task = { id: number; worker_launch_id?: string; waiting_for_prs?: boolean; state: string; updated_at: string; agent_notes: Record<string, FieldValue> };
export type PublishReview = (params: { database: string; id: number; revision: string; merged: string[] }) => Promise<void>;
const noteText = (task: Pick<Task, 'agent_notes'>, field: string): string | undefined => Object.hasOwn(task.agent_notes, field) ? fieldText(task.agent_notes[field]) : undefined;
type PRResult = FieldResult | NonNullable<FieldResult['items']>[number];
/** The newest usable watcher observation of one PR, else the newest recorded one. */
export function prObservation(fieldStatuses: readonly FieldStatus[], url: string, usable = (result: PRResult) => result.state !== 'error'): { status?: FieldStatus; result?: PRResult } {
  const candidates = ['PRs', 'PR'].flatMap((name) => fieldStatuses.filter((item) => item.field === name))
    .filter((item) => watcherPullRequests(item.value).some((entry) => entry.url === url))
    .sort((a, b) => (b.checkedAt ?? '').localeCompare(a.checkedAt ?? ''));
  const observation = (status: FieldStatus) => status.result.items
    ? status.result.items.find((item) => item.url === url)
    : watcherPullRequests(status.value).length === 1 ? status.result : undefined;
  const status = candidates.find((item) => !item.stale && observation(item) && usable(observation(item)!)) ?? candidates[0];
  return { status, result: status && observation(status) };
}
/** What a pending PR waits for other than its checks, from the summary of a bundled watcher. */
const PR_WAIT = /^PR #\d+ (?:is a )?(draft|checking mergeability)(?: \(head \w+\))?$/;
const PR_COLORS = { merged: 'accent', closed: 'muted', error: 'muted', pending: 'warning', failed: 'error', conflict: 'error', passing: 'success' } as const;
/** Display data only; don't expose watcher results or show counts for unavailable checks. */
export function prDisplay(fieldStatuses: readonly FieldStatus[], url: string) {
  const { status, result } = prObservation(fieldStatuses, url);
  const state = status?.stale ? 'stale' : result?.state;
  const color = status?.stale ? 'muted' : state && Object.hasOwn(PR_COLORS, state)
    ? PR_COLORS[state as keyof typeof PR_COLORS] : result?.display?.color ?? 'muted';
  const diff = !status?.stale && state !== 'error' ? result?.diff : undefined;
  return { color, ...(state !== undefined ? { state } : {}), ...(diff ? { diff: { additions: diff.additions, deletions: diff.deletions } } : {}) };
}

type Row = { job: string };
// Jobs saved by older versions count only failed invocations.
const failedChecks = (job: Job) => job.failures ?? job.attempts;
/** Removes the failure causes from a result, so that they are only logged. */
function takeCauses(result: FieldResult): { causes?: string[] } {
  const causes = new Set<string>();
  for (const item of [result, ...result.items ?? []]) {
    if (item.state === 'error' && item.cause) causes.add(item.cause);
    delete item.cause;
  }
  return causes.size ? { causes: [...causes].sort() } : {};
}
type PRNoticeRow = { url: string; notification_key: string; id: string; message: string };
// By name, not install location: the desktop's bundled copy and a package checkout are the same watcher.
const builtinPR = (watcher: FieldWatcher) => ['GitHub PR', 'Forgejo PR'].includes(watcher.name);
// The shipped scripts ignore removals. A customized copy keeps its name but may act on them.
const ignoresRemovals = (watcher: FieldWatcher) => watcher.bundled && builtinPR(watcher);
const unboundGitHub = (watcher: FieldWatcher, job: Job) => watcher.name === 'GitHub PR'
  && job.githubHost !== 'github.com' && (job.event.field === 'PR' || job.event.field === 'PRs');
function prResults(watcher: FieldWatcher, field: string, value: string, result: FieldResult): FieldResult['items'] {
  if ((field === 'PRs' || field === 'PR' && builtinPR(watcher)) && result.items) {
    const urls = new Set(watcherPullRequests(value).map((item) => item.url));
    return result.items.filter((item) => urls.has(item.url));
  }
  if (field === 'PR' && builtinPR(watcher) && !result.items) {
    const urls = watcherPullRequests(value);
    if (urls.length === 1) return [{ url: urls[0].url, ...result }];
  }
}
// Released GitHub keys preserved owner/repository casing; GitHub treats it as insignificant.
const prKey = (watcher: FieldWatcher, key: string) => watcher.name === 'GitHub PR'
  ? key.replace(/^pr:([^:]+):/, (_, repository: string) => `pr:${repository.toLowerCase()}:`) : key;
/** PR and PRs may refer to the same URL: a newer observation supersedes an older one. */
const allMerged = (links: readonly string[], observations: readonly { items: NonNullable<FieldResult['items']> }[]) => {
  const states = new Map(observations.flatMap(({ items }) => items.map((item) => [item.url, item.state] as const)));
  return links.every((url) => states.get(url) === 'merged');
};
const prMessage = (url: string, message: string) => `PR #${url.split('/').at(-1)} ${url}: ${message}`;
/** Saved results depend on these settings: changing them checks the watcher's fields afresh. */
const settings = (watcher: FieldWatcher) => JSON.stringify([watcher.fieldEvents, watcher.fields, watcher.params]);
/** A task watcher's enablement with its current settings; each starts at the history tail read once it appears. */
const subscription = (watcher: FieldWatcher) => JSON.stringify([watcher.id, watcher.taskEvents, settings(watcher)]);
/** What an invocation in flight depends on: it is cancelled when that changes. Other settings apply to the next one. */
const startupInput = (watcher: FieldWatcher) => JSON.stringify([watcher.path, watcher.params]);
const taskInput = (watcher: FieldWatcher) => JSON.stringify([watcher.path, subscription(watcher)]);
const checkInput = (watcher: FieldWatcher) => JSON.stringify([watcher.path, settings(watcher)]);
/** Time between SIGTERM and SIGKILL for a stopped watcher's process group. */
const KILL_GRACE_MS = 3000;
/** Watchers invoked at once; each watcher runs one invocation at a time. */
const CONCURRENCY = 4;
type Run = { input: (watcher: FieldWatcher) => string; key: string; controller: AbortController; promise: Promise<void> };
type TaskEvent = { id: number; taskId: number; event: typeof TASK_EVENTS[number]; fields: Record<string, string> };
const wantsTask = (watcher: FieldWatcher, event: TaskEvent) => watcher.taskEvents.includes(event.event)
  && (!watcher.fields.length || watcher.fields.some((name) => Object.hasOwn(event.fields, name)));

/** One bounded invocation, no shell. Kill the process group on cancellation/overflow. */
export function runFieldHandler(handler: string, input: unknown, signal: AbortSignal, timeoutMs = 30_000, env = process.env, prWatcher = false): Promise<FieldResult> {
  signal.throwIfAborted();
  const limitKiB = prWatcher ? 512 : 64;
  return new Promise((resolve, reject) => {
    const child = spawn(handler, [], { cwd: dirname(handler), env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    let output = '', bytes = 0, failure: string | undefined;
    const group = process.platform !== 'win32';
    const send = (name: NodeJS.Signals) => {
      try { if (group && child.pid) process.kill(-child.pid, name); else child.kill(name); } catch { /* Already exited. */ }
    };
    const alive = () => { try { return group && !!child.pid && process.kill(-child.pid, 0); } catch { return false; } };
    // SIGTERM lets the script stop the processes it started; the group is killed after a grace period,
    // within the desktop's 5-second shutdown allowance.
    let escalation: ReturnType<typeof setTimeout> | undefined, killed: number | undefined;
    const kill = (reason = 'Watcher cancelled') => {
      if (failure) return;
      failure = reason;
      send('SIGTERM');
      escalation = setTimeout(() => { killed = performance.now(); if (alive()) send('SIGKILL'); }, KILL_GRACE_MS);
    };
    const timer = setTimeout(() => kill('Watcher timed out'), timeoutMs);
    const abort = () => kill();
    signal.addEventListener('abort', abort, { once: true });
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
    child.stdout.setEncoding('utf8');
    const exceedsLimit = (size: number) => {
      bytes += size;
      if (bytes <= limitKiB * 1024) return false;
      kill(`Watcher output exceeded ${limitKiB} KiB`);
      return true;
    };
    child.stdout.on('data', (chunk: string) => { if (!exceedsLimit(Buffer.byteLength(chunk))) output += chunk; });
    child.stderr.on('data', (chunk: Buffer) => exceedsLimit(chunk.length));
    child.stdin.on('error', () => kill('Watcher input could not be delivered'));
    child.on('error', (error: NodeJS.ErrnoException) => {
      cleanup();
      reject(new FieldHandlerFailure(error.code === 'ENOENT' ? 'Watcher executable or interpreter not found; check PATH' :
        error.code === 'EACCES' ? 'Watcher execution denied; check permissions' : 'Watcher could not be started'));
    });
    child.on('close', async (code) => {
      cleanup();
      // A stopped invocation ends with its process group, so the next one cannot overlap it. After the
      // SIGKILL, members still listed are zombies awaiting another parent's reaping: stop waiting.
      // Signals go only to a group just seen to exist, which a reused ID would need a PID wraparound to fake.
      while (failure && alive() && (killed === undefined || performance.now() - killed < 250)) await new Promise((resolve) => setTimeout(resolve, 50));
      clearTimeout(escalation);
      if (failure || code !== 0 || signal.aborted) return reject(new FieldHandlerFailure(failure ??
        (code === 127 ? 'Watcher exited with code 127; check interpreter and PATH' : 'Watcher exited unsuccessfully')));
      try { resolve((prWatcher ? PRFieldResult : FieldResult).parse(JSON.parse(output))); } catch { reject(new FieldHandlerFailure('Invalid watcher JSON or result schema')); }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

// Renewing only in the second half saves disk writes, which block the desktop's main process.
const LEASE_MS = 90_000, RENEW_MS = LEASE_MS / 2;
/** Whether a lease owner's process is gone. False when unknown: older versions saved no process ID. */
function exited(owner: string | null): boolean {
  const pid = Number(/^(\d+):/.exec(owner ?? '')?.[1]);
  if (!pid) return false;
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}
/** Durable watcher state. start() runs the scheduler; a SQLite lease fences competing processes.
 * Without start() this is a reader of the results another process saves. */
export type FieldAlert = { taskId: number; ids: string[]; messages: string[]; waiting: boolean; released: boolean;
  session?: { state: 'queued' | 'working' | 'needs_you' | 'unsolved' | 'own'; position?: number; note?: string; why?: 'own' | 'limit';
    /** For 'own', until it takes them: when they were left for it last, and whether the user did. */ since?: number; asked?: boolean }; returned?: 'closed' | 'missing' | 'removed' | 'earlier';
  /** Numbers of the PRs whose merge its conflicts wait for. */ waitsFor?: string[] };
/** 'auto': the setting sends it; 'all': the user sent all. Both hold overlapping conflicts back. */
export type SendMode = 'auto' | 'all';
/** `due`: from dueConflicts. The user may have decided otherwise about them since. `own`: to the task's own agent instead. `tries`: how often a task may be sent in a day without the user. */
export type SendOptions = { due?: boolean; own?: boolean; tries?: number };
type OpenPR = ComparedPR & { taskId: number; id: string; state?: string };
const prNumber = (url: string) => url.split('/').at(-1)!;
export type SessionJob = AlertModel & { taskId: number; messages: string[]; folder?: string };
const FIX_CHECK_MS = 45_000;
const alertMessages = (notices: readonly { message: string }[]) => [...new Set(notices.map(({ message }) => message.replace(/^(PR #\d+) \S+: (?:PR )?/, '$1 ')))];
export class FieldAutomation {
  private db: DatabaseSync;
  private owner = `${process.pid}:${randomUUID()}`;
  private lifetime = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private work?: Promise<void>;
  private configuration: () => { watchers: FieldWatcher[] };
  private enabled: FieldWatcher[] = [];
  private signature = '';
  private stored?: string;
  private generation = 0;
  private running = new Map<string, Run>();
  private poll?: ReturnType<typeof setInterval>;
  // In memory: cooldowns count from this process's own invocations.
  private started = new Map<string, number>();
  // The scan for free slots resumes after the watcher admitted last.
  private admitted?: string;
  // Watchers selected for the startup event when the scheduler started.
  private startup?: Set<string>;
  private ticking = false;
  private notes: ReturnType<typeof notesVersion>;
  private drained?: string;
  private drainDue = 0;
  // In memory only: task events run once, for changes made while this scheduler is running.
  // Each subscription reads history from its own position: a full queue (a watcher cooling down) delays only itself.
  private taskCursors = new Map<string, number>();
  // Subscriptions whose full queue stopped their reads: intake resumes once there is room.
  private taskBacklog = new Set<string>();
  private taskQueue: { subscription: string; event: TaskEvent }[] = [];
  // Watchers whose last invocation was a task event: field work goes next, so neither backlog starves the other.
  private taskTurn = new Set<string>();
  private noteCommand: string;
  private publishReview?: PublishReview;
  private reviewsDirty = false;
  /** Has every Pi session read its task again. */
  readonly changed: () => void;
  private log: (failure: WatcherFailureLog | SchedulerFailureLog) => void;
  readonly path: string;
  /** Touched by the scheduler's host whenever saved results change; lease renewals do not count. */
  readonly changes: string;
  /** 'wal', unless another process was using the database when it was first converted. */
  readonly journal: string;
  readonly queue: AlertQueue;
  private decided: (line: string) => void = () => {};
  // In memory: a restart compares again. Undefined: Git could not tell, and is asked again later.
  private overlaps = new Map<string, { overlap?: boolean; why?: string; at: number }>();
  private constructor(db: DatabaseSync, path: string, notes: ReturnType<typeof notesVersion>, configuration: FieldAutomation['configuration'], noteCommand: string, changed: () => void, log: (failure: WatcherFailureLog | SchedulerFailureLog) => void) {
    this.notes = notes;
    this.db = db; this.queue = new AlertQueue(db); this.path = path; this.changes = join(dirname(path), 'changed'); this.configuration = configuration; this.noteCommand = noteCommand; this.changed = changed; this.log = log;
    db.exec('PRAGMA busy_timeout=5000');
    // Converting needs the database to itself. The old journal works too: a later open tries again.
    try { db.exec('PRAGMA journal_mode=WAL'); } catch (error) { if ((error as { errcode?: number }).errcode !== 5) throw error; }
    this.journal = String(db.prepare('PRAGMA journal_mode').get()!.journal_mode);
    // Safe only with WAL. A power cut may lose the last writes: their checks run again.
    if (this.journal === 'wal') db.exec('PRAGMA synchronous=NORMAL');
    db.exec('BEGIN IMMEDIATE');
    try {
      const migrate = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fw_pr_notices'").get();
      const adopt = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fw_alert_conflicts'").get();
      db.exec(`
      CREATE TABLE IF NOT EXISTS fw_scheduler (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS fw_watchers (id TEXT PRIMARY KEY, path TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, config TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS fw_jobs (watcher_id TEXT NOT NULL, task_id INTEGER NOT NULL, field TEXT NOT NULL, job TEXT NOT NULL, PRIMARY KEY(watcher_id,task_id,field));
      CREATE TABLE IF NOT EXISTS fw_notices (watcher_id TEXT NOT NULL, task_id INTEGER NOT NULL, field TEXT NOT NULL, id TEXT NOT NULL, message TEXT NOT NULL, PRIMARY KEY(watcher_id,task_id,field));
      CREATE TABLE IF NOT EXISTS fw_pr_notices (watcher_id TEXT NOT NULL, task_id INTEGER NOT NULL, url TEXT NOT NULL, notification_key TEXT NOT NULL, id TEXT NOT NULL, message TEXT NOT NULL, PRIMARY KEY(watcher_id,task_id,url));
      CREATE TABLE IF NOT EXISTS fw_releases (task_id INTEGER NOT NULL, id TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(task_id,id));
      INSERT OR IGNORE INTO fw_scheduler(id) VALUES (1);${AlertQueue.schema}`);
      if (!db.prepare("SELECT 1 FROM pragma_table_info('fw_watchers') WHERE name='config'").get()) db.exec("ALTER TABLE fw_watchers ADD COLUMN config TEXT NOT NULL DEFAULT ''");
      if (!db.prepare("SELECT 1 FROM pragma_table_info('fw_alert_jobs') WHERE name='why'").get()) db.exec('ALTER TABLE fw_alert_jobs ADD COLUMN why TEXT');
      if (adopt) this.queue.adoptConflicts();
      if (migrate) {
        const builtins = new Map(configuration().watchers.filter(builtinPR).map((watcher) => [watcher.id, watcher]));
        for (const row of db.prepare("SELECT job FROM fw_jobs WHERE field='PR'").all() as Row[]) {
          const job = JSON.parse(row.job) as Job, notification = job.result?.notification;
          const urls = watcherPullRequests(job.event.value ?? undefined);
          const receipt = db.prepare("SELECT id FROM fw_notices WHERE watcher_id=? AND task_id=? AND field='PR'")
            .get(job.watcherId, job.event.taskId) as { id: string } | undefined;
          const watcher = builtins.get(job.watcherId);
          if (watcher && !job.result?.items && notification && urls.length === 1 && receipt) {
            db.prepare('INSERT OR IGNORE INTO fw_pr_notices(watcher_id,task_id,url,notification_key,id,message) VALUES (?,?,?,?,?,?)')
              .run(job.watcherId, job.event.taskId, urls[0].url, prKey(watcher, notification.key), receipt.id, notification.message);
          }
        }
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  get database(): string { return this.notes.database; }
  static async open(options: { publishReview?: PublishReview; watchers?: () => FieldWatcher[]; path?: string; noteCommand?: string; changed?: () => void; log?: (failure: WatcherFailureLog | SchedulerFailureLog) => void; decided?: (line: string) => void } = {}): Promise<FieldAutomation> {
    const notes = notesVersion();
    const namespace = createHash('sha256').update(notes.database).digest('hex').slice(0, 16);
    const path = options.path ?? join(getStateDir(), 'field-events', namespace, 'state.db');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const directory = lstatSync(dirname(path));
    if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077)) throw new Error('Unsafe field automation directory');
    try { closeSync(openSync(path, 'wx', 0o600)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error('Unsafe field automation database');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path);
    const configuration = () => {
      if (options.watchers) return { watchers: options.watchers() };
      const { value } = readConfigDocument();
      parseFooterConfig(value); // Invalid field settings stop automation.
      return { watchers: discoverFieldWatchers(value) };
    };
    try {
      const automation = new FieldAutomation(db, path, notes, configuration, options.noteCommand ?? process.env.PINOTE_NOTE_COMMAND ?? 'note', options.changed ?? (() => {}), options.log ?? (() => {}));
      automation.publishReview = options.publishReview;
      if (options.decided) automation.decided = options.decided;
      return automation;
    }
    catch (error) { db.close(); throw error; }
  }
  private async note(args: string[]): Promise<unknown> {
    let stdout: string;
    try {
      ({ stdout } = await exec(this.noteCommand, ['--no-notify', ...args], {
        env: { ...process.env, PINOTE_WATCHER_DATABASE: this.notes.database },
        signal: this.lifetime.signal, timeout: 10_000, maxBuffer: 8 * 1024 * 1024,
      }));
    } catch (error) {
      // exec's own stack holds only Node's frames; this one shows which read failed. Keeps its code and output.
      throw Object.assign(new NoteCommandFailure('Note command failed'), error);
    }
    return JSON.parse(stdout);
  }
  private leased(): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM fw_scheduler WHERE id=1 AND owner=? AND lease_until>?').get(this.owner, Date.now()));
  }
  /** Whether this process still holds the lease, extending it when it is close to expiry. */
  private renew(): boolean {
    const now = Date.now();
    const row = this.db.prepare('SELECT lease_until FROM fw_scheduler WHERE id=1 AND owner=? AND lease_until>?').get(this.owner, now) as { lease_until: number } | undefined;
    if (!row) return false;
    const left = row.lease_until - now;
    // More than a whole lease left: the clock was set back.
    if (left > RENEW_MS && left <= LEASE_MS) return true;
    return Boolean(this.db.prepare('UPDATE fw_scheduler SET lease_until=? WHERE id=1 AND owner=? AND lease_until>?').run(now + LEASE_MS, this.owner, now).changes);
  }
  /** Take or keep the lease. Another process's lease must have ended, or that process must have crashed:
   * waiting for expiry would miss task events, which are read only from the takeover on. */
  private acquire(): boolean {
    if (this.renew()) return true;
    const now = Date.now();
    const held = this.db.prepare('SELECT owner, lease_until FROM fw_scheduler WHERE id=1').get() as { owner: string | null; lease_until: number };
    // More than a whole lease left: the clock was set back.
    if (held.lease_until > now && held.lease_until <= now + LEASE_MS && !exited(held.owner)) return false;
    return Boolean(this.db.prepare('UPDATE fw_scheduler SET owner=?, lease_until=? WHERE id=1 AND owner IS ? AND lease_until=?')
      .run(this.owner, now + LEASE_MS, held.owner, held.lease_until).changes);
  }
  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.leased()) throw new Error('Field scheduler lease expired');
      const result = work(); this.db.exec('COMMIT'); return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private release(): void {
    this.db.prepare('UPDATE fw_scheduler SET lease_until=0 WHERE id=1 AND owner=?').run(this.owner);
  }
  /** Readers only filter by their enabled watchers. Saved state is cleaned up by the
   * scheduler alone (durable): a reader with another configuration must not erase it. */
  private reconcile(durable = false): void {
    // A new CLI process resolves the profile again. Never use its cursor or
    // results with this cache if a symlink changed while the desktop was open.
    this.notes.assertProfile();
    const { watchers } = this.configuration();
    const enabled = watchers.filter((watcher) => watcher.enabled && !watcher.problem);
    if (enabled.length > 32 || new Set(enabled.map((w) => w.id)).size !== enabled.length) throw new Error('Invalid enabled watchers');
    const signature = JSON.stringify(enabled.map((w) => [w.id, w.path, w.appEvents, w.taskEvents, settings(w), w.timeoutSeconds, w.cooldownSeconds, w.coalesceTaskEvents]));
    if (signature !== this.signature) {
      this.generation++;
      for (const [id, run] of this.running) {
        const watcher = enabled.find((w) => w.id === id);
        if (!watcher || run.input(watcher) !== run.key) run.controller.abort();
      }
      this.enabled = enabled; this.signature = signature; this.changed();
      // A subscription that ended takes its queued events with it: enabling it again starts afresh.
      const current = new Map(enabled.filter((watcher) => watcher.taskEvents.length).map((watcher) => [subscription(watcher), watcher]));
      for (const key of this.taskCursors.keys()) if (!current.has(key)) { this.taskCursors.delete(key); this.taskBacklog.delete(key); }
      this.taskQueue = this.taskQueue.filter(({ subscription: key, event }) => {
        const watcher = current.get(key);
        return watcher && wantsTask(watcher, event);
      });
    }
    if (!durable || signature === this.stored) return;
    this.db.exec('BEGIN IMMEDIATE');
    // Only the lease owner cleans up: a former owner's settings must not erase the current scheduler's state.
    if (!this.leased()) { this.db.exec('ROLLBACK'); return; }
    try {
      for (const row of this.db.prepare('SELECT id,path,config FROM fw_watchers').all()) {
        const watcher = enabled.find((w) => w.id === row.id && w.path === row.path);
        // Rows saved before watcher settings existed keep their results.
        if (watcher && row.config === '') this.db.prepare('UPDATE fw_watchers SET config=? WHERE id=?').run(settings(watcher), row.id);
        else if (!watcher || row.config !== settings(watcher)) {
          this.db.prepare('DELETE FROM fw_jobs WHERE watcher_id=?').run(row.id);
          this.db.prepare('DELETE FROM fw_notices WHERE watcher_id=?').run(row.id);
          this.db.prepare('DELETE FROM fw_pr_notices WHERE watcher_id=?').run(row.id);
          this.db.prepare('DELETE FROM fw_watchers WHERE id=?').run(row.id);
        }
      }
      for (const watcher of enabled) {
        this.db.prepare('INSERT OR IGNORE INTO fw_watchers(id,path,config) VALUES (?,?,?)').run(watcher.id, watcher.path, settings(watcher));
        // Removals queued by older versions: each would hold up live checks for a cooldown.
        if (ignoresRemovals(watcher)) this.db.prepare("DELETE FROM fw_jobs WHERE watcher_id=? AND json_extract(job,'$.event.event')='removed'").run(watcher.id);
        // Older gh lookups could follow GH_HOST. Start fresh, including
        // terminal results and multi-observation checks for an open PR.
        if (!builtinPR(watcher)) continue;
        for (const row of this.db.prepare(`SELECT job FROM fw_jobs WHERE watcher_id=? AND field IN ('PR','PRs')
          AND (json_extract(job,'$.fullPRs') IS NULL OR (? AND json_extract(job,'$.githubHost') IS NOT 'github.com'))`)
          .all(watcher.id, Number(watcher.name === 'GitHub PR')) as Row[]) {
          const job = JSON.parse(row.job) as Job;
          if (!job.result) continue;
          const { event } = job;
          if (unboundGitHub(watcher, job)) this.save({ watcherId: watcher.id, event, attempts: 0, due: Date.now() });
          // Older terminal results can omit the tail of a list or ignore a legacy link.
          else if (job.due === null && (event.field === 'PR'
            ? !job.result.state || event.value?.includes('\n')
            : watcherPullRequests(event.value ?? undefined).length > 64)) this.save({ ...job, due: Date.now() });
        }
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    this.stored = signature; this.drained = undefined; this.changed();
  }
  private save(job: Job): void {
    if (job.event.field === 'PRs' || job.event.field === 'PR') this.reviewsDirty = true;
    this.db.prepare('INSERT INTO fw_jobs(watcher_id,task_id,field,job) VALUES (?,?,?,?) ON CONFLICT(watcher_id,task_id,field) DO UPDATE SET job=excluded.job')
      .run(job.watcherId, job.event.taskId, job.event.field, JSON.stringify(job));
  }
  private clear(watcherId: string, taskId: number, name: string): void {
    this.db.prepare('DELETE FROM fw_jobs WHERE watcher_id=? AND task_id=? AND field=?').run(watcherId, taskId, name);
    this.db.prepare('DELETE FROM fw_notices WHERE watcher_id=? AND task_id=? AND field=?').run(watcherId, taskId, name);
  }
  /** Keep identity per PR, never per changing batch. Error items preserve identity without becoming actionable. */
  private recordPRNotices(watcher: FieldWatcher, job: Job, task: Task, result: FieldResult): boolean {
    const items = prResults(watcher, job.event.field, job.event.value ?? '', result);
    if (!items) return false;
    for (const item of items) {
      if (item.state === 'error') continue;
      if (item.notification) {
        const key = prKey(watcher, item.notification.key);
        const existing = this.db.prepare('SELECT notification_key,id,message FROM fw_pr_notices WHERE watcher_id=? AND task_id=? AND url=?')
          .get(watcher.id, task.id, item.url) as { notification_key: string; id: string; message: string } | undefined;
        const id = existing?.notification_key === key ? existing.id : randomUUID();
        // Another problem, such as a conflict after failed checks, does not take over the age of the last one.
        if (existing && existing.message !== item.notification.message) this.db.prepare('DELETE FROM fw_pr_notices WHERE watcher_id=? AND task_id=? AND url=?').run(watcher.id, task.id, item.url);
        this.db.prepare(`INSERT INTO fw_pr_notices(rowid,watcher_id,task_id,url,notification_key,id,message)
          VALUES ((SELECT 1+MAX(COALESCE((SELECT MAX(rowid) FROM fw_pr_notices),0),COALESCE((SELECT MAX(since) FROM fw_alert_conflicts),0))),?,?,?,?,?,?) ON CONFLICT(watcher_id,task_id,url) DO UPDATE SET notification_key=excluded.notification_key,id=excluded.id,message=excluded.message`) // Never the age that a held conflict keeps.
          .run(watcher.id, task.id, item.url, key, id, item.notification.message);
      } else if (['passing', 'pending', 'merged', 'closed'].includes(item.state ?? '')) {
        this.db.prepare('DELETE FROM fw_pr_notices WHERE watcher_id=? AND task_id=? AND url=?').run(watcher.id, task.id, item.url);
      }
    }
    return true;
  }
  private prunePRNotices(watcherId: string, taskId: number): void {
    const rows = this.db.prepare("SELECT job FROM fw_jobs WHERE watcher_id=? AND task_id=? AND field IN ('PR','PRs')").all(watcherId, taskId) as Row[];
    const urls = rows.flatMap(({ job }) => watcherPullRequests((JSON.parse(job) as Job).event.value ?? undefined).map((item) => item.url));
    this.db.prepare('DELETE FROM fw_pr_notices WHERE watcher_id=? AND task_id=? AND url NOT IN (SELECT value FROM json_each(?))')
      .run(watcherId, taskId, JSON.stringify(urls));
  }
  /** The user disabled or removed this watcher in settings: forget its saved state now, so
   * enabling it again checks afresh even if no scheduler tick saw it disabled. */
  reset(watcherId: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of ['fw_jobs', 'fw_notices', 'fw_pr_notices']) this.db.prepare(`DELETE FROM ${table} WHERE watcher_id=?`).run(watcherId);
      this.db.prepare('DELETE FROM fw_watchers WHERE id=?').run(watcherId);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  /** Bring a task's scheduled PR checks forward; the scheduling process runs them. Checks stay at least the
   * shortest interval apart, as some states need two observations. Failed checks keep their retry delay, and
   * due or running ones and merged PRs stay as they are. */
  recheckPRs(taskId: number): void {
    this.reconcile();
    for (const watcher of this.enabled.filter(builtinPR)) {
      for (const { job: raw } of this.db.prepare("SELECT job FROM fw_jobs WHERE watcher_id=? AND task_id=? AND field IN ('PR','PRs')").all(watcher.id, taskId) as Row[]) {
        const job = JSON.parse(raw) as Job, now = Date.now();
        // A closed PR may have been opened again.
        const planned = job.due ?? ([job.result, ...job.result?.items ?? []].some((item) => item?.state === 'closed') ? Infinity : 0);
        if (planned <= now || !job.checkedAt || failedChecks(job)) continue;
        const due = Math.max(now, Date.parse(job.checkedAt) + 10_000);
        // Only the job just read: the scheduler may have replaced it meanwhile.
        if (due < planned) this.db.prepare('UPDATE fw_jobs SET job=? WHERE watcher_id=? AND task_id=? AND field=? AND job=?')
          .run(JSON.stringify({ ...job, due }), watcher.id, taskId, job.event.field, raw);
      }
    }
  }
  statuses(task: Pick<Task, 'id' | 'agent_notes'>): FieldStatus[] {
    this.reconcile();
    return this.savedStatuses(task);
  }
  private savedStatuses(task: Pick<Task, 'id' | 'agent_notes'>): FieldStatus[] {
    return this.enabled.flatMap((watcher) => (this.db.prepare('SELECT job FROM fw_jobs WHERE watcher_id=? AND task_id=?').all(watcher.id, task.id) as Row[]).flatMap(({ job: raw }) => {
      const job = JSON.parse(raw) as Job;
      if (unboundGitHub(watcher, job) || job.event.value === null || job.event.value !== noteText(task, job.event.field) || !job.result || Object.keys(job.result).length === 0) return [];
      return [{ watcherId: watcher.id, field: job.event.field, value: job.event.value, result: job.result, checkedAt: job.checkedAt, begunAt: job.begunAt, stale: job.stale ?? false }];
    }));
  }
  /** Current results of the bundled PR watchers, oldest first. */
  private prObservations(statuses: readonly FieldStatus[]) {
    return statuses.filter((status) => !status.stale).sort((a, b) => (a.checkedAt ?? '').localeCompare(b.checkedAt ?? '')).flatMap((status) => {
      const watcher = this.enabled.find((w) => w.id === status.watcherId);
      return watcher && builtinPR(watcher) ? [{ watcher, status, items: prResults(watcher, status.field, status.value, status.result) ?? [] }] : [];
    });
  }
  /** The state of every PR in these tasks' PR fields that was checked, by URL. Read every second for the task list, so
   * it looks at each saved result once. As in prObservation, the newest usable state wins over a later error. */
  prStates(tasks: readonly Pick<Task, 'id' | 'agent_notes'>[]): { id: number; states: Record<string, string> }[] {
    this.reconcile();
    return tasks.map((task) => {
      const states = new Map<string, string>(), usable = new Set<string>();
      const statuses = this.savedStatuses(task).filter(({ field }) => field === 'PRs' || field === 'PR').sort((a, b) => (a.checkedAt ?? '').localeCompare(b.checkedAt ?? ''));
      for (const { value, result, stale } of statuses) {
        const links = result.items ? [] : watcherPullRequests(value);
        for (const { url, state, summary } of result.items ?? (links.length === 1 ? [{ url: links[0].url, state: result.state, summary: result.summary }] : [])) {
          // Another watcher's summary of the field is no PR state.
          if (!state || !Object.hasOwn(PR_COLORS, state)) continue;
          if (!stale && state !== 'error') usable.add(url); else if (usable.has(url)) continue;
          states.set(url, stale ? 'stale' : state === 'pending' && PR_WAIT.exec(summary ?? '')?.[1] || state);
        }
      }
      return { id: task.id, states: Object.fromEntries(states) };
    });
  }
  /** Every linked PR as last checked, for the judge. Without a state, no watcher has a current result. `planned`: a check of it comes, unless they keep failing; `draft`: that alone keeps it pending. */
  linkedPRs(task: Pick<Task, 'id' | 'agent_notes'>): { url: string; state?: string; noChecks: boolean; head?: string; merge?: string; checks?: 'passed' | 'failed' | 'pending' | 'none'; begunAt: number; planned?: true; draft?: true }[] {
    const statuses = this.statuses(task), urls = [...new Set(['PRs', 'PR'].flatMap((name) => watcherPullRequests(noteText(task, name)).map(({ url }) => url)))];
    // Also a first check, which has no result yet.
    const planned = new Set(urls.length ? this.enabled.flatMap((watcher) => (this.db.prepare("SELECT job FROM fw_jobs WHERE watcher_id=? AND task_id=? AND field IN ('PR','PRs')").all(watcher.id, task.id) as Row[]).flatMap(({ job: raw }) => {
      const job = JSON.parse(raw) as Job;
      if (unboundGitHub(watcher, job) || job.due === null || failedChecks(job) >= 2 || job.event.value !== noteText(task, job.event.field)) return [];
      // A watcher checks only the PRs of its own hosts.
      const links = watcherPullRequests(job.event.value ?? undefined).map(({ url }) => url), { items, state } = job.result ?? {};
      return !job.checkedAt ? links : items ? items.map(({ url }) => url) : state && links.length === 1 ? links : [];
    })) : []);
    return urls.map((url) => {
      const { status, result } = prObservation(statuses, url), { head, merge, failed, pending, passed } = result?.observation ?? {};
      return { url, ...(status && !status.stale && { state: result?.state }), noChecks: !!result?.summary?.includes(' has no checks'),
        head, ...(merge && { merge }), ...(passed !== undefined && { checks: failed ? 'failed' : pending ? 'pending' : passed ? 'passed' : 'none' }), begunAt: status?.begunAt ?? 0,
        ...(planned.has(url) && { planned: true }), ...(result?.state === 'pending' && PR_WAIT.exec(result.summary ?? '')?.[1] === 'draft' && { draft: true }) };
    });
  }
  /** Whether the alert session reported a fix for this task that no check has confirmed or refuted yet. */
  fixUnchecked(taskId: number): boolean {
    const job = this.queue.job(taskId); if (job?.state !== 'fixed') return false;
    const task = this.notes.startedTasks().find(({ id }) => id === taskId), released = this.releases(taskId);
    // No check follows an alert that does not clear by itself: the report settled it.
    return !!task && this.openNotices(task, (id) => job.ids.includes(id) && released.get(id) !== true).length > 0;
  }
  /** Opt-in alert once every linked PR is merged. The ID names the set of links, so receipts keep it to one turn per set. */
  private mergeNotice(task: Task, statuses: readonly FieldStatus[]): FieldNotice | undefined {
    if (task.waiting_for_prs) return; // The merge releases the saved report for review instead.
    const observations = this.prObservations(statuses);
    if (!observations.some(({ watcher, items }) => watcher.params.wakeOnMerge === true && items.length)) return;
    const links = reviewLinks(task.agent_notes);
    if (!links?.length || !allMerged(links, observations)) return;
    // Receipts are UUIDs: version 8 is reserved for custom ones such as this hash.
    const id = createHash('sha256').update(JSON.stringify([task.id, ...links.sort()])).digest('hex')
      .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-8$3-8$4-$5');
    return { id, taskId: task.id,
      field: observations.at(-1)!.status.field, message: links.length === 1 ? 'The linked PR is merged' : `All ${links.length} linked PRs are merged` };
  }
  // Check the durable snapshot on startup too: every PR may have merged before
  // the manager submitted the report, with no further watcher runs scheduled.
  private async releaseReviews(valid: () => boolean): Promise<void> {
    if (!this.publishReview) return;
    this.reviewsDirty = false;
    for (const row of this.notes.pendingReviews()) {
      if (!valid()) return;
      const task = { id: row.id, agent_notes: JSON.parse(row.agent_notes) };
      const links = reviewLinks(task.agent_notes);
      if (!links) continue;
      const observations = this.prObservations(this.statuses(task));
      for (const { watcher, status, items } of observations) {
        // Closed PRs can reopen. Keep checking even without a managed launch.
        if (items.some(item => item.state === 'closed')) {
          const due = status.checkedAt ? Date.parse(status.checkedAt) + recheckSeconds(watcher) * 1000 : Date.now();
          this.db.prepare(`UPDATE fw_jobs SET job=json_set(job,'$.due',?)
            WHERE watcher_id=? AND task_id=? AND field=? AND json_extract(job,'$.due') IS NULL`)
            .run(due, watcher.id, task.id, status.field);
        }
      }
      if (allMerged(links, observations)) await this.publishReview({ database: this.notes.database, id: row.id, revision: row.updated_at, merged: links });
    }
  }
  /** Scheduler-wide health, separate from task results and worker alerts. A single failed check is only logged. */
  failures() {
    this.reconcile();
    return this.enabled.flatMap((watcher) => {
      const fields = [...new Set((this.db.prepare('SELECT job FROM fw_jobs WHERE watcher_id=?').all(watcher.id) as Row[])
        .map(({ job }) => JSON.parse(job) as Job).filter((job) => !unboundGitHub(watcher, job)
          && failedChecks(job) >= 2 && job.event.value !== null).map((job) => job.event.field))].sort();
      return fields.length ? [{ watcherId: watcher.id, name: watcher.name.slice(0, 256), fields: fields.slice(0, 8), moreFields: Math.max(0, fields.length - 8) }] : [];
    });
  }
  /** Alerts the user released to the agent. Any conversation showing the task may accept them. */
  notices(task: Task, receipts: readonly string[] = [], grouped = false): FieldNotice[] {
    this.reconcile();
    const released = this.releases(task.id), received = new Set(receipts);
    // A receipt also counts for alerts delivered before releases existed: they are not shown as new.
    if (receipts.length) for (const { id } of this.openNotices(task, (id) => received.has(id) && !released.get(id))) {
      this.db.prepare('INSERT INTO fw_releases(task_id,id,delivered) VALUES (?,?,1) ON CONFLICT(task_id,id) DO UPDATE SET delivered=1').run(task.id, id);
      released.set(id, true);
    }
    // Two agents must not work on the same files: the own agent gets its alerts once the session is done.
    if (this.queue.job(task.id)?.state === 'working') return [];
    return this.openNotices(task, (id) => released.get(id) === false && !received.has(id), grouped).slice(0, 64);
  }
  private releases(taskId: number): Map<string, boolean> {
    return new Map((this.db.prepare('SELECT id,delivered FROM fw_releases WHERE task_id=?').all(taskId) as { id: string; delivered: number }[])
      .map(({ id, delivered }) => [id, !!delivered]));
  }
  /** Started tasks with a current alert that no agent has received. 'waiting': the user released all of them; 'released': at least one.
   * 'session': the alert session has it, or the task's own agent ('own'). 'returned': it had it, and the user decides what happens next. */
  alerts(): FieldAlert[] {
    this.reconcile();
    if (this.notes.read() === undefined) return [];
    const checked = new Set((this.db.prepare('SELECT DISTINCT task_id FROM fw_jobs').all() as { task_id: number }[]).map((row) => row.task_id));
    const tasks = this.notes.startedTasks();
    this.queue.settle(); this.queue.tidy(new Set(tasks.map(({ id }) => id)));
    const jobs = new Map(this.queue.jobs().map((job) => [job.taskId, job])), shown: FieldAlert[] = [];
    const held = new Map(this.queue.conflicts().flatMap(({ id, waits }) => waits ? [[id, waits] as const] : []));
    for (const task of tasks.filter(({ id }) => checked.has(id) || jobs.has(id))) {
      const own = this.queue.own(task.id).length ? this.queue.transaction(() => this.ownAlerts(task)) : [];
      const released = this.releases(task.id); let job = jobs.get(task.id);
      let open = this.openNotices(task, (id) => released.get(id) !== true);
      const queued = [...jobs.values()].filter(({ state }) => state === 'queued');
      const position = (last: number) => queued.filter(({ seq }) => seq <= last).length;
      // Its session is still at it, or waits for an answer, though the PR recovered meanwhile.
      if (job && (job.state === 'working' || job.state === 'needs_you')) {
        shown.push({ taskId: task.id, ids: job.ids, waiting: false, released: false, messages: job.messages, session: { state: job.state, ...(job.note ? { note: job.note } : {}) } });
        continue;
      }
      if (job?.state === 'queued' && !open.some(({ id }) => job!.ids.includes(id))) {
        if (job.ids.some((id) => this.hidden(task, id))) { shown.push({ taskId: task.id, ids: job.ids, waiting: false, released: false, messages: job.messages, session: { state: 'queued', position: position(job.seq) } }); continue; }
        this.queue.drop(task.id); jobs.delete(task.id); job = undefined;
      }
      // Newer alerts of the task wait until those are decided.
      const had = own.filter(({ inHand }) => inHand), notices = had.flatMap(({ notice }) => notice ?? []);
      if (had.length && job?.state !== 'queued') {
        const left = had.filter(({ waiting }) => waiting);
        shown.push({ taskId: task.id, ids: had.map(({ id }) => id), waiting: left.length > 0, released: true, messages: notices.length ? alertMessages(notices) : ['A check of its PR failed'],
          session: { state: 'own', ...(left.length ? { since: Math.max(...left.map(({ given }) => given)), asked: left.some(({ asked }) => asked) } : {}) } });
        continue;
      }
      if (job?.state === 'fixed') {
        // GitHub needs a moment after a push. Until a later check, the reported fix counts.
        const { ids, changed } = job;
        if (open.some((notice) => ids.includes(notice.id) && this.checkedSince(task, notice, changed))) {
          job = { ...job, state: 'unsolved', note: 'The alert session reported a fix, but the problem is still there.' };
          this.queue.move(task.id, ['fixed'], 'unsolved', job.note);
        } else open = open.filter(({ id }) => !ids.includes(id));
      }
      if (!open.length) continue;
      const fresh = open.filter(({ id }) => !released.has(id)), sent = this.queue.sent(task.id);
      const alert: FieldAlert = { taskId: task.id, ids: (fresh.length ? fresh : open).map(({ id }) => id), waiting: !fresh.length, released: fresh.length < open.length,
        messages: alertMessages(fresh.length ? fresh : open) };
      // A finished job says nothing about an alert that arrived later.
      const current = job && (job.state === 'queued' || open.every(({ id }) => job!.ids.includes(id))) ? job : undefined;
      if (current?.state === 'queued') alert.session = { state: 'queued', position: position(current.seq) };
      else if (current?.state === 'unsolved') alert.session = { state: 'unsolved', ...(current.note ? { note: current.note } : {}), ...(current.why ? { why: current.why } : {}) };
      else if (fresh.length && fresh.every(({ id }) => own.some((row) => row.failed && row.id === id))) alert.session = { state: 'unsolved', why: 'own', note: 'The task’s own agent stopped, but the problem is still there.' };
      else if (current) alert.returned = current.state as 'closed' | 'missing' | 'removed';
      else if (fresh.length && fresh.every(({ id }) => sent.has(id))) alert.returned = 'earlier';
      const waits = fresh.flatMap(({ id }) => held.get(id) ?? []);
      if (!alert.session && waits.length && fresh.every(({ id }) => held.has(id) || sent.has(id))) alert.waitsFor = [...new Set(waits.map(prNumber))];
      shown.push(alert);
    }
    // 'Send all' takes them in this order: the oldest conflict first, after alerts without one.
    const since = this.noticeAges();
    const ages = new Map(tasks.filter(({ id }) => shown.some(({ taskId }) => taskId === id)).map((task) => [task.id, this.conflicts(task).map(({ id }) => id)]));
    const age = ({ taskId, ids }: FieldAlert) => { const found = ages.get(taskId)!.filter((id) => ids.includes(id)); return found.length ? Math.min(...found.map((id) => since.get(id)!)) : -1; };
    return shown.sort((a, b) => age(a) - age(b));
  }
  /** Whether its watcher found this alert again in a check well after that time. */
  private checkedSince(task: Task, { id, field }: Pick<FieldNotice, 'id' | 'field'>, at: number): boolean {
    return this.savedStatuses(task).some((status) => status.field === field && status.watcherId === this.noticeRow(id)?.watcher_id && !!status.checkedAt && Date.parse(status.checkedAt) > at + FIX_CHECK_MS);
  }
  /** When the task's own agent stopped after it took an alert it was given at `given`. Undefined while it works or that is unknown. */
  private ownEnded(taskId: number, given: number): number | undefined {
    try {
      const stop = LocalStore.lastStop(this.notes.database, taskId);
      // Without a run since, its Pi took it but never began.
      return stop?.working ? undefined : stop && stop.at > given ? stop.at : given + TAKE_MS;
    } catch { return; }
  }
  /** What the task's own agent was given and is still followed, as the last checks say. `notice`: the alert is there; `waiting`: the agent has yet to take it;
   * `inHand`: nobody else gets it, as the agent has it or a check has yet to tell how that ended. Run in a transaction. */
  private ownAlerts(task: Task): (OwnAlert & { notice?: FieldNotice; waiting: boolean; inHand: boolean })[] {
    const rows = this.queue.own(task.id);
    if (!rows.length) return [];
    const current = this.db.prepare('SELECT url,id,message FROM fw_pr_notices WHERE task_id=?').all(task.id) as { url: string; id: string; message: string }[];
    return rows.flatMap((row) => {
      const { url, head } = row, pr = url ? this.pullRequest(task, url, row.id) : undefined, waits = this.releases(task.id).get(row.id) === false;
      const found = current.filter((notice) => notice.url === url), there = found.some(({ id }) => id === row.id), next = there ? undefined : found.find(({ id }) => !rows.some((other) => other.id === id));
      // Other failed checks give a PR's alert a new ID. On a commit the agent had, it is the same problem. A conflict after failed checks is another.
      const over = !!pr && (['merged', 'closed'].includes(pr.state ?? '') || !!head && !!pr.head && pr.head !== head || !!next && (!head || next.message !== row.problem) || waits && !found.length && pr.state === 'passing');
      if (over) { this.queue.withdraw(task.id, row.id); return []; }
      if (next && pr?.head) row = this.reissue({ ...row, prior: row.id }, next.id);
      const notice = this.openNotices(task, (id) => id === row.id)[0], released = this.releases(task.id).get(row.id), waiting = released === false;
      // Only PR alerts clear by themselves, so others end once the agent took them.
      if (!pr && !(notice && waiting)) { this.queue.withdraw(task.id, row.id); return []; }
      const ended = row.failed || waiting || !notice ? undefined : this.ownEnded(task.id, row.given);
      if (ended !== undefined && this.checkedSince(task, notice, ended)) {
        // Sessions never take an alert twice. A new ID lets the user choose the same agent again.
        row = this.reissue({ ...row, failed: true }, randomUUID());
        this.db.prepare('DELETE FROM fw_releases WHERE task_id=? AND id=?').run(task.id, row.id);
        this.decided(`task ${task.id} PR ${prNumber(url!)} waits for the user: its own agent stopped, and a later check found the same problem`);
        return [{ ...row, notice: { ...notice, id: row.id }, waiting: false, inHand: false }];
      }
      return [{ ...row, notice, waiting, inHand: !row.failed && (!!notice || this.hidden(task, row.id)) }];
    });
  }
  /** The same alert under another ID, wherever it is known. */
  private reissue(row: OwnAlert, id: string): OwnAlert {
    for (const table of ['fw_pr_notices', 'fw_alert_conflicts', 'fw_releases']) this.db.prepare(`UPDATE OR REPLACE ${table} SET id=? WHERE task_id=? AND id=?`).run(id, row.taskId, row.id);
    this.queue.unfollow(row.taskId, row.id); this.queue.give({ ...row, id }); // Under its old ID, no Pi can take it any more.
    return { ...row, id };
  }
  /** Leaves these alerts for the task's own agent, and follows what becomes of them. */
  private giveOwn(task: Task, notices: readonly FieldNotice[], asked: boolean): void {
    for (const { id } of notices) {
      const url = this.noticeRow(id)?.url, problem = url && String(this.db.prepare('SELECT message FROM fw_pr_notices WHERE id=?').get(id)?.message);
      for (const row of this.queue.own(task.id)) if (url && row.url === url) this.queue.unfollow(task.id, row.id);
      this.queue.give({ taskId: task.id, id, url, head: url && this.pullRequest(task, url, id).head, problem, given: Date.now(), asked, failed: false });
    }
  }
  /** Whether an agent has alerts of this task, or a check has yet to tell how that ended. Run in a transaction. */
  private inHand(task: Task): boolean {
    const job = this.queue.job(task.id);
    return !!job && ACTIVE.includes(job.state) || this.ownAlerts(task).some((row) => row.inHand);
  }
  private noticeRow(id: string): { watcher_id: string; url?: string; field?: string } | undefined {
    return (this.db.prepare('SELECT watcher_id,url FROM fw_pr_notices WHERE id=?').get(id) ?? this.db.prepare('SELECT watcher_id,field FROM fw_notices WHERE id=?').get(id)) as { watcher_id: string; url?: string; field?: string } | undefined;
  }
  /** Whether only a failed check hides this alert: the problem may still be there. */
  private hidden(task: Task, id: string): boolean {
    const row = this.noticeRow(id);
    return !!row && this.savedStatuses(task).some(({ watcherId, field, stale, result }) => watcherId === row.watcher_id && (row.url ? stale || result.items?.some(({ url, state }) => url === row.url && state === 'error') : field === row.field && stale));
  }
  /** A task's PR as last checked, whichever watcher did. */
  private pullRequest(task: Task & { folder?: string }, url: string, id: string): OpenPR {
    const { status, result } = prObservation(this.savedStatuses(task), url), { head, target } = result?.observation ?? {};
    return { taskId: task.id, url, id, ...(status && !status.stale && { state: result?.state }), head, target, folder: task.folder };
  }
  /** The task's PR alerts that are about a conflict, oldest first. */
  private conflicts(task: Task): OpenPR[] {
    return (this.db.prepare('SELECT url,id FROM fw_pr_notices WHERE task_id=? ORDER BY rowid').all(task.id) as { url: string; id: string }[])
      .map(({ url, id }) => this.pullRequest(task, url, id)).filter(({ state }) => state === 'conflict');
  }
  /** Drops what no longer waits, or is no longer waited for. `automatic`: whether a task's alerts are sent without the user; if not, only what the user sent waits. */
  private settleConflicts(tasks: ReadonlyMap<number, Task>, automatic: (task: number) => boolean = () => true): void {
    // Those waited for come first: they may give back what waits for them.
    for (const held of [false, true]) for (const entry of this.queue.conflicts().filter((found) => !!found.waits === held)) {
      const { taskId, url, id, waits } = entry, manual = !automatic(taskId), task = tasks.get(taskId), pr = task && this.pullRequest(task, url, id), job = this.queue.job(taskId);
      const current = task && this.conflicts(task).find((open) => open.url === url), had = job?.ids.includes(id) ? job.state : undefined;
      const alert = task && this.openNotices(task, (open) => open === id)[0]; // Of several PRs in one turn, some may be fixed.
      // After an earlier turn, a later alert that is gone by itself leaves the PR on its way to the merge.
      const givenUp = !!had && ['unsolved', 'closed', 'missing', 'removed'].includes(had) && !!(alert || current || had !== 'unsolved' && !entry.again);
      let reason: string | undefined;
      if (!task) reason = 'its task is no longer in progress';
      else if (!['PRs', 'PR'].some((name) => watcherPullRequests(noteText(task, name)).some((link) => link.url === url))) reason = 'it is no longer linked';
      else if (pr!.state === 'merged' || pr!.state === 'closed') reason = `it is ${pr!.state}`;
      else if (waits) {
        // A push can leave the conflict as it was: that is a new alert, but not a new place in the queue.
        if (current && !(manual && !entry.asked)) { if (current.id !== id) this.queue.keep({ ...entry, id: current.id }); }
        // Pending or failed checks can hide that a new commit still has the conflict.
        else if (pr!.state === 'passing') reason = 'it has no conflict';
        else if (manual && !entry.asked) reason = 'send all is off';
      } else if (this.queue.own(taskId).some((row) => row.failed && row.id === id)) reason = 'its fix is unsolved';
      else if (givenUp) reason = `its fix is ${had === 'unsolved' ? 'unsolved' : 'not in work'}`;
      else if (alert && entry.fixed && this.checkedSince(task, alert, entry.fixed)) reason = 'its fix is unsolved';
      if (!reason) continue;
      this.queue.forget(entry);
      if (!waits) this.overlaps.clear();
      // Closing the session stops what waited for it too, or that would open it again at once.
      if (!waits && givenUp && (had === 'closed' || had === 'missing')) this.giveBackWaiting(url, had);
      this.decided(`task ${taskId} PR ${prNumber(url)} ${waits ? 'waits no longer' : 'is no longer waited for'}: ${reason}`);
    }
  }
  /** The PRs already sent and not merged that this one may conflict with, and what is known about that. */
  private ahead(pr: OpenPR, tasks: ReadonlyMap<number, Task>, also: readonly OpenPR[] = []): { other: OpenPR; key: string; known?: { overlap?: boolean; why?: string; at: number } }[] {
    // Those held are left out, also when they were sent before: two never wait for each other.
    const sent = this.queue.conflicts().flatMap(({ taskId, url, id, waits }) => {
      const task = tasks.get(taskId), job = waits || !task ? undefined : this.queue.job(taskId);
      return waits || !task || job?.state === 'needs_you' && job.ids.includes(id) ? [] : [this.pullRequest(task, url, id)];
    });
    return [...sent, ...also].filter((other) => other.url !== pr.url && prRepository(other.url) === prRepository(pr.url)
      && (!other.target || !pr.target || other.target === pr.target)).map((other) => {
      const key = JSON.stringify([pr, other].map(({ url, head, target }) => JSON.stringify([url, head, target])).sort());
      return { other, key, known: this.overlaps.get(key) };
    });
  }
  /** The age of each PR alert, by ID: lower is older. */
  private noticeAges(): Map<string, number> {
    const rows = this.db.prepare('SELECT rowid AS since,id FROM fw_pr_notices').all() as { since: number; id: string }[];
    return new Map([...rows, ...this.queue.conflicts()].flatMap(({ id, since }) => since ? [[id, since] as const] : []));
  }
  /** Compares these conflicts with those sent before them, as far as that is not known. Run before sendToSession, which cannot wait for Git.
   * `auto`: those the session had already are not sent. */
  async compareConflicts(ids: readonly string[], auto = false): Promise<void> {
    if (this.notes.read() === undefined) return;
    const tasks = new Map(this.notes.startedTasks().map((task) => [task.id, task])), before: OpenPR[] = [];
    const prs = [...tasks.values()].flatMap((task) => this.conflicts(task)).filter(({ id }) => ids.includes(id));
    const ages = this.noticeAges(); // The order in which they are sent.
    for (const pr of prs.sort((a, b) => ages.get(a.id)! - ages.get(b.id)!)) {
      let blocked = false;
      for (const { other, key, known } of this.ahead(pr, tasks, before)) {
        let overlap = known?.overlap, why: string | undefined;
        // The target branch moves too, which can change the result.
        if (!known || Date.now() - known.at >= (overlap === undefined ? 1 : 10) * RECHECK_MS) {
          const begun = Date.now(); ({ overlap, why } = await prsOverlap(pr, other, this.lifetime.signal));
          if (this.lifetime.signal.aborted) return;
          this.overlaps.set(key, { overlap, why, at: Date.now() });
          if (!known || known.overlap !== overlap || known.why !== why) this.decided(`task ${pr.taskId} PR ${prNumber(pr.url)} compared with task ${other.taskId} PR ${prNumber(other.url)} in ${Date.now() - begun} ms: ${overlap === undefined ? `Git cannot tell, ${why}` : overlap ? 'they overlap' : 'no overlap'}`);
        }
        if (overlap !== false) { blocked = true; break; }
      }
      if (!blocked && !(auto && this.queue.sent(pr.taskId).has(pr.id) && !this.queue.conflicts().some(({ id, waits }) => id === pr.id && waits))) before.push(pr);
    }
  }
  /** The held conflicts that wait for nothing any more, by task. `automatic`: whether a task's alerts are still sent without the user. */
  async dueConflicts(automatic: (task: number) => boolean): Promise<Map<number, string[]>> {
    this.reconcile();
    if (!this.queue.conflicts().length || this.notes.read() === undefined) return new Map();
    const started = () => new Map(this.notes.startedTasks().map((task) => [task.id, task]));
    const held = () => { const since = this.noticeAges(); return this.queue.conflicts().filter(({ waits }) => waits).sort((a, b) => since.get(a.id)! - since.get(b.id)!); };
    this.queue.transaction(() => { this.queue.settle(); this.settleConflicts(started(), automatic); });
    await this.compareConflicts(held().map(({ id }) => id));
    if (this.lifetime.signal.aborted) return new Map();
    const tasks = started(), due = new Map<number, string[]>();
    for (const entry of held()) {
      const task = tasks.get(entry.taskId), pr = task && this.conflicts(task).find(({ id }) => id === entry.id);
      if (!pr || this.queue.transaction(() => this.inHand(task!))) continue;
      const by = this.ahead(pr, tasks).find(({ known }) => known?.overlap !== false);
      if (by) { this.hold(pr, by, entry.asked); continue; }
      if (this.ownAgentBusy(entry.taskId)) continue; // It may be fixing the conflict already. Others go first, as in the session's queue.
      due.set(entry.taskId, [...due.get(entry.taskId) ?? [], entry.id]);
    }
    return due;
  }
  private hold(pr: OpenPR, { other, known }: { other: OpenPR; known?: { overlap?: boolean } }, asked: boolean): void {
    const before = this.queue.conflicts().find(({ taskId, url }) => taskId === pr.taskId && url === pr.url);
    const next = { taskId: pr.taskId, url: pr.url, id: pr.id, waits: other.url, asked: asked || !!before?.waits && before.asked, again: !!before && (!before.waits || before.again) };
    if (!before || before.waits !== next.waits || before.id !== next.id || before.asked !== next.asked) this.queue.keep(next);
    if (before?.waits !== other.url) this.decided(`task ${pr.taskId} PR ${prNumber(pr.url)} held until task ${other.taskId} PR ${prNumber(other.url)} is merged: ${known?.overlap ? 'they overlap' : 'Git cannot compare them'}`);
  }
  /** The user takes a task's queued and held alerts out of the queue: they wait until an agent is chosen. */
  takeOut(taskId: number): boolean {
    return this.queue.transaction(() => {
      const moved = this.queue.move(taskId, ['queued'], 'removed'), job = this.queue.job(taskId);
      const held = this.queue.conflicts().filter((entry) => entry.taskId === taskId && entry.waits);
      if (!held.length || job && ACTIVE.includes(job.state)) return moved;
      this.giveBack(taskId, held, 'removed');
      return true;
    });
  }
  /** Also what waits for those. */
  private giveBackWaiting(url: string, state: 'closed' | 'missing'): void {
    for (const other of this.queue.conflicts().filter(({ waits }) => waits === url)) { this.giveBack(other.taskId, [other], state); this.giveBackWaiting(other.url, state); }
  }
  /** Replaces the task's job, but not what is known about a fix that is yet to be checked. */
  private putJob(job: Parameters<AlertQueue['put']>[0]): void {
    const before = this.queue.job(job.taskId);
    if (before?.state === 'fixed') for (const entry of this.queue.conflicts())
      if (entry.taskId === job.taskId && !entry.waits && before.ids.includes(entry.id) && !job.ids.includes(entry.id)) this.queue.keep({ ...entry, fixed: before.changed });
    this.queue.put(job);
  }
  private giveBack(taskId: number, held: readonly AlertConflict[], state: 'closed' | 'missing' | 'removed'): void {
    const job = this.queue.job(taskId), task = this.notes.startedTasks().find(({ id }) => id === taskId), open = task ? this.conflicts(task) : [];
    const ids = held.map(({ url, id }) => open.find((pr) => pr.url === url)?.id ?? id); // A push may have renewed the alert.
    for (const entry of held) { this.queue.forget(entry); this.decided(`task ${taskId} PR ${prNumber(entry.url)} waits for the user: ${state === 'removed' ? 'taken out of the queue' : 'the alert session was closed'}`); }
    this.putJob({ taskId, state, ids: [...(job?.state === state ? job.ids : []), ...ids], messages: [] });
  }
  /** Queues a task's alerts for the alert session. Without a mode the user chose it for this alert, which is never held back.
   * 'own': left for the task's own agent. 'held': tried too often. 'waits': all of them wait for another PR's merge. */
  sendToSession(taskId: number, ids: readonly string[], mode?: SendMode, { due = false, own = false, tries = AUTO_ATTEMPTS }: SendOptions = {}): 'queued' | 'own' | 'held' | 'waits' | undefined {
    const auto = mode === 'auto';
    this.reconcile();
    if (this.notes.read() === undefined) return;
    const tasks = new Map(this.notes.startedTasks().map((started) => [started.id, started])), task = tasks.get(taskId);
    if (!task) return;
    const result = this.queue.transaction(() => {
      this.settleConflicts(tasks); // Before the job that tells how the last fix ended is replaced.
      const before = this.queue.job(taskId);
      if (mode ? this.inHand(task) : before && ACTIVE.includes(before.state)) return;
      // 'Send all' sends none that the user gave to the own agent, and by itself each once. More than fit into one prompt wait for the next.
      const released = this.releases(taskId), sent = auto ? this.queue.sent(taskId) : undefined;
      const held = new Set(this.queue.conflicts().flatMap((entry) => entry.taskId === taskId && entry.waits ? [entry.id] : []));
      const found = this.openNotices(task, (id) => ids.includes(id) && (!due || held.has(id)) && (mode ? !released.has(id) && (!sent?.has(id) || held.has(id)) : released.get(id) !== true));
      const ages = this.noticeAges(); found.sort((a, b) => (ages.get(a.id) ?? 0) - (ages.get(b.id) ?? 0));
      const conflicts = this.conflicts(task);
      let open: FieldNotice[] = [], stopped = false;
      for (const notice of found) {
        if (open.length === 19) break;
        const pr = conflicts.find(({ id }) => id === notice.id), by = pr && mode && this.ahead(pr, tasks).find(({ known }) => known?.overlap !== false);
        if (by) { this.hold(pr, by, mode === 'all'); continue; }
        if (!open.length && auto && !this.queue.allowAuto(taskId, tries)) { stopped = true; break; }
        open.push(notice); this.conflictSent(taskId, notice.id, pr?.url);
      }
      if (stopped) { // All of them wait for the user, and nothing for them.
        // Also not for a PR whose earlier fix is done: its next step needs the user.
        open = found.slice(0, 19); const urls = open.map(({ id }) => this.noticeRow(id)?.url);
        for (const entry of this.queue.conflicts()) if (entry.taskId === taskId && urls.includes(entry.url)) this.queue.forget(entry);
      }
      if (!open.length) return found.length ? 'waits' as const : undefined;
      if (own && !stopped) {
        for (const { id } of open) this.db.prepare('INSERT INTO fw_releases(task_id,id) VALUES (?,?)').run(taskId, id);
        this.giveOwn(task, open, false); return 'own' as const;
      }
      for (const { id } of open) { this.db.prepare('DELETE FROM fw_releases WHERE task_id=? AND id=? AND delivered=0').run(taskId, id); this.queue.unfollow(taskId, id); }
      this.putJob({ taskId, state: stopped ? 'unsolved' : 'queued', ids: open.map(({ id }) => id), messages: alertMessages(open),
        ...(stopped ? { why: 'limit' as const, note: `This task was sent to an agent ${tries} times today. This was not sent by itself.` } : {}) });
      return stopped ? 'held' as const : 'queued' as const;
    });
    if (result) this.changed();
    return result;
  }
  /** The task's own agent did not take its alerts: the alert session gets them instead. What it took is followed further. False when nothing is left, or the user chose that agent. */
  handOver(taskId: number): boolean {
    this.reconcile();
    const task = this.notes.startedTasks().find(({ id }) => id === taskId);
    const moved = !!task && this.queue.transaction(() => {
      const job = this.queue.job(taskId), left = this.ownAlerts(task).flatMap(({ notice, waiting, asked }) => notice && waiting && !asked ? [notice] : []);
      if (!left.length || job && ACTIVE.includes(job.state)) return false;
      for (const { id } of left) { this.db.prepare('DELETE FROM fw_releases WHERE task_id=? AND id=?').run(taskId, id); this.queue.unfollow(taskId, id); }
      this.putJob({ taskId, state: 'queued', ids: left.map(({ id }) => id), messages: alertMessages(left) });
      return true;
    });
    if (moved) this.changed();
    return moved;
  }
  /** An agent has this alert now: others that overlap with its PR wait until that is merged. */
  private conflictSent(taskId: number, id: string, conflict?: string): void {
    // A later alert of the same PR, such as a failed check, is part of the way to its merge.
    const url = conflict ?? this.noticeRow(id)?.url, again = this.queue.conflicts().some((entry) => entry.taskId === taskId && entry.url === url && (!entry.waits || entry.again));
    if (url && (conflict || again)) this.queue.keep({ taskId, url, id, asked: false, again });
  }
  /** For the alert session: its next job, unless one is unfinished or the task's own agent is in its turn. */
  nextForSession(): SessionJob | undefined {
    if (!this.queue.mine()) return;
    this.reconcile();
    if (this.notes.read() === undefined) return;
    const tasks = new Map(this.notes.startedTasks().map((task) => [task.id, task]));
    return this.queue.transaction(() => {
      this.queue.tidy(new Set(tasks.keys()));
      const jobs = this.queue.jobs();
      if (jobs.some(({ state }) => state === 'working' || state === 'needs_you')) return;
      const queued = jobs.filter(({ state }) => state === 'queued'), working = LocalStore.workingTasks(this.notes.database, queued.map(({ taskId }) => taskId));
      if (!working) return; // Unknown: the next poll asks again, rather than start beside a busy agent.
      for (const job of queued) {
        const task = tasks.get(job.taskId)!, released = this.releases(job.taskId);
        // Only what was sent: a later alert of the task is a new decision. What a failed check hides holds the job back.
        const open = this.openNotices(task, (id) => job.ids.includes(id) && released.get(id) !== true);
        if (job.ids.some((id) => !open.some((notice) => notice.id === id) && this.hidden(task, id))) continue;
        if (!open.length) { this.queue.drop(job.taskId); continue; }
        if (working.has(job.taskId)) continue;
        const messages = open.map(({ message }) => message), { model, thinking } = this.queue.session();
        this.queue.take(job, open.map(({ id }) => id), alertMessages(open));
        return { taskId: job.taskId, messages, folder: task.folder, model, thinking };
      }
    });
  }
  /** Also when unknown: the next poll asks again, rather than start beside a busy agent. */
  ownAgentBusy(taskId: number): boolean { return LocalStore.workingTasks(this.notes.database, [taskId])?.has(taskId) ?? true; }
  /** How the alert session's turn on this task ended. `began`: false when it could not start, which is no attempt. */
  sessionResult(taskId: number, outcome: AlertOutcome, note?: string, began = true): void {
    this.reconcile();
    // All or nothing: the session repeats a result that could not be saved.
    this.queue.transaction(() => {
      if (!this.queue.mine() || !this.queue.move(taskId, ['working', 'needs_you'], outcome, note)) return;
      if (began) this.queue.attempted(taskId, outcome, note);
      if (outcome !== 'fixed') return;
      // Only PR alerts clear by themselves once the PR recovers.
      const pr = new Set((this.db.prepare('SELECT id FROM fw_pr_notices WHERE task_id=?').all(taskId) as { id: string }[]).map(({ id }) => id));
      for (const id of this.queue.job(taskId)!.ids) if (!pr.has(id))
        this.db.prepare('INSERT INTO fw_releases(task_id,id,delivered) VALUES (?,?,1) ON CONFLICT(task_id,id) DO UPDATE SET delivered=1').run(taskId, id);
      this.recheckPRs(taskId);
    });
    this.changed(); // The own agent may have alerts waiting.
  }
  /** The user asked the agent to act on these alerts. Any that are gone, or arrived since they were shown, are left out.
   * Returns how many were newly released. `follow`: their alert stays until a check tells whether that helped. */
  wake(taskId: number, ids: readonly string[], follow = false): number {
    this.reconcile();
    if (this.notes.read() === undefined) return 0;
    const task = this.notes.startedTasks().find(({ id }) => id === taskId);
    if (!task) return 0;
    const add = this.db.prepare('INSERT OR IGNORE INTO fw_releases(task_id,id) VALUES (?,?)');
    // At once with the check: the alert session may take the job or go on with it at any time.
    const count = this.queue.transaction(() => {
      if (this.queue.job(taskId)?.state === 'working') throw new Error('The alert session works on this task.');
      const released = this.releases(taskId), found = this.openNotices(task, (id) => ids.includes(id) && !released.has(id)), open = found.map(({ id }) => id);
      // Others may have been queued since these were shown.
      const question = this.queue.job(taskId)?.state === 'needs_you'; // Handed back as a whole, though part of it is gone.
      if (open.length || question) this.queue.release(taskId, question ? ids : open);
      const conflicts = this.conflicts(task);
      for (const id of open) this.conflictSent(taskId, id, conflicts.find((pr) => pr.id === id)?.url);
if (follow) this.giveOwn(task, found, true);
      // Also one left for it before: nobody else gets that now.
      for (const row of this.queue.own(taskId)) if (ids.includes(row.id) && !row.asked && !row.failed) this.queue.give({ ...row, asked: true });
      return open.reduce((sum, id) => sum + Number(add.run(taskId, id).changes), 0);
    });
    if (count) this.changed();
    return count;
  }
  /** Takes released alerts just before they are sent, all or none, so no other conversation sends them too; undo when sending failed. */
  accept(taskId: number, ids: readonly string[], undo = false): boolean {
    const take = this.db.prepare('UPDATE fw_releases SET delivered=? WHERE task_id=? AND id=? AND delivered=?');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Followed under another ID since it was taken.
      if (undo) { const own = this.queue.own(taskId); ids = ids.map((id) => own.find(({ prior }) => prior === id)?.id ?? id); }
      const taken = (undo || this.queue.job(taskId)?.state !== 'working') && ids.every((id) => take.run(undo ? 0 : 1, taskId, id, undo ? 1 : 0).changes > 0);
      this.db.exec(taken ? 'COMMIT' : 'ROLLBACK');
      return taken;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  /** Current alerts whose ID passes the filter. */
  private openNotices(task: Task, keep: (id: string) => boolean, grouped = false): FieldNotice[] {
    let statuses = this.savedStatuses(task);
    // A selected worker tab (including a resumed tab) is not the owner of a
    // managed PR alert. This also fences notices cached by older schedulers.
    if (task.worker_launch_id && statuses.some(s => s.field === 'PR' || s.field === 'PRs')) {
      this.notes.read();
      if (this.notes.managedDispatches().get(task.id) === task.worker_launch_id) {
        statuses = statuses.filter(s => !this.enabled.some(w => w.id === s.watcherId && builtinPR(w)) || (s.field !== 'PR' && s.field !== 'PRs'));
      }
    }
    const managed = new Set<string>(), result: FieldNotice[] = [];
    for (const watcher of this.enabled) {
      const observations = new Map<string, { field: string; item: NonNullable<FieldResult['items']>[number] }>();
      const ordered = statuses.filter((status) => status.watcherId === watcher.id && !status.stale)
        .sort((a, b) => (b.checkedAt ?? '').localeCompare(a.checkedAt ?? '') || Number(b.field === 'PRs') - Number(a.field === 'PRs'));
      for (const status of ordered) {
        const items = prResults(watcher, status.field, status.value, status.result);
        if (!items) continue;
        managed.add(watcher.id + ':' + status.field);
        for (const item of items) if (item.state !== 'error' && !observations.has(item.url)) observations.set(item.url, { field: status.field, item });
      }
      const active = (this.db.prepare('SELECT url,notification_key,id,message FROM fw_pr_notices WHERE watcher_id=? AND task_id=? ORDER BY rowid')
        .all(watcher.id, task.id) as PRNoticeRow[]).flatMap((row) => {
        const observation = observations.get(row.url);
        if (!keep(row.id) || !observation?.item.notification || prKey(watcher, observation.item.notification.key) !== row.notification_key) return [];
        return [{ ...row, field: observation.field }];
      }).slice(0, 64);
      let group: typeof active = [], length = 0;
      const flush = () => {
        if (!group.length) return;
        if (group.length > 1) result.push({ id: group[0].id, taskId: task.id, field: 'PRs', receiptIds: group.map((row) => row.id),
          message: group.map((row) => prMessage(row.url, row.message).slice(0, 1000)).join('\n') });
        else result.push({ id: group[0].id, taskId: task.id, field: group[0].field,
          message: group[0].field === 'PR' ? group[0].message : prMessage(group[0].url, group[0].message).slice(0, 1000) });
        group = []; length = 0;
      };
      for (const row of active) {
        const size = prMessage(row.url, row.message).slice(0, 1000).length;
        if (!grouped || length && length + 1 + size > 1000) flush();
        length += (length ? 1 : 0) + size; group.push(row);
      }
      flush();
    }
    const fields = new Set(statuses.filter((s) => !s.stale && s.result.notification
      && (!s.result.items || s.result.items.some((item) => item.state !== 'error' && item.notification)))
      .map((s) => s.watcherId + ':' + s.field));
    const rows = this.db.prepare('SELECT watcher_id,id,field,message FROM fw_notices WHERE task_id=? ORDER BY rowid')
      .all(task.id) as { watcher_id: string; id: string; field: string; message: string }[];
    for (const row of rows) {
      const field = row.watcher_id + ':' + row.field;
      if (!managed.has(field) && fields.has(field) && keep(row.id)) result.push({ id: row.id, taskId: task.id, field: row.field, message: row.message });
    }
    const merged = this.mergeNotice(task, statuses);
    if (merged && keep(merged.id)) result.push(merged);
    return result;
  }
  start(): void {
    // Eligibility is fixed when the desktop starts, whenever this process first holds the lease.
    try { this.reconcile(); this.startup ??= this.startupWatchers(); } catch { this.startup ??= new Set(); }
    const schedule = () => {
      if (this.lifetime.signal.aborted) return;
      let delay = 1000;
      this.work = this.step().catch((error) => {
        if (this.lifetime.signal.aborted) return; // Closing cancels the tick in flight; that is not a failed check.
        // Another process writing holds the database only for a moment; other failures tend to last.
        if ((error as { errcode?: number }).errcode !== 5) delay = 30_000;
        this.log({ operation: 'step', error: describeFailure(error) });
      }).finally(() => {
        this.work = undefined;
        if (!this.lifetime.signal.aborted) { this.timer = setTimeout(schedule, delay); this.timer.unref(); }
      });
    };
    schedule();
  }
  /** One scheduler step, then the invocations it or an earlier step started. */
  async tick(): Promise<void> {
    await this.step();
    await this.idle();
  }
  private step(): Promise<void> {
    if (this.ticking) return this.work ?? Promise.resolve();
    this.ticking = true;
    const work = this.performTick().finally(() => { this.ticking = false; if (this.work === work) this.work = undefined; });
    this.work = work;
    return work;
  }
  private async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running.values()].map((run) => run.promise));
  }
  private async performTick(): Promise<void> {
    this.lifetime.signal.throwIfAborted();
    if (!this.acquire()) return;
    try {
      this.reconcile(true);
      // Without start() (tick() alone), the first step is the start.
      this.startup ??= this.startupWatchers();
      const generation = this.generation;
      const valid = () => {
        this.reconcile(true);
        // Many watchers can make intake longer than one lease; each bounded operation may renew it.
        return generation === this.generation && !this.lifetime.signal.aborted && this.renew();
      }
      let drained = false;
      // Read event history only after notes.db or the watcher set (see reconcile) changed.
      const subscribed = new Map(this.enabled.filter((watcher) => watcher.taskEvents.length).map((watcher) => [subscription(watcher), watcher]));
      let more = false;
      if (!this.enabled.length && !this.publishReview) { this.notes.close(); return; }
      const version = this.notes.read();
      const room = (key: string) => 64 - this.taskQueue.filter((item) => item.subscription === key).length;
      let intake = version === undefined || version !== this.drained || Date.now() >= this.drainDue || [...this.taskBacklog].some((key) => room(key) > 0);
      // A settings reset removes a watcher's row: start it again from durable history.
      for (const watcher of this.enabled) if (this.db.prepare('INSERT OR IGNORE INTO fw_watchers(id,path,config) VALUES (?,?,?)').run(watcher.id, watcher.path, settings(watcher)).changes) { intake = true; this.drained = undefined; }
      if (intake && subscribed.size) {
        try {
          // Without a cursor the CLI returns the current tail: history from before this start never runs.
          const read = async (after?: number, limit = 25) => TaskBatch.parse(await this.note(['task-events', ...(after === undefined ? [] : ['--after', String(after)]), '--limit', String(limit)]));
          if ([...subscribed.keys()].some((key) => !this.taskCursors.has(key))) {
            const tail = (await read()).cursor;
            if (!valid()) return;
            for (const key of subscribed.keys()) if (!this.taskCursors.has(key)) this.taskCursors.set(key, tail);
          }
          // At most 64 queued events per subscription: a full queue is dispatched first; its cursor keeps the rest.
          // Subscriptions at one position with the same room share a read: a busy one cannot slow the others.
          const positions = new Map<string, string[]>();
          for (const key of subscribed.keys()) {
            if (room(key) <= 0) { this.taskBacklog.add(key); continue; }
            this.taskBacklog.delete(key);
            const position = JSON.stringify([this.taskCursors.get(key)!, Math.min(25, room(key))]);
            positions.set(position, [...positions.get(position) ?? [], key]);
          }
          for (const [position, keys] of positions) {
            const [cursor, limit] = JSON.parse(position) as [number, number];
            const batch = await read(cursor, limit);
            if (!valid()) return;
            if (batch.cursor < cursor || batch.events.some((e) => e.id <= cursor || e.id > batch.cursor)) throw new Error('Invalid task event cursor');
            for (const event of batch.events) {
              for (const key of keys) {
                const watcher = subscribed.get(key)!;
                if (!wantsTask(watcher, event)) continue;
                // One later run covers every event queued before it starts.
                if (watcher.coalesceTaskEvents) this.taskQueue = this.taskQueue.filter((item) => item.subscription !== key);
                this.taskQueue.push({ subscription: key, event });
              }
            }
            if (batch.cursor !== cursor) more = true;
            for (const key of keys) this.taskCursors.set(key, batch.cursor);
          }
        } catch (error) {
          if (this.lifetime.signal.aborted) throw error;
          this.notes.assertProfile();
          // A passing failure keeps the cursor, so changes made meanwhile still run. History that no longer
          // reaches it (a replaced database) starts again from the tail rather than replaying.
          if (/Invalid task event cursor|Cursor is ahead/.test(`${(error as Error).message} ${(error as { stderr?: unknown }).stderr ?? ''}`)) { this.taskCursors.clear(); this.taskBacklog.clear(); this.taskQueue = []; }
          this.log({ operation: 'task event intake', error: describeFailure(error) });
        }
      }
      try {
        // A watcher without field events has no field history to read.
        for (const watcher of intake ? this.enabled.filter((w) => w.fieldEvents.length) : []) {
          const state = this.db.prepare('SELECT cursor FROM fw_watchers WHERE id=?').get(watcher.id) as { cursor: number };
          // New or reset: the shipped PR watchers only need the current PRs, not the whole history.
          const open = state.cursor === 0 && ignoresRemovals(watcher) && watcher.fieldEvents.includes('added') ? this.notes.openFields() : undefined;
          if (open?.cursor) {
            this.transaction(() => {
              for (const { eventId, taskId, fields } of open.tasks) for (const field of ['PR', 'PRs']) {
                if (!Object.hasOwn(fields, field) || watcher.fields.length && !watcher.fields.includes(field)) continue;
                this.save({ watcherId: watcher.id, event: { id: eventId, taskId, field, event: 'added', value: fieldText(fields[field]), previousValue: null }, due: Date.now(), attempts: 0 });
              }
              this.db.prepare('UPDATE fw_watchers SET cursor=? WHERE id=?').run(open.cursor, watcher.id);
            });
            drained = true;
            continue;
          }
          const batch = Batch.parse(await this.note(['field-events', '--after', String(state.cursor), '--limit', '25']));
          if (!valid()) return;
          if (batch.cursor < state.cursor || batch.events.some((e) => e.id <= state.cursor || e.id > batch.cursor)) throw new Error('Invalid field event cursor');
          if (batch.cursor !== state.cursor) {
            this.transaction(() => {
              for (const event of batch.events) {
                this.clear(watcher.id, event.taskId, event.field);
                if (event.event === 'removed' && ignoresRemovals(watcher)) continue;
                if (watcher.fieldEvents.includes(event.event) && (!watcher.fields.length || watcher.fields.includes(event.field))) this.save({ watcherId: watcher.id, event, due: Date.now(), attempts: 0 });
              }
              for (const taskId of new Set(batch.events.map((event) => event.taskId))) this.prunePRNotices(watcher.id, taskId);
              this.db.prepare('UPDATE fw_watchers SET cursor=? WHERE id=?').run(batch.cursor, watcher.id);
            });
            drained = true;
          }
        }
      } catch (error) {
        // Startup and task events do not depend on field history; unchanged settings still allow them.
        try { if (valid()) this.dispatch(false); } catch { /* Reported below. */ }
        throw error;
      }
      if (drained) this.changed();
      else if (intake && !more) { this.drained = version; this.drainDue = Date.now() + RECHECK_MS; }
      // A dispatch can inherit a PR with a terminal cached result and no
      // field edit. Obtain fresh evidence for this launch before publication.
      if (!drained && intake) {
        const launches = this.notes.managedDispatches();
        for (const [id, launch] of launches) {
          const rows = this.db.prepare("SELECT job FROM fw_jobs WHERE task_id=? AND field IN ('PR','PRs')").all(id) as Row[];
          for (const { job: raw } of rows) {
            const job = JSON.parse(raw) as Job;
            if (job.managerLaunch !== launch && job.result && this.enabled.some(w => w.id === job.watcherId && builtinPR(w)))
              this.save({ watcherId: job.watcherId, event: job.event, due: Date.now(), attempts: 0 });
          }
        }
      }
      // Superseded pending changes are coalesced before any field check runs; startup and task events need not wait.
      this.dispatch(!drained);
      if (!drained && (intake || this.reviewsDirty)) await this.releaseReviews(valid);
    } catch (error) {
      // Kept between steps, but not by a scheduler that cannot run: another process may take over. Invocations in flight need it.
      if (!this.running.size) this.release();
      throw error;
    }
  }
  private startupWatchers(): Set<string> {
    return new Set(this.enabled.filter((watcher) => watcher.appEvents.includes('startup')).map((watcher) => watcher.id));
  }
  /** Start the next invocation of each idle watcher outside its cooldown, up to CONCURRENCY at once.
   * Startup goes first; task events and field checks take turns. Without `fieldChecks`, only events start. */
  private dispatch(fieldChecks: boolean): void {
    const due = (this.db.prepare('SELECT job FROM fw_jobs').all() as Row[]).map(({ job }) => ({ raw: job, job: JSON.parse(job) as Job }))
      .filter(({ job }) => job.due !== null && job.due <= Date.now()).sort((a, b) => a.job.due! - b.job.due!);
    // Round robin: the first watchers cannot hold every slot.
    const offset = this.enabled.findIndex((watcher) => watcher.id === this.admitted) + 1;
    for (const watcher of [...this.enabled.slice(offset), ...this.enabled.slice(0, offset)]) {
      if (this.running.size >= CONCURRENCY) return;
      const last = this.started.get(watcher.id);
      if (this.running.has(watcher.id) || last !== undefined && Date.now() < last + watcher.cooldownSeconds * 1000) continue;
      let work: ((signal: AbortSignal) => Promise<void>) | undefined, input = checkInput;
      if (this.startup?.has(watcher.id)) {
        this.startup.delete(watcher.id);
        if (watcher.appEvents.includes('startup')) { work = (signal) => this.runStartup(watcher, signal); input = startupInput; }
      }
      if (!work) {
        const queued = this.taskQueue.findIndex((item) => item.subscription === subscription(watcher));
        const job = due.find((item) => item.job.watcherId === watcher.id);
        if (queued >= 0 && (!job || !fieldChecks || !this.taskTurn.has(watcher.id))) {
          let { event } = this.taskQueue.splice(queued, 1)[0];
          // One invocation of a coalescing watcher covers every event queued before it, with the newest.
          if (watcher.coalesceTaskEvents) {
            const key = subscription(watcher), newer = this.taskQueue.filter((item) => item.subscription === key).at(-1);
            if (newer) { event = newer.event; this.taskQueue = this.taskQueue.filter((item) => item.subscription !== key); }
          }
          this.taskTurn.add(watcher.id); work = (signal) => this.runTask(watcher, event, signal);
          input = taskInput;
        } else if (job && fieldChecks) {
          this.taskTurn.delete(watcher.id); work = (signal) => this.runCheck(watcher, job.raw, job.job, signal);
        }
      }
      if (!work) continue;
      this.admitted = watcher.id;
      const controller = new AbortController(), start = work;
      const promise = (async () => { await start(controller.signal); })().catch((error) => {
        if (!controller.signal.aborted && !this.lifetime.signal.aborted) this.log({ operation: 'watcher run', watcher: watcher.name, watcherId: watcher.id, error: describeFailure(error) });
      }).finally(() => {
        this.running.delete(watcher.id);
        if (this.running.size) return;
        clearInterval(this.poll); this.poll = undefined;
      });
      this.running.set(watcher.id, { input, key: input(watcher), controller, promise });
      // Settings changes cancel affected invocations; the lease is renewed while any run.
      this.poll ??= setInterval(() => {
        try {
          // Another process may have taken an expired lease: its scheduler runs these watchers now.
          if (!this.renew()) throw new Error('Field scheduler lease lost');
          this.reconcile(true);
        } catch { for (const run of this.running.values()) run.controller.abort(); }
      }, 100);
    }
  }
  /** After each await: still the same watcher settings, scheduler and lease. */
  private current(signal: AbortSignal): boolean {
    this.reconcile(true);
    return !signal.aborted && !this.lifetime.signal.aborted && this.leased();
  }
  private failure(run: { result: FieldResult } | { error: unknown }): string {
    if (!('error' in run)) return 'Watcher check failed';
    return run.error instanceof FieldHandlerFailure ? run.error.message : `Watcher check failed: ${describeFailure(run.error)}`;
  }
  private async runStartup(watcher: FieldWatcher, signal: AbortSignal): Promise<void> {
    const run = await this.invoke(watcher, { version: 1, scope: 'app', eventId: `startup:${this.owner}`, event: 'startup' }, signal);
    if (run && ('error' in run || run.result.state === 'error')) this.log({ watcher: watcher.name, watcherId: watcher.id, taskId: null, field: 'app:startup',
      reason: this.failure(run), lastSuccess: null, retryAt: null });
  }
  private async runTask(watcher: FieldWatcher, queued: TaskEvent, signal: AbortSignal): Promise<void> {
    const { id, taskId, event, fields } = queued;
    const run = await this.invoke(watcher, { version: 1, scope: 'task', eventId: String(id), event, taskId, fields }, signal);
    if (run && ('error' in run || run.result.state === 'error')) this.log({ watcher: watcher.name, watcherId: watcher.id, taskId, field: `task:${event}`,
      reason: this.failure(run), lastSuccess: null, retryAt: null });
  }
  /** `raw` is the saved job this check started from: intake or a reset meanwhile supersedes its outcome. */
  private async runCheck(watcher: FieldWatcher, raw: string, job: Job, signal: AbortSignal): Promise<void> {
    const event = job.event;
    const unchanged = () => (this.db.prepare('SELECT job FROM fw_jobs WHERE watcher_id=? AND task_id=? AND field=?')
      .get(job.watcherId, event.taskId, event.field) as Row | undefined)?.job === raw;
    const task = await this.note(['agent', 'get', String(event.taskId)]) as Task;
    // Intake or a reset meanwhile replaced this job: the newer one runs instead.
    if (!this.current(signal) || !unchanged()) return;
    const currentValue = task && ['active', 'in_progress'].includes(task.state) ? noteText(task, event.field) ?? null : null;
    if (event.value !== currentValue) {
      // agent get sees autosaves. Undo may restore this value without any event, so only
      // committed field history supersedes the job. Yield to other due checks meanwhile.
      this.transaction(() => {
        if (unchanged()) this.save({ ...job, due: Date.now() + 10_000 });
      });
      return;
    }
    if (unboundGitHub(watcher, job)) {
      delete job.result;
      delete job.checkedAt;
      job.githubHost = 'github.com';
    }
    const managerLaunch = builtinPR(watcher) && (event.field === 'PR' || event.field === 'PRs') && task?.worker_launch_id
      ? this.notes.managedDispatches().get(task.id) : undefined;
    if (managerLaunch && task.worker_launch_id !== managerLaunch) return;
    job.managerLaunch = managerLaunch;
    const begunAt = Date.now();
    const run = await this.invoke(watcher, {
      ...(managerLaunch ? { managerPR: true } : {}), ...(builtinPR(watcher) ? { reportCause: true, reportMerge: true } : {}),
      version: 1, eventId: `${event.id}:${event.field}`, taskId: event.taskId, field: event.field,
      event: job.checkedAt ? 'check' : event.event, value: event.value, previousValue: event.previousValue,
      ...(job.result ? { previousResult: job.result } : {}),
    }, signal);
    // Reconciled first: a cancellation by disabling also clears the watcher's saved state now.
    if (!this.current(signal) || !run) return;
    const causes = 'result' in run ? takeCauses(run.result) : {};
    if ('error' in run || run.result.state === 'error') {
      const retryAfterSeconds = 'result' in run ? run.result.recheckAfterSeconds ?? 0 : 0;
      job.failures = failedChecks(job) + 1; job.attempts++; job.stale = true;
      job.result ??= { state: 'error', summary: 'Field handler unavailable', display: { color: 'muted' } };
      job.due = Date.now() + Math.max(retryAfterSeconds, Math.min(3600, 30 * 2 ** Math.min(job.attempts - 1, 7))) * 1000;
      if (!this.transaction(() => unchanged() && (this.save(job), true))) return;
      this.changed();
      this.log({ watcher: watcher.name, watcherId: watcher.id, taskId: event.taskId, field: event.field,
        reason: 'result' in run ? 'Watcher reported unavailable data; check dependencies, authentication and connectivity' : this.failure(run),
        ...causes, lastSuccess: job.checkedAt ?? null, retryAt: new Date(job.due).toISOString() });
      return;
    }
    const result = run.result;
    const latest = await this.note(['agent', 'get', String(event.taskId)]) as Task;
    if (!this.current(signal)) return;
    if (latest?.updated_at !== task?.updated_at) return; // Includes remove/re-add (ABA); next tick drains new events.
    const itemsFailed = result.items?.some((item) => item.state === 'error');
    const saved = this.transaction(() => {
      if (!unchanged()) return false;
      if (event.value === null) { this.clear(job.watcherId, event.taskId, event.field); this.prunePRNotices(job.watcherId, event.taskId); return true; }
      const items = prResults(watcher, event.field, event.value, result);
      if (managerLaunch && items?.length) {
        if (latest.worker_launch_id !== managerLaunch || this.notes.managedDispatches().get(task.id) !== managerLaunch) return false;
        const local = LocalStore.open(this.notes.database);
        if (!local) throw new Error('Manager inbox unavailable');
        try { local.recordPRs(task.id, managerLaunch, items); } finally { local.close(); }
        // Keep provider metadata out of the worker context and subsequent
        // script inputs.
        delete result.observation;
        for (const item of items) delete item.observation;
      }
      // A closed PR can reopen and merge, even before report submission.
      if ((managerLaunch || builtinPR(watcher) && watcher.params.wakeOnMerge === true) && !result.recheckAfterSeconds
        && items?.some(item => item.state === 'closed')) result.recheckAfterSeconds = recheckSeconds(watcher);
      const managed = this.recordPRNotices(watcher, job, latest, result);
      const notification = result.notification;
      if (managed || !notification) this.db.prepare('DELETE FROM fw_notices WHERE watcher_id=? AND task_id=? AND field=?').run(job.watcherId, event.taskId, event.field);
      else if (notification.key !== job.result?.notification?.key || notification.message !== job.result?.notification?.message) {
        this.db.prepare('INSERT INTO fw_notices(watcher_id,task_id,field,id,message) VALUES (?,?,?,?,?) ON CONFLICT(watcher_id,task_id,field) DO UPDATE SET id=excluded.id,message=excluded.message')
          .run(job.watcherId, event.taskId, event.field, randomUUID(), notification.message);
      }
      this.save({ watcherId: job.watcherId, event, result, due: result.recheckAfterSeconds ? Date.now() + result.recheckAfterSeconds * 1000 : null,
        managerLaunch, githubHost: job.githubHost, fullPRs: builtinPR(watcher) || undefined,
        attempts: 0, failures: itemsFailed ? failedChecks(job) + 1 : 0, checkedAt: new Date().toISOString(), begunAt, stale: false });
      return true;
    });
    if (!saved) return;
    if (itemsFailed) {
      this.log({ watcher: watcher.name, watcherId: watcher.id, taskId: event.taskId, field: event.field,
        reason: 'Watcher reported unavailable data for some items', ...causes, lastSuccess: job.checkedAt ?? null,
        retryAt: new Date(Date.now() + (result.recheckAfterSeconds ?? 60) * 1000).toISOString() });
    }
    this.changed();
  }
  /** One invocation with the watcher's parameters and time limit; undefined when cancelled meanwhile. */
  private async invoke(watcher: FieldWatcher, input: Record<string, unknown>, signal: AbortSignal): Promise<{ result: FieldResult } | { error: unknown } | undefined> {
    // The cooldown counts from launching the script, not from preparing the check.
    this.started.set(watcher.id, Date.now());
    let outcome: { result: FieldResult } | { error: unknown };
    // Also pin the host for saved paths to older copies of the GitHub watcher.
    const env = watcher.name === 'GitHub PR' ? { ...process.env, GH_HOST: 'github.com', PINOTE_WATCHER_STATE_DIR: resolve(dirname(this.path)) } : process.env;
    try { outcome = { result: await runFieldHandler(watcher.path, { ...input, params: watcher.params }, signal, watcher.timeoutSeconds * 1000, env, builtinPR(watcher)) }; }
    catch (error) { outcome = { error }; }
    return signal.aborted ? undefined : outcome;
  }
  async close(): Promise<void> {
    this.lifetime.abort(); clearTimeout(this.timer);
    for (const run of this.running.values()) run.controller.abort();
    await this.work; await this.idle();
    this.notes.close();
    try { this.release(); } catch { /* Expires by itself. */ }
    this.db.close();
  }
}
