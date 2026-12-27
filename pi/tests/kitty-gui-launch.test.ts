import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { initTheme } from '@earendil-works/pi-coding-agent';
import { getCapabilities, setCapabilities } from '@earendil-works/pi-tui';
import { registerTaskEntries } from '../extension/ui.ts';
import { taskImages } from '../extension/task-images.ts';
import { kittySession } from './kitty-session.ts';

test('GUI launch consent selects exactly one revision, persists, and never replaces or replays', async (t) => {
  const { cli, open, clients, temp, setExec } = kittySession(t);
  const task = cli('add', '--json', '--', 'Kitty launch target\n\n- A **Markdown** detail beyond the title.\n\n```python\nif ready:\n\tprocess()\n```');
  const request = { task_id: task.id, updated_at: task.updated_at, prompt: 'is task clear?' };
  const stale = await open({ ...request, updated_at: 'stale-revision' });
  assert.ok(stale.notices.length);
  assert.deepEqual(stale.editor.writes, []);
  assert.equal(stale.selection().selectedId, null);
  assert.equal(cli('agent', 'get', String(task.id)).state, 'active');
  assert.deepEqual(cli('agent', 'get', String(task.id))['pi-sessions'], [], 'Stale launches never record sessions');
  const malformed = await open('not-json');
  assert.ok(malformed.notices.some((notice) => notice.includes('invalid request')));
  const launched = await open(request, [{ type: 'thinking_level_change', thinkingLevel: 'off' }]);
  assert.deepEqual(launched.notices, []);
  const card = { id: task.id, text: task.text };
  assert.deepEqual(launched.cards(), [card]);
  assert.equal(launched.entries.at(-1).customType, 'pinote-startup-task', 'The card follows startup output of extensions loaded later');
  const contextAt = launched.entries.findIndex((entry) => entry.type === 'custom_message' && entry.customType === 'pinote-context');
  assert.ok(contextAt >= 0 && contextAt < launched.entries.findIndex((entry) => entry.customType === 'other-startup'), 'Task context is stored at session start, before the card');
  assert.equal(JSON.parse(launched.entries[contextAt].content).task.id, task.id);
  assert.equal(launched.editor.text, 'is task clear?');
  assert.deepEqual(launched.editor.writes, ['is task clear?']);
  assert.equal(cli('agent', 'get', String(task.id)).state, 'in_progress');
  assert.equal(launched.selection().selectedId, task.id);
  assert.equal(launched.selection().launch, undefined);
  const revision = cli('agent', 'get', String(task.id)).updated_at;
  await launched.handlers.get('session_start')!({ reason: 'reload' }, launched.ctx);
  await launched.discover('reload');
  assert.equal(launched.selection().selectedId, task.id);
  assert.equal(cli('agent', 'get', String(task.id)).updated_at, revision);
  assert.deepEqual(launched.cards(), [card], 'Reload does not duplicate the display entry');
  assert.deepEqual(launched.editor.writes, ['is task clear?']); // Never refill on reload.
  const launchSession = launched.ctx.sessionManager.getSessionId();
  assert.deepEqual(cli('agent', 'get', String(task.id))['pi-sessions'], [launchSession]);
  await launched.choose('Clear');
  await launched.choose('Kitty launch target');
  assert.deepEqual(cli('agent', 'get', String(task.id))['pi-sessions'], [launchSession], 'Reselection deduplicates the actual Pi ID');
  assert.equal(cli('agent', 'get', String(task.id)).updated_at, revision);
  const current = { ...request, updated_at: revision };
  const custom = await open({ ...current, prompt: 'Clarify scope\nthen wait 日本語' });
  assert.equal(custom.editor.text, 'Clarify scope\nthen wait 日本語');
  const sessions = [launchSession, custom.ctx.sessionManager.getSessionId()];
  assert.deepEqual(cli('agent', 'get', String(task.id))['pi-sessions'], sessions);
  const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
  assert.equal(await custom.handlers.get('before_agent_start')!(event, custom.ctx), undefined);
  const [message, ...more] = custom.entries.filter(entry => entry.customType === 'pinote-context');
  assert.equal(more.length, 0);
  assert.equal(message.customType, 'pinote-context');
  assert.equal(message.display, false);
  const { service: contextService, task: contextTask } = JSON.parse(message.content);
  assert.equal(contextService, 'pinote');
  assert.equal(contextTask.id, task.id);
  for (const id of sessions) assert.ok(!message.content.includes(id), 'Pi session IDs are not model context');
  assert.deepEqual(event.systemPromptOptions.sections, {}, 'No system prompt section');
  const occupied = await open(current, [], 'startup', 'Keep my draft');
  assert.equal(occupied.editor.text, 'Keep my draft');
  assert.deepEqual(occupied.editor.writes, []);
  assert.ok(occupied.notices.some((notice) => notice.includes('already contains a draft')));
  for (const prompt of ['', undefined]) {
    const disabled = await open({ ...current, prompt });
    assert.deepEqual(disabled.editor.writes, []);
    assert.equal(disabled.selection().selectedId, task.id);
  }
  const rpc = await open(current, [], 'startup', '', 'rpc');
  assert.deepEqual(rpc.editor.writes, []);
  assert.deepEqual(rpc.cards(), []);
  for (const prompt of [42, 'x'.repeat(4001), '\x1b[31m']) {
    const invalid = await open({ ...current, prompt });
    assert.ok(invalid.notices.some((notice) => notice.includes('invalid request')));
    assert.equal(invalid.selection().selectedId, null);
    assert.deepEqual(invalid.editor.writes, []);
  }
  // A task ending with "?" starts with the separate autostart prompt after the context and the card.
  const question = cli('add', '--json', '--', '# How hard would it be\n- to start at once?\n');
  const asked = await open({ task_id: question.id, updated_at: question.updated_at, prompt: 'is task clear?' });
  assert.deepEqual(asked.editor.writes, []);
  assert.deepEqual(asked.sent, ['? after pinote-startup-task']);
  assert.ok(asked.entries.some((entry) => entry.customType === 'pinote-context' && JSON.parse(entry.content).task.id === question.id));
  assert.deepEqual(launched.sent, [], 'Other tasks only get the draft');
  const ask = { task_id: question.id, updated_at: cli('agent', 'get', String(question.id)).updated_at, prompt: 'is task clear?' };
  const unprompted = await open({ ...ask, prompt: undefined });
  assert.equal(unprompted.selection().selectedId, question.id);
  assert.deepEqual(unprompted.sent, [], 'A selection-only handoff never starts a run');
  const other = cli('add', '--json', '--', 'Do not replace the resumed selection');
  const resumed = await open({ task_id: other.id, updated_at: other.updated_at }, [...launched.entries], 'resume');
  assert.equal(resumed.selection().selectedId, task.id);
  assert.deepEqual(resumed.editor.writes, []);
  assert.equal(cli('agent', 'get', String(other.id)).state, 'active');
  const retained = await open(undefined, [], 'new');
  assert.deepEqual(retained.cards(), [card], 'A retained selection is displayed in the new transcript');
  await retained.choose('Clear');
  assert.deepEqual((await open(undefined, [], 'new')).cards(), []);
  // By default, acknowledged completion exits Pi, so Kitty closes a launched tab.
  const closingTask = cli('add', '--json', '--', 'Close dedicated Kitty tab');
  const dedicated = await open({ task_id: closingTask.id, updated_at: closingTask.updated_at });
  dedicated.setIdle(false);
  await dedicated.choose('Complete');
  dedicated.setIdle(true);
  await dedicated.choose(undefined); // Cancel the task menu.
  assert.equal(dedicated.shutdowns, 0);
  assert.equal(cli('agent', 'get', String(closingTask.id)).state, 'in_progress');
  dedicated.notices.length = 0;
  await dedicated.choose('Complete');
  assert.equal(dedicated.shutdowns, 1);
  assert.deepEqual(dedicated.notices, [], 'completion exits without Git warnings');
  assert.equal(cli('agent', 'get', String(closingTask.id)).state, 'done');
  assert.equal(dedicated.selection().selectedId, null);

  // The setting applies to every Pi session, launched or not.
  const next = cli('add', '--json', '--', 'Normal Pi completion exits too');
  const normal = await open(undefined);
  await normal.choose('Normal Pi completion exits too');
  await normal.choose('Complete');
  assert.equal(normal.shutdowns, 1);
  assert.equal(cli('agent', 'get', String(next.id)).state, 'done');

  writeFileSync(join(temp, 'agent', 'pi-note.json'), JSON.stringify({ onTaskComplete: 'keep-open' }));
  const keptTask = cli('add', '--json', '--', 'Launched Pi stays open');
  const kept = await open({ task_id: keptTask.id, updated_at: keptTask.updated_at });
  await kept.choose('Complete');
  assert.equal(kept.shutdowns, 0);
  assert.equal(cli('agent', 'get', String(keptTask.id)).state, 'done');

  // A Kitty tab keeps the task it was opened for: a new conversation there continues it, one agent per task.
  const tabTask = cli('add', '--json', '--', 'Continue in this Kitty tab');
  let holder: string | undefined;
  mkdirSync(join(temp, 'run'), { mode: 0o700 });
  Object.assign(process.env, { KITTY_WINDOW_ID: '42', KITTY_LISTEN_ON: 'unix:/tmp/isolated-kitty-test', KITTY_PID: String(process.pid), XDG_RUNTIME_DIR: join(temp, 'run') });
  delete process.env.SSH_CONNECTION; delete process.env.SSH_TTY;
  setExec(async (_command, args) => ({ code: 0, stderr: '', stdout: args[3] !== 'ls' ? '' : JSON.stringify([{ tabs: [
    { id: 4, windows: [{ id: 41, foreground_processes: [{ pid: process.pid }], user_vars: { pinote_task: String(tabTask.id) } }] },
    { id: 5, windows: [{ id: 42, foreground_processes: [{ pid: process.pid }], user_vars: {} }, { id: 43, user_vars: holder === undefined ? {} : { pinote_task: holder } }] }] }]) }));
  await open({ task_id: tabTask.id, updated_at: tabTask.updated_at });
  assert.equal(readFileSync(join(temp, 'run/pinote/kitty-tabs', `${process.pid}-5`), 'utf8'), `${tabTask.id}\n${join(temp, 'data/pinote/notes.db')}`);
  holder = String(tabTask.id);
  assert.equal((await open(undefined)).selection().selectedId, null, 'Another Pi in the tab already holds the task');
  holder = String(keptTask.id);
  // A pre-upgrade tab kept the alias spelling even for link/child/..
  symlinkSync(join(temp, 'data'), join(temp, 'link'));
  mkdirSync(join(temp, 'data/child'));
  writeFileSync(join(temp, 'run/pinote/kitty-tabs', `${process.pid}-5`), `${tabTask.id}\n${join(temp, 'link/pinote/notes.db')}`);
  process.env.XDG_DATA_HOME = join(temp, 'link/child') + '/..';
  const continued = await open(undefined);
  process.env.XDG_DATA_HOME = join(temp, 'data');
  assert.equal(continued.selection().selectedId, tabTask.id);
  assert.deepEqual(continued.cards(), [{ id: tabTask.id, text: tabTask.text }]);
  assert.deepEqual(continued.notices, [`Pinote: continuing this Kitty tab's task #${tabTask.id}.`]);
  await continued.choose('Clear');
  assert.equal((await open(undefined, [], 'new')).selection().selectedId, tabTask.id, '/new continues the tab task too');
  assert.equal((await open(undefined, [{ type: 'message' }])).selection().selectedId, null, 'A resumed conversation keeps its own state');
  assert.equal((await open('not-json')).selection().selectedId, null, 'A rejected launch handoff selects nothing');
  process.env.KITTY_WINDOW_ID = '41';
  assert.equal((await open(undefined)).selection().selectedId, null, 'Other tabs are unaffected');
  // A task that changes while it is picked up fails closed and leaves the ordinary task list.
  process.env.KITTY_WINDOW_ID = '42';
  const delegate = (action: string) => {
    const revision = cli('agent', 'get', String(tabTask.id)).updated_at;
    const input = JSON.stringify({ protocol: 1, operation: 'agent_action', params: { id: tabTask.id, revision, action } });
    const bridge = join(dirname(process.env.PINOTE_NOTE_COMMAND!), 'pinote-electron-backend');
    assert.equal(JSON.parse(execFileSync(bridge, { input, encoding: 'utf8' })).ok, true);
  };
  delegate('assign');
  const delegated = await open(undefined);
  assert.equal(delegated.selection().selectedId, null);
  assert.deepEqual(delegated.notices, [], 'No pickup or manual selection hint for delegated tasks');
  delegate('unassign');
  const racing: any[] = [];
  racing.push = (...items: any[]) => {
    if (items[0]?.data?.state?.launch) execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', 'done', String(tabTask.id)]);
    return Array.prototype.push.apply(racing, items);
  };
  const changed = await open(undefined, racing);
  assert.deepEqual(changed.notices, [`Pinote: this Kitty tab's task #${tabTask.id} was not selected. Use /pinote to select manually.`]);
  assert.deepEqual([changed.selection().selectedId, changed.selection().launch], [null, undefined]);

  const saved = JSON.stringify(clients.map((client) => client.entries));
  assert.ok(!saved.includes('is task clear?') && !saved.includes('Clarify scope'));
});

test('the startup card shows stored task images inline, or a placeholder', () => {
  initTheme('dark', false);
  let render: Function, terminal: Record<string, unknown> = {};
  registerTaskEntries({ getSettings: () => ({ terminal }), registerEntryRenderer: (type: string, renderer: Function) => { if (type === 'pinote-startup-task') render = renderer; } } as any);
  const hash = 'a'.repeat(64), missing = 'b'.repeat(64), theme = { fg: (_color: string, text: string) => text };
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABh6FO1AAAAABJRU5ErkJggg==';
  const data = { id: 7, text: `Title\n![image](pinote:sha256-${hash})\n- after ![image](pinote:sha256-${missing})`, images: { [hash]: { mime: 'image/png', data: png } } };
  const original = getCapabilities();
  try {
    setCapabilities({ ...original, images: 'kitty' });
    const card = render!({ data }, {}, theme), rows = () => card.render(80) as string[], isImageLine = (row: string) => row.startsWith('\x1b_G');
    const shown = () => [rows().filter(isImageLine).length, rows().join('\n').match(/\[image\]/g)?.length ?? 0];
    assert.deepEqual(shown(), [1, 1], 'A stored image is inline; a missing one keeps its placeholder');
    assert.ok(rows().findIndex(isImageLine) < rows().findIndex((row) => row.includes('after [image]')), 'Text order is kept');
    const example = `![example](pinote:sha256-${hash})`;
    const literal = `Title\n\n\`${example}\`\n\n~~~md\n${example}\n~~~`;
    const renderImages = (text: string) => render!({ data: { ...data, text } }, {}, theme).render(80).filter(isImageLine).length;
    const title = `[details](https://example.com "${example}") and `;
    assert.deepEqual(taskImages(title + example), [{ start: title.length, end: title.length + example.length, hash }]);
    const ref = '![selected][choice]';
    assert.deepEqual(taskImages(`${ref}\n\n[choice]: pinote:sha256-${hash}`), [{ start: 0, end: ref.length, hash }]);
    const heading = `Implement ${ref}\n\n[choice]: pinote:sha256-${hash}\n\n`;
    assert.deepEqual(taskImages(heading + example), [{ start: heading.length, end: heading.length + example.length, hash }]);
    assert.equal(renderImages(heading + example), 1, 'A plain title cannot resolve a definition from the body');
    const table = `| Design ${ref} | Notes |\n| --- | --- |\n\n[choice]: pinote:sha256-${hash}`;
    assert.equal(renderImages(table), 1, 'A table header resolves its reference against the body');
    assert.equal(renderImages(`Title\n\n<pre>\nReady?\n\n${example}`), 1, 'HTML examples do not swallow the preview');
    assert.equal(renderImages(literal), 0, 'Code samples are never images');
    assert.equal(renderImages(`${literal}\n\n${example}`), 1, 'Only the attached copy is visible');
    assert.equal(renderImages(`Title\n\n![selected](pinote:sha256-${hash} "Option 1")`), 1, 'A titled attachment renders');
    terminal = { showImages: false };
    assert.deepEqual(shown(), [0, 2], 'The card on screen follows Pi\'s Show images setting');
    terminal = {};
    setCapabilities({ ...original, images: null });
    assert.deepEqual(shown(), [0, 2]);
  } finally { setCapabilities(original); }
});
