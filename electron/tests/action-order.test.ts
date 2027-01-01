import assert from 'node:assert/strict';
import test from 'node:test';
import { moveAlike, moveBeside, strays } from '../src/action-order.ts';

const move = (list: string, id: string, before: string, after: string) => moveAlike([...list], id, [...before], [...after]).join('');

test('a move is repeated in lists with another order', () => {
  assert.equal(move('abcd', 'b', 'abcd', 'acbd'), 'acbd');
  assert.equal(move('dcab', 'b', 'abcd', 'acbd'), 'dcab', 'Already past the same item');
  assert.equal(move('abxcd', 'c', 'abcd', 'acbd'), 'acbxd', 'Items only this list has keep their places');
  assert.equal(move('abd', 'b', 'abcd', 'acbd'), 'abd', 'The passed item is not in this list');
  assert.equal(move('dcba', 'c', 'abcd', 'cabd'), 'cdba', 'First is first everywhere');
  assert.equal(move('dcba', 'c', 'abcd', 'abdc'), 'dbac', 'Last is last everywhere');
  assert.equal(move('abd', 'c', 'abcd', 'acbd'), 'abd', 'Not in this list');
});
test('strays are the moved items', () => {
  assert.deepEqual(strays([...'abcd'], [...'abcd']), []);
  assert.deepEqual(strays([...'bcda'], [...'abcd']), ['a']);
  assert.deepEqual(strays([...'acbd'], [...'abcd']), ['c', 'b'], 'Either of two swapped neighbours could be the moved one');
  assert.deepEqual(strays([...'xbcay'], [...'abc']), ['a'], 'Items not shared do not count');
});

test('a move in a part of a list passes only what that part shows', () => {
  const all = ['start', 'tag', 'text', 'pin', 'judge', 'actions'];
  assert.deepEqual(moveBeside(all, ['text', 'judge', 'tag', 'actions'], 'tag'), ['start', 'text', 'pin', 'judge', 'tag', 'actions']);
  assert.deepEqual(moveBeside(all, ['judge', 'tag', 'text', 'actions'], 'judge'), ['start', 'judge', 'tag', 'text', 'pin', 'actions']);
  assert.deepEqual(moveBeside(all, ['tag', 'text', 'judge', 'actions'], 'tag'), all);
});
