import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { addToTask, missingAdditions, withoutAppended } from '../task-additions.ts';
import { parseTaskAdditions } from '../footer-config.ts';
import { contextTexts, launchFixture } from './kitty-session.ts';

test('Additions keep the title, a last-line command and previews in place, and are not repeated', () => {
  const both = [{ endings: ['?', '!!'], prepend: 'READ ONLY:', append: '- Do not edit' }];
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
  const heading = [{ endings: ['?'], prepend: '# READ ONLY', append: '' }];
  assert.equal(addToTask('# READ ONLY Why?', heading), addToTask('Why?', heading));
});

test('Every matching rule applies in order, once', () => {
  const rule = (endings: string[], prepend: string, append: string) => ({ endings, prepend, append });
  const rules = [rule(['?'], 'READ', 'A'), rule(['!!'], 'URGENT', 'Fix'), rule(['?', '(research)'], 'READ ONLY', 'B\n\nA'), rule(['why?'], 'READ', 'C')];
  for (const [text, expected] of [
    ['So why?', 'READ READ ONLY So why?\n\nA\n\nB\n\nA\n\nC'],
    ['# What?\n/review', '# READ READ ONLY What?\n\nA\n\nB\n\nA\n/review'],
    ['READ ONLY What?', 'READ READ ONLY What?\n\nA\n\nB\n\nA'],
    ['Now!!', 'URGENT Now!!\n\nFix'],
    ['Plan', 'Plan'],
  ]) {
    assert.equal(addToTask(text, rules, '/'), expected);
    assert.equal(addToTask(expected, rules, '/'), expected);
    assert.deepEqual(missingAdditions(expected, rules), []);
  }
  assert.equal(withoutAppended(addToTask('So why?\n/review', rules, '/'), rules, '/'), 'READ READ ONLY So why?\n/review');
  const overlap = ['Checklist:\n\nRead docs', 'Report findings', 'Read docs\n\nReport findings'].map(append => rule(['?'], '', append));
  assert.equal(withoutAppended(addToTask('Why?', overlap), overlap), 'Why?');
  assert.deepEqual(missingAdditions('READ What?\n\nA', rules), ['READ ONLY', 'B\n\nA']);
  assert.deepEqual(parseTaskAdditions({ taskAdditions: rules }), rules);
  assert.deepEqual([parseTaskAdditions({}), parseTaskAdditions({ taskAdditions: rules[1] })], [[], [rules[1]]]);
  assert.throws(() => parseTaskAdditions({ taskAdditions: [rules[0], 'x'] }), /object or an array/);
  assert.throws(() => parseTaskAdditions({ taskAdditions: ['a', 'b', 'c'].map(letter => ({ append: letter.repeat(4000) })) }), /8000 characters/);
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

test('Additions neither are nor hide a command, and similar user text is kept', async (t) => {
  const additions = [{ endings: ['?'], prepend: '', append: 'Notes' }];
  assert.equal(withoutAppended('Why?\n\nNotes\n/review x', additions, '/'), 'Why?\n/review x');
  assert.equal(withoutAppended('Why?\n\nNotes\nDetails', additions, '/'), 'Why?\n\nNotes\nDetails');
  assert.equal(withoutAppended('Why?\n\nNotes\n\nNotes', additions), 'Why?\n\nNotes');
  assert.equal(withoutAppended('Plan\nWhy?\n\nNotes', additions), 'Plan\nWhy?\n\nNotes');
  const { open, request, configure, cli } = launchFixture(t);
  for (const added of [{ append: 'Then\n/review' }, { prepend: '/review' }]) assert.throws(() => parseTaskAdditions({ taskAdditions: added }), /cannot be a command/);
  configure({ commandOnStart: true, taskAdditions: { append: 'READ ONLY' } });
  const only = request('/review why?');
  assert.deepEqual((await open(only)).sent, ['/review why? after pinote-startup-task']);
  assert.equal(cli('agent', 'get', String(only.task_id)).text, '/review why?');
  configure({ commandOnStart: true });
  const ran = await open(request('Why?\n/review now'));
  configure({ taskAdditions: { append: 'READ ONLY' } });
  await ran.handlers.get('before_agent_start')!({ systemPromptOptions: {} }, ran.ctx);
  assert.deepEqual(contextTexts(ran).at(-1), 'Why?');
});

test('A command that starts the task keeps the additions out, following Start priority', async (t) => {
  const { open, request, configure, cli } = launchFixture(t);
  const text = (id: number) => cli('agent', 'get', String(id)).text;
  const settings = { commandOnStart: true, autostartPrompt: 'Go', autostart: 'title-ends-with', taskAdditions: [{ endings: ['?', '!'], append: 'READ ONLY' }] };
  const prompt = (client: Awaited<ReturnType<typeof open>>) => client.handlers.get('before_agent_start')!({ systemPromptOptions: {} }, client.ctx);
  const cases: [string[], string, string | undefined, string, string][] = [
    [['last-line-command', 'autostart', 'start-command'], 'Why?\n/review x', undefined, '/review x', 'Why?\n/review x'],
    [['autostart', 'last-line-command', 'start-command'], 'Why?\n/review x', undefined, 'Go', 'Why?\n\nREAD ONLY\n/review x'],
    [['last-line-command', 'autostart', 'start-command'], 'Why?', 'audit', 'Go', 'Why?\n\nREAD ONLY'],
    [['last-line-command', 'autostart', 'start-command'], 'Now!', 'audit', '/audit', 'Now!'],
    [['start-command', 'last-line-command', 'autostart'], 'Why?', 'audit', '/audit', 'Why?'],
    [['last-line-command', 'autostart', 'start-command'], 'Why?\n/unknown', undefined, 'Go', 'Why?\n\nREAD ONLY\n/unknown'],
    [['last-line-command', 'autostart', 'start-command'], 'Why?\n/etc/hosts', undefined, 'Go', 'Why?\n\nREAD ONLY\n/etc/hosts'],
  ];
  for (const [startPriority, task, startCommand, sent, saved] of cases) {
    configure({ ...settings, startPriority });
    const launch = request(task, startCommand), client = await open(launch);
    assert.equal(client.sent[0]?.split(' after ')[0], sent, task);
    await prompt(client); await prompt(client);
    assert.equal(text(launch.task_id), saved, `${task} ${startPriority}`);
  }
  // One that ran still counts after a reload.
  configure(settings);
  const ran = request('Why?', 'audit'); const { entries, ctx } = await open(ran);
  await prompt(await open(undefined, entries, 'reload', '', 'tui', ctx.sessionManager.getSessionId()));
  assert.equal(text(ran.task_id), 'Why?');
  // An ordinary turn that starts before the command gets the text.
  const beaten = request('Why?', 'missing'), early = open(beaten, [], 'startup', '', 'tui', undefined, 'busy');
  await prompt(await early);
  assert.equal(text(beaten.task_id), 'Why?\n\nREAD ONLY');
  // A Start command that turns out to be unavailable sends nothing, so the next prompt gets the text.
  const launch = request('Why?', 'missing'), client = await open(launch);
  assert.deepEqual(client.sent, []);
  await prompt(client);
  assert.equal(text(launch.task_id), 'Why?\n\nREAD ONLY');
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
