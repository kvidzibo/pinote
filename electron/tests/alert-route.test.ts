import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { LocalStore } from '../../pi/extension/local-store.ts';
import { fixture } from '../../pi/tests/conflict-fixture.ts';
import { alertRouter, type AlertHost } from '../src/alert-route.ts';
import type { JudgeTask } from '../src/judge.ts';
import type { AlertSession } from '../src/protocol.ts';
import { sessionUse } from '../src/session-cache.ts';

const MINUTE = 60_000, GONE = 2147483647;
/** The router with real watchers and pull requests. Pi sessions are files and rows, as Pi leaves them. */
async function routed(t: TestContext, prs: (string | string[])[], saved: AlertSession = {}) {
  const f = await fixture(t, prs.map(pr => [pr].flat()));
  const settings: AlertSession = { auto: 'judge', model: 'cheap/model', ...saved }, off = new Set<number>(), log: string[] = [], notes: string[] = [], resumed: number[] = [], opened: string[] = [];
  let resume: { failed?: string } = {}, cancel: (() => void) | undefined, runs = 0;
  LocalStore.open(f.database, true)!.close();
  const local = (sql: string, ...values: (string | number | null)[]) => { const db = new DatabaseSync(f.database + '.local.db'); try { db.prepare(sql).run(...values); } finally { db.close(); } };
  const id = (task: number) => f.ids[task - 1], file = (task: number) => join(f.dir, `session-${task}.jsonl`);
  const ran = (task: number, started: number, finished: number | null) => local('INSERT INTO task_runs VALUES(?,?,?,?,NULL,?,?,NULL)', `run ${++runs}`, id(task), file(task), process.pid, started, finished);
  const host = (): AlertHost => ({
    alerts: () => f.automation.alerts().map(alert => ({ ...alert, open: true, agentBusy: false })), alertQueue: f.automation.queue,
    compareConflicts: (ids, auto) => f.automation.compareConflicts(ids, auto), dueConflicts: automatic => f.automation.dueConflicts(automatic),
    handOver: task => f.automation.handOver(task), sendToSession: (...args) => f.automation.sendToSession(...args) });
  const router = alertRouter({ database: f.database, host, settings: () => settings, ready: () => true,
    judged: () => new Map(f.ids.filter(task => !off.has(task)).map(task => [task, { id: task } as JudgeTask])),
    open: async () => { opened.push('session'); }, resume: async (task, _session, wanted) => { cancel?.(); if (!wanted()) return { failed: 'This is no longer wanted.' }; resumed.push(f.ids.indexOf(task.id) + 1); return resume; },
    sent() {}, note: (task, { why }) => notes.push(`${f.ids.indexOf(task) + 1}: ${why}`), log: line => log.push(line), failed: (text, error) => { throw new Error(text, { cause: error }); } });
  return { f, router, settings, off, log, notes, resumed, opened, id, ran, local,
    set resume(answer: { failed?: string }) { resume = answer; },
    /** What the user does while a session is being resumed. */
    set cancel(act: () => void) { cancel = act; },
    /** The task's own session stopped `idle` minutes ago. */
    session: (task: number, idle: number, tokens = 50_000, open = true) => {
      const at = Date.now() - idle * MINUTE;
      writeFileSync(file(task), [{ type: 'session', id: `s${task}` }, { type: 'message', id: 'a', parentId: null, message: { role: 'user' } },
        { type: 'message', id: 'b', parentId: 'a', message: { role: 'assistant', provider: 'bridge', model: 'large', stopReason: 'stop', timestamp: at, usage: { totalTokens: tokens } } }].map(entry => JSON.stringify(entry)).join('\n') + '\n');
      local('DELETE FROM task_sessions WHERE task_id=?', id(task)); local('INSERT INTO task_sessions VALUES(?,?,?,?,NULL,1,?)', id(task), `s${task}`, file(task), open ? process.pid : GONE, at);
      local('DELETE FROM task_runs WHERE task_id=?', id(task)); ran(task, at - MINUTE, at);
    },
    /** As if everything so far had happened this much earlier. */
    ago: (ms: number, task?: number) => { const of = task ? ` WHERE task_id=${id(task)}` : ''; f.sql(`UPDATE fw_alert_jobs SET changed=changed-${ms}${of}; UPDATE fw_alert_own SET given=given-${ms}${of}`); },
    given: (task: number) => f.automation.queue.own(id(task)).filter(({ failed }) => !failed).map(alert => alert.id),
    job: (task: number) => f.automation.queue.job(id(task)), alert: (task: number) => f.automation.alerts().find(({ taskId }) => taskId === id(task)),
    /** The own agent takes its alerts, works and stops, some minutes ago. */
    own: (task: number, ago = 2) => {
      const ids = f.automation.queue.own(id(task)).filter(({ failed }) => !failed).map(alert => alert.id); assert.ok(f.automation.accept(id(task), ids));
      f.sql(`UPDATE fw_alert_own SET given=${Date.now() - (ago + 2) * MINUTE} WHERE task_id=${id(task)}`); ran(task, Date.now() - (ago + 1) * MINUTE, Date.now() - ago * MINUTE);
    },
    agents: () => { const alerts = new Map(f.automation.alerts().map(alert => [alert.taskId, alert.session?.state])); return f.ids.map(task => alerts.get(task) === 'own' ? 'own' : alerts.get(task) === 'queued' ? 'session' : '-'); } };
}

test('Judge decides wakes a small session while it is cached, open or closed, and gives the rest to the alert session', { timeout: 120_000 }, async t => {
  const prs = [1, 2, 3, 4, 5, 6, 7].map(number => `repo#${number}`), r = await routed(t, prs), { f, router } = r;
  for (const pr of prs) { f.heads[pr] = 'a'.repeat(40); f.set(pr, 'failed'); }
  r.session(1, 12); r.session(2, 12, 200_000); r.session(3, 61); r.session(4, 59, 199_000, false); r.session(5, 1); r.session(6, 10); // The seventh has none.
  r.off.add(r.id(5)); LocalStore.recordInput(f.database, r.id(6), Date.now(), false);
  await f.check(); await router.route();
  assert.deepEqual(r.agents(), ['own', 'session', 'session', 'own', '-', '-', 'session']);
  assert.deepEqual(r.resumed, [4]); assert.equal(f.automation.nextForSession()?.taskId, r.id(2));
  assert.match(r.log.join('\n'), new RegExp(`alerts of task ${r.id(1)}: own agent;.*open session, size 50k of 200k, idle 12 of 60 min.*overlap none`));
  assert.match(router.waits(r.id(6))!, /typed/); assert.ok(!router.sends(r.alert(6)!), 'The user goes on there, or chooses'); assert.equal(router.waits(r.id(5)), undefined);
  assert.equal(r.alert(5)!.session, undefined, 'Judge is off: only marked');
  assert.ok(r.notes.some(note => /^1: Its own agent gets it/.test(note)) && r.notes.some(note => /^3: The alert session gets it.*61 min/.test(note)));
  // It waits for the turn that follows what the user typed, also while a background job goes on.
  r.ran(6, Date.now(), null); await router.route(); assert.match(router.waits(r.id(6))!, /works/); assert.ok(router.sends(r.alert(6)!));
  r.local('UPDATE task_runs SET finished=? WHERE finished IS NULL', Date.now() + 1); await router.route(); assert.equal(r.agents()[5], 'own');
  // Choosing an agent for one alert skips the rules.
  await router.send(r.id(5), r.alert(5)!.ids); assert.equal(r.agents()[4], 'session');

  // Its own agent takes the alert. Nobody else gets it before a check tells how that ended.
  assert.deepEqual([r.alert(1)!.session!.state, r.alert(1)!.waiting], ['own', true]);
  const taken = r.given(1); r.own(1, 0); await router.route();
  assert.deepEqual([r.alert(1)!.session!.state, r.alert(1)!.waiting], ['own', false]);
  r.ago(2 * MINUTE, 1); r.local('UPDATE task_runs SET finished=finished-? WHERE task_id=?', 2 * MINUTE, r.id(1)); await f.check(); await router.route();
  assert.equal(r.alert(1)!.session?.state, 'unsolved'); assert.equal(r.alert(1)!.session?.why, 'own'); assert.match(r.alert(1)!.session!.note!, /own agent stopped/);
  await router.route(); assert.equal(r.alert(1)!.session!.why, 'own', 'The user decides');
  // The same conversation can get it again, though it took it before.
  assert.equal(f.automation.wake(r.id(1), r.alert(1)!.ids, true), 1);
  const task = { id: r.id(1), state: 'in_progress', updated_at: '', agent_notes: { PRs: f.url('repo#1') } } as Parameters<typeof f.automation.notices>[0];
  assert.equal(f.automation.notices(task, taken).length, 1);

  // A session that cannot be resumed, or does not take the alert, leaves it to the alert session. That is no second try.
  r.resume = { failed: 'Kitty is closed' }; f.heads['repo#3'] = 'b'.repeat(40); f.set('repo#3', 'failed'); f.sql(`DELETE FROM fw_alert_jobs WHERE task_id=${r.id(3)}`); r.session(3, 5, 50_000, false);
  await f.check(); await router.route(); assert.equal(r.agents()[2], 'session'); assert.match(r.log.join('\n'), /handed over.*Kitty is closed/);
  r.resume = {}; f.heads['repo#4'] = '9'.repeat(40); f.set('repo#4', 'failed'); f.sql(`DELETE FROM fw_alert_own WHERE task_id=${r.id(4)}`); r.session(4, 9, 50_000, false); await f.check(); await router.route();
  assert.equal(r.agents()[3], 'own'); f.automation.wake(r.id(4), r.given(4), true); // The user chooses what the rules chose.
  r.ago(6 * MINUTE); r.local('UPDATE task_runs SET finished=finished-? WHERE task_id=?', 6 * MINUTE, r.id(6)); r.local('DELETE FROM task_input'); await router.route();
  assert.deepEqual(r.agents(), ['own', '-', 'session', 'own', 'session', 'session', 'session'], 'But not one the user gave it');
});

test('of overlapping conflicts the cache that ends first goes first, and each gets its agent at its turn', { timeout: 120_000 }, async t => {
  const prs = [1, 2, 3, 4, 5].map(number => `repo#${number}`), r = await routed(t, prs), { f, router } = r;
  prs.forEach((pr, index) => f.open(pr, { version: `pr ${index + 1}` })); f.main('repo', { version: '2' });
  // The fourth is cached, but too large to be woken: no reason to hurry.
  [90, 20, 40, 50, 30].forEach((idle, index) => r.session(index + 1, idle, index === 3 ? 300_000 : 50_000));
  await f.check();
  const order: string[] = [];
  for (let round = 0; round < 5; round++) {
    await router.route();
    const agents = r.agents(), turn = agents.findIndex(agent => agent !== '-'); order.push(`${turn + 1} ${agents[turn]}`);
    assert.equal(agents.filter(agent => agent !== '-').length, 1); assert.equal(Object.keys(f.waits()).length, 4 - round);
    if (round === 0) r.session(2, 61); // Its cache ends while it waits.
    const pr = prs[turn];
    if (agents[turn] === 'own') r.own(turn + 1); else f.work('fixed');
    f.fix(pr); await f.check(); await router.route(); assert.equal(r.agents().filter(agent => agent === 'session').length, 0, 'A fix is not a merge');
    f.merge(pr); await f.check();
  }
  const [first, second, ...rest] = order; assert.deepEqual([first, second], ['3 own', '5 own']);
  assert.deepEqual([...rest].sort(), ['1 session', '2 session', '4 session']);
});

test('what its own agent has is followed through other failed checks, unreadable ones and a part it did not take', { timeout: 120_000 }, async t => {
  const r = await routed(t, [['repo#1', 'repo#2'], 'repo#3', 'repo#4']), { f, router } = r, state = (task: number) => r.alert(task)?.session;
  const set = (pr: string, to: string, checks?: string) => { f.heads[pr] ??= pr.at(-1)!.repeat(40); f.set(pr, to, checks); };
  // Another check fails on the commit the agent had: that is no new problem.
  for (const pr of ['repo#3', 'repo#4']) set(pr, pr === 'repo#3' ? 'conflict' : 'failed'); for (const pr of ['repo#1', 'repo#2']) set(pr, 'passing');
  r.session(2, 5); r.session(3, 5, 50_000, false); r.cancel = () => { r.off.add(r.id(3)); };
  await f.check(); await router.route(); assert.deepEqual(r.agents(), ['-', 'own', 'own']);
  assert.match(r.log.join('\n'), /not handed over, as Judge no longer decides/); assert.deepEqual(r.opened, [], 'Judge was turned off while its session was being resumed');
  r.own(2); set('repo#3', 'pending'); await f.check(); set('repo#3', 'conflict', 'lint'); await f.check(); await router.route();
  assert.deepEqual([state(2)?.state, state(2)?.why], ['unsolved', 'own']);
  set('repo#3', 'conflict', 'tests'); await f.check(); await router.route(); assert.equal(state(2)?.state, 'unsolved');
  f.heads['repo#3'] = 'd'.repeat(40); set('repo#3', 'failed'); await f.check(); await router.route(); assert.deepEqual(r.agents()[1], 'own', 'Another commit is');
  // An unreadable check decides nothing, also while another alert of the task is there.
  r.session(1, 5); set('repo#1', 'failed'); await f.check(); await router.route(); r.own(1);
  set('repo#1', 'error'); set('repo#2', 'failed'); await f.check(); await router.route(); assert.equal(state(1)?.state, 'own');
  set('repo#1', 'failed'); await f.check(); const [first, second] = r.alert(1)!.ids; assert.deepEqual(r.given(1), []);
  await router.route(); assert.deepEqual(r.given(1), [second], 'The user decides on the first, the second is new');
  r.own(1); set('repo#1', 'failed', 'lint'); await f.check(); set('repo#2', 'passing'); await f.check(); await router.route();
  assert.deepEqual([state(1)?.why, r.alert(1)!.ids.length, r.alert(1)!.ids.includes(first)], ['own', 1, false], 'Still the user’s, whatever else fails on that commit');
  // Of two that it was given, it took a conflict before its tab closed. That one is followed, and nothing waits for it once it is unsolved.
  f.heads['repo#1'] = 'e'.repeat(40); f.heads['repo#2'] = 'f'.repeat(40); set('repo#1', 'conflict'); set('repo#2', 'failed');
  f.sql('DELETE FROM fw_alert_sends'); r.session(1, 5); await f.check(); await router.route();
  const urls = f.automation.queue.own(r.id(1)).filter(({ failed }) => !failed), taken = urls.find(({ url }) => url!.endsWith('/1'))!.id, left = urls.find(({ url }) => url!.endsWith('/2'))!.id;
  // What a Pi still shows under an old ID is taken once.
  set('repo#1', 'conflict', 'lint'); await f.check(); r.alert(1); const now = r.given(1).find(id => id !== left)!;
  assert.ok(now !== taken && !f.automation.accept(r.id(1), [taken]) && f.automation.accept(r.id(1), [now]));
  // Nor is one lost that it could not pass on.
  set('repo#1', 'conflict', 'tests'); await f.check(); r.alert(1); assert.ok(f.automation.accept(r.id(1), [now], true)); assert.equal(r.alert(1)!.ids.length, 2);
  assert.ok(f.automation.accept(r.id(1), r.given(1).filter(id => id !== left))); r.ran(1, Date.now() - MINUTE, Date.now());
  r.ago(8 * MINUTE, 1); await router.route(); assert.equal(r.job(1), undefined, 'Its turn just ended');
  r.local('UPDATE task_runs SET finished=finished-? WHERE task_id=?', 6 * MINUTE, r.id(1)); await router.route(); assert.deepEqual([r.job(1)!.state, r.job(1)!.ids], ['queued', [left]]);
  assert.ok(f.automation.queue.conflicts().some(({ taskId }) => taskId === r.id(1))); await f.check(); await router.route(); await router.route();
  assert.ok(!f.automation.queue.conflicts().some(({ taskId }) => taskId === r.id(1))); f.automation.queue.drop(r.id(1)); await router.route();
  assert.equal(r.alert(1)!.ids.length, 2); assert.deepEqual([r.job(1), r.given(1)], [undefined, []], 'None of them is sent again');
  // A conflict after failed checks is another problem. Nothing waits for one that cleared before its agent took it.
  set('repo#4', 'passing'); f.heads['repo#3'] = '8'.repeat(40); set('repo#3', 'failed'); await f.check(); await router.route(); const [check] = r.given(2);
  set('repo#3', 'conflict'); await f.check(); r.session(2, 5); await router.route(); assert.ok(r.given(2).length === 1 && !f.automation.accept(r.id(2), [check]));
  assert.ok(f.automation.queue.conflicts().some(({ taskId }) => taskId === r.id(2))); set('repo#3', 'passing'); await f.check(); await router.route();
  assert.ok(!f.automation.queue.conflicts().some(({ taskId }) => taskId === r.id(2))); assert.deepEqual(r.given(2), []);
});

test('the daily tries count for both agents together', { timeout: 120_000 }, async t => {
  const r = await routed(t, ['repo#1'], { tries: 2 }), { f, router } = r;
  const red = async (head: string) => { f.heads['repo#1'] = head.repeat(40); f.set('repo#1', 'failed'); await f.check(); await router.route(); };
  r.session(1, 5); await red('a'); assert.deepEqual(r.agents(), ['own']); r.own(1);
  r.session(1, 70); await red('b'); assert.deepEqual(r.agents(), ['session']); f.work('fixed');
  r.session(1, 5); await red('c'); assert.deepEqual(r.agents(), ['-']); await router.route();
  assert.deepEqual([r.alert(1)!.session!.state, r.alert(1)!.session!.why], ['unsolved', 'limit']); assert.match(r.notes.at(-1)!, /Left to you.*2 times/);
});

test('saved as on, every alert goes to the alert session; off, none goes', { timeout: 120_000 }, async t => {
  const r = await routed(t, ['repo#1', 'repo#2'], { auto: false }), { f, router } = r; r.off.add(r.id(2)); r.session(1, 5);
  for (const pr of ['repo#1', 'repo#2']) { f.heads[pr] = 'a'.repeat(40); f.set(pr, 'failed'); }
  await f.check(); await router.route(); assert.deepEqual(r.agents(), ['-', '-']);
  const sends = () => [1, 2].map(task => router.sends(r.alert(task)!)); assert.deepEqual(sends(), [false, false]); r.settings.auto = 'judge'; assert.deepEqual(sends(), [true, false], 'The list says what the next look sends');
  r.settings.auto = true; assert.deepEqual(sends(), [true, true]); await router.route(); assert.deepEqual(r.agents(), ['session', 'session']); assert.deepEqual(sends(), [false, false]);
  // A reported fix waits for its check, which is planned.
  const fixed = f.work('fixed'), pr = `repo#${fixed}`, notes = { id: r.id(fixed), agent_notes: { PRs: f.url(pr) } }; assert.equal(r.alert(fixed), undefined); assert.ok(f.automation.fixUnchecked(r.id(fixed)));
  assert.deepEqual(f.automation.linkedPRs(notes).map(({ state, planned }) => [state, planned]), [['failed', true]]); f.set(pr, 'passing'); await f.check(); assert.ok(!f.automation.fixUnchecked(r.id(fixed)));
});

test('the end of a session file tells its size and when its cache was used last', t => {
  const dir = join(tmpdir(), `pinote-cache-${process.pid}`), file = join(dir, 'session.jsonl'); mkdirSync(dir); t.after(() => rmSync(dir, { recursive: true }));
  const at = (minute: number) => new Date(minute * MINUTE).toISOString(), model = { provider: 'bridge', model: 'large' };
  const reply = (id: string, parentId: string | null, minute: number, more = {}) => ({ type: 'message', id, parentId, timestamp: at(minute + 1), message: { role: 'assistant', ...model, stopReason: 'stop', timestamp: minute * MINUTE, usage: { input: 1, output: 2, cacheRead: 30, cacheWrite: 4 }, ...more } });
  const read = (...entries: object[]) => { writeFileSync(file, [{ type: 'session', id: 's' }, ...entries].map(entry => JSON.stringify(entry)).join('\n') + '\n{"cut'); return sessionUse(file); };
  const warm = (id: string, parentId: string, minute: number) => ({ type: 'usage', kind: 'cache_warm', id, parentId, timestamp: at(minute), ...model });
  assert.deepEqual(read(reply('a', null, 1)), { tokens: 37, usedAt: MINUTE });
  assert.deepEqual(read(reply('a', null, 1), { type: 'message', id: 'big', parentId: 'a', message: { role: 'toolResult', content: 'ż'.repeat(400_000) } }, reply('failed', 'big', 9, { stopReason: 'error' })), { tokens: 37, usedAt: MINUTE });
  assert.equal(read(reply('a', null, 1), warm('w', 'a', 7))!.usedAt, 7 * MINUTE);
  assert.equal(read({ type: 'message', id: 'u', parentId: null, message: { role: 'user' } }, warm('w', 'u', 3), reply('a', 'w', 1))!.usedAt, 3 * MINUTE, 'While the reply streamed');
  assert.equal(read(reply('a', null, 1), reply('left', 'a', 8), { type: 'message', id: 'u', parentId: 'a', message: { role: 'user' } })!.usedAt, MINUTE, 'Not from another branch');
  assert.match(read(reply('a', null, 1), { type: 'model_change', id: 'm', parentId: 'a', provider: 'bridge', modelId: 'small' })!.changed!, /model/);
  assert.match(read(reply('a', null, 1), { type: 'compaction', id: 'c', parentId: 'a', timestamp: at(2) })!.changed!, /compacted/);
  assert.equal(read({ type: 'message', id: 'u', parentId: null, message: { role: 'user' } }), undefined); assert.equal(sessionUse(join(dir, 'none')), undefined);
});
