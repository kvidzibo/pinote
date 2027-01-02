import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  // With the setting on, Pi sends the draft itself, unless a turn came first.
  const continued = await resume(cleared, request({ draft: 'continue', send: true }));
  assert.deepEqual([continued.userMessages, continued.editor.text], [[['continue', { deliverAs: 'followUp' }]], '']);
  const busy = await open(request({ draft: 'continue', send: true }), structuredClone(cleared), 'startup', '', 'tui', session, 'finished');
  assert.deepEqual([busy.userMessages, busy.editor.text], [[], 'continue']);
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
  await turn({ aborted: true }); assert.deepEqual(stops(), []); assert.equal(LocalStore.lastStop(database, task.id)!.touched, false);
  client.editor.text = 'typed before that'; await turn({ aborted: true }); assert.equal(LocalStore.lastStop(database, task.id)!.touched, true); client.editor.text = '';
  const [{ run }] = LocalStore.stops(database, [task.id], [task.id]); assert.ok(LocalStore.requestJudge(database, task.id, Date.now())); assert.ok(LocalStore.recordVerdict(database, task.id, run, { verdict: 'finished', reason: 'x', model: null, thinking: null, usd: null, commits: {} }, '', undefined, true)); assert.equal(LocalStore.openVerdicts(database, [task.id])[0].untold, false, 'This Pi tells what the user types');
  busy = true; await turn();
  await fire('session_shutdown', { reason: 'reload' }); assert.deepEqual(stops(), []);
  assert.deepEqual(LocalStore.stops(database, [task.id], [task.id]), [], 'Nor for a check the user asks for');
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
  const back = async (before = () => {}, answers?: { question: string; answer: string }[]) => {
    await fire('agent_start'); t.mock.timers.tick(1000); await fire('agent_settled'); t.mock.timers.tick(1000);
    const [{ run }] = LocalStore.stops(database, [task.id]);
    before();
    LocalStore.recordVerdict(database, task.id, run, { verdict: 'send_back', reason: 'Tests are missing.', model: null, thinking: null, usd: null, commits: {}, answers }, judgedContent(notes.ownTasks()[0]));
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
  // With what it recommended, the fixed text says yes for the user, and what that never covers.
  await back(undefined, [{ question: 'Update the docs?', answer: 'Yes.' }]);
  // Before 0.167.0, Pi compared what stands before the first colon, after any "compact:", with the task, and took nothing else.
  const local = new DatabaseSync(database + '.local.db', { readOnly: true }), waiting = String(local.prepare('SELECT content FROM verdict_acts WHERE sent IS NOT NULL AND taken IS NULL ORDER BY sent DESC').get()!.content); local.close();
  assert.equal(waiting.replace(/^compact(?:-([^:]+))?:/, '').split(':')[0], 'answers'); await look(); assert.equal(told().length, 4);
  assert.match(told()[3].content, /as if the user had said yes[^]*never covers creating or saving tasks, running evals, or anything you consider dangerous[^]*"answers":\[\{"question":"Update the docs\?","answer":"Yes\."\}\],"reason":"Tests are missing\."\}$/);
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
  // An answer to what the judge left to the user has words of its own.
  const id = await run(), notes = notesVersion(database); notes.read(); const { started } = notes.ownTasks()[0]; notes.close();
  LocalStore.recordVerdict(database, task.id, id, { verdict: 'needs_user', reason: 'Which?', model: null, thinking: null, usd: null, commits: {} }, '');
  const { file, question } = LocalStore.finishedSession(database, task.id, id)!; assert.equal(question, 'Which?'); LocalStore.requestChanges(database, task.id, file, 'The old one.', started, true);
  for (let i = 0; i < 20 && messages() < 2; i++) await look();
  assert.equal(client.userMessages[1][0], `My answer about task #${task.id}, so you can go on:\n\nThe old one.`);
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
  // Each process that holds it is asked, so each counts.
  LocalStore.openTask(database, 'session', 'file', first.id); const local = new DatabaseSync(`${database}.local.db`);
  local.prepare('INSERT INTO task_sessions VALUES(?,?,?,?,NULL,1,1)').run(first.id, 'other', 'other', process.ppid); assert.equal(LocalStore.openTasks(database, [first.id, second.id]).get(first.id), 2);
  assert.equal(LocalStore.requestClose(database, first.id).sessions, 2); local.prepare("DELETE FROM task_sessions WHERE session='other'").run(); local.prepare('DELETE FROM close_requests WHERE pid=?').run(process.ppid); local.close(); plain('done', first.id);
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
});

test('a session of a former worker resumes as an ordinary one', async t => {
  const { cli, open } = kittySession(t);
  const task = cli('agent', 'create', '--text=Once dispatched', '--tag=Project'), session = randomUUID();
  const resumed = await open(undefined, [{ type: 'custom', customType: 'pinote-remote-v1', data: { scope: 'local', contextId: 'worker',
    state: { selectedId: task.id, dispatchedId: task.id, worker: { launch: randomUUID(), session } } } }], 'startup', '', 'tui', session);
  assert.deepEqual([resumed.selection(), resumed.entries.filter(entry => entry.options?.triggerTurn).length], [{ selectedId: task.id }, 0]);
});
