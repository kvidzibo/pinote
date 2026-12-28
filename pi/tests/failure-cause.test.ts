import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { countRepeats, describeFailure } from '../failure-cause.ts';
import { startFieldWatchers } from '../watcher-host.ts';

test('a failure is described by class, codes and positions, never by its text', () => {
  class LaunchError extends Error {}
  // The message imitates a stack frame, and the code and name hold text.
  const cause = Object.assign(new LaunchError('Buy milk\n    at Buy milk (Secret.ts:1:2)'), { code: 'Buy milk', name: 'Buy milk' });
  const text = describeFailure(Object.assign(new Error('Buy milk', { cause }), { code: 'ERR_SQLITE_ERROR', errcode: 5 }));
  assert.match(text, /^Error code=ERR_SQLITE_ERROR errcode=5 at failure-cause\.test\.ts:\d+:\d+.*; caused by LaunchError at failure-cause\.test\.ts:\d+:\d+/);
  assert.doesNotMatch(text, /milk|Secret/);
  assert.equal(describeFailure('Buy milk'), 'non-Error string');
  assert.equal(describeFailure(undefined), 'non-Error undefined');
  assert.equal(describeFailure(Object.defineProperty(new Error(), 'code', { get() { throw new Error('Buy milk'); } })), 'unreadable error');
});

test('a repeated failure is logged once, then counted', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const lines: string[] = [], failures = countRepeats((line) => lines.push(line), 1000);
  for (let i = 0; i < 4; i++) failures.log('a');
  failures.log('b');
  assert.deepEqual(lines, ['a', 'b']);
  t.mock.timers.tick(1000);
  assert.deepEqual(lines.splice(0), ['a', 'b', 'a (repeated 3 more times)']);
  t.mock.timers.tick(1000);
  failures.log('a'); // New again after a quiet window.
  failures.log('a');
  failures.close();
  assert.deepEqual(lines, ['a', 'a (repeated 1 more time)']);
});

test('the scheduler logs why a step, task event intake or watcher run failed, without task text', { timeout: 90_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-failure-cause-'));
  const real = fileURLToPath(new URL('../../backend/bin/note', import.meta.url)), note = join(dir, 'note.mjs'), mode = join(dir, 'mode');
  const env = { PINOTE_NOTE_COMMAND: note, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir, PI_CODING_AGENT_DIR: dir };
  const previous = Object.keys(env).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(dir, { recursive: true, force: true });
  });
  // The real CLI, except that the subcommand named in `mode` fails and prints task text.
  await writeFile(note, `#!${process.execPath}
import { readFileSync } from 'node:fs'; import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args[1] === readFileSync(${JSON.stringify(mode)}, 'utf8')) { console.error('Buy milk\\n    at Buy milk (Secret.ts:1:2)'); process.exit(3); }
process.exitCode = spawnSync(${JSON.stringify(real)}, args, { stdio: 'inherit' }).status;\n`, { mode: 0o700 });
  const watcher = join(dir, 'watcher.mjs');
  await writeFile(watcher, `#!${process.execPath}\nconsole.log('{}');\n`, { mode: 0o700 });
  await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ fieldWatchers: [{ path: watcher, enabled: true, taskEvents: ['completed'], fieldEvents: ['added', 'changed'] }] }));
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(real, ['--no-notify', ...args])).stdout);
  const change = async (value: string) => {
    const task = await cli('agent', 'get', '1');
    await cli('agent', 'update', '1', '--expected-updated-at', task.updated_at, '--set-json', JSON.stringify({ Build: value }));
  };
  await writeFile(mode, 'agent');
  await cli('add', '--json', '--', 'Buy milk');
  const events: string[] = [], host = await startFieldWatchers({ log: (event) => events.push(event) });
  try {
    const until = async <T>(read: () => T | Promise<T>, expected: string) => {
      for (const deadline = Date.now() + 25_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 50))) {
        const value = await read();
        if (value) return value;
      }
      assert.fail(`Expected ${expected}`);
    };
    const failure = (operation: string) => until(async () => existsSync(host.logPath)
      && (await readFile(host.logPath, 'utf8')).split('\n').find((line) => line.includes(`"operation":"${operation}"`)), `a logged ${operation} failure`) as Promise<string>;
    const cause = /"error":"NoteCommandFailure code=3 at field-events\.ts:\d+:\d+ < /;
    // Only changes made after the first step sets the start of history are read.
    const db = new DatabaseSync(join(dirname(host.logPath), 'state.db'), { readOnly: true });
    try { await until(() => db.prepare('SELECT 1 FROM fw_watchers WHERE cursor IS NOT NULL').get(), 'a history position'); } finally { db.close(); }
    await change('Buy milk');
    assert.match(await failure('watcher run'), cause);
    await writeFile(mode, 'task-events'); await change('Buy more milk');
    assert.match(await failure('task event intake'), cause);
    await writeFile(mode, 'field-events'); await change('Buy milk again');
    assert.match(await failure('step'), cause);
  } finally { await host.close(); }
  const log = await readFile(host.logPath, 'utf8');
  assert.ok(events.some((event) => /will retry .*code=3/.test(event)), 'The desktop log gets the cause too');
  assert.doesNotMatch(log + events.join('\n'), /milk|Secret/);
});
