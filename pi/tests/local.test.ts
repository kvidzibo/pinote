import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { localSessions } from '../extension/local.ts';
import { LocalStore } from '../extension/local-store.ts';
import type { PinoteSession } from '../extension/session.ts';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pinote-local-')), database = join(root, 'notes.db');
  writeFileSync(database, '');
  const store = LocalStore.open(database, true)!;
  const manager = randomUUID();
  const clients: ReturnType<typeof localSessions>[] = [];
  t.after(() => {
    for (const client of clients) client.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const tick = async () => { t.mock.timers.tick(1000); await new Promise(resolve => setImmediate(resolve)); };
  function open(sessionId: string, branch: any[] = []) {
    const handlers = new Map<string, Function>(), sent: unknown[] = [];
    const local = localSessions({
      on: (name: string, fn: Function) => handlers.set(name, fn),
      sendUserMessage: (...args: unknown[]) => sent.push(args),
      sendMessage: (message: any, options: unknown) => branch.push({ type: 'custom_message', ...message, options }),
    } as unknown as ExtensionAPI);
    clients.push(local);
    const state = { sessionId, idle: true, draft: '', revision: 'working', status: 'working', task: 0 as number | null };
    const ctx = {
      mode: 'tui', isIdle: () => state.idle, ui: { getEditorText: () => state.draft },
      sessionManager: { getSessionId: () => state.sessionId, getBranch: () => branch },
    } as unknown as ExtensionContext;
    const emit = (name: string, data: unknown = {}) => handlers.get(name)!(data, ctx);
    return { local, state, ctx, emit, sent, branch };
  }
  function worker(task: number, startupBusy = false) {
    const client = open(randomUUID()), { local, state, ctx, emit } = client;
    state.task = task;
    const key = { launch_id: randomUUID(), worker_session: state.sessionId };
    store.reserve(key.launch_id, task, 'assigned', manager);
    const session = {
      get view() { return { state: { selectedId: state.task } }; },
      tool: async () => ({ id: task, updated_at: state.revision, agent_status: state.status }),
    } as unknown as PinoteSession;
    local.bind(database, session, ctx, task, 'assigned', key.launch_id);
    assert.equal(local.begin(startupBusy), !startupBusy);
    if (!startupBusy) emit('agent_start');
    const assistant = (text: string, stopReason = 'stop') => emit('message_end', {
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text }], stopReason },
    });
    const settle = (aborted = false) => emit('agent_settled', { aborted });
    return { ...client, key, assistant, settle, read: () => store.response(task, manager)! };
  }
  return { database, store, manager, tick, open, worker };
}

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
    assert.equal(w.read().events.at(-1)?.outcome, 'interrupted');
    assert.equal(store.queue(id, manager, 'working', 'late'), undefined);
  }
});

test('interruption and exit are distinct from a response; shutdown keeps unread results', async t => {
  const { worker } = setup(t);
  const w = worker(1);
  w.assistant('partial');
  await w.settle(true);
  assert.equal(w.read().events[0].outcome, 'interrupted');
  assert.equal(w.read().status, 'closed');
  const other = worker(2);
  other.assistant('done');
  await other.settle();
  other.local.stop('exited');
  other.local.stop('exited');
  assert.deepEqual(other.read().events.map(e => [e.outcome, e.text]), [['response', 'done'], ['exited', '']]);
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
  const busy = worker(2, true);
  m.local.listen(database, m.ctx);
  await tick(); await tick();
  assert.equal(m.branch.length, 1);
  assert.equal(store.bind({ launch_id: launch, worker_session: 'late' }, 1, 'assigned'), false);
  const missed = store.response(1, manager)!;
  assert.equal(missed.status, 'closed');
  assert.deepEqual(missed.events.map(e => [e.outcome, e.worker_session]), [['error', null]]);
  assert.equal(busy.read().events[0].outcome, 'interrupted');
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
