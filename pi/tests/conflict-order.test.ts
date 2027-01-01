import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Store } from '../../backend/src/store.ts';
import { FieldAutomation } from '../field-events.ts';
import { discoverFieldWatchers } from '../field-watchers.ts';

const exec = promisify(execFile);
/** Real Git repositories with pull requests, one started task per entry of `tasks`, and the desktop's routing of 'send all'. */
async function fixture(t: TestContext, tasks: string[][]) {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-conflicts-'));
  const names = ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'PI_CODING_AGENT_DIR'], previous = names.map(name => process.env[name]);
  Object.assign(process.env, { XDG_DATA_HOME: dir, XDG_STATE_HOME: dir, PI_CODING_AGENT_DIR: dir });
  const url = (pr: string) => { const [repo, number] = pr.split('#'); return `https://github.com/example/${repo}/pull/${number}`; };
  const git = (repo: string, ...args: string[]) => execFileSync('git', ['-C', join(dir, 'work', repo), '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const items: Record<string, object> = {}, command = fileURLToPath(new URL('../../backend/bin/note', import.meta.url));
  const change = (repo: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, 'work', repo, name), `top\n${text}\nbottom\n`);
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'change');
  };
  const push = (pr: string) => { const [repo, number] = pr.split('#'); git(repo, 'push', '-qf', 'origin', `HEAD:refs/pull/${number}/head`); return git(repo, 'rev-parse', 'HEAD'); };
  const heads: Record<string, string> = {}, targets: Record<string, string> = {};
  const set = (pr: string, state: string) => {
    items[url(pr)] = { state, observation: { head: heads[pr], target: targets[pr] ?? 'trunk' }, ...(['conflict', 'failed'].includes(state) && { notification: { key: `${state}:${heads[pr]}`, message: state } }) };
  };
  const repository = (repo: string) => {
    mkdirSync(join(dir, 'example', repo + '.git'), { recursive: true }); mkdirSync(join(dir, 'work', repo), { recursive: true });
    execFileSync('git', ['init', '-q', '--bare', join(dir, 'example', repo + '.git')]); git(repo, 'init', '-q', '-b', 'trunk');
    git(repo, 'remote', 'add', 'origin', join(dir, 'example', repo + '.git'));
    change(repo, { version: '1', first: 'x', second: 'x' }); git(repo, 'push', '-q', 'origin', 'trunk');
  };
  /** A pull request from the current main. */
  const open = (pr: string, files: Record<string, string>) => {
    const [repo] = pr.split('#'); git(repo, 'checkout', '-q', '--detach', 'trunk'); change(repo, files); heads[pr] = push(pr); set(pr, 'conflict');
  };
  const main = (repo: string, files: Record<string, string>) => { git(repo, 'checkout', '-q', 'trunk'); change(repo, files); git(repo, 'push', '-q', 'origin', 'trunk'); };
  /** What the agent does: takes main into the pull request, keeping its own side. */
  const fix = (pr: string) => {
    const [repo] = pr.split('#'); git(repo, 'checkout', '-q', '--detach', heads[pr]); git(repo, 'merge', '-q', '-X', 'ours', '-m', 'fix', 'trunk'); heads[pr] = push(pr); set(pr, 'passing');
  };
  const merge = (pr: string) => {
    const [repo] = pr.split('#'); git(repo, 'checkout', '-q', 'trunk'); git(repo, 'merge', '-q', '--no-ff', '-m', 'merged', heads[pr]); git(repo, 'push', '-q', 'origin', 'trunk'); set(pr, 'merged');
  };
  const path = join(dir, 'state.db'), handler = join(dir, 'handler.mjs'), states = join(dir, 'states.json'), log: string[] = [];
  await writeFile(handler, `#!/usr/bin/env node
import {readFileSync} from 'node:fs';
const {value}=JSON.parse(readFileSync(0,'utf8')), items=JSON.parse(readFileSync(${JSON.stringify(states)},'utf8'));
console.log(JSON.stringify({state:'multiple',items:value.split('\\n').map(url=>({url,...items[url]})),recheckAfterSeconds:10}));
`, { mode: 0o700 });
  const opened = () => FieldAutomation.open({ path, noteCommand: command, decided: line => log.push(line),
    watchers: () => discoverFieldWatchers({ fieldWatchers: [{ path: handler, enabled: true }] }).map(watcher => ({ ...watcher, bundled: true, name: 'GitHub PR' })) });
  let automation = await opened();
  t.after(async () => {
    await automation.close();
    names.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]; });
    await rm(dir, { recursive: true, force: true });
  });
  const store = new Store(join(dir, 'pinote/notes.db')); t.after(() => store.close());
  const repos = [...new Set(tasks.flat().map(pr => pr.split('#')[0]))]; repos.forEach(repository);
  for (const repo of repos) store.create_tag(repo, { folder: join(dir, 'work', repo) });
  const note = async (...args: string[]) => JSON.parse((await exec(command, ['--no-notify', ...args])).stdout), ids: number[] = [];
  for (const prs of tasks) {
    let task = await note('add', '--json', '--tag', prs[0].split('#')[0], '--', prs.join());
    task = await note('agent', 'start', String(task.id), '--expected-updated-at', task.updated_at);
    await note('agent', 'update', String(task.id), '--expected-updated-at', task.updated_at, '--set-json', JSON.stringify({ PRs: prs.map(url) })); ids.push(task.id);
  }
  const sql = (text: string) => { const db = new DatabaseSync(path); db.exec(text); db.close(); };
  const register = () => automation.queue.mine() || automation.queue.register(true, undefined, false);
  return { url, ids, open, main, fix, merge, set, heads, targets, git, log,
    get automation() { return automation; },
    restart: async () => { await automation.close(); automation = await opened(); register(); },
    check: async () => {
      await writeFile(states, JSON.stringify(items)); await automation.tick();
      sql("UPDATE fw_jobs SET job=json_set(job, '$.due', 0)");
      for (let index = 0; index < tasks.length + 2; index++) await automation.tick();
      register();
    },
    sql, closeSession: () => sql('UPDATE fw_alert_session SET pid=2147483647'),
    /** As the desktop does every few seconds. Returns the PRs that went out. */
    route: async (auto = true) => {
      const before = new Set(automation.queue.conflicts().filter(({ waits }) => !waits).map(entry => entry.id));
      const due = await automation.dueConflicts(auto);
      for (const alert of automation.alerts()) {
        const { taskId } = alert, held = due.get(taskId), ids = auto ? alert.ids : held;
        if (!held && (!auto || alert.session || alert.waiting || alert.waitsFor || alert.returned)) continue;
        await automation.compareConflicts(ids!, auto); automation.sendToSession(taskId, ids!, auto ? 'auto' : 'all', !auto);
      }
      return automation.queue.conflicts().filter(({ id, waits }) => !waits && !before.has(id)).map(entry => entry.url.replace(/.*example\/(.*)\/pull\//, '$1#'));
    },
    waits: () => Object.fromEntries(automation.alerts().flatMap(({ taskId, waitsFor }) => waitsFor ? [[ids.indexOf(taskId) + 1, waitsFor.join()]] : [])),
    /** The session's next job ends like this. */
    work: (outcome: 'fixed' | 'unsolved' | 'needs_you') => { const job = automation.nextForSession(); assert.ok(job); automation.sessionResult(job.taskId, outcome); return ids.indexOf(job.taskId) + 1; } };
}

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
  const [[task, due]] = await f.automation.dueConflicts(false); f.automation.takeOut(task);
  assert.equal(f.automation.sendToSession(task, due, 'all', true), undefined);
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
