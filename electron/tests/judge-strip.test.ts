import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeStrip } from '../src/judge-strip.ts';
import type { JudgeNow, TaskOutlook } from '../src/protocol.ts';

test('the judge strip shows the first step that applies, and counts the other tasks', () => {
  const now = Date.now(), minute = 60_000, row = (task: number, state: JudgeNow['state'], more: Partial<JudgeNow> = {}): JudgeNow => ({ task, run: 'run' + task, state, stopped: now - task * minute, since: now - task * minute, steps: [], ...more });
  const act = (task: number, short: string, busy = false): TaskOutlook => ({ task, next: { why: `pinote: ${short}`, short, ...(busy && { now: true }) } });
  const shown = (rows: JudgeNow[], outlooks: TaskOutlook[] = []) => { const { text, ink, task, count } = judgeStrip(rows, outlooks, now); return [text, ink, task, count]; };
  const url = 'https://github.com/a/b/pull/1', checks = (state: string) => `the checks of ${url} (${state})`;
  const waiting = [row(9, 'waiting', { why: checks('failed') }), row(4, 'waiting', { why: checks('pending') })], retry = [row(7, 'retry', { until: now + 90_000, count: 3, of: 3 }), row(8, 'retry', { until: now + 40_000, count: 2, of: 3 })];
  assert.deepEqual(shown([]), ['Idle', 'idle', undefined, '']);
  assert.deepEqual(shown(waiting), ['Waiting for checks · 4 min', 'idle', 4, '+1 waiting']);
  for (const [why, text] of [[checks('conflict'), 'Waiting for a fix'], [`the checks of ${url} (pending), ${url}1 (failed)`, 'Waiting for a fix'], [checks('not checked since'), 'Waiting for checks'], ['another check of its pull requests', 'Waiting for checks'], ['the alert session, which works on it', 'Waiting']])
    assert.equal(shown([row(1, 'waiting', { why })])[0], `${text} · 1 min`, why);
  assert.match(String(shown([...waiting, row(3, 'limit', { until: now + minute })])), /^Usage limit until \d\d:\d\d,trouble,,3 waiting$/);
  assert.deepEqual(shown([...waiting, ...retry]), ['Try 2 of 3 in 40 s', 'trouble', 8, '+3 waiting']);
  assert.deepEqual(shown([...retry, row(2, 'next')]), ['Next', 'idle', 2, '+2 waiting']);
  assert.deepEqual(shown([row(2, 'next')], [{ task: 3, next: { why: 'the judge reads it next' } }, act(5, 'PR #1 merges after a check')]), ['PR #1 merges after a check', 'idle', 5, '+1 waiting']);
  assert.deepEqual(shown([], [act(5, 'PR #1 merges after a check'), act(6, 'Merging PR #2', true)]), ['Merging PR #2', 'busy', 6, '+1 waiting']);
  assert.deepEqual(shown([row(2, 'judging', { since: now - 9000 })], [act(6, 'Merging PR #2', true)]), ['Judging · 9 s', 'busy', 2, '+1 waiting']);
  assert.deepEqual([...judgeStrip([...waiting, row(2, 'next')], [], now).reasons], [[2, 'The judge reads it next'], [9, `Waits for ${checks('failed')}`], [4, `Waits for ${checks('pending')}`]]);
});
