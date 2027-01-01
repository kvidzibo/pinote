import test from 'node:test';
import assert from 'node:assert/strict';
import { sortArchive, sortTasks, type ArchiveSort, type ProgressSort, type TaskSort, type Turn } from '../src/task-order.ts';

const task = (id: number, tag: string | null, minute: number) => ({ id, tag, updated_at: `2026-01-01T00:0${minute}:00Z` });
const tasks = [task(1, 'work', 5), task(2, null, 9), task(3, 'Home', 1), task(4, 'work', 7), task(5, 'Home', 7)];
const ids = (sort?: TaskSort, byTag?: boolean) => sortTasks(tasks, sort, byTag).map(item => item.id);

test('the Archive sorts by each field, with missing values last and ties in place', () => {
  const run = (worked: number, usd: number | null) => ({ worked, usd, partial: false, running: [], finished: 1, pending: false });
  const archived = ([[1, '# task 10', 'work', 2], [2, 'Task 2', null, 4], [3, 'beta', 'Home', 1], [4, 'Alpha', 'work', 3]] as const)
    .map(([id, text, tag, day]) => ({ id, text, tag, created_at: `2026-01-0${day}T00:00:00Z` }));
  // Assigned agents add to task 3 and are all that is known of task 4.
  const work = { taskRuns: { 1: run(50, null), 2: run(40, 0.2), 3: run(30, 0.1) }, workerTimes: { 3: 30 }, workerCosts: { 3: 0.2, 4: 0.5 } };
  const sorted = (sort: ArchiveSort) => sortArchive(archived, sort, work, text => text.replace('# ', '')).map(item => item.id);
  assert.deepEqual(sorted('archived'), [1, 2, 3, 4]);
  assert.deepEqual(sorted('created'), [2, 4, 1, 3]);
  assert.deepEqual(sorted('title'), [4, 3, 2, 1]);
  assert.deepEqual(sorted('tag'), [3, 1, 4, 2]);
  assert.deepEqual(sorted('time'), [3, 1, 2, 4]);
  assert.deepEqual(sorted('cost'), [4, 3, 2, 1]);
});

test('tasks sort by age or last change, and keep that order within each tag', () => {
  assert.deepEqual(ids(), [1, 2, 3, 4, 5]);
  assert.deepEqual(ids('newest'), [5, 4, 3, 2, 1]);
  assert.deepEqual(ids('changed'), [2, 5, 4, 1, 3]);
  assert.deepEqual(ids('oldest', true), [3, 5, 1, 4, 2]);
  assert.deepEqual(ids('newest', true), [5, 3, 4, 1, 2]);
  assert.deepEqual(ids('changed', true), [5, 3, 4, 1, 2]);

  const close = ['Project1', 'Project01', 'Project1'].map((tag, i) => ({
    id: i + 1, tag, updated_at: `2026-01-01T00:00:00.12300${2 - i}+00:00`,
  }));
  assert.deepEqual(sortTasks(close, 'changed').map(t => t.id), [1, 2, 3], 'Microseconds distinguish rapid changes');
  assert.deepEqual(sortTasks(close, 'oldest', true).map(t => t.id), [2, 1, 3], 'Numerically equal tags stay separate');
});

test('tasks in progress sort by start, or by whose turn it is', () => {
  const starts = { 1: '2026-01-01T00:02:00Z', 2: '', 3: '2026-01-01T00:04:00Z', 5: '2026-01-01T00:03:00Z' };
  const turns: Record<number, Turn> = { 1: { working: true, since: 8 }, 3: { working: false, since: 1 }, 4: { working: true, since: 9 }, 5: { working: false, since: 2 } };
  const sorted = (sort: ProgressSort, byTag?: boolean) => sortTasks(tasks, sort, byTag, { starts, turn: ({ id }) => turns[id] }).map(item => item.id);
  assert.deepEqual(sorted('started'), [3, 5, 1, 2, 4], 'Tasks without a start come last, by last change');
  assert.deepEqual(sorted('turn'), [5, 3, 4, 1, 2], 'Stopped, working, then the rest');
  turns[5]!.checks = true;
  assert.deepEqual(sorted('turn'), [3, 4, 1, 5, 2], 'Running checks are not your turn');
  delete turns[5]!.checks;
  assert.deepEqual(sorted('turn', true), [5, 3, 4, 1, 2]);
  assert.deepEqual(sorted('started', true), [3, 5, 1, 4, 2]);
  assert.deepEqual(sortTasks(tasks, 'turn').map(item => item.id), ids('changed'), 'Without runs, by last change');
});
