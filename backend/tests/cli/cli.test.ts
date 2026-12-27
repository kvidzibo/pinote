import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, realpathSync, statSync, writeFileSync, existsSync, readFileSync, symlinkSync, unlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { spawnSync, execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { arguments_, positive_id, event_cursor, event_limit } from '../../src/cli.ts';
import { Backups } from '../../src/backups.ts';
import { Store } from '../../src/store.ts';
import { LocalStore } from '../../../pi/extension/local-store.ts';
// CI builds first. Standalone test runs must not depend on a possibly stale dist/.
const entry = resolve(import.meta.dirname, process.env.PINOTE_TEST_WRAPPERS === '1' ? '../../bin/pinote' : '../../src/cli-entry.ts');
function fixture(t: {after(fn:()=>void):void}) {
  const root = mkdtempSync(join(tmpdir(),'pinote-cli-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const bin = join(root,'bin'); mkdirSync(bin);
  const database = join(root,'data/pinote/notes.db');
  const capture = join(root,'render');
  writeFileSync(join(bin,'dunstify'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$CAPTURE"\n', {mode:0o700});
  const env = {...process.env, HOME:root, PI_SESSION_ID:undefined as string | undefined, PINOTE_MANAGER_LEASE:undefined as string | undefined,
    XDG_DATA_HOME:join(root,'data'), XDG_STATE_HOME:join(root,'state'), PATH:`${bin}:/usr/bin:/bin`, CAPTURE:capture, TZ:'UTC'};
  const cli = (...args:string[]) => spawnSync(process.execPath,['--experimental-strip-types',entry,...args],{env,encoding:'utf8'});
  const ok = (...args:string[]) => { const result=cli(...args); assert.equal(result.status,0, result.stdout+result.stderr); return result.stdout; };
  return {root,bin,database,capture,cli,ok,env};
}
test('racing CLI dispatches reserve before Kitty, including an uncertain outcome', async t => {
  const f = fixture(t);
  const agent = (...args: string[]) => JSON.parse(f.ok('agent', ...args));
  const tasks = ['first', 'second', 'third'].map(text => {
    const added = agent('create', '--text', text, '--tag', 'project', '--folder', join(f.root, 'project'));
    return agent('assign', String(added.id), '--expected-updated-at', added.updated_at);
  });
  writeFileSync(join(f.bin, 'pi'), '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  writeFileSync(join(f.bin, 'kitty'), `#!/bin/sh
if [ "$4" = launch ]; then
  printf '%s\\n' "$@" >> "$CAPTURE"
  if [ "$FAIL" = yes ]; then exit 1; fi
  echo 42
fi
`, { mode: 0o700 });
  const env = { ...f.env, KITTY_LISTEN_ON: 'unix:@isolated', FAIL: 'yes' };
  const dispatch = (index: number) => new Promise<number>((resolve, reject) => {
    const task = tasks[index];
    execFile(process.execPath, ['--experimental-strip-types', entry, 'kitty', String(task.id), '--dispatch', '--expected-updated-at', task.updated_at],
      { env }, (error, stdout) => {
        if (!stdout.includes('"outcome"')) reject(error ?? new Error(stdout));
        else resolve(Number(error?.code ?? 0));
      });
  });
  assert.equal(agent('executions').max_parallel, 3);
  for (const n of ['0', '-1', '1.5', '9007199254740992'])
    assert.throws(() => arguments_(['agent', 'executions', '--max-parallel', n]), /positive safe integer/);
  assert.equal(agent('executions', '--max-parallel', '2').occupied, 0);
  assert.deepEqual((await Promise.all([dispatch(0), dispatch(0)])).sort(), [1, 3]);
  env.FAIL = 'no';
  assert.deepEqual((await Promise.all([dispatch(1), dispatch(2)])).sort(), [0, 1]);
  const { tasks: snapshot, max_parallel, occupied } = agent('executions');
  assert.deepEqual([max_parallel, occupied, snapshot[0].launch_state], [2, 2, 'uncertain']);
  assert.equal(snapshot.filter((task: any) => task.launch_state === 'launched').length, 1);
  assert.equal(await dispatch(0), 1);
  const args = readFileSync(f.capture, 'utf8').split('\n');
  assert.equal(args.filter(arg => arg === 'launch').length, 2);
  assert.equal(args.includes('--location=first'), false, 'standalone dispatch has no manager');
  const activity = LocalStore.open(f.database)!;
  t.after(() => activity.close());
  assert.equal(activity.inspect(snapshot[0].launch_id, '')?.worker_state, 'starting');
  const release = ['release', '1', '--expected-updated-at', tasks[0].updated_at, '--launch-id'];
  assert.equal(f.cli('agent', ...release, 'wrong').status, 1);
  const future = Date.now() + 180_000;
  const clock = t.mock.method(Date, 'now', () => future);
  activity.reap('');
  clock.mock.restore();
  assert.equal(activity.inspect(snapshot[0].launch_id, '')?.worker_state, 'closed');
  assert.deepEqual(activity.notifications(''), [], 'Standalone timeouts have no manager to notify');
  const released = agent(...release, snapshot[0].launch_id);
  assert.notEqual(released.updated_at, tasks[0].updated_at);
  assert.equal(activity.inspect(snapshot[0].launch_id, ''), undefined);
  assert.equal(agent('executions').occupied, 1);
  assert.equal(await dispatch(0), 1, 'old revision cannot redispatch');
});

test('a stopped manager or a shell missing session identity cannot dispatch', t => {
  const f = fixture(t);
  const item = JSON.parse(f.ok('agent', 'create', '--text', 'task', '--tag', 'project', '--folder', join(f.root, 'project')));
  const rev = JSON.parse(f.ok('agent', 'assign', '1', '--expected-updated-at', item.updated_at)).updated_at;
  const local = LocalStore.open(f.database, true)!;
  t.after(() => local.close());
  const { token } = local.startManager();
  assert.ok(local.connectManager(token, 'manager'));
  const dispatch = () => f.cli('kitty', '1', '--dispatch', '--expected-updated-at', rev);
  Object.assign(f.env, { PINOTE_MANAGER_LEASE: token });
  assert.match(dispatch().stdout, /PI_SESSION_ID/);
  f.env.PI_SESSION_ID = 'manager';
  local.stopManager(token);
  assert.match(dispatch().stdout, /no longer active/);
  assert.equal(JSON.parse(f.ok('agent', 'executions')).occupied, 0);
});

test('a restarted manager reads without replay, resumes the same worker after human input, and releases the slot', t => {
  const f = fixture(t);
  const manager = 'manual-manager', key = { launch_id: 'launch', worker_session: 'worker' };
  f.env.PI_SESSION_ID = manager;
  const store = new Store(f.database);
  const local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); store.close(); });
  const id = store.add('feature', { assign: true }), rev = () => store.get(id).updated_at;
  const command = (...args: string[]) => JSON.parse(f.ok(...args));
  const inspect = () => command('agent', 'executions').tasks[0];
  const change = (action: string) => ['agent', action, '1', '--expected-updated-at', rev()];
  store.reserveDispatch(id, rev(), key.launch_id, manager);
  local.reserve(key.launch_id, Number(id), rev(), manager);
  const assigned = rev();
  const pickup = [...change('work'), '--launch-id', key.launch_id, '--pi-session-id', key.worker_session];
  assert.equal(f.cli(...pickup).status, 1, 'unbound manager dispatch cannot commit work');
  assert.ok(local.bind(key, Number(id), assigned));
  command(...pickup);
  assert.equal(f.cli(...change('complete')).status, 1);
  local.finish(key, 'response', 'Which target?', rev());
  assert.equal(inspect().unread, 1);
  assert.equal(inspect().unread, 1, 'inspection is not acknowledgement');
  f.env.PI_SESSION_ID = 'different-manager';
  assert.equal(inspect().unread, undefined);
  assert.equal(f.cli(...change('complete')).status, 1);
  f.env.PI_SESSION_ID = manager;
  const response = () => command('response', '1').events.at(-1);
  const question = response();
  assert.equal(inspect().unread, 0);
  command(...change('needs-input'), '--message', question.text);
  assert.equal(inspect().agent_status, 'needs_input');
  const stale = rev();
  store.agentAction(id, 'reply', stale, 'Linux');
  const { agent_feedback, pi_session_id, updated_at } = inspect();
  assert.equal(pi_session_id, key.worker_session);
  assert.equal(inspect().pending_human_reply, true);
  const answer = ['message', '1', agent_feedback, '--reply-to', question.event_id, '--expected-updated-at'];
  assert.equal(f.cli(...answer, stale).status, 1);
  assert.equal(f.cli('message', '1', agent_feedback).status, 1);
  command(...answer, updated_at);
  assert.equal(inspect().reply_to, question.event_id);
  assert.equal(inspect().worker_state, 'queued');
  assert.equal(inspect().pending_human_reply, undefined);
  assert.equal(f.cli(...answer, updated_at).status, 1);
  assert.equal(local.queued(key)?.revision, updated_at);
  assert.equal(local.queued(key)?.reply, 'Linux');
  assert.ok(local.take(key, question.event_id));
  assert.equal(local.take(key, question.event_id), false);
  local.finish(key, 'response', 'Done', rev());
  assert.equal(response().text, 'Done');
  assert.equal(f.cli(...answer, updated_at).status, 1, 'cannot reply to an older event even at the same revision');
  assert.ok(local.beginWatcher(key));
  local.finish(key, 'interrupted', '', rev());
  const pause = response();
  assert.equal(inspect().worker_state, 'paused');
  assert.equal(f.cli(...change('complete'), '--message', 'Done').status, 1);
  command(...change('needs-input'), '--message', 'Continue with the new target?');
  assert.equal(inspect().agent_status, 'needs_input');
  assert.equal(command('agent', 'executions').occupied, 1);
  command(...change('reply'), '--message', 'Continue', '--launch-id', key.launch_id, '--reply-to', pause.event_id);
  assert.equal(inspect().worker_state, 'paused', 'recording an answer does not start a turn');
  command('message', '1', 'Continue', '--reply-to', pause.event_id, '--expected-updated-at', rev());
  assert.ok(local.take(key, pause.event_id));
  local.finish(key, 'response', 'Done', rev());
  assert.equal(response().text, 'Done');
  const complete = command(...change('complete'), '--message', 'Done.\\n\\nPreview: open the demo.');
  assert.equal(complete.agent_status, 'complete');
  assert.equal(complete.state, 'in_progress');
  assert.equal(complete.agent_report, 'Done.\\n\\nPreview: open the demo.', 'ordinary Pi report is unchanged');
  assert.equal(command('agent', 'executions').occupied, 0);
  local.finish(key, 'exited');
  assert.deepEqual(local.notifications(manager).map(e => e.outcome), ['exited']);
});

test('Manager chat and Electron answer one reviewed question through the same durable reply wake', async t => {
  const f = fixture(t), manager = 'owner';
  const store = new Store(f.database), local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); store.close(); });
  const { token } = local.startManager();
  assert.ok(local.connectManager(token, manager));
  Object.assign(f.env, { PI_SESSION_ID: manager, PINOTE_MANAGER_LEASE: token });
  const id = store.add('OS?', { assign: true }), rev = () => store.get(id).updated_at;
  const key = { launch_id: 'launch', worker_session: 'worker' };
  store.reserveDispatch(id, rev(), key.launch_id, manager);
  local.reserve(key.launch_id, Number(id), rev(), manager, true);
  assert.ok(local.bind(key, Number(id), rev()));
  store.agentAction(id, 'work', rev(), undefined, { boundManager: manager, launchId: key.launch_id, piSessionId: key.worker_session });
  local.finish(key, 'response', 'Which OS?', rev());
  const question = local.notifications(manager)[0].event_id;
  store.agentAction(id, 'needs_input', rev(), 'OS?', { manager });
  const pending = rev();
  const answer = (event = question, revision = pending, launch = key.launch_id) => [
    'agent', 'reply', '1', '--message', 'Linux', '--launch-id', launch, '--reply-to', event, '--expected-updated-at', revision];
  assert.equal(f.cli(...answer()).status, 1, 'unread');
  local.response(1, manager);
  assert.equal(f.cli(...answer('wrong')).status, 1);
  assert.equal(f.cli(...answer(question, 'old')).status, 1);
  assert.equal(f.cli(...answer(question, pending, 'other')).status, 1);
  f.env.PI_SESSION_ID = 'someone-else';
  assert.equal(f.cli(...answer()).status, 1);
  f.env.PI_SESSION_ID = manager;
  local.stopManager(token);
  assert.equal(f.cli(...answer()).status, 1);
  const resumed = local.startManager(manager);
  assert.ok(local.connectManager(resumed.token, manager));
  f.env.PINOTE_MANAGER_LEASE = resumed.token;
  // A command which passed the outer check before the restart must recheck
  // its token inside the write lock, even though the session is unchanged.
  assert.equal(local.answer(1, manager, token, key.launch_id, question, () => assert.fail('stale lease')), undefined);
  assert.equal(rev(), pending);
  const answered = JSON.parse(f.ok(...answer()));
  assert.equal(answered.agent_status, 'working');
  assert.equal(answered.agent_feedback, 'Linux');
  assert.equal(store.replyRevision(key.launch_id), rev());
  assert.throws(() => store.agentAction(id, 'reply', pending, 'Mac'), /changed/);
  assert.equal(f.cli(...answer()).status, 1);
  assert.equal(local.queued(key), undefined);
  const notices = local.queueNotices(f.database, manager, resumed.token);
  assert.deepEqual(notices.map(e => [e.outcome, e.revision]), [['reply', rev()]]);
  const send = ['message', '1', 'Linux', '--reply-to', question, '--expected-updated-at', rev()];
  assert.equal(local.queue(1, manager, rev(), 'Linux', { token, launch: key.launch_id, event: question,
    replyRevision: rev(), feedback: 'Linux' }), undefined, 'superseded token cannot forward the pending answer');
  assert.equal(local.queued(key), undefined);
  assert.equal(f.cli(...send.map(arg => arg === 'Linux' ? 'different' : arg)).status, 1);
  f.ok(...send);
  assert.equal(f.cli(...send).status, 1);
  assert.equal(local.queued(key)?.reply, 'Linux');
  assert.ok(local.take(key, question));
  assert.equal(local.take(key, question), false);
  local.finish(key, 'response', 'Which branch?', rev());
  const confirmation = local.response(1, manager)!.events.at(-1)!;
  assert.equal(f.cli(...send).status, 1, 'already delivered to the old event');
  f.ok(...send.map(arg => arg === question ? confirmation.event_id : arg));
  assert.ok(local.take(key, confirmation.event_id), 'same text is valid on a different reviewed turn');
  local.finish(key, 'response', 'Another question?', rev());
  const next = local.response(1, manager)!.events.at(-1)!;
  store.agentAction(id, 'needs_input', rev(), next.text, { manager });
  assert.equal(f.cli(...answer(question, rev())).status, 1, 'superseded event');
  // Race the actual Electron bridge and CLI against the very same revision.
  const revision = rev();
  const electron = spawn(process.execPath, ['--experimental-strip-types', resolve(import.meta.dirname, '../../src/bridge-entry.ts')], { env: f.env });
  const output = new Promise<string>((done, reject) => {
    let data = '';
    electron.stdout.on('data', chunk => data += chunk);
    electron.on('error', reject).on('close', () => done(data));
  });
  electron.stdin.end(JSON.stringify({ protocol: 1, operation: 'agent_action', params: { id: 1, action: 'reply', revision, message: 'Mac' } }));
  const chat = f.cli(...answer(next.event_id, revision));
  const desktop = JSON.parse(await output);
  assert.notEqual(desktop.ok, chat.status === 0);
  assert.equal(store.get(id).agent_feedback, desktop.ok ? 'Mac' : 'Linux');
  assert.equal(store.replyRevision(key.launch_id), rev());
  assert.equal(local.queueNotices(f.database, manager, resumed.token).length, 1);
});

function managedReview(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t), manager = 'review-owner';
  const store = new Store(f.database), local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); store.close(); });
  const { token } = local.startManager();
  assert.ok(local.connectManager(token, manager));
  Object.assign(f.env, { PI_SESSION_ID: manager, PINOTE_MANAGER_LEASE: token });
  const id = store.add('Delivery', { assign: true }), rev = () => store.get(id).updated_at;
  const key = { launch_id: 'review-launch', worker_session: 'review-worker' };
  const command = (...args: string[]) => {
    // The fixture stands in for the Pi manager across many CLI subprocesses.
    assert.ok(local.heartbeat(f.env.PINOTE_MANAGER_LEASE!, manager));
    return JSON.parse(f.ok(...args));
  };
  const snapshot = () => command('agent', 'executions');
  command('agent', 'executions', '--max-parallel', '1');
  store.reserveDispatch(id, rev(), key.launch_id, manager);
  local.reserve(key.launch_id, Number(id), rev(), manager, true);
  assert.ok(local.bind(key, Number(id), rev()));
  command('agent', 'work', '1', '--expected-updated-at', rev(), '--launch-id', key.launch_id, '--pi-session-id', key.worker_session);
  const response = () => command('response', '1', '--json');
  const complete = () => {
    local.finish(key, 'response', 'Demo is ready', rev());
    const event: string = response().events.at(-1).event_id;
    const note = command('agent', 'complete', '1', '--expected-updated-at', rev(), '--message', 'Ready.\n\nPreview: Open the demo.');
    assert.equal(note.agent_status, 'complete');
    const { occupied, tasks: [task] } = snapshot();
    assert.equal(occupied, 0);
    assert.deepEqual([task.launch_id, task.pi_session_id, task.worker_state], [key.launch_id, key.worker_session, 'review']);
    assert.equal(local.beginWatcher(key), false);
    return { event, revision: note.updated_at as string };
  };
  const feedback = 'Also test macOS.\n\nKeep the existing  Linux coverage.';
  const reply = (event: string, revision: string, launch = key.launch_id) =>
    ['agent', 'reply', '1', '--launch-id', launch, '--reply-to', event, '--expected-updated-at', revision, '--message', feedback];
  const message = (event: string, revision = rev(), text = feedback) =>
    ['message', '1', text, '--reply-to', event, '--expected-updated-at', revision];
  const changes = (revision: string) => store.agentAction(id, 'changes', revision, feedback, { desktop: true });
  const wakes = () => local.queueNotices(f.database, manager, f.env.PINOTE_MANAGER_LEASE);
  const blocker = store.add('Other work');
  const block = () => {
    const assigned = command('agent', 'assign', String(blocker), '--expected-updated-at', store.get(blocker).updated_at);
    command('agent', 'work', String(blocker), '--expected-updated-at', assigned.updated_at);
  };
  const unblock = () => command('agent', 'unassign', String(blocker), '--expected-updated-at', store.get(blocker).updated_at);
  return { f, store, local, manager, token, id, key, rev, command, snapshot, response, complete, feedback, reply, message, changes, wakes, block, unblock };
}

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
  const { key, command, complete, changes, snapshot, rev, wakes } = managedReview(t);
  changes(complete().revision);
  command('agent', 'unassign', '1', '--expected-updated-at', rev());
  const task = command('agent', 'get', '1');
  assert.equal(task.state, 'active');
  assert.deepEqual(task.unassigned_worker, { launch: key.launch_id, session: key.worker_session });
  assert.deepEqual(snapshot().tasks, []);
  assert.deepEqual(wakes(), []);
  command('agent', 'assign', '1', '--expected-updated-at', rev());
  command('agent', 'unassign', '1', '--expected-updated-at', rev());
  assert.equal(command('agent', 'get', '1').unassigned_worker, undefined);
});

test('ordinary owner wakes again when another task takes the last slot after notification', t => {
  const { f, local, store, manager, token, complete, changes } = managedReview(t);
  const { revision } = complete();
  local.stopManager(token);
  local.startManager(); // No lease for this worker’s owner.
  changes(revision);
  const wakes = () => local.queueNotices(f.database, manager);
  const [first] = wakes();
  assert.equal(first.outcome, 'reply');
  local.notified(manager, first.event_id);
  assert.deepEqual(wakes(), []);
  const blocker = store.add('Other assignment', { assign: true });
  store.agentAction(blocker, 'work', store.get(blocker).updated_at);
  assert.deepEqual(wakes(), []);
  store.agentAction(blocker, 'unassign', store.get(blocker).updated_at);
  const [retry] = wakes();
  assert.equal(retry.launch_id, first.launch_id);
  assert.notEqual(retry.event_id, first.event_id);
  local.notified(manager, retry.event_id);
  assert.deepEqual(wakes(), []);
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

for (const source of ['Manager chat', 'Electron']) test(`${source} can request repeated corrections from the same parked review worker`, t => {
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
  for (let round = 0; round < 2; round++) {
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

test('disconnected completion waits for a reviewed settlement and verification, never accepts', t => {
  const f = fixture(t), manager = 'owner';
  const store = new Store(f.database), local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); store.close(); });
  const { token } = local.startManager();
  assert.ok(local.connectManager(token, manager));
  Object.assign(f.env, { PI_SESSION_ID: manager, PINOTE_MANAGER_LEASE: token });
  const id = store.add('Delivery', { assign: true }), rev = () => store.get(id).updated_at;
  const key = { launch_id: 'launch', worker_session: 'worker' };
  store.reserveDispatch(id, rev(), key.launch_id, manager);
  local.reserve(key.launch_id, Number(id), rev(), manager, true);
  assert.ok(local.bind(key, Number(id), rev()));
  store.agentAction(id, 'work', rev(), undefined, { boundManager: manager, launchId: key.launch_id, piSessionId: key.worker_session });
  local.finish(key, 'response', 'PR opened', rev());
  local.finish(key, 'interrupted');
  const read = () => JSON.parse(f.ok('response', '1', '--json')).events.at(-1).outcome;
  const command = ['agent', 'complete', '1', '--expected-updated-at', rev(), '--message'];
  const summary = 'Resolved conflicts.\n\nPreview: Open demo.';
  const report = summary + '\nVerification: Updated head, tests and review passed. CI unavailable.';
  assert.equal(read(), 'interrupted');
  assert.equal(f.cli(...command, report).status, 1);
  local.detached(key, 'busy');
  assert.equal(f.cli(...command, report).status, 1);
  local.detached(key, 'settled');
  assert.equal(f.cli(...command, report).status, 1, 'unread');
  assert.equal(read(), 'settled');
  assert.equal(f.cli(...command, summary).status, 1);
  for (const invalid of ['Verification: ' + summary, summary + '\nVerification:  \nPreview: demo',
    'Fixed.\nVerification: passed\nPreview: demo'])
    assert.match(f.cli(...command, invalid).stdout, /include Verification:/);
  const worker = LocalStore.open(f.database)!;
  t.after(() => worker.close());
  assert.throws(() => local.settle(key.launch_id, true, () => {
    assert.equal(local.inspect(key.launch_id, manager)?.worker_state, 'closed');
    // A new turn starts after inspection, while Manager owns the inbox lock.
    assert.equal(worker.detached(key, 'busy'), false);
    return store.agentAction(id, 'complete', rev(), report, { manager, launchId: key.launch_id, inbox: local });
  }), /Worker activity changed/);
  assert.equal(store.get(id).agent_status, 'working');
  assert.equal(store.managerCounts().occupied, 1);
  local.detached(key, 'busy');
  assert.equal(f.cli(...command, report).status, 1, 'verification overtaken by another manual turn');
  local.detached(key, 'settled');
  assert.equal(read(), 'settled');
  const done = JSON.parse(f.ok(...command, report));
  assert.equal(done.agent_status, 'complete');
  assert.equal(done.state, 'in_progress');
  assert.equal(store.managerCounts().occupied, 0);
  local.detached(key, 'busy');
  local.detached(key, 'settled');
  local.finish(key, 'exited');
  local.finish(key, 'exited');
  assert.deepEqual(local.notifications(manager).map(e => e.outcome), ['exited']);
  assert.equal(store.managerCounts().occupied, 0);
  assert.equal(store.get(id).agent_status, 'complete');
});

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

test('queue completion preserves 30 words, preview and evidence without appending usage', t => {
  const f = fixture(t);
  const store = new Store(f.database), local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); store.close(); });
  const manager = 'queue-owner', { token } = local.startManager();
  assert.ok(local.connectManager(token, manager));
  Object.assign(f.env, { PI_SESSION_ID: manager, PINOTE_MANAGER_LEASE: token });
  for (const [usd, value] of [[null, 'usage unavailable.'], [0, '$0.00 USD'],
    [1.875, '$1.875 USD'], [0.0000001, '<$0.000001 USD']] as const) {
    const id = store.add('task', { assign: true }), rev = () => store.get(id).updated_at;
    const key = { launch_id: 'launch-' + id, worker_session: 'worker-' + id };
    store.reserveDispatch(id, rev(), key.launch_id, manager);
    local.reserve(key.launch_id, Number(id), rev(), manager, true);
    assert.ok(local.bind(key, Number(id), rev()));
    store.agentAction(id, 'work', rev(), undefined, { boundManager: manager, launchId: key.launch_id, piSessionId: key.worker_session });
    local.finish(key, 'response', 'Worker claims $999', rev(), usd);
    const complete = ['agent', 'complete', String(id), '--expected-updated-at', rev(), '--message'];
    const response = JSON.parse(f.ok('response', String(id), '--json'));
    assert.equal(response.estimated_worker_cost_usd, usd);
    assert.equal(response.worker_cost_label, 'Estimated worker cost: ' + value);
    const summary = Array(30).fill('word').join(' ');
    const details = 'Preview: Open the app.\n\nVerification:\n' + 'long test output\n'.repeat(20).trim();
    if (usd === null) {
      assert.match(f.cli(...complete, summary + '\textra\n' + details).stdout, /30 words/);
      assert.match(f.cli(...complete, summary).stdout, /Preview:/);
      assert.match(f.cli(...complete, summary + '\nPreview:\nVerification: passed').stdout, /Preview:/);
      assert.equal(store.get(id).agent_status, 'working');
    }
    const result = JSON.parse(f.ok(...complete, summary + '\n\n' + details));
    assert.equal(result.agent_report, summary + '\n\n' + details);
    assert.equal(result.agent_report.split('\n')[0].split(/\s+/).length, 30);
  }
});

test('backup skips unchanged days and prunes only reviewed automatic copies', async t => {
  const f = fixture(t);
  f.ok('--no-notify', 'add', 'Keep me');
  // Backup names use the CLI's canonical database path, even when TMPDIR is a symlink on macOS.
  const backups = new Backups(realpathSync(f.database)), defaults = await backups.settings();
  assert.equal(defaults.cleanup || defaults.automatic, false);
  const settings = { ...defaults, folder: join(f.root, 'copies'), daily: 1, weekly: 1, automatic: true };
  await backups.save(settings);
  const desktop = join(f.root, 'data/pinote/electron'); mkdirSync(desktop);
  const draft = join(desktop, 'state.json'); writeFileSync(draft, '{}');
  const manual = f.ok('backup').trim();
  const db = new DatabaseSync(join(manual, 'notes.db'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT text FROM notes').get()!.text, 'Keep me'); } finally { db.close(); }
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const first = (await backups.create(settings, true))!;
  assert.equal(readFileSync(join(first, 'state.json'), 'utf8'), '{}');
  t.mock.timers.tick(86400000);
  assert.equal(await backups.create(settings, true), undefined);
  for (const n of [1, 2]) {
    writeFileSync(draft, JSON.stringify({ draft: String(n) }));
    assert.ok(await backups.create(settings, true));
    assert.equal(await backups.create(settings, true), undefined);
    t.mock.timers.tick(86400000 * 7);
  }
  const preview = JSON.parse(f.ok('backup', 'cleanup'));
  assert.equal(preview.remove.length, 1);
  assert.equal(join(settings.folder, preview.remove[0].name), first);
  assert.ok(existsSync(first));
  f.ok('backup', 'cleanup', '--yes');
  assert.ok(!existsSync(first) && existsSync(manual));
  assert.equal(JSON.parse(f.ok('backup', 'stats')).count, 3);
});
async function weeklyBackups(t: import('node:test').TestContext) {
  const f = fixture(t);
  f.ok('--no-notify', 'add', 'Keep me');
  const backups = new Backups(realpathSync(f.database));
  const settings = { ...await backups.settings(), daily: 1, weekly: 1, automatic: true };
  await backups.save(settings);
  const desktop = join(f.root, 'data/pinote/electron'); mkdirSync(desktop);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const save = async (n: number, cleanup = false) => {
    t.mock.timers.tick(7 * 86400000);
    writeFileSync(join(desktop, 'state.json'), JSON.stringify({ n }));
    return (await backups.create({ ...settings, cleanup }, true))!;
  };
  return { f, backups, settings, save };
}
test('damaged copies cannot displace intact backups during reviewed, CLI or automatic cleanup', async t => {
  const { f, backups, settings, save } = await weeklyBackups(t);
  const first = await save(1), second = await save(2), third = await save(3);
  const manual = (await backups.create(settings))!;
  const reviewed = JSON.parse(f.ok('backup', 'cleanup')).remove;
  assert.equal(reviewed.length, 1);
  for (const dir of [second, third]) {
    const file = join(dir, 'notes.db');
    writeFileSync(file, Buffer.alloc(statSync(file).size, 1));
  }
  await backups.cleanup(settings, reviewed);
  assert.ok(existsSync(first), 'stale approval cannot delete the last intact automatic copy');
  for (const flags of [[], ['--yes']]) {
    const plan = JSON.parse(f.ok('backup', 'cleanup', ...flags));
    assert.deepEqual(plan.remove, []);
    assert.equal(plan.remaining, 4);
  }
  // A new valid daily copy still needs the intact older weekly copy.
  assert.ok(await save(4, true));
  for (const dir of [first, manual]) {
    const db = new DatabaseSync(join(dir, 'notes.db'), { readOnly: true });
    try { assert.equal(db.prepare('SELECT text FROM notes').get()!.text, 'Keep me'); } finally { db.close(); }
  }
  assert.ok(existsSync(second) && existsSync(third));
});
test('an unreadable snapshot file does not block new backups or pruning healthy copies', { skip: !process.getuid?.() }, async t => {
  const { backups, settings, save } = await weeklyBackups(t);
  const first = await save(1), second = await save(2), unreadable = await save(3);
  const file = join(unreadable, 'notes.db');
  chmodSync(file, 0);
  assert.deepEqual((await backups.planCleanup(settings)).remove, []);
  const latest = await save(4, true);
  assert.ok(existsSync(file) && existsSync(second) && existsSync(latest));
  assert.ok(!existsSync(first));
});
test('automatic checks recover from destination damage without restarting or changing the source', async t => {
  const f = fixture(t);
  f.ok('--no-notify', 'add', 'Keep me');
  const backups = new Backups(realpathSync(f.database)), settings = await backups.settings();
  const desktop = join(f.root, 'data/pinote/electron'); mkdirSync(desktop);
  writeFileSync(join(desktop, 'window.json'), '{"x":1}');
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const first = (await backups.create(settings, true))!;
  t.mock.timers.tick(86400000);
  assert.equal(await backups.create(settings, true), undefined);
  assert.equal(await backups.create(settings, true), undefined);
  writeFileSync(join(first, 'window.json'), '{"x":2}');
  const replacement = await backups.create(settings, true);
  assert.ok(replacement);
  assert.equal(readFileSync(join(replacement, 'window.json'), 'utf8'), '{"x":1}');
  t.mock.timers.tick(15 * 60000);
  writeFileSync(join(replacement, 'notes.db'), 'damaged');
  const repaired = await backups.create(settings, true);
  assert.ok(repaired);
  assert.deepEqual(readFileSync(join(repaired, 'notes.db')), readFileSync(join(first, 'notes.db')));
  assert.equal(await backups.create(settings, true), undefined);
});
test('agent update accepts a list and reports it as an array, as Markdown and in text form to watchers',t=>{
  const f=fixture(t); let task=JSON.parse(f.ok('agent','create','--tag=Docs','--text','listed'));
  task=JSON.parse(f.ok('agent','update','1','--expected-updated-at',task.updated_at,'--set-json','{"PRs":["one","two"]}'));
  assert.deepEqual(task.agent_notes,{PRs:['one','two']}); assert.equal(task.markdown,'listed\n\n## Agent\nPRs:\n- one\n- two');
  assert.deepEqual(JSON.parse(f.ok('agent','get','1')).agent_notes.PRs,['one','two']);
  assert.equal(JSON.parse(f.ok('field-events','--after','0')).events[0].value,'one\ntwo');
  assert.match(f.ok('history','1'),/agent \{\} -> \{"PRs":\["one","two"\]\}/);
  const invalid=f.cli('agent','update','1','--expected-updated-at',task.updated_at,'--set-json','{"PRs":[]}');
  assert.equal(invalid.status,1); assert.match(invalid.stdout+invalid.stderr,/1–256 items/);
});
test('agent create records provenance without delegating; manual add --json stays ordinary', t => {
  const f = fixture(t), folder = join(f.root, 'Docs');
  f.env.PI_SESSION_ID = 'inherited-id';
  const ordinary = JSON.parse(f.ok('--no-notify', 'add', '--json', '--', 'Parent'));
  assert.deepEqual(ordinary, { id: 1, text: 'Parent', state: 'active', tag: null, updated_at: ordinary.updated_at,
    agent_notes: {}, 'pi-sessions': [], markdown: 'Parent' });
  assert.deepEqual(JSON.parse(f.ok('list', '--json')), [{ id: 1, text: 'Parent', state: 'active', tag: null }]);
  const created = JSON.parse(f.ok('agent', 'create', '--text', 'Follow up', '--tag', 'Docs', '--folder', folder,
    '--pi-session-id', 'session-1', '--related-task-id', '1'));
  assert.ok(statSync(folder).isDirectory());
  assert.deepEqual(created, { id: 2, text: 'Follow up', state: 'active', tag: 'Docs', updated_at: created.updated_at,
    agent_notes: {}, 'pi-sessions': [], markdown: 'Follow up', agent_origin: 'agent', creator_session: 'session-1',
    related_task_id: 1, agent_status: null, agent_report: null, agent_feedback: null });
  assert.deepEqual(JSON.parse(f.ok('agent', 'get', '2')), created);
  assert.equal(f.ok('agent', 'selected', '--cwd', f.root), 'null\n');
  assert.deepEqual(JSON.parse(f.ok('list', '--json')).find((task: {id:number}) => task.id === 2),
    { id: 2, text: 'Follow up', state: 'active', tag: 'Docs', agent_origin: 'agent' });
  assert.deepEqual(JSON.parse(f.ok('show', '2', '--json')), created);
  const automatic = JSON.parse(f.ok('agent', 'create', '--tag=Docs', '--text', 'Another follow-up', '--related-task-id', '1'));
  assert.deepEqual([automatic.agent_origin, automatic.creator_session, automatic.related_task_id, automatic.agent_status],
    ['agent', 'inherited-id', 1, null]);
  const selected = JSON.parse(f.ok('agent', 'create', '--tag=Docs', '--text=Start here', '--related-task-id=1', '--cwd', f.root));
  assert.deepEqual([selected.state, selected.agent_origin, selected.creator_session, selected.related_task_id,
    selected.agent_status, selected['pi-sessions']], ['in_progress', 'agent', 'inherited-id', 1, null, []]);
  assert.deepEqual(JSON.parse(f.ok('agent', 'selected', '--cwd', f.root)), selected);
  assert.equal(f.cli('agent', 'work', '2', '--expected-updated-at', created.updated_at).status, 1);
  assert.ok(!existsSync(f.capture));
});
test('guarded agent creation requires the exact saved tag; ordinary creation can still register or reuse one', t => {
  const f = fixture(t);
  const create = ['agent', 'create', '--text=Suggestion'];
  const guarded = [...create, '--require-saved-tag'];
  const store = new Store(f.database);
  t.after(() => store.close());
  store.create_tag('Café');
  for (const tag of ['Cafe', 'café', 'Cafe\u0301', ' Café ']) {
    const failure = f.cli(...guarded, '--tag', tag);
    assert.equal(failure.status, 1);
    assert.equal(JSON.parse(failure.stdout).outcome, 'tag_changed');
  }
  assert.equal(store.history().length, 0);
  assert.deepEqual(store.tags(), ['Café']);
  assert.equal(JSON.parse(f.ok(...guarded, '--tag=Café')).tag, 'Café');
  assert.equal(JSON.parse(f.ok(...create, '--tag=café')).tag, 'Café');
  assert.equal(JSON.parse(f.ok(...create, '--tag=New')).tag, 'New');
});
test('follow-up request IDs bind one creation, not the current contents of the child', t => {
  const f = fixture(t);
  f.ok('agent', 'create', '--text=Parent', '--tag=Docs');
  const store = new Store(f.database);
  t.after(() => store.close());
  const create = ['agent', 'create', '--follow-up-to=1', '--text=Check', '--tag=Docs', '--pi-session-id=worker'];
  const request = [...create, '--request-id', randomUUID()];
  const child = JSON.parse(f.ok(...request));
  assert.deepEqual(JSON.parse(f.ok(...request)), child);
  for (const changed of ['--text=Other', '--follow-up-to=2', '--tag=Other', '--pi-session-id=other', '--launch-id=other']) {
    const failure = f.cli(...request, changed);
    assert.equal(failure.status, 1);
    assert.match(failure.stdout, /different follow-up/);
  }
  assert.equal(store.history().length, 2);
  assert.notEqual(JSON.parse(f.ok(...create, '--request-id', randomUUID())).id, child.id);
  assert.notEqual(JSON.parse(f.ok(...create)).id, child.id);
  store.rename_tag('Docs', 'Renamed');
  const before = store.history().length;
  const recovered = JSON.parse(f.ok(...request));
  assert.deepEqual([recovered.id, recovered.tag], [child.id, 'Renamed']);
  assert.equal(store.history().length, before);
});
test('follow-ups guard parent eligibility and exact saved tags at insertion, unlike ordinary related tasks', t => {
  const f = fixture(t);
  const parent = JSON.parse(f.ok('agent', 'create', '--text=Parent', '--tag=Docs'));
  const store = new Store(f.database);
  t.after(() => store.close());
  const create = ['agent', 'create', '--follow-up-to=1', '--text=Follow-up', '--pi-session-id=worker'];
  const reject = (outcome: string, ...args: string[]) => {
    const before = store.history().length;
    const failure = f.cli(...create, ...args);
    assert.equal(failure.status, 1);
    assert.equal(JSON.parse(failure.stdout).outcome, outcome);
    assert.equal(store.history().length, before);
  };
  const [tag] = JSON.parse(f.ok('agent', 'tags'));
  store.rename_tag(tag, 'DOCS');
  reject('tag_changed', '--tag', tag);
  store.delete_tag('DOCS');
  reject('tag_changed', '--tag=DOCS');
  assert.deepEqual(store.tags(), []);
  store.create_tag('Work');
  create.push('--tag=Work');
  const assigned = store.agentAction(1n, 'assign', store.get(1n).updated_at);
  reject('parent_changed');
  store.reserveDispatch(1n, assigned.updated_at, 'launch');
  const working = store.agentAction(1n, 'work', assigned.updated_at, undefined, { piSessionId: 'worker', launchId: 'launch' });
  reject('parent_changed');
  reject('parent_changed', '--launch-id=other');
  reject('parent_changed', '--launch-id=launch', '--pi-session-id=other');
  const attached = JSON.parse(f.ok(...create, '--launch-id=launch'));
  assert.deepEqual([attached.related_task_id, attached.creator_session], [parent.id, 'worker']);
  const waiting = store.agentAction(1n, 'needs_input', working.updated_at, 'Question?');
  assert.equal(JSON.parse(f.ok(...create, '--launch-id=launch')).related_task_id, parent.id);
  store.agentAction(1n, 'unassign', waiting.updated_at);
  reject('parent_changed', '--launch-id=launch');
  store.transition(1n, 'done');
  reject('parent_changed');
  assert.equal(JSON.parse(f.ok('agent', 'create', '--tag=Docs', '--related-task-id=1', '--text=Historical link')).related_task_id, parent.id);
});
test('assignment is revision guarded, independent of origin and filterable without notifying', t => {
  const f = fixture(t);
  const task = JSON.parse(f.ok('agent', 'create', '--tag=Docs', '--text', 'Follow up'));
  const change = (action: string, revision: string) => ['agent', action, '1', '--expected-updated-at', revision];
  const assigned = JSON.parse(f.ok(...change('assign', task.updated_at)));
  assert.equal(assigned.agent_status, 'assigned');
  assert.notEqual(assigned.updated_at, task.updated_at);
  assert.deepEqual(JSON.parse(f.ok('list', '--agent-status=assigned', '--json')),
    [{ id: 1, text: task.text, state: 'active', tag: 'Docs', agent_origin: 'agent', agent_status: 'assigned' }]);
  assert.deepEqual(JSON.parse(f.ok('list', '--agent-status', 'none', '--json')), []);
  for (const action of ['assign', 'unassign']) {
    const stale = f.cli(...change(action, task.updated_at));
    assert.equal(stale.status, 1);
    assert.match(JSON.parse(stale.stdout).error, /changed elsewhere/);
  }
  assert.deepEqual(JSON.parse(f.ok('show', '1', '--json')), assigned);
  const released = JSON.parse(f.ok(...change('unassign', assigned.updated_at)));
  assert.notEqual(released.updated_at, assigned.updated_at);
  assert.deepEqual(released, { ...task, updated_at: released.updated_at });
  assert.equal(f.ok('list', '--agent-status', 'none'), '1. Follow up\n');
  f.ok('--no-notify', 'done', '1');
  assert.deepEqual(JSON.parse(f.ok('list', '--json', '--agent-status=none')), []);
  assert.deepEqual(JSON.parse(f.ok('list', '--all', '--json', '--agent-status=none')),
    [{ id: 1, text: task.text, state: 'done', tag: 'Docs', agent_origin: 'agent' }]);
  const missing = f.cli('show', '2', '--json');
  assert.equal(missing.status, 1);
  assert.match(JSON.parse(missing.stdout).error, /No note with ID 2/);
  assert.ok(!existsSync(f.capture));
});
test('delegated work requires fresh revisions, exposes feedback and leaves acceptance to the user', t => {
  const f = fixture(t);
  const agent = (...args: string[]) => JSON.parse(f.ok('agent', ...args));
  const task = JSON.parse(f.ok('--no-notify', 'add', '--json', 'Test restore'));
  const store = new Store(f.database);
  try {
    const assigned = agent('assign', '1', '--expected-updated-at', task.updated_at);
    assert.deepEqual(JSON.parse(f.ok('list', '--json')), [{ id: 1, text: task.text, state: assigned.state, tag: null, agent_status: 'assigned' }]);
    const working = agent('work', '1', '--expected-updated-at', assigned.updated_at);
    assert.equal(working.agent_status, 'working');
    assert.equal(working.agent_origin, null);
    assert.equal(f.cli('agent', 'done', '1', '--expected-updated-at', working.updated_at).status, 1);
    assert.equal(f.cli('done', '1').status, 1);
    assert.equal(f.cli('agent', 'complete', '1', '--expected-updated-at', assigned.updated_at).status, 1);
    assert.deepEqual(agent('get', '1'), working);
    const blocked = agent('needs-input', '1', '--expected-updated-at', working.updated_at, '--message', 'Which OS?');
    assert.equal(blocked.agent_status, 'needs_input');
    assert.equal(blocked.agent_report, 'Which OS?');
    assert.deepEqual(JSON.parse(f.ok('show', '1', '--json')), blocked);
    assert.deepEqual(JSON.parse(f.ok('list', '--json', '--agent-status', 'working')), []);
    assert.deepEqual(JSON.parse(f.ok('list', '--json', '--agent-status', 'needs_input')),
      [{ id: 1, text: task.text, state: 'in_progress', tag: null, agent_status: 'needs_input' }]);
    store.agentAction(1n, 'reply', blocked.updated_at, 'Linux');
    const resumed = agent('get', '1');
    assert.equal(resumed.agent_feedback, 'Linux');
    assert.equal(resumed.agent_status, 'working');
    const review = agent('complete', '1', '--expected-updated-at', resumed.updated_at, '--message', 'Verified');
    assert.equal(review.agent_status, 'complete');
    assert.equal(review.agent_report, 'Verified');
    assert.equal(review.state, 'in_progress');
    assert.equal(f.cli('agent', 'done', '1', '--expected-updated-at', review.updated_at).status, 1);
    assert.equal(f.cli('done', '1').status, 1);
    assert.deepEqual(JSON.parse(f.ok('show', '1', '--json')), review);
    store.agentAction(1n, 'changes', review.updated_at, 'Also test macOS');
    const changes = agent('get', '1');
    assert.equal(changes.agent_feedback, 'Also test macOS');
    const next = agent('work', '1', '--expected-updated-at', changes.updated_at);
    assert.equal(next.agent_feedback, 'Also test macOS');
    const finished = agent('complete', '1', '--expected-updated-at', next.updated_at);
    assert.equal(finished.agent_status, 'complete');
    assert.equal(finished.agent_report, null);
    assert.ok(!existsSync(f.capture));
  } finally { store.close(); }
});
test('managed footer finishes only the current launch and revision, never through a worker shell', t => {
  const f = fixture(t), store = new Store(f.database);
  const local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); store.close(); });
  for (const mode of ['force', 'accept']) {
    const id = store.add('managed', { assign: true }), launch = 'launch-' + id, session = 'worker-' + id;
    const revision = () => store.get(id).updated_at;
    const assigned = revision();
    store.reserveDispatch(id, assigned, launch, 'manager');
    local.reserve(launch, Number(id), assigned, 'manager');
    const key = { launch_id: launch, worker_session: session };
    assert.ok(local.bind(key, Number(id), assigned));
    store.agentAction(id, 'work', assigned, undefined, { piSessionId: session, launchId: launch, boundManager: 'manager' });
    if (mode === 'accept') {
      store.agentAction(id, 'complete', revision(), 'Ready', { manager: 'manager' });
      local.retire(launch);
    }
    const args = (rev = revision(), worker = session, token = launch, kind = mode) =>
      ['--no-notify', 'done', String(id), '--from-footer', kind, '--pi-session-id', worker, '--launch-id', token, '--expected-updated-at', rev];
    const before = revision();
    f.env.PI_SESSION_ID = session;
    assert.equal(f.cli(...args()).status, 1);
    f.env.PI_SESSION_ID = undefined;
    for (const bad of [args(assigned), args(before, 'other'), args(before, session, 'other'),
      args(before, session, launch, mode === 'accept' ? 'force' : 'accept')]) assert.equal(f.cli(...bad).status, 1);
    assert.equal(revision(), before);
    assert.equal(store.managerCounts().occupied, mode === 'force' ? 1 : 0);
    f.ok(...args());
    assert.equal(store.get(id).state, 'done');
    assert.equal(store.managerCounts().occupied, 0);
    assert.equal(local.response(Number(id), 'manager')!.status, 'closed');
    assert.equal(store.history(id).at(-1)!.completion_kind, mode === 'force' ? 'forced' : 'accepted');
    assert.equal(f.cli(...args(before)).status, 1);
  }
});
test('invalid agent creation and worker options fail before opening the database', t => {
  const f = fixture(t), revision = '--expected-updated-at=x';
  for (const flags of [[], ['--follow-up-to=1']]) {
    const missing = f.cli('agent', 'create', '--text=x', ...flags);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /required: --tag/);
  }
  for (const args of [
    ['unassign', '1'], ['assign', '1', '--expected-updated-at= '], ['unassign', '1', revision, '--message=x'],
    ['create'], ['create', '--text=x', '--folder', f.root],
    ['create', '--tag=Docs', '--text=x', '--launch-id=launch'], ['create', '--tag=Docs', '--text=x', '--follow-up-to=0'],
    ['create', '--tag=Docs', '--text=x', '--request-id', randomUUID()], ['create', '--tag=Docs', '--text=x', '--follow-up-to=1', '--request-id=bad'],
    ['create', '--tag=Docs', '--text=x', '--follow-up-to=1', '--related-task-id=2'],
    ['create', '--tag=Docs', '--text=x', '--follow-up-to=1', '--cwd', f.root],
    ['create', '--text=x', '--follow-up-to=1', '--tag=Docs', '--folder', f.root],
    ['create', '--tag=Docs', '--text=x', '--related-task-id=0'], ['create', '--tag=Docs', '--text=x', '--related-task-id=9007199254740992'],
    ['accept', '1', revision], ['work', '1'],
    ['work', '9007199254740992', revision], ['work', '1', revision, '--message=x'], ['needs-input', '1', revision],
    ['complete', '1', '--expected-updated-at='], ['complete', '1', revision, '--cwd', f.root],
  ]) assert.throws(() => arguments_(['agent', ...args]), args.join(' '));
  assert.equal(f.cli('agent', 'assign', '1').status, 2);
  for (const args of [
    ['create', '--tag=Docs', '--text= '], ['create', '--tag=Docs', '--text=x', '--pi-session-id=bad/id'], ['create', '--tag=Docs', '--text=x', '--cwd=relative'],
    ['needs-input', '1', revision, '--message= '], ['complete', '1', revision, '--message', 'x'.repeat(32769)],
  ]) assert.equal(f.cli('agent', ...args).status, 1);
  assert.ok(!existsSync(f.database));
  assert.ok(!existsSync(join(f.root, 'data/pinote/display.lock')));
});
test('message PR remediation and clarification are exclusive and require a worker event and revision before opening the database', t => {
  const f = fixture(t), message = ['message', '1', 'Resolve the conflicts'];
  for (const flags of [
    ['--clarify'], ['--clarify', '--reply-to=w'], ['--clarify', '--expected-updated-at=r'],
    ['--clarify', '--pr-event=p', '--reply-to=w', '--expected-updated-at=r'],
    ['--pr-event=p'], ['--pr-event=p', '--reply-to=w'], ['--pr-event=p', '--expected-updated-at=r'],
    ['--pr-event= ', '--reply-to=w', '--expected-updated-at=r'],
    ['--pr-event=p', '--reply-to=w', '--expected-updated-at=r', '--pr-links=https://github.com/org/repo/pull/353'],
  ]) assert.equal(f.cli(...message, ...flags).status, 2, flags.join(' '));
  assert.ok(!existsSync(f.database));
});
test('argument validation is exact for bigint IDs and bounded event cursors',()=>{
  assert.equal(positive_id('9223372036854775807'),9223372036854775807n);
  assert.equal(positive_id(' +١_٢ '),12n);
  for(const id of ['0','-1','9223372036854775808','no']) assert.throws(()=>positive_id(id));
  assert.equal(event_cursor('9007199254740991'),9007199254740991n);
  for(const id of ['+1','-1','9007199254740992','1.0']) assert.throws(()=>event_cursor(id));
  for(const limit of ['0','1001']) assert.throws(()=>event_limit(limit));
  assert.equal(arguments_([]).command,'list');
  assert.equal(arguments_(['gui']).command,'add');
  assert.equal(arguments_(['--no-notify','hello']).no_notify,true);
  assert.deepEqual(arguments_(['add','--','--literal']).text,['--literal']);
});
test('help/version/invalid input are side effect free',t=>{
  const f=fixture(t);
  assert.equal(f.ok('--version'),'pinote 0.75.0\n');
  const help = f.ok('agent', '--help');
  assert.match(help, /create --text TEXT .*\[--cwd CWD\]/);
  assert.doesNotMatch(help, /,add,|add --text/);
  const removed = f.cli('agent', 'add', '--text=x');
  assert.equal(removed.status, 2);
  assert.match(removed.stderr, /use pinote agent create/);
  assert.match(f.ok('--help'),/^usage: pinote .*durable history.*Shortcuts: pinote /s);
  const missingId=f.cli('done');
  assert.equal(missingId.status,2);
  assert.match(missingId.stderr,/^usage: pinote .*\npinote: error:/m);
  for(const args of [['done','0'],['show','1'],['show','--json'],['list','--agent-status','unknown'],['show','unexpected'],['agent','update','1']]) assert.equal(f.cli(...args).status,2);
  for(const args of [['--no-notify','add',' '],['schedule','1','2000-01-01T00:00:00Z'],['agent','create','--text','ok','--tag','\n'],['agent','update','1','--expected-updated-at','x','--set-json','{"Next":false}']]) assert.equal(f.cli(...args).status,1);
  const malformed=join(f.root,'malformed.md'); writeFileSync(malformed,'- [ ] \n');
  assert.equal(f.cli('--no-notify','import',malformed).status,1);
  for(const session of ['', '-bad', 'a'.repeat(257)]) assert.equal(f.cli('agent','start','1','--expected-updated-at','x','--pi-session-id',session).status,1);
  assert.ok(!existsSync(f.database)); assert.ok(!existsSync(join(f.root,'state/pinote/app.log'))); assert.ok(!existsSync(join(f.root,'data/pinote/display.lock')));
  f.ok('--no-notify','due reminder');
  const db=new DatabaseSync(f.database);
  try {
    db.exec("UPDATE notes SET state='scheduled',remind_at='2000-01-01T00:00:00.000000+00:00' WHERE id=1");
    const before=db.prepare('SELECT count(*) AS n FROM events').get()!.n;
    assert.equal(f.cli('agent','start','1','--expected-updated-at','x','--pi-session-id','bad/id').status,1);
    assert.equal(f.cli('--no-notify','import',malformed).status,1);
    assert.equal(db.prepare('SELECT state FROM notes WHERE id=1').get()!.state,'scheduled');
    assert.equal(db.prepare('SELECT count(*) AS n FROM events').get()!.n,before);
  } finally {db.close();}
});
test('Markdown import with or without a UTF-8 BOM imports tagged children and the final bullet once', t => {
  const markdown = '- Work\r\n  - [ ] first\r\n  - [~] next\r\n- [x] last\r\n';
  for (const prefix of ['', '\ufeff']) {
    const f = fixture(t), source = join(f.root, 'notes.md');
    writeFileSync(source, prefix + markdown);
    assert.equal(f.ok('--no-notify', 'import', source), 'Imported 3 notes. Tags created: 1.\n');
    assert.equal(f.ok('--no-notify', 'import', source), 'Source already imported; nothing added.\n');
    const store = new Store(f.database);
    try {
      assert.deepEqual(store.notes({ all_states: true }).map(({ text, state, tag }) => [text, state, tag]), [
        ['first', 'active', 'Work'], ['next', 'in_progress', 'Work'], ['last', 'done', null],
      ]);
    } finally { store.close(); }
  }
});
// macOS file systems reject non-UTF-8 names.
test('Markdown import rejects a non-UTF-8 canonical path without importing its U+FFFD sibling',{skip:process.platform==='darwin'},t=>{
  const f=fixture(t);
  const target=Buffer.concat([Buffer.from(`${f.root}/notes-`),Buffer.from([0xff]),Buffer.from('.md')]);
  const sibling=join(f.root,'notes-\ufffd.md'), alias=join(f.root,'alias.md');
  writeFileSync(target,'- [ ] real target\n');
  try {
    writeFileSync(sibling,'- [ ] sibling note\n'); symlinkSync(target,alias);
    const result=f.cli('--no-notify','import',alias);
    assert.equal(result.status,1,result.stdout+result.stderr);
    assert.match(result.stdout,/^ERROR:/);
    assert.equal(existsSync(f.env.XDG_DATA_HOME),false);
    assert.equal(existsSync(f.env.XDG_STATE_HOME),false);
    assert.equal(f.ok('--no-notify','import',sibling),'Imported 1 notes. Tags created: 0.\n');
    assert.equal(f.ok('--no-notify','list'),'1. sibling note\n');
  } finally {unlinkSync(target);}
});
test('lifecycle, scheduling, import/export and bounded event scans',t=>{
  const f=fixture(t);
  assert.equal(f.ok('--no-notify','check backups'),'Added note 1.\n');
  f.ok('--no-notify','another'); assert.equal(f.ok(),'1. check backups\n2. another\n');
  f.ok('start','1','--no-notify'); assert.match(f.ok(),/\[in progress\]/);
  f.ok('done','1','--no-notify'); f.ok('rm','2','--no-notify');
  assert.equal(f.ok(),'No active notes.\n');
  assert.equal(JSON.parse(f.ok('events')).cursor,5);
  const page=JSON.parse(f.ok('events','--after','0','--limit','3')); assert.equal(page.cursor,3); assert.deepEqual(page.events,[]);
  assert.equal(JSON.parse(f.ok('events','--after','3')).events[0].task_id,1);
  f.ok('restore','1','--no-notify');
  assert.match(f.ok('schedule','1','2099-04-10 12:30','--no-notify'),/scheduled for 2099-04-10 12:30:00 UTC/);
  assert.equal(f.ok(),'No active notes.\n'); assert.match(f.ok('reminders'),/check backups/);
  assert.match(f.ok('history','1'),/reminder none -> 2099/);
  assert.equal(f.ok('export','--all'),'# Reminders\n\n');
  f.ok('restore','1','--no-notify');
  mkdirSync(join(f.root,'physical/sub'),{recursive:true}); symlinkSync('physical/sub',join(f.root,'link'));
  const source=join(f.root,'physical/notes.md');writeFileSync(source,'- Work\n  - [~] job\n      detail\n- [x] old\n');
  assert.equal(f.ok('import','~/link/../notes.md','--no-notify'),'Imported 2 notes. Tags created: 1.\n');
  symlinkSync(source,join(f.root,'alias.md'));
  assert.match(f.ok('import',join(f.root,'alias.md'),'--no-notify'),/already imported/);
  assert.match(f.ok('export','--all'),/- \[~\] job\n    detail/);
  const db=new DatabaseSync(f.database); try {db.exec("UPDATE notes SET state='scheduled',remind_at='2000-01-01T00:00:00.000000+00:00' WHERE id=1");} finally{db.close();}
  assert.match(f.ok(),/check backups/); assert.equal(f.ok('reminders'),'No scheduled reminders.\n');
});
test('unsupported time zones reject wall times before saves and display explicit instants in UTC',t=>{
  const f=fixture(t), env:NodeJS.ProcessEnv=f.env;
  for(const [tz,tzdir] of [
    ['EST5EDT,M3.2.0,M11.1.0'], ['UTC-3'], [':/etc/localtime'], ['Europe/NotInstalled'], ['Europe/Prague',f.root],
    ['CST'], // ICU alias, not an IANA zone
  ]) {
    env.TZ=tz;
    if(tzdir===undefined) delete env.TZDIR; else env.TZDIR=tzdir;
    const result=f.cli('schedule','1','2030-06-01 12:00','--no-notify');
    assert.equal(result.status,1,result.stdout+result.stderr);
    assert.match(result.stdout,/Unsupported local time zone.*explicit UTC offset/);
    assert.equal(existsSync(f.env.XDG_DATA_HOME),false);
    assert.equal(existsSync(f.env.XDG_STATE_HOME),false);
  }
  f.ok('--no-notify','reminder');
  assert.equal(f.ok('schedule','1','2099-06-01 12:00-04:00','--no-notify'),'Note 1 scheduled for 2099-06-01 16:00:00 UTC.\n');
  f.env.TZ='EST5EDT,M3.2.0,M11.1.0';
  assert.equal(f.ok('reminders'),'1. 2099-06-01 16:00:00 UTC reminder\n');
  assert.equal(f.ok('schedule','1','2099-06-01T17:00:00Z','--no-notify'),'Note 1 scheduled for 2099-06-01 17:00:00 UTC.\n');
});
test('CLI tag creation uses the saved Electron base folder, not the selection directory', t => {
  const f = fixture(t), base = join(f.root, 'projects'), desktop = join(f.root, 'data/pinote/electron');
  f.ok('agent', 'create', '--text=before setup', '--tag=Straße');
  mkdirSync(desktop); mkdirSync(base);
  const state = JSON.stringify({ draft: 'untouched', tagBaseFolder: base + '/' });
  writeFileSync(join(desktop, 'state.json'), state);

  const task = JSON.parse(f.ok('agent', 'create', '--text=Task', '--tag= cafe\u0301/web ', '--cwd', f.root));
  assert.equal(task.tag, 'café/web');
  assert.equal(JSON.parse(f.ok('agent', 'selected', '--cwd', f.root)).id, task.id);
  assert.ok(statSync(join(base, 'café-web')).isDirectory());
  mkdirSync(join(base, 'Work'));
  f.ok('agent', 'tag', String(task.id), '--expected-updated-at', task.updated_at, '--tag=Work');

  const source = join(f.root, 'notes.md');
  writeFileSync(source, '- STRASSE\n  - reused\n- work\n  - existing\n- New\n  - imported\n');
  f.ok('--no-notify', 'import', source);
  assert.ok(statSync(join(base, 'New')).isDirectory());
  assert.ok(!existsSync(join(base, 'STRASSE')));
  f.ok('agent', 'create', '--text=dots', '--tag=..');
  const store = new Store(f.database);
  try {
    assert.deepEqual(store.tag_folders(), { Straße: null, 'café/web': join(base, 'café-web'), Work: join(base, 'Work'), New: join(base, 'New'), '..': null });
  } finally { store.close(); }
  assert.equal(readFileSync(join(desktop, 'state.json'), 'utf8'), state);
});
test('--folder overrides the base only when agent create or tag inserts a tag', t => {
  const f = fixture(t), desktop = join(f.root, 'data/pinote/electron');
  const custom = join(f.root, 'custom folder'), unused = join(f.root, 'unused');
  mkdirSync(desktop, { recursive: true });
  writeFileSync(join(desktop, 'state.json'), JSON.stringify({ tagBaseFolder: f.root }));
  const task = JSON.parse(f.ok('agent', 'create', '--text=task', '--tag=Work', '--folder', custom, '--cwd', f.root));
  assert.ok(statSync(custom).isDirectory());
  assert.equal(task.state, 'in_progress');
  const tag = ['agent', 'tag', String(task.id), '--expected-updated-at', task.updated_at];
  f.ok(...tag, '--tag=WORK', '--folder', unused);
  f.ok(...tag, '--tag=Next', '--folder=~/bin');
  assert.ok(!existsSync(unused) && !existsSync(join(f.root, 'Work')) && !existsSync(join(f.root, 'Next')));
  const store = new Store(f.database);
  try { assert.deepEqual(store.tag_folders(), { Work: realpathSync(custom), Next: realpathSync(f.bin) }); }
  finally { store.close(); }
});
test('--folder requires --tag and does not create a dangling link target', t => {
  const f = fixture(t), link = join(f.root, 'link'), missing = join(f.root, 'missing');
  assert.match(f.ok('agent', '--help'), /--folder/);
  assert.equal(f.cli('agent', 'create', '--text=task', '--folder', link).status, 2);
  assert.equal(f.cli('agent', 'tag', '1', '--expected-updated-at=x', '--clear', '--folder', link).status, 2);
  assert.equal(f.cli('agent', 'create', '--text=task', '--tag=Work', '--folder=').status, 2);
  assert.ok(!existsSync(f.database));
  symlinkSync(missing, link);
  assert.equal(f.cli('agent', 'create', '--text=task', '--tag=Work', '--folder', link).status, 1);
  assert.ok(!existsSync(missing));
  assert.deepEqual(JSON.parse(f.ok('agent', 'tags')), []);
});
test('CLI tags use only a valid base next to the resolved database', t => {
  const f = fixture(t), desktop = join(f.root, 'profile/electron');
  mkdirSync(desktop, { recursive: true });
  mkdirSync(join(f.root, 'data/pinote'), { recursive: true });
  const database = join(f.root, 'profile/notes.db');
  new Store(database).close();
  symlinkSync(database, f.database);
  const state = join(desktop, 'state.json');
  for (const [tag, content] of [['Malformed', '{'], ['Relative', '{"tagBaseFolder":"."}'], ['Valid', JSON.stringify({ tagBaseFolder: f.root })]]) {
    writeFileSync(state, content);
    f.ok('agent', 'create', '--text=test', '--tag', tag);
  }
  const store = new Store(f.database);
  try { assert.deepEqual(store.tag_folders(), { Malformed: null, Relative: null, Valid: join(f.root, 'Valid') }); }
  finally { store.close(); }
});
test('failed or stale CLI tag creation leaves the task and tags unchanged', t => {
  const f = fixture(t), desktop = join(f.root, 'data/pinote/electron');
  const task = JSON.parse(f.ok('--no-notify', 'add', '--json', 'original'));
  mkdirSync(desktop);
  writeFileSync(join(desktop, 'state.json'), JSON.stringify({ tagBaseFolder: f.root }));
  writeFileSync(join(f.root, 'Blocked'), 'not a directory');
  const tag = ['agent', 'tag', String(task.id), '--expected-updated-at'];
  assert.equal(f.cli(...tag, 'stale', '--tag=Stale').status, 1);
  assert.ok(!existsSync(join(f.root, 'Stale')));
  for (const args of [[...tag, task.updated_at], ['agent', 'create', '--text=blocked']]) {
    const failed = f.cli(...args, '--tag=Blocked');
    assert.equal(failed.status, 1);
    assert.match(failed.stdout + failed.stderr, /exists but is not a folder/);
  }
  assert.deepEqual(JSON.parse(f.ok('agent', 'tags')), []);
  assert.deepEqual(JSON.parse(f.ok('agent', 'get', '1')), task);
  assert.equal(JSON.parse(f.ok('list', '--json')).length, 1);
});
test('agent revisions, selection, prototype-safe fields, sessions and field pagination',t=>{
  const f=fixture(t);
  let task=JSON.parse(f.ok('agent','create','--text=Task','--tag=Work','--cwd',f.root));
  assert.equal(task.state,'in_progress'); assert.deepEqual(JSON.parse(f.ok('agent','tags')),['Work']);
  assert.equal(JSON.parse(f.ok('agent','selected','--cwd',f.root)).id,task.id);
  task=JSON.parse(f.ok('agent','start','1','--expected-updated-at',task.updated_at,'--pi-session-id','session-1'));
  assert.deepEqual(task['pi-sessions'],['session-1']);
  const old=task.updated_at;
  task=JSON.parse(f.ok('agent','update','1','--expected-updated-at',old,'--set-json','{"__proto__":"literal","PR":"#1"}'));
  assert.equal(task.agent_notes.__proto__,'literal'); assert.match(task.markdown,/## Agent/);
  assert.equal(f.cli('agent','done','1','--expected-updated-at',old).status,1);
  const events=JSON.parse(f.ok('field-events','--after','0')); assert.equal(events.events.length,2);
  assert.equal(events.events[0].field,'PR');
  const created=JSON.parse(f.ok('task-events','--after','0')).events[0];
  assert.deepEqual([created.taskId,created.event,created.fields],[1,'created',{}]);
  task=JSON.parse(f.ok('agent','tag','1','--expected-updated-at',task.updated_at,'--clear'));
  assert.equal(task.tag,null);
  f.ok('agent','done','1','--expected-updated-at',task.updated_at);
  assert.equal(f.ok('agent','selected','--cwd',f.root),'null\n');
});
test('add --json returns only the saved task without refreshing unrelated notes', t => {
  const f = fixture(t);
  f.ok('add', '--json', 'Older task');
  assert.ok(!existsSync(f.capture));
  const db = new DatabaseSync(f.database);
  try { db.exec("UPDATE notes SET pi_sessions='invalid' WHERE id=1"); } finally { db.close(); }
  const task = JSON.parse(f.ok('add', '--json', 'Saved once'));
  assert.equal(task.id, 2);
  assert.deepEqual(task, JSON.parse(f.ok('agent', 'get', '2')));
  assert.ok(!existsSync(f.capture));
});
test('bigint output is exact and save precedes notifier failure',t=>{
  const f=fixture(t); f.ok('--no-notify','seed');
  const db=new DatabaseSync(f.database); try{db.exec("UPDATE sqlite_sequence SET seq=9223372036854775805 WHERE name='notes'");}finally{db.close();}
  assert.equal(f.ok('--no-notify','large'),'Added note 9223372036854775806.\n');
  assert.match(f.ok('list','--json'),/"id":9223372036854775806/);
  assert.match(f.ok('agent','get','9223372036854775806'),/"id":9223372036854775806/);
  writeFileSync(join(f.bin,'dunstify'),'#!/bin/sh\nprintf "test: desktop unavailable" >&2\nexit 1\n',{mode:0o700});
  const result=f.cli('saved despite failure'); assert.equal(result.status,0);assert.match(result.stdout,/Added note 9223372036854775807/); assert.match(result.stdout,/Notes saved, but desktop refresh failed/);
  assert.match(f.ok(),/saved despite failure/); assert.equal(f.cli('show').status,1);
  assert.match(readFileSync(join(f.root,'state/pinote/app.log'),'utf8'),/desktop unavailable/);
});
test('parallel saves and desktop renders are serialized, with literal escaping', async t=>{
  const f=fixture(t);
  writeFileSync(join(f.bin,'dunstify'),'#!/bin/sh\nsleep 0.03\nfor arg do last="$arg"; done\nprintf "%s\\n" "$last" >> "$CAPTURE"\n',{mode:0o700});
  const exec=promisify(execFile);
  await Promise.all(Array.from({length:8},(_,i)=>exec(process.execPath,['--experimental-strip-types',entry,`parallel-${i} <&> \\074b\\076`],{env:f.env})));
  const bodies=readFileSync(f.capture,'utf8').trimEnd().split('\n');
  assert.equal(bodies.length,8);
  const last=bodies.at(-1)!;
  for(let i=0;i<8;i++) assert.ok(last.includes(`parallel-${i}`));
  assert.ok(last.includes('&lt;&amp;&gt; \\\\074b\\\\076'));
  const db=new DatabaseSync(f.database);
  try {
    assert.equal(db.prepare('SELECT count(*) AS count FROM notes').get()!.count,8);
    assert.equal(db.prepare('SELECT count(*) AS count FROM events').get()!.count,8);
    assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok');
  } finally { db.close(); }
});
test('SQLite contention cannot unblock and commit a terminated mutation', async t=>{
  const f=fixture(t); f.ok('--no-notify','seed');
  const holder=new DatabaseSync(f.database); holder.exec('BEGIN IMMEDIATE');
  const child=spawn(process.execPath,['--experimental-strip-types',entry,'--no-notify','must not save after cancellation'],{env:f.env,stdio:'ignore'});
  const closed=new Promise<number|null>((resolve,reject)=>{child.once('close',resolve);child.once('error',reject);});
  try {
    await new Promise(resolve=>setTimeout(resolve,200)); child.kill('SIGTERM');
    await new Promise(resolve=>setTimeout(resolve,200)); holder.exec('ROLLBACK');
    assert.notEqual(await closed,0);
    assert.equal(holder.prepare('SELECT count(*) AS count FROM notes').get()!.count,1);
  } finally { child.kill('SIGKILL'); holder.close(); }
});
test('cancellation during a large synchronous import rolls back every imported note', async t=>{
  const f=fixture(t); f.ok('--no-notify','seed');
  const source=join(f.root,'large.md'); writeFileSync(source,Array.from({length:30000},(_,i)=>`- [ ] imported ${i}\n`).join(''));
  const child=spawn(process.execPath,['--experimental-strip-types',entry,'--no-notify','import',source],{env:f.env,stdio:'ignore'});
  const closed=new Promise<number|null>((resolve,reject)=>{child.once('close',resolve);child.once('error',reject);});
  try {
    const deadline=Date.now()+10000;
    while(!existsSync(f.database+'-journal')&&child.exitCode===null&&Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,5));
    assert.ok(existsSync(f.database+'-journal'),'import transaction has started');
    child.kill('SIGTERM'); assert.equal(await closed,143);
    const db=new DatabaseSync(f.database); try { assert.equal(db.prepare('SELECT count(*) AS count FROM notes').get()!.count,1); assert.equal(db.prepare('SELECT count(*) AS count FROM imports').get()!.count,0); } finally {db.close();}
  } finally {child.kill('SIGKILL');}
});
test('termination during desktop delivery does not write a late warning', async t=>{
  const f=fixture(t);
  writeFileSync(join(f.bin,'dunstify'),'#!/bin/sh\nprintf started > "$CAPTURE"\nsleep 0.3\nprintf unavailable >&2\nexit 1\n',{mode:0o700});
  const child=spawn(process.execPath,['--experimental-strip-types',entry,'committed before cancellation'],{env:f.env,stdio:['ignore','pipe','pipe']});
  const closed=new Promise<number|null>((resolve,reject)=>{child.once('close',code=>resolve(code));child.once('error',reject);});
  for(let i=0;i<200&&!existsSync(f.capture);i++) await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(existsSync(f.capture),'notifier started');
  child.kill('SIGTERM');
  assert.equal(await closed,143);
  assert.equal(readFileSync(join(f.root,'state/pinote/app.log'),'utf8'),'');
  assert.match(f.ok(),/committed before cancellation/);
});
const previewPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAABmJLR0QA/wD/AP+gvaeTAAAAFklEQVQYlWOcbfaJgRTARJLqUQ1EAgC8oQHTVrbvYwAAAABJRU5ErkJggg==', 'base64');
test('agent previews survive pruning and source removal; retries preserve the task and history', t => {
  const f = fixture(t), file = join(f.root, 'option 1.png');
  writeFileSync(file, previewPng);
  const agent = (...args:string[]) => JSON.parse(f.ok('agent', ...args));
  const hash = createHash('sha256').update(previewPng).digest('hex');
  const text = 'Implement Option 1\n\nKeep **all** details from #1.';
  const source = agent('create', '--tag=Project', '--text=Compare designs');
  const task = agent('create', '--related-task-id=1', '--tag=Project', '--text', text);
  const updated = agent('update', '2', '--set-json={"Next":"Check"}', '--expected-updated-at', task.updated_at);
  const attach = ['agent', 'attach', '2', '--preview', file];
  assert.equal(f.cli(...attach).status, 2);
  assert.equal(f.cli(...attach, '--expected-updated-at=').status, 2);
  assert.match(f.cli(...attach, '--expected-updated-at', task.updated_at).stdout, /changed elsewhere/);
  assert.deepEqual(agent('get', '2'), updated);
  const saved = JSON.parse(f.ok(...attach, '--alt=Option 1', '--expected-updated-at', updated.updated_at));
  assert.equal(saved.text, `${text}\n\n![Option 1](pinote:sha256-${hash} "pinote:preview")`);
  assert.equal(saved.related_task_id, source.id);
  assert.equal(saved.tag, 'Project');
  assert.deepEqual(saved.agent_notes, updated.agent_notes);
  assert.notEqual(saved.updated_at, updated.updated_at);
  const history = f.ok('history', '2');
  assert.match(history, /edit .*Option 1/);
  assert.deepEqual(JSON.parse(f.ok(...attach, '--expected-updated-at', saved.updated_at)), saved);
  assert.equal(f.ok('history', '2'), history);
  assert.match(f.cli(...attach, '--expected-updated-at', updated.updated_at).stdout, /changed elsewhere/);
  const created = agent('create', '--tag=Project', '--text', text, '--related-task-id=1', '--preview', file, '--alt=Option 1');
  assert.equal(created.text, saved.text);
  assert.equal(created.related_task_id, source.id);
  const request = ['create', '--tag=Project', '--text', text, '--follow-up-to=1', '--preview', file, '--request-id', randomUUID()];
  const followUp = agent(...request);
  assert.deepEqual(agent(...request), followUp);
  assert.match(f.cli('agent', ...request, '--alt=Changed').stdout, /different follow-up/);
  assert.equal(followUp.related_task_id, source.id);
  assert.ok(followUp.text.endsWith(`![Preview](pinote:sha256-${hash} "pinote:preview")`));
  unlinkSync(file);
  const store = new Store(f.database);
  try {
    assert.deepEqual(store.prune_images([]), []);
    assert.equal(store.query('SELECT hash FROM images').length, 1);
  } finally { store.close(); }
  assert.deepEqual(agent('image', hash), { mime: 'image/png', data: previewPng.toString('base64') });
  assert.deepEqual(agent('get', '1'), source);
});
test('only visible Markdown images count as duplicates and unfinished fences stay outside the preview', t => {
  const f = fixture(t), file = join(f.root, 'design.png');
  writeFileSync(file, previewPng);
  const hash = createHash('sha256').update(previewPng).digest('hex');
  const example = `![image](pinote:sha256-${hash})`;
  const text = 'Implement\n\nExample: `' + example + '`\n\n~~~~md\n' + example;
  const task = JSON.parse(f.ok('agent', 'create', '--tag=Project', '--text', text, '--preview', file));
  assert.equal(task.text, `${text}\n~~~~\n\n![Preview](pinote:sha256-${hash} "pinote:preview:fence")`);
  assert.deepEqual(JSON.parse(f.ok('agent', 'attach', String(task.id), '--preview', file,
    '--expected-updated-at', task.updated_at)), task);
  const titled = `Existing\n\n![selected](pinote:sha256-${hash} "Option 1")`;
  const existing = JSON.parse(f.ok('agent', 'create', '--tag=Project', '--text', titled));
  assert.deepEqual(JSON.parse(f.ok('agent', 'attach', String(existing.id), '--preview', file,
    '--expected-updated-at', existing.updated_at)), existing);
  const encoded = JSON.parse(f.ok('agent', 'create', '--tag=Project', '--text', example.replace(':', '&#58;')));
  const result = f.cli('agent', 'attach', String(encoded.id), '--preview', file, '--expected-updated-at', encoded.updated_at);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /encoded URL/);
  assert.deepEqual(JSON.parse(f.ok('agent', 'get', String(encoded.id))), encoded);
});
test('cancelling an SVG preview stops its renderer without saving a task', async t => {
  const f = fixture(t), file = join(f.root, 'option.svg');
  writeFileSync(file, '<svg/>');
  writeFileSync(join(f.bin, 'rsvg-convert'), '#!/bin/sh\necho $$ > "$CAPTURE"\nexec sleep 30\n', { mode: 0o700 });
  const child = spawn(process.execPath, ['--experimental-strip-types', entry, 'agent', 'create', '--tag=Project', '--text=Design', '--preview', file],
    { env:f.env, stdio:'ignore' });
  const closed = new Promise<number|null>((resolve,reject) => { child.once('close',resolve); child.once('error',reject); });
  try {
    const deadline = Date.now() + 10000;
    let pid = '';
    while (child.exitCode === null && Date.now() < deadline) {
      if (existsSync(f.capture)) pid = readFileSync(f.capture, 'utf8');
      if (pid.endsWith('\n')) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.match(pid, /^[1-9]\d*\n$/, 'renderer recorded its PID');
    const started = Date.now();
    child.kill('SIGTERM');
    assert.equal(await closed, 143);
    assert.ok(Date.now() - started < 5000, 'does not wait for the 15 second timeout');
    assert.throws(() => process.kill(Number(pid), 0), { code:'ESRCH' });
    assert.equal(existsSync(f.database), false);
  } finally { child.kill('SIGKILL'); }
});
test('invalid previews and text overflow leave no partial writes', t => {
  const f = fixture(t), file = join(f.root, 'image.png');
  const create = ['agent', 'create', '--tag=Project', '--text=Task', '--preview', file];
  assert.equal(f.cli(...create).status, 1);
  // Make the old sync inflater's false success deterministic: zeroed rows
  // happen to look like valid scanlines even though this PNG has no IDAT.
  Object.assign(f.env, { NODE_OPTIONS: '--zero-fill-buffers' });
  const noPixels = Buffer.concat([previewPng.subarray(0, 33), previewPng.subarray(-12)]);
  for (const data of ['not a PNG', previewPng.subarray(0, 24), noPixels, Buffer.alloc(4 * 1024 * 1024 + 1)]) {
    writeFileSync(file, data);
    const result = f.cli(...create);
    assert.equal(result.status, 1, `Invalid preview (${data.length} bytes): ${result.stdout}${result.stderr}`);
  }
  writeFileSync(file, previewPng);
  assert.equal(f.cli(...create, '--alt=broken](url)').status, 1);
  assert.equal(f.cli('agent', 'create', '--tag=Project', '--text=Task', '--alt=Option').status, 2);
  const svg = join(f.root, 'design.svg');
  writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
  // A renderer in a relative PATH directory must not run.
  writeFileSync(join(f.bin, 'rsvg-convert'), '#!/bin/sh\necho unsafe > "$CAPTURE"\n', {mode:0o700});
  f.env.PATH = relative(process.cwd(), f.bin);
  assert.match(f.cli('agent', 'create', '--tag=Project', '--text=Task', '--preview', svg).stdout, /rsvg-convert/);
  assert.equal(existsSync(f.capture), false);
  assert.equal(existsSync(f.database), false);
  const long = 'x'.repeat(32768);
  const task = JSON.parse(f.ok('agent', 'create', '--tag=Project', '--text', long));
  assert.match(f.cli('agent', 'attach', '1', '--preview', file, '--expected-updated-at', task.updated_at).stdout, /32768/);
  assert.match(f.cli('agent', 'create', '--tag=Project', '--text', long, '--preview', file).stdout, /32768/);
  assert.deepEqual(JSON.parse(f.ok('agent', 'get', '1')), task);
  const store = new Store(f.database);
  try {
    assert.equal(store.image(createHash('sha256').update(previewPng).digest('hex')), null);
    assert.equal(store.query('SELECT id FROM notes').length, 1);
  } finally { store.close(); }
});
test('agent image returns stored bytes as base64 JSON, null when missing, and rejects other hashes',t=>{
  const f=fixture(t);
  f.ok('agent','create','--tag=Project','--text=Task');
  // A full-size image exceeds the pipe buffer several times over; the output must still arrive whole.
  const png=Buffer.alloc(3*1024*1024,7); Buffer.from('\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x02\0\0\0\x03','latin1').copy(png);
  const store=new Store(f.database); const {hash}=store.add_image(png); store.close();
  const read=spawnSync(process.execPath,['--experimental-strip-types',entry,'agent','image',hash],{env:f.env,encoding:'utf8',maxBuffer:8*1024*1024});
  assert.equal(read.status,0,read.stderr);
  const image=JSON.parse(read.stdout);
  assert.equal(image.mime,'image/png'); assert.ok(Buffer.from(image.data,'base64').equals(png));
  assert.equal(f.ok('agent','image','0'.repeat(64)),'null\n');
  for(const args of [['agent','image'],['agent','image','1'],['agent','image',hash.toUpperCase()],['agent','image',hash,'extra']]) assert.equal(f.cli(...args).status,2);
});
test('edit replaces the text of a live note and records history',t=>{
  const f=fixture(t); f.ok('--no-notify','first draft');
  assert.equal(f.ok('edit','1','final','text','--no-notify'),'Note 1 edited.\n');
  assert.equal(f.ok(),'1. final text\n'); assert.match(f.ok('history','1'),/edit  active -> active  'first draft' -> 'final text'/);
  assert.equal(f.ok('edit','1','final text','--no-notify'),'Note 1 is unchanged.\n');
  assert.equal(f.cli('edit','1').status,2); assert.equal(f.cli('edit','1',' ','--no-notify').status,1);
  const missing=f.cli('edit','2','x','--no-notify'); assert.equal(missing.status,1); assert.match(missing.stdout+missing.stderr,/No note with ID 2/);
  f.ok('rm','1','--no-notify'); const removed=f.cli('edit','1','x','--no-notify');
  assert.equal(removed.status,1); assert.match(removed.stdout+removed.stderr,/Note 1 is removed; restore it first/);
});
