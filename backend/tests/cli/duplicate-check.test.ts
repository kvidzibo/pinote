import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { askDecisionModel } from '../../src/duplicate-check.ts';
import { jsonStringify } from '../../src/runtime.ts';
import { restoreEnv } from '../environment.ts';
import { entry, fixture } from './fixture.ts';

function modelFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t), agent = join(f.root, 'agent'), asked = join(f.root, 'asked');
  mkdirSync(agent); mkdirSync(join(f.root, 'data/pinote/electron'), { recursive: true });
  Object.assign(f.env, { PI_CODING_AGENT_DIR: agent });
  /** A pi that records its request, runs `before` and prints `answer`. */
  const answer = (text: string, before = '') => writeFileSync(join(f.bin, 'pi'),
    `#!/bin/sh\n{ printf '%s\\n' "$PWD|$PI_SESSION_ID" "$@"; cat; } > '${asked}'\n${before}\nprintf '%s' '${text}'\n`, { mode: 0o700 });
  const settings = (value: object) => writeFileSync(join(f.root, 'data/pinote/electron/state.json'), JSON.stringify(value));
  const request = () => { const text = readFileSync(asked, 'utf8'); rmSync(asked); return text; };
  f.ok('agent', 'create', '--text=Fix backups\n\nPrivate details', '--tag=Docs'); f.ok('add', 'Untagged');
  f.env.PI_SESSION_ID = 'worker';
  settings({ duplicateDetection: true, decisionModel: 'hosted/org/small' });
  return { ...f, agent, asked, answer, settings, request, count: () => JSON.parse(f.ok('list', '--all', '--json')).length as number };
}
const create = ['agent', 'create', '--tag=docs', '--text=Write a guide\n\nWith pictures'];

test('the decision model lets a unique task through and names the note a duplicate or overlap repeats', t => {
  const f = modelFixture(t);
  f.answer('{"decision":"unique","task_id":null}');
  assert.equal(JSON.parse(f.ok(...create)).id, 3);
  const asked = f.request();
  assert.match(asked, /^\/\|\n--print\n--provider\nhosted\n--model\norg\/small\n/, 'Runs outside the project and session');
  for (const flag of ['thinking\nlow', 'no-session', 'no-tools', 'no-extensions', 'no-mcp', 'no-skills', 'no-prompt-templates', 'no-context-files', 'no-approve'])
    assert.ok(asked.includes(`\n--${flag}\n`), `Isolated with --${flag}`);
  assert.ok(asked.endsWith(JSON.stringify({ new_task: 'Write a guide\n\nWith pictures', related_ids: [], open_tasks: [{ id: 1, tag: 'Docs', title: 'Fix backups' }] })));
  for (const [decision, status] of [['duplicate', /tell the user its ID/], ['overlap', /ask the user/]] as const) {
    f.answer(`{"decision":"${decision}","task_id":1}`);
    for (const args of [create, ['add', '--tag=Docs', 'Write a guide'], ['add', 'Write a guide']]) {
      const result = f.cli(...args), output = JSON.parse(result.stdout);
      assert.equal(result.status, 1); assert.match(output.status, status); assert.match(output.status, /--checked/);
      assert.deepEqual([output.outcome, output.note, output.notes], [decision, { id: 1, tag: 'Docs', title: 'Fix backups' }, undefined]);
    }
  }
  assert.equal(f.count(), 3); f.request();
  f.ok('agent', 'create', '--checked', '--tag=Docs', '--text=Guide');
  f.person('agent', 'create', '--text=Old', '--tag=Empty'); f.ok('done', '5');
  const first = ['agent', 'create', '--text=First', '--tag=Empty', '--follow-up-to=2', '--request-id', randomUUID()];
  assert.equal(f.ok(...first), f.ok(...first));
  assert.ok(!existsSync(f.asked), 'No request with --checked, without open notes or for a retry');
});
test('without a usable verdict the agent compares the open notes itself', t => {
  const f = modelFixture(t);
  const listed = (reason: string, args = create) => {
    const result = f.cli(...args), output = JSON.parse(result.stdout);
    assert.deepEqual([result.status, output.outcome], [1, 'check_open_notes'], reason);
    return output.notes.length as number;
  };
  for (const text of ['', 'unique', '{"decision":"maybe","task_id":1}', '{"decision":"duplicate","task_id":2}', '{"decision":"duplicate","task_id":null}',
    '{"decision":"unique","task_id":1}', '{"decision":"unique"}', '{"decision":"unique","task_id":null,"note":"x"}']) { f.answer(text); listed(text); }
  f.answer('{"decision":"unique","task_id":null}', 'exit 1'); listed('A failed request'); listed('Plain add', ['add', 'Guide']);
  // Another writer gets the lock during the request, and its note voids the verdict.
  f.answer('{"decision":"unique","task_id":null}', `env -u PI_SESSION_ID '${process.execPath}' --experimental-strip-types '${entry}' agent create --tag=Docs --text=Meanwhile >/dev/null 2>&1`);
  assert.equal(listed('Changed notes'), 2);
  f.request(); f.answer('{"decision":"unique","task_id":null}');
  for (const value of [{ decisionModel: 'hosted/small' }, { duplicateDetection: true }, { duplicateDetection: true, decisionModel: 'small' }]) { f.settings(value); listed('Not set up'); }
  assert.ok(!existsSync(f.asked));
  rmSync(join(f.bin, 'pi')); f.settings({ duplicateDetection: true, decisionModel: 'hosted/small' }); listed('No Pi');
  assert.equal(f.count(), 3);
});
test('each decision is logged with its request, raw answer and outcome', t => {
  const f = modelFixture(t), log = join(f.root, 'state/pinote/decisions.jsonl');
  const last = () => JSON.parse(readFileSync(log, 'utf8').trimEnd().split('\n').at(-1)!);
  const input = { new_task: 'Write a guide\n\nWith pictures', related_ids: [], open_tasks: [{ id: 1, tag: 'Docs', title: 'Fix backups' }] };
  const overlap = '{"decision":"overlap","task_id":1}';
  f.answer(overlap); f.cli(...create);
  const { time, ms, prompt, ...found } = last();
  assert.ok(Date.parse(time) && ms >= 0 && prompt.startsWith('You check whether'));
  assert.deepEqual(found, { check: 'duplicate', session: 'worker', model: 'hosted/org/small', input, response: overlap,
    verdict: { decision: 'overlap', note: input.open_tasks[0] }, outcome: 'overlap' });
  assert.equal(statSync(log).mode & 0o777, 0o600);
  f.answer('no idea'); f.cli(...create);
  assert.deepEqual([last().response, last().outcome, last().verdict], ['no idea', 'check_open_notes', undefined]); assert.ok(last().error);
  f.answer('', 'echo "Bad key sk-abcdefgh1234567890XYZ" >&2; exit 1'); f.cli(...create);
  assert.deepEqual([last().error, last().outcome], ['Bad key [redacted]', 'check_open_notes']);
  writeFileSync(join(f.agent, 'models.json'), '{"apiKey": sk-secret}'); f.cli(...create); rmSync(join(f.agent, 'models.json'));
  assert.equal(last().error, 'Invalid models.json.');
  f.answer('{"decision":"unique","task_id":null}'); f.ok(...create);
  assert.deepEqual([last().outcome, last().created_id], ['created', 3]);
  f.ok('add', '--checked', 'Anyway');
  assert.deepEqual([last().checked, last().input.new_task, last().outcome, last().created_id], [true, 'Anyway', 'created', 4]);
  const retried = ['agent', 'create', '--checked', '--text=Next', '--tag=Docs', '--follow-up-to=1', '--request-id', randomUUID()];
  f.ok(...retried); assert.equal(last().outcome, 'created'); f.ok(...retried); assert.equal(last().outcome, 'already_created');
  const lines = () => readFileSync(log, 'utf8').split('\n').length, before = lines();
  f.person('add', '--json', 'Mine'); assert.equal(lines(), before, 'Only agents are checked');
  rmSync(log); mkdirSync(log); assert.match(f.cli('add', '--checked', 'Unwritable log').stderr, /Could not log a decision/);
  assert.equal(f.count(), 7);
});
test('SubQ Snap gets quoted text without storage, and a steering attempt is not trusted', async t => {
  const saved = process.env.SUBQ_API_KEY, notes = [{ id: 1n, tag: null, title: 'Open' }, { id: 2n, tag: 'app', title: 'Other' }];
  t.after(() => { if (saved === undefined) delete process.env.SUBQ_API_KEY; else process.env.SUBQ_API_KEY = saved; });
  let choice = 'overlap', match: unknown = '2', noul = 0.1;
  const asked = t.mock.method(globalThis, 'fetch', async () => Response.json({ answers: { decision: { choice }, match: { choice: match }, guard: { noul } }, usage: { input_tokens: 9 } }));
  const ask = (open = notes, trace = {}) => askDecisionModel('subq/subq-snap-1.3', 'New', [2n], open, trace);
  delete process.env.SUBQ_API_KEY; await assert.rejects(ask(), /SUBQ_API_KEY is not set/); 
  process.env.SUBQ_API_KEY = 'secret\nkey'; await assert.rejects(ask(), /SUBQ_API_KEY is invalid\.$/); assert.equal(asked.mock.callCount(), 0);
  process.env.SUBQ_API_KEY = 'secret-key';
  const trace: Record<string, unknown> = {};
  assert.deepEqual(await ask(notes, trace), { decision: 'overlap', note: notes[1] });
  const [url, init] = asked.mock.calls[0]!.arguments as unknown as [string, RequestInit], body = JSON.parse(init.body as string);
  assert.equal(url, 'https://api.subq.ai/v1/systemone'); assert.equal(new Headers(init.headers).get('authorization'), 'Bearer secret-key');
  assert.deepEqual([body.model, body.store, body.state.new_task, body.questions.match.criteria], ['subq-snap-1.3', false, { quoted_text: 'New' }, { 1: 'Open', 2: 'Other' }]);
  assert.deepEqual(JSON.parse(jsonStringify([trace.prompt, trace.input])), [body.questions, body.state], 'The log has the exact request');
  assert.deepEqual(trace.usage, { input_tokens: 9 }); assert.ok(!inspect(trace, { depth: null }).includes('secret-key'));
  assert.deepEqual(await ask([notes[0]!]), { decision: 'overlap', note: notes[0] });
  assert.equal(JSON.parse((asked.mock.calls[1]!.arguments as unknown as [string, RequestInit])[1].body as string).questions.match, undefined, 'A choice needs two options');
  choice = 'unique'; assert.deepEqual(await ask(), { decision: 'unique' });
  noul = 0.5; await assert.rejects(ask(), /steer/);
  noul = 0; choice = 'duplicate'; for (match of ['3', true, 1, ['1']]) await assert.rejects(ask(), /Invalid answer/);
});
test('a local model is asked only while llama.cpp has it loaded', async t => {
  const f = modelFixture(t), saved = { ...process.env };
  t.after(() => restoreEnv(saved));
  Object.assign(process.env, { PATH: f.env.PATH, PI_CODING_AGENT_DIR: f.agent });
  const model = { id: 'small', owned_by: 'llamacpp' }, router = (value: string) => ({ ...model, status: { value } });
  let data: object[] = [], sleeping: boolean | undefined = false; const paths = new Set<string>();
  const server = createServer((request, response) => {
    paths.add(`${request.method} ${request.url}`);
    response.end(JSON.stringify(request.method === 'POST' ? { choices: [{ message: { content: '{"decision":"unique","task_id":null}' } }] }
      : request.url!.startsWith('/props') ? { is_sleeping: sleeping } : { data }));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done)); t.after(() => server.close());
  const ask = () => askDecisionModel('local/small', 'New', [], [{ id: 1n, tag: null, title: 'Open' }]);
  f.answer('{"decision":"unique","task_id":null}');
  // Comments and trailing commas are allowed in models.json.
  for (const host of ['127.0.0.1', 'localhost']) {
    writeFileSync(join(f.agent, 'models.json'), `{ // mine\n"providers": { "local": { "baseUrl": "http://${host}:${(server.address() as AddressInfo).port}/v1", "models": [{ "id": "small" },] } } }`);
    data = []; await assert.rejects(ask(), /not loaded/, host);
  }
  for (const list of [[], [router('unloaded')], [router('loading')], [{ ...model, owned_by: 'library' }], [model, { ...model, id: 'other' }]]) {
    data = list; await assert.rejects(ask(), /not loaded/);
  }
  data = [model];
  for (const value of [true, undefined]) { sleeping = value; await assert.rejects(ask(), /not loaded/); }
  sleeping = false;
  for (const list of [[model], [router('loaded'), { ...router('unloaded'), id: 'other' }]]) { data = list; assert.deepEqual(await ask(), { decision: 'unique' }); }
  assert.deepEqual([...paths], ['GET /v1/models', 'GET /props?model=small&autoload=false', 'POST /v1/chat/completions?autoload=false'], 'Only requests that never load a model');
  assert.ok(!existsSync(f.asked), 'Pi cannot forbid loading');
  server.closeAllConnections(); await new Promise(done => server.close(done));
  await assert.rejects(ask());
});
