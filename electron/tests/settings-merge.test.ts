import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeBar, mergeFooter, mergeKitty, mergeWatchers } from '../src/settings-merge.ts';
import type { FieldDefinition, FooterSettings, KittyShared, Watcher } from '../src/protocol.ts';

const field = (name: string, more: Partial<FieldDefinition> = {}): FieldDefinition => ({ name, label: name, type: 'text', link: true, format: '<value>', instructions: '', saved: true, ...more });
const footer = (fields: FieldDefinition[], more: Partial<FooterSettings> = {}): FooterSettings => ({ titleWidth: 60, fieldWidth: 60, maxFields: 4, bar: null, fieldsDefined: true, fields, ...more });
const names = (value: FooterSettings) => value.fields.map(item => item.name);

test('an edit goes on top of the file, one property at a time', () => {
  const merged = mergeFooter(footer([field('A'), field('B')]), footer([field('A', { type: 'list' })]), footer([field('A', { label: 'New' }), field('B'), field('C')], { maxFields: 7 }));
  assert.deepEqual(merged, footer([field('A', { type: 'list', label: 'New' }), field('C')], { maxFields: 7 }));
});
test('allowing agents one thing keeps another one revoked elsewhere', () => {
  const settings = (agentPermissions: KittyShared['agentPermissions'], commandPrefix = '/') => ({ commandPrefix, agentPermissions }) as KittyShared;
  assert.deepEqual(mergeKitty(settings({ start: false, done: false, remove: true }), settings({ start: false, done: true, remove: true }), settings({ start: false, done: false, remove: false }, '!')),
    settings({ start: false, done: true, remove: false }, '!'));
});
test('a new field keeps the place it was given', () => {
  const from = footer([field('A'), field('B')]), draft = footer([field('A'), field('X'), field('B')]);
  assert.deepEqual(names(mergeFooter(from, draft, from)), ['A', 'X', 'B']);
  assert.deepEqual(names(mergeFooter(from, footer([field('B'), field('A')]), footer([field('A'), field('C'), field('B')]))), ['B', 'A', 'C']);
  assert.deepEqual(mergeBar({ ...from, bar: ['A', 'B'] }, { ...draft, bar: ['A', 'X', 'B'] }, { ...from, bar: ['A', 'B'] }), ['A', 'X', 'B']);
});
test('an edited preset removed elsewhere stays added; an untouched one does not', () => {
  const from = footer([field('PRs')]), written = footer([field('PRs', { saved: false })]);
  assert.deepEqual(mergeFooter(from, footer([field('PRs', { label: 'Mine' })]), written).fields, [field('PRs', { label: 'Mine' })]);
  assert.deepEqual(mergeFooter(from, from, written).fields, written.fields);
});
test('a preset removed on both sides is suggested, and a choice switched back is no edit', () => {
  const preset = field('PRs', { saved: false });
  assert.deepEqual(mergeFooter(footer([field('A'), field('PRs')]), footer([field('A', { taskList: false, taskListSmall: true })]), footer([field('A', { taskList: true, taskListSmall: false }), preset])).fields,
    [field('A', { taskList: true, taskListSmall: false }), preset]);
  // PRs shows its icon in the task list unless switched off, which the file must then say.
  const prs = field('PRs', { taskList: true });
  assert.deepEqual(mergeFooter(footer([prs]), footer([{ ...prs, taskListIcon: false }]), footer([prs])).fields, [{ ...prs, taskListIcon: false }]);
});
test('watcher events are separate choices', () => {
  const watcher = (fieldEvents: string[], params = {}) => ({ id: 'a', path: '/a', appEvents: [], taskEvents: [], fieldEvents, fields: [], params }) as unknown as Watcher;
  const [merged] = mergeWatchers([watcher(['added', 'changed', 'removed'])], [watcher(['added', 'changed'], { mine: 1 })], [watcher(['changed', 'removed'], { theirs: 2 })],
    { app: [], task: [], field: ['added', 'changed', 'removed'] });
  assert.deepEqual([merged.fieldEvents, merged.params], [['changed'], { theirs: 2, mine: 1 }]);
  const rows = (from: object[], draft: object[], written: object[]) => mergeWatchers([watcher([], { rows: from })], [watcher([], { rows: draft })], [watcher([], { rows: written })], { app: [], task: [], field: [] })[0].params.rows;
  assert.deepEqual(rows([{ url: 'a' }], [{ url: 'a' }, {}], [{ url: 'a' }, { url: 'b' }]), [{ url: 'a' }, { url: 'b' }], 'A blank row is no edit');
  assert.deepEqual(rows([{ url: 'a' }, { url: 'b' }], [{ url: 'mine' }, { url: 'b' }], [{ url: 'a' }, { url: 'theirs' }]), [{ url: 'mine' }, { url: 'theirs' }]);
  assert.deepEqual(rows([{ url: 'a' }], [{ url: 'a' }, { url: 'mine' }], [{ url: 'theirs' }]), [{ url: 'theirs' }, { url: 'mine' }]);
});
