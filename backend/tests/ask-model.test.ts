import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askModel } from '../src/ask-model.ts';
import { restoreEnv } from './environment.ts';

/** A pi that records its request and prints an answer, and a models.json to fill in. */
function modelFixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pinote-ask-')), asked = join(root, 'asked'), saved = { ...process.env };
  t.after(() => { restoreEnv(saved); rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(root, 'pi'), `#!/bin/sh\n{ printf '%s\\n' "$PWD|$PI_SESSION_ID" "$@"; cat; } > '${asked}'\nprintf answer\n`, { mode: 0o700 });
  Object.assign(process.env, { PATH: `${root}:${process.env.PATH}`, PI_CODING_AGENT_DIR: root, PI_SESSION_ID: 'worker' });
  return { root, asked };
}
const ask = (model: string, extension?: string) => askModel(model, 'Prompt', 'Private input', { timeout: 30_000, maxTokens: 200, extension });

test('a hosted model is asked outside the project and session, without tools or context', async t => {
  const f = modelFixture(t);
  assert.equal(await ask('hosted/org/small'), 'answer');
  const request = readFileSync(f.asked, 'utf8');
  assert.match(request, /^\/\|\n--print\n--provider\nhosted\n--model\norg\/small\n/);
  for (const flag of ['thinking\nlow', 'no-session', 'no-tools', 'no-extensions', 'no-mcp', 'no-skills', 'no-prompt-templates', 'no-context-files', 'no-approve'])
    assert.ok(request.includes(`\n--${flag}\n`), `Isolated with --${flag}`);
  assert.ok(request.endsWith('\nPrivate input'), 'Sent through stdin');
  assert.ok(!request.includes('\n-e\n'));
  await ask('bridge/large', '/opt/bridge/index.ts');
  assert.ok(readFileSync(f.asked, 'utf8').includes('\n--no-extensions\n-e\n/opt/bridge/index.ts\n'), 'Only the extension that provides the model');
});
test('a local model is asked only while llama.cpp has it loaded', async t => {
  const f = modelFixture(t);
  const model = { id: 'small', owned_by: 'llamacpp' }, router = (value: string) => ({ ...model, status: { value } });
  let data: object[] = [], sleeping: boolean | undefined = false; const paths = new Set<string>();
  const server = createServer((request, response) => {
    paths.add(`${request.method} ${request.url}`);
    response.end(JSON.stringify(request.method === 'POST' ? { choices: [{ message: { content: 'local answer' } }] }
      : request.url!.startsWith('/props') ? { is_sleeping: sleeping } : { data }));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done)); t.after(() => server.close());
  // Comments and trailing commas are allowed in models.json.
  for (const host of ['127.0.0.1', 'localhost']) {
    writeFileSync(join(f.root, 'models.json'), `{ // mine\n"providers": { "local": { "baseUrl": "http://${host}:${(server.address() as AddressInfo).port}/v1", "models": [{ "id": "small" },] } } }`);
    data = []; await assert.rejects(ask('local/small'), /not loaded/, host);
  }
  for (const list of [[], [router('unloaded')], [router('loading')], [{ ...model, owned_by: 'library' }], [model, { ...model, id: 'other' }]]) {
    data = list; await assert.rejects(ask('local/small'), /not loaded/);
  }
  data = [model];
  for (const value of [true, undefined]) { sleeping = value; await assert.rejects(ask('local/small'), /not loaded/); }
  sleeping = false;
  for (const list of [[model], [router('loaded'), { ...router('unloaded'), id: 'other' }]]) { data = list; assert.equal(await ask('local/small'), 'local answer'); }
  assert.deepEqual([...paths], ['GET /v1/models', 'GET /props?model=small&autoload=false', 'POST /v1/chat/completions?autoload=false'], 'Only requests that never load a model');
  assert.ok(!existsSync(f.asked), 'Pi cannot forbid loading');
  server.closeAllConnections(); await new Promise(done => server.close(done));
  await assert.rejects(ask('local/small'));
});
