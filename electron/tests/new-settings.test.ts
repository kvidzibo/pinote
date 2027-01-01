import assert from 'node:assert/strict';
import test from 'node:test';
import { allSeen, freshSettings, seenBefore, type ListedSetting } from '../src/new-settings.ts';

test('only what was added or described since is new or changed', () => {
  const sort: ListedSetting = { id: 'window/Sort', tab: 'window', name: 'Sort' }, limit: ListedSetting = { id: 'window/Limit', tab: 'window', name: 'Limit', choices: ['Always', 'Never'] };
  const seen = allSeen([sort, limit]), marks = (list: ListedSetting[], saved = seen) => freshSettings(list, seenBefore(list, saved)).map(({ name, mark, line }) => [name, mark, line]);
  assert.deepEqual(marks([sort, limit]), []);
  assert.deepEqual(marks([sort, limit, { id: 'window/Group', tab: 'window', name: 'Group', choices: ['By tag'] }]), [['Group', 'New', undefined]]);
  assert.deepEqual(marks([{ ...sort, changed: 'Sorts twice.' }, { ...limit, choices: ['Always', 'When red', 'Never'] }]), [['Sort', 'Changed', 'Sorts twice.'], ['Limit', 'Changed', 'New choice: When red.']]);
  assert.deepEqual(marks([sort, { ...limit, id: 'window/Usage', name: 'Usage', was: limit.id }]), []);
});
