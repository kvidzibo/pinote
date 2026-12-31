import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalStore } from '../extension/local-store.ts';
import { imageDirectory } from './host.ts';
import { contextTexts, launchFixture } from './kitty-session.ts';

test('commands on an ordinary task are recorded with their arguments, not literal messages or later prompts', async t => {
  const { open, request, temp } = launchFixture(t);
  const launch = request('Check the login'), client = await open(launch), database = join(temp, 'data/pinote/notes.db');
  const fire = (name: string, event: object = {}) => client.handlers.get(name)!(event, client.ctx);
  const send = async (text: string, prompt?: string, source = 'interactive') => {
    await fire('input', { text, source });
    if (prompt === undefined) return;
    await fire('before_agent_start', { prompt, systemPromptOptions: {} }); await fire('agent_start');
  };
  await send('/audit rejected'); // Without a login, for example.
  await send('From the phone', 'From the phone, wrapped', 'extension'); await fire('agent_settled');
  await send('/audit --cl  src/login\nand its tests', 'Audit this.');
  client.setIdle(false);
  await send('/review --deep'); await send('Also the docs'); await send('/unknown'); await send('/audit', undefined, 'extension');
  client.entries.push({ type: 'message', message: { role: 'assistant', usage: { totalTokens: 10, cost: { total: 0.5 } } } });
  client.setIdle(true); await fire('agent_settled');
  await send('/audit', '/audit'); await fire('agent_settled'); // Not expanded.
  await send('Thanks', 'Thanks'); await fire('agent_settled');
  const runs = LocalStore.commandRuns(database).sort((a, b) => Number(a.queued) - Number(b.queued));
  assert.deepEqual(runs.map(({ task, command, args, queued, usd }) => ({ task, command, args, queued, usd })), [
    { task: launch.task_id, command: 'audit', args: '--cl  src/login\nand its tests', queued: false, usd: 0.5 },
    { task: launch.task_id, command: 'review', args: '--deep', queued: true, usd: null },
  ]);
  assert.ok(runs[0].finished! >= runs[0].started); assert.equal(runs[1].finished, undefined);

  const started = await open(request('Another task', 'review'));
  await started.handlers.get('input')!({ text: '/review', source: 'extension' }, started.ctx);
  await started.handlers.get('before_agent_start')!({ prompt: 'Review this.', systemPromptOptions: {} }, started.ctx);
  await started.handlers.get('agent_start')!({}, started.ctx);
  assert.deepEqual(LocalStore.commandRuns(database).filter(run => run.finished === null).map(run => run.command), ['review'], 'A Start command counts');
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
