// Runs the end-to-end suites concurrently, each on its own Xvfb server and private D-Bus session.
// They wait on application timers rather than the CPU, so parallel runs divide the wall time.
// Every suite runs once, on the screen named beside it below. E2E_SCREEN runs them all on that screen instead,
// or, with E2E_SPLIT as in CI, only those named for it. E2E_JOBS sets the number of concurrent suites.
// Extra arguments run only `tests/e2e.mjs` with them, e.g. `--handoff-only` or `--part=queue`.
import { spawn, spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { basename, join } from 'node:path';

// Longest first, so the slowest suite never waits for a free slot. The totals of the two screens are about equal.
const wide = '1280x900x24', small = '800x600x24';
const all = [
  [wide, 'tests/custom-actions-e2e.mjs'], [small, 'tests/archive-e2e.mjs'], [small, 'tests/e2e.mjs', '--part=tasks'],
  [wide, 'tests/e2e.mjs', '--part=queue'], [small, 'tests/e2e.mjs', '--part=recovery'], [wide, 'tests/fields-e2e.mjs'],
  [wide, 'tests/e2e.mjs', '--part=rows'], [wide, 'tests/e2e.mjs', '--part=editor'], [wide, 'tests/autosave-e2e.mjs'],
  [small, 'tests/sessions-e2e.mjs'], [small, 'tests/chains-e2e.mjs'], [small, 'tests/e2e.mjs', '--part=tags'],
  [wide, 'tests/watchers-e2e.mjs'], [wide, 'tests/e2e.mjs', '--part=settings'], [small, 'tests/images-e2e.mjs'],
  [wide, 'tests/phone-e2e.mjs'], [small, 'tests/instant-actions-e2e.mjs'], [small, 'tests/manager-e2e.mjs'],
  [wide, 'tests/pages-e2e.mjs'], [wide, 'tests/above-list-e2e.mjs'], [small, 'tests/turn-menus-e2e.mjs'], [small, 'tests/new-task-e2e.mjs'],
  [small, 'tests/usage-e2e.mjs'],
];
// A hung suite is stopped after this long, which keeps its log and files. The longest takes about a minute.
const LIMIT_MS = 10 * 60 * 1000;

const extra = process.argv.slice(2), only = process.env.E2E_SCREEN, logs = process.env.E2E_LOG_DIR;
const suites = extra.length ? [[only || wide, 'tests/e2e.mjs', ...extra]]
  : all.filter(([own]) => !process.env.E2E_SPLIT || own === only).map(([own, ...suite]) => [only || own, ...suite]);
if (!suites.length) throw new Error(`With E2E_SPLIT, E2E_SCREEN is ${wide} or ${small}`);
const jobs = Number(process.env.E2E_JOBS || Math.min(suites.length, availableParallelism()));
if (!Number.isInteger(jobs) || jobs < 1) throw new Error('E2E_JOBS must be a positive integer');
// A suite must never reach the live desktop's window manager or compositor.
const env = { ...process.env };
for (const name of ['I3SOCK', 'SWAYSOCK', 'WAYLAND_DISPLAY']) delete env[name];

const running = new Set();
let stopped = false;
const signalAll = signal => { for (const child of running) try { process.kill(-child.pid, signal); } catch { /* Already gone. */ } };
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stopped = true; process.exitCode = 1; signalAll(signal); });

/** The processes of a suite: what a hung one waits on. */
const processesOf = root => {
  const rows = spawnSync('ps', ['-eo', 'pid=,ppid=,stat=,etime=,args='], { encoding: 'utf8' }).stdout.split('\n').map(row => row.trim().split(/\s+/)), own = new Set([String(root)]);
  for (let size = 0; size < own.size;) { size = own.size; for (const [pid, parent] of rows) if (own.has(parent)) own.add(pid); }
  return rows.filter(([pid]) => own.has(pid)).map(row => row.join(' ')).join('\n');
};
const run = ([screen, ...suite], index) => new Promise(done => {
  const started = performance.now(), name = `${suite.join(' ')} at ${screen}`;
  // Displays far apart: xvfb-run gives up when several servers starting at once race for the same numbers.
  // A process group of its own lets a hung suite be stopped as a whole.
  const child = spawn('xvfb-run', ['-n', String(100 + index * 10), '-a', '-s', `-screen 0 ${screen}`, 'dbus-run-session', '--', process.execPath, ...suite], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  running.add(child);
  let stdout = '', output = '', hung = false;
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  // SIGKILL: Playwright handles SIGTERM by closing gracefully, which is what may hang.
  const limit = setTimeout(() => {
    hung = true;
    output += `\nStill running after ${LIMIT_MS / 60_000} minutes:\n${processesOf(child.pid)}\n`;
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already gone. */ }
    child.stdout.destroy(); child.stderr.destroy();
  }, LIMIT_MS);
  let finished = false;
  const finish = async failure => {
    if (finished) return; // A failed spawn emits `error`, then `close`.
    finished = true; clearTimeout(limit); running.delete(child);
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    // Passing suites print only their own messages; the session services' chatter is on stderr.
    process.stdout.write(failure ? `FAILED ${name} (${seconds} s, ${failure})\n${output}\n` : `ok ${name} (${seconds} s)\n${stdout}`);
    if (logs) await writeFile(join(logs, `${[basename(suite[0], '.mjs'), ...suite.slice(1)].join('').replace(/[^\w=-]/g, '_')}.log`), output).catch(error => console.error(`Cannot write the log of ${name}: ${error.message}`));
    done(!failure);
  };
  child.on('error', error => finish(String(error)));
  child.on('close', (code, signal) => finish(hung ? 'time limit' : code === 0 ? '' : signal || `exit ${code}`));
});

const queue = suites.map((suite, index) => [suite, index]), started = performance.now();
let failed = false;
await Promise.all(Array.from({ length: jobs }, async () => { while (queue.length && !stopped) if (!await run(...queue.shift())) failed = true; }));
console.log(`${suites.length} suites, ${Math.min(jobs, suites.length)} at a time: ${((performance.now() - started) / 1000).toFixed(1)} s`);
if (failed) process.exitCode = 1;
