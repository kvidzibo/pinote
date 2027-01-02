import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useLine } from '../src/use-log.ts';

test('the use log takes known names only', () => {
  assert.equal(useLine('page', 'review'), 'Used page review');
  assert.equal(useLine('settings', 'usage'), 'Used settings usage');
  assert.equal(useLine('action', 'start'), 'Used action start');
  assert.equal(useLine('action', 'bulk-done'), 'Used action bulk-done');
  for (const [event, name] of [['page', 'Private title'], ['page', 'start'], ['page', ''], ['action', 'custom:private'], ['settings', ['usage']], ['private', 'review'], ['constructor', 'name'], [undefined, undefined]])
    assert.equal(useLine(event, name), undefined);
});
