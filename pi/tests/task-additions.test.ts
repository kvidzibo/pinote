import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { addToTask, withoutAppended } from '../task-additions.ts';
import { contextTexts, launchFixture } from './kitty-session.ts';

test('Additions keep the title, a last-line command and previews in place, and are not repeated', () => {
  const both = { endings: ['?', '!!'], prepend: 'READ ONLY:', append: '- Do not edit' };
  const preview = `\n\n![a](pinote:sha256-${'a'.repeat(64)} "pinote:preview")`;
  for (const [text, expected] of [
    ['Why?', 'READ ONLY: Why?\n\n- Do not edit'],
    ['## Now!!  \nDetails\n', '## READ ONLY: Now!!  \nDetails\n\n- Do not edit'],
    ['Why?\n/review x', 'READ ONLY: Why?\n\n- Do not edit\n/review x'],
    [`Why?${preview}`, `READ ONLY: Why?\n\n- Do not edit${preview}`],
    ['Fix it\nWhy?', 'Fix it\nWhy?'],
    ['/etc/hosts wrong?', 'READ ONLY: /etc/hosts wrong?\n\n- Do not edit'],
  ]) {
    assert.equal(addToTask(text, both, '/'), expected);
    assert.equal(addToTask(expected, both, '/'), expected);
  }
  const heading = { endings: ['?'], prepend: '# READ ONLY', append: '' };
  assert.equal(addToTask('# READ ONLY Why?', heading), addToTask('Why?', heading));
});

test('Pi saves additions in the task before the agent gets it, and a restart still autostarts', async (t) => {
  const { open, request, configure, cli } = launchFixture(t);
  configure({ autostartPrompt: 'Go', taskAdditions: { append: '- READ ONLY' } });
  const launch = request('Why?'), expected = 'Why?\n\n- READ ONLY';
  const first = await open(launch);
  assert.deepEqual(contextTexts(first), [expected]);
  assert.deepEqual(first.sent, ['Go after pinote-startup-task']);
  const saved = cli('agent', 'get', String(launch.task_id));
  assert.equal(saved.text, expected);
  const again = await open({ ...launch, updated_at: saved.updated_at });
  assert.deepEqual(contextTexts(again), [expected]);
  assert.deepEqual(again.sent, ['Go after pinote-startup-task']);
  assert.equal(cli('agent', 'get', String(launch.task_id)).text, expected);
});

test('Appended text neither starts nor hides a command, and similar user text is kept', async (t) => {
  const additions = { endings: ['?'], prepend: '', append: 'Notes' };
  assert.equal(withoutAppended('Why?\n\nNotes\n/review x', additions, '/'), 'Why?\n/review x');
  assert.equal(withoutAppended('Why?\n\nNotes\nDetails', additions, '/'), 'Why?\n\nNotes\nDetails');
  assert.equal(withoutAppended('Plan\nWhy?\n\nNotes', additions), 'Plan\nWhy?\n\nNotes');
  const { open, request, configure, cli } = launchFixture(t);
  configure({ autostartPrompt: 'Go', commandOnStart: true, taskAdditions: { append: '/review scope' } });
  const restarted = await open(request('Why?\n\n/review scope'));
  assert.deepEqual(restarted.sent, ['Go after pinote-startup-task']);
  assert.deepEqual(contextTexts(restarted), ['Why?\n\n/review scope']);
  assert.deepEqual((await open(request('Renamed\n\n/review scope'))).sent, []);
  configure({ autostartPrompt: 'Go', commandOnStart: true, taskAdditions: { prepend: '/review' } });
  assert.deepEqual((await open(request('/review Why?'))).sent, ['Go after pinote-startup-task']);
  configure({ commandOnStart: true, taskAdditions: { append: 'READ ONLY' } });
  const only = request('/review why?');
  assert.deepEqual((await open(only)).sent, ['/review why? after pinote-startup-task']);
  assert.equal(cli('agent', 'get', String(only.task_id)).text, '/review why?');
});

test('Text that cannot be saved still reaches the agent, and invalid autostart settings do not hide the task', async (t) => {
  const { open, request, configure } = launchFixture(t);
  configure({ autostartSuffix: ['?', ''], taskAdditions: { append: 'READ ONLY' } });
  const long = await open(request('Why?\n' + '<b>&'.repeat(8190)));
  assert.match(contextTexts(long)[0], /^READ ONLY\n\nWhy\?/);
});

test('An edit made just before the addition is saved is kept', async (t) => {
  const { open, request, configure, cli, temp } = launchFixture(t);
  configure({ taskAdditions: { append: 'READ ONLY' } });
  const launch = request('Why?'), note = process.env.PINOTE_NOTE_COMMAND, wrapper = join(temp, 'note');
  // The first addition finds the task already changed.
  writeFileSync(wrapper, `#!/bin/sh
case " $* " in *" edit "*) [ -e '${temp}/raced' ] || { : > '${temp}/raced'; '${note}' --no-notify edit ${launch.task_id} 'Changed?' >/dev/null; } ;; esac
exec '${note}' "$@"
`);
  chmodSync(wrapper, 0o755);
  process.env.PINOTE_NOTE_COMMAND = wrapper;
  assert.deepEqual(contextTexts(await open(launch)), ['Changed?\n\nREAD ONLY']);
  assert.equal(cli('agent', 'get', String(launch.task_id)).text, 'Changed?\n\nREAD ONLY');
});
