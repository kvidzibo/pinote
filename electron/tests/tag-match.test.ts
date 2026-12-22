import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchingTag } from '../src/tag-match.ts';

test('new tag preview resolves legacy case-fold ties by exact spelling then code point, not snapshot order', () => {
  const first = { name: 'STRASSE', folder: '/first' }, second = { name: 'Straße', folder: '/second' };
  for (const tags of [[second, first], [first, second]]) {
    assert.equal(matchingTag(tags, 'Straße'), second);
    assert.equal(matchingTag(tags, 'strasse'), first);
    assert.equal(matchingTag(tags, 'new'), undefined);
  }
});
