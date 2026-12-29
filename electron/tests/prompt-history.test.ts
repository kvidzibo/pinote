import assert from 'node:assert/strict';
import test from 'node:test';
import { addedCommands } from '../src/prompt-history.ts';

test('only commands added by an edit count as used', () => {
  assert.deepEqual(addedCommands('', '# Title\r\n/plan src\r\nSee /no and\n/usr/bin\n - /no\n/go'), ['plan', 'go']);
  assert.deepEqual(addedCommands('', '```sh\r\n/no\r\n```\r\n/go\n~~~~\n/no\n~~~\n/no'), ['go']);
  assert.deepEqual(addedCommands('```\n/go\n```', '/go'), ['go']);
  assert.deepEqual(addedCommands('/go\ntypo', '/go\nfixed'), []);
  assert.deepEqual(addedCommands('# Title\n/go', '# Title\n/go\n/review\n/go'), ['review', 'go']);
});
