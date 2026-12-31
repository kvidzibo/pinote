import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { judgedContent, LocalStore } from '../extension/local-store.ts';
import { notesVersion } from '../notes-version.ts';
import { imageDirectory } from './host.ts';
import { kittySession } from './kitty-session.ts';

test('CLI dispatch claims one assigned revision and starts exactly one ordinary context-only turn', async (t) => {
  const { cli, open, temp, setExec } = kittySession(t);
  process.env.PI_SESSION_ID = 'manager-1';
  writeFileSync(join(temp, 'agent', 'pi-note.json'), JSON.stringify({ autostart: 'never', commandOnStart: true }));
  // Exercise the bundled CLI's actual remote-control envelope, without launching a real terminal.
  const log = join(temp, 'launch');
  writeFileSync(join(temp, 'kitty'), `#!${process.execPath}
if (process.argv[5] === 'kitten') {
  const args = process.argv.slice(6);
  if (!args[0].endsWith('/dist/worker_tab.py') || !require('node:fs').existsSync(args[0])) process.exit(1);
  require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
  console.log('42');
}`, { mode: 0o700 });
  writeFileSync(join(temp, 'pi'), '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  const task = cli('agent', 'create', '--text=Review this\n/audit', '--tag=Project', '--folder', join(temp, 'project'));
  const assigned = cli('agent', 'assign', String(task.id), '--expected-updated-at', task.updated_at);
  const receipt = JSON.parse(execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['kitty', String(task.id), '--dispatch', '--expected-updated-at', assigned.updated_at],
    { encoding: 'utf8', env: { ...process.env, PATH: temp + ':' + process.env.PATH, KITTY_LISTEN_ON: 'unix:@isolated' } }));
  assert.equal(receipt.outcome, 'launched');
  const args: string[] = JSON.parse(readFileSync(log, 'utf8'));
  assert.equal(args.at(-1), ':' + join(temp, 'pi'), 'plain pi without worker arguments');
  const request = JSON.parse(args.find(arg => arg.startsWith('--env=PINOTE_LAUNCH_TASK='))!.slice('--env=PINOTE_LAUNCH_TASK='.length));
  assert.deepEqual(request, { task_id: task.id, updated_at: assigned.updated_at, dispatch: true, launch_id: receipt.launch_id });
  const turns = (entries: any[]) => entries.filter(entry => entry.options?.triggerTurn).length;
  for (const invalid of [{ ...request, updated_at: task.updated_at }, { ...request, launch_id: 'bad' },
    { ...request, launch_id: '93768da2-1cb2-41e5-91a2-132f62b67018' }, // well-formed but not the reservation
    { ...request, prompt: 'incompatible' }, { ...request, dispatch: undefined }]) {
    const ignored = await open(invalid);
    assert.equal(ignored.selection().selectedId, null);
    assert.equal(turns(ignored.entries), 0);
  }
  assert.deepEqual(cli('agent', 'get', String(task.id)), assigned);
  let title = args.find(arg => arg.startsWith('--tab-title='))!.slice('--tab-title='.length);
  assert.equal(title, '🤖 [Project] Review this');
  mkdirSync(join(temp, 'run'), { mode: 0o700 });
  Object.assign(process.env, { KITTY_WINDOW_ID: '42', KITTY_LISTEN_ON: 'unix:@isolated', KITTY_PID: String(process.pid), XDG_RUNTIME_DIR: join(temp, 'run') });
  delete process.env.SSH_CONNECTION; delete process.env.SSH_TTY;
  let tab = 5, failLookup = false;
  const user_vars: Record<string, string> = {};
  setExec(async (_command, args) => {
    if (failLookup && args[3] === 'ls') return { code: 1, stdout: '', stderr: 'timeout' };
    if (args[3] === 'set-tab-title') {
      if (args[4] === '--match=window_id:42 and not title:^🤖' && title.startsWith('🤖')) return { code: 1, stdout: '', stderr: 'no match' };
      title = args.at(-1)!;
    }
    if (args[3] === 'set-user-vars') for (const pair of args.slice(5)) {
      const [key, value] = pair.split('=');
      if (value) user_vars[key] = value; else delete user_vars[key];
    }
    const windows = [{ id: 42, user_vars, foreground_processes: [{ pid: process.pid }] }];
    return { code: 0, stderr: '', stdout: args[3] === 'ls' ? JSON.stringify([{ tabs: [{ id: tab, title, windows }] }]) : '' };
  });
  const worker = await open(request);
  assert.deepEqual(worker.notices, []);
  assert.equal(worker.selection().selectedId, task.id);
  assert.deepEqual(worker.editor.writes, []);
  assert.deepEqual(worker.userMessages, []);
  assert.equal(turns(worker.entries), 1);
  const session = worker.ctx.sessionManager.getSessionId();
  assert.deepEqual(worker.entries.find(e => e.customType === 'pinote-launch').data,
    { launch_id: receipt.launch_id, task_id: task.id, pi_session_id: session });
  const messages = worker.entries.filter(e => e.type === 'custom_message').map(e => ({ ...e, role: 'custom' }));
  const visible = await worker.handlers.get('context_with_system')!({ messages }, worker.ctx);
  assert.deepEqual(visible.messages.map((m: any) => JSON.parse(m.content).task), [
    { id: task.id, createdBy: 'agent', text: task.text, tag: task.tag, state: 'in_progress', fields: {} },
  ]);
  const working = cli('agent', 'get', String(task.id));
  assert.equal(working.agent_status, 'working');
  assert.deepEqual(working['pi-sessions'], [session]);
  const response = () => cli('response', String(task.id), '--json');
  assert.equal(response().worker_session, session);
  await worker.handlers.get('agent_start')!({}, worker.ctx);
  await worker.handlers.get('message_end')!({ message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Which branch?' }] } }, worker.ctx);
  await worker.handlers.get('agent_settled')!({ aborted: false }, worker.ctx);
  const result = response();
  assert.equal(result.launch_id, receipt.launch_id);
  assert.equal(result.manager_session, 'manager-1');
  assert.equal('worker_cost_label' in result, false, 'ordinary Pi dispatch');
  assert.deepEqual(result.events.map((e: any) => e.text), ['Which branch?']);
  assert.equal(cli('message', String(task.id), '/review as text').reply_to, result.events[0].event_id);
  await worker.handlers.get('input')!({ source: 'interactive', text: 'manual takeover' }, worker.ctx);
  assert.equal(response().status, 'closed');
  assert.deepEqual(worker.userMessages, []);
  let choices: string[] = [];
  worker.ctx.ui.select = async (_title: string, options: string[]) => { choices = options; return 'Cancel'; };
  await worker.handlers.get('session_before_switch')!({ reason: 'new' }, worker.ctx);
  assert.deepEqual(choices, ['Cancel', 'Start new session without completing'], 'Switching sessions cannot force complete delegated work');
  await worker.handlers.get('session_start')!({ reason: 'reload' }, worker.ctx);
  await worker.discover('reload');
  assert.equal(turns(worker.entries), 1);
  assert.equal(worker.selection().selectedId, task.id);
  await worker.handlers.get('agent_start')!({}, worker.ctx);
  assert.equal(response().detached_busy, true, 'reload restores activity tracking, not delivery');
  await worker.handlers.get('agent_settled')!({ aborted: false }, worker.ctx);
  const beforeTree = response().events.at(-1);
  assert.equal(beforeTree.outcome, 'settled');
  await worker.handlers.get('session_tree')!({}, worker.ctx);
  assert.equal(worker.selection().selectedId, task.id);
  await worker.handlers.get('agent_start')!({}, worker.ctx);
  assert.equal(response().detached_busy, true, 'same-task tree navigation retains lifecycle signals');
  await worker.handlers.get('agent_settled')!({ aborted: false }, worker.ctx);
  const afterTree = response().events.at(-1);
  assert.equal(afterTree.outcome, 'settled');
  assert.notEqual(afterTree.event_id, beforeTree.event_id);
  assert.deepEqual(worker.userMessages, []);
  const fork = await open(undefined, structuredClone(worker.entries), 'fork');
  assert.equal(fork.selection().selectedId, null, 'fork does not inherit worker ownership');
  const replay = await open(request);
  assert.equal(turns(replay.entries), 0);
  assert.equal(replay.selection().selectedId, null);
  assert.deepEqual(cli('agent', 'get', String(task.id)), working);
  assert.equal(title, '🤖 [Project] Review this', 'Takeover and disconnect leave the original title alone');
  assert.equal(response().events.at(-1).outcome, 'exited', 'fork fixture quit the original Pi after settlement');
  cli('agent', 'complete', String(task.id), '--expected-updated-at', working.updated_at, '--message', 'Reviewed\nPreview: Inspect the branch.\nVerification: Checked final branch.');
  const next = cli('add', '--json', '--', 'Follow up manually');
  const manual = await open(undefined);
  assert.equal(title, '🤖 [Project] Review this', 'Completion leaves the tab marked');
  await manual.choose(next.text);
  assert.equal(title, '🤖 Follow up manually', 'Explicit selection in the same tab keeps its launch origin');
  await manual.choose('Clear');
  await manual.choose(next.text);
  assert.equal(title, '🤖 Follow up manually', 'Reselecting never doubles the mark');
  tab++;
  await manual.choose('Clear');
  await manual.choose(next.text);
  assert.equal(title, 'Follow up manually', 'The mark does not follow the pane to an ordinary tab');

  // A queued Kitty tab might load Pi after the manager has reported a timeout.
  const late = cli('agent', 'create', '--text=Late worker', '--tag=Project');
  const id = String(late.id), revision = cli('agent', 'assign', id, '--expected-updated-at', late.updated_at).updated_at;
  const delayed = JSON.parse(execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['kitty', id, '--dispatch', '--expected-updated-at', revision],
    { encoding: 'utf8', env: { ...process.env, PATH: temp + ':' + process.env.PATH, KITTY_LISTEN_ON: 'unix:@isolated' } }));
  const inbox = new DatabaseSync(join(temp, 'data', 'pinote', 'notes.db.local.db'));
  try { inbox.prepare('UPDATE executions SET started=0 WHERE launch_id=?').run(delayed.launch_id); }
  finally { inbox.close(); }
  assert.equal(cli('response', id).status, 'closed');
  tab++; title = '🤖 [Project] Late worker'; failLookup = true;
  const expired = await open({ dispatch: true, task_id: late.id, updated_at: revision, launch_id: delayed.launch_id });
  assert.equal(turns(expired.entries), 0);
  assert.equal(cli('agent', 'get', id).agent_status, 'assigned');
  failLookup = false;
  // A new conversation in the same pane leaves the launch-only task list.
  expired.entries.length = 0;
  await expired.handlers.get('session_start')!({ reason: 'new' }, expired.ctx);
  await expired.choose(next.text);
  assert.equal(title, '🤖 Follow up manually', 'A failed launch handoff and initial lookup do not lose the mark');
  await expired.choose('Clear');
  const another = cli('add', '--json', '--', 'Different selection');
  failLookup = true;
  await expired.choose(another.text);
  assert.equal(expired.selection().selectedId, another.id);
  assert.equal(title, '🤖 Follow up manually', 'An uncertain tab lookup skips the rename rather than stripping the mark');
  failLookup = false;
  assert.equal(cli('agent', 'release', id, '--launch-id', delayed.launch_id, '--expected-updated-at', revision).agent_status, 'assigned');

  // No usable runtime directory: the pane's origin survives extension replacement but not a move.
  process.env.XDG_RUNTIME_DIR = 'relative';
  tab++; title = '🤖 [Project] Late worker';
  await open({ dispatch: true, task_id: late.id, updated_at: revision, launch_id: delayed.launch_id });
  const reloaded = await open(undefined, [], 'reload');
  await reloaded.choose(next.text);
  assert.equal(title, '🤖 Follow up manually');
  tab++;
  await reloaded.choose('Clear');
  await reloaded.choose(another.text);
  assert.equal(title, 'Different selection');
});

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

test('individual dispatch owners get chat answer and verification guidance without queue cost rules', async t => {
  const { cli, open, temp } = kittySession(t);
  cli('agent', 'create', '--text=Demo', '--tag=Project');
  const owner = await open(undefined);
  const manager = owner.ctx.sessionManager.getSessionId();
  const prompt = async (client: typeof owner) => {
    const options: any = { customPrompt: 'Preset' };
    await client.handlers.get('before_agent_start')!({ systemPromptOptions: options }, client.ctx);
    return options.sections?.pinote_manager;
  };
  assert.equal(await prompt(owner), undefined);
  const inbox = LocalStore.open(join(temp, 'data', 'pinote', 'notes.db'), true)!;
  t.after(() => inbox.close());
  inbox.reserve('launch', 1, 'assigned', manager);
  const rule = await prompt(owner);
  assert.match(rule, /explicit human answer.*pinote agent reply.*--launch-id.*--reply-to.*--expected-updated-at/);
  assert.match(rule, /manual takeover.*settled.*exited.*tests, review and available CI.*acceptance to the human/);
  assert.doesNotMatch(rule, /worker_cost_label/);
  const resumed = await open(undefined, owner.entries, 'startup', '', 'tui', manager);
  assert.equal(await prompt(resumed), rule);
});

test('new and resumed queue Managers get summary rules and the settled worker estimate', async t => {
  const { cli, open, temp } = kittySession(t);
  writeFileSync(join(temp, 'kitty'), '#!/bin/sh\necho 42\n', { mode: 0o700 });
  writeFileSync(join(temp, 'pi'), '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  const file = join(temp, 'option 1.png');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAABmJLR0QA/wD/AP+gvaeTAAAAFklEQVQYlWOcbfaJgRTARJLqUQ1EAgC8oQHTVrbvYwAAAABJRU5ErkJggg==';
  writeFileSync(file, Buffer.from(png, 'base64'));
  const hash = createHash('sha256').update(Buffer.from(png, 'base64')).digest('hex');
  const table = `| Design ![selected][choice] | Notes |\n| --- | --- |\n\n[choice]: pinote:sha256-${hash} "Option 1"`;
  const task = cli('agent', 'create', '--text', table, '--tag=Project', '--folder', join(temp, 'project'), '--preview', file);
  assert.equal(task.text, table, 'The visible table image already references the selected PNG');
  unlinkSync(file);
  const id = String(task.id);
  const assigned = cli('agent', 'assign', id, '--expected-updated-at', task.updated_at);
  const inbox = LocalStore.open(join(temp, 'data', 'pinote', 'notes.db'), true)!;
  t.after(() => inbox.close());
  const prompt = async (client: Awaited<ReturnType<typeof open>>, options: any = {}) => {
    await client.handlers.get('before_agent_start')!({ systemPromptOptions: options }, client.ctx);
    return options;
  };
  process.env.PINOTE_QUEUE_MANAGER = inbox.startManager().token;
  const owner = await open(undefined);
  const manager = owner.ctx.sessionManager.getSessionId();
  process.env.PI_SESSION_ID = manager;
  const preview: any[] = [];
  owner.events.emit('system-prompt:preview-v1', { selectedTools: [], customPrompt: true, reply: (value: unknown) => preview.push(value) });
  const rule = (await prompt(owner)).promptGuidelines.at(-1);
  assert.deepEqual(preview, [{ path: join(import.meta.dirname, '../index.ts'), section: 'pinote_manager', content: rule }]);
  const sources: any[] = [];
  owner.events.emit('context:sources-v1', { reply: (value: unknown) => sources.push(value) });
  assert.equal(sources[0].rules[rule], 'Manager instructions');
  assert.match(rule, /Omit worker costs and usage notices from chat updates and completion reports.*30 words/);
  assert.doesNotMatch(rule, /worker_cost_label|usage unavailable|CLI adds/i);
  assert.match(rule, /Preview:.*Verification:/);
  assert.match(rule, /pinote --version.*0\.60\.0\+.*--tag TAG --related-task-id SOURCE --preview FILE.*agent attach ID --expected-updated-at REV.*older versions/);
  assert.match(rule, /explicit human answer.*pinote agent reply.*--launch-id.*--reply-to.*--expected-updated-at/);
  assert.match(rule, /manual takeover.*settled.*exited.*tests, review and available CI.*acceptance to the human/);
  const launch = JSON.parse(execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['kitty', id, '--dispatch', '--expected-updated-at', assigned.updated_at],
    { encoding: 'utf8', env: { ...process.env, PATH: temp + ':' + process.env.PATH, KITTY_LISTEN_ON: 'unix:@isolated' } }));
  delete process.env.PI_SESSION_ID;
  // Opening the worker here disconnects the Manager before the result arrives.
  const worker = await open({ dispatch: true, task_id: task.id, updated_at: assigned.updated_at, launch_id: launch.launch_id });
  assert.ok(!(await prompt(worker)).promptGuidelines.includes(rule));
  assert.equal(readFileSync(join(imageDirectory(temp), hash), 'base64'), png);
  assert.deepEqual(worker.cards()[0].images[hash], { mime: 'image/png', data: png });
  worker.ctx.sessionManager.getEntries = () => worker.entries;
  const message = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done. Cost $99' }], usage: { cost: { total: 0.12345 } } };
  await worker.handlers.get('agent_start')!({}, worker.ctx);
  worker.entries.push({ type: 'message', message });
  await worker.handlers.get('message_end')!({ message }, worker.ctx);
  await worker.handlers.get('agent_settled')!({ aborted: false }, worker.ctx);
  process.env.PINOTE_QUEUE_MANAGER = inbox.startManager(manager).token;
  const resumed = await open(undefined, owner.entries, 'startup', '', 'tui', manager);
  process.env.PI_SESSION_ID = manager;
  assert.equal((await prompt(resumed, { customPrompt: 'Preset' })).sections.pinote_manager, rule);
  assert.ok((await prompt(resumed, { forceSystemPrompt: 'Forced' })).forceSystemPrompt.includes(rule));
  const response = cli('response', id, '--json');
  assert.equal(response.estimated_worker_cost_usd, 0.12345);
  assert.equal(response.worker_cost_label, 'Estimated worker cost: $0.12345 USD');
  assert.equal(cli('response', id, '--json').worker_cost_label, response.worker_cost_label);
  const rev = cli('agent', 'get', id).updated_at;
  assert.equal(response.events.at(-1).outcome, 'exited', 'opening the resumed Manager quit the test worker');
  const details = 'Preview: Open demo.\nVerification: Checked delivery, tests and review; no CI.';
  const report = cli('agent', 'complete', id, '--expected-updated-at', rev, '--message', 'Fixed.\n\n' + details);
  assert.equal(report.agent_report, 'Fixed.\n\n' + details);
  const accepted = execFileSync(join(dirname(process.env.PINOTE_NOTE_COMMAND!), 'pinote-electron-backend'), [], {
    input: JSON.stringify({ protocol: 1, operation: 'agent_action', params: { id: task.id, revision: report.updated_at, action: 'accept' } }),
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(accepted).ok, true);
  const saved = cli('agent', 'get', id);
  assert.equal(saved.state, 'done');
  assert.equal(saved.agent_report, report.agent_report);
  const closed = cli('response', id, '--json');
  assert.equal(closed.status, 'closed');
  assert.equal(closed.launch_id, launch.launch_id);
  assert.equal(closed.estimated_worker_cost_usd, response.estimated_worker_cost_usd);
  assert.equal(closed.worker_cost_label, response.worker_cost_label);
  const ordinary = await open(undefined);
  assert.ok(!(await prompt(ordinary)).promptGuidelines.includes(rule));
});

test('replacement workers get only the claimed Request changes feedback in their initial task context', async (t) => {
  const { cli, open, temp } = kittySession(t);
  delete process.env.PI_SESSION_ID;
  writeFileSync(join(temp, 'kitty'), '#!/bin/sh\necho 42\n', { mode: 0o700 });
  writeFileSync(join(temp, 'pi'), '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  const task = cli('agent', 'create', '--text=Original task\n\nKeep the original scope.', '--tag=Project', '--folder', join(temp, 'project'));
  const unrelated = cli('add', '--json', '--', 'Unrelated task');
  const id = String(task.id);
  const revision = () => cli('agent', 'get', id).updated_at;
  const action = (name: string, message?: string) => cli('agent', name, id, '--expected-updated-at', revision(), ...(message ? ['--message', message] : []));
  const review = (action: 'changes' | 'reply', message: string) => {
    const output = execFileSync(join(dirname(process.env.PINOTE_NOTE_COMMAND!), 'pinote-electron-backend'), [], {
      input: JSON.stringify({ protocol: 1, operation: 'agent_action', params: { id: task.id, revision: revision(), action, message } }), encoding: 'utf8',
    });
    const response = JSON.parse(output);
    assert.equal(response.ok, true);
    return response.result.revision;
  };
  const contents = (entries: any[]): string[] => entries.filter(entry => entry.customType === 'pinote-context').map(entry => entry.content);
  const prepareRun = async ({ handlers, ctx }: Awaited<ReturnType<typeof open>>) => {
    await handlers.get('before_agent_start')!({ systemPromptOptions: {} }, ctx);
  };
  const launch = async (feedback: string) => {
    action('complete', 'Earlier worker report');
    const updated_at = review('changes', feedback);
    const receipt = JSON.parse(execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['kitty', id, '--dispatch', '--expected-updated-at', updated_at], {
      encoding: 'utf8', env: { ...process.env, PATH: temp + ':' + process.env.PATH, KITTY_LISTEN_ON: 'unix:@isolated' },
    }));
    assert.equal(receipt.outcome, 'launched');
    return open({ dispatch: true, task_id: task.id, updated_at, launch_id: receipt.launch_id });
  };
  action('assign'); action('work');
  action('needs-input', 'Which platform?'); review('reply', 'Earlier answer');
  const feedback = 'Also test <macOS> & Linux.\nPreserve existing behavior.';
  const worker = await launch(feedback);
  await prepareRun(worker);
  const content = contents(worker.entries);
  assert.equal(content.length, 1, 'Startup and the first run share one snapshot');
  assert.deepEqual(JSON.parse(content[0]).task,
    { id: task.id, createdBy: 'agent', text: task.text, tag: task.tag, state: 'in_progress', fields: {}, requestChangesFeedback: feedback });
  assert.doesNotMatch(content[0], /<macOS>|Earlier answer|Earlier worker report/);
  assert.deepEqual(worker.userMessages, []);
  assert.deepEqual(worker.editor.writes, []);

  action('needs-input', 'Which version?'); review('reply', 'A later answer');
  await prepareRun(worker);
  const latest = contents(worker.entries).at(-1)!;
  assert.equal(JSON.parse(latest).task.id, task.id);
  assert.equal(JSON.parse(latest).task.requestChangesFeedback, undefined);
  assert.doesNotMatch(latest, /A later answer/);

  const large = '<&🌱\n'.repeat(7000) + 'feedback tail';
  const replacement = await launch(large);
  const [delivered] = contents(replacement.entries);
  assert.ok(delivered.length <= 64_000 && delivered.length > 63_000, 'Budget is measured after JSON escaping');
  assert.doesNotMatch(delivered, /[<&]|feedback tail|macOS|A later answer/);
  const cut = JSON.parse(delivered).task;
  assert.equal(cut.text, task.text);
  assert.equal(cut.requestChangesFeedback, [...large].slice(0, [...cut.requestChangesFeedback].length).join(''));
  assert.match(cut.requestChangesFeedbackTruncated, new RegExp(`first ${[...cut.requestChangesFeedback].length} of ${[...large].length} characters.*note agent get ${id}`));
  assert.ok(JSON.stringify(replacement.selection()).length < 8192);
  assert.doesNotMatch(JSON.stringify(replacement.selection()), /🌱/, 'Worker state does not hold feedback text');

  cli('agent', 'update', id, '--expected-updated-at', revision(), '--set-json', JSON.stringify({ Next: 'Check the handoff' }));
  await prepareRun(replacement);
  const update = JSON.parse(contents(replacement.entries).at(-1)!).task;
  assert.equal(update.fields.Next, 'Check the handoff');
  assert.equal(update.requestChangesFeedback, undefined, 'A changed truncation notice is not new feedback');
  assert.equal(update.text, undefined);

  const turn = async (child: string, takeover?: [string, object]) => {
    await replacement.handlers.get('agent_start')!({}, replacement.ctx);
    if (child === 'assigned') assert.equal(preview()?.partial, true, 'A run without its Pi Child report is a lower bound');
    if (takeover) await replacement.handlers.get(takeover[0])!(takeover[1], replacement.ctx);
    replacement.entries.push({ type: 'custom', customType: 'pi-child-stats', id: child, data: { tasks: [{ taskId: 1, cost: 0.5 }] } });
    await replacement.handlers.get('agent_settled')!({ aborted: false }, replacement.ctx);
  };
  const preview = () => {
    const store = new DatabaseSync(join(temp, 'data/pinote/notes.db'), { readOnly: true });
    try { return LocalStore.desktopCosts(store, join(temp, 'data/pinote/notes.db'), false)?.taskChildren?.[id]; } finally { store.close(); }
  };
  await turn('assigned');
  const before = preview();
  await turn('taken over', ['user_bash', { command: 'ls' }]);
  await turn('private');
  assert.deepEqual([before, preview()], [false, true].map(partial => ({ count: 1, usd: 0.5, partial })), 'The preview shows a lower bound once Pi Child work goes unrecorded');
  assert.deepEqual(LocalStore.taskChildren(join(temp, 'data/pinote/notes.db')), { [id]: { count: 1, usd: 0.5, partial: false } }, 'Private turns after a takeover are not counted');

  const fork = await open(undefined, structuredClone(replacement.entries), 'fork');
  await prepareRun(fork);
  assert.deepEqual(JSON.parse(contents(fork.entries).at(-1)!), { service: 'pinote', task: null }, 'A fork cannot fetch the worker task');
  const ordinary = await open({ task_id: unrelated.id, updated_at: unrelated.updated_at });
  const [other] = contents(ordinary.entries);
  assert.equal(JSON.parse(other).task.id, unrelated.id);
  assert.doesNotMatch(other, /requestChangesFeedback|🌱/);
});
