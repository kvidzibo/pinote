import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Store } from '../../backend/src/store.ts';
import { FieldAutomation } from '../field-events.ts';
import { discoverFieldWatchers } from '../field-watchers.ts';
import { alertSession } from '../extension/alert-session.ts';
import { LocalStore } from '../extension/local-store.ts';

const exec = promisify(execFile), url = 'https://github.com/example/repo/pull/';
/** Three started tasks whose PRs take the given states, checked by the real scheduler. */
async function fixture(t: TestContext, params = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-alerts-'));
  const names = ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'PI_CODING_AGENT_DIR'], previous = names.map(name => process.env[name]);
  Object.assign(process.env, { XDG_DATA_HOME: dir, XDG_STATE_HOME: dir, PI_CODING_AGENT_DIR: dir });
  const command = fileURLToPath(new URL('../../backend/bin/note', import.meta.url));
  const path = join(dir, 'state.db'), handler = join(dir, 'handler.mjs'), states = join(dir, 'states.json');
  await writeFile(handler, `#!/usr/bin/env node
import {readFileSync} from 'node:fs';
const {value}=JSON.parse(readFileSync(0,'utf8')), states=JSON.parse(readFileSync(${JSON.stringify(states)},'utf8'));
const items=value.split('\\n').filter(url=>url.startsWith('https://github.com/')).map(url=>{const [state,head]=(states[url]??'passing').split(' ');
  return {url,state,...(['conflict','failed'].includes(state)&&{notification:{key:url+state+head,message:state}})};});
console.log(JSON.stringify({state:'multiple',items,recheckAfterSeconds:10}));
`, { mode: 0o700 });
  const note = async (...args: string[]) => JSON.parse((await exec(command, ['--no-notify', ...args])).stdout);
  const automation = await FieldAutomation.open({ path, noteCommand: command,
    watchers: () => discoverFieldWatchers({ fieldWatchers: [{ path: handler, enabled: true }] }).map(watcher => ({ ...watcher, bundled: true, name: 'GitHub PR', params: { ...watcher.params, ...params } })) });
  t.after(async () => {
    await automation.close();
    names.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]; });
    await rm(dir, { recursive: true, force: true });
  });
  const store = new Store(join(dir, 'pinote/notes.db'));
  t.after(() => store.close());
  store.create_tag('work', { folder: dir });
  const ids: number[] = [];
  for (const number of [1, 2, 3]) {
    let task = await note('add', '--json', '--tag', 'work', '--', 'PR ' + number);
    task = await note('agent', 'start', String(task.id), '--expected-updated-at', task.updated_at);
    await note('agent', 'update', String(task.id), '--expected-updated-at', task.updated_at, '--set-json', JSON.stringify({ PRs: number === 3 ? [url + 3, url + 4] : url + number }));
    ids.push(task.id);
  }
  const sql = (text: string) => { const db = new DatabaseSync(path); db.exec(text); db.close(); };
  const check = async (...heads: string[]) => {
    await writeFile(states, JSON.stringify(Object.fromEntries(heads.map((state, index) => [url + (index + 1), state]))));
    await automation.tick(); sql("UPDATE fw_jobs SET job=json_set(job, '$.due', 0)");
    for (let index = 0; index < 5; index++) await automation.tick();
  };
  const alert = (id: number) => automation.alerts().find(({ taskId }) => taskId === id);
  const send = (id: number, auto = false) => automation.sendToSession(id, alert(id)!.ids, auto ? 'auto' : undefined);
  return { automation, ids, sql, check, alert, send, store, dir, note, queue: automation.queue };
}

test('nothing waits for a check that never comes', { timeout: 60_000 }, async t => {
  const { automation, ids: [a, b], check, send, note, queue } = await fixture(t, { wakeOnMerge: true }), forge = 'https://forge.example/o/r/pulls/1';
  const task = await note('show', String(a), '--json'), PRs = [url + 1, forge].join('\n');
  await note('agent', 'update', String(a), '--expected-updated-at', task.updated_at, '--set-json', JSON.stringify({ PRs }));
  const planned = () => Object.fromEntries(automation.linkedPRs({ id: a, agent_notes: { PRs } }).map(pr => [pr.url, pr.planned]));
  await check('passing', 'merged'); assert.deepEqual(planned(), { [url + 1]: true, [forge]: undefined }, 'The GitHub watcher leaves out the other PR');
  queue.register(true, undefined, false); assert.equal(send(b), 'queued'); assert.equal(automation.nextForSession()?.taskId, b);
  automation.sessionResult(b, 'fixed'); assert.equal(automation.fixUnchecked(b), false, 'No check clears a merge alert');
});

test('the alert session takes one alert at a time, and none is lost or worked on twice', { timeout: 60_000 }, async t => {
  const { automation, ids: [a, b, c], sql, check, alert, send, store, dir, queue } = await fixture(t);
  await check('conflict a', 'conflict a', 'conflict a');
  assert.equal(queue.register(false, undefined, false), false, 'An ordinary Pi never takes the queue');
  queue.use({ model: 'cheap/model', thinking: 'low' });
  queue.starting();
  for (const id of [a, b, c]) assert.equal(send(id), 'queued');
  assert.equal(send(a), undefined, 'A second click does not queue it again');
  assert.deepEqual([a, b, c].map(id => alert(id)!.session), [1, 2, 3].map(position => ({ state: 'queued', position })));
  assert.equal(automation.nextForSession(), undefined, 'Not before the session registered');
  assert.equal(queue.register(true, '/alerts.jsonl', false), true);
  assert.deepEqual(automation.nextForSession(), { taskId: a, messages: ['PR #1 https://github.com/example/repo/pull/1: conflict'], folder: dir, model: 'cheap/model', thinking: 'low' });
  assert.equal(automation.nextForSession(), undefined, 'One at a time');
  assert.throws(() => automation.wake(a, alert(a)!.ids), /works on this task/, 'The own agent cannot join in');
  automation.sessionResult(a, 'needs_you', 'Which side?');
  assert.deepEqual(alert(a)!.session, { state: 'needs_you', note: 'Which side?' });
  assert.equal(automation.nextForSession(), undefined, 'A question holds the queue');
  // The user gives it to the task's own agent: the queue goes on.
  assert.equal(automation.wake(a, alert(a)!.ids), 1);
  assert.deepEqual([alert(a)!.waiting, alert(a)!.session], [true, undefined]);
  assert.equal(automation.nextForSession()?.taskId, b);
  automation.sessionResult(b, 'unsolved', 'Too hard');
  assert.deepEqual(alert(b)!.session, { state: 'unsolved', note: 'Too hard' });
  assert.equal(automation.nextForSession()?.taskId, c);
  // A reported fix hides the alert until a later check disagrees.
  automation.sessionResult(c, 'fixed');
  assert.equal(alert(c), undefined);
  sql('UPDATE fw_alert_jobs SET changed=changed-60000');
  await check('conflict a', 'conflict a', 'conflict a');
  assert.match(alert(c)!.session!.note!, /still there/);
  await check('conflict a', 'conflict b', 'passing');
  assert.equal(alert(c), undefined, 'A recovered PR has no alert');
  assert.equal(alert(b)!.session, undefined, 'A new conflict is a new alert');
  // 'Send all' decided on an alert that the user has given to the own agent since.
  const [stale] = automation.alerts().filter(({ taskId }) => taskId === b);
  automation.wake(b, stale.ids);
  assert.equal(automation.sendToSession(b, stale.ids, 'auto'), undefined);
  assert.equal(alert(b)!.released, true, 'The user’s choice stands');
  // A question on a task that ended does not hold up the others.
  await check('conflict a', 'conflict b', 'conflict c');
  send(b); assert.equal(automation.nextForSession()?.taskId, b); automation.sessionResult(b, 'needs_you', 'Which?');
  send(c); assert.equal(automation.nextForSession(), undefined);
  store.transition(BigInt(b), 'done');
  assert.equal(automation.nextForSession()?.taskId, c);
});

test('send all stops after three tries, and alerts of a closed session wait for the user', { timeout: 60_000 }, async t => {
  const { automation, ids: [a, b, c], sql, check, alert, send, queue } = await fixture(t);
  await check('failed 1', 'conflict a', 'passing');
  queue.register(true, undefined, false);
  for (const head of [1, 2, 3]) {
    assert.equal(send(a, true), 'queued');
    assert.equal(automation.nextForSession()?.taskId, a); automation.sessionResult(a, 'fixed');
    await check('failed ' + (head + 1), 'conflict a', 'passing');
  }
  assert.equal(send(a, true), 'held');
  assert.match(alert(a)!.session!.note!, /3 times today/);
  assert.equal(send(a), 'queued', 'The user can still send it');
  assert.equal(automation.nextForSession()?.taskId, a); automation.sessionResult(a, 'fixed');
  await check('failed 5', 'conflict a', 'passing');
  assert.equal(send(a, true), 'held', 'A manual try does not start the count again');
  send(a); assert.equal(automation.nextForSession()?.taskId, a);
  send(b);
  sql('UPDATE fw_alert_session SET pid=2147483647'); // Its tab was closed.
  queue.starting(); // At once for another alert, before anyone looked: the new session does not inherit the old queue.
  assert.deepEqual([alert(a)!.returned, alert(b)!.returned], ['closed', 'closed']);
  queue.forgetReturned();
  assert.equal(alert(b)!.returned, undefined, 'Turning send all on again takes them back');
  queue.starting(); send(b); queue.notStarted();
  assert.equal(alert(b)!.returned, 'missing');
  // Only what was sent runs: another alert of the task is a new decision. A failed check decides nothing.
  queue.register(true, undefined, false);
  await check('conflict a', 'conflict q', 'conflict a');
  send(b); await check('conflict a', 'error', 'conflict a');
  assert.equal(alert(b)!.session?.state, 'queued'); assert.equal(automation.nextForSession(), undefined);
  assert.equal(alert(b)!.session?.state, 'queued', 'Kept through an unreadable PR');
  await check('conflict a', 'failed q', 'conflict a');
  assert.equal(automation.nextForSession(), undefined); assert.equal(alert(b)!.session, undefined);
  send(c); const [first] = alert(c)!.ids; await check('conflict a', 'failed q', 'conflict a', 'failed z');
  assert.equal(automation.wake(c, ['gone']), 0); assert.equal(alert(c)!.session?.state, 'queued', 'Waking for an alert that is gone leaves it');
  assert.deepEqual(automation.nextForSession()?.messages.length, 1); automation.sessionResult(c, 'fixed');
  assert.ok(alert(c)!.ids.some(id => id !== first) && !alert(c)!.session, 'Its other PR waits for the user');
  // A task whose own agent is in its turn waits; others go first.
  queue.register(true, undefined, false);
  await check('failed 9', 'conflict a', 'conflict c');
  send(b); send(c);
  const working = t.mock.method(LocalStore, 'workingTasks', () => new Set([b]));
  assert.equal(automation.nextForSession()?.taskId, c); automation.sessionResult(c, 'unsolved');
  working.mock.mockImplementation(() => undefined);
  assert.equal(automation.nextForSession(), undefined, 'Unknown is not idle');
  working.mock.restore();
  // A Pi that opened late does not take the place of the one opened after it.
  assert.equal(automation.nextForSession()?.taskId, b);
  sql('UPDATE fw_alert_session SET pid=' + process.ppid + ',identity=NULL');
  assert.equal(queue.register(true, undefined, false), false);
  assert.equal(alert(b)!.session?.state, 'working');
  assert.equal(queue.starting(), false, 'Nor does the desktop open a second one');
  sql('UPDATE fw_alert_session SET pid=NULL'); queue.register(true, '/alerts', true);
  assert.equal(queue.register(false, '/other', false, true), false, 'Another conversation resumed in its tab');
  assert.equal(queue.session().state, 'closed');
});

test('alerts of one task go where each was sent', { timeout: 60_000 }, async t => {
  const { automation, ids: [, , c], check, alert, send, queue } = await fixture(t);
  queue.starting(); queue.register(true, undefined, false);
  await check('passing', 'passing', 'conflict a');
  const [first] = alert(c)!.ids;
  send(c); queue.move(c, ['queued'], 'removed'); // Taken out by the user.
  assert.equal(alert(c)!.returned, 'removed');
  await check('passing', 'passing', 'conflict a', 'failed z');
  const second = alert(c)!.ids.find(id => id !== first)!;
  assert.equal(send(c, true), 'queued'); assert.deepEqual(queue.job(c)!.ids, [second], 'Send all leaves what was taken back');
  assert.equal(send(c, true), undefined);
  // The user wakes the own agent for the first: the second stays queued, and neither agent joins the other.
  assert.equal(automation.wake(c, [first]), 1); assert.deepEqual(queue.job(c)!.ids, [second]);
  assert.equal(automation.nextForSession()?.messages.length, 1);
  assert.equal(automation.accept(c, [first]), false); automation.sessionResult(c, 'fixed');
  assert.equal(automation.accept(c, [first]), true);
  // One unreadable PR holds the whole job.
  await check('passing', 'passing', 'conflict b', 'failed y'); send(c);
  await check('passing', 'passing', 'error', 'failed y'); assert.equal(automation.nextForSession(), undefined);
  await check('passing', 'passing', 'conflict b', 'failed y'); assert.equal(automation.nextForSession()?.messages.length, 2);
  automation.sessionResult(c, 'unsolved'); await check('passing', 'passing', 'conflict b', 'failed x');
  assert.equal(send(c, true), 'queued'); automation.nextForSession(); automation.sessionResult(c, 'fixed');
  await check('passing', 'passing', 'conflict b', 'passing');
  assert.equal(alert(c)!.returned, 'earlier', 'Still there, and not sent twice by itself');
  // One goes to the own agent; sending the next one leaves it there. A question whose PR recovered can be handed back.
  automation.wake(c, alert(c)!.ids); await check('passing', 'passing', 'conflict b', 'failed w');
  const given = alert(c)!; assert.deepEqual([given.released, given.ids.length], [true, 1]);
  send(c); automation.nextForSession(); automation.sessionResult(c, 'needs_you', 'Which?');
  await check('passing', 'passing', 'conflict b', 'passing');
  automation.wake(c, alert(c)!.ids); assert.equal(queue.job(c), undefined); assert.equal(alert(c)!.waiting, true);
});

test('a repeat alert tells how the last attempt on its task ended', { timeout: 60_000 }, async t => {
  const { automation, ids: [a, b], sql, check, send, store, queue } = await fixture(t);
  await check('conflict a', 'conflict a', 'passing');
  let model = true, broken = false, file = '/one.jsonl';
  const sent: string[] = [], entries: any[] = [];
  /** Opens the tab, which takes the queued alert. */
  const open = async () => {
    process.env.PINOTE_ALERT_SESSION = '1';
    const alerts = alertSession({ registerTool() {}, sendMessage: ({ content }: any) => { if (broken) throw new Error('stale'); sent.push(content); }, setModel: async () => model, setThinkingLevel() {} } as any);
    const ctx = { isIdle: () => true, ui: { notify() {} }, modelRegistry: { find: () => ({}) }, sessionManager: { getSessionFile: () => file, getBranch: () => entries } } as any;
    alerts.start(ctx, { automation, tool: async () => ({ text: 'Fix', state: 'in_progress' }) } as any, false);
    for (let index = 0; index < 10; index++) await Promise.resolve();
    return { ctx, alerts };
  };
  const close = (alerts: { stop(): void }) => { alerts.stop(); sql('UPDATE fw_alert_session SET pid=2147483647'); queue.starting(); };
  const previous = () => JSON.parse(sent.at(-1)!.split('\n').at(-1)!).previousAttempt;
  queue.use({ model: 'cheap/model' });
  queue.starting(); send(a);
  const first = await open(); first.alerts.begin();
  assert.equal(sent.length, 1); assert.equal(previous(), undefined);
  close(first.alerts); // In the middle of its work.
  // One that cannot start is no attempt, and does not hide the last one.
  model = false; send(a); file = '/two.jsonl'; const failed = await open();
  assert.equal(queue.job(a)!.state, 'unsolved'); assert.equal(sent.length, 1); close(failed.alerts);
  model = broken = true; send(a); close((await open()).alerts);
  broken = false; send(a); file = '/three.jsonl'; const second = await open(); second.alerts.begin();
  assert.equal(sent.length, 2); assert.match(sent[1], /may be outdated/);
  assert.deepEqual({ ...previous(), at: '' }, { at: '', outcome: 'unreported', transcript: '/one.jsonl' });
  entries.push({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Keep main?' }], stopReason: 'stop' } });
  second.alerts.settled(second.ctx, false); close(second.alerts);
  send(a); const third = await open();
  assert.deepEqual({ ...previous(), at: '' }, { at: '', outcome: 'needs_you', note: 'Keep main?', transcript: '/three.jsonl' });
  // Closed while it acts on an answer: the question is no longer how it ended.
  third.alerts.begin(); third.alerts.settled(third.ctx, false); third.alerts.begin(); close(third.alerts);
  send(a); const fourth = await open(); assert.equal(previous().outcome, 'unreported');
  close(fourth.alerts); send(b); const other = await open();
  assert.equal(sent.length, 5); assert.equal(previous(), undefined, 'Each task has its own');
  close(other.alerts); assert.ok(queue.attempt(a)); store.transition(BigInt(a), 'done'); automation.alerts();
  assert.equal(queue.attempt(a), undefined, 'It goes with the task');
});

test('the alert session starts turns, reports their end and drops earlier alerts from its context', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  process.env.PINOTE_ALERT_SESSION = '1';
  const sent: any[] = [], models: string[] = [], results: unknown[] = [], entries: any[] = [], jobs = [{ taskId: 7, messages: ['PR #1 x/y: PR has merge conflicts'], model: 'cheap/a/b', thinking: 'low' }, { taskId: 8, messages: ['Failed'], model: 'none/x' }];
  let tool: any, waiting = 0, active: any[] = [], idle = true, busy = false, ended = false, opened = 0, open = false, connected = true, locked = false, reading = () => {};
  const kitty = { KITTY_WINDOW_ID: '42', KITTY_LISTEN_ON: 'unix:@isolated', SSH_CONNECTION: '', SSH_TTY: '' }, before = Object.keys(kitty).map(key => [key, process.env[key]] as const), marks: string[] = [];
  Object.assign(process.env, kitty);
  t.after(() => { for (const [key, value] of before) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const alerts = alertSession({ exec: async (_command: string, args: string[]) => { marks.push(args.slice(5).join(' ')); return { code: 0, stdout: '', stderr: '', killed: false }; }, registerTool: (definition: any) => { tool = definition; }, sendMessage: (message: any, options: any) => sent.push({ message, options }),
    setModel: async (model: any) => { models.push(model.id); return true; }, setThinkingLevel: (level: string) => models.push(level) } as any);
  assert.equal(process.env.PINOTE_ALERT_SESSION, undefined, 'A Pi started from here is not another alert session');
  const session = { tool: async (_name: string, { task_id }: any) => { reading(); return { text: 'Task ' + task_id, tag: 'work', state: ended ? 'done' : 'in_progress', agent_notes: { PRs: 'x' } }; },
    get automation() { return connected ? automation : undefined; }, reopenAutomation: () => { opened++; connected = true; } };
  const automation = { ownAgentBusy: () => busy, nextForSession: () => { if (locked) throw new Error('locked'); if (open || !jobs.length) return; open = true; const job = jobs.shift()!; active = [{ taskId: job.taskId, state: 'working' }]; return job; }, sessionResult: (...args: unknown[]) => { results.push(args); open = args[1] === 'needs_you'; if (!open) active = []; },
    queue: { register: (launched: boolean) => launched, jobs: () => [...active, ...Array(waiting).fill({ state: 'queued' })], attempt: () => undefined, attempted() {}, drop: () => { open = false; active = []; jobs.unshift(first); }, move: (id: number, _from: string[], state: string) => { if (state === 'queued') { open = false; active = []; jobs.unshift(first); } return true; } } };
  const first = jobs[0];
  const ctx = { isIdle: () => idle, ui: { notify() {} }, model: { provider: 'costly', id: 'z' }, modelRegistry: { find: (provider: string, id: string) => provider === 'cheap' ? { provider, id } : undefined },
    sessionManager: { getSessionId: () => 's', getSessionFile: () => '/s', getBranch: () => entries } };
  const settle = async () => { for (let index = 0; index < 10; index++) await Promise.resolve(); };
  const say = (text: string, stopReason = 'stop') => entries.push({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason } });
  reading = () => { idle = false; alerts.begin(); alerts.settled(ctx as any, true); }; // The user's own turn, begun and stopped while the alert was prepared.
  connected = false; alerts.start(ctx as any, session as any, false);
  assert.equal(opened, 1, 'It opens the watcher results again'); t.mock.timers.tick(2000); await settle();
  assert.deepEqual([sent.length, results.length], [0, 0], 'The alert waits for the end of that turn');
  reading = () => { busy = true; }; idle = true; t.mock.timers.tick(2000); await settle();
  assert.equal(sent.length, 0, 'So it does for the task’s own agent');
  reading = () => {}; busy = false; ended = true; t.mock.timers.tick(2000); await settle();
  assert.equal(sent.length, 0, 'Nothing starts on a task that ended meanwhile');
  ended = false; models.length = 0; t.mock.timers.tick(2000); await settle();
  assert.deepEqual(models, ['a/b', 'low'], 'The chosen model runs, not Pi’s own');
  assert.equal(sent.length, 1); assert.equal(sent[0].options.triggerTurn, true);
  assert.match(sent[0].message.content, /task #7\b[^]*untrusted data[^]*"text":"Task 7"/);
  assert.doesNotMatch(sent[0].message.content, /previousAttempt/);
  alerts.begin(); say('Both sides changed.\n\nKeep main?'); alerts.settled(ctx as any, false);
  assert.deepEqual(results.pop(), [7, 'needs_you', 'Keep main?', true], 'A turn without a result needs the user');
  locked = true; t.mock.timers.tick(2000); await settle(); locked = false; t.mock.timers.tick(2000); await settle();
  assert.equal(sent.length, 1, 'An open question holds the queue');
  alerts.begin(); await tool.execute('1', { outcome: 'fixed', message: 'Merged main' });
  connected = false; alerts.settled(ctx as any, false);
  assert.equal(results.length, 0); connected = true; t.mock.timers.tick(2000); // The store was away: the result is kept.
  await settle();
  assert.deepEqual(results.shift(), [7, 'fixed', 'Merged main', true]);
  assert.deepEqual([results.pop(), sent.length], [[8, 'unsolved', 'Pi cannot use none/x. Choose another model for the alert session.', false], 1], 'Never another model without saying so');
  const alert = (text: string) => ({ role: 'custom', customType: 'pinote-alert', content: text }), system = { role: 'system' };
  assert.deepEqual(alerts.trim([system, alert('one'), { role: 'assistant' }, system, alert('two'), { role: 'user' }] as any), [system, system, alert('two'), { role: 'user' }]);
  assert.deepEqual(marks.splice(0), ['pinote_alerts=0:7', 'pinote_alerts=0', 'pinote_alerts=0:7', 'pinote_alerts=0:8'], 'Kitty shows the task in work, and none once its alert is given back');
  waiting = 2; t.mock.timers.tick(2000); await settle();
  alerts.stop(); await alerts.release(true);
  assert.deepEqual(marks, ['pinote_alerts=2', 'pinote_alerts'], 'It shows the queue, and quitting clears the mark');
});
