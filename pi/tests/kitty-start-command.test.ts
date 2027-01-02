import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startSources } from '../footer-config.ts';
import { contextTexts, launchFixture } from './kitty-session.ts';

test('the personal Start command overrides task commands and autostart once, without consuming task text', async t => {
  const { open, request, configure } = launchFixture(t);
  const text = 'Keep this task intact\n/audit private arguments';
  configure({ commandOnStart: true, autostart: 'always', autostartWithoutPrompt: true });
  const launched = await open(request(text, 'review'));
  assert.deepEqual(launched.userMessages, [['/review', { expandPromptTemplates: true, deliverAs: 'followUp' }]]);
  assert.deepEqual(launched.waits, [1000], 'Other extensions load first: they can shadow the template');
  assert.deepEqual(launched.editor.writes, []);
  assert.deepEqual(contextTexts(launched), [text]);
  const resumed = await open(undefined, launched.entries);
  assert.deepEqual(resumed.userMessages, []);
  configure({ commandOnStart: false, autostart: 'never' });
  assert.deepEqual((await open(request('Next', 'audit'))).sent, ['/audit after pinote-startup-task']);
});

test('a typed Start prompt is sent literally once at Start command priority and never drafted', async t => {
  const { open, request, configure } = launchFixture(t);
  const prompt = '/review {title}\nCheck the tests too.', text = 'Check this task\n/audit';
  configure({ commandOnStart: true, autostart: 'always', autostartPrompt: 'Go' });
  const launched = await open(request(text, { prompt }));
  assert.deepEqual(launched.userMessages, [[prompt, { deliverAs: 'followUp' }]]);
  assert.deepEqual(launched.waits, [250]);
  assert.deepEqual(launched.editor.writes, []);
  assert.deepEqual(contextTexts(launched), [text]);
  assert.deepEqual((await open(undefined, launched.entries)).userMessages, []);
});

test('Start priority decides between the Start command, last-line command and autostart', async t => {
  const { open, request, configure, clients } = launchFixture(t);
  const [start, line, auto] = startSources;
  const text = 'Ready?\n/audit now', body = 'Ready?';
  const all = { commandOnStart: true, autostart: 'any-line-ends-with', autostartPrompt: 'Go' };
  const sources = { [start]: '/review', [line]: '/audit now', [auto]: 'Go' };
  // Each source first, then each order of the other two when the task has no Start command.
  for (const [picked, startPriority] of [['review', [start, line, auto]], ['review', [line, start, auto]], ['review', [auto, start, line]],
    [undefined, [start, line, auto]], [undefined, [start, auto, line]]] as const) {
    configure({ ...all, startPriority });
    const winner = startPriority.find(source => picked || source !== start)!;
    const label = `${startPriority} with ${picked}`, client = await open(request(text, picked));
    assert.deepEqual(client.sent, [`${sources[winner]} after pinote-startup-task`], label);
    assert.deepEqual(contextTexts(client), [winner === line ? body : text], `${label}: only a command that runs is hidden`);
    assert.deepEqual(client.editor.writes, [], label);
  }
  // A Start command set on the task itself wins whatever the order.
  for (const startPriority of [[line, auto, start], [auto, line, start]]) {
    configure({ ...all, startPriority });
    const client = await open({ ...request(text, 'review'), ownStartCommand: true });
    assert.deepEqual(client.sent, ['/review after pinote-startup-task']); assert.deepEqual(contextTexts(client), [text]);
  }
  // A source that does not apply gives way to the next.
  configure({ ...all, startPriority: [auto, line, start] });
  assert.deepEqual((await open(request('Task\n/audit now', 'review'))).sent, ['/audit now after pinote-startup-task']);
  assert.deepEqual((await open(request('Task\n/missing', 'review'))).sent, ['/review after pinote-startup-task']);
  assert.deepEqual((await open(request('Task\n/missing'))).editor.writes, ['is task clear?']);
  for (const off of [{ autostart: 'never' }, { autostartPrompt: ' ' }]) {
    configure({ ...all, ...off, startPriority: [auto, line, start] });
    assert.deepEqual((await open(request(text, 'review'))).sent, ['/audit now after pinote-startup-task']);
  }
  configure({ ...all, autostart: 'always', autostartWithoutPrompt: true, startPriority: [auto, start, line] });
  assert.deepEqual((await open(request(text, 'review'))).sent, []);
  assert.equal(clients.at(-1)!.entries.filter(entry => entry.options?.triggerTurn).length, 1);
  // Unreadable settings never drop the explicit choice.
  configure({ ...all, startPriority: [auto] });
  assert.deepEqual((await open(request(text, 'review'))).sent, ['/review after pinote-startup-task']);
});

test('missing or malformed Start commands never fall through to the task command', async t => {
  const { open, request, configure } = launchFixture(t);
  configure({ commandOnStart: true, autostart: 'always' });
  for (const name of ['missing', 'shadowed', 'project-only']) {
    const unavailable = await open(request('Task\n/audit', name));
    assert.deepEqual(unavailable.sent, []);
    assert.ok(unavailable.notices.some(message => message.includes(`/${name}`)));
  }
  const invalid = await open(request('Another\n/audit', 'review arg'));
  assert.deepEqual(invalid.sent, []);
  assert.equal(invalid.cards().length, 0);
});

test('Kitty task commands require a fresh, valid interactive Start handoff', async (t) => {
  const { open, request, configure } = launchFixture(t);
  configure({ commandOnStart: true, autostart: 'always' });
  const launch = request('Title\n/audit');
  const selectionOnly = await open({ ...launch, prompt: undefined });
  assert.equal(selectionOnly.selection().selectedId, launch.task_id);
  assert.deepEqual(selectionOnly.userMessages, [], 'A selection-only handoff is not Start');
  assert.deepEqual(contextTexts(selectionOnly), ['Title\n/audit']);
  const carried = await open(undefined, [], 'new');
  assert.equal(carried.selection().selectedId, launch.task_id);
  assert.deepEqual(carried.userMessages, [], 'A new conversation with the same task is not Start');
  assert.deepEqual((await open({ ...launch, updated_at: 'stale-revision' })).userMessages, [], 'A stale launch cannot run the task command');
  assert.deepEqual((await open(launch, [{ type: 'message' }])).userMessages, [], 'A nonempty session cannot run the task command');
  assert.deepEqual((await open(launch, [], 'startup', '', 'rpc')).userMessages, [], 'A noninteractive session cannot run the task command');
});
