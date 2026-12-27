import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseAutostart, parseStartPriority, startSources } from '../footer-config.ts';
import { kittySettings, saveKittySettings } from '../watcher-host.ts';
import { imageDirectory } from './host.ts';
import { kittySession } from './kitty-session.ts';

function launchFixture(t: TestContext) {
  const session = kittySession(t);
  const { cli, temp } = session;
  const request = (text: string, startCommand?: string) => {
    const task = cli('add', '--json', '--', text);
    const started = cli('agent', 'start', String(task.id), '--expected-updated-at', task.updated_at);
    return { task_id: task.id, updated_at: started.updated_at, ...(startCommand ? { startCommand } : { prompt: 'is task clear?' }) };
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

function contextTexts(client: { entries: { customType: string; content: string }[] }): string[] {
  return client.entries.filter(entry => entry.customType === 'pinote-context').map(entry => JSON.parse(entry.content).task.text);
}

test('the personal Start command overrides task commands and autostart once, without consuming task text', async t => {
  const { open, request, configure } = launchFixture(t);
  const text = 'Keep this task intact\n/audit private arguments';
  configure({ commandOnStart: true, autostart: 'always', autostartWithoutPrompt: true });
  const launched = await open(request(text, 'review'));
  assert.deepEqual(launched.userMessages, [['/review', { expandPromptTemplates: true, deliverAs: 'followUp' }]]);
  assert.deepEqual(launched.editor.writes, []);
  assert.deepEqual(contextTexts(launched), [text]);
  const resumed = await open(undefined, launched.entries);
  assert.deepEqual(resumed.userMessages, []);
  configure({ commandOnStart: false, autostart: 'never' });
  assert.deepEqual((await open(request('Next', 'audit'))).sent, ['/audit after pinote-startup-task']);
});

test('Start priority decides between the Start command, last-line command and autostart', async t => {
  const { open, request, configure, clients } = launchFixture(t);
  const [start, line, auto] = startSources;
  const text = 'Ready?\n/audit now', body = 'Ready?';
  const all = { commandOnStart: true, autostart: 'any-line-ends-with', autostartPrompt: 'Go' };
  const sources = { [start]: '/review', [line]: '/audit now', [auto]: 'Go' };
  for (const startPriority of [[start, line, auto], [start, auto, line], [line, start, auto], [line, auto, start], [auto, start, line], [auto, line, start]]) {
    configure({ ...all, startPriority });
    for (const picked of ['review', undefined]) {
      const winner = startPriority.find(source => picked || source !== start)!;
      const label = `${startPriority} with ${picked}`, client = await open(request(text, picked));
      assert.deepEqual(client.sent, [`${sources[winner]} after pinote-startup-task`], label);
      assert.deepEqual(contextTexts(client), [winner === line ? body : text], `${label}: only a command that runs is hidden`);
      assert.deepEqual(client.editor.writes, [], label);
    }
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

test('Kitty Start invokes only the last line and omits it from agent context, not the saved task', async (t) => {
  const { open, request, configure, cli } = launchFixture(t);
  const enabled = { commandOnStart: true, autostartPrompt: 'Ordinary autostart' };
  const args = '  "two words" 日本語  --scope=task';
  configure({ ...enabled, autostart: 'always', autostartWithoutPrompt: true });
  const body = 'Task title\n/audit earlier\nKeep this text.';
  const text = `${body}\n/review${args}`;
  const start = request(text);
  const launched = await open(start);
  assert.deepEqual(launched.sent, [`/review${args} after pinote-startup-task`]);
  assert.deepEqual(launched.userMessages[0]?.[1], { expandPromptTemplates: true, deliverAs: 'followUp' }, 'Queue templates or skills if Pi is already busy');
  assert.deepEqual(launched.editor.writes, []);
  assert.deepEqual(contextTexts(launched), [body]);
  assert.equal(cli('agent', 'get', String(start.task_id)).text, text);
  assert.equal(launched.cards()[0].text, text);
  await launched.handlers.get('before_agent_start')!({ systemPromptOptions: {} }, launched.ctx);
  assert.deepEqual(contextTexts(launched), [body], 'The first run reuses the launch request');
  await launched.handlers.get('session_start')!({ reason: 'reload' }, launched.ctx);
  await launched.discover('reload');
  assert.equal(launched.userMessages.length, 1, 'Reload does not dispatch the command again');
  assert.equal(contextTexts(launched).at(-1), body);

  const edited = 'Edited task\n/review new arguments';
  execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', 'edit', String(start.task_id), edited]);
  await launched.handlers.get('before_agent_start')!({ systemPromptOptions: {} }, launched.ctx);
  assert.equal(contextTexts(launched).at(-1), edited, 'Never hide a new command that was not invoked');
  assert.equal(launched.userMessages.length, 1);

  configure({ ...enabled, commandPrefix: '!', autostart: 'never' });
  const prefixed = await open({ ...request('Title\n/review wrong prefix\n!audit --only docs'), prompt: '' });
  assert.deepEqual(contextTexts(prefixed), ['Title\n/review wrong prefix']);
  assert.deepEqual(prefixed.sent, ['/audit --only docs after pinote-startup-task']);
  assert.equal(prefixed.userMessages[0]?.[1]?.expandPromptTemplates, true);
  assert.deepEqual(prefixed.editor.writes, []);
});

test('CLI preview paragraphs preserve Kitty commands, their context and autostart suffixes', async t => {
  const { open, request, configure, cli, temp } = launchFixture(t);
  const file = join(temp, 'choice.png');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAABmJLR0QA/wD/AP+gvaeTAAAAFklEQVQYlWOcbfaJgRTARJLqUQ1EAgC8oQHTVrbvYwAAAABJRU5ErkJggg==', 'base64');
  const hash = createHash('sha256').update(png).digest('hex');
  writeFileSync(file, png);
  const attached = (text: string) => {
    const launch = request(text);
    const saved = cli('agent', 'attach', String(launch.task_id), '--preview', file, '--expected-updated-at', launch.updated_at);
    return { launch: { ...launch, updated_at: saved.updated_at }, text: saved.text };
  };
  const command = attached(`Implement layout\n\n> ~~~\n> ![Preview](pinote:sha256-${hash})\n> ~~~\n\n/review spacing`);
  const question = attached('Implement layout\nReady?');
  const html = attached('Implement layout\n\n<pre>\nReady?');
  const fence = attached('Implement layout\n\n```text\nReady?');
  const review = attached('Implement layout\n\n~~~text\n/review spacing');
  const leading = attached('~~~ Example?\nsample output');
  assert.ok(leading.text.startsWith('~~~ Example?\nsample output\n'));
  unlinkSync(file);
  configure({ commandOnStart: true, autostart: 'never' });
  const client = await open(command.launch);
  assert.deepEqual(client.sent, ['/review spacing after pinote-startup-task']);
  assert.deepEqual(contextTexts(client), [command.text.replace('\n/review spacing', '')]);
  assert.equal(client.cards()[0].text, command.text);
  assert.equal(client.cards()[0].images[hash].data, png.toString('base64'));
  assert.deepEqual(readFileSync(join(imageDirectory(temp), hash)), png);
  await client.handlers.get('session_start')!({ reason: 'reload' }, client.ctx);
  await client.discover('reload');
  assert.equal(client.sent.length, 1);
  assert.deepEqual(contextTexts(client).at(-1), command.text.replace('\n/review spacing', ''));
  const fenced = await open(review.launch);
  assert.deepEqual(fenced.sent, ['/review spacing after pinote-startup-task']);
  assert.deepEqual(contextTexts(fenced), [review.text.replace('\n/review spacing', '')]);
  configure({ autostart: 'title-or-text-ends-with', autostartPrompt: 'Begin' });
  for (const task of [leading, question, html, fence]) {
    const started = await open(task.launch);
    assert.deepEqual(started.sent, ['Begin after pinote-startup-task'], task.text);
    assert.equal(started.cards()[0].images[hash].data, png.toString('base64'));
  }
});

test('Kitty command arguments keep image access, and /new gets the full task without invoking it', async (t) => {
  const { open, request, configure } = launchFixture(t);
  configure({ commandOnStart: true });
  const command = `/review ![image](pinote:sha256-${'a'.repeat(64)})`;
  const text = `Fix layout\n${command}`;
  const launched = await open(request(text));
  assert.equal(launched.userMessages[0]?.[0], command);
  assert.deepEqual(contextTexts(launched), ['Fix layout']);
  assert.match(launched.entries.find(entry => entry.customType === 'pinote-context').content, /"images":"Read the image pinote:sha256-HASH from /);

  const carried = await open(undefined, [], 'new');
  assert.deepEqual(carried.userMessages, []);
  assert.deepEqual(contextTexts(carried), [text]);
});

test('Kitty Start does not dispatch commands without opt-in, registration, and column-one placement', async (t) => {
  const { open, request, configure, cli } = launchFixture(t);
  const audit = request('/audit task arguments');
  const ineligible = request('Title\n/audit earlier\nOrdinary last line');
  const enabled = { commandOnStart: true };
  for (const [label, config, launch] of [
    ['default off', {}, audit],
    ['explicitly off', { commandOnStart: false }, audit],
    ['earlier command only', enabled, ineligible],
    ['ordinary pasted image', enabled, request(`Title\n/audit earlier\n\n![image](pinote:sha256-${'a'.repeat(64)})`)],
    ['non-preview final line', enabled, request(`Title\n/audit earlier\n\nSee ![image](pinote:sha256-${'a'.repeat(64)})`)],
    ['unknown final command', enabled, request('Title\n/audit earlier\n/missing not registered')],
    ['partial match', enabled, request('Title\n/audit-extra')],
    ['indented', enabled, request('Title\n\t/audit indented')],
    ['inline', enabled, request('Title\nProse /audit inline')],
    ['unsafe', enabled, request('Title\n/audit unsafe\u202eargument')],
  ] as const) {
    configure({ ...config, autostart: 'never' });
    const client = await open({ ...launch, prompt: '/audit draft, not a task command' });
    assert.deepEqual(client.userMessages, [], label);
    assert.deepEqual(contextTexts(client), [cli('agent', 'get', String(launch.task_id)).text], label);
    assert.deepEqual(client.editor.writes, ['/audit draft, not a task command'], label);
  }

  const commandOnly = await open(audit);
  assert.equal(commandOnly.userMessages[0]?.[0], '/audit task arguments');
  assert.deepEqual(contextTexts(commandOnly), ['']);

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
  assert.deepEqual(contextTexts(selectionOnly), ['Title\n/audit']);
  const carried = await open(undefined, [], 'new');
  assert.equal(carried.selection().selectedId, launch.task_id);
  assert.deepEqual(carried.userMessages, [], 'A new conversation with the same task is not Start');
  assert.deepEqual((await open({ ...launch, updated_at: 'stale-revision' })).userMessages, [], 'A stale launch cannot run the task command');
  assert.deepEqual((await open(launch, [{ type: 'message' }])).userMessages, [], 'A nonempty session cannot run the task command');
  assert.deepEqual((await open(launch, [], 'startup', '', 'rpc')).userMessages, [], 'A noninteractive session cannot run the task command');
});
