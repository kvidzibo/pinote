// Runs the end-to-end suites concurrently, each on its own Xvfb server and private D-Bus session.
// They wait on application timers rather than the CPU, so parallel runs divide the wall time.
// E2E_SCREEN sets the screen (default 1280x900x24), E2E_JOBS the number of concurrent suites.
// With E2E_SPLIT set, as in CI, only the suites for that screen run: a run at each of the two covers every suite once.
// Extra arguments run only `tests/e2e.mjs` with them, e.g. `--handoff-only` or `--part=queue`.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, join } from 'node:path';

// Longest first, so the slowest suite never waits for a free slot. Each has the screen for E2E_SPLIT, with about equal totals.
const wide = '1280x900x24', small = '800x600x24';
const all = [
  [wide, 'tests/custom-actions-e2e.mjs'], [small, 'tests/e2e.mjs', '--part=recovery'], [small, 'tests/e2e.mjs', '--part=tasks'],
  [small, 'tests/archive-e2e.mjs'], [wide, 'tests/fields-e2e.mjs'], [wide, 'tests/e2e.mjs', '--part=rows'],
  [wide, 'tests/e2e.mjs', '--part=queue'], [small, 'tests/e2e.mjs', '--part=editor'], [wide, 'tests/sessions-e2e.mjs'],
  [wide, 'tests/autosave-e2e.mjs'], [small, 'tests/e2e.mjs', '--part=tags'], [small, 'tests/chains-e2e.mjs'],
  [wide, 'tests/e2e.mjs', '--part=settings'], [small, 'tests/images-e2e.mjs'], [wide, 'tests/watchers-e2e.mjs'],
  [small, 'tests/instant-actions-e2e.mjs'], [small, 'tests/manager-e2e.mjs'], [wide, 'tests/phone-e2e.mjs'],
  [wide, 'tests/above-list-e2e.mjs'], [wide, 'tests/turn-menus-e2e.mjs'], [small, 'tests/new-task-e2e.mjs'], [small, 'tests/usage-e2e.mjs'],
];
// A hung suite is stopped after this long, which keeps its log and files. The longest takes about a minute.
const LIMIT_MS = 10 * 60 * 1000;

const extra = process.argv.slice(2), screen = process.env.E2E_SCREEN || wide, logs = process.env.E2E_LOG_DIR;
const suites = extra.length ? [['tests/e2e.mjs', ...extra]]
  : all.filter(([own]) => !process.env.E2E_SPLIT || own === screen).map(([, ...suite]) => suite);
if (!suites.length) throw new Error(`With E2E_SPLIT, E2E_SCREEN is ${wide} or ${small}`);
const jobs = Number(process.env.E2E_JOBS || Math.min(suites.length, availableParallelism()));
if (!Number.isInteger(jobs) || jobs < 1) throw new Error('E2E_JOBS must be a positive integer');
// A suite must never reach the live desktop's window manager or compositor.
const env = { ...process.env };
for (const name of ['I3SOCK', 'SWAYSOCK', 'WAYLAND_DISPLAY']) delete env[name];
// Suites keep their files in memory: each database write waits for the disk, for seconds while other programs keep it
// busy, and that fails them. What a suite leaves behind is then moved to the usual temporary directory.
const inMemory = await statfs('/dev/shm').then(({ bavail, bsize }) => bavail * bsize > 2 * 1024 ** 3, () => false);

const running = new Set();
let stopped = false;
const signalAll = signal => { for (const child of running) try { process.kill(-child.pid, signal); } catch { /* Already gone. */ } };
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stopped = true; process.exitCode = 1; signalAll(signal); });

const run = async (suite, index) => {
  const files = inMemory ? await mkdtemp('/dev/shm/pinote-e2e-') : tmpdir();
  return new Promise(done => {
    const started = performance.now(), name = suite.join(' ');
    // Displays far apart: xvfb-run gives up when several servers starting at once race for the same numbers.
    // A process group of its own lets a hung suite be stopped as a whole.
    const child = spawn('xvfb-run', ['-n', String(100 + index * 10), '-a', '-s', `-screen 0 ${screen}`, 'dbus-run-session', '--', process.execPath, ...suite], { env: { ...env, TMPDIR: files }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    running.add(child);
    let stdout = '', output = '', hung = false;
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    // SIGKILL: Playwright handles SIGTERM by closing gracefully, which is what may hang.
    const limit = setTimeout(() => {
      hung = true;
      output += `\nStill running after ${LIMIT_MS / 60_000} minutes; processes:\n${spawnSync('ps', ['-eo', 'pid,ppid,pgid,user,stat,etime,args'], { encoding: 'utf8' }).stdout}`;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already gone. */ }
      child.stdout.destroy(); child.stderr.destroy();
    }, LIMIT_MS);
    let finished = false;
    const finish = async failure => {
      if (finished) return; // A failed spawn emits `error`, then `close`.
      finished = true; clearTimeout(limit); running.delete(child);
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      if (inMemory) {
        const left = (await readdir(files)).filter(entry => entry.startsWith('pinote-')).map(entry => join(files, entry));
        spawnSync('chmod', ['-R', 'u+rwX', files]); // A failed suite can leave a directory read-only.
        if (left.length) spawnSync('mv', ['-t', tmpdir(), ...left], { stdio: 'inherit' });
        await rm(files, { recursive: true, force: true });
        stdout = stdout.replaceAll(files, tmpdir()); output = output.replaceAll(files, tmpdir());
      }
      // Passing suites print only their own messages; the session services' chatter is on stderr.
      process.stdout.write(failure ? `FAILED ${name} (${seconds} s, ${failure})\n${output}\n` : `ok ${name} (${seconds} s)\n${stdout}`);
      if (logs) await writeFile(join(logs, `${[basename(suite[0], '.mjs'), ...suite.slice(1)].join('').replace(/[^\w=-]/g, '_')}.log`), output);
      done(!failure);
    };
    child.on('error', error => finish(String(error)));
    child.on('close', (code, signal) => finish(hung ? 'time limit' : code === 0 ? '' : signal || `exit ${code}`));
  });
};

const queue = suites.map((suite, index) => [suite, index]), started = performance.now();
let failed = false;
await Promise.all(Array.from({ length: jobs }, async () => { while (queue.length && !stopped) if (!await run(...queue.shift())) failed = true; }));
console.log(`${suites.length} suites, ${Math.min(jobs, suites.length)} at a time, at ${screen}: ${((performance.now() - started) / 1000).toFixed(1)} s`);
if (failed) process.exitCode = 1;
