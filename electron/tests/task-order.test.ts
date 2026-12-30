import test from 'node:test';
import assert from 'node:assert/strict';
import { sortTasks } from '../src/task-order.ts';

const task = (id: number, tag: string | null, minute: number) => ({ id, tag, updated_at: `2026-01-01T00:0${minute}:00Z` });
const tasks = [task(1, 'work', 5), task(2, null, 9), task(3, 'Home', 1), task(4, 'work', 7), task(5, 'Home', 7)];
const ids = (...options: [('oldest' | 'newest' | 'changed')?, boolean?]) => sortTasks(tasks, ...options).map(item => item.id);

test('tasks sort by age or last change, and group by tag within that order', () => {
  assert.deepEqual(ids(), [1, 2, 3, 4, 5]);
  assert.deepEqual(ids('newest'), [5, 4, 3, 2, 1]);
  assert.deepEqual(ids('changed'), [2, 5, 4, 1, 3]);
  assert.deepEqual(ids('oldest', true), [3, 5, 1, 4, 2]);
  assert.deepEqual(ids('newest', true), [5, 3, 4, 1, 2]);
  assert.deepEqual(ids('changed', true), [5, 3, 4, 1, 2]);
});
