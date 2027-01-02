import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { judgeSessions, LocalStore } from '../../pi/extension/local-store.ts';
import { judgeDetails } from '../src/judge-log.ts';
import { draftedTasks, parseVerdict } from '../src/judge.ts';
import { withoutDeleted } from '../src/pull-request.ts';

test('the judge log reads from a session what the judge got, and its last answer', t => {
  const root = mkdtempSync(join(tmpdir(), 'pinote-judge-log-')), database = join(root, 'notes.db'); t.after(() => rmSync(root, { recursive: true, force: true })); writeFileSync(database, '', { mode: 0o600 });
  LocalStore.recordRun(database, { id: 'run', task: 1, file: 'x', started: 1, finished: 2, usd: null });
  const id = LocalStore.saveTry(database, { run: 'run', task: 1, stopped: 2, started: 3, ended: 4, model: 'x/large', thinking: 'low', usd: null, session: 'abc', verdict: null, reason: null, failure: 'Unusable.', steps: [] });
  assert.equal(judgeDetails(database, id)!.path, null, 'Its file is gone'); mkdirSync(judgeSessions(database));
  const input = { task: 'Fix', fields: { PRs: ['#1'] }, open_tasks: [{ title: 'Other', tag: 'app' }, { title: 'Untagged', tag: null }], accepted_answers: [{ question: 'Docs too?', answer: 'Yes.' }], previous_follow_ups: [{ title: 'Later', text: 'Why', ticked: true, chosen_by: 'person' }], work: { pull_requests: [{ url: 'https://example.com/pull/1', state: 'open', checks: 'none', draft: true, title: 'Fix', diff: '+x' }], worktrees: [] }, conversation: [{ from: 'agent', text: 'So far', interrupted: true }] };
  const answer = (text: string, usage: object) => ({ role: 'assistant', content: [{ type: 'thinking', thinking: 'Hm ' + text }, { type: 'text', text }], usage });
  const messages = [{ role: 'system', content: '', sections: { preamble: 'Judge', cwd: '/' } }, { role: 'user', content: [{ type: 'text', text: JSON.stringify(input) }] }, answer('', { input: 5, output: 1 }), answer('Sure.', { input: 5, cacheRead: 2, output: 3 })];
  writeFileSync(join(judgeSessions(database), 'then_abc.jsonl'), messages.map(message => JSON.stringify({ type: 'message', message })).join('\n') + '\n{"type"');
  const { prompt, input: got, thought, answer: said, tokens } = judgeDetails(database, id, true, true)!; for (const key of ['tasks', 'accepted']) assert.ok(!(key in judgeDetails(database, id)!.input!), 'An older Electron refuses what it does not know');
  assert.deepEqual([prompt, thought, said, tokens], ['Judge\n\n/', 'Hm Sure.', 'Sure.', { input: 12, output: 4 }]);
  assert.deepEqual(got, { task: 'Fix', accepted: input.accepted_answers, tasks: { open: ['Other · app', 'Untagged'], saved: [], previous: [{ title: 'Later', text: 'Why', ticked: true, chosen_by: 'person' }] }, specs: [], fields: input.fields, prs: input.work.pull_requests, worktrees: [], conversation: input.conversation });
});

test('a verdict belongs to its try before that is saved as ended', t => {
  const root = mkdtempSync(join(tmpdir(), 'pinote-judge-log-')), database = join(root, 'notes.db'); t.after(() => rmSync(root, { recursive: true, force: true })); writeFileSync(database, '', { mode: 0o600 });
  LocalStore.recordRun(database, { id: 'run', task: 1, file: 'x', started: 1, finished: 2, usd: null }); LocalStore.recordStop(database, 1, 'run', 2);
  const attempt = { run: 'run', task: 1, stopped: 2, started: 3, ended: null, model: 'x/large', thinking: 'low', usd: null, session: null, verdict: null, reason: null, failure: null, steps: [] };
  const cutOff = LocalStore.saveTry(database, attempt), id = LocalStore.saveTry(database, { ...attempt, started: 5 });
  assert.ok(LocalStore.recordVerdict(database, 1, 'run', { verdict: 'finished', reason: 'Done.', model: 'x/large', thinking: 'low', usd: 0.5, commits: {}, worthKnowing: ['Restart it.', 'It is slow.'] }, ''));
  assert.deepEqual(judgeDetails(database, id)!.steps.map(({ step, why }) => [step, why]), [['noted', 'Restart it.\nIt is slow.']]);
  const tries = () => LocalStore.tries(database).map(({ id, verdict, usd, ended }) => [id, verdict, usd, ended !== null]), expected = [[id, 'finished', 0.5, true], [cutOff, null, null, false]];
  assert.deepEqual(tries(), expected);
  LocalStore.saveTry(database, { ...attempt, started: 5, ended: Date.now() + 1, usd: 0.5, verdict: 'finished', reason: 'Done.' }, id); assert.deepEqual(tries(), expected);
});

test('the judge log says that a finished task waits for its merge, but not after a check that was only asked for', t => {
  const root = mkdtempSync(join(tmpdir(), 'pinote-judge-log-')), database = join(root, 'notes.db'); t.after(() => rmSync(root, { recursive: true, force: true })); writeFileSync(database, '', { mode: 0o600 });
  const url = 'https://github.com/a/b/pull/1', verdict = { verdict: 'finished' as const, reason: 'Done.', model: 'x', thinking: null, usd: null, commits: { [url]: 'a'.repeat(40) } };
  for (const [task, advice] of [[1, undefined], [2, true]] as const) { LocalStore.recordRun(database, { id: 'run' + task, task, file: 'x', started: 1, finished: 2, usd: null }); LocalStore.recordStop(database, task, 'run' + task, 2); assert.ok(LocalStore.recordVerdict(database, task, 'run' + task, { ...verdict, ...(advice && { advice }) }, '')); }
  assert.deepEqual(LocalStore.tries(database).map(({ task, commits }) => [task, commits]).sort(), [[1, [url]], [2, []]]);
});

test('only a complete verdict is accepted', () => {
  const verdict = { verdict: 'send_back', reason: 'The tests still run.' };
  const read = (verdict: string) => parseVerdict(JSON.stringify({ verdict, reason: 'Read it.', to_read: true, follow_ups: Array.from({ length: 12 }, (_, i) => ({ title: `Task ${i}` })) }));
  assert.equal(parseVerdict('{"verdict":"finished","reason":"x","to_read":"true"}').toRead, true, 'Nothing is closed without a clear no');
  assert.deepEqual([read('finished').toRead, read('finished').followUps.length, read('needs_user').toRead], [true, 10, undefined]);
  for (const answer of [JSON.stringify(verdict), '```json\n' + JSON.stringify(verdict) + '\n```\n']) assert.deepEqual(parseVerdict(answer), { ...verdict, followUps: [] });
  for (const answer of ['', 'finished', 'null', '{"verdict":"finished"}', '{"verdict":"finished","reason":" "}', '{"verdict":"done","reason":"x"}', 'Sure: ' + JSON.stringify(verdict)])
    assert.throws(() => parseVerdict(answer), /unusable answer/, answer);
  // A draft counts as the agent wrote it last, unless the conversation changed the task since.
  const drafted = (changed?: boolean) => parseVerdict(JSON.stringify({ verdict: 'finished', reason: 'x', follow_ups: [{ title: 'Delete', text: 'After 90 days.', changed }] }), [{ text: 'Delete\nAfter 3 days.', files: ['/tmp/old.md'] }, { text: 'Delete\nAfter 7 days.', files: ['/tmp/new.md'] }]).followUps[0];
  assert.deepEqual([drafted().text, drafted(true).text], ['Delete\nAfter 7 days.', 'After 90 days.']); assert.deepEqual([drafted().files, drafted(true).files], [['/tmp/new.md'], ['/tmp/new.md']]);
  // Suggestions come with Finished only, one line each, and an unusable one costs no verdict.
  const follow_ups = [{ title: ' Delete\nold files ', text: 'They pile up.', important: true }, { title: 'delete old files', text: 'Again' }, { text: 'No title' }, 'x', null, { title: 'x'.repeat(201), important: 'yes' }], said = (verdict: string) => parseVerdict(JSON.stringify({ verdict, reason: 'Done.', follow_ups })).followUps;
  assert.deepEqual(said('finished'), [{ title: 'Delete old files', text: 'They pile up.', important: true }, { title: 'x'.repeat(199) + '…', text: '', important: false }]); assert.deepEqual(said('send_back'), []);
  // Advice has up to ten of them with any verdict.
  assert.equal(parseVerdict(JSON.stringify({ verdict: 'needs_user', reason: 'x', follow_ups: Array.from({ length: 12 }, (_, i) => ({ title: `Task ${i}` })) }), [], false, true).followUps.length, 10);
});

test('what the agent disclosed comes with Finished only, as a few short lines', () => {
  const read = (worth_knowing: unknown, verdict = 'finished') => parseVerdict(JSON.stringify({ verdict, reason: 'x', to_read: false, worth_knowing })).worthKnowing;
  assert.deepEqual(read([' Deletes\nold \u202efiles\u202c ', '', 7, null, 'x'.repeat(201), 'b', 'c', 'd']), ['Deletes old files', 'x'.repeat(199) + '…', 'b', 'c']);
  for (const none of [read([]), read(undefined), read('x'), read(['a'], 'send_back'), read(['a'], 'needs_user')]) assert.equal(none, undefined);
});

test('a file that was deleted whole is only its path and number of lines', () => {
  const gone = (body: string) => `diff --git a/x.md b/x.md\ndeleted file mode 100644\nindex 1..0\n${body}`, kept = 'diff --git a/y b/y\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-a\rdiff --git a/z b/z\rdeleted file mode 100644\n+b\n';
  assert.equal(withoutDeleted(kept + gone('--- a/x.md\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-diff --git a/z b/z\n--- \n\\ No newline at end of file\n') + kept), `${kept}diff --git a/x.md b/x.md\ndeleted file mode 100644\n(2 lines deleted)\n${kept}`);
  assert.equal(withoutDeleted(gone('')), 'diff --git a/x.md b/x.md\ndeleted file mode 100644\n(0 lines deleted)\n');
  for (const other of [gone('Binary files a/x.md and /dev/null differ\n'), gone('@@ -1 +1 @@\n-a\n+b\n'), 'diff --git a/x b/x\ndeleted file mode 100644\n', '']) assert.equal(withoutDeleted(other), other);
});

test('a draft gets the local files listed with it, below it or in its introduction', () => {
  const block = (title: string) => '```\n' + title + '\nWhy.\n```', files = (...lines: string[]) => draftedTasks([{ from: 'agent', text: lines.join('\n') }]).map(({ files }) => files);
  assert.deepEqual(files('![Before](/tmp/before.png)', block('One'), '**Attachments**', '- [spec.md](file:///tmp/a%20b/spec.md#goal): what to build', '', '![Goal: 1, 2](/tmp/goal.png "Goal")', '1. [notes](~/notes.md)', '- [site](https://example.com/x.md), [mail](mailto:a@example.com), [other](other.md), [again](/tmp/goal.png)', '', '1. Create it?', '', '[Full report](/tmp/report.md)'),
    [['/tmp/a b/spec.md', '/tmp/goal.png', join(homedir(), 'notes.md')]]);
  // What introduces the next draft is not listed with the one above it.
  assert.deepEqual(files('[Report](/tmp/report.md)', '**Draft 1**, tag `a`. Attachments: [one](/tmp/one.md)', block('One'), '**Draft 2**. Attachment: [two](/tmp/two.md)', block('Two')), [['/tmp/one.md'], ['/tmp/two.md']]);
  assert.deepEqual(files('## Task 1', block('One'), 'Attach: [one](/tmp/one.md)', '## Task 2', 'See [the page](/tmp/page.md).', block('Two'), '![Two](/tmp/two.png)'), [['/tmp/one.md'], ['/tmp/two.png']]);
  assert.deepEqual(files('**Tag:** a', '**Attachment:** [one](/tmp/one.md)', '**Text:**', block('One'), '**Tag:** a', '**Attachment:** [two](/tmp/two.md)', '**Text:**', block('Two')), [['/tmp/one.md'], ['/tmp/two.md']]);
  assert.deepEqual(files(block('One'), '![One](/tmp/one.png)', 'For the second, attach [two](/tmp/two.md):', block('Two')), [['/tmp/one.png'], ['/tmp/two.md']]);
  assert.deepEqual(files(block('One'), 'For the second task, attach:', '- [two](/tmp/two.md)', block('Two')), [[], ['/tmp/two.md']]);
  // Neither examples nor what is left out.
  assert.deepEqual(files('**Draft 1**. Do not attach [private](/tmp/private.md). ', block('One'), 'Write `[x](/tmp/x.md)`, as in [`one.md`](/tmp/one.md) and [`1.md`](/tmp/1.md):', '```', '[y](/tmp/y.md)', '```', "- Wasn't attached: [z](/tmp/z.md)"), [['/tmp/one.md', '/tmp/1.md']]);
  assert.deepEqual(files(block('One'), 'Attachments:', '- [one](/tmp/one.md)', block('Two')), [['/tmp/one.md'], []]);
});

test('what the agent recommends is accepted only if the user allows it, and always with its question', () => {
  const answer = { question: 'Update the docs?', answer: 'Yes, in this PR.' }, read = (answers: unknown, accepts = true, verdict = 'send_back') => parseVerdict(JSON.stringify({ verdict, reason: 'x', to_read: false, answers }), [], accepts).answers;
  assert.deepEqual(read([{ question: ' Update\nthe \u202edocs?\u202c ', answer: answer.answer }]), [answer]);
  for (const none of [read([answer], false), read([answer], true, 'needs_user'), read([answer], true, 'finished'), read([]), read(undefined)]) assert.equal(none, undefined);
  // The user could not see all that was accepted.
  for (const wrong of [[answer, { question: 'And the tests?' }], ['yes'], Array(11).fill(answer), [{ ...answer, answer: 'Yes. '.repeat(250) + 'Only on staging.' }]]) assert.throws(() => read(wrong), /unusable answer/);
});
