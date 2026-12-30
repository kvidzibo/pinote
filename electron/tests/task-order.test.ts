import test from 'node:test';
import assert from 'node:assert/strict';
import { sortByKey, sortTasks, type TaskSort } from '../src/task-order.ts';

const task = (id: number, tag: string | null, minute: number) => ({ id, tag, updated_at: `2026-01-01T00:0${minute}:00Z` });
const tasks = [task(1, 'work', 5), task(2, null, 9), task(3, 'Home', 1), task(4, 'work', 7), task(5, 'Home', 7)];
const ids = (sort?: TaskSort, byTag?: boolean) => sortTasks(tasks, sort, byTag).map(item => item.id);

test('a key sorts numbers highest first and text A to Z, with missing ones last and ties in place', () => {
  const sorted = (...keys: (number | string | null | undefined)[]) => sortByKey(keys.map((key, id) => ({ key, id })), item => item.key).map(item => item.id);
  assert.deepEqual(sorted(null, 0, 2, undefined, 0.5, 2), [2, 5, 4, 1, 0, 3]);
  assert.deepEqual(sorted('task 10', null, 'Task 2', 'alpha', 'ALPHA'), [3, 4, 2, 0, 1]);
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
