import assert from 'node:assert/strict';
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
    ['/review why?', '/review why?'],
  ]) {
    assert.equal(addToTask(text, both, '/'), expected);
    assert.equal(addToTask(expected, both, '/'), expected);
  }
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
  assert.equal(withoutAppended('Why?\n\nNotes\n/review x', additions), 'Why?\n/review x');
  assert.equal(withoutAppended('Plan\nWhy?\n\nNotes', additions), 'Plan\nWhy?\n\nNotes');
  const { open, request, configure } = launchFixture(t);
  configure({ autostartPrompt: 'Go', commandOnStart: true, taskAdditions: { append: '/review scope' } });
  const restarted = await open(request('Why?\n\n/review scope'));
  assert.deepEqual(restarted.sent, ['Go after pinote-startup-task']);
  assert.deepEqual(contextTexts(restarted), ['Why?\n\n/review scope']);
});

test('Text that cannot be saved still reaches the agent, and invalid autostart settings do not hide the task', async (t) => {
  const { open, request, configure } = launchFixture(t);
  configure({ autostartSuffix: ['?', ''], taskAdditions: { append: 'READ ONLY' } });
  const long = await open(request('Why?\n' + '<b>&'.repeat(8190)));
  assert.match(contextTexts(long)[0], /^READ ONLY\n\nWhy\?/);
});
