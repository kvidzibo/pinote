import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { arguments_ } from '../../src/cli.ts';
import { Store } from '../../src/store.ts';
import { LocalStore } from '../../../pi/extension/local-store.ts';
import { entry, fixture, managedReview } from './fixture.ts';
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
  const token = f.connectManager(local, manager);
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

test('disconnected completion waits for a reviewed settlement and verification, never accepts', t => {
  const f = fixture(t), manager = 'owner';
  const store = new Store(f.database), local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); store.close(); });
  f.connectManager(local, manager);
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

