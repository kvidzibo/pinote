import test from 'node:test';
import assert from 'node:assert/strict';
import { reminderDelay, reminderLabel, reminderPresets, shortAge } from '../src/reminder-times.ts';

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

test('the reminder button says what it sets', () => {
  const now = local('2026-12-19T02:02');
  assert.deepEqual(['2026-12-19T18:00', '2026-12-20T09:05', '2026-12-21T09:00', '2027-12-21T09:00', ''].map(at => reminderLabel(now, local(at))),
    ['Remind today 18:00', 'Remind tomorrow 09:05', 'Remind Mon 21 Dec 09:00', 'Remind Tue 21 Dec 2027 09:00', 'Remind']);
});

test('a short age rounds down to its largest unit', () => {
  const now = local('2026-12-19T12:00:00'), age = (minutes: number) => shortAge(now, new Date(now.getTime() - minutes * 60000));
  assert.deepEqual([-1, 0.9, 1, 59, 60, 1439, 1440, 60000].map(age), ['just now', 'just now', '1m ago', '59m ago', '1h ago', '23h ago', '1d ago', '41d ago']);
});
