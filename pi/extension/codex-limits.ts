// Both Codex transports report a snapshot. Only keep the numeric account windows,
// never the event, HTTP headers, credentials or assistant text.
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir, getStateDir } from '../config-path.js';

type Sample = { seen: number; duration: number; reset: number; used: number };
const MINUTE = 60_000, MAX_WINDOW = 31 * 24 * 60 * MINUTE;
const file = () => join(getAgentDir(), 'pinote-codex-limits.db');
const numeric = (v: unknown) => typeof v === 'number' ? v : typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;

function sample(used: number, duration: number, reset: number, seen: number): Sample[] {
  return Number.isFinite(used) && used >= 0 && used <= 100 && Number.isSafeInteger(duration / MINUTE) && duration > 0 && duration <= MAX_WINDOW &&
    Number.isSafeInteger(reset) && reset > seen && reset <= seen + duration + 1000 ? [{ used, duration, reset, seen }] : [];
}

function diagnostic(action: string, error: unknown) {
  try {
    mkdirSync(getStateDir(), { recursive: true, mode: 0o700 });
    appendFileSync(join(getStateDir(), 'codex-limits.log'), `${new Date().toISOString()} Cannot ${action} limits: ${(error as NodeJS.ErrnoException).code ?? 'storage error'}\n`, { mode: 0o600 });
  } catch { /* Reporting is best effort too. */ }
}

function save(samples: Sample[], seen: number) {
  if (!samples.length) return;
  try {
    mkdirSync(getAgentDir(), { recursive: true, mode: 0o700 });
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(file());
    try {
      // Parallel agents replace one minute atomically. A single-window snapshot
      // must not resurrect the other window from an earlier plan.
      db.exec(`PRAGMA busy_timeout=100;
        CREATE TABLE IF NOT EXISTS limits(seen INTEGER, duration INTEGER, reset INTEGER, used REAL, PRIMARY KEY(seen,duration));
        BEGIN IMMEDIATE`);
      // Discard readings from before a clock correction, but not a newer reply
      // that another process committed while this one was waiting for the lock.
      db.prepare('DELETE FROM limits WHERE seen > ?').run(Math.max(seen, Date.now()));
      const last = db.prepare('SELECT * FROM limits WHERE seen = (SELECT max(seen) FROM limits)').all() as Sample[];
      if (!last.length || last[0].seen <= seen) {
        // A different reset or a decrease starts a new series, never a negative pace.
        for (const prior of last) {
          if (!samples.some(row => row.duration === prior.duration && row.reset === prior.reset && row.used >= prior.used)) {
            db.prepare('DELETE FROM limits WHERE duration = ?').run(prior.duration);
          }
        }
        db.prepare('DELETE FROM limits WHERE seen >= ?').run(seen - seen % MINUTE);
        const insert = db.prepare('INSERT OR REPLACE INTO limits VALUES(?,?,?,?)');
        for (const { duration, reset, used } of samples) insert.run(seen, duration, reset, used);
      }
      db.exec('COMMIT');
    } finally { db.close(); }
  } catch (error) { diagnostic('save', error); }
}

export function codexStream(data: unknown, seen = Date.now()) {
  if (!data || typeof data !== 'object' || !('type' in data) || data.type !== 'codex.rate_limits') return;
  if ('limit_id' in data && data.limit_id != null && data.limit_id !== 'codex') return;
  if (!('rate_limits' in data) || !data.rate_limits || typeof data.rate_limits !== 'object') return;
  const limits = data.rate_limits as Record<string, Record<string, unknown>>;
  save([limits.primary, limits.secondary].flatMap(w => w ?
    sample(numeric(w.used_percent), numeric(w.window_minutes) * MINUTE, numeric(w.reset_at) * 1000, seen) : []), seen);
}

export function codexHeaders(headers: Record<string, string>, seen = Date.now()) {
  save(['primary', 'secondary'].flatMap(slot => {
    const field = (key: string) => numeric(headers[`x-codex-${slot}-${key}`]);
    return sample(field('used-percent'), field('window-minutes') * MINUTE, field('reset-at') * 1000, seen);
  }), seen);
}

/** Histories of the current windows only, sorted shortest first. */
export function codexHistories(now: number): Sample[][] {
  if (!existsSync(file())) return [];
  try {
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(file(), { readOnly: true });
    try {
      const histories = new Map<number, Sample[]>();
      const rows = db.prepare('SELECT * FROM limits WHERE reset > ? AND seen <= ? ORDER BY duration, seen');
      for (const row of rows.iterate(now, now)) {
        const { used, duration, reset, seen } = row as Sample;
        const [valid] = sample(used, duration, reset, seen);
        if (!valid) continue;
        if (!histories.has(duration)) histories.set(duration, []);
        histories.get(duration)!.push(valid);
      }
      return [...histories.values()];
    } finally { db.close(); }
  } catch (error) { diagnostic('read', error); return []; }
}
