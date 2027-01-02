import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { JudgeResult } from '../../backend/src/judge-task.ts';
import type { MergeResult } from '../../backend/src/pull-request.ts';
import { LocalStore } from '../../pi/extension/local-store.ts';
import { checksAhead, judgeRunner, type JudgeRunner, type JudgeTask, type LinkedPR } from '../src/judge.ts';
import { initialState, type TaskOutlook, type WatcherAlert } from '../src/protocol.ts';
import { validState } from '../src/security.ts';
import { adoptStatusIcons, clickOpens, defaultStatuses, newStatus, opensFor, savedStatuses, SITUATION_IDS, SITUATIONS, situationOf, statusFor, statusInk, statusProblem, statusText, taskStatuses, type Opens, type Situation, type StatusFacts, type TaskStatus } from '../src/task-status.ts';

const stopped = 1000, alert = (more: Partial<WatcherAlert> = {}): WatcherAlert => ({ taskId: 1, ids: ['a'], messages: ['PR #1 checks failed'], waiting: false, released: false, open: true, agentBusy: false, ...more });
const session = (state: NonNullable<WatcherAlert['session']>['state'], more: Partial<WatcherAlert> = {}) => alert({ session: { state }, ...more });
const ended = (more: Partial<TaskOutlook> = {}): StatusFacts => ({ finished: stopped, outlook: { task: 1, stopped, ...more } });
const verdict = (verdict: 'finished' | 'send_back' | 'needs_user', outdated = false) => ({ verdict, outdated, at: stopped + 10 });
const merging = { next: { why: 'Pinote merges PR #1' } };
const status = (facts: StatusFacts) => { const found = situationOf(facts); return found && statusFor(found.situation, defaultStatuses()).name; };

test('each situation belongs to one status, also in lists saved before or after it', () => {
  const where = (saved: TaskStatus[]) => { const list = taskStatuses(saved), all = list.flatMap(({ on }) => on).filter(id => id in SITUATIONS); assert.deepEqual([...all].sort(), [...SITUATION_IDS].sort()); return (id: Situation) => statusFor(id, list).id; };
  const [turn, needs, review, , , wait, work] = defaultStatuses(), own = { ...review, id: 'own-1', name: 'CI', on: ['ci'] };
  assert.equal(where(defaultStatuses())('ci'), 'wait'); assert.deepEqual(taskStatuses(undefined), defaultStatuses());
  // One that is missing joins its default status, which comes back if the list has it no more.
  assert.deepEqual(['ci', 'judge', 'works', 'judging', 'judge-next'].map(id => where([turn, own, { ...wait, on: [] }])(id as Situation)), ['own-1', 'wait', 'work', 'judging', 'judge']);
  const full = [turn, needs, review, wait, work, ...Array.from({ length: 25 }, (_, at) => newStatus(`own-${at}`))]; assert.equal(where(full)('judging'), 'wait', 'A full list takes no other one');
  // A list saved before Needs you keeps its grouping.
  assert.equal(where([{ ...turn, on: [...turn.on, 'needs-you'] }, review, wait, work])('needs-you'), 'turn');
  // What a newer version knows is kept.
  const newer = taskStatuses([{ ...work, color: 'teal', on: ['reviewed', ...work.on] }]).find(({ id }) => id === 'work')!; assert.equal(statusInk(newer.color), 'grey'); assert.deepEqual([savedStatuses([newer])![0].color, savedStatuses([newer])![0].on[0]], ['teal', 'reviewed']);
  assert.equal(savedStatuses(defaultStatuses().map(status => ({ ...status, name: status.name + ' ', on: [...status.on].reverse() }))), undefined, 'The defaults are not saved');
  assert.equal(savedStatuses(defaultStatuses().map((status, at) => at ? status : { ...status, click: 'page' }))![0].click, 'page');
});

test('saved statuses are checked, but may name what a newer version knows', () => {
  const accepts = (statuses: unknown) => validState({ ...initialState(), statuses }), [turn, review] = defaultStatuses();
  assert.ok(accepts(defaultStatuses())); assert.ok(accepts([{ ...turn, hidden: true, color: 'teal', click: 'folder', on: ['reviewed'] }]));
  for (const statuses of [[], null, [turn, turn], [turn, { ...review, on: ['asks'] }], [{ ...turn, name: ' ' }], [{ ...turn, text: '{nme}' }], [{ ...turn, icon: 'no-such-icon' }], [{ ...turn, hidden: false }], [{ ...turn, click: '' }], [{ ...turn, on: ['a b'] }], [{ ...turn, id: 'all' }], [{ id: 'turn', name: 'Your turn' }]]) assert.ok(!accepts(statuses), JSON.stringify(statuses));
  assert.ok(statusProblem({ name: 'A', text: '{name' })); assert.equal(statusProblem({ name: 'A', text: '' }), undefined);
});

test('icons chosen before statuses could be set carry over', () => {
  const state = { ...initialState(), icons: { 'agent-assigned': 'rocket', 'agent-origin': 'cat' } }; assert.ok(adoptStatusIcons(state));
  assert.deepEqual(state.icons, { 'agent-origin': 'cat' }); assert.deepEqual(state.statuses?.map(({ icon }) => icon), ['message-square', 'message-circle-question-mark', 'eye', 'gavel', 'gavel', 'rocket', 'orbit']); assert.ok(validState(state)); assert.ok(!adoptStatusIcons(state));
});

test('what is empty in the text of a status takes its separator along', () => {
  const filled = (text: string, reason = '', time = '') => { const { before, open, time: shown, close, after } = statusText({ name: 'Waiting', text }, reason, time); return [before, open + shown + close, after].join('|'); };
  for (const [text, reason, time, expected] of [
    ['{name} · {time}', '', '4m', 'Waiting| · 4m|'], ['{name} · {time}', '', '', 'Waiting||'], ['{name}: {reason} · {time}', '', '4m', 'Waiting| · 4m|'], ['{name}: {reason} · {time}', 'CI', '', 'Waiting: CI||'],
    ['{name} ({time})', '', '', 'Waiting||'], ['{name} ({time}) {reason}', 'CI', '4m', 'Waiting| (4m)| CI'], ['{name} ({time}) {reason}', 'CI', '', 'Waiting CI||'], ['{time} · {name}', '', '', 'Waiting||'], ['{time} · {name}', '', '4m', '|4m · |Waiting'],
    ['{reason}', '', '', '||'], ['Closed · {time}', '', '', 'Closed||'], ['{time} · on hold', '', '', 'on hold||'], ['{name} for {time}', '', '4m', 'Waiting for| 4m|'], ['On hold · {time} left', '', '4m', 'On hold| · 4m| left'], ['On hold', '', '', 'On hold||'], ['', 'CI', '4m', '||'],
  ]) assert.equal(filled(text, reason, time), expected, text);
});

test('a task has one status: who is next on it', () => {
  const cases: [string, StatusFacts, string | undefined, Situation?, Opens?][] = [
    ['Agent stopped, checks pending', ended({ checks: 'running' }), 'Waiting', 'ci', 'kitty'],
    ['Agent stopped, PR green but not checked since, Judge on', ended({ checks: 'due' }), 'Waiting', 'ci', 'kitty'],
    ['Checks failed, alert queued', { ...ended({ next: { why: 'the judge waits for the alert session' } }), alert: session('queued') }, 'Waiting', 'fix-queued', 'alert'],
    ['Checks failed, alert without an agent', { ...ended(), alert: alert() }, 'Your turn', 'fix', 'alert'],
    ['Checks failed, Pinote sends the alert by itself', { ...ended(), alert: alert({ sends: true }) }, 'Waiting', 'fix-queued', 'alert'],
    ['Alert held for another merge', { ...ended(), alert: alert({ waitsFor: ['2'] }) }, 'Waiting', 'fix-queued', 'alert'],
    ['Alert the session gave back', { ...ended(), alert: alert({ returned: 'closed' }) }, 'Your turn', 'fix', 'alert'],
    ['Alert sent too often', { ...ended(), alert: alert({ session: { state: 'unsolved', why: 'limit' } }) }, 'Your turn', 'fix', 'alert'],
    ['Alert left for its open agent', { ...ended(), alert: alert({ waiting: true, released: true }) }, 'Waiting', 'fix-queued', 'alert'],
    ['The same after its session was closed', { ...ended(), closed: true, alert: alert({ waiting: true, released: true, open: false }) }, 'Your turn', 'fix', 'alert'],
    ['Its own agent had the alert, and a check tells', { ...ended(), alert: session('own', { released: true }) }, 'Waiting', 'fix-queued', 'alert'],
    ['Its closed session is resumed for the alert', { ...ended(), closed: true, alert: session('own', { waiting: true, open: false, sends: true }) }, 'Waiting', 'fix-queued', 'alert'],
    ['Alert session reported a fix', ended({ fixed: true }), 'Waiting', 'fix-queued', 'session'],
    ['Alert session fixes it', { ...ended(), alert: session('working') }, 'Working', 'fixing', 'session'],
    ['Alert session asks', { ...ended(), alert: session('needs_you') }, 'Your turn', 'asks', 'session'],
    ['Needs you, alert session already fixes a later conflict', { ...ended({ left: 'decide' }), verdict: verdict('needs_user'), alert: session('working') }, 'Working', 'fixing', 'session'],
    ['Needs you, fix only queued', { ...ended({ left: 'decide' }), verdict: verdict('needs_user'), alert: session('queued'), open: true, asked: 'open' }, 'Needs you', 'needs-you', 'kitty'],
    ['Finished, Pinote merges', { ...ended(merging), verdict: verdict('finished') }, 'Waiting', 'judge', 'page'],
    ['Finished, Pinote waits for a fresh check after another merge', { ...ended({ checks: 'due', ...merging }), verdict: verdict('finished') }, 'Waiting', 'ci', 'kitty'],
    ['Judge asks, session open', { ...ended({ left: 'decide' }), verdict: verdict('needs_user'), open: true, asked: 'open' }, 'Needs you', 'needs-you', 'kitty'],
    ['Judge asks, session closed', { ...ended({ left: 'decide' }), verdict: verdict('needs_user'), closed: true, asked: 'closed' }, 'Needs you', 'needs-you', 'resume'],
    ['Judge asks, session gone', { ...ended({ left: 'decide' }), verdict: verdict('needs_user'), asked: 'gone' }, 'Needs you', 'needs-you', 'page'],
    ['Judge asks, an older pi-note did not save where', { ...ended({ left: 'decide' }), verdict: verdict('needs_user'), open: true }, 'Needs you', 'needs-you', 'page'],
    ['Judge asks in a closed session, another has the task', { ...ended({ left: 'decide' }), verdict: verdict('needs_user'), open: true, asked: 'closed' }, 'Needs you', 'needs-you', 'resume'],
    ['Judge asks in an open session without the task', { ...ended({ left: 'decide' }), verdict: verdict('needs_user'), closed: true, asked: 'open' }, 'Needs you', 'needs-you', 'kitty'],
    ['Judge asks in a session now on another task', { ...ended({ left: 'decide' }), verdict: verdict('needs_user'), closed: true, asked: 'busy' }, 'Needs you', 'needs-you', 'page'],
    ['Finished, open PR, merging off or allowed after the verdict', { ...ended({ left: 'merging approved PRs is off' }), verdict: verdict('finished'), open: true }, 'Needs you', 'needs-you', 'page'],
    ['Finished, but only asked for', { ...ended({ left: 'it is READ ONLY' }), verdict: verdict('finished'), advised: true }, 'Your turn', 'stopped', 'page'],
    ['Finished, no open PR, merging off', { ...ended({ next: { why: 'Pinote marks it Done' } }), verdict: verdict('finished') }, 'Waiting', 'judge', 'page'],
    ['Agent can go on, being sent or resumed', { ...ended({ next: { why: 'Pinote sends its agent back' } }), verdict: verdict('send_back'), closed: true }, 'Waiting', 'judge', 'page'],
    ['Agent can go on, sending back off', { ...ended({ left: 'sending agents back is off' }), verdict: verdict('send_back'), closed: true }, 'Needs you', 'needs-you', 'page'],
    ['You typed after the stop', ended({ touched: true, checks: 'running', next: { why: 'the judge reads it next' } }), 'Your turn', 'stopped', 'kitty'],
    ['You typed after the stop, alert queued', { ...ended({ touched: true }), alert: session('queued') }, 'Your turn', 'stopped', 'kitty'],
    ['You typed after the stop, so nobody gets the alert', { ...ended({ touched: true }), alert: alert({ waits: 'you typed or sent something after its own agent stopped' }) }, 'Your turn', 'fix', 'alert'],
    ['Agent complete, you typed but sent nothing', { ...ended({ touched: true }), complete: true, verdict: verdict('finished') }, 'Review', 'complete', 'page'],
    ['Agent complete, fix queued', { ...ended(), complete: true, alert: session('queued') }, 'Review', 'complete', 'page'],
    ['Crash while the agent worked', { ...ended(), closed: true }, 'Your turn', 'closed', 'resume'],
    ['Session closed before its first turn here', { outlook: { task: 1, used: true }, closed: true }, 'Your turn', 'closed', 'resume'],
    ['Reset and started again without an agent', { finished: stopped, closed: true, verdict: verdict('needs_user'), outlook: { task: 1 } }, undefined],
    ['The same before the main process answers', { finished: stopped, closed: true }, undefined],
    ['READ ONLY, Judge off, aborted stop, judge gave up', ended({ gaveUp: true }), 'Your turn', 'stopped', 'kitty'],
    ['Draft PR, or a PR no watcher checks', ended(), 'Your turn', 'stopped', 'kitty'],
    ['Judge reads it', ended({ next: { why: 'the judge reads it now', judge: 'reads' } }), 'Judging', 'judging', 'kitty'],
    ['Judge at its usage limit', ended({ next: { why: 'the judge waits for its usage limit', judge: 'waits', until: 5000 } }), 'Judge · waiting', 'judge-next', 'kitty'],
    ['Another commit after the verdict', { ...ended({ next: { why: 'the judge reads it again', judge: 'waits' } }), verdict: verdict('finished') }, 'Judge · waiting', 'judge-next', 'page'],
    ['Agent works, old verdict', { running: 2000, outlook: { task: 1, works: 2000 }, verdict: verdict('needs_user', true) }, 'Working', 'works', 'kitty'],
    ['Own agent and alert session at work at once', { running: 2000, outlook: { task: 1, works: 2000 }, alert: session('working', { agentBusy: true }) }, 'Your turn', 'fix', 'alert'],
    ['Alert session at work while a background job will wake the own agent', { running: 2000, outlook: { task: 1, works: 2000 }, alert: session('working') }, 'Your turn', 'fix', 'alert'],
    ['Started without an agent', {}, undefined],
  ];
  for (const [name, facts, expected, situation, opens] of cases) {
    const found = situationOf(facts);
    assert.equal(status(facts), expected, name); assert.equal(found?.situation, situation, name); assert.equal(found?.opens, opens, name);
    if (!found) continue;
    for (const [click, goes] of [[undefined, opens], ['folder', opens], ['page', 'page'], ['kitty', facts.asked ? opens : facts.closed ? 'resume' : facts.open ? 'kitty' : 'page']]) {
      assert.equal(opensFor(found, { click }, facts), goes, `${name}, Click: ${click}`); assert.ok(clickOpens(found.situation, { click }).includes(goes as Opens), `Settings tell where a click goes: ${name}, ${click}`);
    }
  }
  assert.equal(situationOf({ ...ended(), verdict: verdict('needs_user') })!.since, stopped + 10);
});

const url = 'https://github.com/a/b/pull/1', head = 'a'.repeat(40);
const pr = (state: string | undefined, begunAt: number, more: Partial<LinkedPR> = {}): LinkedPR => ({ url, state, noChecks: false, head, begunAt, planned: true, ...more });

test('checks count while they run or a check is still to come, unless somebody has to act', () => {
  for (const [expected, ...linked] of [
    ['running', pr('pending', 5)], ['running', pr('passing', 20), pr('pending', 20)], [undefined, pr('failed', 20), pr('pending', 20)], [undefined, pr('conflict', 20), pr('pending', 20)],
    [undefined, pr('pending', 20, { draft: true })], ['running', pr('pending', 20, { draft: true }), pr('pending', 20)],
    ['due', pr('passing', 5)], ['due', pr('closed', 5)], ['due', pr(undefined, 0)], ['due', pr('error', 20)], [undefined, pr('merged', 5)], [undefined, pr('passing', 20)], [undefined, pr('passing', 5, { planned: undefined })], [undefined, pr(undefined, 0, { planned: undefined })], [undefined],
  ] as [TaskOutlook['checks'], ...LinkedPR[]][]) assert.equal(checksAhead(linked, 10), expected, JSON.stringify(linked));
});

test('the outlook of a stopped task follows what Pinote really does next, in its settings', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pinote-status-')), database = join(root, 'notes.db'), file = join(root, 'session.jsonl'); t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(database, '', { mode: 0o600 }); writeFileSync(file, '');
  let now = Date.now(), stop = 0, linked: LinkedPR[] = [], own: Partial<ReturnType<JudgeRunner['settings']>> | undefined = {}, on = true, answer: JudgeResult['verdict'] | 'fails' | 'limit', merges: MergeResult = { waits: 'its checks run again' }, alerted = false, fixed = false;
  const task: JudgeTask = { id: 1, started: new Date(now).toISOString(), tag: null, created_at: 'then', updated_at: 'now', text: 'Fix', agent_notes: {} };
  const pass = (ms: number) => { now += ms; t.mock.timers.setTime(now); }; t.mock.timers.enable({ apis: ['Date'], now });
  const { tick, outlook } = judgeRunner({ database, settings: () => own && { model: 'bridge/large', ...own, on: () => on }, tasks: () => [task], prs: () => linked, recheck() {}, log() {}, now: () => now,
    judge: async ({ id, run, content }) => answer === 'fails' || answer === 'limit' ? { changed: false, failure: 'No.', ...(answer === 'limit' && { retryAt: now + 60_000 }) } : { verdict: answer, changed: LocalStore.recordVerdict(database, id, run, { verdict: answer!, reason: 'Because.', model: null, thinking: null, usd: null, commits: Object.fromEntries(linked.map(({ url, head }) => [url, head!])), diffs: Object.fromEntries(linked.map(({ url }) => [url, 1])) } as never, content) },
    merge: async () => { merging = step(); return merges; }, complete: async ({ id }) => ({ changed: false, id }), start: async () => true, resume: async () => ({}), notify() {}, alerted: () => alerted, fixed: () => fixed });
  const shown = () => { const row = outlook()[0], judged = LocalStore.verdicts(database)[1]; const found = situationOf({ outlook: row, verdict: judged }); return [found && statusFor(found.situation, defaultStatuses()).name, row?.left ?? row?.next?.why]; };
  const agent = (finished: number | null = now) => { LocalStore.recordRun(database, { id: 'run' + stop, task: 1, file, started: now, finished, usd: null }); if (finished) LocalStore.recordStop(database, 1, 'run' + stop); };
  /** The agent stops, and the judge answers. */
  const judged = async (verdict: typeof answer, prs: LinkedPR[] = [], settings: typeof own = {}) => { pass(1000); ++stop; agent(); answer = verdict; own = settings; on = true; linked = prs.map(pr => ({ ...pr, begunAt: now })); pass(1); await tick(); pass(10); };
  const green = pr('passing', 0), since = 0, step = () => { const next = outlook()[0].next; return [next?.short, !!next?.now]; }; let merging: ReturnType<typeof step> | undefined;

  assert.deepEqual(outlook(), [], 'No agent yet');
  ++stop; agent(null); assert.deepEqual(outlook(), [{ task: 1, works: now }]); agent();
  assert.deepEqual(shown(), ['Judge · waiting', 'the judge reads it next']);
  linked = [pr('passing', now - 1)]; assert.equal(shown()[0], 'Waiting', 'Not checked since'); on = false; linked = [pr('passing', now)]; assert.deepEqual(shown(), ['Your turn', undefined], 'Judge is off');
  linked = [pr('pending', now)]; assert.equal(shown()[0], 'Waiting', 'Checks run, also without Judge'); assert.equal(outlook()[0].reads, undefined); on = true; assert.equal(outlook()[0].reads, true); on = false; own = undefined; assert.equal(shown()[0], 'Waiting', 'And without watchers that judge');
  own = {}; on = true; linked = [pr('pending', now, { draft: true })]; assert.deepEqual(shown(), ['Your turn', undefined], 'The judge never comes for a draft'); linked = [pr(undefined, 0, { planned: undefined })]; assert.deepEqual(shown(), ['Your turn', undefined], 'Nobody checks it');
  linked = [pr('conflict', now)]; assert.equal(shown()[0], 'Your turn'); fixed = true; assert.equal(shown()[0], 'Waiting', 'A reported fix'); fixed = false;
  linked = []; task.started = new Date(now + 1).toISOString(); assert.deepEqual(outlook(), [], 'Started again since'); task.started = new Date(now - 5).toISOString();

  await judged('limit'); { const { next } = outlook()[0]; assert.deepEqual(next, { until: now - 10 + 60_000, judge: 'waits', why: 'the judge waits for its usage limit' }); } pass(60_000);
  await judged('fails'); assert.deepEqual(shown(), ['Judge · waiting', 'the judge failed, and tries again (2 of 3)']); pass(60_000); await tick(); pass(300_000); await tick(); assert.deepEqual(shown(), ['Your turn', undefined]); assert.equal(outlook()[0].gaveUp, true); linked = [pr('pending', now)]; assert.equal(shown()[0], 'Waiting'); assert.equal(outlook()[0].reads, undefined, 'It gave up');

  await judged('needs_user'); assert.equal(shown()[0], 'Needs you');
  // Finished: a merge needs permission from before the verdict, completing the task none.
  await judged('finished'); assert.deepEqual(shown(), ['Waiting', 'Pinote marks it Agent complete']); own = { marksDone: true }; assert.deepEqual(shown(), ['Waiting', 'Pinote marks it Done']); on = false; assert.deepEqual(shown(), ['Needs you', 'Judge is off']);
  await judged('finished', [green]); assert.deepEqual(shown(), ['Needs you', 'merging approved PRs is off']); own = { mergesSince: now }; assert.deepEqual(shown(), ['Needs you', 'it is from before merging approved PRs was turned on']);
  await judged('finished', [green], { mergesSince: since }); assert.deepEqual(shown(), ['Waiting', 'Pinote merges PR #1 after another check']); assert.deepEqual(step(), ['PR #1 merges after a check', false]); linked = [pr('passing', now)]; assert.deepEqual(shown(), ['Waiting', 'Pinote merges PR #1']); assert.deepEqual(step(), ['PR #1 merges next', false]);
  await tick(); assert.deepEqual(merging, ['Merging PR #1', true]); assert.deepEqual(step(), ['PR #1 merge on hold', false]); assert.deepEqual(shown(), ['Waiting', 'Pinote merges PR #1: https://github.com/a/b/pull/1 cannot be merged yet: its checks run again']);
  linked = [pr('closed', now)]; assert.deepEqual(shown(), ['Needs you', 'a PR was closed without a merge']); linked = [pr('passing', now, { head: 'b'.repeat(40) })]; assert.deepEqual(shown(), ['Judge · waiting', 'the judge reads it again, as a PR has another commit']);
  await judged('finished', [green], { mergesSince: since }); merges = { refused: 'It is a draft.' } as MergeResult; linked = [pr('passing', now)]; await tick(); assert.equal(shown()[0], 'Needs you', 'Refused');
  // Agent can go on.
  await judged('send_back'); assert.deepEqual(shown(), ['Needs you', 'sending agents back is off in the settings']); own = { sendsSince: now }; assert.equal(shown()[0], 'Needs you', 'Allowed after the verdict');
  await judged('send_back', [], { sendsSince: since }); { const db = new DatabaseSync(database + '.local.db'); db.exec('DELETE FROM verdict_acts'); db.close(); } linked = [pr('pending', now)]; assert.deepEqual(shown(), ['Needs you', 'its session ran an older pi-note']);
  LocalStore.openTask(database, 'session', file, 1);
  await judged('send_back', [], { sendsSince: since }); assert.deepEqual(shown(), ['Waiting', 'Pinote sends its agent back']); assert.deepEqual(step(), ['Sends agent back next', false]); await tick(); assert.deepEqual(shown(), ['Waiting', 'its agent is sent back to it']); assert.deepEqual(step(), ['Sending agent back', true]);
  LocalStore.recordInput(database, 1, now, false); assert.deepEqual(shown(), ['Needs you', 'you typed or sent something since']);
  task.text = 'Fix more'; assert.deepEqual(shown(), ['Your turn', undefined], 'Edited since'); assert.equal(outlook()[0].touched, true);
});
