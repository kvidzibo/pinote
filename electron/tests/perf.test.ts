import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { perfLog } from '../src/perf.ts';

test('performance log rotates within its size limit and never writes content', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinote-perf-'));
  try {
    const path = join(root, 'perf.log'), limit = 700, problems: unknown[] = [];
    const log = perfLog({ version: '1.2.3', run: 'test-run', names: ['snapshot', 'busy'], limit, failed: error => problems.push(error) });
    log.open(path);
    for (let call = 1; call <= 80; call++) {
      log.record('backend', { call, ms: 40, op: 'snapshot', result: 'busy', text: 'task body', path: '/private/path' });
      log.fromPage([
        { event: 'refresh', time: Date.now(), name: 'task title', fields: { ms: 12, tasks: 1, tag: 'private tag', ok: 'private error' } },
        { event: 'private event', time: Date.now(), fields: { ms: 40 } },
      ]);
    }
    await log.flush();
    const files = (await readdir(root)).sort();
    assert.deepEqual(files, ['perf.log', 'perf.log.1', 'perf.log.2', 'perf.log.3']);
    const calls: number[] = [];
    for (const name of files.reverse()) {
      const file = join(root, name);
      assert.ok((await stat(file)).size <= limit);
      const data = await readFile(file, 'utf8');
      assert.doesNotMatch(data, /task body|task title|\/private\/path|private (?:tag|event|error)/);
      for (const line of data.trim().split('\n')) {
        const record = JSON.parse(line);
        assert.ok(record.time && record.version === '1.2.3' && record.run === 'test-run');
        if (record.event === 'backend') {
          assert.equal(record.op, 'snapshot'); assert.equal(record.result, 'busy');
          calls.push(record.call);
        } else { assert.equal(record.event, 'refresh'); assert.equal(record.tasks, 1); }
      }
    }
    assert.equal(calls.at(-1), 80);
    assert.ok(calls[0] > 1 && calls.every((call, index) => call === calls[0] + index));
    assert.deepEqual(problems, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});
