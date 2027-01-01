import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './conflict-fixture.ts';

test('of five overlapping conflicts one is fixed per merge, also over a restart', { timeout: 120_000 }, async t => {
  const prs = [1, 2, 3, 4, 5].map(number => `repo#${number}`), f = await fixture(t, prs.map(pr => [pr]));
  prs.forEach((pr, index) => f.open(pr, { version: `pr ${index + 1}` })); f.main('repo', { version: '2' });
  await f.check();
  const refs = f.git('repo', 'for-each-ref');
  const order: string[] = [];
  for (let round = 0; round < 5; round++) {
    const sent = await f.route(); assert.equal(sent.length, 1, `Round ${round + 1} sends one`);
    const [pr] = sent, number = pr.split('#')[1]; order.push(pr);
    const rest = prs.filter(other => !order.includes(other)).map(other => other.split('#')[1]);
    assert.deepEqual(f.waits(), Object.fromEntries(rest.map(other => [other, number])));
    assert.deepEqual(await f.route(), [], 'Not before the merge');
    if (round === 1) { await f.restart(); assert.deepEqual(f.waits(), Object.fromEntries(rest.map(other => [other, number]))); }
    assert.equal(f.work('fixed'), Number(number)); f.fix(pr); await f.check();
    assert.deepEqual(await f.route(), [], 'A fix is not a merge');
    if (round === 2) { // Its checks fail after the fix: that goes out right away, and the others wait on.
      f.set(pr, 'failed'); await f.check(); await f.route(); assert.equal(f.automation.queue.job(f.ids[Number(number) - 1])!.state, 'queued');
      assert.equal(Object.keys(f.waits()).length, 2); f.work('fixed'); f.set(pr, 'passing'); await f.check();
    }
    f.merge(pr); await f.check();
  }
  assert.deepEqual([...order].sort(), prs); assert.deepEqual(await f.route(), []); assert.deepEqual(f.automation.queue.conflicts(), []);
  assert.match(f.log.join('\n'), /PR \d held until task \d PR \d is merged: they overlap/);
  assert.equal(f.git('repo', 'for-each-ref').split('\n').length, refs.split('\n').length, 'The clone gets no refs');
});

test('only overlapping conflicts wait, and not for a PR that is closed, unsolved or needs the user', { timeout: 120_000 }, async t => {
  const f = await fixture(t, [['repo#1'], ['repo#2'], ['repo#3'], ['other#1'], ['repo#4'], ['repo#5', 'repo#6']]);
  // The second starts after main changed what the first conflicts with: their heads conflict, their changes do not.
  f.open('repo#1', { first: 'one' }); f.main('repo', { first: 'main' }); f.open('repo#2', { second: 'two' }); f.main('repo', { second: 'main' });
  f.open('other#1', { first: 'one' }); f.main('other', { first: 'main' });
  for (const pr of ['repo#3', 'repo#4', 'repo#5', 'repo#6']) { f.open(pr, { third: pr }); f.set(pr, 'passing'); }
  await f.check();
  assert.deepEqual((await f.route()).sort(), ['other#1', 'repo#1', 'repo#2']); assert.deepEqual(f.waits(), {});
  for (let index = 0; index < 3; index++) f.work('fixed');
  for (const pr of ['repo#1', 'repo#2', 'other#1']) f.set(pr, 'merged');
  // Four that overlap, two of them in one task.
  f.main('repo', { third: 'main' });
  for (const pr of ['repo#3', 'repo#4', 'repo#5', 'repo#6']) { f.set(pr, 'conflict'); await f.check(); }
  assert.deepEqual(await f.route(), ['repo#3']); assert.deepEqual(f.waits(), { 5: '3', 6: '3' });
  f.set('repo#3', 'closed'); await f.check(); assert.deepEqual(await f.route(), ['repo#4'], 'Closed');
  assert.deepEqual(f.waits(), { 6: '4' });
  assert.equal(f.work('needs_you'), 5); assert.deepEqual(await f.route(), ['repo#5'], 'Needs the user, and the task’s other PR waits');
  f.automation.sessionResult(f.ids[4], 'fixed'); f.set('repo#4', 'merged'); await f.check(); await f.route();
  assert.equal(f.work('unsolved'), 6); assert.deepEqual(await f.route(), ['repo#6'], 'Unsolved');
  assert.equal(f.work('fixed'), 6);
});

test('a chosen alert goes out though it overlaps, and send all keeps its promise without the setting', { timeout: 120_000 }, async t => {
  const f = await fixture(t, [['repo#1'], ['repo#2'], ['repo#3'], ['repo#4']]), prs = [1, 2, 3, 4].map(number => `repo#${number}`);
  for (const pr of prs) f.open(pr, { version: pr });
  f.main('repo', { version: '2' }); f.targets['repo#4'] = 'gone'; f.set('repo#4', 'conflict'); await f.check();
  const sendAll = async (task: number) => { const { ids } = f.automation.alerts().find(({ taskId }) => taskId === f.ids[task - 1])!; await f.automation.compareConflicts(ids); return f.automation.sendToSession(f.ids[task - 1], ids, 'all'); };
  const choose = (task: number) => f.automation.sendToSession(f.ids[task - 1], f.automation.alerts().find(({ taskId }) => taskId === f.ids[task - 1])!.ids);
  assert.equal(await sendAll(1), 'queued'); assert.equal(await sendAll(2), 'waits'); assert.equal(await sendAll(3), 'waits');
  assert.equal(await sendAll(4), 'queued', 'Another target branch');
  assert.deepEqual(await f.route(false), []); assert.deepEqual(f.waits(), { 2: '1', 3: '1' });
  assert.equal(choose(3), 'queued');
  assert.equal(f.automation.takeOut(f.ids[1]), true); assert.deepEqual(f.waits(), {}); assert.equal(f.automation.alerts().find(({ taskId }) => taskId === f.ids[1])!.returned, 'removed');
  assert.equal(await sendAll(2), 'waits');
  f.set('repo#1', 'merged'); await f.check(); assert.deepEqual(await f.route(false), []); assert.deepEqual(f.waits(), { 2: '3' });
  // Git cannot tell once the head is unknown to the server: it still waits.
  f.heads['repo#2'] = 'a'.repeat(40); f.set('repo#2', 'conflict'); await f.check(); assert.deepEqual(await f.route(false), []); assert.deepEqual(f.waits(), { 2: '3' });
  assert.match(f.log.join('\n'), /Git cannot tell/);
  // Until it is known whether a new commit still has the conflict, the PR keeps its place.
  f.set('repo#2', 'pending'); await f.check(); await f.route(false); f.set('repo#2', 'conflict');
  f.set('repo#3', 'merged'); await f.check();
  // The user decides otherwise while the release is on its way.
  const [[task, due]] = await f.automation.dueConflicts(() => false); f.automation.takeOut(task);
  assert.equal(f.automation.sendToSession(task, due, 'all', { due: true }), undefined);
  assert.equal(await sendAll(2), 'queued');
});

test('overlapping conflicts of one task go one by one, oldest first, until the task is taken out', { timeout: 120_000 }, async t => {
  const own = [1, 2, 3, 4, 5].map(number => `repo#${number}`), f = await fixture(t, [own, ['repo#6']]);
  for (const pr of [...own, 'repo#6']) { f.open(pr, { version: pr }); f.set(pr, 'passing'); }
  f.main('repo', { version: '2' });
  // A conflict after failed checks is no older than its own first report.
  f.set('repo#1', 'failed'); await f.check(); f.set('repo#6', 'conflict'); await f.check();
  for (const pr of own) f.set(pr, 'conflict');
  await f.check();
  assert.deepEqual(await f.route(), ['repo#6']); f.work('fixed'); f.set('repo#6', 'merged'); await f.check();
  for (const pr of own.slice(0, 3)) {
    assert.deepEqual(await f.route(), [pr]); assert.equal(f.automation.queue.job(f.ids[0])!.state, 'queued');
    if (pr !== 'repo#3') { f.work('fixed'); f.set(pr, 'merged'); await f.check(); }
  }
  assert.equal(f.automation.takeOut(f.ids[0]), true);
  assert.deepEqual(await f.route(), [], 'Its held PRs stay too'); assert.equal(f.automation.alerts()[0].returned, 'removed');
});

test('closing the session stops what waits behind its work, and an own choice stands', { timeout: 120_000 }, async t => {
  const prs = ['repo#1', 'repo#2', 'repo#3'], f = await fixture(t, prs.map(pr => [pr]));
  for (const pr of prs) { f.open(pr, { version: pr }); f.set(pr, 'passing'); }
  f.main('repo', { version: '2' });
  for (const pr of prs) { f.set(pr, 'conflict'); await f.check(); }
  assert.deepEqual(await f.route(), ['repo#1']); assert.deepEqual(f.waits(), { 2: '1', 3: '1' });
  // Failed checks can hide the conflict for a while: the PR keeps its place.
  f.set('repo#3', 'failed'); await f.check(); await f.route(); assert.deepEqual(f.waits(), { 2: '1' });
  f.set('repo#3', 'conflict'); await f.check(); f.automation.alerts();
  assert.ok(f.automation.nextForSession()); f.closeSession();
  assert.deepEqual(await f.route(), []); assert.deepEqual(f.automation.alerts().map(({ taskId, returned }) => [f.ids.indexOf(taskId) + 1, returned]), [[1, 'closed'], [2, 'closed'], [3, 'closed']]);
  assert.deepEqual(await f.route(), [], 'No new session by itself');
  // A choice made while Git compares stands.
  const { ids } = f.automation.alerts().find(({ taskId }) => taskId === f.ids[2])!; f.automation.wake(f.ids[2], ids);
  assert.equal(f.automation.sendToSession(f.ids[2], ids, 'all'), undefined);
});

test('a PR that conflicts again waits for a later one that it now overlaps with', { timeout: 120_000 }, async t => {
  const f = await fixture(t, [['repo#1'], ['repo#2']]);
  f.open('repo#1', { first: 'one' }); f.open('repo#2', { second: 'two' }); f.main('repo', { first: 'main', second: 'main' }); await f.check();
  assert.deepEqual(await f.route(), ['repo#1', 'repo#2']); f.work('fixed'); f.work('fixed'); f.fix('repo#2');
  f.open('repo#1', { second: 'one' }); f.main('repo', { second: 'again' }); await f.check();
  assert.deepEqual(await f.route(), []); assert.deepEqual(f.waits(), { 1: '2' });
  f.set('repo#2', 'merged'); await f.check(); assert.deepEqual(await f.route(), ['repo#1']);
});

test('a reported fix that did not help holds nothing back, though its task has another job since', { timeout: 120_000 }, async t => {
  const f = await fixture(t, [['repo#1', 'repo#2'], ['repo#3'], ['repo#4']]);
  for (const pr of ['repo#1', 'repo#3', 'repo#4']) { f.open(pr, { version: pr }); f.set(pr, 'passing'); }
  f.open('repo#2', { first: 'two' }); f.set('repo#2', 'passing'); f.main('repo', { version: '2' });
  for (const pr of ['repo#1', 'repo#3', 'repo#4']) { f.set(pr, 'conflict'); await f.check(); }
  assert.deepEqual(await f.route(), ['repo#1']); f.work('fixed');
  f.set('repo#2', 'failed'); await f.check(); assert.deepEqual(await f.route(), []); assert.equal(f.work('fixed'), 1);
  assert.deepEqual(f.waits(), { 2: '1', 3: '1' });
  f.sql('UPDATE fw_alert_conflicts SET fixed=fixed-60000 WHERE fixed IS NOT NULL'); await f.check();
  assert.deepEqual(await f.route(), ['repo#3']); assert.deepEqual(f.waits(), { 3: '3' });
  // Failed checks after the fix that pass again before anyone looked change nothing.
  f.work('fixed'); f.set('repo#3', 'failed'); await f.check(); await f.route(); assert.equal(f.automation.queue.job(f.ids[1])!.state, 'queued');
  f.set('repo#3', 'passing'); await f.check(); assert.equal(f.automation.nextForSession(), undefined); assert.deepEqual(await f.route(), []); assert.deepEqual(f.waits(), { 3: '3' });
  // What waits only for a merge outlives the session.
  f.closeSession(); assert.deepEqual(await f.route(), []); assert.deepEqual(f.waits(), { 3: '3' }); f.set('repo#3', 'merged'); await f.check();
  assert.deepEqual(await f.route(), ['repo#4']);
});

test('of one task’s conflicts those that overlap with none go together, and past the limit none waits', { timeout: 120_000 }, async t => {
  const f = await fixture(t, [['repo#1', 'repo#2', 'repo#3', 'repo#4']]);
  f.open('repo#1', { first: 'one' }); f.open('repo#2', { first: 'two', second: 'two' }); f.open('repo#3', { third: 'three' }); f.open('repo#4', { second: 'four' });
  f.main('repo', { first: 'main', second: 'main', third: 'main' }); await f.check();
  assert.deepEqual(await f.route(), ['repo#1', 'repo#3', 'repo#4']);
  f.work('fixed'); for (const pr of ['repo#1', 'repo#3', 'repo#4']) f.set(pr, 'merged');
  f.sql(`INSERT INTO fw_alert_sends VALUES (${f.ids[0]},${Date.now()}),(${f.ids[0]},${Date.now()})`); await f.check();
  assert.deepEqual(await f.route(), []); assert.equal(f.automation.alerts()[0].session!.state, 'unsolved'); assert.deepEqual(f.automation.queue.conflicts(), []);
});

test('held conflicts keep their age and the user’s order to send them, and what was dropped before its turn holds nothing back', { timeout: 120_000 }, async t => {
  const prs = [1, 2, 3, 4].map(number => `repo#${number}`), f = await fixture(t, prs.map(pr => [pr]));
  for (const pr of prs) { f.open(pr, { version: pr }); f.set(pr, 'passing'); }
  f.main('repo', { version: '2' });
  for (const pr of prs) { f.set(pr, 'conflict'); await f.check(); }
  for (const { taskId, ids } of f.automation.alerts()) { await f.automation.compareConflicts(ids); f.automation.sendToSession(taskId, ids, 'all'); }
  assert.deepEqual(f.waits(), { 2: '1', 3: '1', 4: '1' });
  // A push to the first before its turn: no agent has it any more.
  f.set('repo#1', 'pending'); await f.check(); assert.equal(f.automation.nextForSession(), undefined);
  assert.deepEqual(await f.route(false), ['repo#2']); assert.deepEqual(f.waits(), { 3: '2', 4: '2' });
  // One to the third: it conflicts again only after a while, but goes before the fourth. The setting may change meanwhile.
  f.set('repo#3', 'pending'); await f.check(); await f.route(); f.set('repo#3', 'conflict'); await f.check(); await f.route();
  f.work('fixed'); f.set('repo#2', 'merged'); await f.check(); assert.deepEqual(await f.route(), ['repo#3']);
  f.work('fixed'); f.set('repo#3', 'merged'); await f.check(); assert.deepEqual(await f.route(false), ['repo#4']);
});

test('one PR of a turn that is still in conflict holds nothing back, one that is fixed does', { timeout: 120_000 }, async t => {
  const f = await fixture(t, [['repo#1', 'repo#2'], ['repo#3'], ['repo#4']]);
  f.open('repo#1', { first: 'one' }); f.open('repo#3', { first: 'three' }); f.open('repo#2', { second: 'two' }); f.open('repo#4', { second: 'four' });
  f.main('repo', { first: 'main', second: 'main' }); await f.check();
  assert.deepEqual(await f.route(), ['repo#1', 'repo#2']); f.work('unsolved'); f.fix('repo#2'); await f.check();
  assert.deepEqual(await f.route(), ['repo#3']); assert.deepEqual(f.waits(), { 3: '2' });
});

test('a push that did not solve the conflict holds nothing back once the fix is given up', { timeout: 120_000 }, async t => {
  const f = await fixture(t, [['repo#1'], ['repo#2']]);
  for (const pr of ['repo#1', 'repo#2']) f.open(pr, { version: pr });
  f.main('repo', { version: '2' }); await f.check();
  for (const { taskId, ids } of f.automation.alerts()) { await f.automation.compareConflicts(ids); f.automation.sendToSession(taskId, ids, 'all'); }
  assert.deepEqual(f.waits(), { 2: '1' });
  assert.ok(f.automation.nextForSession()); f.open('repo#1', { version: 'other' }); await f.check();
  assert.deepEqual(await f.route(false), []); f.automation.sessionResult(f.ids[0], 'unsolved');
  assert.deepEqual(await f.route(false), ['repo#2']);
});

test('closing the session before a later alert’s turn leaves a finished fix waited for', { timeout: 120_000 }, async t => {
  const f = await fixture(t, [['repo#1'], ['repo#2']]);
  for (const pr of ['repo#1', 'repo#2']) { f.open(pr, { version: pr }); f.set(pr, 'passing'); }
  f.main('repo', { version: '2' });
  for (const pr of ['repo#1', 'repo#2']) { f.set(pr, 'conflict'); await f.check(); }
  assert.deepEqual(await f.route(), ['repo#1']); f.work('fixed'); f.fix('repo#1'); await f.check();
  f.set('repo#1', 'failed'); await f.check(); await f.route(); assert.equal(f.automation.queue.job(f.ids[0])!.state, 'queued');
  f.set('repo#1', 'passing'); await f.check(); f.closeSession();
  assert.deepEqual(await f.route(), []); assert.deepEqual(f.waits(), { 2: '1' });
  f.set('repo#1', 'merged'); await f.check(); assert.deepEqual(await f.route(), ['repo#2']);
});

test('after an upgrade others wait for a conflict the session already had', { timeout: 120_000 }, async t => {
  const f = await fixture(t, [['repo#1'], ['repo#2']]);
  for (const pr of ['repo#1', 'repo#2']) { f.open(pr, { version: pr }); f.set(pr, 'passing'); }
  f.main('repo', { version: '2' }); f.set('repo#1', 'conflict'); await f.check();
  assert.deepEqual(await f.route(), ['repo#1']);
  f.sql('DROP TABLE fw_alert_conflicts'); await f.restart();
  f.set('repo#2', 'conflict'); await f.check();
  assert.deepEqual(await f.route(), []); assert.deepEqual(f.waits(), { 2: '1' });
});
