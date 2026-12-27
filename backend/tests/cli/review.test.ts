import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { managedReview } from './fixture.ts';
test('a pre-upgrade worker cannot be parked or receive an undeliverable correction', t => {
  const { f, local, key, rev, command, response, snapshot, changes } = managedReview(t);
  const inbox = new DatabaseSync(f.database + '.local.db');
  try { inbox.exec('DELETE FROM review_channels'); } finally { inbox.close(); }
  local.finish(key, 'response', 'Ready', rev());
  response();
  command('agent', 'complete', '1', '--expected-updated-at', rev(), '--message', 'Ready.\n\nPreview: Open it.');
  assert.equal(response().status, 'closed');
  changes(rev());
  assert.equal(snapshot().tasks[0].launch_id, null);
});

test('unassigning a parked review retires it without false private activity', t => {
  const { local, manager, key, command, complete } = managedReview(t);
  const { revision } = complete();
  command('agent', 'unassign', '1', '--expected-updated-at', revision);
  local.finish(key, 'interrupted');
  local.detached(key, 'busy');
  local.detached(key, 'settled');
  local.finish(key, 'exited');
  assert.ok(local.exited(1, key.launch_id, manager, key.worker_session));
  assert.deepEqual(local.notifications(manager), []);
});

test('unassigning a queued correction keeps the attached worker without reactivating the manager', t => {
  const { f, key, command, complete, changes, snapshot, rev, wakes } = managedReview(t);
  changes(complete().revision);
  command('agent', 'unassign', '1', '--expected-updated-at', rev());
  const task = command('agent', 'get', '1');
  assert.equal(task.state, 'active');
  assert.deepEqual(task.unassigned_worker, { launch: key.launch_id, session: key.worker_session });
  assert.deepEqual(snapshot().tasks, []);
  assert.deepEqual(wakes(), []);
  f.person('agent', 'assign', '1', '--expected-updated-at', rev());
  command('agent', 'unassign', '1', '--expected-updated-at', rev());
  assert.equal(command('agent', 'get', '1').unassigned_worker, undefined);
});

test('an exited review wakes its ordinary owner and permits queue reconciliation', t => {
  const { f, local, manager, token, key, complete, changes } = managedReview(t);
  const { revision } = complete();
  local.finish(key, 'exited');
  local.stopManager(token);
  const next = local.startManager().token;
  assert.ok(local.connectManager(next, 'other'));
  Object.assign(f.env, { PI_SESSION_ID: 'other', PINOTE_MANAGER_LEASE: next });
  changes(revision);
  assert.equal(local.queueNotices(f.database, manager).length, 1);
  assert.equal(local.queueNotices(f.database, 'other', next).length, 1);
  assert.equal(JSON.parse(f.ok('agent', 'executions')).tasks[0].launch_id, null);
});

for (const source of ['Manager chat', 'Electron']) test(`${source} can request corrections from the same parked review worker`, t => {
  const { f, store, local, manager, token, id, key, rev, command, snapshot, response, complete, feedback,
    reply, message, changes, wakes, block, unblock } = managedReview(t);
  let review = complete();
  local.disconnectManager(token, false);
  const status = local.managerStatus(store.connection);
  assert.equal(status.state, 'disconnected');
  assert.equal(status.session, manager);
  assert.equal(f.cli(...reply(review.event, review.revision)).status, 1, 'disconnected lease');
  const resumed = local.startManager(status.session);
  assert.notEqual(resumed.token, token);
  assert.ok(local.connectManager(resumed.token, manager));
  assert.equal(f.cli(...reply(review.event, review.revision)).status, 1, 'superseded lease');
  f.env.PINOTE_MANAGER_LEASE = resumed.token;

  let previousEvent: string | undefined;
  for (let round = 0; round < (source === 'Manager chat' ? 2 : 1); round++) {
    const { event, revision } = review;
    if (source === 'Manager chat') {
      assert.equal(f.cli(...reply('wrong-event', revision)).status, 1);
      assert.equal(f.cli(...reply(event, revision, 'wrong-launch')).status, 1);
      assert.equal(f.cli(...reply(event, 'stale-revision')).status, 1);
    }
    block();
    const assigned = source === 'Manager chat' ? command(...reply(event, revision)) : changes(revision);
    assert.equal(assigned.agent_status, 'assigned');
    assert.equal(assigned.agent_feedback, feedback);
    const pending = rev();
    assert.notEqual(pending, revision);
    const { occupied, tasks: [task] } = snapshot();
    assert.equal(occupied, 1);
    assert.deepEqual([task.agent_status, task.worker_state, task.launch_id, task.pi_session_id, task.pending_human_reply],
      ['assigned', 'review', key.launch_id, key.worker_session, true]);
    assert.throws(() => changes(revision), /changed/);
    assert.equal(f.cli(...reply(event, pending)).status, 1, 'cannot overwrite pending corrections');
    assert.deepEqual(wakes(), [], 'at capacity there is no reply wake');
    assert.equal(f.cli(...message(event)).status, 1, 'at capacity the parked worker cannot resume');
    assert.equal(rev(), pending);
    assert.equal(local.queued(key), undefined);

    unblock();
    assert.deepEqual(wakes().map(e => [e.outcome, e.task_id, e.launch_id, e.revision]), [['reply', Number(id), key.launch_id, pending]]);
    assert.equal(f.cli('message', '1', feedback).status, 1, 'an unguarded message cannot resume a parked worker');
    assert.equal(f.cli('message', '1', feedback, '--expected-updated-at', pending).status, 2, 'event required');
    assert.equal(f.cli('message', '1', feedback, '--reply-to', event).status, 2, 'revision required');
    assert.equal(f.cli(...message(event, revision)).status, 1, 'review revision is stale');
    assert.equal(f.cli(...message(event, pending, 'different feedback')).status, 1);
    if (previousEvent) assert.equal(f.cli(...message(previousEvent, pending)).status, 1, 'prior event is stale even with the new revision');
    assert.equal(rev(), pending);
    assert.equal(local.queued(key), undefined);
    assert.equal(command(...message(event, pending)).reply_to, event);
    const { occupied: active, tasks: [working] } = snapshot();
    assert.equal(active, 1);
    assert.deepEqual([working.agent_status, working.worker_state, working.launch_id, working.pi_session_id, working.pending_human_reply],
      ['working', 'queued', key.launch_id, key.worker_session, undefined]);
    assert.notEqual(working.updated_at, pending);
    assert.deepEqual({ ...local.queued(key) }, { reply: feedback, reply_to: event, revision: working.updated_at });
    assert.equal(f.cli(...message(event, pending)).status, 1, 'duplicate delivery');
    assert.equal(f.cli(...message(event, working.updated_at)).status, 1, 'refreshing the revision does not allow replay');
    assert.deepEqual(wakes(), []);
    assert.ok(local.take(key, event));
    assert.equal(local.take(key, event), false);
    previousEvent = event;
    review = complete();
    assert.notEqual(review.event, event);
  }

  f.env.PI_SESSION_ID = f.env.PINOTE_MANAGER_LEASE = undefined;
  f.ok('--no-notify', 'done', '1', '--from-footer', 'accept', '--launch-id', key.launch_id, '--pi-session-id', key.worker_session,
    '--expected-updated-at', review.revision);
  assert.equal(store.get(id).state, 'done');
  Object.assign(f.env, { PI_SESSION_ID: manager, PINOTE_MANAGER_LEASE: resumed.token });
  assert.equal(snapshot().occupied, 0);
  assert.equal(response().status, 'closed');
  assert.equal(f.cli(...message(review.event, review.revision)).status, 1, 'pre-acceptance revision is stale');
  assert.equal(f.cli(...message(review.event)).status, 1, 'even the final event cannot reopen an accepted inbox');
  assert.equal(local.take(key, review.event), false);
  assert.equal(local.beginWatcher(key), false);
});

test('Manager chat can queue a correction after reading the original worker’s confirmed exit', t => {
  const { f, local, key, command, response, complete, snapshot, reply, feedback } = managedReview(t);
  const { event, revision } = complete();
  local.finish(key, 'exited');
  assert.equal(f.cli(...reply(event, revision)).status, 1, 'the last response no longer authorizes a correction');
  const exit = response().events.at(-1);
  assert.equal(exit.outcome, 'exited');
  assert.equal(command(...reply(exit.event_id, revision)).agent_status, 'assigned');
  const { occupied, tasks: [task] } = snapshot();
  assert.equal(occupied, 0);
  assert.equal(task.launch_id, null);
  assert.equal(task.agent_feedback, feedback);
});

for (const exit of [true, false]) test(`pending review corrections cannot resume after worker ${exit ? 'exit' : 'takeover'}`, t => {
  const { f, store, local, manager, id, key, rev, snapshot, response, complete, feedback, message, changes, wakes, block, unblock } = managedReview(t);
  const { event, revision } = complete();
  block();
  changes(revision);
  assert.equal(snapshot().tasks[0].pending_human_reply, true);
  if (exit) {
    local.finish(key, 'exited');
    assert.equal(store.managerCounts().occupied, 1, 'exiting a parked worker cannot credit the unrelated occupied slot');
    const { occupied, tasks: [fallback] } = snapshot();
    assert.equal(occupied, 1);
    assert.equal(fallback.agent_status, 'assigned');
    assert.equal(fallback.agent_feedback, feedback);
    assert.equal(fallback.launch_id, null);
    assert.equal(fallback.pi_session_id, null);
    assert.equal(fallback.pending_human_reply, undefined);
  } else {
    local.finish(key, 'interrupted');
    local.detached(key, 'busy');
    local.detached(key, 'settled');
  }
  unblock();
  assert.ok(!wakes().some(e => e.outcome === 'reply' && e.launch_id === key.launch_id));
  assert.equal(f.cli(...message(event)).status, 1);
  if (!exit) {
    const settlement = response().events.at(-1);
    assert.equal(settlement.outcome, 'settled');
    assert.equal(f.cli(...message(settlement.event_id)).status, 1, 'reading the manual settlement cannot reopen the inbox');
  }
  assert.equal(local.queued(key), undefined);
  assert.equal(local.take(key, event), false);
  assert.equal(local.beginWatcher(key), false);
  assert.equal(store.get(id).agent_status, 'assigned');
  assert.equal(store.get(id).agent_feedback, feedback);
  if (exit) {
    store.reserveDispatch(id, rev(), 'replacement', manager);
    assert.equal(snapshot().occupied, 1, 'the fallback assignment can reserve a fresh slot');
  }
});
