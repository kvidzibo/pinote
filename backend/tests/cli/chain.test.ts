import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { arguments_ } from '../../src/cli.ts';
import { jsonStringify } from '../../src/runtime.ts';
import { Store } from '../../src/store.ts';
import { judgedContent, LocalStore } from '../../../pi/extension/local-store.ts';
import { fixture } from './fixture.ts';

function chains(t: TestContext, tasks: number) {
  const f = fixture(t);
  const store = new Store(f.database);
  t.after(() => store.close());
  for (let i = 1; i <= tasks; i++) store.add(`Task ${i}\nDetails`);
  const json = (...args: string[]) => JSON.parse(f.ok(...args, '--json'));
  const steps = (id: number) => json('chain', 'show', String(id)).steps.map((step: { id: number; progress: string }[]) => step.map(task => `${task.id} ${task.progress}`));
  const saved = () => jsonStringify([store.notes({ all_states: true }), store.chains(), store.tags()]);
  const rejects = (message: RegExp, ...args: string[]) => {
    const before = saved();
    const result = f.cli(...args);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(JSON.parse(result.stdout).error, message);
    assert.equal(saved(), before, 'Nothing changed');
  };
  return { ...f, store, json, steps, rejects };
}

test('chain create, show, set and remove keep the given step order and start nothing', t => {
  const { ok, store, json, steps, rejects } = chains(t, 6);
  const created = json('chain', 'create', '3', '2,4', '1');
  assert.deepEqual(created.steps[1][1], { id: 4, title: 'Task 4', state: 'active', status: 'waiting', progress: 'waiting' });
  assert.deepEqual(json('chain', 'show', '4'), created);
  assert.deepEqual(steps(1), [['3 next'], ['2 waiting', '4 waiting'], ['1 waiting']]);
  ok('start', '3', '--no-notify');
  assert.equal(ok('chain', 'show', '1'), 'Step 1\n  3  now  Task 3\nStep 2\n  2  next  Task 2\n  4  next  Task 4\nStep 3\n  1  waiting  Task 1\n');
  const other = json('chain', 'create', '5', '6');
  rejects(/Note 5 is already in another/, 'chain', 'set', '1', '3', '1,5', '--json');
  rejects(/No note with ID 99/, 'chain', 'set', '1', '3', '1,99', '--json');
  rejects(/Note 2 is listed more than once/, 'chain', 'set', '1', '3', '2', '1,2', '--json');
  rejects(/at least two steps/, 'chain', 'set', '1', '3,1', '--json');
  rejects(/Step 1 has already started/, 'chain', 'set', '1', '3,2', '1', '--json');
  assert.deepEqual(json('chain', 'remove', '6'), { id: other.id, removed: true });
  ok('rm', '6', '--no-notify');
  rejects(/Note 6 is removed/, 'chain', 'create', '5', '6', '--json');
  assert.equal(json('chain', 'set', '1', '3', '1', '5,2').id, created.id);
  assert.deepEqual(steps(1), [['3 now'], ['1 next'], ['2 waiting', '5 waiting']]);
  rejects(/Note 4 is not in a task chain/, 'chain', 'show', '4', '--json');
  ok('done', '3', '--no-notify');
  assert.deepEqual(steps(1)[0], ['3 done']);
  rejects(/Step 1 is already done/, 'chain', 'set', '1', '3', '4', '1', '--json');
  rejects(/Step 1 is already done/, 'chain', 'set', '1', '3', '2', '1', '--json');
  assert.deepEqual(json('chain', 'set', '1', '3', '1', '2', '5,4').steps[1][0].status, 'ready', 'The next task keeps its turn');
  ok('chain', 'remove', '1');
  assert.deepEqual(store.notes({ all_states: true }).map(note => note.state), ['active', 'active', 'done', 'active', 'active', 'removed']);
  for (const args of [[], ['reaction'], ['create'], ['create', '1', '2,'], ['show'], ['show', '1', '2'], ['set', '1']]) assert.throws(() => arguments_(['chain', ...args]));
});

test('an agent the judge sent back links new tasks only to each other, until the user writes', t => {
  const { f: { database: db, env, root }, ok, json, rejects, store } = (f => ({ f, ...f }))(chains(t, 2)), file = join(root, 'session.jsonl'), run = { id: 'run', task: 1, file, started: 1, finished: 2, usd: null };
  store.transition(1n, 'start'); ok('add', '--tag=Docs', 'Tagged'); env.PI_SESSION_ID = 'own';
  LocalStore.openTask(db, 'own', file, 1); LocalStore.recordRun(db, run); LocalStore.recordStop(db, 1, 'run');
  const { tag, text, agent_notes } = store.get(1n), verdict = { verdict: 'send_back' as const, reason: 'Save them.', model: null, thinking: null, usd: null, commits: {} };
  ok('add', '--tag=Docs', '--after=2', '--checked', 'Before');
  LocalStore.recordVerdict(db, 1, 'run', verdict, judgedContent({ started: store.last_start(1n), tag, text, agent_notes })); LocalStore.sendBack(db, 'run');
  assert.ok(LocalStore.takeSentBack(db, 1, file));
  rejects(/only be linked to each other, not to note 1\./, 'add', '--tag=Docs', '--json', '--after=1', 'X');
  rejects(/not to note 2/, 'agent', 'create', '--text=X', '--tag=Docs', '--after=2');
  const { id } = json('add', '--tag=Docs', '--checked', 'First'); ok('add', '--tag=Docs', `--after=${id}`, '--checked', 'Second');
  rejects(/not to note 1/, 'chain', 'create', '1', String(id + 1), '--json');
  const other = Number(store.add('Another session’s')); rejects(new RegExp(`not to note ${other}`), 'add', '--tag=Docs', '--json', `--after=${other}`, 'X');
  LocalStore.openTask(db, 'own', file, null); ok('add', '--tag=Docs', '--after=2', '--checked', 'Without the task'); LocalStore.openTask(db, 'own', file, 1);
  LocalStore.recordInput(db, 1, Date.now() + 1, true); ok('add', '--tag=Docs', '--after=1', '--checked', 'The user asked');
});

test('--after creates the task in the step after the listed tasks, or creates nothing', t => {
  const f = chains(t, 5), { ok, json, steps, rejects } = f;
  assert.equal(json('add', '--tag=Docs', '--after', '2,1', 'After both').id, 6);
  assert.deepEqual(steps(1), [['1 next', '2 next'], ['6 waiting']], 'Unlinked tasks become step 1 together');
  ok('add', '--tag=Docs', '--after=2', '--tag=Docs', '--no-notify', 'Parallel');
  ok('agent', 'create', '--text=Last', '--tag=Docs', '--after=1,7');
  assert.deepEqual(steps(1), [['1 next', '2 next'], ['6 waiting', '7 waiting'], ['8 waiting']]);
  json('chain', 'create', '3', '4');
  const folder = join(f.root, 'New');
  const create = ['agent', 'create', '--text=X', '--tag=New', '--folder', folder];
  rejects(/not in the same task chain/, ...create, '--after=1,3');
  rejects(/not in the same task chain/, ...create, '--after=1,5');
  rejects(/No note with ID 99/, ...create, '--after=99');
  rejects(/Note 1 is listed more than once/, ...create, '--after=1', '--after=1');
  ok('done', '5', '--no-notify');
  rejects(/Note 5 is already done.*without --after 5/, ...create, '--after=5');
  rejects(/without --after 5/, 'add', '--json', '--after=1,5', 'X');
  ok('start', '6', '--no-notify');
  rejects(/Step 2 has already started/, 'add', '--json', '--after=1', 'X');
  ok('done', '3', '--no-notify'); ok('done', '4', '--no-notify');
  rejects(/Step 2 is already done/, ...create, '--after=4');
  rejects(/Step 2 has already started/, ...create, '--after=3');
  ok('done', '1', '--no-notify');
  rejects(/Step 1 has already started/, 'chain', 'set', '1', '1,6', '2,7', '8', '--json');
  rejects(/Step 1 is already done/, 'chain', 'set', '1', '1', '2', '6,7', '8', '--json');
  assert.equal(json('chain', 'set', '1', '1,2', '6,7', '8').steps.length, 3, 'An unstarted task keeps its place beside a done one');
  assert.ok(!existsSync(folder));
  f.store.connection.exec("CREATE TRIGGER fail_link BEFORE INSERT ON chain_tasks BEGIN SELECT RAISE(ABORT, 'link failed'); END");
  rejects(/link failed/, 'add', '--json', '--after=8', 'Roll back the insert');
  assert.throws(() => arguments_([...create, '--after=1', '--cwd', f.root]), /cannot be combined with --cwd/);
});

test('--after preserves a pending start when the completed predecessor was removed', t => {
  const { ok, json, store } = chains(t, 2);
  json('chain', 'create', '1', '2');
  ok('done', '1', '--no-notify');
  ok('rm', '1', '--no-notify');
  json('add', '--after=2', 'Next');
  assert.equal(store.ready_task([])?.id, 2n);
  json('chain', 'set', '2', '2', '3');
  assert.equal(store.ready_task([])?.id, 2n, 'Saving unchanged steps keeps the pending start');
});

test('saving after removal holds a pending launch behind an unfinished step', t => {
  const { json, store } = chains(t, 3);
  json('chain', 'create', '1', '2', '3');
  store.transition(2n, 'done');
  store.transition(2n, 'rm');
  json('chain', 'set', '1', '1', '3');
  assert.equal(store.ready_task([]), null);
  store.transition(1n, 'done');
  assert.equal(store.ready_task([])?.id, 3n);
});

test('a waiting task can stay after its completed predecessor but not move after another', t => {
  const { json, store, rejects } = chains(t, 4);
  json('chain', 'create', '1', '2', '3', '4');
  store.schedule(2n, '2099-01-01T00:00:00.000000+00:00');
  store.transition(1n, 'done');
  store.transition(2n, 'restore');
  store.transition(3n, 'done');
  json('chain', 'set', '1', '1', '2', '3', '4');
  rejects(/Step 2 is already done/, 'chain', 'set', '1', '1', '3', '2', '4', '--json');
});

test('an agent links the task it creates, after comparing the open notes', t => {
  const f = chains(t, 1), { ok, steps } = f;
  ok('agent', 'create', '--text=Parent', '--tag=Docs');
  f.env.PI_SESSION_ID = 'worker';
  ok('add', '--json', '--after=1', 'Next');
  const followUp = ['agent', 'create', '--checked', '--text=Follow up', '--tag=Docs', '--follow-up-to=2', '--request-id', randomUUID()];
  const child = ok(...followUp, '--after=3');
  assert.equal(ok(...followUp, '--after=3'), child, 'A retry does not link again');
  assert.match(f.cli(...followUp, '--after=1').stdout, /different follow-up/);
  assert.deepEqual(steps(1), [['1 next'], ['3 waiting'], ['4 waiting']]);
});
