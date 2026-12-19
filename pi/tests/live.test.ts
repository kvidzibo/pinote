import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { LiveStore } from '../extension/live-store.ts';
import { kittySession } from './kitty-session.ts';

test('live startup consumes one handoff, publishes visible output only, and waits for idle before a reply', async t => {
  const { cli, open, temp } = kittySession(t);
  const text = '# Check reminders';
  const task = cli('agent', 'add', '--text=' + text);
  cli('agent', 'start', String(task.id), '--expected-updated-at', task.updated_at);
  const revision = cli('agent', 'get', String(task.id)).updated_at;
  const path = join(temp, 'data/pinote');
  mkdirSync(join(path, 'electron'), { recursive: true });
  const store = await LiveStore.open(join(path, 'notes.db'));
  t.after(() => store.close());
  const peer = randomUUID(), run = randomUUID();
  const token = store.reserve(peer, run, 'signature', task.id, revision, text);
  const launch = { task_id: task.id, updated_at: revision, live: token };
  const client = await open(launch);
  await wait(30);
  assert.deepEqual(client.sent, [text + ' after pinote-startup-task']);
  client.setIdle(false);
  const emit = (name: string, event = {}) => client.handlers.get(name)!(event, client.ctx);
  await emit('agent_start');
  await emit('message_update', { message: { role: 'assistant' }, assistantMessageEvent: { type: 'text_delta', delta: 'Checking…' } });
  const page = () => store.page(peer, run, 0)!;
  assert.equal(page().draft, 'Checking…');
  await emit('message_end', { message: { role: 'custom', content: 'secret context', display: false } });
  await emit('message_end', { message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'secret reasoning' }, { type: 'text', text: 'Found it' },
    { type: 'toolCall', name: 'read', id: 'one', arguments: { path: '/secret/file.kt' } },
  ] } });
  await emit('message_end', { message: { role: 'toolResult', toolCallId: 'one', toolName: 'read',
    content: [{ type: 'image', data: 'secret' }, { type: 'text', text: 'preview' }] } });
  assert.equal(page().draft, '');
  assert.deepEqual(page().events.map(e => e.text), ['Found it', 'read file.kt']);
  assert.equal(page().events[1].detail, 'preview');
  assert.ok(!JSON.stringify(page()).includes('secret'));
  const id = randomUUID();
  store.enqueue(peer, run, id, 'Please fix it.');
  await wait(1100);
  assert.equal(client.sent.length, 1);
  assert.ok(page().queued);
  client.setIdle(true);
  await wait(1100);
  assert.equal(client.sent.length, 2);
  assert.ok(client.sent[1].startsWith('Please fix it.'));
  await emit('session_shutdown', { reason: 'quit' });
  assert.equal(page().status, 'closed');
  assert.ok(store.enqueue(peer, run, randomUUID(), 'Wrong session'));
  const other = await open(launch);
  await wait(30);
  assert.deepEqual(other.sent, []);
});
