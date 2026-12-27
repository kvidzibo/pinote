import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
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
