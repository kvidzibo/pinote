import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseAutostart } from '../footer-config.ts';
import { kittySettings, saveKittySettings } from '../watcher-host.ts';
import { kittySession } from './kitty-session.ts';

function launchFixture(t: TestContext) {
  const session = kittySession(t);
  const { cli, temp } = session;
  const request = (text: string) => {
    const task = cli('agent', 'add', '--text=' + text);
    cli('agent', 'start', String(task.id), '--expected-updated-at', task.updated_at);
    return { task_id: task.id, updated_at: cli('agent', 'get', String(task.id)).updated_at, prompt: 'is task clear?' };
  };
  const configure = (value: object) => writeFileSync(join(temp, 'agent', 'pi-note.json'), JSON.stringify(value));
  return { ...session, request, configure };
}

test('Autostart normalizes and validates all endings, storing a single ending as a string', (t) => {
  const { configure } = launchFixture(t);
  assert.deepEqual(parseAutostart({}).autostartSuffix, ['?']);
  const maximum = Array.from({ length: 100 }, (_, i) => String(i).padStart(100, 'x'));
  assert.deepEqual(parseAutostart({ autostartSuffix: maximum }).autostartSuffix, maximum);
  for (const autostartSuffix of [null, '', [], [...maximum, '!'], ['?', 1], ['?', ''], [' leading'], ['trailing '], ['two\nlines'], ['x'.repeat(101)]])
    assert.throws(() => parseAutostart({ autostartSuffix }), /autostartSuffix/);
  configure({ autostartSuffix: 'go now' });
  const legacy = kittySettings();
  assert.deepEqual(legacy.autostartSuffix, ['go now']);
  const raw = saveKittySettings({ ...legacy, autostartSuffix: ['?', '!'] }, legacy.raw);
  assert.deepEqual(JSON.parse(raw).autostartSuffix, ['?', '!']);
  assert.deepEqual(kittySettings().autostartSuffix, ['?', '!']);
  assert.equal(JSON.parse(saveKittySettings({ ...legacy, autostartSuffix: ['!'] }, raw)).autostartSuffix, '!');
});

test('Kitty starts for either literal ending and keeps the draft for invalid lists', async (t) => {
  const { open, request, configure } = launchFixture(t);
  const settings = { autostartSuffix: ['?', '!'], autostartPrompt: 'Review' };
  configure(settings);
  for (const text of ['Ready?', 'Start!\n'])
    assert.deepEqual((await open(request(text))).sent, ['Review after pinote-startup-task']);
  const title = request('Start!\nDetails');
  assert.deepEqual((await open(title)).editor.writes, ['is task clear?']);
  configure({ ...settings, autostart: 'title-ends-with' });
  assert.deepEqual((await open(title)).sent, ['Review after pinote-startup-task']);
  configure({ autostartSuffix: ['?', ''] });
  const invalid = await open(request('Ready?'));
  assert.deepEqual(invalid.sent, []);
  assert.deepEqual(invalid.editor.writes, ['is task clear?']);
});

test('Kitty autostart settings distinguish title and text endings, and invalid settings draft', async (t) => {
  const { open, clients, request, configure } = launchFixture(t);
  const ask = request('# How hard would it be\n- to start at once?\n');
  const current = request('Kitty launch target');
  configure({ autostartPrompt: 'Check scope\nthen wait' });
  assert.deepEqual((await open({ ...ask, prompt: '' })).sent, ['Check scope\nthen wait after pinote-startup-task'], 'An empty draft does not disable autostart');
  for (const [config, questionSent, otherSent] of [[{ autostartPrompt: '' }, false, false], [{ autostartPrompt: '\x1b' }, false, false],
    [{ autostartWithoutPrompt: 'yes' }, false, false], [{ autostart: 'never' }, false, false], [{ autostart: 'always' }, true, true],
    [{ autostartSuffix: 'at once?' }, true, false], [{ autostartSuffix: '!' }, false, false], [{ autostart: 'sometimes' }, false, false],
    [{ autostart: 'title-ends-with' }, false, false], [{ autostart: 'title-ends-with', autostartSuffix: 'would it be' }, true, false],
    [{ autostart: 'text-ends-with', autostartSuffix: 'would it be' }, false, false],
    [{ autostart: 'title-or-text-ends-with', autostartSuffix: 'would it be' }, true, false], [{ autostart: 'title-or-text-ends-with' }, true, false]] as const) {
    configure(config);
    const again = await open(ask), plain = await open({ ...current, prompt: 'go' });
    assert.equal(again.sent.length, +questionSent, JSON.stringify(config));
    assert.deepEqual(again.editor.writes, questionSent ? [] : ['is task clear?'], JSON.stringify(config));
    assert.equal(plain.sent.length, +otherSent, JSON.stringify(config));
  }
  assert.ok(!JSON.stringify(clients.map(client => client.entries)).includes('is task clear?'));
});

test('Promptless autostart starts one turn after the card with only the task in model context', async (t) => {
  const { open, request, configure } = launchFixture(t);
  configure({ autostartWithoutPrompt: true, autostartPrompt: '' });
  const ask = request('What changed?');
  const client = await open(ask);
  assert.deepEqual(client.sent, []);
  assert.deepEqual(client.editor.writes, []);
  const turns = () => client.entries.filter(entry => entry.options?.triggerTurn);
  assert.equal(turns().length, 1);
  const [trigger] = turns();
  assert.equal(trigger.display, false);
  assert.equal(client.entries[client.entries.indexOf(trigger) - 1].customType, 'pinote-startup-task');
  const messages = client.entries.filter(entry => entry.type === 'custom_message').map(entry => ({ ...entry, role: 'custom' }));
  const result = await client.handlers.get('context_with_system')!({ messages }, client.ctx);
  assert.equal(result.messages.length, 1);
  assert.equal(JSON.parse(result.messages[0].content).task.id, ask.task_id);
  await client.discover('reload');
  assert.equal(turns().length, 1);

  configure({ autostartWithoutPrompt: true, autostartPrompt: 'Saved prompt' });
  const saved = await open(ask);
  assert.deepEqual(saved.sent, []);
  assert.equal(saved.entries.filter(entry => entry.options?.triggerTurn).length, 1);

  for (const state of ['busy', 'finished'] as const) {
    const interrupted = await open(ask, [], 'startup', '', 'tui', undefined, state);
    assert.deepEqual(interrupted.sent, []);
    assert.ok(!interrupted.entries.some(entry => entry.options?.triggerTurn), 'No empty follow-up after another turn starts');
  }
  const other = await open(request('Not a question'));
  assert.deepEqual(other.editor.writes, ['is task clear?']);
  assert.ok(!other.entries.some(entry => entry.options?.triggerTurn));
});

test('Kitty Start sends the first eligible task command instead of autostart', async (t) => {
  const { open, request, configure } = launchFixture(t);
  const enabled = { commandOnStart: true, autostartPrompt: 'Ordinary autostart' };
  const args = '  "two words" 日本語  --scope=task';
  configure({ ...enabled, autostart: 'always', autostartWithoutPrompt: true });
  const start = request(`Task title\n /audit indented\n/missing not registered\n/review${args}\n/audit later`);
  const launched = await open(start);
  assert.deepEqual(launched.sent, [`/review${args} after pinote-startup-task`]);
  assert.deepEqual(launched.userMessages[0]?.[1], { expandPromptTemplates: true, deliverAs: 'followUp' }, 'Queue templates or skills if Pi is already busy');
  assert.deepEqual(launched.editor.writes, []);
  await launched.handlers.get('session_start')!({ reason: 'reload' }, launched.ctx);
  await launched.discover('reload');
  assert.equal(launched.userMessages.length, 1, 'Reload does not dispatch the command again');

  configure({ ...enabled, commandPrefix: '!', autostart: 'never' });
  const prefixed = await open({ ...request('Title\n/review wrong prefix\n!audit --only docs\n!review later'), prompt: '' });
  assert.deepEqual(prefixed.sent, ['/audit --only docs after pinote-startup-task']);
  assert.equal(prefixed.userMessages[0]?.[1]?.expandPromptTemplates, true);
  assert.deepEqual(prefixed.editor.writes, []);
});

test('Kitty Start does not dispatch commands without opt-in, registration, and column-one placement', async (t) => {
  const { open, request, configure } = launchFixture(t);
  const audit = request('/audit task arguments');
  const ineligible = request('Title\n/audit-extra\n/missing not registered\n\t/audit indented\nProse /audit inline\n/audit unsafe\u202eargument');
  const enabled = { commandOnStart: true };
  for (const [label, config, launch] of [
    ['default off', {}, audit],
    ['explicitly off', { commandOnStart: false }, audit],
    ['no eligible task line', enabled, ineligible],
  ] as const) {
    configure({ ...config, autostart: 'never' });
    const client = await open({ ...launch, prompt: '/audit draft, not a task command' });
    assert.deepEqual(client.userMessages, [], label);
    assert.deepEqual(client.editor.writes, ['/audit draft, not a task command'], label);
  }

  configure({ ...enabled, autostart: 'always', autostartPrompt: '/audit literal autostart' });
  const fallback = await open(ineligible);
  assert.deepEqual(fallback.sent, ['/audit literal autostart after pinote-startup-task']);
  assert.notEqual(fallback.userMessages[0]?.[1]?.expandPromptTemplates, true);
  assert.deepEqual(fallback.editor.writes, []);
});

test('Kitty task commands require a fresh, valid interactive Start handoff', async (t) => {
  const { open, request, configure } = launchFixture(t);
  configure({ commandOnStart: true, autostart: 'always' });
  const launch = request('Title\n/audit');
  const selectionOnly = await open({ ...launch, prompt: undefined });
  assert.equal(selectionOnly.selection().selectedId, launch.task_id);
  assert.deepEqual(selectionOnly.userMessages, [], 'A selection-only handoff is not Start');
  const carried = await open(undefined, [], 'new');
  assert.equal(carried.selection().selectedId, launch.task_id);
  assert.deepEqual(carried.userMessages, [], 'A new conversation with the same task is not Start');
  assert.deepEqual((await open({ ...launch, updated_at: 'stale-revision' })).userMessages, [], 'A stale launch cannot run the task command');
  assert.deepEqual((await open(launch, [{ type: 'message' }])).userMessages, [], 'A nonempty session cannot run the task command');
  assert.deepEqual((await open(launch, [], 'startup', '', 'rpc')).userMessages, [], 'A noninteractive session cannot run the task command');
});
