import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connectPeer } from '../extension/client.ts';
import { FieldAutomation } from '../field-events.ts';
import { kittySettings, saveKittySettings, startFieldWatchers } from '../watcher-host.ts';

test('Kitty settings round-trip the task context update mode', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-kitty-settings-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const path = join(dir, 'pi-note.json');
  await writeFile(path, JSON.stringify({ other: 9 }));
  const initial = kittySettings();
  assert.equal(initial.taskContextUpdates, 'append-only');
  assert.throws(() => saveKittySettings({ ...initial, taskContextUpdates: 'invalid' }, initial.raw), /taskContextUpdates/);
  const latestRaw = saveKittySettings({ ...initial, taskContextUpdates: 'latest-only' }, initial.raw);
  assert.equal(kittySettings().taskContextUpdates, 'latest-only');
  const preservedRaw = saveKittySettings({ oneTaskPerTab: true }, latestRaw);
  assert.equal(kittySettings().taskContextUpdates, 'latest-only', 'Older desktops do not overwrite the mode');
  const appendRaw = saveKittySettings({ ...initial, taskContextUpdates: 'append-only' }, preservedRaw);
  assert.equal(kittySettings().taskContextUpdates, 'append-only');
  assert.equal(await readFile(path, 'utf8'), appendRaw);
  assert.equal(JSON.parse(appendRaw).other, 9, 'Unrelated settings survive');
});

test('the scheduler logs only request metadata for each GitHub PR, including failed gh calls', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-github-requests-'));
  const note = fileURLToPath(new URL('../../backend/bin/note', import.meta.url));
  const env = { PINOTE_NOTE_COMMAND: note, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir, PI_CODING_AGENT_DIR: dir, PATH: dir };
  const previous = new Map(Object.keys(env).map((name) => [name, process.env[name]]));
  t.after(async () => {
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(dir, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  await symlink(process.execPath, join(dir, 'node'));
  await writeFile(join(dir, 'gh'), `#!/bin/sh
[ "$1 $2" = 'pr view' ] || exit 2
echo "$3" >> "$PI_CODING_AGENT_DIR/calls"
[ "$3" = 42 ] || { echo 'private failure' >&2; exit 1; }
echo '{"state":"MERGED","mergeable":"UNKNOWN","statusCheckRollup":[],"headRefOid":"${'a'.repeat(40)}"}'
`, { mode: 0o700 });
  const path = fileURLToPath(new URL('../watchers/github-pr.mjs', import.meta.url));
  await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ fieldWatchers: [{ path, enabled: true }] }));
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(note, ['--no-notify', ...args])).stdout);
  const task = await cli('add', '--json', '--', 'Private task');
  const PRs = ['https://github.com/private/repo/pull/42', 'https://forgejo.example/private/repo/pulls/43', 'https://github.com/private/repo/pull/44'];
  await cli('agent', 'update', String(task.id), '--expected-updated-at', task.updated_at, '--set-json', JSON.stringify({ PRs }));
  const host = await startFieldWatchers();
  try {
    const log = join(dirname(host.logPath), 'github-requests.log'), calls = join(dir, 'calls');
    const lines = async (file: string) => existsSync(file) ? (await readFile(file, 'utf8')).trimEnd().split('\n') : [];
    for (const deadline = Date.now() + 10_000; (await lines(calls)).length < 2 || (await lines(log)).length < 2;) {
      assert.ok(Date.now() < deadline, 'Expected two gh calls and two request log entries');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual((await lines(calls)).sort(), ['42', '44']);
    assert.equal((await stat(log)).mode & 0o777, 0o600);
    const entries = (await lines(log)).map((line) => JSON.parse(line));
    assert.deepEqual(entries, [1, 2].map((item) => ({ at: new Date(entries[item - 1].at).toISOString(), taskId: task.id, field: 'PRs', event: 'added', item })));
  } finally { await host.close(); }
});

async function githubFixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-review-'));
  // Node 24 can inherit the native environment when spawning. Mutate it rather
  // than replacing process.env so the CLI, watcher and bridge share this fixture.
  const env = { PATH: dir, GH_HOST: 'enterprise.example', PI_CODING_AGENT_DIR: dir, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir, XDG_CONFIG_HOME: dir };
  const previous = new Map([...Object.keys(env), 'PI_SESSION_ID', 'PINOTE_MANAGER_LEASE'].map(name => [name, process.env[name]]));
  t.after(async () => {
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(dir, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  delete process.env.PI_SESSION_ID;
  delete process.env.PINOTE_MANAGER_LEASE;
  const note = fileURLToPath(new URL('../../backend/bin/note', import.meta.url));
  const bridge = fileURLToPath(new URL('../../backend/bin/pinote-electron-backend', import.meta.url));
  const path = fileURLToPath(new URL('../watchers/github-pr.mjs', import.meta.url));
  await symlink(process.execPath, join(dir, 'node'));
  await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ fieldWatchers: [{ path, enabled: true }] }));
  await writeFile(join(dir, 'gh'), `#!/bin/sh
[ "$1 $2" = 'pr view' ] || exit 2
[ "$5" = github.com/org/repo ] && [ "$GH_HOST" = github.com ] || exit 2
state=MERGED
if [ "$3" = 353 ]; then read state < "$PI_CODING_AGENT_DIR/state" || exit 1; fi
echo '{"state":"'"$state"'","mergeable":"MERGEABLE","statusCheckRollup":[],"headRefOid":"${'a'.repeat(40)}"}'
`, { mode: 0o700 });
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(note, ['--no-notify', ...args])).stdout);
  return { cli, note, bridge, dir };
}

test('an unbound single PR cannot confirm the first github.com check after a failed retry', async t => {
  const { cli, note, dir } = await githubFixture(t);
  const initial = await cli('add', '--json', '--', 'Watch PR');
  const task = await cli('agent', 'update', '1', '--expected-updated-at', initial.updated_at,
    '--set-json', JSON.stringify({ PR: 'https://github.com/org/repo/pull/353' }));
  const automation = await FieldAutomation.open({ noteCommand: note });
  t.after(() => automation.close());
  const db = new DatabaseSync(automation.path);
  t.after(() => db.close());
  await writeFile(join(dir, 'state'), 'OPEN\n');
  await automation.tick();
  await automation.tick();
  assert.equal(automation.statuses(task)[0].result.state, 'pending');

  // Simulate another scheduler writing a matching head after reconciliation.
  db.exec("UPDATE fw_jobs SET job=json_set(job,'$.githubHost','enterprise.example','$.stale',json('true'),'$.due',0)");
  assert.deepEqual(automation.statuses(task), []);
  assert.deepEqual(automation.failures(), []);
  await writeFile(join(dir, 'state'), 'unavailable\n');
  await automation.tick();
  assert.equal(automation.statuses(task)[0].result.state, 'error');
  assert.deepEqual(automation.failures()[0].fields, ['PR']);
  await writeFile(join(dir, 'state'), 'OPEN\n');
  for (const expected of ['pending', 'passing']) {
    db.exec("UPDATE fw_jobs SET job=json_set(job,'$.due',0)");
    await automation.tick();
    assert.equal(automation.statuses(task)[0].result.state, expected);
  }
});

test('desktop releases the saved report only after every linked GitHub PR merges', async t => {
  const { cli, note, bridge, dir } = await githubFixture(t);
  const read = () => cli('agent', 'get', '1');
  let task = await cli('add', '--json', '--', 'Wait for merges');
  const PRs = ['https://github.com/org/repo/pull/352', '[fix](https://github.com/Org/Repo/pull/353/)'];
  for (const action of ['assign', 'work', 'update', 'complete']) {
    const args = action === 'update' ? ['--set-json', JSON.stringify({ PRs })] : action === 'complete' ? ['--message', 'Verified'] : [];
    task = await cli('agent', action, '1', '--expected-updated-at', task.updated_at, ...args);
  }
  assert.equal(task.waiting_for_prs, true);
  assert.equal(task.agent_report, null);
  const open = () => FieldAutomation.open({ noteCommand: note, publishReview: async params => {
    const publish = (database: string) => {
      const input = JSON.stringify({ protocol: 1, operation: 'pr_review', params: { ...params, database } });
      return JSON.parse(execFileSync(bridge, { input, encoding: 'utf8', stdio: ['pipe','pipe','pipe'] }));
    };
    assert.equal(publish(params.database + '.other').ok, false);
    const response = publish(params.database);
    assert.equal(response.ok, true, JSON.stringify(response));
  } });
  let automation = await open();
  t.after(() => automation.close());
  const db = new DatabaseSync(automation.path);
  t.after(() => db.close());
  await automation.tick(); // Intake
  // Simulate an older desktop's cached merges, potentially from GH_HOST.
  await writeFile(join(dir, 'state'), 'MERGED\n');
  await automation.tick();
  assert.ok(automation.statuses(task)[0].result.items?.every(item => item.state === 'merged'));
  await automation.close();
  db.exec("UPDATE fw_jobs SET job=json_remove(job,'$.githubHost')");
  automation = await open();
  assert.deepEqual(automation.statuses(task), [], 'readers hide unbound merges before the scheduler runs');
  for (const state of ['unavailable', 'OPEN', 'CLOSED']) {
    await writeFile(join(dir, 'state'), state + '\n');
    if (state !== 'unavailable') db.exec("UPDATE fw_jobs SET job=json_set(job,'$.due',0)");
    await automation.tick();
    await automation.tick();
    assert.deepEqual(automation.statuses(task)[0].result.items?.map(item => item.state),
      ['merged', state === 'unavailable' ? 'error' : state === 'OPEN' ? 'pending' : 'closed']);
    assert.deepEqual(await read(), task);
    if (state === 'OPEN') {
      // A matching head observed on another host cannot confirm a no-check pass.
      await automation.close();
      db.exec("UPDATE fw_jobs SET job=json_set(json_remove(job,'$.githubHost'),'$.result.items[0].state','pending','$.due',0)");
      automation = await open();
      await automation.tick();
      assert.equal(automation.statuses(task)[0].result.items?.[1].state, 'pending');
    }
  }
  // Closed is not terminal while the report depends on it. Simulate reopening
  // and merging, then a desktop restart between the last check and publication.
  await writeFile(join(dir, 'state'), 'MERGED\n');
  const { due, checkedAt } = JSON.parse(String(db.prepare('SELECT job FROM fw_jobs').get()!.job));
  assert.equal(due, Date.parse(checkedAt) + 60_000);
  db.exec("UPDATE fw_jobs SET job=json_set(job,'$.due',0)");
  await automation.tick();
  await automation.close();
  automation = await open();
  await automation.tick();
  const review = await read();
  assert.equal(review.agent_status, 'complete');
  assert.equal(review.agent_report, 'Verified');
  assert.equal(review.state, 'in_progress');
  assert.equal(review.waiting_for_prs, undefined);
});

test('review checks the last of 256 links and a bulleted legacy link beyond the footer limit', async t => {
  const { cli, note, bridge, dir } = await githubFixture(t);
  const url = (n: number) => `https://github.com/org/repo/pull/${n}`;
  const PRs = Array.from({ length: 256 }, (_, i) => url(i + 98));
  const PR = `- [fix](${url(354)})`;
  let task = await cli('add', '--json', '--', 'Large report');
  for (const action of ['assign', 'work', 'update', 'complete']) {
    const args = action === 'update' ? ['--set-json', JSON.stringify({ PRs, PR })] : action === 'complete' ? ['--message', 'Verified'] : [];
    task = await cli('agent', action, '1', '--expected-updated-at', task.updated_at, ...args);
  }
  const open = () => FieldAutomation.open({ noteCommand: note, publishReview: async params => {
    assert.equal(params.merged.length, 257);
    const input = JSON.stringify({ protocol: 1, operation: 'pr_review', params });
    assert.equal(JSON.parse(execFileSync(bridge, { input, encoding: 'utf8' })).ok, true);
  } });
  await writeFile(join(dir, 'state'), 'CLOSED\n');
  let automation = await open();
  t.after(() => automation.close());
  await automation.tick(); // intake
  await automation.tick();
  await automation.tick();
  await automation.tick();
  const statuses = automation.statuses(task);
  assert.equal(statuses.find(s => s.field === 'PR')?.result.state, 'merged');
  const items = statuses.find(s => s.field === 'PRs')?.result.items;
  assert.equal(items?.length, 256);
  assert.equal(items?.at(-1)?.state, 'closed');
  assert.deepEqual(await cli('agent', 'get', '1'), task);

  // A pre-upgrade desktop would have stopped with only the first 64 merges.
  await automation.close();
  const db = new DatabaseSync(automation.path);
  try {
    db.prepare(`UPDATE fw_jobs SET job=json_set(json_remove(job,'$.fullPRs'),'$.due',NULL,'$.result.items',json(?))
      WHERE field='PRs'`).run(JSON.stringify(items.slice(0, 64)));
  } finally { db.close(); }
  await writeFile(join(dir, 'state'), 'MERGED\n');
  automation = await open();
  await automation.tick();
  await automation.tick();
  const review = await cli('agent', 'get', '1');
  assert.equal(review.agent_report, 'Verified');
  assert.equal(review.state, 'in_progress');
});

test('a Pi session reads results and alerts saved by a scheduler in another process', { timeout: 40_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-watcher-host-'));
  const names = ['PINOTE_NOTE_COMMAND', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'PI_CODING_AGENT_DIR'];
  const previous = names.map((name) => process.env[name]);
  Object.assign(process.env, { PINOTE_NOTE_COMMAND: fileURLToPath(new URL('../../backend/bin/note', import.meta.url)),
    XDG_DATA_HOME: dir, XDG_STATE_HOME: dir, PI_CODING_AGENT_DIR: dir });
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', ...args])).stdout);
  const watcher = join(dir, 'watcher.mjs');
  await writeFile(watcher, `#!/usr/bin/env node\nconsole.log(JSON.stringify({ state: 'failed', notification: { key: 'build', message: 'Build failed' } }));\n`, { mode: 0o700 });
  await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ fieldWatchers: [{ path: watcher, enabled: true }] }));
  // The desktop's role: the only process that runs watchers. Its scheduler timers do not keep a process alive.
  const host = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
    `const { startFieldWatchers } = await import(${JSON.stringify(new URL('../watcher-host.ts', import.meta.url).href)}); const host = await startFieldWatchers(); setInterval(() => {}, 1000); process.on('SIGTERM', () => host.close().then(() => process.exit(0)));`],
    { env: process.env, stdio: 'ignore' });
  let changes = 0;
  const peer = await connectPeer(() => { changes++; });
  try {
    const task = await cli('add', '--json', '--', 'Watched task');
    await cli('agent', 'update', String(task.id), '--expected-updated-at', task.updated_at, '--set-json', JSON.stringify({ Build: 'queued' }));
    const meta = { 'native-ui/context': { conversationId: 'reader', state: { selectedId: task.id } }, 'native-ui/features': { fieldEvents: true, fieldWatchers: true } };
    const signal = new AbortController().signal;
    let notices: { message: string }[] = [];
    for (const deadline = Date.now() + 30_000; !notices.length;) {
      assert.ok(Date.now() < deadline, 'The reader never saw the scheduler result');
      await new Promise((resolve) => setTimeout(resolve, 200));
      notices = (await peer.view(meta, signal) as { fieldNotifications?: { message: string }[] }).fieldNotifications ?? [];
    }
    assert.equal(notices[0].message, 'Build failed');
    assert.match(JSON.stringify((await peer.context(meta, signal)).checks), /Build failed|"state":"failed"/);
    for (const deadline = Date.now() + 5000; !changes;) {
      assert.ok(Date.now() < deadline, 'Saved watcher results must refresh open sessions');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // The idle scheduler keeps renewing its lease; that must not refresh sessions.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const settled = changes;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    assert.equal(changes, settled);
    // A reader configured without this watcher hides its results but never erases them.
    const other = await FieldAutomation.open({ watchers: () => [] });
    try { assert.deepEqual(other.failures(), []); assert.deepEqual(other.statuses({ ...task, agent_notes: { Build: 'queued' } }), []); } finally { await other.close(); }
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal((await peer.view(meta, signal) as { fieldNotifications?: unknown[] }).fieldNotifications?.length, 1);
  } finally {
    await peer.close();
    if (host.exitCode === null && host.signalCode === null) { const stopped = new Promise((resolve) => host.once('close', resolve)); host.kill('SIGTERM'); await stopped; }
    names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
    await rm(dir, { recursive: true, force: true });
  }
});
