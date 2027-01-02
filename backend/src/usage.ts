// Provider readings determine account limits. Session metadata explains local use.
import { codexHistories } from '../../pi/extension/codex-limits.ts';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getAgentDir } from '../../pi/config-path.js';
import { LocalStore } from '../../pi/extension/local-store.ts';
import { checkCancelled, log, type Paths } from './runtime.ts';
import { Store } from './store.ts';

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, WEEK = 7 * DAY;
/** Agents, models and the 5h pace count this many minutes back by default. */
const RECENT = 30;
/** An older reading is out of date once Claude was used after it. */
const FRESH = 15 * MINUTE;

/** Percentages are 0 to 100, times are epoch milliseconds, paces are percent per hour. */
export type Forecast = { likely: number; low: number; high: number; pace: number; safe: number; runsOut: number | null };
export type UsageLimit = { used: number; reset: number; seen: number; start: number; full: boolean; stale: boolean;
  forecast: Forecast | null; points: [at: number, used: number][] };
/** `share` is a percent of the recent local use. */
/** `needs_input`: from backends before 0.136.0 only. */
export type UsageAgent = { task: number | null; title: string | null; state: 'working' | 'needs_input' | 'idle'; model: string; context: number; share: number };
export type UsageShare = { name: string | null; share: number };
export type Usage = {
  now: number; limits: UsageLimit[];
  agents: UsageAgent[];
  /** Use in the last `minutes`, which the agents' shares and the 5h pace count too. */
  recent: { minutes: number; models: UsageShare[] };
  /** The last seven days; null without any recorded use. */
  week: { hits: number; windowsLeft: number | null; children?: number; cached: number; models: UsageShare[]; tags: UsageShare[]; untagged: number; untracked: number; hours: number[] } | null;
};
export type ClaudeUsage = Omit<Usage, 'limits'> & { five: UsageLimit | null; seven: UsageLimit | null };
type Reading = { used: number; reset: number; seen: number };
type Use = { at: number; weight: number };

/** Relative API prices: Anthropic does not publish how tokens count towards the limits. */
const weigh = (input: number, output: number, read: number, write: number) => input + 5 * output + 0.1 * read + 1.25 * write;
const amount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
const total = (uses: Use[], from: number) => uses.reduce((sum, use) => use.at >= from ? sum + use.weight : sum, 0);

function reading(key: '5h' | '7d', duration: number, now: number): Reading | null {
  let value;
  try { value = JSON.parse(readFileSync(join(getAgentDir(), `review-usage-${key}.json`), 'utf8')); } catch { return null; }
  const { used, reset, seen } = value ?? {};
  if (![used, reset, seen].every(Number.isFinite) || used < 0 || used > 1 || reset <= seen || reset * 1000 > seen * 1000 + duration) return null;
  // A window that has ended says nothing about the next one.
  return reset * 1000 > now && seen * 1000 <= now + MINUTE ? { used: used * 100, reset: reset * 1000, seen: seen * 1000 } : null;
}

/** Usage at the reset if the recent pace goes on. The range spans the other plausible paces. */
export function forecast(used: number, start: number, reset: number, now: number, uses: Use[], spans: number[]): Forecast | null {
  const elapsed = now - start, left = (reset - now) / HOUR;
  // One whole percent, the precision of a reading, is too coarse a base this early.
  if (used < 3 || elapsed < (reset - start) / 20 || left <= 0) return null;
  const average = used / (elapsed / HOUR), whole = total(uses, start);
  const paces = whole ? spans.map(span => {
    const length = Math.min(span, elapsed);
    return used * total(uses, now - length) / whole / (length / HOUR);
  }) : [];
  return projection(used, now, reset, [...paces, average]);
}

function projection(used: number, now: number, reset: number, paces: number[]): Forecast {
  const pace = paces[0], left = (reset - now) / HOUR, at = paces.map(value => used + value * left);
  return { likely: used + pace * left, low: Math.min(...at), high: Math.max(...at), pace, safe: (100 - used) / left,
    runsOut: pace * left > 100 - used ? now + (100 - used) / pace * HOUR : null };
}

/** Codex pace is a delta between readings, never a conversion from local tokens or prices. */
function codexLimits(now: number, span: number): UsageLimit[] {
  return codexHistories(now).map(history => {
    const { duration, reset, seen, used } = history.at(-1)!, full = used >= 100, stale = !full && now - seen > FRESH;
    const lookback = duration > DAY ? DAY : span;
    // Allow irregular replies even at the shortest (five-minute) setting.
    const minimum = Math.min(5 * MINUTE, lookback / 2, duration / 10);
    const recent = history.find(row => row.seen >= seen - lookback && seen - row.seen >= minimum);
    const first = history[0];
    let forecast: Forecast | null = null;
    if (!full && !stale && seen - first.seen >= minimum && used - first.used >= 1) {
      const pace = (row: Reading) => (used - row.used) * HOUR / (seen - row.seen);
      forecast = projection(used, now, reset, [pace(recent ?? first), pace(first)]);
    }
    const stride = Math.ceil(history.length / 100);
    const points: [number, number][] = history.filter((_, i) => i % stride === 0 || i === history.length - 1).map(row => [row.seen, row.used]);
    return { start: reset - duration, reset, used, seen, full, stale, points, forecast };
  });
}

function limit(value: Reading | null, duration: number, now: number, uses: Use[], spans: number[], refused: number[]): UsageLimit | null {
  if (!value) return null;
  const { reset, seen } = value, start = reset - duration;
  const full = value.used >= 99.5 || refused.some(at => Math.abs(at - reset) < 5 * MINUTE), used = full ? 100 : value.used;
  // A reply is recorded a moment after its reading.
  const stale = !full && now - seen > FRESH && uses.some(use => use.at > seen + MINUTE);
  const until = stale ? seen : now, own = uses.filter(use => use.at >= start && use.at <= until), whole = total(own, start);
  const points: [number, number][] = [[start, 0]], step = duration / 84;
  let sum = 0, next = 0;
  if (whole) for (let at = start + step; at < until; at += step) {
    while (next < own.length && own[next].at <= at) sum += own[next++].weight;
    points.push([Math.round(at), sum / whole * used]);
  }
  points.push([until, used]);
  return { used, reset, seen, start, full, stale, forecast: full || stale ? null : forecast(used, start, reset, now, own, spans), points };
}

/** Calls `each` with every complete line after `from` that holds one of `marks`; returns where the last line ended. */
function readLines(path: string, from: number, marks: Buffer[], each: (line: Buffer) => void): number {
  const fd = openSync(path, 'r');
  try {
    let rest = Buffer.alloc(0), end = from;
    const chunk = Buffer.allocUnsafe(1 << 20);
    for (let position = from; ;) {
      const size = readSync(fd, chunk, 0, chunk.length, position);
      if (!size) return end;
      position += size;
      const last = chunk.subarray(0, size).lastIndexOf(10);
      if (last < 0) { rest = Buffer.concat([rest, chunk.subarray(0, size)]); continue; }
      const data = Buffer.concat([rest, chunk.subarray(0, last + 1)]);
      rest = Buffer.from(chunk.subarray(last + 1, size)); end += data.length;
      // Most of these files is message text: jump from mark to mark instead of looking at every line.
      const found = marks.map(mark => data.indexOf(mark));
      for (let at; (at = Math.min(...found.filter(index => index >= 0))) < Infinity;) {
        const stop = data.indexOf(10, at);
        each(data.subarray(data.lastIndexOf(10, at) + 1, stop));
        for (const [i, mark] of marks.entries()) if (found[i] >= 0 && found[i] < stop) found[i] = data.indexOf(mark, stop);
      }
    }
  } finally { closeSync(fd); }
}
const usageMark = Buffer.from('"usage"'), quotaMark = Buffer.from('"quotaLimits"'), modelMark = Buffer.from('"model_change"');
function parse(line: Buffer): any { try { return JSON.parse(line.toString('utf8')); } catch { return null; } }

const linksToFolder = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };
const claudeLogs = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
/** Token counts read so far. Only the new end of each file is read again; deleting this file only costs one full read. */
function openCache(paths: Paths): DatabaseSync {
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  // Another Claude or Pi configuration can be another account, and both can be in use at once.
  // Reuse the old database to keep aging out Claude metadata. Pi needs its own
  // offsets: the old scanner skipped Codex and older backends still use files/pi.
  const source = createHash('sha256').update(JSON.stringify([claudeLogs(), getAgentDir()])).digest('hex').slice(0, 8);
  const db = new DatabaseSync(join(paths.state, `claude-usage-${source}.db`));
  try {
    db.exec(`PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS claude (id TEXT PRIMARY KEY, at INTEGER NOT NULL, model TEXT NOT NULL, weight REAL NOT NULL, read INTEGER NOT NULL, input INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS pi_files (path TEXT PRIMARY KEY, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS activity (id TEXT PRIMARY KEY, provider TEXT NOT NULL, session TEXT NOT NULL, child INTEGER NOT NULL, at INTEGER NOT NULL, model TEXT NOT NULL, weight REAL NOT NULL, context INTEGER NOT NULL, read INTEGER NOT NULL, input INTEGER NOT NULL, logged INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS refused (kind TEXT NOT NULL, reset INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(kind, reset)) WITHOUT ROWID;`);
    return db;
  } catch (error) { db.close(); throw error; }
}

function scan(db: DatabaseSync, now: number, codex: boolean): void {
  const started = Date.now(), agent = getAgentDir(), since = now - WEEK - HOUR;
  const claude = db.prepare('INSERT OR IGNORE INTO claude VALUES(?,?,?,?,?,?)'), pi = db.prepare('INSERT OR IGNORE INTO activity VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  const refused = db.prepare('INSERT OR IGNORE INTO refused VALUES(?,?,?)');
  const claudeLine = (line: Buffer) => {
    const entry = parse(line), at = Date.parse(entry?.timestamp), quota = entry?.quotaLimits;
    if (!(at >= since)) return;
    if (typeof quota?.rateLimitType === 'string' && Number.isFinite(quota.resetsAt)) refused.run(quota.rateLimitType, Math.round(quota.resetsAt * 1000), at);
    const { id, model, usage } = entry.message ?? {};
    if (entry.type !== 'assistant' || typeof id !== 'string' || typeof model !== 'string' || !model.startsWith('claude') || !usage) return;
    const [input, output, read, write] = [usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens].map(amount);
    claude.run(id, at, model.replace(/\[.*$/, ''), weigh(input, output, read, write), read, input + write);
  };
  const children = join(agent, 'pi-child', 'sessions');
  const piLine = (path: string) => {
    // A Pi Child task counts for the session that started it.
    const child = path.startsWith(children + sep);
    const session = child ? path.slice(children.length + 1).split(sep, 1)[0] : basename(path, '.jsonl').replace(/^.*_/, '');
    return (line: Buffer) => {
      const entry = parse(line), at = Date.parse(entry?.timestamp);
      if (!(at >= since) || typeof entry.id !== 'string') return;
      const change = entry.type === 'model_change', separate = entry.type === 'usage';
      if (!change && !separate && !(entry.type === 'message' && entry.message?.role === 'assistant')) return;
      const source = change || separate ? entry : entry.message, model = change ? source.modelId : source.model;
      if (typeof model !== 'string' || (!change && !source.usage)) return;
      const provider = source.provider === 'openai-codex' ? 'codex' : model.startsWith('claude') ? 'claude' : 'other';
      // Other providers still end a session's previous model, but have no statistics here.
      if (provider === 'other' && (child || separate)) return;
      const usage = change || provider === 'other' ? {} : source.usage;
      const [input, output, read, write] = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].map(amount);
      const tokens = input + output + read + write;
      // Forks repeat earlier entries with their IDs and times. A usage entry has no context of its own.
      pi.run(`${entry.id} ${at}`, provider, session, Number(child), at, provider === 'other' ? '' : model.replace(/\[.*$/, ''),
        provider === 'codex' ? tokens : weigh(input, output, read, write), separate ? -1 : tokens, read, input + write,
        Number(source.provider === 'claude-bridge'));
    };
  };
  const offsets = (table: 'files' | 'pi_files') => ({
    known: new Map(db.prepare(`SELECT path,size FROM ${table}`).all().map(row => [String(row.path), Number(row.size)])),
    save: db.prepare(`INSERT OR REPLACE INTO ${table} VALUES(?,?)`),
    forget: db.prepare(`DELETE FROM ${table} WHERE path=?`),
  });
  const logs = offsets('files'), sessions = offsets('pi_files');
  const current = new Set<string>();
  let files = 0, bytes = 0, failed = 0;
  for (const [root, marks, reader] of [[claudeLogs(), [usageMark, quotaMark], () => claudeLine], [join(agent, 'sessions'), [usageMark, modelMark], piLine], [children, [usageMark, modelMark], piLine]] as const) {
    const index = root === claudeLogs() ? logs : sessions, { known, save } = index;
    // Codex only needs to expire paths already cached for Claude.
    if (codex && index === logs) {
      for (const path of known.keys()) {
        try { if (statSync(path).mtimeMs >= since) current.add(path); } catch { /* Gone. */ }
      }
      continue;
    }
    const found: [name: string, path: string][] = [], folders = [root];
    // Entries tell files from folders; a recursive listing looks each of them up again.
    for (const folder of folders) {
      try {
        for (const entry of readdirSync(folder, { withFileTypes: true })) {
          const path = folder + sep + entry.name;
          if (entry.isDirectory() || entry.isSymbolicLink() && linksToFolder(path)) folders.push(path);
          else if (entry.name.endsWith('.jsonl')) found.push([entry.name, path]);
        }
      } catch { /* Unreadable or gone. */ }
    }
    // Pi names start with the time: an original is read before its forks.
    for (const [, path] of found.sort(([a], [b]) => a < b ? -1 : 1)) {
      try {
        const { size, mtimeMs } = statSync(path), from = known.get(path) ?? 0;
        if (mtimeMs < since) continue;
        current.add(path);
        if (size === from) continue;
        checkCancelled();
        // Each file commits on its own, so an interrupted first read goes on where it stopped.
        db.exec('BEGIN IMMEDIATE');
        try { save.run(path, readLines(path, size < from ? 0 : from, [...marks], reader(path))); db.exec('COMMIT'); }
        catch (error) { db.exec('ROLLBACK'); throw error; }
        files++; bytes += size < from ? size : size - from;
      } catch (error) { checkCancelled(); failed++; if (failed === 1) log('warning', `Usage: cannot read a session file (${(error as NodeJS.ErrnoException).code ?? (error as Error).name}).`); }
    }
  }
  // Deleted files and those a week old leave no path behind.
  for (const { known, forget } of [logs, sessions]) for (const path of known.keys()) if (!current.has(path)) forget.run(path);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pi'").get()) db.prepare('DELETE FROM pi WHERE at<?').run(since);
  db.prepare('DELETE FROM claude WHERE at<?').run(since); db.prepare('DELETE FROM activity WHERE at<?').run(since); db.prepare('DELETE FROM refused WHERE at<?').run(since);
  if (failed || Date.now() - started > 2000) log('info', `Usage: read ${files} files, ${bytes} bytes in ${Date.now() - started} ms; ${failed} failed.`);
}

const shares = (weights: Map<string | null, number>, whole: number): UsageShare[] =>
  [...weights].map(([name, weight]) => ({ name, share: weight / whole * 100 })).sort((a, b) => b.share - a.share);
const add = <K>(map: Map<K, number>, key: K, weight: number) => map.set(key, (map.get(key) ?? 0) + weight);

/** Keep the original bridge response for older Electron versions. */
export function claudeUsage(paths: Paths, now = Date.now(), minutes = RECENT): ClaudeUsage {
  const { limits, ...usage } = accountUsage(paths, 'claude', now, minutes);
  const window = (duration: number) => limits.find(limit => limit.reset - limit.start === duration) ?? null;
  return { ...usage, five: window(5 * HOUR), seven: window(WEEK) };
}

export function accountUsage(paths: Paths, provider: 'codex' | 'claude', now = Date.now(), minutes = RECENT): Usage {
  const codex = provider === 'codex';
  const span = minutes * MINUTE;
  const db = openCache(paths);
  try {
    scan(db, now, codex);
    db.exec('BEGIN'); // All reads see the same rows.
    const claude = codex ? [] : db.prepare('SELECT at,model,weight,read,input FROM claude WHERE at<=? ORDER BY at').all(now) as { at: number; model: string; weight: number; read: number; input: number }[];
    const pi = db.prepare('SELECT session,child,at,model,weight,read,input,logged FROM activity WHERE provider=? AND weight AND at<=? ORDER BY at').all(provider, now) as { session: string; child: number; at: number; model: string; weight: number; read: number; input: number; logged: number }[];
    const refused = (kind: string) => codex ? [] : db.prepare('SELECT reset FROM refused WHERE kind=? AND at>=?').all(kind, now - WEEK).map(row => Number(row.reset));
    const hits = refused('five_hour');
    // Claude's session files hold most of Pi's replies too, with the same token counts. They can be missing, though.
    const tokens = (use: { weight: number; read: number; input: number }) => `${use.weight} ${use.read} ${use.input}`, logged = new Set(claude.map(tokens));
    const all = [...claude, ...pi.filter(use => !use.logged || !logged.has(tokens(use)))].sort((a, b) => a.at - b.at);
    const five = codex ? null : limit(reading('5h', 5 * HOUR, now), 5 * HOUR, now, all, [span], hits);
    const seven = codex ? null : limit(reading('7d', WEEK, now), WEEK, now, all, [DAY, 2 * DAY], refused('seven_day'));

    const limits = codex ? codexLimits(now, span) : [five, seven].filter(value => value !== null);

    const { open, runs, assigned } = LocalStore.sessionTasks(paths.database, now - WEEK);
    const store = new Store(paths.database, { timeout: 0.1 });
    let notes: Map<number, any>;
    try { notes = new Map(store.query('SELECT id,text,tag FROM notes').map(row => [Number(row.id), row])); } finally { store.close(); }

    const sessions = db.prepare('SELECT provider,session,model,context FROM activity WHERE NOT child AND context>=0 AND at<=? AND session IN (SELECT value FROM json_each(?)) ORDER BY at')
      .all(now, JSON.stringify(open.map(({ session }) => session))) as { provider: string; session: string; model: string; context: number }[];
    db.exec('COMMIT');
    const recent = new Map<string, number>(), last = new Map<string, typeof sessions[number]>();
    for (const use of pi) if (use.at >= now - span) add(recent, use.session, use.weight);
    // Decide which dashboard owns an open agent before filtering by provider.
    for (const use of sessions) {
      const prior = last.get(use.session);
      if (use.context || prior?.provider !== use.provider || prior.model !== use.model) last.set(use.session, use);
    }
    const recentTotal = Math.max(total(all, now - span), total(pi, now - span));
    const recentModels = new Map<string | null, number>();
    for (const use of all) if (use.weight && use.at >= now - span) add(recentModels, use.model, use.weight);
    const lately = { minutes, models: shares(recentModels, total(all, now - span)) };
    const agents = open.flatMap(({ session, task, working }): UsageAgent[] => {
      const use = last.get(session), note = task === null ? undefined : notes.get(task);
      if (use?.provider !== provider) return [];
      return [{ task: note ? task : null, title: note ? note.text.split('\n', 1)[0].slice(0, 1000) : null, model: use.model, context: use.context,
        state: working ? 'working' : 'idle',
        share: recentTotal ? (recent.get(session) ?? 0) / recentTotal * 100 : 0 }];
    }).sort((a, b) => b.share - a.share || Number(a.state === 'idle') - Number(b.state === 'idle'));

    const week = all.filter(use => use.at >= now - WEEK), piWeek = pi.filter(use => use.at >= now - WEEK);
    const whole = Math.max(total(week, 0), total(piWeek, 0));
    const modelTotal = total(week, 0);
    if (!modelTotal) return { now, limits, agents, recent: lately, week: null };
    const models = new Map<string | null, number>(), tags = new Map<string | null, number>(), hours = Array<number>(24).fill(0);
    for (const use of week) { add(models, use.model, use.weight); hours[new Date(use.at).getHours()] += use.weight; }
    let untagged = 0, tracked = 0, children = 0;
    for (const use of piWeek) {
      if (use.child) children += use.weight;
      // An agent that a Manager launched had one task throughout; other sessions count for a task only while they worked on it.
      const task = assigned.get(use.session) ?? runs.get(use.session)?.filter(run => run.started <= use.at && use.at <= run.finished).at(-1)?.task, note = task === undefined ? undefined : notes.get(task);
      if (!note) continue;
      tracked += use.weight;
      if (note.tag === null) untagged += use.weight; else add(tags, note.tag, use.weight);
    }
    const read = week.reduce((sum, use) => sum + use.read, 0), fed = week.reduce((sum, use) => sum + use.read + use.input, 0);
    // How much one full 5h window takes from the week, by tokens. Too coarse until both limits show some use.
    const window = five && five.used >= 10 && !five.stale ? total(all, five.start) / five.used : 0, weekly = seven && seven.used >= 5 && !seven.stale ? total(all, seven.start) / seven.used : 0;
    return { now, limits, agents, recent: lately, week: { hits: hits.length, windowsLeft: window && weekly && seven ? (100 - seven.used) * weekly / (window * 100) : null,
      ...(codex && { children: children / whole * 100 }), cached: fed ? read / fed * 100 : 0, models: shares(models, modelTotal), tags: shares(tags, whole), untagged: untagged / whole * 100, untracked: (whole - tracked) / whole * 100,
      hours: hours.map(weight => weight / modelTotal * 100) } };
  } finally { db.close(); }
}
