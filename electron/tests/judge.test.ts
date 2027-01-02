import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { DoneRequest, DoneResult, JudgeRequest, JudgeResult, MergeRequest } from '../../backend/src/judge-task.ts';
import type { MergeResult } from '../../backend/src/pull-request.ts';
import { LocalStore, type CompactClaim } from '../../pi/extension/local-store.ts';
import { finishedPRs, judgeRunner, type JudgeRunner, type JudgeTask, type LinkedPR } from '../src/judge.ts';
import { judgeable, judgeSource } from '../src/protocol.ts';
import { validParams } from '../src/security.ts';

const url = 'https://github.com/a/b/pull/1', head = 'a'.repeat(40);
const pr = (state: string | undefined, begunAt = 20, more: Partial<LinkedPR> = {}): LinkedPR => ({ url, state, noChecks: false, head, begunAt, ...more });

const idle: Pick<JudgeRunner, 'merge' | 'complete' | 'start' | 'resume' | 'notify' | 'alerted' | 'fixed'> = {
  merge: async () => ({ waits: 'no' }), complete: async ({ id }) => ({ changed: false, id }), start: async () => true, resume: async () => ({}), notify() {}, alerted: () => false, fixed: () => false };

test('pull requests are ready once each is green, merged or closed since the stop', () => {
  assert.deepEqual(finishedPRs([pr('passing'), pr('passing', 20, { noChecks: true }), pr('merged', 1), pr('closed')], 10),
    [['open', 'passed'], ['open', 'none'], ['merged'], ['closed']].map(([state, checks]) => ({ url, state, ...(checks && { checks }), head })), 'Nothing is known about the checks of a PR that is not open');
  for (const waiting of [pr('passing', 5), pr('failed'), pr('conflict'), pr('pending'), pr('error'), pr(undefined), pr('closed', 5), pr('passing', 20, { head: undefined })]) assert.equal(typeof finishedPRs([pr('passing'), waiting], 10), 'string');
});

test('Judge follows the task, then Default, and skips tasks for an answer, told by a line and not by a mention', () => {
  const judgeModel = 'bridge/large', launchJudge = true, task = { id: 1, created_at: 'then' }, own = (launchJudge: true | null, created = 'then') => ({ taskLaunch: { 1: { created, options: { launchJudge } } } });
  assert.equal(judgeSource({ judgeModel, ...own(true) }, task), 'own');
  assert.equal(judgeSource({ judgeModel, launchJudge, ...own(null) }, task), undefined, 'Its own Off wins');
  assert.equal(judgeSource({ judgeModel, launchJudge }, task), 'default');
  assert.equal(judgeSource({ judgeModel, launchJudge, ...own(null, 'before') }, task), 'default', 'Options of another database');
  assert.equal(judgeSource({ judgeModel }, task), undefined);
  assert.equal(judgeSource({ launchJudge, ...own(true) }, task), undefined, 'No judge model');
  assert.equal(judgeSource({ judgeModel, judgeOff: true, launchJudge, ...own(true) }, task), undefined, 'Off for all tasks');
  assert.ok(judgeable({ text: 'Fix' }));
  for (const text of ['Why?\n\nREAD ONLY', '# READ ONLY: Why?', 'Why?\n- READ ONLY']) assert.ok(!judgeable({ text }), text);
  for (const text of ['Why?', 'Judge tasks\nREADME ONLY', 'Judge tasks\n- Skip READ ONLY tasks']) assert.ok(judgeable({ text }), text);
});

test('only tasks with Judge on are asked about, with retries after a limit or failure', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pinote-judge-')), database = join(root, 'notes.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(database, '', { mode: 0o600 });
  const task = (id: number, text = 'Fix'): JudgeTask => ({ id, started: '', tag: null, created_at: 'then', updated_at: 'now', text, agent_notes: {} }), tasks = [task(1), task(2), task(3, 'Why?\nREAD ONLY')];
  for (const { id } of [...tasks, task(4)]) {
    LocalStore.recordRun(database, { id: 'run' + id, task: id, file: 'x', started: 1, finished: 2, usd: null });
    LocalStore.recordStop(database, id, 'run' + id);
  }
  const asked: JudgeRequest[] = [], lines: string[] = [], rechecked: number[] = []; let alerted = false;
  let now = Date.now() + 1000, linked: LinkedPR[] = [pr('pending', now)], answer: JudgeResult = { changed: false, failure: 'Limit.', retryAt: now + 5000 }, on = true;
  const { tick } = judgeRunner({ ...idle, alerted: () => alerted, database, settings: () => on ? { model: 'bridge/large', on: ({ id }) => id !== 2 } : undefined, tasks: () => tasks, prs: () => linked, recheck: id => rechecked.push(id),
    judge: async request => { asked.push(request); return answer; }, log: line => lines.push(line), now: () => now });
  const count = async () => { asked.length = 0; await tick(); return asked.length; };
  assert.equal(await count(), 0); await tick(); assert.deepEqual(lines, [`Judging task 1 waits for the checks of ${url} (pending)`]);
  assert.deepEqual(rechecked, []); linked = [pr('closed', 1)]; assert.equal(await count(), 0); assert.deepEqual(rechecked, [1], 'It may be open again');
  linked = [pr('failed', now)]; assert.equal(await count(), 0); assert.match(lines.at(-1)!, /\(failed\)$/);
  linked = [pr('passing', now)]; alerted = true; assert.equal(await count(), 0); assert.match(lines.at(-1)!, /waits for the alert session/); alerted = false;
  assert.equal(await count(), 1); assert.deepEqual(asked, [{ id: 1, revision: 'now', run: 'run1', content: asked[0].content, model: 'bridge/large', prs: [{ url, state: 'open', checks: 'passed', head }] }]);
  assert.equal(await count(), 0, 'Limited');
  now += 5000; answer = { changed: false, moved: true };
  assert.equal(await count(), 1); assert.deepEqual(rechecked, [1, 1]); assert.equal(await count(), 0, 'The watcher sees the other commit first');
  linked = []; now += 30_000; answer = { changed: false, failure: 'Broken.' };
  assert.equal(await count(), 1); assert.equal(await count(), 0);
  now += 60_000; assert.equal(await count(), 1); now += 300_000; assert.equal(await count(), 1);
  now += 3_600_000; assert.equal(await count(), 0, 'Three tries'); assert.match(lines.at(-1)!, /Giving up/);

  assert.ok(LocalStore.recordVerdict(database, 1, 'run1', { verdict: 'finished', reason: 'Done.', model: null, thinking: null, usd: null, commits: { [url]: head } }, 'other'));
  on = false; linked = [pr('passing', now)]; await tick(); assert.equal(LocalStore.verdicts(database)[1].outdated, false);
  linked = [pr('pending', now, { head: 'b'.repeat(40) })]; await tick(); assert.equal(LocalStore.verdicts(database)[1].outdated, true, 'Another commit');
  // It is judged once more, with what was fixed since.
  on = true; answer = { changed: true }; assert.equal(await count(), 0, 'Not green yet'); linked = [pr('passing', now, { head: 'b'.repeat(40) })]; assert.equal(await count(), 1);
  const again = (reason: string) => LocalStore.recordVerdict(database, 1, 'run1', { verdict: 'finished', reason, model: 'x', thinking: null, usd: 0.1, commits: { [url]: 'b'.repeat(40) } }, 'other');
  assert.ok(again('Fixed.')); assert.equal(again('Twice.'), false); assert.deepEqual([LocalStore.verdicts(database)[1].reason, LocalStore.verdicts(database)[1].outdated], ['Fixed.', false]);
  LocalStore.outdateVerdict(database, 'run1'); assert.equal(await count(), 0, 'The task was edited');
});

test('the user can ask for one check of any task, and only one with Judge on is acted on', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pinote-judge-')), database = join(root, 'notes.db'), notes = new DatabaseSync(database); t.after(() => { notes.close(); rmSync(root, { recursive: true, force: true }); });
  notes.exec("CREATE TABLE events(note_id,action,occurred_at); CREATE TABLE notes(id,state); INSERT INTO notes VALUES(1,'in_progress'),(2,'in_progress'),(3,'in_progress'),(4,'active')");
  const task = (id: number, text: string): JudgeTask => ({ id, started: '', tag: null, created_at: 'then', updated_at: 'now', text, agent_notes: {} }), off = task(1, 'Fix'), read = task(2, 'READ ONLY: why?'), on = task(3, 'Fix');
  let now = Date.now(), linked: LinkedPR[] = [], fails = false, asks = true, turned = false, cancels = false, runs = 0; const asked: JudgeRequest[] = [], did: unknown[] = [], lines: string[] = [];
  t.mock.timers.enable({ apis: ['Date'], now }); const pass = (ms: number) => { now += ms; t.mock.timers.setTime(now); };
  const runner: JudgeRunner = { ...idle, database, settings: () => ({ model: 'bridge/large', mergesSince: 0, sendsSince: 0, accepts: true, asks, on: ({ id }) => id !== 1 || turned }), tasks: () => [off, read, on], prs: ({ id }) => id === 1 ? linked : [], recheck() {}, log: line => lines.push(line), now: () => now,
    complete: async ({ id }) => { did.push(id); return { changed: false, id }; }, judge: async request => { asked.push(request); assert.ok(validParams('judge', request)); if (cancels) first.request(request.id, false); return fails ? { changed: false, failure: 'Broken.' }
      : { changed: LocalStore.recordVerdict(database, request.id, request.run, { verdict: 'finished', reason: 'Done.', model: 'x', thinking: null, usd: 0, commits: Object.fromEntries(request.prs.map(({ url, head }) => [url, head!])), diffs: Object.fromEntries(request.prs.map(({ url }) => [url, 'digest'])), advice: request.advice }, request.content, undefined, request.asked), verdict: 'finished', reason: 'Done.' }; } };
  const first = judgeRunner(runner); let { tick, request, outlook, upcoming } = first;
  /** An agent works and stops, or is interrupted. */
  const agent = (id: number, stops = true) => { pass(10); const run = 'run' + ++runs; LocalStore.recordRun(database, { id: run, task: id, file: 'x', started: now - 5, finished: now, usd: null }); if (stops) LocalStore.recordStop(database, id, run); else LocalStore.recordInterruption(database, id, run); pass(10); };
  const judged = async () => { asked.length = did.length = 0; await tick(); return asked.map(({ id, asked, advice, merges, accepts }) => [id, { asked, advice, merges, accepts }]); }, known = (id: number) => outlook().find(row => row.task === id);
  const advice = { asked: true, advice: true, merges: undefined, accepts: undefined }, normal = { asked: true, advice: undefined, merges: true, accepts: true };

  // Nothing is judged without that. A request waits for the stop, also over a restart, and is used up by its verdict.
  agent(1); agent(2); assert.deepEqual(await judged(), []); assert.ok(request(4, true)); assert.equal(request(Number.MAX_SAFE_INTEGER, true), false, 'No such task'); assert.deepEqual(outlook().at(0), { task: 4, asked: true }, 'Not started yet');
  LocalStore.recordRun(database, { id: 'works', task: 1, file: 'x', started: now, finished: null, usd: null }); assert.ok(request(1, true)); assert.ok(request(2, true)); assert.deepEqual([known(1)!.asked, known(1)!.stopped], [true, undefined]);
  assert.deepEqual(upcoming().map(({ task, state, steps }) => [task, state, steps.map(({ step }) => step)]), [[2, 'next', ['asked']]]); ({ tick, request, outlook, upcoming } = judgeRunner(runner));
  assert.deepEqual(await judged(), [[2, advice]]); assert.deepEqual(known(2)!.left, 'it is READ ONLY'); assert.equal(known(2)!.asked, undefined); assert.equal(request(2, true), false, 'It has its verdict');
  pass(10); LocalStore.recordRun(database, { id: 'works', task: 1, file: 'x', started: now - 5, finished: now, usd: null }); LocalStore.recordStop(database, 1, 'works', now);
  linked = [pr('pending', now + 5)]; assert.deepEqual(await judged(), []); assert.equal(known(1)!.held, true); linked = [pr('passing', now + 5)]; assert.deepEqual(await judged(), [[1, advice]]); linked = [];
  await tick(); assert.deepEqual([known(1)!.left, did], ['Judge is off', []], 'Nothing follows');
  // Turned on, Judge reads the stop itself before anything does.
  turned = true; assert.equal(known(1)!.next!.judge, 'waits'); assert.deepEqual(await judged(), [[1, { ...normal, asked: undefined }]]); assert.deepEqual(did, []); await tick(); assert.deepEqual(did, [1]); turned = false;
  agent(1); agent(2); assert.deepEqual(await judged(), [], 'Once'); assert.equal(known(1)!.missed, undefined);
  // An interrupted agent is only judged on request, each time.
  agent(1, false); assert.ok(request(1, true)); assert.deepEqual(await judged(), [[1, advice]]); turned = true; assert.deepEqual(await judged(), []); assert.deepEqual([known(1)!.left, did], ['you only asked for its verdict', []]);
  agent(1, false); linked = [pr('passing', now)]; assert.ok(request(1, true)); assert.deepEqual(await judged(), [[1, normal]]); linked = [pr('passing', now, { head: 'b'.repeat(40) })]; assert.deepEqual(await judged(), []); assert.equal(known(1)!.missed, 'changed'); linked = []; turned = false; agent(1);
  // It can be taken back, and does nothing while Judge is off for all tasks.
  assert.ok(request(1, true)); asks = false; assert.deepEqual(await judged(), []); asks = true; assert.ok(request(1, false)); assert.equal(request(1, false), false); assert.deepEqual(await judged(), []);
  // Taken back while the judge reads it, its verdict is dropped.
  cancels = true; assert.ok(request(1, true)); assert.equal((await judged()).length, 1); cancels = false; assert.equal(known(1)!.left, undefined); assert.deepEqual(await judged(), []);
  // With Judge on, for what it does not judge by itself: an interrupted agent, an edited task and a judge that gave up.
  agent(3, false); assert.deepEqual(await judged(), []); assert.equal(known(3)!.missed, 'interrupted'); assert.ok(request(3, true)); assert.deepEqual(await judged(), [[3, normal]]); await tick(); assert.deepEqual(did, [3], 'It is acted on');
  const { run, content } = LocalStore.openVerdicts(database, [3])[0]; assert.ok(LocalStore.finish(database, 3, run, content, [], () => true, true));
  on.text = 'Fix more'; assert.deepEqual(await judged(), []); assert.equal(known(3)!.missed, 'changed'); assert.ok(request(3, true)); assert.deepEqual(await judged(), [[3, normal]]); assert.equal(LocalStore.openVerdicts(database, [3])[0].complete, false, 'Agent complete was about the task before the edit'); assert.equal(known(3)!.missed, undefined);
  // A stop from a Pi that does not tell what the user types is never acted on, nor an interruption. That one looks like a reload for a minute.
  for (const stops of [false, true]) { agent(3, stops); const db = new DatabaseSync(database + '.local.db'); db.exec('DROP TABLE verdict_acts'); db.close(); assert.ok(request(3, true)); if (!stops) { assert.deepEqual(await judged(), []); pass(60_000); } assert.deepEqual(await judged(), [[3, normal]]); await tick(); assert.deepEqual([did, known(3)!.left], [[], 'its session ran an older pi-note']); }
  on.text = 'Fix it all'; await tick(); assert.ok(request(3, true)); assert.deepEqual(await judged(), [[3, normal]]); await tick(); assert.deepEqual(did, [], 'Nor is its next verdict');
  fails = true; agent(3); for (const wait of [0, 60_000, 300_000]) { pass(wait); assert.equal((await judged()).length, 1); } pass(3_600_000); assert.deepEqual(await judged(), []); assert.deepEqual([known(3)!.gaveUp, known(3)!.missed], [true, undefined]);
  fails = false; assert.ok(request(3, true)); assert.deepEqual(await judged(), [[3, normal]], 'Three more tries');
  assert.ok(lines.some(line => /^Check of task 2 asked for by the user, for its verdict and follow-ups only$/.test(line)), lines.join('\n'));
  // A crash that left nothing, not even a session file, stands for the last stop, and not the one before.
  agent(3); pass(10); LocalStore.recordRun(database, { id: 'crashed', task: 3, file: join(root, 'gone.jsonl'), started: now, finished: null, usd: null }); { const db = new DatabaseSync(database + '.local.db'); db.prepare("UPDATE task_runs SET pid=? WHERE id='crashed'").run(spawnSync('true').pid); db.close(); }
  await judged(); assert.deepEqual([known(3)!.missed, known(3)!.left], ['interrupted', undefined]); pass(10); assert.ok(request(3, true)); assert.deepEqual(upcoming().map(({ run }) => run), ['crashed']); assert.ok(request(3, false));
  // One that is done does not need it any more, also if it is restored.
  assert.ok(request(1, true)); pass(10); notes.prepare("INSERT INTO events VALUES(1,'done',?)").run(new Date(now).toISOString()); assert.deepEqual([...LocalStore.judgeRequests(database).keys()], [4]);
});

test('a question the user answered is not judged again before its agent stops again', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pinote-judge-')), database = join(root, 'notes.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(database, '', { mode: 0o600 });
  const notes = new DatabaseSync(database); t.after(() => notes.close());
  notes.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY, state TEXT, agent_status TEXT); CREATE TABLE events(note_id INTEGER, action TEXT, occurred_at TEXT); INSERT INTO notes VALUES(1,'in_progress',NULL); INSERT INTO events VALUES(1,'start','then')");
  const stopped = Date.now() - 10_000, commits = { [url]: head }, other = pr('passing', Date.now(), { head: 'b'.repeat(40) }), lines: string[] = []; let asked = 0;
  const stop = (run: string, at: number) => { LocalStore.recordRun(database, { id: run, task: 1, file: 'x', started: at - 1, finished: at, usd: null }); LocalStore.recordStop(database, 1, run); };
  const { tick, upcoming } = judgeRunner({ ...idle, database, settings: () => ({ model: 'x/large', on: () => true }), tasks: () => [{ id: 1, started: '', tag: null, created_at: 'then', updated_at: 'now', text: 'Fix', agent_notes: {} }], prs: () => [other], recheck() {},
    judge: async () => { asked++; return { changed: true }; }, log: line => lines.push(line) });
  stop('one', stopped); LocalStore.recordVerdict(database, 1, 'one', { verdict: 'needs_user', reason: 'Which?', model: null, thinking: null, usd: null, commits }, 'x');
  LocalStore.requestChanges(database, 1, 'x', 'The old one', 'then', true);
  // Another commit makes the verdict outdated, but the answer still waits for its session, or that has yet to begin.
  await tick(); assert.equal(LocalStore.verdicts(database)[1].outdated, true); assert.equal(asked, 0); assert.match(lines.at(-1)!, /waits for its agent to go on with what you sent/);
  assert.equal(upcoming()[0].why, 'its agent to go on with what you sent'); assert.ok(LocalStore.takeChanges(database, 1, 'x')); await tick(); assert.equal(asked, 0);
  stop('two', Date.now() + 1000); other.begunAt = Date.now() + 2000; await tick(); assert.equal(asked, 1);
});

test('the judge log keeps every try with what led to it and followed, and tells what is judged now or next', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pinote-judge-')), database = join(root, 'notes.db'); t.after(() => rmSync(root, { recursive: true, force: true })); writeFileSync(database, '', { mode: 0o600 });
  let now = Date.now(), linked = [pr('pending', now)], failing = true; const tasks: JudgeTask[] = [1, 2].map(id => ({ id, started: '', tag: null, created_at: 'then', updated_at: 'now', text: 'Fix', agent_notes: {} })), lines: string[] = [], live: (string | undefined)[] = [];
  for (const { id } of tasks) { LocalStore.recordRun(database, { id: 'run' + id, task: id, file: 'x', started: now - 2, finished: now - 1, usd: null }); LocalStore.recordStop(database, id, 'run' + id, now - 1); }
  const runner = judgeRunner({ ...idle, database, settings: () => ({ model: 'bridge/large', marksDone: true, startsNext: true, on: () => true }), tasks: () => tasks, prs: ({ id }) => id === 1 ? linked : [], recheck() {}, log: line => lines.push(line), now: () => now,
    complete: async ({ id }) => ({ changed: true, id, next: [8, 9].map(id => ({ id, created_at: 'then' })) }), start: async ({ id }) => id === 9, changed: text => { if (text) live.push(runner.live()?.thought); },
    judge: async ({ id, run, content }, progress) => {
      if (id === 2) return { changed: false };
      progress({ checked: { prs: [{ url, state: 'open' }], worktrees: [] } }); progress({ sent: 'low' }); progress({ session: 'abc' }); progress({ thinking: 'Private ' }); progress({ thinking: 'thought' }); assert.deepEqual(runner.upcoming().map(({ task, state }) => [task, state]), [[1, 'judging'], [2, 'next']]);
      if (failing) return { changed: false, failure: 'No answer.' };
      return { changed: LocalStore.recordVerdict(database, id, run, { verdict: 'finished', reason: 'Done.', model: 'bridge/large', thinking: 'low', usd: 0.01, commits: {} }, content), verdict: 'finished', reason: 'Done.', model: 'bridge/large', thinking: 'low', usd: 0.01 };
    } });
  const next = () => runner.upcoming().map(({ task, state, why, count }) => [task, state, why ?? count]), steps = (at: number) => LocalStore.tries(database)[at].steps.map(({ step }) => step);
  runner.note(1, { step: 'alert', why: 'Given to its own agent.' });
  await runner.tick(); assert.deepEqual(next(), [[1, 'waiting', `the checks of ${url} (pending)`], [2, 'next', undefined]]); assert.deepEqual(LocalStore.tries(database), [], 'Nothing was asked');
  linked = [pr('passing', now)]; await runner.tick(); assert.deepEqual(next()[0], [1, 'retry', 2]); assert.deepEqual(live, ['Private ', 'Private thought']);
  assert.deepEqual(steps(0), ['alert', 'waited', 'checked', 'sent', 'thought', 'failed', 'retry']); now += 60_000; failing = false; linked = [];
  // The answer keeps its own time, as it does in the backend.
  t.mock.timers.enable({ apis: ['Date'], now }); await runner.tick(); await runner.tick();
  assert.deepEqual(steps(0), ['try', 'checked', 'sent', 'thought', 'answered', 'done', 'not_started', 'started']); const [last, first] = LocalStore.tries(database);
  assert.deepEqual([last.verdict, last.usd, last.session, last.outdated, first.failure, first.verdict, first.outdated], ['finished', 0.01, 'abc', false, 'No answer.', null, false]); assert.ok(!lines.join().includes('Private'));
  runner.note(1, { step: 'alert', why: 'After the verdict.' }); assert.equal(steps(0).at(-1), 'alert');
});

test('every verdict is acted on once, up to the limit, and never after the user typed or it is outdated', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pinote-judge-')), database = join(root, 'notes.db'), notes = new DatabaseSync(database);
  t.after(() => { notes.close(); rmSync(root, { recursive: true, force: true }); });
  notes.exec("CREATE TABLE events(note_id,action,occurred_at); CREATE TABLE notes(id,tag,text,agent_notes,state,agent_status); INSERT INTO notes VALUES(1,NULL,'Fix','{}','in_progress',NULL)");
  const task: JudgeTask = { id: 1, started: '', tag: null, created_at: 'then', updated_at: 'now', text: 'Fix', agent_notes: {} };
  let tasks = [task], linked: LinkedPR[] = [], done: DoneResult = { changed: true, id: 1 }, merges: MergeResult | { failure: string } = { merged: true }, mergesSince: number | undefined, revoke: (() => void) | undefined, marksDone = true, reopened = {}, alerted = false, late = false, on = true, down = false, locked = false, toRead = false, answer: JudgeResult['verdict'], stop = 0;
  let now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const allowed: Partial<ReturnType<JudgeRunner['settings']>> = { startsNext: true, sendsSince: 0, resumes: true };
  const did: unknown[] = [], lines: string[] = [], requests: DoneRequest[] = [], merged: MergeRequest[] = [];
  let answers: { question: string; answer: string }[] | undefined;
  const runner: JudgeRunner = { database, settings: () => ({ model: 'bridge/large', mergesSince, marksDone, length: 'short', ...allowed, on: ({ id }) => on && id !== 3 }), tasks: () => tasks, prs: () => { if (locked) throw new Error('database is locked'); return linked; }, recheck: () => { did.push('recheck'); }, log: line => lines.push(line), now: () => now,
    judge: async ({ id, run, content, ...request }) => !validParams('judge', { id, run, content, ...request }) ? { changed: false, failure: 'Invalid.' } : down ? { changed: false, failure: 'Broken.' } : ({ changed: LocalStore.recordVerdict(database, id, run, { verdict: answer!, reason: 'Tests are missing.', answers: request.accepts && answers, model: null, thinking: null, usd: null, commits: Object.fromEntries(linked.flatMap(({ url, state, head }) => state !== 'merged' ? [[url, head!]] : [])), diffs: Object.fromEntries(linked.flatMap(({ url, state }) => state === 'passing' ? [[url, 'digest']] : [])), ...(toRead && { toRead }) }, content), verdict: answer }),
    merge: async (request, signal) => { merged.push(request); did.push(['merge', request.url]); revoke?.(); return signal.aborted ? { waits: 'no longer wanted' } : merges; },
    complete: async request => { requests.push(request); did.push('done'); if (request.early) revoke?.(); if (done.changed) tasks = []; return done; }, start: async ({ id }) => { did.push(['start', id]); return true; },
    resume: async (_task, session, wanted) => { did.push(['resume', session]); assert.ok(wanted()); if (late) { pass(300_001); assert.ok(!wanted(), 'Too late'); return { failed: 'late', retry: true }; } open(1); assert.ok(!wanted(), 'Opened meanwhile'); open(undefined); return reopened; }, notify: () => { did.push('notify'); }, alerted: () => alerted, fixed: () => false };
  let { tick, withdraw } = judgeRunner(runner);
  const file = join(root, 'session.jsonl'), acts = async () => { did.length = 0; await tick(); return did.slice(); }, pass = (ms: number) => { now += ms; t.mock.timers.setTime(now); };
  /** The agent works and stops, and is judged. */
  const judged = async (verdict: typeof answer, prs: LinkedPR[] = []) => {
    pass(1000); answer = verdict; linked = prs; tasks = [task]; const id = 'run' + ++stop;
    LocalStore.recordRun(database, { id, task: 1, file, started: now, finished: now, usd: null }); LocalStore.recordStop(database, 1, id);
    pass(10); await tick(); pass(10);
  };
  const verdict = () => { const { verdict, reason, outdated } = LocalStore.verdicts(database)[1]; return outdated ? 'outdated' : [verdict, reason]; };
  const open = (id: number | null | undefined) => LocalStore.openTask(database, 'session', file, id), take = (path = file) => LocalStore.takeSentBack(database, 1, path)?.reason;
  open(1); writeFileSync(file, '');

  await judged('needs_user'); assert.deepEqual(await acts(), []); assert.deepEqual(verdict(), ['needs_user', 'Tests are missing.']);
  tasks = [{ ...task, text: 'Fix more' }]; assert.deepEqual(await acts(), []); assert.equal(verdict(), 'outdated');

  // Without pull requests at once. Only next steps with their own Judge switch start.
  done = { changed: true, id: 1, next: [{ id: 2, created_at: 'then' }, { id: 3, created_at: 'then' }] };
  await judged('finished'); assert.deepEqual(await acts(), ['done', ['start', 2]]); assert.deepEqual(requests, [{ id: 1, revision: 'now', run: 'run2', merged: [], prs: [] }]);
  done = { changed: false, id: 1, problem: 'The worktree /w has changes.' };
  await judged('finished'); assert.deepEqual(await acts(), ['done']); assert.deepEqual(verdict(), ['needs_user', 'The worktree /w has changes.']); assert.deepEqual(await acts(), []);
  // With one, after its merge.
  done = { changed: true, id: 1 };
  await judged('finished', [pr('passing', now + 2000)]); assert.deepEqual(await acts(), []);
  linked = [pr('merged')]; assert.deepEqual(await acts(), ['done']); assert.deepEqual(requests.at(-1)!.merged, [url]);
  // A red one is the alerts' business: no verdict before it is fixed.
  const fixed = (state: string, letter = 'b') => [pr(state, now, { head: letter.repeat(40) })], runs = () => LocalStore.stops(database, [1]).length;
  for (const state of ['failed', 'conflict']) { await judged('finished', [pr(state, now + 2000)]); assert.deepEqual(await acts(), []); assert.equal(runs(), 1); }
  linked = fixed('pending'); await tick(); assert.equal(runs(), 1); linked = fixed('passing'); await tick(); assert.deepEqual(verdict(), ['finished', 'Tests are missing.']);
  // Red after "finished": nothing happens until another commit fixes it. Then the same stop is judged again.
  await judged('finished', [pr('passing', now + 2000)]); linked = [pr('conflict', now + 1)]; assert.deepEqual(await acts(), []); assert.equal(verdict()[0], 'finished');
  linked = fixed('pending'); assert.deepEqual(await acts(), []); assert.equal(verdict(), 'outdated');
  linked = fixed('failed'); assert.deepEqual(await acts(), []); assert.equal(verdict(), 'outdated');
  linked = fixed('passing'); down = true; await tick(); assert.equal(verdict(), 'outdated', 'Still shown when no model answers'); down = false; pass(60_000);
  assert.deepEqual(await acts(), []); assert.equal(verdict()[0], 'finished'); assert.equal(runs(), 0);
  linked = [pr('merged')]; assert.deepEqual(await acts(), []); assert.equal(verdict()[0], 'finished', 'Merged with yet another commit'); assert.deepEqual(await acts(), ['done']);
  // Judged again, a reason is sent anew, but nothing is done after the user typed.
  await judged('send_back', [pr('passing', now + 2000)]); assert.deepEqual(await acts(), ['notify']); linked = fixed('passing'); withdraw(); assert.equal(take(), undefined, 'Outdated');
  assert.deepEqual(await acts(), []); assert.deepEqual(await acts(), ['notify']); assert.equal(take(), 'Tests are missing.');
  await judged('finished', [pr('passing', now + 2000)]); LocalStore.recordInput(database, 1, now, true); linked = fixed('merged'); await tick(); assert.equal(verdict()[0], 'finished'); assert.deepEqual(await acts(), []);
  // Allowed to merge, Pinote does so in order: each once a check since the verdict, and since the last merge into its repository, finds it green.
  const second = 'https://github.com/a/b/pull/2', both = (first: LinkedPR, begunAt = now, url = second) => [first, pr('passing', begunAt, { url })];
  await judged('finished', [pr('passing', now + 2000)]); mergesSince = now; assert.deepEqual(await acts(), [], 'Approved before that');
  await judged('finished', both(pr('passing', now + 1005), now + 1005)); assert.deepEqual(await acts(), ['recheck'], 'Not checked since');
  linked = both(pr('conflict', now)); assert.deepEqual(await acts(), [], 'In order'); assert.match(lines.at(-1)!, /it waits for the checks of .* \(conflict\)$/);
  linked = both(pr('passing', now)); alerted = true; assert.deepEqual(await acts(), []); alerted = false; on = false; assert.deepEqual(await acts(), []); on = true;
  assert.deepEqual(await acts(), [['merge', url], 'recheck']); assert.deepEqual(merged, [{ id: 1, revision: 'now', run: 'run' + stop, url, head }]);
  pass(10); linked = both(pr('merged'), now - 11); assert.deepEqual(await acts(), ['recheck'], 'It may conflict since');
  linked = both(pr('merged')); merges = { waits: 'GitHub does not allow it (unknown)' }; assert.deepEqual(await acts(), [['merge', second], 'recheck']); assert.deepEqual(await acts(), [], 'Not at once again');
  pass(30_000); merges = { refused: 'it is a draft' }; assert.deepEqual(await acts(), [['merge', second]]); assert.deepEqual(verdict(), ['needs_user', `${second} was not merged: it is a draft`]); assert.deepEqual(await acts(), []);
  await judged('finished', [pr('passing', now + 2000)]); merges = { waits: 'GitHub does not allow it (blocked)' }; assert.deepEqual(await acts(), [['merge', url], 'recheck']);
  pass(300_001); linked = [pr('passing', now)]; assert.deepEqual(await acts(), [['merge', url]]); assert.match(verdict()[1], /blocked/);
  await judged('finished', both(pr('passing', now + 2000), now + 2000)); await acts(); pass(300_001); linked = both(pr('merged')); assert.deepEqual(await acts(), [['merge', second], 'recheck']); assert.equal(verdict()[0], 'finished', 'The other one was merged by hand');
  // The same if it may have merged without hearing of it, or before it was started again. Upper and lower case are the same repository.
  const cased = second.replace('a/b', 'A/B'); await judged('finished', both(pr('passing', now + 2000), now + 2000, cased)); merges = { failure: 'No answer.' }; await acts();
  pass(30_000); linked = both(pr('merged'), now - 30_001, cased); assert.deepEqual(await acts(), ['recheck']);
  linked = both(pr('merged'), now, cased); assert.deepEqual(await acts(), [['merge', cased], 'recheck']); pass(1); ({ tick, withdraw } = judgeRunner(runner));
  assert.deepEqual(await acts(), ['recheck']); pass(300_001); linked = both(pr('merged'), now, cased); pass(1); assert.deepEqual(await acts(), [['merge', cased], 'recheck']);
  // Five minutes without an answer are for the user, too.
  const again = async () => { linked = both(pr('merged'), now, cased); pass(1); assert.deepEqual((await acts())[0], ['merge', cased]); };
  for (let i = 0; i < 10; i++) { assert.equal(verdict()[0], 'finished'); pass(30_000); assert.deepEqual(await acts(), ['recheck']); await again(); } assert.deepEqual(verdict(), ['needs_user', `${cased} was not merged: No answer.`]);
  // Closed since, it holds up the ones after it, until it is open again and green.
  await judged('finished', both(pr('passing', now + 2000), now + 2000)); linked = both(pr('closed', now)); assert.deepEqual(await acts(), []); assert.match(lines.at(-1)!, /pull\/1 is closed$/);
  linked = both(pr('passing', now)); assert.deepEqual((await acts())[0], ['merge', url]);
  await judged('finished', [pr('closed', now + 2000)]); linked = [pr('passing', now)]; answer = 'send_back'; assert.deepEqual(await acts(), [], 'The judge had not read it'); assert.equal(verdict()[0], 'send_back');
  // Under way it stops once it may no longer happen.
  merges = { merged: true }; for (const [stop, back] of [[() => { on = false; }, () => { on = true; }], [() => { mergesSince = undefined; }, () => { mergesSince = 0; }], [() => { alerted = true; }, () => { alerted = false; }], [() => { linked = [pr('failed', now)]; }, () => { linked = [pr('passing', now)]; }], [() => { locked = true; }, () => { locked = false; }]] as const) {
    await judged('finished', [pr('passing', now + 2000)]); linked = [pr('passing', now)]; revoke = () => { withdraw(); stop(); withdraw(); };
    await acts(); assert.match(lines.at(-1)!, /was stopped/); back();
  }
  // Another commit, pushed during a merge and approved at once, starts the five minutes of waiting anew.
  await judged('finished', [pr('passing', now + 2000)]); revoke = undefined; merges = { waits: 'x' }; await acts(); pass(300_001); linked = [pr('passing', now)]; revoke = () => { linked = fixed('passing'); withdraw(); }; await acts(); revoke = undefined;
  pass(10); linked = fixed('passing'); assert.deepEqual(await acts(), [['merge', url], 'recheck']); assert.equal(merged.at(-1)!.head, 'b'.repeat(40)); assert.equal(verdict()[0], 'finished');
  // Stopped after five minutes of waiting, it is still approved.
  await judged('finished', [pr('passing', now + 2000)]); revoke = undefined; merges = { waits: 'x' }; await acts(); pass(300_001); linked = [pr('passing', now)]; revoke = () => { alerted = true; withdraw(); }; await acts(); assert.equal(verdict()[0], 'finished'); alerted = false;
  // So it is after the host knew more than the watcher.
  pass(1000); linked = [pr('passing', now)]; revoke = undefined; merges = { waits: 'red', stale: true }; await acts(); assert.equal(verdict()[0], 'finished'); assert.match(lines.at(-1)!, /cannot be merged yet: red/);
  // But five minutes of green checks that the host denies are for the user.
  for (let i = 0; i < 11; i++) { assert.equal(verdict()[0], 'finished'); pass(30_000); linked = [pr('passing', now)]; await acts(); } assert.deepEqual(verdict(), ['needs_user', `${url} was not merged: red`]);
  revoke = undefined;
  mergesSince = undefined; marksDone = false; await judged('finished'); assert.deepEqual(await acts(), ['done']); assert.deepEqual(requests.at(-1), { id: 1, revision: 'now', run: 'run' + stop, merged: [], prs: [], review: true }); assert.match(lines.at(-1)!, /Agent complete/); marksDone = true;
  // With something to read it is never Done, also after a restart, and starts nothing.
  toRead = true; await judged('finished'); toRead = false; ({ tick, withdraw } = judgeRunner(runner)); done = { changed: true, id: 1 }; assert.deepEqual(await acts(), ['done']); assert.deepEqual(requests.slice(-1), [{ id: 1, revision: 'now', run: 'run' + stop, merged: [], prs: [], review: true }]); assert.match(lines.at(-1)!, /Agent complete, as there is something to read$/);
  await judged('finished'); tasks = [{ ...task, started: 'again' }]; assert.deepEqual(await acts(), []); assert.equal(verdict(), 'outdated', 'Restarted');
  await judged('finished'); tasks = [{ ...task, tag: 'other' }]; assert.deepEqual(await acts(), []); assert.equal(verdict(), 'outdated', 'Another folder');
  await judged('finished', [pr('closed', now + 2000)]); assert.deepEqual(await acts(), []); pass(600_000 + 5000); assert.deepEqual(await acts(), ['recheck'], 'It may be opened and merged again');
  await judged('finished'); tasks = [{ ...task, text: 'Fix more' }]; assert.deepEqual(await acts(), []); assert.equal(verdict(), 'outdated', 'Edited');
  await judged('finished'); LocalStore.recordInput(database, 1, now, false); assert.deepEqual(await acts(), []); assert.deepEqual(await acts(), []); assert.match(lines.at(-1)!, /user typed/);

  // Switched off, the reason is withdrawn. An edited task's session does not take it either.
  await judged('send_back'); assert.deepEqual(await acts(), ['notify']); on = false; withdraw(); assert.equal(take(), undefined); on = true;
  assert.deepEqual(await acts(), []); pass(30_000); assert.deepEqual(await acts(), ['notify']);
  notes.exec("UPDATE notes SET text='Fix more'"); assert.equal(take(), undefined); notes.exec("UPDATE notes SET text='Fix'"); pass(300_001); assert.equal(take(), undefined, 'Too late');
  LocalStore.recordInput(database, 1, now, true); await judged('send_back'); assert.deepEqual(await acts(), ['notify']); take();

  // The second of three: the open session is asked until it takes the reason.
  await judged('send_back'); alerted = true; assert.deepEqual(await acts(), [], 'The alert session is at it'); alerted = false;
  assert.deepEqual(await acts(), ['notify']); alerted = true; withdraw(); assert.equal(take(), undefined, 'The alert session got it meanwhile'); alerted = false; pass(30_000);
  assert.deepEqual(await acts(), ['notify']); assert.equal(take('/other'), undefined); pass(30_000); assert.deepEqual(await acts(), ['notify']);
  assert.equal(take(), 'Tests are missing.'); assert.equal(take(), undefined, 'Once');
  // The third: closed, so it is resumed. That one never takes the reason.
  await judged('send_back'); open(null); assert.deepEqual(await acts(), [], 'Open without the task'); open(undefined);
  reopened = { failed: 'busy', retry: true }; assert.deepEqual(await acts(), [['resume', 'session']]); assert.deepEqual(await acts(), []);
  pass(60_000); reopened = {}; assert.deepEqual(await acts(), [['resume', 'session']]); assert.deepEqual(await acts(), ['notify']);
  pass(300_001); assert.deepEqual(await acts(), []); assert.deepEqual(verdict(), ['needs_user', 'Its Pi session did not take this: Tests are missing.']); assert.equal(take(), undefined);
  await judged('send_back'); assert.deepEqual(await acts(), []); assert.deepEqual(verdict(), ['needs_user', 'Sent back 3 times already: Tests are missing.']);
  LocalStore.recordInput(database, 1, now, true); await judged('send_back'); late = true; assert.deepEqual(await acts(), [['resume', 'session']]); late = false;
  assert.match(String(verdict()), /^needs_user,Its Pi session cannot be reached/);
  // A message from the user counts from the start again.
  LocalStore.recordInput(database, 1, now, true); await judged('send_back');
  reopened = { failed: 'no folder' }; assert.deepEqual(await acts(), [['resume', 'session']]); assert.deepEqual(verdict(), ['needs_user', 'Its Pi session was not resumed (no folder): Tests are missing.']);
  await judged('send_back'); open(2); assert.deepEqual(await acts(), []); assert.equal(verdict()[0], 'send_back'); pass(300_001); open(undefined); assert.deepEqual(await acts(), []); assert.match(verdict()[1], /cannot be reached .*for too long/);
  // Each action has its own switch, asked again right before it. Without them a verdict is only shown.
  allowed.startsNext = false; done = { changed: true, id: 1, next: [{ id: 2, created_at: 'then' }] }; await judged('finished'); assert.deepEqual(await acts(), ['done']); assert.match(lines.at(-1)!, /^Task 2 not started: .*off in the settings$/);
  { const { step, task, why } = LocalStore.tries(database)[0].steps.at(-1)!; assert.deepEqual([step, task], ['not_started', 2]); assert.match(why!, /off in the settings$/); }
  // A task left to the user has its own switch for that.
  allowed.startsEarly = true; await judged('finished'); await acts(); assert.ok(!('early' in requests.at(-1)!), 'Not for one that is Done');
  marksDone = false; done = { ...done, early: true }; await judged('finished'); assert.deepEqual(await acts(), ['done', ['start', 2]]); assert.deepEqual(requests.at(-1), { id: 1, revision: 'now', run: 'run' + stop, merged: [], prs: [], review: true, early: true }); assert.ok(validParams('judge_done', requests.at(-1)!)); marksDone = true;
  marksDone = false; revoke = () => LocalStore.recordInput(database, 1, now, true); await judged('finished'); assert.deepEqual(await acts(), ['done']); assert.match(lines.at(-1)!, /^Task 2 not started: .*went on with task 1$/); revoke = undefined; marksDone = true;
  // Done beside one that waits for the user needs both switches, also once the next tasks start.
  allowed.startsNext = true; allowed.startsEarly = false; await judged('finished'); assert.deepEqual(await acts(), ['done']); assert.match(lines.at(-1)!, /^Task 2 not started: .*before the review is off/); allowed.startsNext = false;
  delete allowed.sendsSince; LocalStore.recordInput(database, 1, now, true); await judged('send_back'); assert.deepEqual(await acts(), []); const count = lines.length; assert.match(lines.at(-1)!, /not acted on: sending agents back is off/);
  assert.deepEqual(await acts(), []); assert.equal(lines.length, count, 'Logged once'); assert.equal(verdict()[0], 'send_back');
  allowed.sendsSince = now; open(1); assert.deepEqual(await acts(), [], 'A verdict from before that');
  await judged('send_back'); assert.deepEqual(await acts(), ['notify']); delete allowed.sendsSince; withdraw(); assert.equal(take(), undefined, 'Switched off meanwhile'); allowed.sendsSince = 0;
  // What the agent recommends is only accepted while the user allows it.
  answers = [{ question: 'Update the docs?', answer: 'Yes.' }]; const told = () => LocalStore.takeSentBack(database, 1, file)?.answers;
  LocalStore.recordInput(database, 1, now, true); await judged('send_back'); await acts(); assert.equal(told(), undefined); allowed.accepts = true;
  await judged('send_back'); assert.deepEqual(await acts(), ['notify']); allowed.accepts = false; withdraw(); assert.equal(told(), undefined, 'Switched off meanwhile'); pass(30_001);
  assert.deepEqual(await acts(), []); assert.match(lines.at(-1)!, /not acted on: accepting suggestions is off/); allowed.accepts = true;
  assert.deepEqual(await acts(), ['notify']); assert.match(lines.at(-1)!, /recommendation accepted for 1 question$/); assert.deepEqual(told(), answers); answers = undefined;
  LocalStore.recordInput(database, 1, now, true);
  const swap = (changed: Partial<JudgeRunner>) => { ({ tick, withdraw } = judgeRunner({ ...runner, ...changed })); };
  await judged('send_back'); await acts(); tasks = [{ ...task, editing: true }]; on = false; withdraw(); assert.equal(take(), undefined, 'Also while it is edited'); tasks = [task]; on = true;
  LocalStore.recordInput(database, 1, now, true);
  // So it does not count as sent back. A lower limit counts for a reason that waits, too.
  await judged('send_back'); await acts(); take(); await judged('send_back'); await acts(); allowed.sends = 1; withdraw(); assert.equal(take(), undefined); pass(30_000); await acts(); assert.match(verdict()[1], /^Sent back 1 time already/); delete allowed.sends; LocalStore.recordInput(database, 1, now, true);
  allowed.sendsBarred = 'too old'; await judged('send_back'); assert.deepEqual(await acts(), []); assert.match(lines.at(-1)!, /too old$/); delete allowed.sendsBarred;
  LocalStore.recordInput(database, 1, now, true); open(undefined); await judged('send_back'); swap({ resume: async (_task, _session, wanted) => { allowed.resumes = false; assert.ok(!wanted()); return { failed: 'no longer wanted', retry: true }; } }); await acts(); assert.deepEqual(verdict(), ['needs_user', 'Its Pi session is closed: Tests are missing.']); swap({});
  await judged('send_back'); assert.deepEqual(await acts(), []); assert.deepEqual(verdict(), ['needs_user', 'Its Pi session is closed: Tests are missing.']);
  allowed.resumes = true; await judged('send_back'); swap({ resume: async (_task, _session, wanted) => { assert.ok(wanted()); delete allowed.sendsSince; assert.ok(!wanted(), 'Before it is withdrawn'); return { failed: 'no longer wanted', retry: true }; } }); await acts(); assert.equal(take(), undefined); swap({}); allowed.sendsSince = 0;
  // A later turn cut off by a crash leaves work nobody judged.
  await judged('finished', [pr('passing', now + 2000)]); linked = [pr('merged')]; LocalStore.recordRun(database, { id: 'cut', task: 1, file, started: now, finished: null, usd: null });
  const local = new DatabaseSync(database + '.local.db'); local.exec("UPDATE task_runs SET pid=999999999 WHERE id='cut'"); local.close(); assert.deepEqual(await acts(), []);
  await judged('send_back'); rmSync(file); assert.deepEqual(await acts(), []); assert.deepEqual(verdict(), ['needs_user', 'Its Pi session is gone: Tests are missing.']);
});

test('a large session whose prompt cache expired is compacted first, left to the user or sent back as it is, as the settings say', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pinote-judge-')), database = join(root, 'notes.db'), notes = new DatabaseSync(database); t.after(() => { notes.close(); rmSync(root, { recursive: true, force: true }); });
  notes.exec("CREATE TABLE events(note_id,action,occurred_at); CREATE TABLE notes(id,tag,text,agent_notes,state,agent_status); INSERT INTO notes VALUES(1,NULL,'Fix','{}','in_progress',NULL)");
  const MINUTE = 60_000, file = join(root, 'session.jsonl'), task: JudgeTask = { id: 1, started: '', tag: null, created_at: 'then', updated_at: 'now', text: 'Fix', agent_notes: {} };
  let now = Date.now(), stop = 0, own: Partial<ReturnType<JudgeRunner['settings']>> = {}, opened: (() => { failed: string; retry: true }) | undefined; const lines: string[] = [], did: string[] = []; t.mock.timers.enable({ apis: ['Date'], now });
  const pass = (ms: number) => { now += ms; t.mock.timers.setTime(now); }, take = (compacted?: boolean, claim?: CompactClaim) => LocalStore.takeSentBack(database, 1, file, compacted, claim), claim = () => take()!.compact!;
  const { tick, withdraw } = judgeRunner({ ...idle, database, settings: () => ({ model: 'bridge/large', sendsSince: 0, resumes: true, sends: 100, ...own, on: () => true }), tasks: () => [task], prs: () => [], recheck() {}, log: line => lines.push(line), now: () => now,
    judge: async ({ id, run, content }) => ({ changed: LocalStore.recordVerdict(database, id, run, { verdict: 'send_back', reason: 'Tests are missing.', model: null, thinking: null, usd: null, commits: {} }, content) }),
    resume: async () => { did.push('resume'); return opened?.() ?? {}; }, notify: () => { did.push('notify'); } });
  /** The agent stopped some minutes ago with this much context, and is judged. */
  const judged = async (minutes: number, tokens: number, open = true, more: object[] = []) => {
    pass(1000); const run = 'run' + ++stop, usage = { totalTokens: tokens, cacheWrite: 1000, cost: { cacheWrite: 0.00625 } };
    writeFileSync(file, [{ type: 'session', id: 'session' }, { type: 'message', id: 'a', parentId: null, message: { role: 'assistant', provider: 'bridge', model: 'large', stopReason: 'stop', timestamp: now - minutes * MINUTE, usage } }, ...more].map(entry => JSON.stringify(entry)).join('\n') + '\n');
    LocalStore.openTask(database, 'session', file, 1); if (!open) LocalStore.openTask(database, 'session', file, undefined);
    LocalStore.recordRun(database, { id: run, task: 1, file, started: now, finished: now, usd: null }); LocalStore.recordStop(database, 1, run);
    pass(10); await tick(); pass(10); did.length = 0; await tick(); return did.join();
  };
  const verdict = () => { const { verdict, reason } = LocalStore.verdicts(database)[1]; return [verdict, reason]; };
  for (const open of [true, false]) {
    const went = open ? 'notify' : 'resume', state = open ? 'open' : 'closed';
    own = {}; assert.equal(await judged(61, 427_000, open), went); const own1 = claim(); assert.equal(own1.run, 'run' + stop, state); assert.equal(take(), undefined, 'One process compacts'); assert.equal(take(true), undefined); assert.match(lines.at(-2)!, new RegExp(`${state} session, size 427k of 100k, idle 61 of 60 min; setting compact; compacts first$`)); assert.ok(take(false, own1)?.reason);
    own = { expired: 'ask' }; assert.equal(await judged(61, 427_000, open), ''); assert.deepEqual(verdict(), ['needs_user', 'Its prompt cache expired (427k tokens, idle for 61 min, about $2.67 for the first request): Tests are missing.']); assert.equal(take(true), undefined);
    own = { expired: 'send' }; assert.equal(await judged(61, 427_000, open), went); { const { reason, weighed } = take()!; assert.deepEqual([reason, weighed], ['Tests are missing.', true]); }
  }
  for (const expired of [undefined, 'ask'] as const) {
    own = { expired }; for (const [minutes, tokens] of [[61, 99_000], [59, 427_000]]) { assert.equal(await judged(minutes, tokens), 'notify'); assert.ok(take()?.reason); assert.match(lines.at(-2)!, /goes on as it is$/); }
  }
  own = { expired: 'ask', expiredTokens: 50_000, cacheMinutes: 30 }; await judged(31, 50_000); assert.equal(verdict()[0], 'needs_user', 'The saved limits count');
  await judged(1, 427_000, true, [{ type: 'model_change', id: 'b', parentId: 'a', provider: 'bridge', modelId: 'other' }]); assert.equal(verdict()[1], 'Its prompt cache no longer counts, as another model was chosen (427k tokens, idle for 1 min): Tests are missing.', 'At an unknown price');
  const reply = (id: string, parentId: string, more: object) => ({ type: 'message', id, parentId, message: { role: 'assistant', provider: 'bridge', model: 'large', stopReason: 'stop', timestamp: now - 61 * MINUTE, usage: { totalTokens: 427_000 }, ...more } });
  await judged(61, 427_000, true, [reply('b', 'a', { stopReason: 'error' })]); assert.match(verdict()[1], /about \$2\.67/, 'The price before a failed reply');
  await judged(61, 427_000, true, [reply('b', 'a', { provider: 'proxy' })]); assert.match(verdict()[1], /idle for 61 min\)/, 'Another provider has its own price');

  // While it compacts, the five minutes do not run out. Judge can still be switched off.
  own = {}; await judged(61, 427_000); pass(290_000); let back = claim(); pass(30_000); await tick(); assert.equal(verdict()[0], 'send_back', 'Taken late, it has the whole time');
  for (let i = 0; i < 10; i++) { pass(MINUTE); assert.ok(LocalStore.compacting(database, back)); await tick(); } assert.equal(verdict()[0], 'send_back'); assert.ok(take(false, back)?.reason);
  await judged(61, 427_000); back = claim(); own = { sendsSince: undefined }; withdraw(); assert.ok(!LocalStore.compacting(database, back)); assert.equal(take(false, back), undefined);
  // What it was withdrawn for can send it anew: the old compaction has no say in that.
  own = { expired: 'send' }; pass(30_000); await tick(); assert.ok(!LocalStore.compacting(database, back)); LocalStore.notCompacted(database, back, 'No answer'); assert.equal(verdict()[0], 'send_back'); assert.ok(take()?.reason);
  own = {}; await judged(61, 427_000); pass(300_001); await tick(); assert.match(verdict()[1], /did not take this/, 'Its session is gone or too old to compact');
  await judged(61, 427_000); LocalStore.notCompacted(database, claim(), 'No answer'); assert.deepEqual(verdict(), ['needs_user', 'Its Pi session was not compacted (No answer): Tests are missing.']); assert.equal(take(true), undefined);
  await judged(61, 427_000); back = claim(); LocalStore.recordInput(database, 1, now, false); assert.equal(take(false, back), undefined, 'The user typed meanwhile');
  // The user can open the closed session while its turn to be resumed comes. It compacts then, and keeps the reason.
  opened = () => { LocalStore.openTask(database, 'session', file, 1); back = claim(); return { failed: 'no longer wanted', retry: true }; };
  await judged(61, 427_000, false); pass(MINUTE); await tick(); assert.equal(take(), undefined, 'Not sent anew'); LocalStore.notCompacted(database, back, 'Cancelled'); assert.match(verdict()[1], /not compacted \(Cancelled\)/); opened = undefined;
  // What the agent never got does not count against what the user sent meanwhile.
  await judged(61, 427_000); back = claim(); LocalStore.recordInput(database, 1, now, true); pass(MINUTE); assert.ok(!LocalStore.compacting(database, back)); await judged(1, 1000); take(); assert.equal(LocalStore.openVerdicts(database, [1])[0].sends, 1);
  // A claim renews what the desktop read as too old a moment ago.
  await judged(61, 427_000); const { sent } = LocalStore.openVerdicts(database, [1])[0]; pass(299_000); claim(); pass(2000); assert.ok(!LocalStore.changeVerdict(database, 'run' + stop, 'needs_user', 'Too late.', sent!)); assert.equal(verdict()[0], 'send_back');
});
