import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVerdict } from '../src/judge.ts';

test('only a complete verdict is accepted', () => {
  const verdict = { verdict: 'send_back', reason: 'The tests still run.' };
  for (const answer of [JSON.stringify(verdict), '```json\n' + JSON.stringify(verdict) + '\n```\n']) assert.deepEqual(parseVerdict(answer), verdict);
  for (const answer of ['', 'finished', 'null', '{"verdict":"finished"}', '{"verdict":"finished","reason":" "}', '{"verdict":"done","reason":"x"}', 'Sure: ' + JSON.stringify(verdict)])
    assert.throws(() => parseVerdict(answer), /unusable answer/, answer);
});
