import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../../src/store.ts';
import { LocalStore } from '../../../pi/extension/local-store.ts';
import { fixture } from './fixture.ts';
for (const managed of [true, false]) test(`a saved ${managed ? 'managed' : 'standalone'} PR report requires fresh verification after takeover`, t => {
  const f = fixture(t), manager = managed ? 'owner' : undefined;
  const store = new Store(f.database), local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); store.close(); });
  f.env.PI_SESSION_ID = manager;
  const id = store.add('PR delivery', { assign: true }), rev = () => store.get(id).updated_at;
  const key = { launch_id: 'launch', worker_session: 'worker' };
  store.reserveDispatch(id, rev(), key.launch_id, manager);
  local.reserve(key.launch_id, Number(id), rev(), manager ?? '');
  assert.ok(local.bind(key, Number(id), rev()));
  store.agentAction(id, 'work', rev(), undefined, { boundManager: manager, launchId: key.launch_id, piSessionId: key.worker_session });
  const merged = ['https://github.com/org/repo/pull/353'];
  store.update_agent(id, { PRs: merged }, [], { expected_updated_at: rev() });
  local.finish(key, 'response', 'PR opened', rev());
  const command = (message: string, event?: string) => ['agent', 'complete', '1', '--expected-updated-at', rev(),
    '--message', message, ...event ? ['--reply-to', event] : []];
  const save = (message: string, event?: string) => JSON.parse(f.ok(...command(message, event)));
  const publish = () => local.publishReview(key.launch_id, () => store.agentAction(id, 'publish_review', rev(), undefined,
    { merged, launchId: key.launch_id, inbox: local }));
  assert.equal(save('Original').waiting_for_prs, true);
  assert.equal(local.inspect(key.launch_id, manager ?? '')?.worker_state, 'idle');
  if (manager) {
    const send = (event: string) => f.cli('message', '1', 'Continue', '--reply-to', event, '--expected-updated-at', rev()).status;
    const first = local.response(Number(id), manager)!.events[0];
    assert.equal(send(first.event_id), 1, 'do not wake a worker awaiting merges implicitly');
    assert.ok(local.beginWatcher(key));
    local.finish(key, 'interrupted', '', rev());
    assert.equal(publish(), undefined, 'a paused worker still owns the task');
    const paused = JSON.parse(f.ok('response', '1', '--json'));
    assert.equal(paused.status, 'paused');
    assert.deepEqual(paused.events.map((e: { outcome: string }) => e.outcome), ['response', 'interrupted']);
    const event = paused.events.at(-1).event_id;
    assert.match(f.cli('message', '1', 'Verify', '--clarify', '--reply-to', event, '--expected-updated-at', rev()).stdout, /idle worker/);
    assert.equal(store.get(id).waiting_for_prs, true);
    assert.equal(f.cli('message', '1', 'Continue').status, 1, 'a pause requires explicit event and revision');
    assert.equal(send(first.event_id), 1);
    assert.equal(send(event), 0);
    assert.equal(send(event), 1);
    assert.ok(local.take(key, event));
    local.finish(key, 'response', 'Updated', rev());
  }
  local.finish(key, 'interrupted');
  assert.equal(publish(), undefined);
  const verified = 'Resolved conflicts.\nPreview: demo\nVerification: tested and reviewed, CI green.';
  for (let i = 0; i < 2; i++) {
    local.detached(key, 'busy');
    assert.equal(publish(), undefined);
    const submit = () => f.cli('agent', 'complete', '1', '--expected-updated-at', rev(), '--message', verified);
    assert.notEqual(submit().status, 0);
    local.detached(key, 'interrupted');
    assert.notEqual(submit().status, 0);
    local.detached(key, 'busy');
    local.detached(key, 'settled');
    const inspect = () => JSON.parse(f.ok('agent', 'executions')).tasks[0].last_event_id;
    const old = inspect();
    assert.ok(old);
    local.detached(key, 'busy');
    local.detached(key, 'settled');
    if (manager) {
      const event = local.response(Number(id), manager)!.events.at(-1)!.event_id;
      assert.match(f.cli('message', '1', 'Verify', '--clarify', '--reply-to', event, '--expected-updated-at', rev()).stdout, /idle worker/);
      assert.equal(store.get(id).waiting_for_prs, true);
    } else assert.notEqual(submit().status, 0, 'standalone verification needs the event ID');
    assert.match(f.cli(...command(verified, old)).stdout, /--reply-to EVENT/);
    assert.equal(publish(), undefined, 'reading the settlement is not verification');
    assert.equal(save(verified, inspect()).waiting_for_prs, true);
  }
  assert.equal(publish()?.agent_report, verified);
  assert.equal(store.get(id).agent_status, 'complete');
  assert.equal(store.get(id).state, 'in_progress');
  local.finish(key, 'exited');
  assert.deepEqual(local.notifications(manager ?? '').map(e => e.outcome), managed ? ['exited'] : []);
  assert.equal(local.inspect(key.launch_id, manager ?? '')?.last_outcome, 'exited');
});

for (const field of ['PRs', 'PR']) test(`message uses a recorded PR event for a canonical ${field} link`, t => {
  const f = fixture(t), manager = f.env.PI_SESSION_ID = 'owner';
  const store = new Store(f.database), local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); store.close(); });
  const id = store.add('PR delivery', { assign: true }), rev = () => store.get(id).updated_at;
  const key = { launch_id: 'launch', worker_session: 'worker' };
  store.reserveDispatch(id, rev(), key.launch_id, manager);
  local.reserve(key.launch_id, Number(id), rev(), manager);
  assert.ok(local.bind(key, Number(id), rev()));
  store.agentAction(id, 'work', rev(), undefined, { boundManager: manager, launchId: key.launch_id, piSessionId: key.worker_session });
  const url = 'https://github.com/org/repo/pull/353';
  const link = '[Delivery](https://github.com/Org/Repo/pull/353/)';
  const setLink = (value: string) => store.update_agent(id, { [field]: field === 'PRs' ? [value] : value }, [], { expected_updated_at: rev() });
  setLink(link);
  local.finish(key, 'response', 'PR opened', rev());
  const readWorker = () => JSON.parse(f.ok('response', String(id))).events.at(-1).event_id as string;
  let workerEvent = readWorker();
  assert.equal(JSON.parse(f.ok('agent', 'complete', String(id), '--expected-updated-at', rev(), '--message', 'PR opened')).waiting_for_prs, true);
  local.recordPRs(Number(id), key.launch_id, [{ url, state: 'conflict', observation: { head: 'a'.repeat(40) } }]);
  const prEvent = local.prNotices(f.database, manager)[0].event_id;
  const message = ['message', String(id), 'Resolve the conflicts'];
  const reply = (revision = rev()) => [...message, '--reply-to', workerEvent, '--expected-updated-at', revision];
  const send = (revision = rev()) => [...reply(revision), '--pr-event', prEvent];
  assert.equal(f.cli(...reply()).status, 1, 'no implicit follow-up on a saved report');
  const stale = rev();
  setLink('https://github.com/org/repo/pull/354');
  assert.equal(f.cli(...send()).status, 1, 'a PR event cannot authorize work on a link that was replaced');
  setLink(link);
  assert.match(f.cli(...send(stale)).stdout, /changed elsewhere/);
  assert.equal(JSON.parse(f.ok(...send())).reply_to, workerEvent);
  assert.equal(local.queued(key)?.reply, 'Resolve the conflicts');
  assert.ok(local.take(key, workerEvent));
  local.finish(key, 'response', 'Conflicts resolved', rev());
  workerEvent = readWorker();
  assert.equal(f.cli(...send()).status, 1, 'a fresh worker response does not make the PR event reusable');

  store.agentAction(id, 'needs_input', rev(), 'Which platform?', { manager });
  local.recordPRs(Number(id), key.launch_id, [{ url, state: 'failed', observation: { head: 'b'.repeat(40) } }]);
  const failure = local.prNotices(f.database, manager).at(-1)!.event_id;
  const fix = () => [...reply(), '--pr-event', failure];
  assert.match(f.cli(...fix()).stdout, /needs_input/);
  store.agentAction(id, 'reply', rev(), 'Linux');
  assert.match(f.cli(...fix()).stdout, /pending_human_reply/);
  assert.equal(local.queued(key), undefined);
  f.ok('message', String(id), 'Linux', '--reply-to', workerEvent, '--expected-updated-at', rev());
  assert.ok(local.take(key, workerEvent));
  local.finish(key, 'response', 'Using Linux', rev());
  workerEvent = readWorker();
  assert.equal(JSON.parse(f.ok(...fix())).reply_to, workerEvent, 'the PR issue was not consumed');
});

for (const quit of [true, false]) test(`standalone ${quit ? 'quit' : 'reap'} releases just the exited slot across restart`, t => {
  const f = fixture(t), store = new Store(f.database), local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); store.close(); });
  store.executions(1);
  const id = store.add('Standalone', { assign: true }), other = store.add('Other', { assign: true });
  const key = { launch_id: 'first', worker_session: 'worker' };
  const rev = store.get(id).updated_at;
  store.reserveDispatch(id, rev, key.launch_id);
  local.reserve(key.launch_id, Number(id), rev, '');
  assert.ok(local.bind(key, Number(id), rev));
  store.agentAction(id, 'work', rev, undefined, { launchId: key.launch_id, piSessionId: key.worker_session });
  local.finish(key, 'interrupted', 'private');
  const snapshot = () => JSON.parse(f.ok('agent', 'executions'));
  assert.equal(snapshot().occupied, 1);
  if (quit) local.finish(key, 'exited');
  else {
    const db = new DatabaseSync(f.database + '.local.db');
    db.exec("UPDATE executions SET pid=2147483647 WHERE launch_id='first'");
    db.close();
  }
  const state = snapshot();
  assert.equal(state.occupied, 0);
  assert.equal(state.tasks[0].last_outcome, 'exited');
  assert.equal(state.tasks[0].agent_status, 'working');
  assert.equal(state.tasks[0].launch_id, key.launch_id);
  assert.equal(store.managerCounts().occupied, 0);
  store.reserveDispatch(other, store.get(other).updated_at, 'second');
  local.finish(key, 'exited');
  assert.equal(snapshot().occupied, 1);
  assert.deepEqual(local.notifications(''), []);
});

for (const manager of ['owner', null]) test(`exit between binding and pickup releases only the ${manager ?? 'standalone'} launch slot`, t => {
  const f = fixture(t), store = new Store(f.database), local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); store.close(); });
  store.executions(1);
  const id = store.add('Pickup', { assign: true }), next = store.add('Next', { assign: true });
  const key = { launch_id: 'reserved', worker_session: 'worker' };
  const revision = store.get(id).updated_at;
  store.reserveDispatch(id, revision, key.launch_id, manager);
  local.reserve(key.launch_id, Number(id), revision, manager ?? '');
  assert.equal(store.managerCounts().occupied, 1);
  assert.ok(local.bind(key, Number(id), revision));
  assert.equal(store.managerCounts().occupied, 1);
  const inbox = new DatabaseSync(f.database + '.local.db');
  inbox.exec('UPDATE executions SET pid=2147483647');
  inbox.close();
  const state = JSON.parse(f.ok('agent', 'executions'));
  assert.equal(state.occupied, 0);
  assert.equal(state.tasks[0].launch_id, key.launch_id);
  assert.equal(state.tasks[0].agent_status, 'assigned');
  assert.equal(state.tasks[0].pi_session_id, null);
  assert.equal(local.inspect(key.launch_id, manager ?? '')?.last_outcome, 'exited');
  assert.throws(() => store.reserveDispatch(id, revision, 'duplicate', manager), /already reserved/);
  store.reserveDispatch(next, store.get(next).updated_at, 'next', manager);
  assert.notEqual(f.cli('agent', 'work', '1', '--launch-id', key.launch_id, '--pi-session-id', key.worker_session,
    '--expected-updated-at', revision).status, 0);
  assert.equal(store.managerCounts().occupied, 1);
  assert.deepEqual(local.notifications(manager ?? '').map(e => e.outcome), manager ? ['exited'] : []);
});

test('a stale activity marker after exit COMMIT blocks neither verified reporting nor PR publication', t => {
  const f = fixture(t), store = new Store(f.database), local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); store.close(); });
  const manager = f.env.PI_SESSION_ID = 'manager';
  const id = store.add('Delivery', { assign: true }), rev = () => store.get(id).updated_at;
  const key = { launch_id: 'bound', worker_session: 'worker' };
  store.reserveDispatch(id, rev(), key.launch_id, manager);
  local.reserve(key.launch_id, Number(id), rev(), manager);
  assert.ok(local.bind(key, Number(id), rev()));
  store.agentAction(id, 'work', rev(), undefined, { launchId: key.launch_id, boundManager: manager, piSessionId: key.worker_session });
  const merged = ['https://github.com/org/repo/pull/123'];
  store.update_agent(id, { PRs: merged }, [], { expected_updated_at: rev() });
  local.finish(key, 'response', 'PR opened', rev());
  local.finish(key, 'interrupted');
  local.defer(key, 'settled');
  const file = f.database + '.local.db.bound.busy', marker = readFileSync(file);
  local.finish(key, 'exited');
  writeFileSync(file, marker);
  const response = JSON.parse(f.ok('response', '1', '--json'));
  assert.deepEqual(response.events.map((e: any) => e.outcome), ['response', 'interrupted', 'settled', 'exited']);
  assert.equal(response.detached_busy, undefined);
  const report = 'Resolved.\nPreview: demo\nVerification: verified final PR, tests and review; no CI.';
  writeFileSync(file, marker);
  const note = JSON.parse(f.ok('agent', 'complete', '1', '--expected-updated-at', rev(),
    '--reply-to', response.events.at(-1).event_id, '--message', report));
  assert.equal(note.waiting_for_prs, true);
  writeFileSync(file, marker);
  assert.equal(local.publishReview(key.launch_id, () => store.agentAction(id, 'publish_review', rev(), undefined,
    { merged, launchId: key.launch_id, inbox: local }))?.agent_report, report);
  assert.equal(existsSync(file), false);
  assert.equal(store.get(id).state, 'in_progress');
});

test('Manager counts use the same reservation snapshot when an exited dispatch is reconciled', t => {
  const f = fixture(t), manager = 'owner', launchId = 'launch';
  const writer = new Store(f.database);
  writer.connection.exec('PRAGMA journal_mode=WAL');
  const status = new Store(f.database, { readOnly: true }), local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); status.close(); writer.close(); });
  const id = writer.add('Delivery', { assign: true }), rev = () => writer.get(id).updated_at;
  const key = { launch_id: launchId, worker_session: 'worker' };
  writer.reserveDispatch(id, rev(), launchId, manager);
  local.reserve(launchId, Number(id), rev(), manager);
  assert.ok(local.bind(key, Number(id), rev()));
  writer.agentAction(id, 'work', rev(), undefined, { launchId, boundManager: manager, piSessionId: key.worker_session });
  local.finish(key, 'exited');
  assert.equal(status.managerCounts().occupied, 0);
  const credit = LocalStore.releasedSlots;
  t.mock.method(LocalStore, 'releasedSlots', (notes: DatabaseSync, path: string) => {
    writer.agentAction(id, 'complete', rev(), 'Verified', { manager });
    return credit(notes, path);
  }, { times: 1 });
  assert.equal(status.managerCounts().occupied, 0);
  assert.equal(writer.get(id).agent_status, 'complete');
  assert.equal(status.managerCounts().occupied, 0);
});

test('new manual work is serialized through the notes COMMIT', t => {
  const f = fixture(t), manager = 'owner', launchId = 'launch';
  const store = new Store(f.database), inbox = LocalStore.open(f.database, true)!;
  t.after(() => { inbox.close(); store.close(); });
  const id = store.add('Delivery', { assign: true }), rev = () => store.get(id).updated_at;
  store.reserveDispatch(id, rev(), launchId, manager);
  store.agentAction(id, 'work', rev(), undefined, { launchId, boundManager: manager, piSessionId: 'worker' });
  const probe = new DatabaseSync(f.database + '.local.db.activity.lock');
  t.after(() => probe.close());
  let checked = false;
  const exec = store.connection.exec.bind(store.connection);
  t.mock.method(store.connection, 'exec', (sql: string) => {
    if (sql === 'COMMIT') {
      assert.throws(() => probe.exec('BEGIN EXCLUSIVE'), /locked/);
      checked = true;
    }
    exec(sql);
  });
  store.agentAction(id, 'complete', rev(), 'Report', { manager, launchId, inbox });
  assert.ok(checked);
  probe.exec('BEGIN EXCLUSIVE; ROLLBACK');
});
