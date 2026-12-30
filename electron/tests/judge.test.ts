import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JudgeRequest, JudgeResult } from '../../backend/src/judge-task.ts';
import { LocalStore } from '../../pi/extension/local-store.ts';
import { finishedPRs, judgeRunner, readOnlyTask, type JudgeTask, type LinkedPR } from '../src/judge.ts';

const url = 'https://github.com/a/b/pull/1', head = 'a'.repeat(40);
const pr = (state: string | undefined, begunAt = 20, more: Partial<LinkedPR> = {}): LinkedPR => ({ url, state, noChecks: false, head, begunAt, ...more });

test('pull requests are ready once every check finished after the stop, or one is bad', () => {
  assert.deepEqual(finishedPRs([pr('passing'), pr('passing', 20, { noChecks: true }), pr('merged', 1), pr('closed')], 10),
    [['open', 'passed'], ['open', 'none'], ['merged'], ['closed']].map(([state, checks]) => ({ url, state, ...(checks && { checks }), head })), 'Nothing is known about the checks of a PR that is not open');
  for (const waiting of [pr('passing', 5), pr('failed', 5), pr('pending'), pr('error'), pr(undefined), pr('closed', 5), pr('passing', 20, { head: undefined })]) assert.equal(typeof finishedPRs([pr('passing'), waiting], 10), 'string');
  assert.deepEqual(finishedPRs([pr('pending'), pr('conflict')], 10), ['pending', 'conflict'].map(checks => ({ url, state: 'open', checks, head })));
  assert.equal(typeof finishedPRs([pr('passing', 5), pr('conflict')], 10), 'string', 'Its commit is not known yet');
});

test('tasks for an answer are told by a line, not by a mention', () => {
  for (const text of ['Why?\n\nREAD ONLY', '# READ ONLY: Why?', 'Why?\n- READ ONLY']) assert.ok(readOnlyTask(text), text);
  for (const text of ['Why?', 'Judge tasks\nREADME ONLY', 'Judge tasks\n- Skip READ ONLY tasks']) assert.ok(!readOnlyTask(text), text);
});

test('only tasks with Judge on are asked about, with retries after a limit or failure', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pinote-judge-')), database = join(root, 'notes.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(database, '', { mode: 0o600 });
  const task = (id: number, text = 'Fix'): JudgeTask => ({ id, created_at: 'then', updated_at: 'now', text, agent_notes: {} }), tasks = [task(1), task(2), task(3, 'Why?\nREAD ONLY')];
  for (const { id } of [...tasks, task(4)]) {
    LocalStore.recordRun(database, { id: 'run' + id, task: id, file: 'x', started: 1, finished: 2, usd: null });
    LocalStore.recordStop(database, id, 'run' + id);
  }
  const asked: JudgeRequest[] = [], lines: string[] = [], rechecked: number[] = [];
  let now = Date.now() + 1000, linked: LinkedPR[] = [pr('pending', now)], answer: JudgeResult = { changed: false, failure: 'Limit.', retryAt: now + 5000 }, on = true;
  const tick = judgeRunner({ database, settings: () => on ? { model: 'bridge/large', on: ({ id }) => id !== 2 } : undefined, tasks: () => tasks, prs: () => linked, recheck: id => rechecked.push(id),
    judge: async request => { asked.push(request); return answer; }, log: line => lines.push(line), now: () => now });
  const count = async () => { asked.length = 0; await tick(); return asked.length; };
  assert.equal(await count(), 0); await tick(); assert.deepEqual(lines, [`Judging task 1 waits for the checks of ${url}`]);
  assert.deepEqual(rechecked, []); linked = [pr('closed', 1)]; assert.equal(await count(), 0); assert.deepEqual(rechecked, [1], 'It may be open again');
  linked = [pr('passing', now)];
  assert.equal(await count(), 1); assert.deepEqual(asked, [{ id: 1, revision: 'now', run: 'run1', model: 'bridge/large', prs: [{ url, state: 'open', checks: 'passed', head }] }]);
  assert.equal(await count(), 0, 'Limited');
  linked = [pr('failed', now)]; assert.equal(await count(), 1, 'Bad checks need no model'); linked = [];
  now += 5000; answer = { changed: false, failure: 'Broken.' };
  assert.equal(await count(), 1); assert.equal(await count(), 0);
  now += 60_000; assert.equal(await count(), 1); now += 300_000; assert.equal(await count(), 1);
  now += 3_600_000; assert.equal(await count(), 0, 'Three tries'); assert.match(lines.at(-1)!, /Giving up/);
  linked = [pr('conflict', now)]; assert.equal(await count(), 1, 'Bad checks need no model'); linked = [];

  assert.ok(LocalStore.recordVerdict(database, 1, 'run1', { verdict: 'finished', reason: 'Done.', model: null, thinking: null, usd: null, commits: { [url]: head } }));
  on = false; linked = [pr('passing', now)]; await tick(); assert.equal(LocalStore.verdicts(database)[1].outdated, false);
  linked = [pr('pending', now, { head: 'b'.repeat(40) })]; await tick(); assert.equal(LocalStore.verdicts(database)[1].outdated, true, 'Another commit');
});
