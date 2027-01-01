import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askModel, askPriced, ModelError, type AskProgress } from '../src/ask-model.ts';
import { piSays, restoreEnv } from './environment.ts';

/** A pi that records its request and prints an answer, and a models.json to fill in. */
function modelFixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pinote-ask-')), asked = join(root, 'asked'), saved = { ...process.env };
  t.after(() => { restoreEnv(saved); rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(root, 'pi'), `#!/bin/sh\n{ printf '%s\\n' "$PWD|$PI_SESSION_ID" "$@"; cat; } > '${asked}'\n${piSays('answer')}\n`, { mode: 0o700 });
  Object.assign(process.env, { PATH: `${root}:${process.env.PATH}`, PI_CODING_AGENT_DIR: root, PI_SESSION_ID: 'worker' });
  return { root, asked };
}
const ask = (model: string, extension?: string) => askModel(model, 'Prompt', 'Private input', { timeout: 30_000, maxTokens: 200, extension });

test('a hosted model is asked outside the project and session, without tools or context', async t => {
  const f = modelFixture(t);
  assert.equal(await ask('hosted/org/small'), 'answer');
  const request = readFileSync(f.asked, 'utf8');
  assert.match(request, /^\/\|\n--mode\njson\n--provider\nhosted\n--model\norg\/small\n/);
  for (const flag of ['thinking\nlow', 'no-session', 'no-tools', 'no-extensions', 'no-mcp', 'no-skills', 'no-prompt-templates', 'no-context-files', 'no-approve'])
    assert.ok(request.includes(`\n--${flag}\n`), `Isolated with --${flag}`);
  assert.ok(request.endsWith('\nPrivate input'), 'Sent through stdin');
  assert.ok(!request.includes('\n-e\n'));
  await ask('bridge/large', '/opt/bridge/index.ts');
  assert.ok(readFileSync(f.asked, 'utf8').includes('\n--no-extensions\n-e\n/opt/bridge/index.ts\n'), 'Only the extension that provides the model');
});
test('a recorded request keeps its session and tells how it goes, also without Pi', async t => {
  const f = modelFixture(t), directory = join(f.root, 'sessions'), parts: AskProgress[] = []; mkdirSync(directory);
  const recorded = (model: string) => askPriced(model, 'Prompt', 'Private input', { timeout: 30_000, maxTokens: 200, record: { directory, progress: part => parts.push(part) } });
  const update = (type: string, delta?: string) => JSON.stringify({ type: 'message_update', assistantMessageEvent: { type, delta } }), begin = JSON.stringify({ type: 'message_start', message: { role: 'assistant' } });
  writeFileSync(join(f.root, 'pi'), `#!/bin/sh\necho "$*" > '${f.asked}'; cat > /dev/null\ncat <<'END'\n${[JSON.stringify({ type: 'session', id: 'one' }), begin, update('thinking_start'), update('thinking_delta', 'Über'), begin, update('text_delta', 'ans')].join('\n')}\nEND\n${piSays('answer', { usd: 0.5 })}\n`, { mode: 0o700 });
  assert.equal((await recorded('hosted/small')).text, 'answer'); assert.match(readFileSync(f.asked, 'utf8'), new RegExp(`--session-dir ${directory} --no-tools`));
  assert.deepEqual(parts.splice(0), [{ sent: 'low' }, { session: 'one' }, { thinking: '' }, { thinking: 'Über' }, { again: true }, { text: 'ans' }]);
  const server = createServer((request, response) => response.end(JSON.stringify(request.method === 'POST' ? { choices: [{ message: { content: 'local answer' } }], usage: { prompt_tokens: 7, completion_tokens: 2 } } : request.url!.startsWith('/props') ? { is_sleeping: false } : { data: [{ id: 'small', owned_by: 'llamacpp' }] })));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done)); t.after(() => server.close());
  writeFileSync(join(f.root, 'models.json'), JSON.stringify({ providers: { local: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, models: [{ id: 'small' }] } } }));
  assert.equal((await recorded('local/small')).text, 'local answer'); const [file] = readdirSync(directory), [sent, { session }] = parts;
  assert.deepEqual(sent, { sent: 'off' }); assert.ok(file.endsWith(`_${session}.jsonl`));
  const messages = readFileSync(join(directory, file), 'utf8').trim().split('\n').flatMap(line => JSON.parse(line).message ?? []);
  assert.deepEqual(messages.map(({ role, content }) => [role, typeof content === 'string' ? content : content[0].text]), [['system', 'Prompt'], ['user', 'Private input'], ['assistant', 'local answer']]); assert.deepEqual([messages[2].usage.input, messages[2].usage.output], [7, 2]);
});
test('a price comes with the answer, and a failure says why without quoting the input', async t => {
  const f = modelFixture(t), answer = (script: string) => writeFileSync(join(f.root, 'pi'), `#!/bin/sh\ncat > /dev/null\n${script}\n`, { mode: 0o700 });
  const priced = () => askPriced('hosted/small', 'Prompt', 'Private input', { timeout: 30_000, maxTokens: 200 });
  answer(piSays('', { usd: 0.25, error: '529 overloaded' }) + '\n' + piSays('answer', { usd: 0.5 }));
  assert.deepEqual(await priced(), { text: 'answer', usd: 0.75, thinking: 'low' }, 'Pi asked again');
  for (const [error, reason] of [['Private input 401 unauthorized', 'not signed in (401)'], ['Private input', 'the request failed'], ["The 'small' model is not supported when using Codex with a ChatGPT account.", 'model not available']]) {
    answer(piSays('', { error })); await assert.rejects(priced(), (failure: ModelError) => failure.reason === reason && failure.retryAt === undefined, reason);
  }
  answer('echo "No models match" >&2; exit 1'); await assert.rejects(priced(), { reason: 'model not available' });
  const now = new Date(2026, 0, 5, 14, 30).getTime(), retry = (message: string) => new Date(new ModelError(message, now).retryAt!);
  const limit = (time: string) => `Claude quota exceeded — rate limit (five_hour) — resets ${time}: out of extra usage`;
  assert.deepEqual(retry(limit('3:00:00\u202fPM')), new Date(2026, 0, 5, 15, 1));
  assert.deepEqual(retry(limit('15:00:00')), new Date(2026, 0, 5, 15, 1));
  assert.deepEqual(retry(limit('12:10:00 AM')), new Date(2026, 0, 6, 0, 11), 'Tomorrow');
  assert.deepEqual(retry('429 Too many requests'), new Date(2026, 0, 5, 15, 0));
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
