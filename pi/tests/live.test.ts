import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { LiveStore } from '../extension/live-store.ts';
import { kittySession } from './kitty-session.ts';

test('Pi claims a desktop launch exactly once through a notes.db file symlink', async t => {
  const { cli, open, temp } = kittySession(t);
  const profile = join(temp, 'data/pinote'), target = join(temp, 'actual');
  for (const dir of [profile, target]) mkdirSync(join(dir, 'electron'), { recursive: true });
  symlinkSync('../../actual/notes.db', join(profile, 'notes.db'));
  const text = '# Linked task';
  const task = cli('add', '--json', '--', text);
  cli('agent', 'start', String(task.id), '--expected-updated-at', task.updated_at);
  const revision = cli('agent', 'get', String(task.id)).updated_at;
  const store = await LiveStore.open(join(target, 'notes.db'));
  t.after(() => store.close());
  const token = store.reserve(randomUUID(), randomUUID(), 'signature', task.id, revision, text);
  const launch = { task_id: task.id, updated_at: revision, live: token };
  const first = await open(launch);
  await wait(30);
  assert.deepEqual(first.sent, [text + ' after pinote-startup-task']);
  const replay = await open(launch);
  await wait(30);
  assert.deepEqual(replay.sent, []);
  assert.equal(existsSync(join(profile, 'electron/live.db')), false);
});

test('first use follows links before .. even when notes.db does not exist yet', async t => {
  const { temp } = kittySession(t);
  mkdirSync(join(temp, 'actual/subdir'), { recursive: true });
  mkdirSync(join(temp, 'actual/electron'));
  symlinkSync('actual/subdir', join(temp, 'dir'));
  symlinkSync('dir/../notes.db', join(temp, 'notes.db'));
  const store = await LiveStore.open(join(temp, 'notes.db'));
  t.after(() => store.close());
  assert.ok(existsSync(join(temp, 'actual/electron/live.db')));
  assert.equal(existsSync(join(temp, 'actual/notes.db')), false);
});

test('live startup consumes one handoff, publishes visible output only, and waits for idle before a reply', async t => {
  const { cli, open, temp } = kittySession(t);
  const text = '# Check reminders';
  const task = cli('add', '--json', '--', text);
  cli('agent', 'start', String(task.id), '--expected-updated-at', task.updated_at);
  const revision = cli('agent', 'get', String(task.id)).updated_at;
  const path = join(temp, 'data/pinote');
  mkdirSync(join(path, 'electron'), { recursive: true });
  const store = await LiveStore.open(join(path, 'notes.db'));
  t.after(() => store.close());
  const peer = randomUUID(), run = randomUUID();
  const token = store.reserve(peer, run, 'signature', task.id, revision, text);
  // Run the live link's one-second poll on demand.
  let tick = () => {};
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (run: () => void, ms: number) => {
    if (ms === 1000) { tick = run; ms = 2 ** 30; }
    return interval(run, ms);
  });
  const launch = { task_id: task.id, updated_at: revision, live: token };
  const client = await open(launch);
  await wait(30);
  assert.deepEqual(client.sent, [text + ' after pinote-startup-task']);
  client.setIdle(false);
  const emit = (name: string, event = {}) => client.handlers.get(name)!(event, client.ctx);
  let aborts = 0;
  client.ctx.abort = () => { aborts++; };
  await emit('agent_start');
  await emit('message_update', { message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_delta', delta: 'Checking…' } });
  const page = () => store.page(peer, run, 0)!;
  assert.equal(page().draft, 'Checking…');
  await emit('message_end', { message: { role: 'custom', content: 'secret context', display: false } });
  await emit('message_end', { message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'secret reasoning' }, { type: 'text', text: 'Found it' },
    { type: 'toolCall', name: 'read', id: 'one', arguments: { path: '/secret/file.kt' } },
  ] } });
  await emit('tool_execution_start', { toolCallId: 'one', toolName: 'read' });
  assert.equal(page().activity, 'read file.kt');
  await emit('tool_execution_end', { toolCallId: 'one' });
  assert.equal(page().activity, '');
  await emit('message_end', { message: { role: 'toolResult', toolCallId: 'one', toolName: 'read', durationMs: 230,
    content: [{ type: 'image', data: 'secret' }, { type: 'text', text: 'preview' }] } });
  assert.equal(page().draft, '');
  assert.deepEqual(page().events.map(e => e.text), ['Found it', 'read file.kt']);
  assert.equal(page().events[1].detail, 'preview');
  assert.equal(page().events[1].durationMs, 230);
  assert.ok(!JSON.stringify(page()).includes('secret'));
  const id = randomUUID();
  store.enqueue(peer, run, id, 'Please fix it.');
  client.ctx.hasPendingMessages = () => true;
  const previous = page().turn!;
  assert.ok(store.requestStop(peer, run, previous));
  tick();
  assert.equal(aborts, 0, 'never dequeue local Kitty input');
  assert.equal(page().turn, undefined);
  assert.ok(page().queued);
  client.ctx.hasPendingMessages = () => false;
  await emit('message_end', { message: { role: 'user', content: 'Follow-up in Kitty' } });
  assert.equal(store.requestStop(peer, run, previous), false);
  const turn = page().turn!;
  assert.ok(turn);
  assert.ok(store.requestStop(peer, run, turn));
  assert.ok(page().stopping);
  tick(); // Stops the turn.
  tick(); // Pi is still busy.
  assert.equal(client.sent.length, 1);
  assert.ok(page().queued);
  assert.equal(aborts, 1);
  await emit('agent_end');
  assert.equal(page().turn, undefined);
  assert.equal(store.requestStop(peer, run, turn), false);
  client.setIdle(true);
  tick();
  assert.equal(client.sent.length, 2);
  assert.ok(client.sent[1].startsWith('Please fix it.'));
  await emit('agent_start');
  await emit('agent_end');
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==';
  const bytes = Buffer.from(data, 'base64'), hash = createHash('sha256').update(bytes).digest('hex');
  const body = `![image](pinote:sha256-${hash})`;
  const before = cli('agent', 'get', String(task.id));
  assert.equal(store.enqueue(peer, run, randomUUID(), body, new Map([[hash, { mime: 'image/png', bytes }]])), undefined);
  tick();
  const content = [{ type: 'text', text: body }, { type: 'image', data, mimeType: 'image/png' }];
  assert.deepEqual(client.userMessages[2], [content, { deliverAs: 'followUp' }]);
  await emit('message_end', { message: { role: 'user', content } });
  assert.equal(page().events.at(-1)?.kind, 'you');
  assert.ok(!JSON.stringify(page()).includes(data), 'the transcript must not reflect native image bytes');
  assert.deepEqual(cli('agent', 'get', String(task.id)), before, 'image replies do not edit the original task');
  await emit('session_shutdown', { reason: 'quit' });
  assert.equal(page().status, 'closed');
  assert.ok(store.enqueue(peer, run, randomUUID(), 'Wrong session'));
});
