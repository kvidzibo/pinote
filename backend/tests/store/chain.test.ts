import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/store.ts';
import { migrateToEight, migrateAgentTasks, migrateDispatch, migrateQueue, migrateReviews, migrateCompletionKind, migratePendingReviews } from '../../src/schema.ts';
import { migrateHistory } from '../../src/history.ts';

function fixture(t: TestContext, tasks = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'pinote-chain-')), path = join(dir, 'notes.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => { const store = new Store(path); t.after(() => { try { store.close(); } catch { /* Closed by the test. */ } }); return store; };
  if (!tasks) return { path, open, store: undefined as unknown as Store, ids: [] };
  const store = open();
  return { path, open, store, ids: Array.from({ length: tasks }, (_, i) => store.add(`Task ${i + 1}\nDetails`)) };
}
const statuses = (store: Store) => store.chains().map(chain => chain.steps.map(step => step.map(task => task.status)));
// What Electron does through the bridge: take each ready task and start it.
function startReady(store: Store, later: Parameters<Store['ready_task']>[0] = []) {
  const started = [];
  for (let note; (note = store.ready_task(later));) { store.transition(note.id, 'start'); started.push(note.id); }
  return started;
}

test('schema 16 gains empty task chains and keeps its notes', t => {
  const { path, open } = fixture(t), db = new DatabaseSync(path);
  migrateToEight(db, 0); migrateHistory(db);
  for (const step of [migrateAgentTasks, migrateDispatch, migrateQueue, migrateReviews, migrateCompletionKind, migratePendingReviews]) step(db);
  db.exec("INSERT INTO notes(id,text,state,created_at,updated_at) VALUES (4,'kept','active','old','old')");
  db.close();
  const store = open();
  assert.equal(store.row('PRAGMA user_version')!.user_version, 17n);
  assert.equal(store.get(4n).text, 'kept');
  assert.deepEqual(store.chains(), []);
  store.save_chain([[4n], [store.add('next')]]);
  assert.deepEqual(statuses(store), [[['waiting'], ['waiting']]]);
});

test('only the named tasks start, and a chain names the task completed last before its ready step', t => {
  const { store, ids: [a, b, c, d, e] } = fixture(t, 5);
  store.save_chain([[a, b], [c]]); store.save_chain([[d], [e]]);
  const [first, second] = store.chains().map(chain => chain.id);
  store.set_tag(a, 'work', { expected_updated_at: store.get(a).updated_at });
  store.transition(b, 'start'); store.transition(a, 'done'); store.transition(d, 'done');
  assert.deepEqual([...store.chain_finished()].map(([chain, task]) => [chain, task.id, task.progress]), [[second, d, false]]);
  store.transition(b, 'done');
  assert.deepEqual(store.chain_finished().get(first), { id: b, text: 'Task 2\nDetails', tag: null, updated_at: store.get(b).updated_at, accepted: false, progress: true });
  store.rename_tag('work', 'job');
  assert.equal(store.chain_finished().get(first)?.id, b, 'A later tag change does not count as a completion');
  assert.deepEqual([store.ready_task([], [e])?.id, store.ready_task([], [c])?.id], [e, c]);
  store.transition(e, 'start');
  assert.deepEqual([store.ready_task([], [e]), [...store.chain_finished().keys()]], [null, [first]]);
  store.transition(b, 'restore');
  assert.equal(store.chain_finished().size, 0, 'A restored task holds the next step back');
});

test('a waiting task moved after a completed step can start', t => {
  const { store, ids: [a, b, c, d] } = fixture(t, 4);
  store.save_chain([[a], [b], [c], [d]]);
  store.transition(a, 'done');
  const chain = store.chains()[0].id;
  store.save_chain([[a], [b, c], [d]], chain);
  assert.deepEqual(statuses(store), [[['started'], ['ready', 'ready'], ['waiting']]]);
  store.save_chain([[a], [c], [b], [d]], chain);
  assert.deepEqual(statuses(store), [[['started'], ['ready'], ['waiting'], ['waiting']]]);
  store.schedule(c, '2099-01-01T00:00:00.000000+00:00'); store.transition(c, 'restore');
  store.save_chain([[a], [c], [b], [d]], chain);
  assert.deepEqual(statuses(store)[0][1], ['waiting'], 'Saving unchanged steps offers nothing new');
});

test('one task leads to many and many to one, each started once by one of several clients', t => {
  const { store, open, ids: [a, b, c, d] } = fixture(t, 4);
  store.save_chain([[a], [b, c], [d]]);
  assert.equal(store.chains()[0].steps[0][0].title, 'Task 1');
  assert.deepEqual(startReady(store), [], 'Saving starts nothing');
  store.transition(a, 'done');
  const other = open(), first = store.ready_task([])!, same = other.ready_task([])!;
  assert.equal(first.id, same.id);
  const start = { expected_states: new Set(['active']), expected_updated_at: first.updated_at };
  assert.deepEqual([store.transition(first.id, 'start', start), other.transition(same.id, 'start', start)], [true, false]);
  assert.deepEqual([first.id, ...startReady(other)], [b, c]);
  assert.deepEqual(startReady(open()), [], 'A restart starts nothing again');
  store.transition(b, 'done');
  assert.deepEqual(startReady(store), [], 'The last step waits for every task before it');
  store.transition(c, 'done');
  assert.deepEqual(startReady(store), [d]);
  store.transition(d, 'done');
  assert.deepEqual(store.chains(), [], 'The chain ends with its last task');
});

test('removal drops a task without starting the next step', t => {
  const { store, ids: [a, b, c, d] } = fixture(t, 4);
  store.save_chain([[a, b], [c], [d]]);
  store.transition(a, 'done'); store.transition(b, 'rm');
  assert.deepEqual(startReady(store), []);
  assert.deepEqual(store.chains()[0].steps.map(step => step.map(task => task.id)), [[a], [c], [d]]);
  store.transition(c, 'start'); store.transition(c, 'done');
  assert.deepEqual(startReady(store), [d], 'A manual start continues the chain');
  store.transition(d, 'rm');
  assert.deepEqual(store.chains(), []);
});

test('restoring a completed task neither restarts nor stops the tasks after it', t => {
  const { store, ids: [a, b, c] } = fixture(t, 3);
  store.save_chain([[a], [b], [c]]);
  store.transition(a, 'done'); store.transition(a, 'restore');
  assert.deepEqual(startReady(store), [], 'Restored before the start');
  store.transition(a, 'done');
  assert.deepEqual(startReady(store), [b]);
  store.transition(a, 'restore'); assert.equal(store.get(b).state, 'in_progress');
  store.transition(b, 'reset'); store.transition(a, 'done');
  assert.deepEqual(startReady(store), []);
});

test('a delegated task completes its step only once accepted', t => {
  const { store, ids: [a, b] } = fixture(t, 2), act = (action: string, message?: string) => store.agentAction(a, action, store.get(a).updated_at, message, { desktop: true });
  store.save_chain([[a], [b]]);
  act('assign'); act('work'); act('complete', 'Report');
  assert.deepEqual(startReady(store), []);
  act('accept');
  assert.deepEqual(startReady(store), [b]);
});

test('scheduled, deferred and delegated tasks wait for the user', t => {
  const { store, ids: [a, b, c, d, e] } = fixture(t, 5);
  store.save_chain([[a], [b, c, d, e]]);
  store.schedule(b, '2099-01-01T00:00:00.000000+00:00');
  store.agentAction(d, 'assign', store.get(d).updated_at);
  store.transition(a, 'done');
  const later = [{ id: Number(c), created: store.get(c).created_at, event: null }, { id: Number(e), created: 'another task', event: null }];
  assert.deepEqual(startReady(store, later), [e]);
  store.transition(b, 'restore');
  assert.deepEqual(startReady(store), [], 'Coming back later does not start them');
});

test('a failed launch leaves the task not started until its step completes again', t => {
  const { store, ids: [a, b] } = fixture(t, 2);
  store.save_chain([[a], [b]]); store.transition(a, 'done'); startReady(store);
  store.chain_failed(b, 'No Kitty.');
  assert.equal(store.get(b).state, 'active');
  assert.deepEqual(store.chains()[0].steps[1][0], { id: b, title: 'Task 2', state: 'active', status: 'failed', error: 'No Kitty.' });
  assert.deepEqual(startReady(store), []);
  store.transition(b, 'start');
  assert.deepEqual(statuses(store), [[['started'], ['started']]]);
});

test('a failed launch is recorded while another client is reading', async t => {
  const { store, path, ids: [a, b] } = fixture(t, 2);
  store.save_chain([[a], [b]]); store.transition(a, 'done'); startReady(store); store.close();
  const reader = spawn(process.execPath, ['-e', `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('BEGIN'); db.prepare('SELECT count(*) FROM notes').get(); process.stdout.write('x'); setTimeout(() => db.close(), 700);`, path]);
  await once(reader.stdout, 'data');
  const other = new Store(path, { timeout: 0.1 });
  try { other.chain_failed(b, 'No Kitty.'); assert.equal(other.get(b).state, 'active'); } finally { other.close(); }
});

test('a task about to start waits again when the step before it changes', t => {
  const { store, ids: [a, b, c, d] } = fixture(t, 4), chain = store.save_chain([[a], [b]]);
  store.transition(a, 'done'); store.transition(a, 'restore'); store.transition(a, 'rm');
  assert.deepEqual(startReady(store), [], 'Restored, then removed');
  store.remove_chain(chain);
  const other = store.save_chain([[c], [b]]);
  store.transition(c, 'done');
  store.save_chain([[b], [d]], other);
  assert.deepEqual(startReady(store), [], 'Moved to the first step');
});

test('saving keeps progress and one chain per task', t => {
  const { store, ids: [a, b, c, d] } = fixture(t, 4), chain = store.save_chain([[a], [b]]);
  store.transition(a, 'done'); startReady(store);
  assert.equal(store.save_chain([[a], [b], [c]], chain), chain);
  assert.deepEqual(statuses(store), [[['started'], ['started'], ['waiting']]]);
  assert.throws(() => store.save_chain([[c], [d]]), /already in another/);
  assert.throws(() => store.save_chain([[d], [99n]]), /No note/);
  store.transition(d, 'done');
  assert.throws(() => store.save_chain([[d], [c]]), /is done/);
  assert.throws(() => store.save_chain([[a], [b]], 99n), /no longer exists/);
  store.remove_chain(chain);
  store.transition(b, 'done');
  assert.deepEqual([startReady(store), store.chains()], [[], []]);
});
