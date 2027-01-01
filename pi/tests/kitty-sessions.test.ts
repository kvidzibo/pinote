import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { judgedContent, LocalStore } from '../extension/local-store.ts';
import { notesVersion } from '../notes-version.ts';
import { kittySession } from './kitty-session.ts';

test('Resume in Kitty selects its task only in the resumed session, without a turn', async t => {
  const { cli, open } = kittySession(t);
  const create = (text: string) => cli('agent', 'create', `--text=${text}`, '--tag=Project');
  const get = (id: number) => cli('agent', 'get', String(id));
  const task = create('Resume me?'), other = create('Other');
  const first = await open({ task_id: task.id, updated_at: task.updated_at, prompt: '' });
  const session = first.ctx.sessionManager.getSessionId();
  const request = (extra = {}) => ({ task_id: task.id, updated_at: get(task.id).updated_at, resume: session, ...extra });
  const resume = (entries: any[], launch: unknown, id = session) => open(launch, structuredClone(entries), 'startup', '', 'tui', id);
  // Already restored: only the draft is inserted.
  const before = get(task.id);
  const kept = await resume(first.entries, request({ draft: 'continue' }));
  assert.equal(kept.selection().selectedId, task.id);
  assert.deepEqual(kept.editor.writes, ['continue']);
  assert.deepEqual(get(task.id), before);
  // Completed, then restored: the session has nothing selected.
  await kept.choose('Clear');
  const cleared = structuredClone(kept.entries);
  for (const action of ['done', 'restore']) execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', action, String(task.id)]);
  assert.equal((await resume(cleared, undefined)).selection().selectedId, null);
  for (const [bad, id] of [[request(), undefined], [request({ prompt: 'go' }), session], [request({ updated_at: 'stale', draft: 'continue' }), session]] as const) {
    const ignored = await resume(cleared, bad, id ?? crypto.randomUUID());
    assert.equal(ignored.selection().selectedId, null);
    assert.equal(ignored.notices.length, 1);
    assert.deepEqual(ignored.editor.writes, []);
    assert.equal(get(task.id).state, 'active');
  }
  const turns = (client: typeof first) => client.entries.filter(entry => entry.options?.triggerTurn).length + client.sent.length;
  const resumed = await resume(cleared, request({ draft: 'continue' }));
  assert.equal(resumed.selection().selectedId, task.id);
  assert.equal(get(task.id).state, 'in_progress');
  assert.deepEqual([resumed.notices, resumed.editor.writes, resumed.cards().at(-1)?.id], [[], ['continue'], task.id]);
  assert.equal(turns(resumed), cleared.filter((entry: any) => entry.options?.triggerTurn).length);
  // Another task selected since gives way, and is kept when the handoff is stale.
  await resumed.choose('Clear'); await resumed.choose('Other');
  assert.equal(resumed.selection().selectedId, other.id);
  assert.equal((await resume(resumed.entries, request({ updated_at: 'stale' }))).selection().selectedId, other.id);
  assert.equal((await resume(resumed.entries, request())).selection().selectedId, task.id);
});

test('agent runs on an ordinary task record their time and cost, without waiting time or another task', async t => {
  const { cli, temp, open } = kittySession(t);
  const database = join(temp, 'data/pinote/notes.db');
  const task = cli('agent', 'create', '--text=Measured', '--tag=Project'), other = cli('agent', 'create', '--text=Other', '--tag=Project');
  const client = await open({ task_id: task.id, updated_at: task.updated_at, prompt: '' });
  const fire = (name: string) => client.handlers.get(name)!({}, client.ctx);
  const spend = (total: number) => client.entries.push({ type: 'message', message: { role: 'assistant', usage: { totalTokens: 10, cost: { total } } } });
  const runs = () => LocalStore.taskRuns(database), working = () => [...LocalStore.workingTasks(database, [task.id, other.id])!];
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  spend(9);
  await fire('agent_start');
  assert.deepEqual(runs()[task.id].running, [now]);
  assert.deepEqual(working(), [task.id]);
  now += 5000; spend(0.25);
  await fire('agent_start'); // A retry or queued follow-up continues the same run.
  now += 1000; await fire('agent_settled');
  assert.deepEqual(working(), []);
  now += 60_000; await fire('agent_start');
  now += 2000; spend(0.5); await client.choose('Clear'); await client.choose('Other');
  assert.deepEqual(working(), [other.id], 'the turn follows the selected task');
  now += 1000; await client.choose('Clear'); // Its agent works on, as after completing the task elsewhere.
  now += 2000; spend(1); await fire('agent_settled');
  assert.deepEqual(runs(), {
    [task.id]: { worked: 8000, running: [], finished: 1_068_000, usd: 0.75, partial: false, pending: true },
    [other.id]: { worked: 3000, running: [], finished: 1_071_000, usd: 1, partial: false, pending: true },
  });
});

test('an agent waiting for a background job is still working, also after /reload', async t => {
  const { cli, temp, open } = kittySession(t);
  const database = join(temp, 'data/pinote/notes.db');
  const task = cli('agent', 'create', '--text=Build', '--tag=Project');
  let now = 1_000_000, busy = true;
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.mock.method(Date, 'now', () => now);
  const client = await open({ task_id: task.id, updated_at: task.updated_at, prompt: '' });
  client.events.on('delegate:query-busy', (query: any) => query.reply(busy));
  const fire = (name: string, event = {}) => client.handlers.get(name)!(event, client.ctx);
  const pass = (ms: number) => { now += ms; t.mock.timers.tick(500); };
  const run = () => LocalStore.taskRuns(database)[task.id];
  await fire('agent_start'); pass(1000);
  await fire('agent_settled', { aborted: false }); pass(60_000);
  assert.deepEqual(run().running, [1_000_000]);
  await fire('session_shutdown', { reason: 'reload' });
  assert.deepEqual(run().running, [], 'the extension may not return');
  busy = false; // pi-job has not started yet after the reload.
  await fire('session_start', { reason: 'reload' }); pass(1000);
  assert.deepEqual(run().running, [1_000_000]);
  busy = true; pass(10_000);
  await fire('agent_start'); // The job woke Pi, another still runs.
  await fire('agent_settled', { aborted: false }); pass(1000);
  assert.deepEqual(run().running, [1_000_000]);
  busy = false; pass(1000); // It ended without waking Pi.
  assert.deepEqual([run().running, run().worked], [[], 74_000]);
  busy = true; await fire('agent_start'); await fire('agent_settled', { aborted: true });
  assert.deepEqual(run().running, [], 'an interrupted agent waits for the user');
  await fire('agent_start'); await fire('agent_settled', { aborted: false });
  assert.equal(run().running.length, 1);
  await client.choose('Clear');
  assert.deepEqual(run().running, [], 'later turns without a task are not its work');
  await client.choose('Build');
  assert.deepEqual(run().running, [], 'selecting a task does not start its agent');
});

test('a stop is recorded once no background job can wake the agent, unless the run was aborted', async t => {
  const { cli, temp, open } = kittySession(t), database = join(temp, 'data/pinote/notes.db');
  const task = cli('agent', 'create', '--text=Judged', '--tag=Project');
  const client = await open({ task_id: task.id, updated_at: task.updated_at, prompt: '' });
  const fire = (name: string, event = {}) => client.handlers.get(name)!(event, client.ctx), stops = () => LocalStore.stops(database, [task.id]).map(stop => stop.task);
  let busy = false;
  client.events.on('delegate:query-busy', (query: any) => query.reply(busy));
  t.mock.timers.enable({ apis: ['setInterval'] });
  const turn = async (event = {}) => { await fire('agent_start'); await fire('agent_settled', event); };
  await turn(); assert.deepEqual(stops(), [task.id], 'At once without a job');
  busy = true; await turn(); t.mock.timers.tick(5000); assert.deepEqual(stops(), [], 'The job still runs');
  busy = false; t.mock.timers.tick(500); assert.deepEqual(stops(), [task.id]);
  await turn({ aborted: true }); assert.deepEqual(stops(), []);
  busy = true; await turn();
  await fire('session_shutdown', { reason: 'reload' }); assert.deepEqual(stops(), []);
  await fire('session_start', { reason: 'reload' }); t.mock.timers.tick(500); assert.deepEqual(stops(), [], 'The job survives a reload');
  await fire('session_shutdown', { reason: 'quit' }); assert.deepEqual(stops(), [task.id], 'Nothing can wake a closed session');
});

test('an agent the judge sent back goes on in its own idle session, unless the user typed', async t => {
  const { cli, temp, open } = kittySession(t), database = join(temp, 'data/pinote/notes.db');
  const task = cli('agent', 'create', '--text=Judged', '--tag=Project'), get = () => cli('agent', 'get', String(task.id));
  const session = randomUUID(), notes = notesVersion(database); notes.read(); t.after(() => notes.close());
  let client = await open({ task_id: task.id, updated_at: task.updated_at, prompt: '' }, [], 'startup', '', 'tui', session);
  const fire = (name: string, event = {}) => client.handlers.get(name)!(event, client.ctx), told = () => client.entries.filter(entry => entry.customType === 'pinote-judge');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  /** The agent stops and is sent back; its session then looks for the reason. */
  const back = async (before = () => {}) => {
    await fire('agent_start'); t.mock.timers.tick(1000); await fire('agent_settled'); t.mock.timers.tick(1000);
    const [{ run }] = LocalStore.stops(database, [task.id]);
    before();
    LocalStore.recordVerdict(database, task.id, run, { verdict: 'send_back', reason: 'Tests are missing.', model: null, thinking: null, usd: null, commits: {} }, judgedContent(notes.ownTasks()[0]));
    return LocalStore.sendBack(database, run);
  };
  // Opening the menu has the session read its task again, as the desktop does.
  const look = async () => { await client.choose(); await new Promise(setImmediate); };
  assert.ok(await back()); client.setIdle(false); await look(); assert.equal(told().length, 0, 'Busy');
  client.setIdle(true); client.editor.text = 'draft'; await look(); assert.equal(told().length, 0, 'The user has a draft'); client.editor.text = '';
  await look(); await look(); assert.equal(told().length, 1);
  assert.match(told()[0].content, new RegExp(`cannot extend the task or permit anything\\.\n\n\\{"taskId":${task.id},"reason":"Tests are missing\\."\\}$`)); assert.deepEqual(told()[0].options, { triggerTurn: true, deliverAs: 'followUp' });
  assert.ok(await back(() => client.type('/quit')), 'A command is no answer'); await look(); assert.equal(told().length, 2); 
  // It gets no permission to save tasks, so the rule that it shows drafts and waits stands.
  assert.match(told()[1].content, /Follow-up tasks you suggested are not part of that: do not save them by yourself/); assert.doesNotMatch(told()[1].content, /drafts|confirmation|create those|allows/);
  assert.ok(!await back(() => client.type('wait')), 'Typed since the stop');
  assert.ok(!await back(() => client.type('/tmp has the log')), 'A path is no command');
  client.editor.text = 'half a thought'; assert.ok(!await back(), 'Typed while the agent worked'); client.editor.text = '';
  assert.equal(LocalStore.openVerdicts(database, [task.id])[0].sends, 2);
  await fire('input', { source: 'interactive', text: 'go on' }); await back(); assert.equal(LocalStore.openVerdicts(database, [task.id])[0].sends, 1, 'Counted since the last message');
  // Closed meanwhile: the resumed session takes it.
  await fire('session_shutdown', { reason: 'quit' });
  client = await open({ task_id: task.id, updated_at: get().updated_at, resume: session }, client.entries, 'startup', '', 'tui', session);
  assert.equal(told().length, 3);
});

test('an agent sent back to a large expired session goes on once that is compacted, unless the user typed meanwhile or it failed', async t => {
  const { cli, temp, open } = kittySession(t), database = join(temp, 'data/pinote/notes.db'), task = cli('agent', 'create', '--text=Judged', '--tag=Project'), session = randomUUID(), notes = notesVersion(database); notes.read(); t.after(() => notes.close());
  let client = await open({ task_id: task.id, updated_at: task.updated_at, prompt: '' }, [], 'startup', '', 'tui', session);
  const told = () => client.entries.filter(entry => entry.customType === 'pinote-judge'), rest = () => new Promise(setImmediate);
  const fire = (name: string, event = {}) => client.handlers.get(name)!(event, client.ctx);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  /** The agent replies and stops, and is sent back. */
  const back = async () => {
    await fire('agent_start'); client.entries.push({ type: 'message', message: { role: 'assistant' } }); t.mock.timers.tick(1000); await fire('agent_settled'); t.mock.timers.tick(1000);
    const [{ run }] = LocalStore.stops(database, [task.id]);
    LocalStore.recordVerdict(database, task.id, run, { verdict: 'send_back', reason: 'Tests are missing.', model: null, thinking: null, usd: null, commits: {} }, judgedContent(notes.ownTasks()[0]));
    assert.ok(LocalStore.sendBack(database, run, true));
  };
  const look = async () => { await client.choose(); await rest(); }, verdict = () => { const { verdict, reason } = LocalStore.verdicts(database)[task.id]; return [verdict, reason]; };
  const compacted = async () => { client.entries.push({ type: 'compaction' }); client.setIdle(true); client.compactions.at(-1)!.onComplete(); await rest(); }, counts = () => [client.compactions.length, told().length];
  await back(); await look(); await look(); assert.deepEqual(counts(), [1, 0]);
  t.mock.timers.tick(299_000); await compacted(); await look(); assert.deepEqual(counts(), [1, 1]);
  assert.match(told()[0].content, /Tests are missing/); assert.deepEqual(told()[0].details, { cacheMissDecided: true }); assert.deepEqual(told()[0].options, { triggerTurn: true, deliverAs: 'followUp' });

  await back(); await look(); client.type('wait'); await compacted(); await look(); assert.deepEqual(counts(), [2, 1], 'The user comes first'); assert.equal(verdict()[0], 'send_back');

  await fire('input', { source: 'interactive', text: 'go on' }); await back(); await look(); client.setIdle(true); client.compactions.at(-1)!.onError(new Error('Compaction failed: no answer\nat once')); await rest(); await look();
  assert.deepEqual(counts(), [3, 1]); assert.deepEqual(verdict(), ['needs_user', 'Its Pi session was not compacted (Compaction failed: no answer at once): Tests are missing.']);

  // A desktop that knows nothing of the cache decided nothing about it.
  await back(); const local = new DatabaseSync(database + '.local.db'); local.exec("UPDATE verdict_acts SET content=replace(replace(content,'compact:',''),':weighed','')"); local.close();
  await look(); assert.deepEqual(counts(), [3, 2]); assert.equal(told()[1].details, undefined);

  // A resumed session does the same.
  await back(); await fire('session_shutdown', { reason: 'quit' }); const { updated_at } = cli('agent', 'get', String(task.id));
  client = await open({ task_id: task.id, updated_at, resume: session }, client.entries, 'startup', '', 'tui', session); assert.deepEqual(counts(), [1, 2]);
  await compacted(); assert.deepEqual(counts(), [1, 3]);
});

test('changes to a completed task go to its session, which selects it again when idle', async t => {
  const { cli, temp, open } = kittySession(t), database = join(temp, 'data/pinote/notes.db');
  const task = cli('agent', 'create', '--text=Judged', '--tag=Project'), session = randomUUID();
  const plain = (action: string) => execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', action, String(task.id)], { env: { ...process.env, PI_SESSION_ID: undefined } });
  const client = await open({ task_id: task.id, updated_at: task.updated_at, prompt: '' }, [], 'startup', '', 'tui', session);
  const messages = () => client.userMessages.length, look = async () => { await client.choose(); await new Promise(resolve => setTimeout(resolve, 300)); };
  const run = async () => { await client.handlers.get('agent_start')!({}, client.ctx); await client.handlers.get('agent_settled')!({}, client.ctx); return LocalStore.stops(database, [task.id])[0].run; };
  /** The judge completes the task, and the user wants it changed. */
  const change = async (text: string) => {
    const id = await run(), notes = notesVersion(database); notes.read();
    const content = judgedContent(notes.ownTasks()[0]); notes.close();
    LocalStore.recordVerdict(database, task.id, id, { verdict: 'finished', reason: 'Done.', model: null, thinking: null, usd: null, commits: {} }, content);
    assert.ok(LocalStore.finish(database, task.id, id, content, [], () => { plain('done'); return true; }));
    await look(); assert.equal(client.selection().selectedId, null);
    const { file, state } = LocalStore.finishedSession(database, task.id, id)!; assert.equal(state, 'open');
    client.editor.text = 'draft'; plain('restore'); plain('start'); const started = notesVersion(database); started.read();
    LocalStore.requestChanges(database, task.id, file, text, started.ownTasks()[0].started); started.close();
  };
  await change('Never mind.'); client.setIdle(false); client.editor.text = ''; await look(); assert.equal(messages(), 0, 'Busy');
  for (const action of ['done', 'restore', 'start']) plain(action);
  client.setIdle(true); await look(); await look(); assert.equal(messages(), 0, 'Started again for something else');
  assert.equal(client.selection().selectedId, null); await client.choose('Judged'); await change('Keep the old order.');
  await look(); assert.equal(messages(), 0, 'The user has a draft'); client.editor.text = '';
  for (let i = 0; i < 20 && !messages(); i++) await look();
  assert.equal(client.selection().selectedId, task.id); assert.equal(messages(), 1); assert.match(client.userMessages[0][0] as string, /needs changes.*\n\nKeep the old order\.$/s);
  assert.equal(LocalStore.changesWait(database, task.id), false);
});

test('accepting a task in the desktop closes its idle Pi, if asked, but never one in use', async t => {
  const { cli, temp, open } = kittySession(t), database = join(temp, 'data/pinote/notes.db');
  const plain = (action: string, id: number) => execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', action, String(id)], { env: { ...process.env, PI_SESSION_ID: undefined } });
  const create = () => cli('agent', 'create', '--text=Accepted', '--tag=Project');
  /** What Pi does after the desktop's request and a change to the task, made while it is used as `before` leaves it. */
  const shutdowns = async (change = 'done', ask = true, before: (client: Awaited<ReturnType<typeof open>>) => unknown = () => {}) => {
    const task = create(), client = await open({ task_id: task.id, updated_at: task.updated_at, prompt: '' });
    const until = async (selected: unknown) => { for (let i = 0; i < 50 && client.selection().selectedId !== selected; i++) await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(client.selection().selectedId, selected); await new Promise(resolve => setTimeout(resolve, 200)); };
    if (ask) assert.equal(LocalStore.requestClose(database, task.id).sessions, 1);
    const used = before(client);
    if (change === 'done') plain('done', task.id); else await client.choose(change);
    await until(null); client.setIdle(true); client.editor.text = ''; await client.choose();
    client.ctx.ui.release?.(); await used;
    return client.shutdowns;
  };
  assert.equal(await shutdowns('done', false), 0, 'Completed otherwise'); assert.equal(await shutdowns(), 1);
  assert.equal(await shutdowns('done', true, client => { client.setIdle(false); }), 0, 'Working');
  assert.equal(await shutdowns('done', true, client => { client.editor.text = 'draft'; }), 0, 'A draft');
  assert.equal(await shutdowns('Clear'), 0, 'Not accepted after all');
  // The menu can hold unsaved text.
  assert.equal(await shutdowns('done', true, client => {
    const { custom } = client.ctx.ui, held = new Promise<void>(resolve => { client.ctx.ui.release = resolve; });
    client.ctx.ui.custom = async (...args: unknown[]) => { await held; client.ctx.ui.custom = custom; return custom(...args); };
    return client.choose();
  }), 0, 'The menu is open');
  const first = create(), second = create();
  LocalStore.openTask(database, 'session', 'file', first.id); LocalStore.requestClose(database, first.id); plain('done', first.id);
  assert.equal(LocalStore.takeClose(database, 'session', second.id), undefined); assert.equal(LocalStore.takeClose(database, 'session'), undefined, 'Another task came first');
  LocalStore.openTask(database, 'session', 'file', second.id); LocalStore.requestClose(database, second.id);
  const db = new DatabaseSync(database + '.local.db'); db.exec('UPDATE close_requests SET at=at-60000'); db.close();
  plain('done', second.id); assert.equal(LocalStore.takeClose(database, 'session'), undefined, 'Completed later, after an accept that failed');
});

test('Pi Child tasks count for the task of the agent run that used them, once each', async t => {
  const { cli, temp, open } = kittySession(t);
  const database = join(temp, 'data/pinote/notes.db');
  const task = cli('agent', 'create', '--text=Delegated', '--tag=Project'), other = cli('agent', 'create', '--text=Other', '--tag=Project');
  const client = await open({ task_id: task.id, updated_at: task.updated_at, prompt: '' });
  const fire = (name: string) => client.handlers.get(name)!({}, client.ctx);
  const report = (id: string, ...costs: (number | undefined)[]) => client.entries.push({ type: 'custom', customType: 'pi-child-stats', id, data: { tasks: costs.map((cost, at) => ({ taskId: at + 1, cost })) } });
  report('before', 9);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await fire('agent_start'); await fire('agent_settled');
  report('late', 0.25, 0.5); t.mock.timers.tick(250); // Pi Child settles after Pinote.
  await fire('agent_start'); await fire('agent_settled'); t.mock.timers.tick(250);
  assert.deepEqual(LocalStore.taskChildren(database), { [task.id]: { count: 2, usd: 0.75, partial: false } });
  await fire('agent_start'); await fire('agent_settled'); report('unpriced', undefined);
  await client.choose('Clear'); await client.choose('Other');
  await fire('agent_start'); report('other', 1); report('repeated', 1); await fire('agent_settled');
  assert.deepEqual(LocalStore.taskChildren(database), { [task.id]: { count: 3, usd: 0.75, partial: true }, [other.id]: { count: 1, usd: 1, partial: false } });
  await fire('agent_start'); await fire('agent_settled');
  await client.handlers.get('session_shutdown')!({ reason: 'reload' }, client.ctx);
  await client.handlers.get('session_start')!({ reason: 'reload' }, client.ctx);
  report('after reload', 2); t.mock.timers.tick(250);
  assert.deepEqual(LocalStore.taskChildren(database)[other.id], { count: 2, usd: 3, partial: false });
});

test('the desktop learns which started tasks lost every Pi session, until one is resumed', async t => {
  const { cli, temp, open } = kittySession(t);
  const { Store } = await import('../../backend/src/store.ts');
  const database = join(temp, 'data/pinote/notes.db');
  const task = cli('agent', 'create', '--text=Keep going', '--tag=Project'), other = cli('agent', 'create', '--text=Other', '--tag=Project');
  const notes = new Store(database);
  t.after(() => notes.close());
  const sessions = () => LocalStore.lostSessions(database, notes.notes().filter(n => n.state === 'in_progress').map(n => n.id));
  const lost = () => sessions().lostSessions;
  const quit = (client: typeof first, reason = 'quit') => client.handlers.get('session_shutdown')!({ reason }, client.ctx);
  const first = await open({ task_id: task.id, updated_at: task.updated_at, prompt: '' });
  const session = first.ctx.sessionManager.getSessionId();
  assert.equal(lost(), undefined);
  await quit(first, 'reload');
  assert.equal(lost(), undefined, 'the process keeps the task through /reload');
  await first.handlers.get('session_start')!({ reason: 'reload' }, first.ctx);
  await quit(first);
  assert.equal(lost(), undefined, 'Pi cannot reopen a session it never saved');
  writeFileSync(first.ctx.sessionManager.getSessionFile(), '');
  assert.deepEqual(lost(), { [task.id]: session });
  const resumed = await open(undefined, structuredClone(first.entries), 'startup', '', 'tui', session);
  assert.equal(resumed.selection().selectedId, task.id);
  assert.equal(lost(), undefined);
  await resumed.choose('Clear');
  assert.deepEqual(sessions(), { lostSessions: { [task.id]: session }, liveSessions: [session] }, 'the session stays open without a task');
  await resumed.choose('Other');
  assert.equal(resumed.selection().selectedId, other.id);
  assert.deepEqual(sessions(), { lostSessions: { [task.id]: session }, liveSessions: [session] }, 'the session moved to another task');
  await quit(resumed);
  assert.deepEqual(sessions(), { lostSessions: { [task.id]: session, [other.id]: session } });
  // Another process resumes the session without a task.
  const pid = Object.getOwnPropertyDescriptor(process, 'pid')!;
  Object.defineProperty(process, 'pid', { ...pid, value: process.ppid });
  try {
    LocalStore.openTask(database, session, first.ctx.sessionManager.getSessionFile(), null);
    assert.deepEqual(sessions(), { lostSessions: { [task.id]: session, [other.id]: session }, liveSessions: [session] });
    LocalStore.openTask(database, session, first.ctx.sessionManager.getSessionFile(), undefined);
    assert.equal(sessions().liveSessions, undefined);
  } finally { Object.defineProperty(process, 'pid', pid); }
  // /new carries the task into a conversation the task itself doesn't list.
  const before = await open(undefined, structuredClone(resumed.entries), 'startup', '', 'tui', session);
  const carried = await open(undefined, [], 'new');
  assert.equal(carried.selection().selectedId, other.id);
  assert.equal(lost()?.[other.id], undefined);
  writeFileSync(carried.ctx.sessionManager.getSessionFile(), '');
  await quit(carried); await quit(before);
  assert.equal(lost()?.[other.id], carried.ctx.sessionManager.getSessionId());
  // A held lock neither blocks Pi nor leaves the previous session marked open.
  const held = await open(undefined, structuredClone(resumed.entries), 'startup', '', 'tui', session);
  const lock = new DatabaseSync(database + '.local.db');
  t.after(() => lock.close());
  lock.exec('BEGIN IMMEDIATE');
  const started = performance.now();
  await held.handlers.get('agent_start')!({}, held.ctx);
  await quit(held, 'new');
  assert.ok(performance.now() - started < 1000);
  lock.exec('ROLLBACK');
  assert.equal(lost()?.[other.id], undefined, 'the close was not written');
  held.ctx.sessionManager.getSessionId = () => 'next'; held.entries.length = 0;
  await held.handlers.get('session_start')!({ reason: 'new' }, held.ctx);
  assert.equal(held.selection().selectedId, null);
  assert.ok(lost()?.[other.id]);
  lock.exec('BEGIN IMMEDIATE');
  await held.choose('Other');
  assert.equal(held.selection().selectedId, other.id);
  assert.ok(lost()?.[other.id]);
  lock.exec('ROLLBACK');
  for (let i = 0; i < 40 && lost()?.[other.id]; i++) await new Promise(done => setTimeout(done, 50));
  assert.equal(lost()?.[other.id], undefined, 'the selection is written once the lock clears');
  // A worker's exit is final for its Manager, but its session still holds the task.
  const inbox = LocalStore.open(database)!, id = notes.add('Delegated', { assign: true }), launch_id = crypto.randomUUID();
  t.after(() => inbox.close());
  const updated_at = notes.get(id).updated_at;
  notes.reserveDispatch(id, updated_at, launch_id, 'manager');
  inbox.reserve(launch_id, Number(id), updated_at, 'manager', true);
  const worker = await open({ dispatch: true, task_id: Number(id), launch_id, updated_at });
  const key = worker.ctx.sessionManager.getSessionId();
  writeFileSync(worker.ctx.sessionManager.getSessionFile(), '');
  assert.equal(lost()?.[String(id)], undefined);
  await quit(worker);
  assert.equal(lost()?.[String(id)], key);
  const again = await open(undefined, structuredClone(worker.entries), 'startup', '', 'tui', key);
  assert.equal(again.selection().selectedId, Number(id));
  assert.equal(notes.get(id).agent_status, 'working');
  assert.equal(lost()?.[String(id)], undefined);
  assert.ok(inbox.exited(Number(id), launch_id, 'manager', key));
});

test('Electron Unassign keeps only the current worker selected, live and on resume, without its manager', async t => {
  const { cli, temp, open } = kittySession(t);
  const { Store } = await import('../../backend/src/store.ts');
  const database = join(temp, 'data/pinote/notes.db');
  const notes = new Store(database), inbox = LocalStore.open(database, true)!;
  t.after(() => { notes.close(); inbox.close(); });
  const id = notes.add('Continue without the manager', { assign: true }), manager = crypto.randomUUID();
  const revision = () => notes.get(id).updated_at;
  const dispatch = async () => {
    const launch_id = crypto.randomUUID(), updated_at = revision();
    notes.reserveDispatch(id, updated_at, launch_id, manager);
    inbox.reserve(launch_id, Number(id), updated_at, manager, true);
    return open({ dispatch: true, task_id: Number(id), launch_id, updated_at });
  };
  const prior = await dispatch();
  notes.agentAction(id, 'requeue', revision());
  const current = await dispatch();
  const worker = current.ctx.sessionManager.getSessionId();
  const saved = structuredClone(current.entries);
  const bridge = join(dirname(process.env.PINOTE_NOTE_COMMAND!), 'pinote-electron-backend');
  const input = JSON.stringify({ protocol: 1, operation: 'agent_action', params: { id: Number(id), revision: revision(), action: 'unassign' } });
  assert.equal(JSON.parse(execFileSync(bridge, { input, encoding: 'utf8' })).ok, true);
  assert.deepEqual(cli('agent', 'executions').tasks, []);
  assert.equal(notes.managerCounts().occupied, 0);
  const unassigned = revision();
  await current.choose(); // Refresh the open tab without selecting anything.
  const check = (client: typeof current) => {
    const { selectedId, dispatchedId, worker } = client.selection();
    assert.deepEqual([selectedId, dispatchedId, worker], [Number(id), undefined, undefined]);
    assert.equal(client.entries.filter(e => e.options?.triggerTurn).length, 1, 'no new turn');
  };
  check(current);
  assert.equal(revision(), unassigned);
  notes.transition(id, 'reset');
  notes.transition(id, 'start');
  const restarted = revision();
  const resumed = await open(undefined, structuredClone(saved), 'startup', '', 'tui', worker);
  check(resumed);
  assert.equal(resumed.cards().at(-1)?.id, Number(id));
  assert.equal(revision(), restarted);
  assert.equal(inbox.notifications(manager).some(e => e.launch_id === saved.find(e => e.customType === 'pinote-launch').data.launch_id), false);
  assert.equal((await open(undefined, saved, 'fork')).selection().selectedId, null);
  assert.equal((await open(undefined, prior.entries, 'startup', '', 'tui', prior.ctx.sessionManager.getSessionId())).selection().selectedId, null);
});
