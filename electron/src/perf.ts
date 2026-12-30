// Performance log: one JSON object per line in perf.log. Events and fields: docs/development.md, "Performance log".
import { readFileSync } from 'node:fs';
import { appendFile, rename, stat } from 'node:fs/promises';
import { uptime } from 'node:os';
import type { PerfRecord } from './protocol.ts';

type Fields = Record<string, number | string | boolean | undefined>;
/** Events summarized every minute, with the duration from which a single case also gets its own line. */
const SLOW_MS = { ipc: 500, draw: 50, 'event-loop': 100, live: 50 };
export type SampledEvent = keyof typeof SLOW_MS;
type LoggedEvent = SampledEvent | 'startup' | 'backend' | 'refresh' | 'longtask' | 'input' | 'process' | 'dropped';
const SAMPLE_FIELDS = ['name', 'ms', 'slow', 'count', 'p50', 'p95', 'max', 'total'];
const FIELDS: Record<LoggedEvent, string[]> = {
  startup: ['ms', 'handshakeMs', 'readyMs', 'shownMs', 'listMs'],
  backend: ['call', 'op', 'result', 'ms', 'queueMs', 'runMs', 'spawnMs', 'parseMs', 'bytes', 'startupMs', 'lockMs', 'dispatchMs', 'writeMs', 'exitMs'],
  refresh: ['ms', 'snapshotMs', 'processMs', 'completionsMs', 'drawMs', 'tasks', 'reads', 'ok'],
  longtask: ['ms'], input: ['name', 'ms', 'delayMs', 'handlerMs'],
  ipc: SAMPLE_FIELDS, draw: SAMPLE_FIELDS, 'event-loop': SAMPLE_FIELDS, live: SAMPLE_FIELDS,
  process: ['type', 'pid', 'cpuPercent', 'memoryKb'], dropped: ['count'],
};
const MAX_PENDING = 20_000;
/** A summary also counts its durations by rounded value, each this factor above the last, so that a report can combine minutes. */
const STEP = 1.1;
/** Fields the page may send, by event. Their values are numbers or booleans. */
const PAGE_FIELDS: Record<PerfRecord['event'], string[]> = {
  'first-list': [], draw: ['ms'], longtask: FIELDS.longtask, input: ['ms', 'delayMs', 'handlerMs'], refresh: FIELDS.refresh,
};
const PAGE_NAMES = ['tasks', 'toolbar', 'click', 'auxclick', 'contextmenu', 'dblclick', 'keydown', 'keypress', 'keyup', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend'];

/** Nothing here throws or rejects. A string outside `names` is logged as "other", so no task content can get in. */
export function perfLog({ version, run, names, failed, limit = 5_000_000 }: {
  version: string; run: string; names: Iterable<string>; failed(error: unknown): void; limit?: number;
}) {
  const known = new Set([...PAGE_NAMES, ...names]);
  const groups = new Map<string, { event: SampledEvent; name?: string; values: number[] }>();
  let path = '', pending: string[] = [], dropped = 0, size: number | undefined;
  let writing: Promise<void> | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  const round = (ms: number) => Math.round(ms * 100) / 100;
  const push = (event: LoggedEvent, fields: Fields, time: number, buckets?: Record<string, number>) => {
    // Before the file is known, or while the disk is slow.
    if (pending.length >= MAX_PENDING) { dropped++; return; }
    const clean: Fields = {};
    for (const key of FIELDS[event]) {
      const value = fields[key];
      if (typeof value === 'number' && Number.isFinite(value)) clean[key] = round(value);
      else if (typeof value === 'boolean') clean[key] = value;
      else if (typeof value === 'string') clean[key] = known.has(value) ? value : 'other';
    }
    pending.push(JSON.stringify({ time: new Date(time).toISOString(), version, run, event, ...clean, buckets }) + '\n');
    if (path) timer ??= setTimeout(() => void flush(), 5000).unref();
  };
  const rotate = async () => {
    for (let index = 3; index > 0; index--) {
      await rename(index === 1 ? path : `${path}.${index - 1}`, `${path}.${index}`).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    size = 0;
  };
  const write = async () => {
    try {
      size ??= await stat(path).then(file => file.size, error => { if (error.code === 'ENOENT') return 0; throw error; });
      while (pending.length || dropped) {
        if (!pending.length) { const count = dropped; dropped = 0; push('dropped', { count }, Date.now()); }
        let count = 0, bytes = 0;
        for (const line of pending) {
          const length = Buffer.byteLength(line);
          if (size + bytes + length > limit) break;
          bytes += length; count++;
        }
        if (!count && size) { await rotate(); continue; }
        const batch = pending.splice(0, count || 1).join('');
        await appendFile(path, batch, { mode: 0o600 });
        size += Buffer.byteLength(batch);
      }
    } catch (error) {
      pending = []; size = undefined;
      try { failed(error); } catch { /* Diagnostics must never interfere with the app. */ }
    }
  };
  const flush = () => {
    clearTimeout(timer); timer = undefined;
    if (!path) return Promise.resolve();
    return writing ??= write().finally(() => { writing = undefined; });
  };
  const record = (event: LoggedEvent, fields: Fields, time = Date.now()) => push(event, fields, time);
  const sample = (event: SampledEvent, ms: number, name?: string, time = Date.now()) => {
    if (name !== undefined && !known.has(name)) name = 'other';
    const key = `${event} ${name}`, group = groups.get(key);
    if (group) group.values.push(ms); else groups.set(key, { event, name, values: [ms] });
    if (ms >= SLOW_MS[event]) record(event, { name, ms, slow: true }, time);
  };
  return {
    /** Lines wait in memory until this names their file. */
    open(file: string) { path = file; void flush(); },
    record, sample, flush,
    allow(more: string[]) { for (const name of more) known.add(name); },
    /** Validates what the page sent; returns when its first task list was drawn, if that is among it. */
    fromPage(records: unknown): number | undefined {
      let first: number | undefined;
      for (const item of Array.isArray(records) ? records.slice(0, 5000) : []) {
        const { event, time, name, fields } = (item ?? {}) as PerfRecord;
        if (typeof event !== 'string' || !Object.hasOwn(PAGE_FIELDS, event) || typeof time !== 'number' || !(Math.abs(time) < 8e15) || !fields || typeof fields !== 'object') continue;
        const values: Fields = {};
        for (const key of PAGE_FIELDS[event]) {
          const value = fields[key];
          if (key === 'ok' ? typeof value === 'boolean' : typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER) values[key] = value;
        }
        if (event !== 'first-list' && values.ms === undefined) continue;
        const label = typeof name === 'string' ? name : undefined;
        if (event === 'first-list') first ??= time;
        else if (event !== 'draw') record(event, { name: label, ...values }, time);
        else sample(event, values.ms as number, label, time);
      }
      return first;
    },
    summarize() {
      for (const { event, name, values } of groups.values()) {
        values.sort((a, b) => a - b);
        const at = (share: number) => values[Math.ceil(values.length * share) - 1], buckets: Record<string, number> = {};
        for (const ms of values) { const bucket = round(STEP ** Math.round(Math.log(Math.max(ms, 0.01)) / Math.log(STEP))); buckets[bucket] = (buckets[bucket] ?? 0) + 1; }
        push(event, { name, count: values.length, p50: at(0.5), p95: at(0.95), max: values.at(-1), total: values.reduce((sum, ms) => sum + ms, 0) }, Date.now(), buckets);
      }
      groups.clear();
    },
  };
}

/** Milliseconds since this process started, before Electron ran any of our code. */
export function processAge(created: number | null): number {
  // Electron's own creation time can be half a second off on Linux; the kernel's is exact to 10 ms.
  try {
    const stat = readFileSync('/proc/self/stat', 'latin1');
    const age = (uptime() - Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]) / 100) * 1000;
    if (Number.isFinite(age)) return Math.max(0, age);
  } catch { /* Not on Linux. */ }
  return created == null ? process.uptime() * 1000 : Math.max(0, Date.now() - created);
}

/** The same object, with each synchronous method call timed by name. Calls between its methods count once, in the outer one. */
export function timedMethods<T extends object>(target: T, done: (name: string, ms: number) => void): T {
  return new Proxy(target, { get(object, key) {
    const value: unknown = Reflect.get(object, key);
    if (typeof value !== 'function') return value;
    return (...args: unknown[]) => {
      const started = performance.now();
      try { return value.apply(object, args); } finally { done(String(key), performance.now() - started); }
    };
  } });
}
