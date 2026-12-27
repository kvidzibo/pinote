import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAutostart, parseStartPriority, startSources } from '../footer-config.ts';
import { kittySettings, saveKittySettings } from '../watcher-host.ts';
import { contextTexts, launchFixture } from './kitty-session.ts';

test('Autostart normalizes and validates all endings, storing a single ending as a string', (t) => {
  const { configure } = launchFixture(t);
  assert.deepEqual(parseAutostart({}).autostartSuffix, ['?']);
  const maximum = Array.from({ length: 100 }, (_, i) => String(i).padStart(100, 'x'));
  assert.deepEqual(parseAutostart({ autostartSuffix: maximum }).autostartSuffix, maximum);
  for (const autostartSuffix of [null, '', [], [...maximum, '!'], ['?', 1], ['?', ''], [' leading'], ['trailing '], ['two\nlines'], ['x'.repeat(101)]])
    assert.throws(() => parseAutostart({ autostartSuffix }), /autostartSuffix/);
  assert.throws(() => parseAutostart({ autostartPrompt: '\x1b' }), /autostartPrompt/);
  assert.throws(() => parseAutostart({ autostartWithoutPrompt: 'yes' }), /autostartWithoutPrompt/);
  assert.throws(() => parseAutostart({ autostart: 'sometimes' }), /autostart/);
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

test('Any-line autostart matches trimmed line endings but gives a final command priority', async (t) => {
  const { open, request, configure } = launchFixture(t);
  const settings = { autostartSuffix: ['?', 'go now'], autostartPrompt: 'Start', commandOnStart: true };
  const middle = request('Title\nReady to go now  \t\n/unknown');
  configure({ ...settings, autostart: 'title-or-text-ends-with' });
  assert.deepEqual((await open(middle)).editor.writes, ['is task clear?']);

  configure({ ...settings, autostart: 'any-line-ends-with' });
  assert.deepEqual((await open(middle)).sent, ['Start after pinote-startup-task']);
  const draft = await open(request('Title\nReady? Not yet\nDetails'));
  assert.deepEqual(draft.sent, []);
  assert.deepEqual(draft.editor.writes, ['is task clear?']);

  const command = await open(request('Title\nReady?\n/review changes'));
  assert.deepEqual(command.sent, ['/review changes after pinote-startup-task']);
  assert.deepEqual(contextTexts(command), ['Title\nReady?']);
});

test('Kitty autostart distinguishes title and text endings and respects disabled prompts', async (t) => {
  const { open, clients, request, configure } = launchFixture(t);
  const ask = request('# How hard would it be\n- to start at once?\n');
  configure({ autostartPrompt: 'Check scope\nthen wait' });
  assert.deepEqual((await open({ ...ask, prompt: '' })).sent, ['Check scope\nthen wait after pinote-startup-task'], 'An empty draft does not disable autostart');
  for (const config of [{ autostartPrompt: '' }, { autostart: 'never' }, { autostart: 'title-ends-with' }]) {
    configure(config);
    const draft = await open(ask);
    assert.deepEqual(draft.sent, [], JSON.stringify(config));
    assert.deepEqual(draft.editor.writes, ['is task clear?'], JSON.stringify(config));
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

test('Start priority is validated, saved, and kept when an older desktop omits it', t => {
  const { configure } = launchFixture(t);
  assert.deepEqual(parseStartPriority({}), ['start-command', 'last-line-command', 'autostart']);
  for (const startPriority of [null, 'autostart', [], ['autostart'], ['autostart', 'autostart', 'start-command'], [...startSources, 'other']])
    assert.throws(() => parseStartPriority({ startPriority }), /startPriority/);
  const reversed = [...startSources].reverse();
  configure({ startPriority: reversed });
  const { startPriority, ...older } = kittySettings();
  assert.deepEqual(startPriority, reversed);
  const raw = saveKittySettings(older, older.raw);
  assert.deepEqual(JSON.parse(raw).startPriority, reversed);
  assert.deepEqual(JSON.parse(saveKittySettings({ ...older, startPriority: [...startSources] }, raw)).startPriority, startSources);
});
