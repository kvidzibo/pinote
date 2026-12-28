import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Store } from '../../backend/src/store.ts';
import { localSessions } from '../extension/local.ts';
import { LocalStore } from '../extension/local-store.ts';
import type { PinoteSession } from '../extension/session.ts';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pinote-local-')), database = join(root, 'pinote', 'notes.db');
  mkdirSync(join(root, 'pinote'));
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
  });
  writeFileSync(database, '');
  const store = LocalStore.open(database, true)!;
  const manager = randomUUID();
  const clients: ReturnType<typeof localSessions>[] = [];
  t.after(() => {
    for (const client of clients) client.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const tick = async () => { t.mock.timers.tick(1000); await new Promise(resolve => setImmediate(resolve)); };
  const jobs = { busy: false };
  function open(sessionId: string, branch: any[] = []) {
    const handlers = new Map<string, Function>(), sent: unknown[] = [];
    const local = localSessions({
      events: { emit: (name: string, query: any) => { if (name === 'delegate:query-busy') query.reply(jobs.busy); } },
      on: (name: string, fn: Function) => handlers.set(name, fn),
      sendUserMessage: (...args: unknown[]) => sent.push(args),
      sendMessage: (message: any, options: unknown) => branch.push({ type: 'custom_message', ...message, options }),
    } as unknown as ExtensionAPI);
    clients.push(local);
    const state = { sessionId, leaf: 'same-branch', shutdowns: 0, disconnected: false, idle: true, queued: false, draft: '', revision: 'working', status: 'working', retainedReview: false, task: 0 as number | null };
    const ctx = {
      shutdown: () => { state.shutdowns++; state.sessionId = ''; },
      mode: 'tui', isIdle: () => state.idle, hasPendingMessages: () => state.queued, ui: { getEditorText: () => state.draft, notify: () => {} },
      sessionManager: { getSessionId: () => state.sessionId, getLeafId: () => state.leaf, getBranch: () => branch, getEntries: () => branch },
    } as unknown as ExtensionContext;
    const emit = (name: string, data: unknown = {}, beforeFlush?: () => void) => {
      const result = handlers.get(name)!(data, ctx);
      if (name !== 'agent_settled') return result;
      return Promise.resolve(result).then(() => { beforeFlush?.(); local.afterWatchers(); });
    };
    return { local, state, ctx, emit, sent, branch };
  }
  function worker(task: number, { startupBusy = false, queueManager = false, standalone = false, verify }: {
    startupBusy?: boolean; queueManager?: boolean; standalone?: boolean; verify?: () => Promise<boolean>;
  } = {}) {
    const client = open(randomUUID()), { local, state, ctx, emit } = client;
    state.task = task;
    const key = { launch_id: randomUUID(), worker_session: state.sessionId };
    store.reserve(key.launch_id, task, 'assigned', standalone ? '' : manager, queueManager);
    const session = {
      signal: new AbortController().signal,
      get view() { return state.disconnected ? undefined : { reviewing: ['complete', 'assigned'].includes(state.status),
        state: { selectedId: state.task, dispatchedId: task, worker: { launch: key.launch_id, session: key.worker_session } } }; },
      tool: async () => ({ id: task, updated_at: state.revision, agent_status: state.status,
        state: state.status === 'assigned' ? 'active' : 'in_progress',
        worker_launch_id: state.status !== 'complete' || state.retainedReview ? key.launch_id : undefined,
        review_launch_id: state.status === 'complete' ? key.launch_id : undefined }),
    } as unknown as PinoteSession;
    local.bind(database, session, ctx, task, 'assigned', key.launch_id, verify);
    if (verify) local.listen(database, ctx);
    assert.equal(local.begin(startupBusy), !startupBusy);
    if (!startupBusy) emit('agent_start');
    const assistant = (text: string, stopReason = 'stop') => emit('message_end', {
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text }], stopReason },
    });
    const settle = (aborted = false) => emit('agent_settled', { aborted });
    return { ...client, session, key, assistant, settle, read: () => store.response(task, manager)! };
  }
  return { root, database, store, manager, tick, open, worker, jobs };
}

function reviews(t: TestContext) {
  const setup_ = setup(t);
  const { database, worker, manager, store } = setup_;
  const notes = new Store(database);
  t.after(() => notes.close());
  async function dispatch(verify = async () => true, id = notes.add('Review', { assign: true }), stopReason = 'stop') {
    const w = worker(Number(id), { queueManager: true, verify });
    const { launch_id, worker_session } = w.key;
    const rev = () => notes.get(id).updated_at;
    notes.reserveDispatch(id, rev(), launch_id, manager);
    notes.agentAction(id, 'work', rev(), undefined, { piSessionId: worker_session, launchId: launch_id, boundManager: manager });
    w.branch.push({ type: 'message', message: { role: 'assistant', usage: { cost: { total: 0.125 } } } });
    w.assistant('Result', stopReason);
    await w.settle();
    const syncTask = (note = notes.get(id)) => {
      w.state.status = note.agent_status ?? '';
      if (w.state.task === Number(id) && !note.agent_status) w.state.task = null;
      w.state.revision = note.updated_at;
      w.state.retainedReview = note.worker_launch_id === launch_id;
      w.local.check();
    };
    const complete = () => syncTask(store.settle(launch_id, true, () => notes.agentAction(id, 'complete', rev(), 'Report', { manager })));
    return { ...w, id, rev, syncTask, complete, accept: () => syncTask(notes.agentAction(id, 'accept', rev())) };
  }
  return { ...setup_, notes, dispatch };
}

test('only accepted worker shuts down once across manager restart; response, history and other sessions survive', async t => {
  const { dispatch, notes, database, store, manager, open, tick } = reviews(t);
  const first = open(manager);
  first.local.listen(database, first.ctx, store.startManager().token);
  const w = await dispatch(), other = await dispatch();
  first.local.stop();
  const resumed = open(manager);
  resumed.local.listen(database, resumed.ctx, store.startManager(manager).token);
  assert.equal(store.workerCost(w.key.launch_id, manager), 0.125);
  const working = w.rev();
  w.complete();
  assert.throws(() => notes.agentAction(w.id, 'accept', working), /changed/);
  await tick();
  assert.equal(w.state.shutdowns, 0);
  assert.equal(notes.managerCounts().occupied, 1);
  const revision = w.rev();
  w.accept();
  assert.throws(() => notes.agentAction(w.id, 'accept', revision), /changed/);
  await tick(); await tick();
  assert.equal(w.state.shutdowns, 1);
  w.local.stop('exited');
  assert.equal(other.state.shutdowns, 0);
  assert.equal(resumed.state.sessionId, manager);
  assert.equal(store.managerState().state, 'running');
  const reopened = LocalStore.open(database)!;
  try {
    const result = reopened.response(Number(w.id), manager, true)!;
    assert.equal(result.status, 'closed');
    assert.equal(result.launch_id, w.key.launch_id);
    assert.equal(result.estimated_worker_cost_usd, 0.125);
    assert.deepEqual(result.events.map(e => e.text), ['Result']);
  } finally { reopened.close(); }
  assert.deepEqual(notes.get(w.id).pi_sessions, [w.key.worker_session]);
  assert.equal(notes.get(w.id).agent_report, 'Report');
  assert.equal(notes.history(w.id).filter(e => e.action === 'done').length, 1);
});

test('private turns after the task is released do not change the completed worker estimate', async t => {
  const { dispatch, notes, database } = reviews(t);
  const w = await dispatch();
  w.complete();
  w.emit('input', { source: 'interactive', text: 'Another task' });
  w.emit('agent_start');
  await w.settle();
  assert.equal(LocalStore.desktopCosts(notes.connection, database, false)?.workerCosts?.[String(w.id)], 0.125);
});

test('changes, replacement and manual Done after unassignment cannot close a prior launch', async t => {
  const { dispatch, notes, store, tick } = reviews(t);
  const prior = await dispatch(), manual = await dispatch();
  prior.complete();
  prior.syncTask(notes.agentAction(prior.id, 'changes', prior.rev(), 'Redo'));
  prior.local.stop('exited');
  notes.executions(undefined, store);
  notes.agentAction(manual.id, 'unassign', manual.rev());
  notes.transition(manual.id, 'done');
  const replacement = await dispatch(undefined, prior.id);
  replacement.complete();
  replacement.accept();
  await tick();
  assert.equal(replacement.state.shutdowns, 1);
  assert.equal(prior.state.shutdowns, 0);
  assert.equal(manual.state.shutdowns, 0);
});

test('missing or stale worker, user takeover and failed cleanup leave acceptance intact', async t => {
  const { dispatch, notes, tick } = reviews(t);
  for (const reason of ['exit', 'input', 'draft', 'session', 'selection', 'missing', 'wrong-worker', 'reused', 'failure']) {
    const w = await dispatch(async () => {
      if (reason === 'failure') throw new Error('Kitty unavailable');
      return reason !== 'reused';
    });
    w.complete();
    if (reason === 'exit') w.local.stop('exited');
    if (reason === 'input') w.emit('input', { source: 'interactive', text: 'mine now' });
    if (reason === 'draft') w.state.draft = 'editing';
    if (reason === 'session') w.state.sessionId = randomUUID();
    if (reason === 'selection') w.state.task = 42;
    if (reason === 'missing') notes.connection.prepare('DELETE FROM agent_reviews WHERE note_id=?').run(w.id);
    if (reason === 'wrong-worker') notes.connection.prepare('UPDATE agent_reviews SET pi_session_id=? WHERE note_id=?').run(randomUUID(), w.id);
    w.accept();
    await tick(); await tick();
    assert.equal(w.state.shutdowns, 0, reason);
    assert.equal(notes.get(w.id).state, 'done');
  }
});

test('worker exit waits for the footer acceptance and its local completion hooks', async t => {
  const { dispatch, tick } = reviews(t);
  const w = await dispatch();
  w.complete();
  w.session.acceptingReview = true;
  w.accept();
  await tick();
  assert.equal(w.state.shutdowns, 0);
  w.session.acceptingReview = false;
  await tick();
  assert.equal(w.state.shutdowns, 1);
});

test('a reconnect or busy final read defers exit until both worker and Kitty can be reverified', async t => {
  const { dispatch, notes, tick } = reviews(t);
  let checks = 0;
  const w = await dispatch(async () => {
    if (++checks === 1) notes.connection.exec('BEGIN EXCLUSIVE');
    return true;
  });
  w.complete();
  w.state.disconnected = true;
  w.accept();
  await tick();
  assert.equal(checks, 0);
  w.state.disconnected = false;
  await tick();
  assert.equal(checks, 1);
  assert.equal(w.state.shutdowns, 0);
  notes.connection.exec('ROLLBACK');
  await tick(); await tick();
  assert.equal(checks, 2);
  assert.equal(w.state.shutdowns, 1);
});

test('recheck after Kitty verification: Undo or takeover in flight cancels shutdown', async t => {
  const { dispatch, notes, tick } = reviews(t);
  for (const undo of [true, false]) {
    let finish!: (owned: boolean) => void;
    const w = await dispatch(() => new Promise(resolve => { finish = resolve; }));
    w.complete(); w.accept();
    await tick();
    if (undo) notes.agentAction(w.id, 'undo_accept', w.rev());
    else w.emit('user_bash');
    finish(true);
    await tick();
    assert.equal(w.state.shutdowns, 0);
  }
});

test('one opted-in manager wakes on assignments and freed capacity, not on idle polls or resume', async t => {
  const { database, store, open, manager, tick } = setup(t);
  const notes = new Store(database);
  t.after(() => notes.close());
  const ordinary = open(randomUUID()), owner = open(manager);
  ordinary.local.listen(database, ordinary.ctx);
  const first = store.startManager();
  assert.throws(() => store.startManager());
  owner.local.listen(database, owner.ctx, first.token);
  assert.equal(store.managerState().state, 'running');
  assert.equal(store.connectManager(first.token, manager), false);
  assert.throws(() => store.startManager());
  await tick();
  assert.equal(owner.branch.length, 0);
  owner.state.idle = false;
  notes.executions(1);
  const id = notes.add('private task', { assign: true });
  await tick();
  owner.state.idle = true;
  owner.state.draft = 'unfinished';
  await tick();
  assert.equal(owner.branch.length, 0);
  owner.state.draft = '';
  await tick();
  assert.equal(owner.branch.length, 1);
  assert.match(owner.branch[0].content, /"outcome":"assigned"/);
  assert.doesNotMatch(owner.branch[0].content, /private task/);
  owner.local.stop(); // Sent but not acknowledged in the inbox yet.
  const resumed = open(manager, owner.branch), second = store.startManager(manager);
  assert.equal(second.session, manager);
  assert.equal(store.connectManager(second.token, randomUUID()), false);
  resumed.local.listen(database, resumed.ctx, second.token);
  await tick(); await tick();
  assert.equal(resumed.branch.length, 1);
  const launch = randomUUID();
  notes.reserveDispatch(id, notes.get(id).updated_at, launch, manager);
  const next = notes.add('waiting', { assign: true });
  await tick(); await tick();
  assert.equal(resumed.branch.length, 1, 'reservation occupies the only slot');
  notes.executions(2);
  await tick(); await tick();
  assert.equal(resumed.branch.length, 2);
  assert.match(resumed.branch[1].content, new RegExp('"task_id":' + next));
  assert.doesNotMatch(resumed.branch[1].content, /"task_id":1/);
  notes.executions(1);
  await tick();
  notes.agentAction(id, 'unassign', notes.get(id).updated_at);
  await tick(); await tick();
  assert.equal(resumed.branch.length, 3, 'capacity release wakes the manager even for an older assignment');
  // No poll observes this intervening reservation. A free-count comparison
  // alone would miss the release and leave the previously announced task stuck.
  const temporary = notes.add('brief work', { assign: true });
  notes.reserveDispatch(temporary, notes.get(temporary).updated_at, randomUUID(), manager);
  notes.agentAction(temporary, 'unassign', notes.get(temporary).updated_at);
  await tick(); await tick();
  assert.equal(resumed.branch.length, 4);
  assert.deepEqual(ordinary.branch, []);
  store.stopManager(first.token);
  assert.equal(store.managerState().state, 'running', 'stale stop cannot terminate a newer instance');
  store.stopManager(second.token);
  notes.add('stopped', { assign: true });
  await tick();
  assert.equal(resumed.state.sessionId, '');
  assert.equal(resumed.branch.length, 4);
  assert.equal(store.managerState().state, 'stopped');
  assert.equal(store.allowsManager(manager, second.token), false);
});

test('a failed launch releases capacity for other assignments; saving a folder unblocks work', async t => {
  const { database, store, open, manager, tick } = setup(t);
  const notes = new Store(database);
  t.after(() => notes.close());
  notes.executions(1);
  const first = notes.add('broken project', { assign: true });
  const second = notes.add('waiting', { tag: 'project', assign: true });
  const owner = open(manager);
  owner.local.listen(database, owner.ctx, store.startManager().token);
  await tick(); await tick();
  assert.equal(owner.branch.length, 1);
  const rev = notes.get(first).updated_at;
  notes.reserveDispatch(first, rev, 'failed', manager);
  store.reserve('failed', Number(first), rev, manager);
  notes.finishDispatch('failed', 'failed');
  store.cancel('failed');
  await tick(); await tick();
  assert.equal(owner.branch.length, 2);
  assert.match(owner.branch[1].content, /"task_id":2/);
  assert.doesNotMatch(owner.branch[1].content, /"task_id":1/);
  const unchanged = notes.get(second).updated_at;
  notes.set_tag_folder('project', tmpdir());
  assert.equal(notes.get(second).updated_at, unchanged);
  await tick(); await tick();
  assert.equal(owner.branch.length, 3);
  assert.match(owner.branch[2].content, /"task_id":2/);
  notes.reserveDispatch(second, unchanged, 'only-slot', manager);
  await tick(); // Full queue must not erase the failed attempt.
  notes.agentAction(second, 'unassign', unchanged);
  await tick(); await tick();
  assert.equal(owner.branch.length, 3);
});

test('an unrelated nested turn settling at the answered revision does not consume the human reply', async t => {
  const { database, store, manager, worker, open, tick } = setup(t);
  const notes = new Store(database);
  t.after(() => notes.close());
  const id = notes.add('feature', { assign: true });
  const rev = () => notes.get(id).updated_at;
  const w = worker(Number(id)), { launch_id, worker_session } = w.key;
  notes.reserveDispatch(id, rev(), launch_id, manager);
  notes.agentAction(id, 'work', rev(), undefined, { piSessionId: worker_session, launchId: launch_id, boundManager: manager });
  w.state.revision = rev();
  w.assistant('Question?');
  await w.settle();
  notes.agentAction(id, 'needs_input', rev(), w.read().events[0].text, { manager });
  const child = { launch_id: randomUUID(), worker_session: randomUUID() };
  store.reserve(child.launch_id, 2, 'assigned', worker_session);
  assert.ok(store.bind(child, 2, 'assigned'));
  store.finish(child, 'response', 'Child result', 'working');
  w.local.listen(database, w.ctx);
  const owner = open(manager);
  owner.local.listen(database, owner.ctx);
  await tick();
  assert.equal(w.branch.length, 1);
  w.emit('agent_start');
  notes.agentAction(id, 'reply', rev(), 'Human answer');
  await tick();
  assert.equal(owner.branch.length, 0);
  w.state.revision = rev();
  w.assistant('Nested result');
  await w.settle();
  await tick(); await tick();
  assert.equal(owner.branch.length, 1);
  assert.match(owner.branch[0].content, /"outcome":"reply"/);
  assert.match(owner.branch[0].content, /"outcome":"response"/);
  assert.match(owner.branch[0].content, /latest reviewed event/);
  const stale = w.read().events.at(-1)!.event_id;
  // Another nested result arrives before the manager forwards the answer.
  // Preserve the human wake receipt even if Pi restarts during that turn.
  const second = { launch_id: randomUUID(), worker_session: randomUUID() };
  store.reserve(second.launch_id, 3, 'assigned', worker_session);
  assert.ok(store.bind(second, 3, 'assigned'));
  store.finish(second, 'response', 'Another result', 'working');
  owner.local.stop();
  const resumed = open(manager, owner.branch);
  resumed.local.listen(database, resumed.ctx);
  await tick();
  w.emit('agent_start');
  await tick();
  w.assistant('Second nested result');
  await w.settle();
  await tick(); await tick();
  assert.equal(resumed.branch.length, 2);
  assert.doesNotMatch(resumed.branch[1].content, /"outcome":"reply"/);
  const latest = w.read().events.at(-1)!.event_id;
  const target = { launch: launch_id, replyRevision: notes.replyRevision(launch_id) };
  const send = (event?: string) => store.queue(Number(id), manager, rev(), 'Human answer', { ...target, event });
  assert.equal(send(stale), undefined);
  assert.equal(send(), undefined);
  assert.ok(send(latest));
  await tick(); await tick();
  assert.deepEqual(w.sent, [['Human answer', { deliverAs: 'followUp' }]]);
});

test('the Manager can clarify a saved report once on the idle launch, even with green CI', async t => {
  const { root, database, notes, store, manager, dispatch, tick } = reviews(t);
  notes.executions(1);
  const w = await dispatch(), id = String(w.id), launch = w.key.launch_id;
  const PRs = [384, 385].map(n => 'https://github.com/org/project/pull/' + n);
  notes.update_agent(w.id, { PRs }, [], { expected_updated_at: w.rev() });
  const { token } = store.startManager();
  assert.ok(store.connectManager(token, manager));
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_DATA_HOME: root, XDG_STATE_HOME: root, PI_SESSION_ID: manager, PINOTE_MANAGER_LEASE: token };
  const cli = (...args: string[]) => {
    const result = spawnSync(join(import.meta.dirname, '../../backend/bin/pinote'), args, { env, encoding: 'utf8' });
    assert.ok(result.stdout, result.stderr);
    const value = JSON.parse(result.stdout);
    assert.equal(result.status, value.error ? 1 : 0, result.stderr);
    return value;
  };
  const save = (summary: string) => cli('agent', 'complete', id, '--message', summary + '\nPreview: run tests', '--expected-updated-at', w.rev());
  const stale = w.rev();
  assert.equal(save('Delivered').waiting_for_prs, true);
  const saved = w.rev(), head = 'a'.repeat(40);
  store.recordPRs(Number(id), launch, [{ url: PRs[0], state: 'passing', observation: { head, passed: 1 } }]);
  const [green] = store.prNotices(database, manager);
  const question = 'Confirm independent review of the exact head ' + head;
  const event = store.inspect(launch, manager)!.last_event_id as string;
  const message = (reply = event, rev = saved) => ['message', id, question, '--reply-to', reply, '--expected-updated-at', rev];
  assert.match(cli(...message(), '--clarify').error, /pinote response/, 'unread');
  const response = cli('response', id, '--json');
  assert.equal(response.status, 'idle');
  assert.equal(response.events.at(-1).event_id, event);
  assert.match(cli(...message(), '--pr-event', green.event_id).error, /--pr-event.*--clarify/);
  assert.match(cli(...message()).error, /--clarify/);
  assert.match(cli(...message('stale'), '--clarify').error, /latest worker event/);
  assert.match(cli(...message(event, stale), '--clarify').error, /changed elsewhere/);
  env.PINOTE_MANAGER_LEASE = 'stale';
  assert.match(cli(...message(), '--clarify').error, /manager is no longer active/);
  delete env.PINOTE_MANAGER_LEASE;
  env.PI_SESSION_ID = randomUUID();
  assert.match(cli(...message(), '--clarify').error, /your current idle worker/);
  env.PI_SESSION_ID = manager;
  env.PINOTE_MANAGER_LEASE = token;
  assert.equal(notes.get(w.id).waiting_for_prs, true);
  assert.equal(store.queued(w.key), undefined);
  assert.deepEqual(cli(...message(), '--clarify'), { launch_id: launch, reply_to: event, status: 'queued' });
  assert.match(cli(...message(), '--clarify').error, /changed elsewhere/, 'duplicate');
  assert.match(cli(...message(event, w.rev()), '--clarify').error, /requires a saved report/);
  assert.equal(notes.get(w.id).waiting_for_prs, undefined);
  assert.equal(notes.managerCounts().occupied, 1);
  const publish = (merged = PRs, rev = w.rev()) => store.publishReview(launch, () =>
    notes.agentAction(w.id, 'publish_review', rev, undefined, { merged, launchId: launch, inbox: store }));
  assert.equal(publish(), undefined, 'queued');
  w.syncTask();
  await tick(); await tick();
  assert.deepEqual(w.sent, [[question, { deliverAs: 'followUp' }]]);
  assert.equal(publish(), undefined, 'running');
  w.emit('agent_start');
  w.assistant('Independently reviewed ' + head);
  await w.settle();
  assert.equal(cli('response', id, '--json').events.at(-1).text, 'Independently reviewed ' + head);
  assert.throws(() => publish(PRs, saved), /changed elsewhere/);
  assert.throws(() => publish(), /not available/, 'reading the response cannot republish the old report');
  assert.equal(save('Verified').waiting_for_prs, true);
  assert.throws(() => publish(PRs.slice(0, 1)), /not available/);
  const review = publish()!;
  assert.equal(review.agent_status, 'complete');
  assert.match(review.agent_report!, /^Verified/);
  assert.equal(review.state, 'in_progress');
  assert.deepEqual(review.pi_sessions, [w.key.worker_session]);
  assert.equal(notes.managerCounts().occupied, 0);
});

test('PR-only turns use the owner journal, not worker responses; stale launches cannot wake or act', async t => {
  const { database, notes, store, manager, tick, dispatch, open } = reviews(t);
  const w = await dispatch(), task = Number(w.id), launch = w.key.launch_id;
  const url = 'https://github.com/org/project/pull/17';
  notes.update_agent(w.id, { PRs: [url] }, [], { expected_updated_at: w.rev() });
  w.read();
  const owner = open(manager), other = open(randomUUID());
  owner.local.listen(database, owner.ctx);
  other.local.listen(database, other.ctx, store.startManager().token);
  assert.match(owner.local.managerRule!, /pinned to the verified head/);
  assert.match(owner.local.managerRule!, /--pr-event/);
  assert.match(owner.local.managerRule!, /--clarify --reply-to WORKER_EVENT --expected-updated-at REV/);
  const head = 'a'.repeat(40);
  const record = (state: string, data = {}) => store.recordPRs(task, launch, [{ url, state, observation: { head, ...data } }]);
  owner.state.idle = false;
  record('pending');
  await tick();
  assert.equal(owner.branch.length, 0);
  record('passing');
  record('passing');
  owner.state.idle = true;
  const config = join(process.env.PI_CODING_AGENT_DIR!, 'pi-note.json');
  writeFileSync(config, JSON.stringify({ footer: { fields: [{ name: 'PRs', internal: true }] } }));
  await tick();
  assert.equal(owner.branch.length, 0, 'refused field settings cannot start a Manager turn');
  rmSync(config);
  await tick();
  assert.equal(owner.branch.length, 1);
  assert.equal(owner.branch[0].details.length, 2);
  assert.match(owner.branch[0].content, /Superseded/);
  assert.match(owner.branch[0].content, /notify the user/);
  assert.deepEqual(owner.branch[0].options, { triggerTurn: true, deliverAs: 'followUp' });
  assert.deepEqual(other.branch, []);
  assert.deepEqual(store.claimNotices(manager, store.prNotices(database, manager)), [], 'leased to one listener');
  owner.local.stop();
  const resumed = open(manager, owner.branch);
  resumed.local.listen(database, resumed.ctx);
  await tick();
  assert.deepEqual(store.prNotices(database, manager), [], 'delivery confirmed from the journal after restart');
  record('passing', { requests: '1', decision: 'review_required' });
  record('passing', { requests: '1', decision: 'changes_requested', reviews: '2', comments: '3' });
  await tick();
  assert.equal(resumed.branch.length, 2);
  assert.match(resumed.branch[1].content, /review requests changed/);
  assert.match(resumed.branch[1].content, /comments changed, reviews changed, review decision changed/);
  assert.match(resumed.branch[1].content, /Coordinate once/);
  assert.deepEqual(store.notifications(manager), []);
  await tick();
  record('passing');
  record('passing', { requests: '1', decision: 'changes_requested', reviews: '2', comments: '3' });
  assert.deepEqual(store.prNotices(database, manager), [], 'a missing metadata page and recovery are not new feedback');
  record('conflict', { base: 'b'.repeat(40), draft: true });
  const stale = store.prNotices(database, manager)[0];
  assert.match(stale.changed, /base changed, draft/);
  record('pending', { head: 'c'.repeat(40) });
  assert.equal(store.queue(task, manager, w.rev(), 'Fix', { launch, event: w.read().events.at(-1)!.event_id,
    prEvent: stale.event_id, prLinks: [url] }), undefined);
  notes.agentAction(w.id, 'requeue', w.rev());
  await tick();
  assert.equal(resumed.branch.length, 2);
  assert.deepEqual(store.prNotices(database, manager), []);
  assert.deepEqual(store.prNotices(database, other.state.sessionId), []);
});

test('unhandled PR feedback survives pushes, but outages and rebases do not reissue consumed feedback', async t => {
  const { database, notes, store, manager, dispatch } = reviews(t);
  const w = await dispatch(), task = Number(w.id), launch = w.key.launch_id;
  const url = 'https://github.com/org/project/pull/18';
  notes.update_agent(w.id, { PRs: [url] }, [], { expected_updated_at: w.rev() });
  const record = (data: object) => {
    store.recordPRs(task, launch, [{ url, state: 'passing', observation: data }]);
    const notices = store.prNotices(database, manager);
    for (const notice of notices) store.notified(manager, notice.event_id);
    return notices.at(-1);
  };
  const send = (prEvent: string) => store.queue(task, manager, w.rev(), 'Address feedback', {
    launch, event: w.read().events.at(-1)!.event_id, prEvent, prLinks: [url],
  });
  const initial = { head: 'a', comments: 'thread', hasFeedback: true };
  assert.ok(send(record(initial)!.event_id), 'comments predating the first check can be handled');
  const empty = createHash('sha256').update('[]').digest('hex');
  assert.equal(record({ ...initial, inline: empty, reviews: empty, requests: empty, decision: 'none' }), undefined,
    'a first successful empty metadata scan must not rearm a consumed thread');
  assert.ok(store.take(w.key, store.queued(w.key)!.reply_to));
  const discussion = { ...initial, inline: 'more' };
  assert.match(record(discussion)!.next, /in progress/);
  const rebased = { ...discussion, head: 'b', base: 'c' };
  const pushed = record(rebased)!;
  store.finish(w.key, 'response', 'Pushed', w.rev());
  assert.ok(send(pushed.event_id), 'the pending thread moved to the new head');
  assert.ok(store.take(w.key, store.queued(w.key)!.reply_to));
  store.finish(w.key, 'response', 'Fixed', w.rev());
  const feedback = { ...rebased, reviews: 'review', requests: 'team', decision: 'changes_requested' };
  assert.ok(send(record(feedback)!.event_id));
  assert.ok(store.take(w.key, store.queued(w.key)!.reply_to));
  store.finish(w.key, 'response', 'Addressed', w.rev());
  assert.equal(record(rebased), undefined, 'reviews endpoint unavailable');
  assert.equal(record(feedback), undefined, 'same data on recovery');
  const baseChange = record({ ...rebased, base: 'd' })!;
  assert.equal(baseChange.decision, undefined, 'do not present stale decisions as fresh evidence');
  assert.equal(send(baseChange.event_id), undefined);
  assert.equal(record({ ...feedback, base: 'd' }), undefined);
});

test('a first empty review scan after an outage does not wake a Manager or warrant a follow-up', async t => {
  const { database, notes, store, manager, dispatch } = reviews(t);
  const w = await dispatch(), task = Number(w.id), launch = w.key.launch_id;
  const url = 'https://github.com/org/project/pull/19';
  notes.update_agent(w.id, { PRs: [url] }, [], { expected_updated_at: w.rev() });
  const record = (data: object) => store.recordPRs(task, launch, [{ url, state: 'passing', observation: { head: 'a', ...data } }]);
  record({});
  const [first] = store.prNotices(database, manager);
  store.notified(manager, first.event_id);
  const empty = createHash('sha256').update('[]').digest('hex');
  record({ comments: empty, inline: empty, reviews: empty, requests: empty, decision: 'none' });
  assert.deepEqual(store.prNotices(database, manager), []);
  assert.equal(store.queue(task, manager, w.rev(), 'Fix', { launch, event: w.read().events.at(-1)!.event_id,
    prEvent: first.event_id, prLinks: [url] }), undefined);
  record({ comments: 'first comment', hasFeedback: true });
  assert.match(store.prNotices(database, manager)[0].next, /Coordinate once/);
});

test('a failed attempt warrants one follow-up, not another when unrelated checks finish', async t => {
  const { database, notes, store, manager, dispatch } = reviews(t);
  const w = await dispatch(), task = Number(w.id), launch = w.key.launch_id;
  const url = 'https://github.com/org/project/pull/18';
  notes.update_agent(w.id, { PRs: [url] }, [], { expected_updated_at: w.rev() });
  function send(failures: string, pending: number) {
    store.recordPRs(task, launch, [{ url, state: 'failed', observation: { failures, failed: 1, pending } }]);
    const prEvent = store.prNotices(database, manager).at(-1)!.event_id;
    store.notified(manager, prEvent);
    const event = w.read().events.at(-1)!.event_id;
    return store.queue(task, manager, w.rev(), 'Fix', { launch, event, prEvent, prLinks: [url] });
  }
  assert.ok(send('attempt1', 1));
  assert.ok(store.take(w.key, store.queued(w.key)!.reply_to));
  store.finish(w.key, 'response', 'Investigated', w.rev());
  assert.equal(send('attempt1', 0), undefined);
  assert.ok(send('attempt2', 0));
});

test('an expired manager cannot heartbeat or take ownership back from a replacement', t => {
  const { store, manager } = setup(t);
  const first = store.startManager();
  assert.ok(store.connectManager(first.token, manager));
  const expired = Date.now() + 60_000;
  t.mock.method(Date, 'now', () => expired);
  assert.equal(store.managerState().state, 'disconnected');
  const next = store.startManager();
  assert.ok(store.connectManager(next.token, manager));
  assert.equal(store.heartbeat(first.token, manager), false);
  assert.equal(store.allowsManager(manager, first.token), false);
  assert.ok(store.allowsManager(manager, next.token));
});

test('human reply wakes only the dispatcher at capacity and reaches the same worker once', async t => {
  const { database, manager, store, open, worker, tick } = setup(t);
  const notes = new Store(database);
  t.after(() => notes.close());
  notes.executions(1);
  const id = notes.add('feature', { assign: true });
  const rev = () => notes.get(id).updated_at;
  const w = worker(Number(id)), { launch_id, worker_session } = w.key;
  notes.reserveDispatch(id, rev(), launch_id, manager);
  notes.agentAction(id, 'work', rev(), undefined, { piSessionId: worker_session, launchId: launch_id, boundManager: manager });
  w.state.revision = rev();
  w.assistant('What OS?');
  await w.settle();
  const question = w.read().events[0];
  notes.agentAction(id, 'needs_input', rev(), question.text, { manager });
  const before = rev();
  // Another Pi session is the queue manager. It must not inherit this worker.
  const other = open(randomUUID()), current = store.startManager();
  other.local.listen(database, other.ctx, current.token);
  const owner = open(manager);
  owner.local.listen(database, owner.ctx);
  await tick();
  assert.deepEqual(owner.branch, []);
  owner.local.stop();
  notes.agentAction(id, 'reply', before, 'Use Linux.');
  await tick();
  assert.deepEqual(other.branch, []);
  const resumed = open(manager);
  resumed.local.listen(database, resumed.ctx);
  await tick();
  assert.equal(resumed.branch.length, 1);
  assert.match(resumed.branch[0].content, /"outcome":"reply"/);
  assert.doesNotMatch(resumed.branch[0].content, /Use Linux/);
  resumed.local.stop();
  const again = open(manager, resumed.branch);
  again.local.listen(database, again.ctx);
  await tick(); await tick();
  assert.equal(again.branch.length, 1);
  const target = { launch: launch_id, event: question.event_id };
  w.state.revision = rev();
  assert.ok(store.queue(Number(id), manager, rev(), notes.get(id).agent_feedback!, target));
  assert.equal(store.queue(Number(id), manager, rev(), 'duplicate', target), undefined);
  await tick(); await tick();
  assert.deepEqual(w.sent, [['Use Linux.', { deliverAs: 'followUp' }]]);
  w.emit('agent_start');
  w.assistant('Done');
  await w.settle();
  await tick(); await tick();
  assert.equal(again.branch.length, 2);
  assert.doesNotMatch(again.branch[1].content, /"outcome":"reply"/);
  assert.deepEqual(other.branch, []);
});

function queueCosts(t: TestContext) {
  const { database, store, manager, open, notes, tick, worker } = reviews(t);
  const owner = open(manager), { token } = store.startManager();
  owner.local.listen(database, owner.ctx, token);
  const db = new DatabaseSync(database + '.local.db');
  t.after(() => db.close());
  const costs = () => db.prepare('SELECT task_id,event_id,usd FROM manager_costs ORDER BY rowid').all()
    .map(row => [row.task_id, row.event_id, row.usd]);
  const assign = () => Number(notes.add('Assignment', { assign: true }));
  const assistant = (total: number) => owner.branch.push({ type: 'message', message: {
    role: 'assistant', usage: { totalTokens: 12, cost: { total } },
  } });
  const settle = () => owner.emit('agent_settled', { aborted: false });
  return { ...owner, tick, assign, costs, assistant, settle, store, token, worker, db, database, notes };
}

test('queue Manager prices only delivered wakes, once per settlement, including free turns', async t => {
  const { branch, tick, assign, costs, assistant, settle, worker } = queueCosts(t);
  assistant(50);
  const first = assign();
  await tick();
  const [event] = branch.at(-1).details;
  branch.splice(-1, 0, { type: 'custom_message', customType: 'pinote-context', display: false });
  assistant(0.25);
  branch.push({ type: 'usage', usage: { cost: { total: 0.125 } } });
  await settle();
  await settle();
  branch.push({ type: 'message', message: { role: 'user' } });
  assistant(20);
  await settle();
  const w = worker(first, { queueManager: true });
  w.assistant('Done');
  await w.settle();
  w.local.stop('exited');
  await tick();
  const events = branch.at(-1).details;
  assert.equal(events.length, 2);
  assistant(0);
  await settle();
  assert.deepEqual(costs(), [[first, event, 0.375], [first, events[0], 0]]);
});

test('contended Manager settlement stays partial and retries only the original turn price', async t => {
  const { branch, tick, assign, costs, assistant, settle, store, db, database, notes } = queueCosts(t);
  const task = assign();
  store.recordManagerCost(task, 'prior', 0.25);
  const total = () => LocalStore.desktopCosts(notes.connection, database, false)?.taskCosts?.[task].total;
  await tick();
  const [event] = branch.at(-1).details;
  assert.deepEqual(costs(), [[task, 'prior', 0.25], [task, event, null]]);
  assistant(0.5);
  db.exec('BEGIN IMMEDIATE');
  try {
    await settle();
    assert.deepEqual(total(), { usd: 0.25, partial: true });
  } finally { db.exec('ROLLBACK'); }
  assistant(42);
  await tick();
  assert.deepEqual(total(), { usd: 0.75, partial: false });
});

test('a shared Manager wake records unknown cost for each task without splitting usage', async t => {
  const { branch, tick, assign, costs, assistant, settle } = queueCosts(t);
  const tasks = [assign(), assign()];
  await tick();
  const { details } = branch.at(-1);
  assert.equal(details.length, 2);
  assistant(4);
  await settle();
  assert.deepEqual(costs(), tasks.map((task, i) => [task, details[i], null]));
});

for (const change of ['missing usage', 'wrong receipt', 'user input', 'other message', 'branch switch', 'session switch', 'lost lease', 'journal error']) {
  test(`Manager wake remains unpriced on ${change}`, async t => {
    const { branch, tick, assign, costs, assistant, settle, state, store, token, ctx } = queueCosts(t);
    branch.push({ type: 'custom', id: 'original' });
    const task = assign();
    await tick();
    const [event] = branch.at(-1).details;
    if (change === 'branch switch') branch[0].id = 'other';
    if (change === 'other message') branch.push({ type: 'custom_message', customType: 'other' });
    if (change === 'wrong receipt') branch.at(-1).details = [randomUUID()];
    if (change === 'user input') branch.push({ type: 'message', message: { role: 'user' } });
    if (change === 'session switch') state.sessionId = randomUUID();
    if (change === 'lost lease') store.stopManager(token);
    if (change === 'journal error') ctx.sessionManager.getBranch = () => { throw new Error('unavailable'); };
    if (change !== 'missing usage') assistant(1);
    await settle();
    assert.deepEqual(costs(), [[task, event, null]]);
  });
}

test('Manager costs replace each settlement with the worker session total, including follow-ups', async t => {
  const { store, manager, worker, tick } = setup(t);
  const w = worker(1, { queueManager: true }), cost = () => store.workerCost(w.key.launch_id, manager);
  const usage = (total: number) => ({ cost: { total }, totalTokens: 42 });
  w.branch.push(
    { type: 'message', message: { role: 'assistant', usage: usage(0.25) } },
    { type: 'message', message: { role: 'toolResult', usage: usage(0.125) } },
    { type: 'message', message: { role: 'toolResult' } },
    { type: 'usage', usage: usage(0.0625) },
    { type: 'compaction', usage: usage(0.0625) },
    { type: 'custom', usage: usage(99) },
  );
  w.assistant('Which OS?');
  await w.settle();
  await w.settle();
  assert.equal(cost(), 0.5);
  assert.equal(store.workerCost(w.key.launch_id, 'other'), null);
  w.read();
  assert.ok(store.queue(1, manager, 'working', 'Linux'));
  await tick();
  assert.equal(cost(), null, 'never quote a previous total during a running follow-up');
  w.emit('agent_start');
  w.emit('message_end', { message: { role: 'user' } });
  w.branch.push({ type: 'message', message: { role: 'assistant', usage: usage(0.25) } });
  w.assistant('Done');
  await w.settle();
  store.finish(w.key, 'response', 'duplicate', 'working', 99);
  assert.equal(cost(), 0.75);
  w.local.stop('exited');
  assert.equal(cost(), 0.75);
  const replacement = worker(1, { queueManager: true });
  replacement.assistant('New run');
  await replacement.settle();
  assert.equal(store.workerCost(replacement.key.launch_id, manager), null);
});

test('losing a running follow-up clears the earlier total even after the worker closes', async t => {
  const { worker, store, manager, tick } = setup(t);
  const w = worker(1, { queueManager: true });
  w.branch.push({ type: 'message', message: { role: 'assistant', usage: { cost: { total: 0.25 } } } });
  w.assistant('First result');
  await w.settle();
  const response = () => store.response(1, manager, true)!;
  assert.equal(response().estimated_worker_cost_usd, 0.25);
  assert.ok(store.queue(1, manager, 'working', 'Check again'));
  await tick();
  w.emit('agent_start');
  assert.equal(response().status, 'running');
  w.local.stop('exited');
  const closed = response();
  assert.equal(closed.status, 'closed');
  assert.equal(closed.estimated_worker_cost_usd, null);
});

test('missing or invalid worker usage is not a zero or partial estimate', async t => {
  const { worker, store, manager } = setup(t);
  for (const [i, total] of [undefined, -1, NaN, Infinity, '0.25', 0].entries()) {
    const w = worker(i + 1, { queueManager: true });
    const entry = (value: unknown) => ({ type: 'message', message: { role: 'assistant', usage: { cost: { total: value }, totalTokens: 10 } } });
    if (total !== 0) w.branch.push(entry(1));
    w.branch.push(entry(total));
    w.assistant('Result');
    await w.settle();
    assert.equal(store.workerCost(w.key.launch_id, manager), total === 0 ? 0 : null);
  }
});

test('two executions: only settled text wakes the owning idle manager, once across restart', async t => {
  const { database, store, manager, open, worker, tick } = setup(t);
  const a = worker(1), b = worker(2), owner = open(manager), other = open(randomUUID());
  owner.state.idle = false;
  for (const m of [owner, other]) m.local.listen(database, m.ctx);
  assert.equal(store.bind({ ...a.key, worker_session: randomUUID() }, 1, 'assigned'), false);
  a.emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'draft' }, { type: 'toolCall' }] } });
  a.emit('message_end', { message: { role: 'toolResult', content: 'private output' } });
  a.assistant('retrying', 'error');
  a.emit('agent_start'); // Pi retry before final settlement
  a.assistant('One');
  b.assistant('Two');
  assert.deepEqual(a.read().events, []);
  await Promise.all([b.settle(), a.settle()]);
  await a.settle();
  store.finish(a.key, 'response', 'duplicate', 'working');
  await tick();
  assert.deepEqual(other.branch, []);
  assert.deepEqual(owner.branch, []);
  owner.local.stop();
  const resumed = open(manager), concurrent = open(manager);
  resumed.local.listen(database, resumed.ctx);
  concurrent.local.listen(database, concurrent.ctx);
  await tick();
  assert.deepEqual(concurrent.branch, []);
  concurrent.local.stop();
  assert.equal(resumed.branch.length, 1);
  assert.deepEqual(resumed.branch[0].options, { triggerTurn: true, deliverAs: 'followUp' });
  assert.doesNotMatch(resumed.branch[0].content, /One|Two|secret|draft|private output/);
  resumed.local.stop();
  const again = open(manager, resumed.branch);
  again.local.listen(database, again.ctx);
  await tick();
  assert.equal(again.branch.length, 1);
  assert.equal(store.response(1, other.state.sessionId), undefined);
  assert.equal(store.queue(1, manager, 'working', 'unread'), undefined);
  const first = a.read(), second = b.read();
  assert.deepEqual(first.events.map(e => e.text), ['One']);
  assert.deepEqual(second.events.map(e => e.text), ['Two']);
  assert.equal(first.worker_session, a.key.worker_session);
  assert.deepEqual(new Set(resumed.branch[0].details), new Set([first.events[0].event_id, second.events[0].event_id]));
  assert.equal(store.queue(1, other.state.sessionId, 'working', 'wrong manager'), undefined);
  assert.equal(store.queue(1, manager, 'working', '/review literal')!.reply_to, first.events[0].event_id);
  assert.equal(store.queue(1, manager, 'working', 'duplicate'), undefined);
  await tick(); await tick();
  assert.deepEqual(a.sent, [['/review literal', { deliverAs: 'followUp' }]]);
  assert.deepEqual(b.sent, []);
  a.emit('input', { text: '/review literal', source: 'extension' });
  a.emit('agent_start');
  a.emit('message_end', { message: { role: 'user' } });
  a.assistant('failed', 'error');
  await a.settle();
  await tick();
  assert.equal(again.branch.length, 2);
  assert.equal(a.read().events.at(-1)?.outcome, 'error');
});

test('a watcher reserves the idle worker until its follow-up response settles', async t => {
  const { worker } = setup(t);
  const w = worker(1);
  w.assistant('Initial report');
  await w.settle();
  assert.equal(w.local.beginWatcher(1, true), true);
  assert.equal(w.local.beginWatcher(1, true), false);
  assert.equal(w.read().status, 'running');
  w.emit('agent_start');
  w.assistant('Checked failure');
  await w.settle();
  const result = w.read();
  assert.equal(result.status, 'idle');
  assert.equal(result.events.at(-1)?.text, 'Checked failure');
});

test('a worker waiting for a background job settles only after its wake-up turn, and still closes on acceptance', async t => {
  const { database, dispatch, open, tick, jobs } = reviews(t);
  const w = await dispatch();
  let tab: ReturnType<typeof open> = w;
  const texts = () => w.read().events.map(e => e.text);
  const turn = async (text: string, stopReason = 'stop') => {
    tab.emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text }], stopReason } });
    await tab.emit('agent_settled', { aborted: false });
    await tick();
  };
  assert.ok(w.local.beginWatcher(1, true));
  w.emit('agent_start');
  jobs.busy = true;
  await turn('Waiting for the build');
  assert.equal(w.read().status, 'running');
  w.emit('agent_start'); // A first job woke Pi, another still runs.
  await turn('Provider failed', 'error');
  assert.deepEqual(texts(), ['Result']);
  assert.equal(w.read().status, 'running');

  w.local.stop('interrupted', true);
  tab = open(w.key.worker_session, w.branch);
  tab.local.restore(database, w.session, tab.ctx);
  tab.local.check();
  tab.local.listen(database, tab.ctx, undefined, w.session);
  jobs.busy = false; // pi-job has not started yet after the reload.
  await tick(); await tick();
  assert.equal(w.read().status, 'running');

  tab.emit('agent_start');
  await turn('Build passed');
  assert.deepEqual(texts(), ['Build passed']);
  assert.equal(w.read().status, 'idle');
  w.complete(); tab.local.check();
  w.accept(); tab.local.check();
  await tick(); await tick();
  assert.equal(tab.state.shutdowns, 1);
});

test('background work that ends without a wake-up releases the held turn; Escape never waits for it', async t => {
  const { worker, tick, jobs } = setup(t);
  const a = worker(1), b = worker(2), c = worker(3);
  c.assistant('Report');
  await c.settle();
  jobs.busy = true;
  a.assistant('Started it');
  await a.settle();
  b.assistant('Stopped', 'aborted');
  await b.settle(true);
  assert.equal(b.read().status, 'paused');
  c.emit('input', { text: 'private', source: 'interactive' }); // Manual takeover
  c.emit('agent_start');
  await c.settle();
  assert.equal(c.read().detached_busy, true);
  await c.local.observeSubmit(async () => {})('!true');
  assert.equal(c.read().detached_busy, true, 'a finished shell command does not end the job');
  jobs.busy = false;
  a.state.queued = true; // The wake-up is about to start.
  await tick();
  assert.deepEqual(a.read().events, []);
  a.state.queued = false;
  await tick();
  assert.deepEqual(a.read().events.map(e => e.text), ['Started it']);
  assert.ok(!c.read().detached_busy);
});

test('tree navigation keeps holding a private turn until its background work ends', async t => {
  const { database, dispatch, open, tick, jobs } = reviews(t);
  const w = await dispatch();
  w.read();
  jobs.busy = true;
  w.emit('input', { text: 'private', source: 'interactive' });
  w.emit('agent_start');
  await w.settle();
  w.local.stop();
  const tab = open(w.key.worker_session, w.branch);
  tab.local.listen(database, tab.ctx, undefined, w.session);
  await tick(); await tick();
  assert.equal(w.read().detached_busy, true);
  jobs.busy = false;
  await tick();
  assert.ok(!w.read().detached_busy);
});

test('reloading a held private turn still waits for its manual shell command', async t => {
  const { database, dispatch, open, tick, jobs } = reviews(t);
  const w = await dispatch();
  w.read();
  jobs.busy = true;
  w.emit('input', { text: 'private', source: 'interactive' });
  w.emit('agent_start');
  let finish!: () => void;
  const running = new Promise<void>(resolve => { finish = resolve; });
  const command = w.local.observeSubmit(() => running as never)('!make');
  await w.settle();
  w.local.stop('interrupted', true);
  jobs.busy = false;
  const tab = open(w.key.worker_session, w.branch);
  tab.local.listen(database, tab.ctx, undefined, w.session);
  await tick(); await tick();
  assert.equal(w.read().detached_busy, true);
  finish();
  await command;
  await tick();
  assert.ok(!w.read().detached_busy);
});

test('standalone dispatch protects watcher turns without creating a manager reply', async t => {
  const { worker, store } = setup(t);
  const w = worker(1, { standalone: true });
  const publish = () => store.publishReview(w.key.launch_id, () => 'published');
  assert.equal(publish(), undefined);
  w.assistant('Private standalone work');
  await w.settle();
  assert.equal(w.local.beginWatcher(1, true), true);
  w.emit('agent_start');
  assert.equal(publish(), undefined);
  w.assistant('Private follow-up');
  await w.settle();
  assert.equal(publish(), 'published');
  assert.deepEqual(store.response(1, '')!.events, []);
  assert.equal(w.local.beginWatcher(1, true), false);
  w.local.stop();
  assert.equal(w.local.beginWatcher(1, true), 'notify');
  assert.equal(w.local.beginWatcher(2, false), true);
});

test('standalone takeover invalidates PR publication without creating a manager inbox', async t => {
  const { worker, store } = setup(t);
  const w = worker(1, { standalone: true });
  w.assistant('private');
  await w.settle();
  w.emit('agent_start');
  const publish = () => store.publishReview(w.key.launch_id, () => 'published');
  assert.equal(publish(), undefined);
  await w.settle(true);
  assert.equal(publish(), undefined);
  w.emit('agent_start');
  w.assistant('private takeover');
  await w.settle();
  assert.equal(publish(), undefined);
  w.local.stop('exited');
  assert.equal(publish(), undefined);
  assert.deepEqual(store.notifications(''), []);
  const events = store.response(1, '')!.events;
  assert.deepEqual(events.map(e => e.outcome), ['interrupted', 'settled', 'exited']);
  assert.ok(events.every(e => e.text === ''));
});

test('standalone launches from older CLIs start without activity reservations', t => {
  const { open, database, store } = setup(t);
  const client = open('legacy-worker');
  client.local.bind(database, {} as PinoteSession, client.ctx, 1, 'assigned', 'legacy-launch');
  assert.equal(client.local.begin(), true);
  assert.equal(client.local.beginWatcher(1, true), 'notify');
  assert.equal(store.inspect('legacy-launch', ''), undefined);
});

test('a worker can receive its own dispatch notices, including after manual takeover', async t => {
  const { store, worker, database, tick } = setup(t);
  const w = worker(1);
  w.local.listen(database, w.ctx);
  function respond(task: number) {
    const key = { launch_id: randomUUID(), worker_session: randomUUID() };
    store.reserve(key.launch_id, task, 'assigned', w.state.sessionId);
    assert.ok(store.bind(key, task, 'assigned'));
    store.finish(key, 'response', 'nested', 'working');
  }
  respond(2);
  await tick();
  assert.deepEqual(w.branch, []);
  w.assistant('First result');
  await w.settle();
  await tick();
  assert.equal(w.branch.length, 1);
  // An idle triggerTurn custom message starts a new low-level Pi run.
  w.emit('agent_start');
  assert.equal(w.read().status, 'running');
  w.assistant('Processed nested result');
  await w.settle();
  const processed = w.read();
  assert.equal(processed.status, 'idle');
  assert.equal(processed.events.at(-1)?.text, 'Processed nested result');
  assert.ok(store.queue(1, processed.manager_session, 'working', 'parent reply'));
  w.emit('input', { source: 'interactive', text: 'manual takeover' });
  respond(3);
  await tick();
  assert.equal(w.branch.length, 2);
  assert.equal(w.read().status, 'closed');
  w.local.stop();
  respond(4);
  await tick();
  assert.equal(w.branch.length, 2);
});

test('manual takeover, task or session changes fence even queued replies', async t => {
  const { store, manager, worker, tick } = setup(t);
  let id = 0;
  for (const change of ['input', 'selection', 'revision', 'draft', 'session']) {
    const w = worker(++id);
    w.assistant('Question');
    await w.settle();
    w.read();
    assert.equal(store.queue(id, manager, 'stale', 'old'), undefined);
    assert.ok(store.queue(id, manager, 'working', 'pending'));
    if (change === 'input') w.emit('input', { source: 'interactive', text: 'mine now' });
    if (change === 'selection') w.state.task = id + 1;
    if (change === 'revision') w.state.revision = 'edited';
    if (change === 'draft') w.state.draft = 'editing';
    if (change === 'session') w.state.sessionId = randomUUID();
    await tick();
    w.emit('agent_start');
    w.assistant('private');
    await w.settle();
    assert.deepEqual(w.sent, []);
    assert.equal(w.read().status, 'closed');
    const events = w.read().events;
    assert.equal(events.find(e => e.outcome === 'interrupted')?.text, '');
    assert.equal(events.some(e => e.text === 'private'), false);
    assert.equal(events.some(e => e.outcome === 'settled'), !['selection', 'session'].includes(change));
    assert.equal(store.queue(id, manager, 'working', 'late'), undefined);
  }
});

test('interruption and exit are distinct from a response; shutdown keeps unread results', async t => {
  const { worker } = setup(t);
  const w = worker(1);
  w.assistant('partial');
  await w.settle(true);
  assert.equal(w.read().events[0].outcome, 'interrupted');
  assert.equal(w.read().status, 'paused');
  const other = worker(2);
  other.assistant('done');
  await other.settle();
  other.local.stop('exited');
  other.local.stop('exited');
  assert.deepEqual(other.read().events.map(e => [e.outcome, e.text]), [['response', 'done'], ['exited', '']]);
});

test('Escape pauses nested work through reloads; only an explicit continuation unlocks queued notices', async t => {
  const { dispatch, database, store, notes, manager, tick, open } = reviews(t);
  const w = await dispatch();
  const { launch_id: launch, worker_session: session } = w.key;
  const first = w.read().events[0];
  const child = (id: number) => {
    const key = { launch_id: randomUUID(), worker_session: randomUUID() };
    store.reserve(key.launch_id, id, 'assigned', session);
    assert.ok(store.bind(key, id, 'assigned'));
    store.finish(key, 'response', 'child', 'done');
  };
  child(21);
  await tick();
  w.emit('agent_start');
  w.assistant('partial', 'aborted');
  await w.settle(true);
  const paused = w.read();
  assert.equal(paused.status, 'paused');
  assert.deepEqual(paused.events.map(e => e.outcome), ['response', 'interrupted']);
  assert.equal(store.inspect(launch, manager)?.worker_state, 'paused');
  assert.equal(w.local.beginWatcher(1, true), false);
  child(22);
  let tab = w as ReturnType<typeof open>;
  function reload() {
    tab.local.stop('interrupted', true);
    tab = open(session, w.branch);
    tab.local.restore(database, w.session, tab.ctx);
    tab.local.check();
    tab.local.listen(database, tab.ctx, undefined, w.session);
  }
  reload(); await tick();
  reload(); await tick();
  assert.equal(notes.managerCounts().occupied, 1);
  assert.equal(tab.branch.filter(e => e.customType === 'pinote-response').length, 1);
  assert.equal(store.notifications(session).length, 1);
  assert.deepEqual(tab.sent, []);
  assert.deepEqual(w.read().events, paused.events);
  const event = paused.events.at(-1)!.event_id;
  const send = (reply = event) => store.queue(1, manager, w.rev(), 'continue', { launch, event: reply });
  assert.equal(send(first.event_id), undefined);
  assert.ok(send());
  assert.equal(send(), undefined);
  w.state.revision = w.rev();
  reload();
  tab.state.idle = false;
  await tick();
  assert.equal(w.read().status, 'queued');
  tab.state.idle = true;
  await tick(); await tick();
  assert.deepEqual(tab.sent, [['continue', { deliverAs: 'followUp' }]]);
  tab.emit('input', { source: 'extension', text: 'continue' });
  tab.emit('agent_start');
  tab.emit('message_end', { message: { role: 'user' } });
  tab.emit('agent_start'); // automatic retry before final settlement
  tab.emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' } });
  await tab.emit('agent_settled', {});
  await tab.emit('agent_settled', {});
  assert.equal(store.notifications(manager).length, 1);
  assert.deepEqual(w.read().events.map(e => e.text), ['done']);
  assert.equal(send(), undefined);
  await tick(); await tick();
  assert.equal(tab.branch.filter(e => e.customType === 'pinote-response').length, 2);
  assert.equal(w.read().status, 'running');
});

test('a parked worker reloads through review and queued changes, then verifies final acceptance after the feedback turn', async t => {
  const { database, dispatch, notes, store, manager, open, tick } = reviews(t);
  const verified: string[] = [];
  const w = await dispatch(async () => { verified.push('Kitty'); return true; });
  const { launch_id: launch, worker_session: session } = w.key;
  const first = w.read().events[0].event_id, task = Number(w.id);
  const child = { launch_id: randomUUID(), worker_session: randomUUID() };
  let tab: ReturnType<typeof open> = w;
  function reload() {
    tab.local.stop('interrupted', true);
    tab = open(session, w.branch);
    tab.local.restore(database, w.session, tab.ctx);
    tab.local.check();
    tab.local.listen(database, tab.ctx, undefined, w.session);
  }

  w.complete();
  assert.equal(notes.get(w.id).worker_launch_id, launch);
  assert.equal(w.read().status, 'review');
  store.reserve(child.launch_id, task + 1, 'assigned', session);
  assert.ok(store.bind(child, task + 1, 'assigned'));
  store.finish(child, 'response', 'Child result', 'settled');
  reload(); await tick();
  assert.equal(tab.local.beginWatcher(task, true), false);
  assert.deepEqual(tab.branch.filter(e => e.customType === 'pinote-response'), []);

  const feedback = 'Check Linux again.\n\nKeep the exact preview steps.';
  w.syncTask(notes.agentAction(w.id, 'changes', w.rev(), feedback));
  assert.equal(notes.get(w.id).review_launch_id, undefined);
  assert.equal(notes.get(w.id).worker_launch_id, launch);
  await tick(); // The original review row is gone, before any feedback turn starts.
  reload(); await tick();
  assert.equal(tab.local.beginWatcher(task, true), false);
  assert.deepEqual(tab.sent, []);
  assert.deepEqual(verified, []);
  assert.deepEqual(tab.branch.filter(e => e.customType === 'pinote-response'), []);
  store.response(task + 1, session); // Review the child result; keep it out of the feedback turn.

  const replyRevision = notes.replyRevision(launch);
  assert.ok(store.queue(task, manager, w.rev(), feedback, { launch, event: first, replyRevision, feedback,
    resume: worker => notes.agentAction(w.id, 'resume', w.rev(), undefined, { manager, launchId: launch, worker, inbox: store }).updated_at }));
  await tick(); // Pi can still observe the older assigned view while the inbox is already queued.
  assert.equal(w.read().status, 'queued');
  assert.deepEqual(tab.sent, []);
  w.syncTask();
  await tick(); await tick();
  assert.deepEqual(tab.sent, [[feedback, { deliverAs: 'followUp' }]]);
  tab.emit('input', { text: feedback, source: 'extension' });
  tab.emit('agent_start');
  tab.emit('message_end', { message: { role: 'user' } });
  await tab.emit('agent_settled', { aborted: true });
  const paused = w.read();
  assert.equal(paused.status, 'paused');
  reload(); await tick();
  assert.deepEqual(tab.sent, []);
  assert.equal(tab.local.beginWatcher(task, true), false);
  assert.equal(w.read().status, 'paused');
  const continuation = 'Continue the correction';
  assert.ok(store.queue(task, manager, w.rev(), continuation, { launch, event: paused.events.at(-1)!.event_id }));
  await tick(); await tick();
  assert.deepEqual(tab.sent, [[continuation, { deliverAs: 'followUp' }]]);
  tab.emit('input', { text: continuation, source: 'extension' });
  tab.emit('agent_start');
  tab.emit('message_end', { message: { role: 'user' } });
  tab.emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'Revised result' }], stopReason: 'stop' } });
  await tab.emit('agent_settled', {});
  assert.equal(w.read().status, 'idle');
  assert.equal(w.read().events.at(-1)?.text, 'Revised result');

  w.complete();
  reload(); await tick();
  assert.equal(tab.state.shutdowns, 0);
  w.accept();
  await tick(); await tick();
  assert.deepEqual(verified, ['Kitty']);
  assert.equal(tab.state.shutdowns, 1);
  tab.local.stop('exited');
  assert.equal(w.read().status, 'closed');
  assert.deepEqual(w.read().events.map(e => e.outcome), ['interrupted', 'response']);
});

test('unconfirmed replies pause once on timeout or reload, without replaying the claim', async t => {
  const { dispatch, database, store, notes, manager, tick, open } = reviews(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const reason of ['timeout', 'reload']) {
    const w = await dispatch();
    const id = Number(w.id), { launch_id: launch, worker_session: session } = w.key;
    const previous = w.read().events[0].event_id;
    assert.ok(store.queue(id, manager, 'working', 'once'));
    await tick();
    assert.equal(w.sent.length, 1);
    assert.equal(w.read().status, 'running');
    if (reason === 'timeout') {
      now += 31_000;
      await tick();
      assert.equal(w.read().status, 'paused');
    }
    w.local.stop('interrupted', true);
    const tab = open(session);
    tab.local.restore(database, w.session, tab.ctx);
    await tick(); await tick();
    assert.deepEqual(tab.sent, []);
    const paused = w.read();
    assert.equal(paused.status, 'paused');
    assert.deepEqual(paused.events.map(e => e.outcome), ['response', 'interrupted']);
    assert.equal(notes.managerCounts().occupied, id);
    assert.equal(store.queue(id, manager, 'working', 'repeat', { launch, event: previous }), undefined);
    assert.ok(store.queue(id, manager, 'working', 'new instruction', { launch, event: paused.events.at(-1)!.event_id }));
    await tick(); await tick();
    assert.deepEqual(tab.sent, [['new instruction', { deliverAs: 'followUp' }]]);
  }
});

test('a temporary view outage retains settlement, then reconnects the same launch through reload', async t => {
  const { dispatch, database, store, notes, manager, tick, open } = reviews(t);
  const w = await dispatch();
  w.read();
  assert.ok(w.local.beginWatcher(1, true));
  w.emit('agent_start');
  w.state.disconnected = true;
  w.local.check();
  w.assistant('durable result');
  await w.settle();
  w.local.stop('interrupted', true);
  const tab = open(w.key.worker_session);
  tab.local.restore(database, w.session, tab.ctx);
  tab.local.listen(database, tab.ctx, undefined, w.session);
  await tick();
  assert.equal(notes.managerCounts().occupied, 1);
  assert.deepEqual(store.notifications(manager), []);
  w.state.disconnected = false;
  await tick(); await tick();
  assert.deepEqual(store.notifications(manager).map(e => e.outcome), ['response']);
  assert.deepEqual(w.read().events.map(e => e.text), ['durable result']);
  assert.equal(w.read().status, 'idle');
  w.complete();
  w.accept();
  await tick(); await tick();
  assert.equal(tab.state.shutdowns, 1);
});

test('reload never restores delivery after takeover, detach, replacement or an ownership mismatch', async t => {
  const { dispatch, database, store, notes, manager, tick, open } = reviews(t);
  notes.executions(8);
  for (const change of ['input', 'detach', 'manager', 'worker', 'replacement', 'session', 'leaf', 'retire']) {
    const w = await dispatch();
    const id = Number(w.id), { launch_id: launch, worker_session: session } = w.key;
    w.read();
    assert.ok(store.queue(id, manager, 'working', 'do not deliver'));
    if (change === 'input') w.emit('input', { source: 'interactive', text: 'private' });
    w.local.stop('interrupted', change !== 'detach');
    if (change === 'manager') notes.connection.prepare('UPDATE agent_dispatches SET manager_session=? WHERE note_id=?').run(randomUUID(), id);
    if (change === 'worker') notes.connection.prepare('UPDATE agent_dispatches SET pi_session_id=? WHERE note_id=?').run(randomUUID(), id);
    if (change === 'replacement') store.reserve(randomUUID(), id, 'assigned', manager);
    if (change === 'retire') store.retire(launch);
    const tab = open(change === 'session' ? randomUUID() : session);
    if (change === 'leaf') tab.state.leaf = 'another-branch';
    tab.local.restore(database, w.session, tab.ctx);
    tab.local.listen(database, tab.ctx, undefined, w.session);
    await tick();
    tab.emit('agent_start');
    tab.emit('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'private' }], stopReason: 'stop' } });
    await tab.emit('agent_settled', {});
    assert.deepEqual(tab.sent, [], change);
    assert.ok(!w.read().events.some(e => e.text === 'private'), change);
    tab.local.stop('exited');
  }
});

test('status changes do not discard final text; clearing a selection does not share the next turn', async t => {
  const { worker } = setup(t);
  for (const [i, status] of ['needs_input', 'complete', 'working'].entries()) {
    const w = worker(i + 1);
    w.state.status = status;
    if (status !== 'needs_input') w.state.task = null;
    w.local.check();
    w.assistant('Final text');
    await w.settle();
    const result = w.read();
    assert.equal(result.status, status === 'needs_input' ? 'idle' : 'closed');
    assert.deepEqual(result.events.map(e => [e.outcome, e.text]),
      status === 'working' ? [['interrupted', '']] : [['response', 'Final text']]);
  }
});

test('never-attached and preempted launches wake the manager without retrying', async t => {
  const { worker, store, manager, open, database, tick } = setup(t);
  const launch = randomUUID(), m = open(manager), now = Date.now();
  t.mock.method(Date, 'now', () => now - 121_000);
  store.reserve(launch, 1, 'assigned', manager);
  t.mock.restoreAll();
  const busy = worker(2, { startupBusy: true });
  m.local.listen(database, m.ctx);
  await tick(); await tick();
  assert.equal(m.branch.length, 1);
  assert.equal(store.bind({ launch_id: launch, worker_session: 'late' }, 1, 'assigned'), false);
  const missed = store.response(1, manager)!;
  assert.equal(missed.status, 'closed');
  assert.deepEqual(missed.events.map(e => [e.outcome, e.worker_session]), [['error', null]]);
  assert.equal(busy.read().events[0].outcome, 'interrupted');
});

for (const reason of ['aborted', 'error']) test(`takeover after a first ${reason} turn invalidates usage without a report`, async t => {
  const { dispatch, database, notes, store, manager, tick } = reviews(t);
  const w = await dispatch(undefined, undefined, reason);
  const preview = () => LocalStore.desktopCosts(notes.connection, database, false)?.workerCosts?.[String(w.id)];
  assert.equal(preview(), 0.125);
  const lock = new DatabaseSync(database + '.local.db');
  t.after(() => lock.close());
  if (reason === 'error') lock.exec('BEGIN IMMEDIATE');
  w.emit('input', { source: 'interactive', text: 'Take over' });
  await w.emit('agent_start');
  assert.equal(preview(), null);
  await w.settle();
  if (reason === 'error') lock.exec('ROLLBACK');
  await tick();
  assert.equal(store.pendingActivity(w.key.launch_id), false);
  assert.equal(preview(), null);
  const result = store.response(Number(w.id), manager, true)!;
  assert.equal(result.estimated_worker_cost_usd, null);
  assert.ok(!result.events.some(e => e.outcome === 'settled' || e.outcome === 'response'));
});

test('manual conflict resolution after a report wakes only the resumed owner on settlement without sharing the turn', async t => {
  const { dispatch, notes, database, store, manager, open, tick } = reviews(t);
  const w = await dispatch(), owner = open(manager), other = open(randomUUID());
  owner.local.listen(database, owner.ctx, store.startManager().token);
  other.local.listen(database, other.ctx);
  const delivery = w.read().events[0];
  const preview = () => LocalStore.desktopCosts(notes.connection, database, false)?.workerCosts?.[String(w.id)];
  assert.equal(preview(), 0.125);
  w.emit('input', { source: 'interactive', text: 'Resolve conflicts' });
  w.emit('agent_start');
  assert.equal(preview(), null);
  await tick();
  assert.match(owner.branch[0].content, /"outcome":"interrupted"/);
  assert.equal(w.read().detached_busy, true);
  assert.equal(notes.managerCounts().occupied, 1);
  assert.equal(store.queue(Number(w.id), manager, w.rev(), 'private'), undefined);
  owner.local.stop();
  w.assistant('Private patch and private user text');
  await w.settle();
  await w.settle();
  const resumed = open(manager, owner.branch);
  resumed.local.listen(database, resumed.ctx, store.startManager(manager).token);
  await tick(); await tick();
  assert.equal(resumed.branch.length, 2);
  assert.equal(preview(), null);
  assert.equal(store.workerCost(w.key.launch_id, manager), null);
  assert.match(resumed.branch[1].content, /"outcome":"settled"/);
  assert.deepEqual(other.branch, []);
  assert.deepEqual(w.read().events.map(e => [e.outcome, e.text]), [
    ['response', delivery.text], ['interrupted', ''], ['settled', '']]);
  assert.equal(notes.get(w.id).agent_status, 'working');
  assert.equal(notes.managerCounts().occupied, 1);
  w.emit('agent_start');
  assert.equal(w.read().detached_busy, true);
  await w.settle(true);
  assert.equal(w.read().events.at(-1)?.outcome, 'interrupted');
  assert.equal(w.state.shutdowns, 0);
  assert.deepEqual(w.sent, []);
});

test('detached settlement waits for reconnect and deferred watcher turns; manual shell work invalidates it', async t => {
  const { dispatch } = reviews(t);
  const w = await dispatch();
  w.emit('input', { source: 'interactive', text: 'mine now' });
  w.emit('agent_start');
  w.state.disconnected = true;
  await w.settle();
  assert.equal(w.read().detached_busy, true);
  w.state.disconnected = false;
  w.local.check();
  assert.equal(w.read().events.at(-1)?.outcome, 'settled');
  w.emit('user_bash');
  assert.equal(w.read().detached_busy, true);
  w.branch.push({ type: 'message', message: { role: 'bashExecution' } });
  w.emit('agent_start');
  await w.emit('agent_settled', { aborted: false }, () => {
    assert.equal(w.read().detached_busy, true);
    w.local.busy(); // The watcher reserves a follow-up before Pi starts it.
  });
  assert.equal(w.read().detached_busy, true);
  w.emit('agent_start');
  await w.settle();
  assert.equal(w.read().detached_busy, undefined);
  w.emit('agent_start');
  w.state.disconnected = true;
  await w.settle();
  w.state.task = 77;
  w.state.disconnected = false;
  w.local.check();
  assert.equal(w.read().detached_busy, true, 'another task cannot settle the disconnected work');
});

test('shell-only and overlapping manual commands wait for the private result journal', { timeout: 5000 }, async t => {
  const { database, dispatch, tick } = reviews(t);
  const w = await dispatch();
  const lock = new DatabaseSync(database + '.local.db');
  t.after(() => lock.close());
  const journal = database + '.jsonl';
  writeFileSync(journal, '');
  w.ctx.sessionManager.getSessionFile = () => journal;
  for (const concurrent of [false, true]) {
    if (concurrent) {
      w.state.idle = false;
      w.emit('agent_start');
    }
    if (!concurrent) lock.exec('BEGIN IMMEDIATE');
    w.emit('user_bash');
    if (!concurrent) {
      lock.exec('ROLLBACK');
      await tick(); // A busy retry must not discard shell-only settlement.
    }
    if (concurrent) {
      w.state.idle = true;
      await w.settle();
    }
    assert.equal(w.read().detached_busy, true);
    const journalSeen = new Promise<void>(resolve => {
      w.ctx.sessionManager.getEntries = () => { resolve(); return w.branch; };
    });
    w.branch.push({ type: 'message', message: { role: 'bashExecution', output: 'private' } });
    writeFileSync(journal, 'result\\n', { flag: 'a' });
    // The production watcher is deliberately unref'ed. Keep the test alive
    // until its notification (and fail promptly if no notification arrives).
    const timer = new AbortController();
    try {
      await Promise.race([journalSeen, delay(2000, undefined, { signal: timer.signal }).then(() => assert.fail('No journal change'))]);
    } finally { timer.abort(); }
    const event = w.read().events.at(-1)!;
    assert.deepEqual([event.outcome, event.text], ['settled', '']);
  }
});

test('an earlier shell handler cannot bypass takeover, including during manual compaction', async t => {
  const { dispatch } = reviews(t);
  const w = await dispatch();
  w.emit('agent_start');
  await w.settle();
  for (const shellFirst of [true, false]) {
    let finishCompact!: () => void, finishShell!: () => void;
    const compact = new Promise<void>(resolve => { finishCompact = resolve; });
    const shell = new Promise<void>(resolve => { finishShell = resolve; });
    const submit = w.local.observeSubmit(async text => {
      if (text === '/compact') {
        w.state.idle = false;
        await compact;
        w.state.idle = true;
      } else {
        // An earlier extension supplied operations. Pi never calls our user_bash.
        assert.equal(w.read().detached_busy, true);
        await shell;
        w.branch.push({ type: 'message', message: { role: 'bashExecution', output: 'private' } });
      }
    });
    const previous = w.read().events.at(-1)?.event_id;
    const compacted = submit('/compact'), executed = submit('!!private');
    if (shellFirst) { finishShell(); await executed; }
    else { finishCompact(); await compacted; }
    assert.equal(w.read().detached_busy, true);
    assert.equal(w.read().events.at(-1)?.event_id, previous);
    finishCompact(); finishShell();
    await Promise.all([compacted, executed]);
    const result = w.read();
    assert.notEqual(result.events.at(-1)?.event_id, previous);
    assert.deepEqual([result.events.at(-1)?.outcome, result.events.at(-1)?.text], ['settled', '']);
  }
});

test('cancelled or unlaunched private shells interrupt without blocking later turns', async t => {
  const { dispatch } = reviews(t);
  const w = await dispatch();
  const submit = w.local.observeSubmit(async text => {
    await w.emit('user_bash');
    if (text !== '!missing') w.branch.push({ type: 'message',
      message: { role: 'bashExecution', cancelled: text === '!cancel', output: 'private' } });
  });
  for (const command of ['!cancel', '!missing']) {
    await submit(command);
    const last = w.read().events.at(-1)!;
    assert.deepEqual([last.outcome, last.text], ['interrupted', '']);
    await w.emit('agent_start');
    await w.settle();
    assert.equal(w.read().events.at(-1)?.outcome, 'settled');
  }
  await submit('!missing');
  await submit('!success');
  assert.equal(w.read().events.at(-1)?.outcome, 'settled');
});

test('tree navigation and reload keep an outstanding shell result guard', async t => {
  const { database, dispatch, open } = reviews(t);
  const w = await dispatch();
  w.emit('user_bash');
  w.local.stop('interrupted', true);
  const reload = open(w.key.worker_session, w.branch);
  reload.local.listen(database, reload.ctx, undefined, w.session);
  reload.emit('agent_start');
  await reload.emit('agent_settled', { aborted: false });
  assert.equal(w.read().detached_busy, true, 'model settlement cannot release the unfinished shell');
  reload.local.stop();
  w.branch.push({ type: 'message', message: { role: 'bashExecution', output: 'private' } });
  const tree = open(w.key.worker_session, w.branch);
  tree.local.listen(database, tree.ctx, undefined, w.session);
  const result = w.read();
  assert.deepEqual(result.events.map(e => e.outcome), ['response', 'interrupted', 'settled']);
  assert.equal(result.events.at(-1)?.text, '');
  assert.equal(result.detached_busy, undefined);
});

test('a contended inbox fences old settlements and retries only the latest private activity', async t => {
  const { database, dispatch, store, manager, tick } = reviews(t);
  const w = await dispatch();
  const lock = new DatabaseSync(database + '.local.db');
  t.after(() => lock.close());
  const inspect = () => store.inspect(w.key.launch_id, manager)!;
  w.emit('input', { source: 'interactive', text: 'take over' });
  w.emit('agent_start');
  await w.settle();
  const first = w.read().events.at(-1)!;
  assert.equal(first.outcome, 'settled');
  lock.exec('BEGIN IMMEDIATE');
  w.emit('agent_start');
  lock.exec('ROLLBACK');
  // Manager inspection inside the completion transaction must fail closed
  // even before the worker has had a chance to retry the busy write.
  store.settle(w.key.launch_id, false, () => {
    assert.equal(inspect().worker_state, 'detached');
    return { waiting_for_prs: false };
  });
  assert.equal(w.read().detached_busy, true);
  await tick();
  lock.exec('BEGIN IMMEDIATE');
  await w.settle();
  lock.exec('ROLLBACK');
  assert.equal(inspect().worker_state, 'detached');
  assert.deepEqual(store.notifications(manager), []);
  await tick(); await tick();
  assert.deepEqual(store.notifications(manager).map(n => n.outcome), ['settled']);
  assert.notEqual(w.read().events.at(-1)!.event_id, first.event_id);
  // A complete turn fits inside the lock, but a later turn supersedes
  // its pending settlement before the retry. Only the last one can wake.
  lock.exec('BEGIN IMMEDIATE');
  w.emit('agent_start');
  await w.settle();
  w.emit('agent_start');
  lock.exec('ROLLBACK');
  await tick();
  assert.equal(inspect().worker_state, 'detached');
  assert.deepEqual(store.notifications(manager), []);
  await w.settle();
  assert.deepEqual(store.notifications(manager).map(n => n.outcome), ['settled']);
});

for (const quit of [true, false]) test(`deferred settlement survives ${quit ? 'quit' : 'another dispatcher reaping'} before retry`, async t => {
  const { database, dispatch, store, notes, manager } = reviews(t);
  const w = await dispatch();
  w.read();
  w.emit('input', { source: 'interactive', text: 'private' });
  w.emit('agent_start');
  const db = new DatabaseSync(database + '.local.db');
  t.after(() => db.close());
  db.exec('BEGIN IMMEDIATE');
  await w.settle();
  db.exec('ROLLBACK');
  assert.equal(store.deferred(w.key), 'settled');
  assert.equal(notes.managerCounts().occupied, 1);
  if (quit) w.local.stop('exited');
  else db.exec('UPDATE executions SET pid=2147483647');
  const other = LocalStore.open(database)!;
  t.after(() => other.close());
  other.reap('another');
  other.reap('');
  assert.deepEqual(other.notifications('another'), []);
  assert.equal(notes.managerCounts().occupied, 0);
  assert.equal(store.pendingActivity(w.key.launch_id), false);
  assert.deepEqual(store.notifications(manager).map(e => e.outcome), ['interrupted', 'settled', 'exited']);
  assert.equal(notes.get(w.id).agent_status, 'working');
});

test('activity survives simultaneous inbox and report gate contention', async t => {
  const { database, dispatch, tick, store, manager } = reviews(t);
  const w = await dispatch();
  const inbox = new DatabaseSync(database + '.local.db');
  const gate = new DatabaseSync(database + '.local.db.activity.lock');
  t.after(() => { gate.close(); inbox.close(); });
  w.emit('input', { source: 'interactive', text: 'manual' });
  await w.emit('agent_start');
  await w.settle();
  assert.equal(w.read().events.at(-1)?.outcome, 'settled');

  inbox.exec('BEGIN IMMEDIATE');
  gate.exec('BEGIN EXCLUSIVE');
  let started = false;
  const start = w.emit('agent_start').then(() => { started = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started, false, 'work cannot start in the middle of the report COMMIT');
  assert.ok(store.pendingActivity(w.key.launch_id), 'prior settlement revoked immediately');
  gate.exec('ROLLBACK');
  await tick();
  await start;
  gate.exec('BEGIN EXCLUSIVE');
  await w.settle();
  assert.equal(store.deferred(w.key), 'settled');
  gate.exec('ROLLBACK');
  inbox.exec('ROLLBACK');
  await tick(); await tick();
  assert.deepEqual(store.notifications(manager).map(e => e.outcome), ['settled']);
  assert.equal(store.pendingActivity(w.key.launch_id), false);
});

test('takeover during inbox contention fences delivery and carries settlement across reload and reconnect', async t => {
  const { database, store, manager, dispatch, open } = reviews(t);
  const w = await dispatch();
  const lock = new DatabaseSync(database + '.local.db');
  t.after(() => lock.close());
  w.read();
  lock.exec('BEGIN IMMEDIATE');
  w.emit('input', { source: 'interactive', text: 'manual' });
  lock.exec('ROLLBACK');
  assert.equal(store.inspect(w.key.launch_id, manager)?.worker_state, 'detached');
  assert.equal(store.workerCost(w.key.launch_id, manager), null, 'pending takeover fences the old total');
  assert.equal(store.queue(Number(w.id), manager, 'working', 'stale'), undefined);
  lock.exec('BEGIN IMMEDIATE');
  w.emit('agent_start');
  await w.settle();
  w.local.stop('interrupted', true);
  lock.exec('ROLLBACK');
  const reload = open(w.key.worker_session);
  reload.local.listen(database, reload.ctx, undefined, w.session);
  assert.deepEqual(w.read().events.map(e => e.outcome), ['response', 'interrupted', 'settled']);
  reload.emit('agent_start');
  w.state.disconnected = true;
  await reload.emit('agent_settled', { aborted: false });
  reload.local.stop('interrupted', true);
  const tree = open(w.key.worker_session);
  tree.local.listen(database, tree.ctx, undefined, w.session);
  assert.equal(w.read().detached_busy, true);
  w.state.disconnected = false;
  tree.local.check();
  assert.deepEqual(store.notifications(manager).map(e => e.outcome), ['settled']);
});

test('reload restores only lifecycle events; graceful quit records exit before PID reaping', async t => {
  const { dispatch, notes, database, store, manager, open } = reviews(t);
  const w = await dispatch();
  w.read();
  w.emit('input', { source: 'interactive', text: 'mine now' });
  w.local.stop('interrupted', true);
  const reloaded = open(w.key.worker_session);
  reloaded.local.listen(database, reloaded.ctx, undefined, w.session);
  reloaded.emit('agent_start');
  assert.equal(w.read().detached_busy, true);
  await reloaded.emit('agent_settled', { aborted: false });
  assert.equal(w.read().events.at(-1)?.outcome, 'settled');
  assert.deepEqual(reloaded.sent, []);
  assert.equal(notes.managerCounts().occupied, 1);
  reloaded.local.stop('exited');
  reloaded.local.stop('exited');
  assert.deepEqual(store.notifications(manager).map(n => n.outcome), ['exited']);
  assert.equal(notes.managerCounts().occupied, 0);
  assert.equal(notes.get(w.id).agent_status, 'working');
});

test('dead disconnected Pi releases exactly its own slot, retaining delivery and reservation across Manager restart', async t => {
  const { database, store, manager, open, tick } = setup(t);
  const notes = new Store(database);
  t.after(() => notes.close());
  notes.executions(1);
  const id = notes.add('delivery', { assign: true }), next = notes.add('next', { assign: true });
  const launch = randomUUID(), worker = randomUUID(), rev = () => notes.get(id).updated_at;
  notes.reserveDispatch(id, rev(), launch, manager);
  store.reserve(launch, Number(id), rev(), manager, true);
  const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    import { LocalStore } from '${new URL('../extension/local-store.ts', import.meta.url)}';
    const db = LocalStore.open(process.argv[1]);
    const key = { launch_id: process.argv[2], worker_session: process.argv[3] };
    if (!db.bind(key, 1, process.argv[4])) process.exit(1);
    db.finish(key, 'response', 'Opened PR', 'working');
    db.finish(key, 'interrupted');
    process.stdout.write('ready');
    process.stdin.resume();
  `, database, launch, worker, rev()]);
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  assert.ok(await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => false)]));
  notes.agentAction(id, 'work', rev(), undefined, { piSessionId: worker, launchId: launch, boundManager: manager });
  const owner = open(manager);
  owner.local.listen(database, owner.ctx, store.startManager().token);
  await tick(); await tick();
  assert.equal(owner.branch.length, 1);
  assert.match(owner.branch[0].content, /interrupted/);
  assert.doesNotMatch(owner.branch[0].content, /exited|assigned"/);
  assert.equal(notes.managerCounts().occupied, 1);
  assert.throws(() => notes.reserveDispatch(next, notes.get(next).updated_at, randomUUID(), manager), /limit/);
  store.response(Number(id), manager);
  owner.local.stop();
  const exit = once(child, 'exit');
  child.kill('SIGKILL');
  await exit;
  const resumed = open(manager, owner.branch);
  resumed.local.listen(database, resumed.ctx, store.startManager(manager).token);
  await tick(); await tick();
  assert.equal(resumed.branch.length, 2);
  assert.match(resumed.branch[1].content, /"outcome":"exited"/);
  assert.match(resumed.branch[1].content, /"outcome":"assigned"/);
  store.reap(manager);
  assert.equal(notes.executions().occupied, 0n);
  assert.equal(notes.get(id).agent_status, 'working');
  assert.throws(() => notes.reserveDispatch(id, rev(), randomUUID(), manager), /assigned/);
  const read = () => store.response(Number(id), manager)!.events;
  assert.deepEqual(read().map(e => e.outcome), ['response', 'interrupted', 'exited']);
  assert.equal(read()[0].text, 'Opened PR');
  notes.reserveDispatch(next, notes.get(next).updated_at, randomUUID(), manager);
  assert.equal(notes.managerCounts().occupied, 1);
  notes.agentAction(id, 'requeue', rev());
  assert.throws(() => notes.reserveDispatch(id, rev(), randomUUID(), manager), /limit/);
  notes.agentAction(next, 'unassign', notes.get(next).updated_at);
  notes.reserveDispatch(id, rev(), randomUUID(), manager);
  store.finish({ launch_id: launch, worker_session: worker }, 'exited');
  assert.equal(notes.managerCounts().occupied, 1);
  assert.deepEqual(store.notifications(manager), []);
});

test('a reused PID cannot restore a detached worker or conceal its exit from a restarted Manager', async t => {
  const { database, dispatch, store, manager, notes } = reviews(t);
  const w = await dispatch();
  w.local.stop();
  const resumed = LocalStore.open(database)!;
  const db = new DatabaseSync(database + '.local.db');
  t.after(() => { resumed.close(); db.close(); });
  resumed.reap(manager);
  assert.equal(notes.managerCounts().occupied, 1);
  assert.ok(resumed.disconnected(w.key.worker_session));
  // Model a different incarnation at the same (still signalable) PID.
  assert.equal(db.prepare('UPDATE worker_processes SET identity=? WHERE launch_id=?')
    .run('previous boot', w.key.launch_id).changes, 1);
  assert.equal(resumed.disconnected(w.key.worker_session), undefined);
  resumed.reap(manager);
  store.reap(manager);
  assert.deepEqual(w.read().events.map(e => e.outcome), ['response', 'interrupted', 'exited']);
  assert.equal(notes.managerCounts().occupied, 0);
});

test('retiring an already exited pre-upgrade worker clears its legacy PID', async t => {
  const { database, dispatch, store, manager } = reviews(t);
  const w = await dispatch();
  store.finish(w.key, 'interrupted');
  store.finish(w.key, 'exited');
  const legacy = new DatabaseSync(database + '.local.db');
  t.after(() => legacy.close());
  legacy.prepare('UPDATE executions SET pid=? WHERE launch_id=?').run(process.pid, w.key.launch_id);
  assert.equal(w.read().events.at(-1)?.outcome, 'exited');
  w.complete();
  store.reap(manager);
  assert.equal(store.inspect(w.key.launch_id, manager)?.worker_state, 'closed');
  assert.equal(legacy.prepare('SELECT pid FROM executions WHERE launch_id=?').get(w.key.launch_id)?.pid, null);
  assert.deepEqual(store.notifications(manager), []);
});

test('a dead worker is reaped once without depending on Pi shutdown or task history', t => {
  const { database, manager, store } = setup(t);
  const launch = randomUUID();
  store.reserve(launch, 1, 'assigned', manager);
  execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    import { LocalStore } from '${new URL('../extension/local-store.ts', import.meta.url)}';
    const worker = LocalStore.open(process.argv[1]);
    if (!worker.bind({ launch_id: process.argv[2], worker_session: 'actual' }, 1, 'assigned')) process.exit(1);
  `, database, launch], { stdio: 'pipe' });
  store.reap(manager);
  store.reap(manager);
  assert.deepEqual(store.response(1, manager)!.events.map(e => [e.worker_session, e.outcome]), [['actual', 'exited']]);
});

test('worker counts only accepted children and picks up final prices after settlement closes the inbox', async t => {
  const { database, worker, tick } = setup(t);
  const w = worker(1);
  const usage = () => LocalStore.readUsage(database, [{ ...w.key, task: 1n }]).get(1n);
  const child = (taskId: number, tier: string, isError = false) => w.emit('tool_execution_end', {
    type: 'tool_execution_end', toolName: 'pi_child', isError, result: { details: { taskId, tier } },
  });
  const stats = (id: string, ...tasks: { taskId: number; cost?: number; partial?: boolean }[]) =>
    w.branch.push({ type: 'custom', customType: 'pi-child-stats', id, data: { tasks } });
  assert.deepEqual(usage(), { light: 0, standard: 0, cost: 0, partial: false, review: 'none', rounds: 0 });
  stats('history', { taskId: 1, cost: 10 });
  child(2, 'light'); child(2, 'light'); child(3, 'standard'); child(4, 'standard', true);
  w.emit('tool_execution_end', { type: 'tool_execution_end', toolName: 'pi_child_wait', result: { details: { taskId: 5, tier: 'standard' } } });
  assert.deepEqual(usage(), { light: 1, standard: 1, cost: null, partial: true, review: 'none', rounds: 0 });
  w.branch.push({ type: 'message', id: 'answer', message: { role: 'assistant' } });
  w.state.status = 'complete'; w.state.task = null;
  w.assistant('Finished');
  await w.settle();
  assert.equal(w.read().status, 'closed');
  await tick(); // The later extension may itself be waiting for accounting.
  assert.equal(usage()?.cost, null);
  stats('settled', { taskId: 2, cost: 0.125, partial: true }, { taskId: 3 }, { taskId: 4, cost: 10 });
  stats('repeated', { taskId: 2, cost: 0.125, partial: true });
  await tick();
  assert.deepEqual(usage(), { light: 1, standard: 1, cost: 0.125, partial: true, review: 'none', rounds: 0 });
  assert.deepEqual(w.read().events.map(e => e.outcome), ['response']);
});

test('worker review progress, verdicts and retries survive reload without replaying pi-review entries', async t => {
  const { database, dispatch, open, tick } = reviews(t);
  const w = await dispatch();
  const usage = () => LocalStore.readUsage(database, [{ ...w.key, task: w.id }]).get(w.id);
  assert.equal(w.local.beginWatcher(Number(w.id), true), true);
  w.emit('agent_start');
  const details = { status: 'completed', outcome: 'changes_required', round: 7 };
  const review = (client: typeof w | ReturnType<typeof open>, toolCallId: string) => ({
    start: () => client.emit('tool_execution_start', { type: 'tool_execution_start', toolName: 'review', toolCallId }),
    update: (round: number) => client.emit('tool_execution_update', {
      type: 'tool_execution_update', toolName: 'review', toolCallId, partialResult: { details: { status: 'running', round } },
    }),
    end: (details: unknown, isError = false) => client.emit('tool_execution_end', {
      type: 'tool_execution_end', toolName: 'review', toolCallId, result: { details }, isError,
    }),
  });
  const rejected = review(w, 'bad-base');
  rejected.start(); rejected.end({}, true);
  assert.equal(usage()?.review, 'none');
  assert.equal(usage()?.rounds, 0);
  const first = review(w, 'first');
  first.start();
  assert.equal(usage()?.review, 'none');
  first.update(1);
  assert.equal(usage()?.review, 'running');
  assert.equal(usage()?.rounds, 1);
  first.update(7); first.update(7); // Reviewer model fallback still uses the same attempt.
  assert.equal(usage()?.rounds, 7);
  w.branch.push({ type: 'custom', id: 'persisted-review', customType: 'pi-review', data: { parentId: w.key.worker_session, attempt: 7, result: details } });
  first.end(details); first.end(details);
  w.emit('tool_execution_end', { type: 'tool_execution_end', toolName: 'pi_child', result: { details: { taskId: 1, tier: 'standard' } } });
  w.branch.push({ type: 'message', id: 'answer', message: { role: 'assistant' } });
  w.assistant('Fixing findings');
  await w.settle();
  const firstUsage = { light: 0, standard: 1, cost: null, partial: true, review: 'changes_required', rounds: 1 };
  assert.deepEqual(usage(), firstUsage);
  w.local.stop('interrupted', true);
  const tab = open(w.key.worker_session, w.branch);
  tab.local.restore(database, w.session, tab.ctx);
  tab.local.check();
  assert.deepEqual(usage(), firstUsage);
  tab.branch.push({ type: 'custom', id: 'child-stats', customType: 'pi-child-stats', data: { tasks: [{ taskId: 1, cost: 0 }] } });
  await tick();
  const priced = { ...firstUsage, cost: 0, partial: false };
  assert.deepEqual(usage(), priced);
  assert.equal(tab.local.beginWatcher(Number(w.id), true), true);
  tab.emit('agent_start');
  const retry = review(tab, 'retry');
  retry.start(); retry.update(8);
  retry.end({ status: 'cancelled', outcome: 'failed', round: 8 }, true);
  assert.deepEqual(usage(), { ...priced, review: 'cancelled', rounds: 2 });
  tab.emit('agent_start'); // A model retry before settlement is still in the bound turn.
  const last = review(tab, 'last');
  last.start(); last.update(9);
  last.end({ status: 'completed', outcome: 'incomplete', round: 9 });
  assert.deepEqual(usage(), { ...priced, review: 'incomplete', rounds: 3 });
  const failed = review(tab, 'failed-after-start');
  failed.start(); failed.update(10); failed.end({}, true);
  assert.deepEqual(usage(), { ...priced, review: 'failed', rounds: 4 });
  const clean = review(tab, 'clean');
  clean.start(); clean.end({ status: 'completed', outcome: 'clean', round: 11 });
  const empty = review(tab, 'empty-range');
  empty.start(); empty.end({}, true);
  assert.deepEqual(usage(), { ...priced, review: 'clean', rounds: 5 });
});

test('contended telemetry retries without affecting the worker and never collects private turns', async t => {
  const { database, worker, tick } = setup(t);
  const w = worker(1);
  const usage = () => LocalStore.readUsage(database, [{ ...w.key, task: 1n }]).get(1n);
  const record = LocalStore.prototype.recordUsage;
  let locked = true;
  t.mock.method(LocalStore.prototype, 'recordUsage', function(this: LocalStore, ...args: Parameters<typeof record>) {
    if (locked) throw Object.assign(new Error('busy'), { errcode: 5 });
    return record.apply(this, args);
  });
  const child = (taskId: number) => w.emit('tool_execution_end', {
    type: 'tool_execution_end', toolName: 'pi_child', result: { details: { taskId, tier: 'light' } },
  });
  child(1);
  assert.equal(w.read().status, 'running');
  assert.equal(usage()?.light, 0);
  w.branch.push({ type: 'message', id: 'answer', message: { role: 'assistant' } });
  w.assistant('Worker response');
  await w.settle();
  assert.equal(w.read().status, 'idle');
  locked = false;
  await tick();
  assert.deepEqual(usage(), { light: 1, standard: 0, cost: null, partial: true, review: 'none', rounds: 0 });
  w.emit('input', { source: 'interactive', text: 'Private' });
  w.emit('agent_start');
  w.branch.push({ type: 'message', id: 'private-prompt', message: { role: 'user' } });
  child(2);
  w.emit('tool_execution_start', { type: 'tool_execution_start', toolName: 'review', toolCallId: 'private-review' });
  w.branch.push({ type: 'custom', customType: 'pi-child-stats', id: 'private-stats', data: { tasks: [{ taskId: 1, cost: 10 }, { taskId: 2, cost: 10 }] } });
  await w.settle();
  await tick();
  assert.deepEqual(usage(), { light: 1, standard: 0, cost: null, partial: true, review: 'none', rounds: 0 });
  assert.deepEqual(w.read().events.map(e => e.outcome), ['response', 'interrupted', 'settled']);
});
