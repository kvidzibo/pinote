import test from 'node:test';
import assert from 'node:assert/strict';
import { reminderDelay, reminderPresets } from '../src/reminder-times.ts';

const local = (text: string) => new Date(text);
const shown = (now: string) => reminderPresets(local(now)).map(([label, when]) => `${label} = ${when.toString().slice(0, 21)}`);

test('reminder presets follow the current time', () => {
  // A Saturday morning: all four, Monday two days on.
  assert.deepEqual(shown('2026-12-19T02:02'), ['+1 h = Sat Dec 19 2026 03:02', 'Today 18:00 = Sat Dec 19 2026 18:00', 'Tomorrow 09:00 = Sun Dec 20 2026 09:00', 'Mon 09:00 = Mon Dec 21 2026 09:00']);
  // A Sunday evening: 18:00 has passed, and tomorrow is the Monday, so the Monday preset is the one after.
  assert.deepEqual(shown('2026-12-20T19:30'), ['+1 h = Sun Dec 20 2026 20:30', 'Tomorrow 09:00 = Mon Dec 21 2026 09:00', 'Mon 09:00 = Mon Dec 28 2026 09:00']);
  // A Monday: the next Monday, not today.
  assert.equal(shown('2026-12-21T08:00')[3], 'Mon 09:00 = Mon Dec 28 2026 09:00');
});

test('reminder delay names the day and the distance', () => {
  const now = local('2026-12-19T02:02');
  assert.equal(reminderDelay(now, local('2026-12-19T02:47')), 'Today · in 45 min');
  assert.equal(reminderDelay(now, local('2026-12-19T18:00')), 'Today · in 15 h 58 min');
  assert.equal(reminderDelay(now, local('2026-12-20T09:00')), 'Tomorrow · in 1 day 6 h');
  assert.equal(reminderDelay(now, local('2026-12-21T09:00')), 'Monday 21 Dec · in 2 days 6 h');
  assert.equal(reminderDelay(now, local('2026-12-19T02:00')), 'Today · already due');
  assert.equal(reminderDelay(now, local('')), '');
});
