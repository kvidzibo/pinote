import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatPlaceholders } from '../../pi/field-values.ts';
import { previewChipText } from '../src/field-format.ts';

test('only PRs and legacy PR offer the diff placeholder', () => {
  for (const name of ['PRs', 'PR']) assert.ok(formatPlaceholders(name).includes('<diff>'));
  for (const name of ['Owner', 'prs', 'PR links']) assert.deepEqual(formatPlaceholders(name), ['<value>', '<url>', '<number>']);
});

test('preview chips omit diff stats and keep the original entry when the format cannot show it', () => {
  const url = 'https://github.com/owner/repo/pull/42', parts = { value: 'Fix', url, number: '42' };
  assert.equal(previewChipText('<diff> #<number> <diff> <value> <diff>', url, parts), '#42 Fix');
  assert.equal(previewChipText('<url><diff>', url, parts), url);
  assert.equal(previewChipText(' <diff> ', url, parts), url);
  assert.equal(previewChipText('#<number> <diff>', 'pending', { value: 'pending' }), 'pending');
  assert.equal(previewChipText('  <value>  ', 'pending', { value: 'pending' }), '  pending  ');
});
