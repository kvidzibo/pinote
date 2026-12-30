// Summarizes the desktop's performance log. Events and fields: docs/development.md, "Performance log".
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const USAGE = `Usage: node perf-report.mjs [--since TIME] [--until TIME] [--compare OLD NEW] [PERF_LOG]
TIME is a date such as 2026-12-30T09:00, or an age such as 90m, 12h or 7d.
OLD and NEW are app versions. Without PERF_LOG, the most recently written one is read, with its rotated files.`;
const fail = message => { console.error(`${message}\n${USAGE}`); process.exit(2); };
const args = (() => {
  try { return parseArgs({ allowPositionals: true, options: { since: { type: 'string' }, until: { type: 'string' }, compare: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } }); }
  catch (error) { return fail(error.message); }
})();
if (args.values.help) { console.log(USAGE); process.exit(0); }
const versions = args.values.compare ? args.positionals.splice(0, 2) : undefined;
if (versions && versions.length < 2) fail('--compare needs two versions.');
if (args.positionals.length > 1) fail('Give one log file.');
const when = (value, otherwise) => {
  if (value === undefined) return otherwise;
  const age = /^(\d+)([mhd])$/.exec(value), time = age ? Date.now() - age[1] * { m: 60e3, h: 3600e3, d: 86400e3 }[age[2]] : Date.parse(value);
  return Number.isNaN(time) ? fail(`Invalid time: ${value}`) : time;
};
const since = when(args.values.since, -Infinity), until = when(args.values.until, Infinity);
function newestLog() {
  const root = join(process.env.XDG_STATE_HOME?.startsWith('/') ? process.env.XDG_STATE_HOME : join(homedir(), '.local/state'), 'pinote/electron');
  const logs = (existsSync(root) ? readdirSync(root) : []).map(name => join(root, name, 'perf.log')).filter(path => existsSync(path));
  return logs.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? fail('No perf.log found.');
}
const path = args.positionals[0] ?? newestLog();
if (!existsSync(path)) fail(`No such file: ${path}`);

let unreadable = 0;
const records = [];
for (const file of [3, 2, 1].map(index => `${path}.${index}`).filter(file => existsSync(file)).concat(path)) {
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try { const record = JSON.parse(line), time = Date.parse(record.time); if (time >= since && time <= until) records.push(record); } catch { unreadable++; }
  }
}

/** Rows by event: durations with how often each occurred. Summaries hold rounded ones. */
function collect(version) {
  const rows = new Map();
  const add = (key, ms, times = 1) => {
    if (!Number.isFinite(ms) || ms < 0) return;
    const row = rows.get(key) ?? { values: [], count: 0, total: 0, max: 0 };
    row.values.push([ms, times]); row.count += times; row.total += ms * times; row.max = Math.max(row.max, ms); rows.set(key, row);
  };
  for (const record of records) {
    if (version && record.version !== version || record.slow || record.event === 'process') continue;
    const key = [record.event, record.op ?? record.name].filter(Boolean).join(' ');
    if (record.buckets) {
      const before = rows.get(key), total = (before?.total ?? 0) + record.total, max = Math.max(before?.max ?? 0, record.max);
      for (const [ms, times] of Object.entries(record.buckets)) add(key, Number(ms), times);
      Object.assign(rows.get(key), { total, max });
    } else if (record.ms !== undefined) add(key, record.ms);
    for (const [field, value] of Object.entries(record)) if (field.endsWith('Ms')) add(`${key} · ${field}`, value);
  }
  for (const row of rows.values()) {
    row.values.sort((a, b) => a[0] - b[0]);
    const at = share => { let left = Math.ceil(row.count * share); return Math.min(row.max, row.values.find(([, times]) => (left -= times) <= 0)[0]); };
    row.p50 = at(0.5); row.p95 = at(0.95);
  }
  return rows;
}
const ms = value => value === undefined ? '-' : value.toFixed(value < 100 ? 1 : 0);
function table(head, lines) {
  const widths = head.map((title, column) => Math.max(title.length, ...lines.map(line => line[column].length)));
  for (const line of [head, ...lines]) console.log(line.map((cell, column) => column ? cell.padStart(widths[column]) : cell.padEnd(widths[column])).join('  '));
}

console.log(path);
if (!records.length) { console.log('No entries in this time range.'); process.exit(0); }
const found = [...new Set(records.map(record => record.version))];
records.sort((a, b) => a.time.localeCompare(b.time));
console.log(`${records.length} entries, ${records[0].time} to ${records.at(-1).time}, versions ${found.join(', ')}`);
for (const version of versions ?? []) if (!found.includes(version)) fail(`No entries of version ${version}.`);
console.log('\nDurations in ms. Parts of an event are marked with ·');
if (versions) {
  const [before, after] = versions.map(collect), change = (a, b) => a > 0 && b !== undefined ? `${b >= a ? '+' : ''}${Math.round((b / a - 1) * 100)}%` : '-';
  table(['event', ...['count', 'p50', 'p95', 'max', 'total'].flatMap(name => versions.map(version => `${name} ${version}`)), 'p50 change', 'p95 change'],
    [...new Set([...before.keys(), ...after.keys()])].sort().map(key => {
      const a = before.get(key), b = after.get(key);
      return [key, String(a?.count ?? 0), String(b?.count ?? 0), ...['p50', 'p95', 'max', 'total'].flatMap(name => [ms(a?.[name]), ms(b?.[name])]), change(a?.p50, b?.p50), change(a?.p95, b?.p95)];
    }));
} else {
  table(['event', 'count', 'p50', 'p95', 'max', 'total'], [...collect()].sort(([a], [b]) => a < b ? -1 : 1).map(([key, row]) => [key, String(row.count), ms(row.p50), ms(row.p95), ms(row.max), ms(row.total)]));
}

const shown = versions ? records.filter(record => versions.includes(record.version)) : records;
const usage = Map.groupBy(shown.filter(record => record.event === 'process'), record => versions ? `${record.type} ${record.version}` : record.type);
if (usage.size) {
  console.log('\nProcesses, sampled every minute');
  const middle = values => values.sort((a, b) => a - b)[Math.ceil(values.length / 2) - 1];
  table(['process', 'samples', 'CPU % p50', 'CPU % max', 'MB p50', 'MB max'], [...usage].sort(([a], [b]) => a < b ? -1 : 1).map(([type, list]) => {
    const cpu = list.map(record => record.cpuPercent), memory = list.map(record => record.memoryKb / 1024);
    return [type, String(list.length), middle(cpu).toFixed(1), Math.max(...cpu).toFixed(1), middle(memory).toFixed(0), Math.max(...memory).toFixed(0)];
  }));
}
console.log('\nSlowest cases');
for (const { time, version, run, event, op, name, ms: took, slow, ...rest } of shown.filter(record => !record.buckets && Number.isFinite(record.ms)).sort((a, b) => b.ms - a.ms).slice(0, 20)) {
  console.log([`${ms(took)} ms`.padStart(10), time, version, run, [event, op ?? name].filter(Boolean).join(' '), ...Object.entries(rest).map(([key, value]) => `${key}=${value}`)].join('  '));
}
const dropped = records.reduce((sum, record) => sum + (record.event === 'dropped' ? record.count : 0), 0);
if (dropped) console.log(`\n${dropped} entries were never written: too many were waiting.`);
if (unreadable) console.log(`\n${unreadable} unreadable lines skipped.`);
