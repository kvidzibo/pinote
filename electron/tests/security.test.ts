import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { addNextAction, removeNextAction, resetToolbar, actionForTag, applyTaskActions, commandFields, shownCommand, splitArguments, CUSTOM_ACTION_ICONS, KITTY_ACTION, defaultArchiveLayout, defaultTaskActions, defaultToolbar, initialState, summaryModel, normalizeArchiveLayout, normalizeTaskActions, normalizeToolbar, unconfirmedStart, unconfirmedTask, MAX_LAYOUT_FIELDS, TASK_ACTION_IDS, TASK_ACTION_STATES, taskActionIds, validKittyCommandPrefix, validKittyEndings } from '../src/protocol.ts';
import type { ArchiveLayout, CustomAction, LegacyPerStateTaskActionSettings, LegacyTaskActionPreferences, LegacyTaskActionSettings, TaskActionId, TaskActionPreferences } from '../src/protocol.ts';
import { MAX_STATE_FILE_BYTES, MAX_STATE_PAYLOAD_BYTES, mutating, safeLink, validCustomActions, validEnvelope, validMenuRequest, validParams, validState, validWindowStartup } from '../src/security.ts';
import { ARCHIVE_SORTS } from '../src/task-order.ts';

test('Kitty autostart endings are a bounded list of literal, nonblank lines', () => {
  for (const endings of [['?', '!'], ['at once?', '?!'], Array(100).fill('😀'.repeat(100))]) assert.ok(validKittyEndings(endings));
  for (const endings of ['?', [], ['?', ''], ['! ', '?'], ['a\nb'], ['?', 1], ['😀'.repeat(101)], Array(101).fill('?')]) assert.ok(!validKittyEndings(endings));
});

test('Kitty autostart command settings enforce prefix limits', () => {
  for (const prefix of ['/', '::', '§'.repeat(10)]) assert.ok(validKittyCommandPrefix(prefix));
  for (const prefix of ['', 'a', '/ ', '/\n', '/'.repeat(11)]) assert.ok(!validKittyCommandPrefix(prefix));
});

test('delegation accepts only human actions with the appropriate message and a committed revision', () => {
  const target = { id: 1, revision: 'rev' }, add = { text: 'do this', tag: null };
  for (const assign of [true, false]) assert.ok(validParams('add', { ...add, assign }));
  for (const assign of [null, 1, 'true']) assert.ok(!validParams('add', { ...add, assign }));
  assert.ok(validParams('add', { text: 'do this', tags: ['Work', 'Home'], assign: true }) && validParams('add', { text: 'do this', tags: ['Work', 'Home'], link: true }));
  for (const params of [{}, { tag: null, link: true }, { tags: ['Work', 'Home'], link: 1 }, { tags: ['Work', 'Home'], link: true, assign: true }, { tag: null, tags: ['Work'] }, ...[[], [''], [null], Array(2), 'Work', Array(33).fill('Work')].map(tags => ({ tags }))])
    assert.ok(!validParams('add', { text: 'do this', ...params }));
  assert.ok(mutating('agent_action'));
  const merged = Array.from({ length: 512 }, (_, i) => `https://github.com/org/repo/pull/${i + 1}`);
  assert.ok(validParams('pr_review', { ...target, database: '/notes.db', merged }));
  assert.ok(!validParams('pr_review', { ...target, database: '/notes.db', merged: [...merged, merged[0]] }));
  for (const action of ['assign','unassign','requeue','force_done','accept','undo_accept']) {
    assert.ok(validParams('agent_action', { ...target, action }));
    assert.ok(!validParams('agent_action', { ...target, action, message: 'unexpected' }));
  }
  for (const action of ['reply','changes']) {
    assert.ok(validParams('agent_action', { ...target, action, message: '🌱'.repeat(32768) }));
    assert.ok(!validParams('agent_action', { ...target, action }));
    for (const message of [1, null, '', ' \t', 'a\0b', '\ud800', 'a'.repeat(32769)]) assert.ok(!validParams('agent_action', { ...target, action, message }));
  }
  for (const action of ['work','needs_input','complete','unknown',['assign']]) assert.ok(!validParams('agent_action', { ...target, action }));
  for (const patch of [{ id: 0 }, { revision: '' }, { agent_status: 'complete' }]) assert.ok(!validParams('agent_action', { ...target, action: 'assign', ...patch }));
  const valid = (result: unknown) => validEnvelope('agent_action', { protocol: 1, ok: true, result });
  assert.ok(valid({ ...target, changed: true }));
  for (const managerWake of ['started', 'failed', 'uncertain']) assert.ok(valid({ ...target, changed: true, managerWake }));
  assert.ok(!valid({ ...target, changed: true, managerWake: 'other' }));
  assert.ok(!valid({ ...target, changed: true, managerWake: 'started', token: 'secret' }));
  for (const result of [{ ...target, changed: false }, { id: 1, changed: true }, { revision: 'rev', changed: true }]) assert.ok(!valid(result));
});

test('manager IPC accepts only a fixed profile action and only returns status counters', () => {
  for (const action of ['status', 'start', 'stop', 'focus']) {
    assert.ok(validParams('manager', { action }));
    assert.equal(mutating('manager', { action }), action === 'start' || action === 'stop');
    for (const key of ['command', 'argv', 'session', 'directory', 'profile', 'socket', 'env', 'prompt']) {
      assert.ok(!validParams('manager', { action, [key]: '/override' }));
    }
  }
  for (const params of [null, {}, { action: ['start'] }, { action: 'resume' }, Object.create({ action: 'start' })]) {
    assert.ok(!validParams('manager', params));
  }
  const valid = (result: unknown) => validEnvelope('manager', { protocol: 1, ok: true, result });
  const running = { state: 'running', occupied: 2, max_parallel: 3, waiting: 1 };
  for (const state of ['stopped', 'starting', 'running', 'disconnected']) assert.ok(valid({ ...running, state }));
  assert.ok(valid({ state: 'stopped', occupied: 0, max_parallel: 0, waiting: 0 }));
  for (const patch of [{ state: 'idle' }, { occupied: true }, { occupied: -1 }, { max_parallel: '3' },
    { waiting: 1.5 }, { waiting: Number.MAX_SAFE_INTEGER + 1 }, { session: 'private' }, { changed: true }]) {
    assert.ok(!valid({ ...running, ...patch }));
  }
  assert.ok(!valid({ state: 'running', occupied: 0, waiting: 0 }));
});

const delegation = { agent_status: null, agent_report: null, agent_feedback: null, agent_origin: null, creator_session: null, related_task_id: null };

test('privileged boundary rejects malformed commands, unsafe links and corrupt draft state', () => {
  assert.ok(validParams('edit', { id: 1, revision: 'rev', text: 'literal <script>☘</script>' }));
  assert.ok(!validParams('__proto__', {}));
  assert.ok(mutating('duplicate') && validParams('duplicate', { id: 1, revision: 'rev' }));
  assert.ok(!validParams('duplicate', { id: 1 }) && !validParams('duplicate', { id: 1, revision: 'rev', text: 'override' }));
  assert.ok(!validEnvelope('duplicate', { protocol: 1, ok: true, result: { changed: true } }));
  assert.ok(mutating('duplicate_open') && validParams('duplicate_open', { id: 1, revision: 'rev', keepFields: ['Model'] }));
  assert.ok(!validParams('duplicate_open', { id: 1, revision: 'rev' }) && !validParams('duplicate_open', { id: 1, revision: 'rev', keepFields: 'Model' }));
  assert.ok(validEnvelope('duplicate_open', { protocol: 1, ok: true, result: { changed: false, id: 1 } }));
  assert.ok(validEnvelope('duplicate_open', { protocol: 1, ok: true, result: { changed: true, id: 2, revision: 'rev' } }));
  assert.ok(!validEnvelope('duplicate_open', { protocol: 1, ok: true, result: { changed: true, id: 2 } }));
  assert.ok(validParams('edit', { id: 1, revision: 'rev', text: '🌱'.repeat(32768) }) && !validParams('add', { text: 'x'.repeat(65537), tag: null }));
  assert.ok(!validParams('edit', { id: 1, revision: 'rev', text: 'x', executable: '/bin/sh' }));
  assert.ok(!validParams('edit', { id: true, revision: 'rev', text: 'x' }));
  assert.ok(validParams('agent', { id: 1, revision: 'rev', fields: { PRs: 'https://example.test/1', Worktree: null } }));
  assert.ok(validParams('agent', { id: 1, revision: 'rev', fields: { PRs: ['https://example.test/1', 'https://example.test/2'] } }));
  for (const fields of [undefined, null, [], { PRs: 1 }, { PRs: [1] }, { PRs: [null] }, { PRs: Array(257).fill('x') }, { PRs: Array(256).fill('x'.repeat(1024)) }, { ['x'.repeat(257)]: 'v' }]) assert.ok(!validParams('agent', { id: 1, revision: 'rev', fields }));
  assert.ok(!validParams('transition', { id: 1, revision: 'rev', state: 'active', action: 'erase' }));
  assert.ok(validMenuRequest({ kind: 'app', x: 0, y: 100 }));
  for (const startup of [{}, { position: { x: -2560, y: 1030 } }, { size: { width: 280, height: 120 } }, { position: { x: 30, y: 1030 }, size: { width: 650, height: 400 } }]) assert.ok(validWindowStartup(startup));
  for (const startup of [null, [], { position: { x: 1 } }, { position: { x: 0.5, y: 0 } }, { size: { width: 279, height: 400 } }, { size: { width: 650, height: 400, depth: 1 } }, { position: { x: 0, y: 100001 } }, { anchor: 'top' }]) assert.ok(!validWindowStartup(startup));
  for (const request of [null, {}, { kind: 'app', x: NaN, y: 0 }, { kind: 'app', x: -1, y: 0 }, { kind: 'app', x: 0.5, y: 0 }, { kind: 'app', x: 0, y: Infinity }, { kind: 'task', x: 0, y: 0 }, { kind: 'app', x: 0, y: 0, items: ['execute'] }, { kind: 'app', x: 0, y: 0, inProgress: false, readOnly: false }, { kind: 'task', x: 0, y: 0, inProgress: 'yes', readOnly: false }]) assert.ok(!validMenuRequest(request));
  const task = { ...delegation, id: 1, text: 'Preview', tag: null, state: 'active', created_at: 'now', updated_at: 'rev', remind_at: null, reminder_due_at: null, archived_at: null, agent_notes: {}, agent_event_id: 0, pi_sessions: [] };
  const snapshot = (pi_sessions: unknown) => ({ protocol: 1, ok: true, result: {
    notes: [{ ...task, pi_sessions }], tags: [],
    config: { maxVisibleNotes: 10, markdownPreview: true },
  } });
  for (const [lostSessions, valid] of [[{ 1: 'a1-b2' }, true], [{ 1: '--help' }, false], [{ x: 'a1' }, false], [{ 1: null }, false]] as const) {
    const envelope = snapshot([]);
    assert.equal(validEnvelope('snapshot', { ...envelope, result: { ...envelope.result, lostSessions } }), valid);
  }
  for (const workerCost of [null, 0, 0.123, -1, Infinity, NaN, '$4', {}]) {
    const valid = workerCost === null || workerCost === 0 || workerCost === 0.123;
    const envelope = snapshot([]);
    assert.equal(validEnvelope('snapshot', { ...envelope, result: { ...envelope.result, workerCosts: { 1: workerCost } } }), valid);
    const price = { usd: workerCost, partial: false };
    const taskCosts = { 1: { manager: price, earlier: price, total: price } };
    assert.equal(validEnvelope('snapshot', { ...envelope, result: { ...envelope.result, taskCosts } }), valid);
  }
  const checkTask = (note: object, expected: boolean) => {
    const envelope = snapshot([]);
    assert.equal(validEnvelope('snapshot', { ...envelope, result: { ...envelope.result, notes: [note] } }), expected);
  };
  // A list field arrives as an array.
  checkTask({ ...task, agent_notes: { PRs: ['https://example.test/1'], Notes: 'text' } }, true);
  checkTask({ ...task, agent_notes: { PRs: [1] } }, false);
  for (const patch of [{ id: true }, { agent_event_id: -1 }]) checkTask({ ...task, ...patch }, false);
  for (const key of Object.keys(delegation)) checkTask(Object.fromEntries(Object.entries(task).filter(([k]) => k !== key)), false);
  checkTask({ ...task, agent_status: 'assigned' }, true);
  const usage = { light: 2, standard: 0, cost: 0.043, partial: false, review: 'none', rounds: 0 };
  const checkRun = (patch: object, expected: boolean, agent_status = 'working') => {
    const envelope = snapshot([]);
    const notes = [{ ...task, state: 'in_progress', agent_status }];
    const agentRuns = { [task.id]: { started: 100, finished: null, usage, ...patch } };
    assert.equal(validEnvelope('snapshot', { ...envelope, result: { ...envelope.result, notes, agentRuns } }), expected);
  };
  checkRun({}, true);
  checkRun({ finished: 220 }, true, 'complete');
  checkRun({}, false, 'complete');
  for (const patch of [{ started: NaN }, { finished: 150 }, { launch_id: 'secret' }]) checkRun(patch, false);
  for (const patch of [{ light: -1 }, { standard: 1.5 }, { cost: Infinity }, { review: 'bad' }, { rounds: 2 }, { prompt: 'private' }]) {
    checkRun({ usage: { ...usage, ...patch } }, false);
  }
  checkTask({ ...task, agent_origin: 'agent', creator_session: 's-1', related_task_id: 2 }, true);
  for (const agent_status of ['working','needs_input','complete']) {
    checkTask({ ...task, state: 'in_progress', agent_status, agent_report: 'Line 1\nLine 2', agent_feedback: 'feedback' }, true);
    checkTask({ ...task, agent_status }, false);
  }
  for (const patch of [{ agent_status: 'unknown' }, { state: 'done', agent_status: 'assigned' }, { agent_origin: 'human' },
    { creator_session: 's-1' }, { related_task_id: 2 }, { agent_origin: 'agent', creator_session: '../bad' }, { agent_accepted: 1 },
    ...[0, 1, '2', 2 ** 53].map(related_task_id => ({ agent_origin: 'agent', related_task_id })),
    ...[false, ' ', 'a\0b', '\ud800', 'x'.repeat(32769)].flatMap(v => [{ agent_report: v }, { agent_feedback: v }])]) checkTask({ ...task, ...patch }, false);
  for (const pi_sessions of [[], ['abc-123', 'a.b_c'], ['a'.repeat(256)]]) {
    assert.ok(validEnvelope('snapshot', snapshot(pi_sessions)));
  }
  for (const pi_sessions of [undefined, null, {}, 'session', [1], [null], [''], ['a'.repeat(257)],
    ['<script>'], ['**bold**'], ['space id'], ['a\n'], ['-id'], ['id.'], Array(1)]) {
    assert.ok(!validEnvelope('snapshot', snapshot(pi_sessions)));
  }
  assert.ok(validState(initialState())); // Legacy state without working-state fields remains readable.
  assert.ok(validState({ ...initialState(), creationTag: 'Work', collapsed: true, scroll: { ordinary: 42, pinned: 0 } }));
  const entry = { created: '2026-01-01T00:00:00Z', event: null };
  assert.ok(validState({ ...initialState(), later: { 1: entry, 2: { ...entry, event: entry.created } } }));
  for (const later of [null, [], { 0: entry }, { '1e3': entry }, { 1: {} }, { 1: { ...entry, event: 1 } }, { 1: { ...entry, text: 'copy' } }])
    assert.ok(!validState({ ...initialState(), later }));
  assert.ok(validState({ ...initialState(), creationTag: null, collapsed: false }));
  assert.ok(validState({ ...initialState(), creationTag: ['Work', 'Home'], creationLinked: true }) && !validState({ ...initialState(), creationLinked: 1 }));
  for (const creationTag of [[], [''], [null], Array(2), [['Work']]]) assert.ok(!validState({ ...initialState(), creationTag }));
  assert.ok(validState({ ...initialState(), creationFields: { Model: 'opus:high' } }));
  for (const creationFields of [null, [], { Model: 1 }, { Model: 'x'.repeat(1025) }]) assert.ok(!validState({ ...initialState(), creationFields }));
  for (const composerStartAsMarkdown of [false, true]) assert.ok(validState({ ...initialState(), composerStartAsMarkdown }));
  for (const composerAtTop of [false, true]) assert.ok(validState({ ...initialState(), composerAtTop }));
  for (const tasksAboveList of [false, true]) assert.ok(validState({ ...initialState(), tasksAboveList }));
  for (const slashOnLastLine of [false, true]) assert.ok(validState({ ...initialState(), slashOnLastLine }));
  for (const autosave of [false, true]) assert.ok(validState({ ...initialState(), autosave }));
  for (const enterStarts of [false, true]) assert.ok(validState({ ...initialState(), enterStarts }));
  for (const enterStarts of [null, 1, 'true']) assert.ok(!validState({ ...initialState(), enterStarts }));
  assert.ok(validState({ ...initialState(), phoneOnce: true })); assert.ok(!validState({ ...initialState(), phoneOnce: 1 }));
  assert.ok(validState({ ...initialState(), launchModel: 'provider/org/name:free', launchThinking: 'off' }));
  for (const launchModel of [null, 'x', 'a/', 'a/\n', '--foo/bar', 'a/{field:Model}', 'a/' + 'x'.repeat(511)])
    assert.ok(!validState({ ...initialState(), launchModel }));
  for (const launchThinking of [null, false, '', 'highest', 'high\n'])
    assert.ok(!validState({ ...initialState(), launchThinking }));
  assert.ok(validState({ ...initialState(), kittyStartCommand: 'test.私' }));
  assert.ok(validState({ ...initialState(), summaryThinking: 'off', modelHistory: [{ model: 'a/b', thinking: 'high' }, { model: 'b/c' }] }));
  for (const patch of [{ summaryThinking: 'default' }, { pinnedPreset: 'free' }, ...[[{ model: 'x' }], [{ model: 'x/y', thinking: 'unknown' }],
    [{ model: 'a/b', extra: 'field' }], [{ model: 'a/b' }, { model: 'a/b', thinking: 'high' }],
    Array.from({ length: 101 }, (_, i) => ({ model: 'a/m' + i }))].map(modelHistory => ({ modelHistory }))]) assert.ok(!validState({ ...initialState(), ...patch }));
  const recent = { kittyStartCommand: 'go', launchModel: 'example/org/model', launchThinking: 'off' };
  assert.ok(validState({ ...initialState(), launchHistory: [recent, { kittyStartCommand: 'test' }, { launchModel: 'other/x' }] }));
  for (const launchHistory of [null, {}, [null], [{}], [{ launchThinking: 'high' }], [{ ...recent, launchThinking: 'bad' }],
    [{ ...recent, kittyStartCommand: '/go' }], [{ ...recent, launchModel: 'no-provider' }], [{ ...recent, extra: true }], Array(101).fill(recent)])
    assert.ok(!validState({ ...initialState(), launchHistory }));
  assert.ok(validState({ ...initialState(), promptHistory: ['go', 'test.私'] }));
  for (const promptHistory of [null, {}, [null], ['/go'], Array(101).fill('go')]) assert.ok(!validState({ ...initialState(), promptHistory }));
  for (const clearedLaunch of [{}, recent, { launchThinking: 'high' }]) assert.ok(validState({ ...initialState(), clearedLaunch }));
  for (const clearedLaunch of [null, [], { launchThinking: 'bad' }, { kittyStartCommand: '/go' }, { ...recent, extra: true }])
    assert.ok(!validState({ ...initialState(), clearedLaunch }));
  const own = (options: object) => ({ ...initialState(), taskLaunch: { 7: { created: 'now', options } }, edits: { 7: { text: 'x', revision: 'r', pendingLaunch: options } } });
  for (const options of [{}, recent, { launchModel: 'a/large', launchThinking: null, kittyStartCommand: null }]) assert.ok(validState(own(options)));
  for (const options of [{ launchThinking: 'bad' }, { launchModel: '' }, { extra: null }]) assert.ok(!validState(own(options)));
  for (const taskLaunch of [null, [], { x: { created: '', options: {} } }, { 7: {} }]) assert.ok(!validState({ ...initialState(), taskLaunch }));
  for (const tagLaunch of [{}, { work: { launchModel: 'a/large', launchThinking: null } }]) assert.ok(validState({ ...initialState(), tagLaunch }));
  for (const tagLaunch of [null, [], { work: null }, { '': {} }, { work: { launchThinking: 'bad' } }, { work: { kittyStartCommand: 'go' } }]) assert.ok(!validState({ ...initialState(), tagLaunch }));
  for (const kittyStartCommand of [null, false, '', '/go', 'go arg', 'x'.repeat(129)])
    assert.ok(!validState({ ...initialState(), kittyStartCommand }));
  assert.ok(validState({ ...initialState(), kittyTabTitle: '{tag}{title}', kittyDuplicateOpen: true, kittyLaunchOptions: true }));
  assert.ok(!validState({ ...initialState(), kittyDuplicateOpen: 'yes' }));
  assert.ok(!validState({ ...initialState(), kittyLaunchOptions: 'yes' }));
  for (const kittyStartPrompt of ['', 'Check scope\n\tthen wait 🌱', '🌱'.repeat(4000)]) assert.ok(validState({ ...initialState(), kittyStartPrompt }));
  assert.ok(validState({ ...initialState(), tagBaseFolder: '/home/me/projects' }));
  assert.ok(validState({ ...initialState(), exportFolder: '/home/me/notes' }));
  assert.ok(validState({ ...initialState(), settingsTab: 'window' }));
  for (const seenSettings of [[], ['no-longer-listed']]) assert.ok(validState({ ...initialState(), seenSettings }));
  for (const seenSettings of [null, 'a', [1], [''], ['a', 'a'], ['x'.repeat(513)], Array(1)]) assert.ok(!validState({ ...initialState(), seenSettings }));
  for (const settingsTab of ['Window', 'manage-tags', 1, null]) assert.ok(!validState({ ...initialState(), settingsTab }));
  for (const taskSort of ['oldest', 'newest', 'changed']) assert.ok(validState({ ...initialState(), taskSort, groupByTag: true }));
  for (const progressSort of ['turn', 'started', 'changed', 'newest', 'oldest']) assert.ok(validState({ ...initialState(), progressSort }));
  for (const archiveSort of ARCHIVE_SORTS) assert.ok(validState({ ...initialState(), archiveSort }));
  assert.ok(validState({ ...initialState(), alertSession: { auto: true, model: 'local/cheap', thinking: 'low', tabTitle: '[alerts] Watcher' } }));
  assert.ok(validState({ ...initialState(), alertSession: { auto: 'judge', ownTokens: 200_000, cacheMinutes: 60, tries: 3 } }));
  for (const alertSession of [null, { auto: 1 }, { auto: 'own' }, { ownTokens: 0 }, { cacheMinutes: 1.5 }, { tries: 101 }, { model: '--x' }, { thinking: 'huge' }, { tabTitle: ' ' }, { other: true }]) assert.ok(!validState({ ...initialState(), alertSession }), JSON.stringify(alertSession));
  for (const extra of [
    ...[null, 'turn', 1].map(taskSort => ({ taskSort })), ...[null, 'title', 1].map(progressSort => ({ progressSort })), ...[null, 'newest', 1].map(archiveSort => ({ archiveSort })), { groupByTag: 'true' },
    ...[null, 'true', 1, {}].map(composerStartAsMarkdown => ({ composerStartAsMarkdown })), ...[null, 'false', 0, []].map(autosave => ({ autosave })), ...[null, 'top', 1].map(composerAtTop => ({ composerAtTop })),
    ...[null, 'last', 1].map(slashOnLastLine => ({ slashOnLastLine })),
    ...[1, '', ' ', 'a\tb', '\ud800', 'x'.repeat(257)].map(kittyTabTitle => ({ kittyTabTitle })), ...[1, '', 'relative', '/a\nb', '/' + 'x'.repeat(4096)].map(tagBaseFolder => ({ tagBaseFolder })), ...[1, null, 'relative', '/a\nb'].map(exportFolder => ({ exportFolder })),
    ...[1, null, '\x1b[31m', '\u202e', '\u200f', '\ud800', '🌱'.repeat(4001)].map(kittyStartPrompt => ({ kittyStartPrompt })), { creationTag: '' }, { creationTag: 1 }, { creationTag: 'x'.repeat(257) }, { collapsed: 'yes' },
    { scroll: null }, { scroll: { ordinary: 0 } }, { scroll: { ordinary: -1, pinned: 0 } },
    { scroll: { ordinary: Infinity, pinned: 0 } }, { scroll: { ordinary: 0, pinned: 0, extra: 1 } },
  ]) assert.ok(!validState({ ...initialState(), ...extra }));
  assert.ok(!validState({ ...initialState(), edits: { '__proto__': { text:'x', revision:'rev' } } }));
  assert.ok(!validState({ ...initialState(), edits: { '1': { text:'x' } } }));
  assert.ok(validState({ ...initialState(), edits: { '1': { text:'x', revision:'rev', fields: { PRs: '', Worktree: '/tmp/work' } } } }));
  assert.ok(validState({ ...initialState(), edits: { '1': { text:'x', revision:'rev', fields: { PRs: [], Worktrees: ['/tmp/work'] } } } }));
  for (const fields of [null, [], { PRs: null }, { PRs: 1 }, { PRs: [1] }]) assert.ok(!validState({ ...initialState(), edits: { '1': { text:'x', revision:'rev', fields } } }));
  for (const pendingTag of [null, 'Work']) assert.ok(validState({ ...initialState(), edits: { '1': { text:'x', revision:'rev', pendingTag } } }));
  for (const pendingTag of [undefined, true, 1, {}, 'x'.repeat(257)]) assert.ok(!validState({ ...initialState(), edits: { '1': { text:'x', revision:'rev', pendingTag } } }));
  for (const pendingTagFolder of [null, '/tmp']) assert.ok(validState({ ...initialState(), edits: { '1': { text:'x', revision:'rev', pendingTag:'Work', pendingTagFolder } } }));
  assert.ok(validState({ ...initialState(), edits: { '1': { text:'x', revision:'rev', pendingTag:'Work', pendingTagFolder:null, pendingTagFolderIfNew:'/tmp/Work' } } }));
  for (const extra of [{pendingTagFolder:'/tmp'}, {pendingTag:null,pendingTagFolder:null}, {pendingTag:'Work',pendingTagFolder:1}, {pendingTagFolderIfNew:'/tmp'}, {pendingTag:'Work',pendingTagFolderIfNew:null}]) assert.ok(!validState({ ...initialState(), edits: { '1': { text:'x', revision:'rev', ...extra } } }));
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'https://a\n.b']) assert.ok(!safeLink(url));
  for (const url of ['https://example.org/path', 'http://example.org', 'mailto:user@example.org']) assert.ok(safeLink(url));
  assert.ok(!validEnvelope('add', { protocol:1, ok:false, error: { code:'unknown', message: 1 } }));
  for (const result of [null, {}, {changed:true}, {changed:false,id:1}]) assert.ok(!validEnvelope('add', {protocol:1,ok:true,result}));
  assert.ok(validEnvelope('add', {protocol:1,ok:true,result:{changed:true,id:1}}));
  assert.ok(validEnvelope('add', {protocol:1,ok:true,result:{changed:true,id:1,ids:[1,2]}}));
  for (const ids of [[], [2,1], [1,0], 1]) assert.ok(!validEnvelope('add', {protocol:1,ok:true,result:{changed:true,id:1,ids}}));
  assert.ok(!validEnvelope('snapshot', {protocol:1,ok:true,result:{notes:[],tags:[]}}));
  assert.ok(validEnvelope('agent', {protocol:1,ok:true,result:{changed:true,id:1,revision:'rev',agentEvent:3}}));
  for (const result of [{changed:true,id:1,revision:'rev'}, {changed:true,id:1,agentEvent:3}, {changed:true,id:1,revision:'rev',agentEvent:-1}]) assert.ok(!validEnvelope('agent', {protocol:1,ok:true,result}));
});

test('mutation acknowledgements accept optional bounded printable revisions', () => {
  for (const operation of ['edit', 'tag', 'create_tag', 'transition'] as const) {
    const result = { changed: true, id: 1, tag: 'Work' };
    const accepts = (value: unknown) => validEnvelope(operation, { protocol: 1, ok: true, result: value });
    assert.ok(accepts(result)); // Older backends and unrelated operations remain compatible.
    for (const revision of ['rev', 'x'.repeat(128), 'printable space', 'é']) {
      assert.ok(accepts({ ...result, revision }));
      assert.ok(accepts({ ...result, changed: false, revision }));
    }
    for (const revision of [undefined, null, 1, true, '', 'x'.repeat(129), 'a\n', '\x00', '\x7f', '\u0085', '\u00a0', '\u200b', '\ud800']) {
      assert.ok(!accepts({ ...result, revision }));
    }
  }
});

// Formats saved before Preview, Export and Duplicate existed.
const legacyIds = TASK_ACTION_IDS.filter(id => id !== 'preview' && id !== 'export' && id !== 'duplicate' && id !== 'delegate' && id !== 'resume' && id !== 'link' && id !== 'launch' && id !== 'focus' && id !== 'pin');
const migratedOrder = (ids: readonly string[]) => ids.flatMap(id => id === 'schedule' ? ['schedule', 'pin'] : id === 'kitty' ? ['kitty', 'focus', 'launch', 'link', 'resume'] : id === 'copy' ? ['copy', 'duplicate', 'export'] : id === 'start' ? ['start', 'delegate'] : [id]);
const legacyShared = (): LegacyTaskActionSettings => ({ order: [...legacyIds].reverse(), hidden: ['kitty', 'done'], primary: 'start' });
const legacyStates = (): LegacyPerStateTaskActionSettings => ({
  active: legacyShared(),
  in_progress: { order: [...legacyIds], hidden: ['start'], primary: 'edit' },
  marked: { order: [...legacyIds, 'unmark'], hidden: ['unmark'], primary: 'copy' },
});

test('task action preferences accept exact old and new formats and reject malformed values', () => {
  const state = initialState();
  const defaults = defaultTaskActions();
  const old = legacyStates();
  const legacy = legacyShared();
  const accepts = (taskActions: unknown) => validState({ ...state, taskActions });
  for (const value of [defaults, old, legacy]) assert.ok(accepts(value));
  for (const value of [null, undefined, [], 'start', {},
    { ...defaults, extra: true }, { active: defaults.active, marked: defaults.marked },
    { ...defaults, ...legacy }, { ...defaults, in_progress: undefined },
    { ...defaults, marked: old.marked }, { ...old, active: defaults.active }, { ...old, assigned: old.active },
  ]) assert.ok(!accepts(value), JSON.stringify(value));
  for (const settings of [defaults, old]) for (const [key, preferences] of Object.entries<TaskActionPreferences | LegacyTaskActionPreferences>(settings)) {
    const check = (value: unknown) => accepts({ ...settings, [key]: value });
    assert.ok(check({ ...preferences, order: [...preferences.order].reverse(), hidden: [...preferences.order] }));
    for (const value of [
      null, undefined, [], {},
      { order: preferences.order, hidden: [] },
      { ...preferences, extra: true },
      { ...preferences, order: preferences.order.slice(1) },
      { ...preferences, order: [...preferences.order, 'kitty'] },
      { ...preferences, order: preferences.order.map(() => 'kitty') },
      { ...preferences, order: [...preferences.order.slice(1), 'unknown'] },
      { ...preferences, order: Array(preferences.order.length) },
      { ...preferences, hidden: ['copy', 'copy'] },
      { ...preferences, hidden: ['unknown'] },
      { ...preferences, hidden: ['actions'] },
      { ...preferences, hidden: Array(1) },
      { ...preferences, hidden: null },
      { ...preferences, hidden: 'copy' },
      ...('primary' in preferences ? [
        { ...preferences, primary: 'unknown' }, { ...preferences, primary: null },
        { ...preferences, primary: 'preview' }, { ...preferences, row: ['task-tag', 'task-text'] },
        { ...preferences, order: [...preferences.order, 'preview'] }, { ...preferences, hidden: ['preview'] },
        { ...preferences, order: [...preferences.order, 'export'] }, { ...preferences, hidden: ['export'] },
        { ...preferences, primary: 'duplicate' }, { ...preferences, order: [...preferences.order, 'duplicate'] },
      ] : [{ ...preferences, primary: 'start' }]),
    ]) assert.ok(!check(value), `${key}: ${JSON.stringify(value)}`);
    // An order saved before Export existed stays readable.
    if (!('primary' in preferences)) assert.ok(check({ ...preferences, order: preferences.order.filter(id => id !== 'export') }));
    if (key !== 'marked') {
      assert.ok(!check({ ...preferences, order: [...preferences.order.slice(1), 'unmark'] }));
      assert.ok(!check({ ...preferences, hidden: ['unmark'] }));
      assert.ok(!check({ ...preferences, ...('primary' in preferences ? { primary: 'unmark' } : { row: ['unmark', 'task-tag', 'task-text'] }) }));
    } else {
      assert.ok(check({ ...preferences, hidden: ['unmark'] }));
      assert.ok(!check({ ...preferences, order: preferences.order.filter(id => id !== 'unmark') }));
    }
  }
  for (const value of [
    { ...legacy, row: ['task-tag', 'task-text'] }, { ...legacy, primary: 'unmark' },
    { ...legacy, order: [...legacy.order, 'preview'] }, { ...legacy, hidden: ['preview'] },
    { ...legacy, extra: true }, { ...legacy, order: Array(legacy.order.length) },
    { ...legacy, hidden: ['copy', 'copy'] }, { ...legacy, primary: 'actions' },
  ]) assert.ok(!accepts(value));
});

test('task row validation requires unique tag and text and allows optional reordered actions', () => {
  for (const key of TASK_ACTION_STATES) {
    const defaults = defaultTaskActions();
    const accepts = (row: unknown) => validState({ ...initialState(), taskActions: { ...defaults, [key]: { ...defaults[key], row } } });
    for (const row of [['task-text', 'task-tag'], ['task-id', 'task-tag', 'task-text'], ['actions', 'preview', 'task-text', 'copy', 'task-tag'], [...taskActionIds(key), 'actions', 'task-tag', 'task-text']]) assert.ok(accepts(row));
    for (const row of [null, undefined, 'task-tag', [], ['task-tag'], ['task-text'],
      ['task-tag', 'task-text', 'task-tag'], ['task-tag', 'task-text', 'task-text'],
      ['task-tag', 'task-text', 'agent-status', 'agent-status'], ['task-tag', 'task-text', 'more-lines', 'more-lines'],
      ['task-id', 'task-tag', 'task-text', 'task-id'], ['task-tag', 'task-text', 'preview', 'preview'], ['task-tag', 'task-text', 'actions', 'actions'],
      ['task-tag', 'task-text', 'unknown'], ['task-tag', 'task-text', ...Array(1)],
      Object.assign(Array(3), { 0: 'task-tag', 2: 'task-text' }),
    ]) assert.ok(!accepts(row), JSON.stringify(row));
  }
});

// What layouts saved before every row item had a place of its own looked like.
const oldLayout = (row: string[], settings: object = {}) => ({ order: defaultTaskActions().active.order, hidden: [], row, when: { pin: 'active' }, ...settings });
const defaultRow = (primary: string) => [primary, 'preset', 'task-id', 'task-tag', 'progress', 'task-text', 'status', 'slash', 'origin', 'more-lines', 'preview', 'pin', 'judge', 'actions'];
/** The same from before Status: the badge of assigned and marked tasks came after the command. */
const movedRow = (state: string, primary: string) => { const row = defaultRow(primary), at = row.indexOf('status'); if (state === 'assigned' || state === 'marked') row.splice(at, 2, 'slash', 'status'); return row; };
const migrate = (active: object, in_progress = active, iconless: string[] = []) => {
  const taskActions = { active, assigned: active, in_progress, marked: { ...active, order: defaultTaskActions().marked.order } } as unknown as Parameters<typeof normalizeTaskActions>[0];
  assert.ok(validState({ ...initialState(), taskActions }), 'An old layout loads');
  const settings = normalizeTaskActions(taskActions, [], ['field:Notes'], iconless as never);
  assert.ok(validState({ ...initialState(), taskActions: settings }));
  assert.deepEqual(normalizeTaskActions(settings, [], ['field:Notes'], iconless as never), settings);
  return settings;
};

test('an old layout gives every row item the place where the row showed it', () => {
  const settings = migrate(oldLayout(['kitty', 'task-text', 'run-state', 'agent-status', 'more-lines', 'field:Notes', 'task-tag', 'pin', 'actions'], { launchIcon: true }),
    oldLayout(['field:Notes', 'done', 'kitty', 'task-tag', 'task-text', 'agent-status', 'run-state', 'more-lines', 'preview'], { launchIcon: true, hideAgentOrigin: true }));
  assert.deepEqual(settings.active.row, ['kitty', 'preset', 'task-text', 'status', 'slash', 'origin', 'more-lines', 'field:Notes', 'task-id', 'task-tag', 'progress', 'pin', 'judge', 'actions']);
  assert.deepEqual(settings.active.shown, { preset: true }, 'Without a judge setting, its mark shows');
  // Your turn came next to the title there, as the robot between them was hidden. No Actions button: the judge's mark ended the row.
  assert.deepEqual(settings.in_progress.row, ['field:Notes', 'done', 'preset', 'kitty', 'task-id', 'task-tag', 'progress', 'task-text', 'status', 'origin', 'slash', 'more-lines', 'preview', 'judge', 'actions']);
  assert.deepEqual(settings.in_progress.shown, { actions: false, preset: true, origin: false });
  // Without a button to stand beside, the preset did not show.
  assert.equal(migrate(oldLayout(['start', 'task-tag', 'task-text'], { launchIcon: true })).active.shown?.preset, undefined);
  const settled = migrate(oldLayout(['task-id', 'task-tag', 'task-text', 'preview', 'actions'], { hideBodyCount: true, hideRunState: true, hideSlashCommand: true }));
  assert.deepEqual(settled.active.row, ['task-id', 'task-tag', 'progress', 'task-text', 'slash', 'status', 'origin', 'more-lines', 'field:Notes', 'preview', 'preset', 'judge', 'actions']);
  assert.deepEqual(settled.active.shown, { 'task-id': true, 'more-lines': false, slash: false }, 'Status starts visible');
});

test('Status takes the place and style of the first of the items it replaces that showed', () => {
  const row = ['task-tag', 'run-state', 'task-text', 'agent-status', 'slash', 'origin', 'more-lines', 'preset', 'task-id', 'progress', 'field:Notes', 'judge', 'actions', 'pin'], styles = { 'run-state': 'icon', 'agent-status': 'text' };
  const both = migrate(oldLayout(row, { styles })); // Only In progress had Your turn.
  assert.deepEqual([both.in_progress.row.indexOf('status'), both.in_progress.styles], [1, { status: 'icon' }]); assert.deepEqual([both.assigned.row.indexOf('status'), both.assigned.styles], [2, { status: 'text' }]); assert.equal(both.in_progress.row.length, row.length - 1);
  const hidden = migrate(oldLayout(row, { styles, shown: { 'run-state': false } })).in_progress; assert.deepEqual([hidden.row.indexOf('status'), hidden.styles, hidden.shown], [2, { status: 'text' }, undefined]);
  const none = migrate(oldLayout(row, { shown: { 'run-state': false, 'agent-status': false } })).in_progress; assert.deepEqual([none.row.indexOf('status'), none.shown], [1, undefined], 'It starts visible');
});

test('old slash command choices become styles, and a field without an icon keeps showing its text', () => {
  const styles = { 'task-tag': 'icon', 'field:Notes': 'icon' }, row = ['task-tag', 'task-text', 'field:Notes'];
  assert.deepEqual(migrate(oldLayout(row, { slashCommand: 'icon', styles })).active.styles, { slash: 'icon', ...styles });
  const settings = migrate(oldLayout(row, { slashCommand: 'name', styles }), undefined, ['field:Notes']);
  assert.deepEqual(settings.active.styles, { 'task-tag': 'icon' });
  settings.active.styles!['field:Notes'] = 'icon';
  assert.equal(normalizeTaskActions(settings, [], ['field:Notes'], ['field:Notes']).active.styles!['field:Notes'], 'icon', 'Chosen since');
});

test('what rows show and how is validated, kept and copied between the states that have it', () => {
  const settings = defaultTaskActions(), accepts = (patch: object) => validState({ ...initialState(), taskActions: { ...settings, active: { ...settings.active, ...patch } } });
  for (const invalid of [{ shown: { origin: 'yes' } }, { shown: { 'task-text': false } }, { shown: { start: false } }, { shown: { 'field:Gone': true } }, { styles: { 'task-text': 'icon' } }, { styles: { slash: 'name' } }, { hideBodyCount: 'yes' }, { slashCommand: 'yes' }])
    assert.ok(!accepts(invalid), JSON.stringify(invalid));
  settings.active.shown = { origin: false, preset: true, 'task-tag': false }; settings.active.styles = { slash: 'icon', judge: 'text', start: 'both', copy: 'both' };
  settings.in_progress.shown = { status: false }; settings.in_progress.styles = { done: 'text' }; settings.marked.styles = { unmark: 'both' };
  assert.ok(accepts({})); assert.deepEqual(normalizeTaskActions(settings), settings);
  applyTaskActions(settings, 'active');
  assert.deepEqual(settings.in_progress.shown, { origin: false, preset: true, 'task-tag': false, status: false });
  assert.deepEqual(settings.assigned.shown, { 'task-tag': false }, 'Assigned has no robot or preset');
  // The first button of each state keeps its own style.
  assert.deepEqual(settings.in_progress.styles, { slash: 'icon', judge: 'text', copy: 'both', done: 'text' });
  assert.deepEqual(settings.marked.styles, { slash: 'icon', copy: 'both', unmark: 'both' });
  assert.notStrictEqual(settings.in_progress.styles, settings.active.styles);
  // The reason has no place in the row and no style. Hidden in progress, it stays so whatever the others get.
  settings.in_progress.shown = { reason: false }; assert.deepEqual(normalizeTaskActions(settings).in_progress.shown, { reason: false }); assert.ok(validState({ ...initialState(), taskActions: settings }));
  applyTaskActions(settings, 'active'); assert.equal(settings.in_progress.shown?.reason, false);
  assert.ok(!accepts({ row: [...settings.active.row, 'reason'] }) && !accepts({ styles: { reason: 'icon' } }));
});

test('row icon conditions are validated, kept and copied to other states', () => {
  const settings = defaultTaskActions();
  settings.active.when = { launch: 'active', preview: 'inactive' };
  assert.ok(validState({ ...initialState(), taskActions: settings }));
  assert.deepEqual(normalizeTaskActions(settings), settings);
  for (const when of [{ launch: 'yes' }, { 'task-tag': 'active' }, { 'custom:gone': 'active' }, 'active'])
    assert.ok(!validState({ ...initialState(), taskActions: { ...settings, active: { ...settings.active, when } } }));
  const deleted = { ...settings, active: { ...settings.active, when: { 'custom:gone': 'active' as const } } };
  assert.equal(normalizeTaskActions(deleted).active.when, undefined);
  applyTaskActions(settings, 'active');
  assert.deepEqual(settings.in_progress.when, settings.active.when);
  // Assigned rows never show Launch options, so its condition elsewhere stays.
  settings.assigned.when = { link: 'active' };
  applyTaskActions(settings, 'assigned');
  assert.deepEqual(settings.active.when, { link: 'active', launch: 'active' });
  // Only Marked has Cancel deletion mark, so its condition is not copied.
  settings.marked.when = { unmark: 'active' };
  applyTaskActions(settings, 'marked');
  assert.ok(validState({ ...initialState(), taskActions: settings }));
});

test('row fields are bounded, independently placed and styled, and never become menu actions', () => {
  const settings = normalizeTaskActions(undefined, [], ['field:Notes', 'field:Child']);
  const active = settings.active;
  assert.deepEqual(active.row, [...defaultRow('start').slice(0, 10), 'field:Notes', 'field:Child', ...defaultRow('start').slice(10)]);
  const placed = ['preset', 'task-text', 'status', 'slash', 'origin', 'more-lines', 'field:Notes', 'task-id', 'task-tag', 'progress', 'judge', 'actions'] as const;
  active.row = ['field:Child', 'start', ...placed];
  active.styles = { 'field:Child': 'icon', 'field:Notes': 'text', 'task-tag': 'both' };
  const accepts = (patch: object) => validState({ ...initialState(), taskActions: { ...settings, active: { ...active, ...patch } } });
  assert.ok(accepts({}));
  for (const bad of ['field:', 'field: ', 'field:bad\nname', 'field:' + 'a'.repeat(65), 'field:Notes'])
    assert.ok(!accepts({ row: [...active.row, bad] }));
  assert.ok(!accepts({ row: [...active.row, ...Array.from({ length: 128 }, (_, i) => 'field:' + i)] }));
  for (const styles of [null, [], { 'field:Notes': true }, { 'field:Other': 'icon' }, { 'task-tag': 'unknown' }])
    assert.ok(!accepts({ styles }));
  assert.ok(!accepts({ order: [...active.order, 'field:Child'] }));
  assert.ok(!accepts({ hidden: ['field:Child'] }));
  assert.deepEqual(normalizeTaskActions(settings), settings, 'Inactive slots survive without field definitions');
  const updated = normalizeTaskActions(settings, [], ['field:Child', 'field:New']);
  assert.deepEqual(updated.active.row, ['field:Child', 'field:New', 'start', ...placed]);
  applyTaskActions(updated, 'active');
  assert.deepEqual(updated.in_progress.row, ['field:Child', 'field:New', 'done', ...placed]);
  assert.deepEqual(updated.in_progress.styles, active.styles);
  assert.notStrictEqual(updated.in_progress.styles, updated.active.styles);
  assert.notStrictEqual(updated.active.styles, active.styles);
});

test('queued tasks inherit the old active layout once, including styles and hidden actions', () => {
  const { active, in_progress, marked } = defaultTaskActions();
  active.order.reverse();
  active.row.push('copy');
  active.hidden.push('tag');
  active.styles = { 'task-tag': 'icon' };
  const previous = { active, in_progress, marked };
  assert.ok(validState({ ...initialState(), taskActions: previous }));
  const settings = normalizeTaskActions(previous);
  assert.deepEqual(settings.assigned, settings.active);
  settings.assigned.styles!['task-tag'] = 'both';
  settings.assigned.row.pop();
  settings.assigned.order.reverse();
  settings.assigned.hidden.push('copy');
  assert.deepEqual(settings.active, active);
  assert.deepEqual(normalizeTaskActions(settings), settings);
});

test('task action defaults and normalization migrate both legacy formats without mutation or shared arrays', () => {
  assert.deepEqual(TASK_ACTION_IDS, ['edit','tag','schedule','pin','start','done','kitty','focus','launch','link','resume','delegate','copy','duplicate','export','preview','archive']);
  assert.deepEqual(TASK_ACTION_STATES, ['active','assigned','in_progress','marked']);
  const defaults = defaultTaskActions();
  for (const state of TASK_ACTION_STATES) {
    const ids: TaskActionId[] = [...(state === 'marked' ? ['unmark'] as const : []), ...TASK_ACTION_IDS];
    assert.deepEqual(taskActionIds(state), ids);
    assert.deepEqual(defaults[state], { order: ids, hidden: [], row: defaultRow(state === 'marked' ? 'unmark' : state === 'in_progress' ? 'done' : 'start'), when: { pin: 'active' } });
  }
  assert.deepEqual(normalizeTaskActions(), defaults);
  const previous = defaultTaskActions();
  for (const state of TASK_ACTION_STATES) previous[state].order = ['kitty','copy','duplicate','export','start','done','archive','edit','schedule','tag',...(state === 'marked' ? ['unmark'] as const : []),'preview'];
  assert.ok(validState({ ...initialState(), taskActions: previous }));
  assert.deepEqual(normalizeTaskActions(previous), defaults);
  for (const primary of legacyIds) {
    const legacy: LegacyTaskActionSettings = { ...legacyShared(), primary };
    const migrated = normalizeTaskActions(legacy);
    for (const state of TASK_ACTION_STATES) {
      assert.deepEqual(migrated[state].order, migratedOrder([...legacy.order, ...(state === 'marked' ? ['unmark'] : []), 'preview']));
      assert.deepEqual(migrated[state].hidden, legacy.hidden);
      assert.deepEqual(migrated[state].row, movedRow(state, state === 'marked' ? 'unmark' : state === 'in_progress' && primary === 'start' ? 'done' : primary));
    }
    assert.ok(validState({ ...initialState(), taskActions: migrated }));
  }
  // The order shipped before actions were grouped is no custom order: it takes the grouped one, before custom actions.
  const ungrouped = (state: string): TaskActionId[] => ['kitty','resume','copy','duplicate','export','start','delegate','done','archive','edit','schedule','tag',...(state === 'marked' ? ['unmark'] as const : []),'preview','custom:a1'];
  const shipped = defaultTaskActions(), moved = defaultTaskActions();
  for (const state of TASK_ACTION_STATES) { shipped[state].order = ungrouped(state); moved[state].order = ungrouped(state); moved[state].order.splice(0, 2, 'resume', 'kitty'); }
  const unpinned = structuredClone(shipped);
  for (const state of TASK_ACTION_STATES) { unpinned[state].row = unpinned[state].row.filter(id => id !== 'pin' && id !== 'judge'); delete unpinned[state].when; }
  const custom = [{ id: 'a1' }] as CustomAction[];
  for (const state of TASK_ACTION_STATES) {
    assert.deepEqual(normalizeTaskActions(shipped, custom)[state].order, [...taskActionIds(state).slice(0, -1), 'custom:a1', 'archive'], 'Archive stays last');
    const { row, when } = normalizeTaskActions(unpinned, custom)[state];
    assert.deepEqual([row.slice(-3), when], [['pin', 'judge', 'actions'], { pin: 'active' }], 'A layout from before pinning shows the pin of pinned tasks');
    assert.deepEqual(normalizeTaskActions(moved, custom)[state].order, moved[state].order.flatMap(id => id === 'kitty' ? ['kitty', 'focus', 'launch', 'link'] : id === 'schedule' ? ['schedule', 'pin'] : [id]));
  }
  const old = legacyStates();
  const migrated = normalizeTaskActions(old);
  for (const state of TASK_ACTION_STATES) {
    const source = old[state === 'assigned' ? 'active' : state];
    assert.deepEqual(migrated[state], { order: migratedOrder([...source.order, 'preview']), hidden: source.hidden, row: movedRow(state, source.primary), when: { pin: 'active' } });
  }
  assert.ok(validState({ ...initialState(), taskActions: migrated }));
  old.in_progress.primary = 'start';
  old.marked.primary = 'unmark';
  assert.equal(normalizeTaskActions(old).in_progress.row[0], 'start');
  assert.equal(normalizeTaskActions(old).marked.row[0], 'unmark');
  defaults.active.order.reverse();
  defaults.in_progress.hidden.push('copy');
  defaults.marked.row.reverse();
  assert.deepEqual(normalizeTaskActions(defaults), defaults);
  const before = defaultTaskActions();
  for (const state of TASK_ACTION_STATES) before[state].order = before[state].order.filter(id => id !== 'duplicate').reverse();
  assert.ok(validState({ ...initialState(), taskActions: before }));
  for (const state of TASK_ACTION_STATES) assert.deepEqual(normalizeTaskActions(before)[state].order,
    before[state].order.flatMap(id => id === 'copy' ? ['copy', 'duplicate'] : [id]));
  for (const input of [undefined, legacyShared(), old, defaults]) {
    const serialized = JSON.stringify(input);
    const result = normalizeTaskActions(input);
    for (const state of TASK_ACTION_STATES) {
      for (const field of ['order', 'hidden', 'row'] as const) {
        for (const other of TASK_ACTION_STATES.filter(other => other !== state)) assert.notStrictEqual(result[state][field], result[other][field]);
      }
      result[state].order.reverse();
      result[state].hidden.push('tag');
      result[state].row.reverse();
    }
    assert.equal(JSON.stringify(input), serialized);
  }
  const first = defaultTaskActions();
  const second = defaultTaskActions();
  first.active.order.reverse();
  first.active.hidden.push('tag');
  first.active.row.reverse();
  assert.deepEqual(second, normalizeTaskActions());
});

test('a full draft payload reserves space for the largest escaped recovery warning', () => {
  const state = initialState();
  for (let id=1; id<=16; id++) state.edits[String(id)] = { text:'x'.repeat(65536), revision:'rev' };
  const excess = Buffer.byteLength(JSON.stringify(state)) - MAX_STATE_PAYLOAD_BYTES;
  state.edits['16'].text = state.edits['16'].text.slice(0,65536-excess);
  state.warning = '\u0000'.repeat(4096);
  assert.ok(validState(state));
  assert.equal(Buffer.byteLength(JSON.stringify(state)), MAX_STATE_FILE_BYTES);
  state.edits['16'].text += 'x';
  assert.ok(!validState(state));
});
test('image operations accept only bounded base64 and SHA-256 hashes', () => {
  const hash = 'a'.repeat(64);
  assert.ok(validParams('image_add', { data: 'UklGRg==' }));
  for (const data of ['', 'UklGRg=', 'not base64!', 'A'.repeat(Math.ceil(4 * 1024 * 1024 / 3) * 4 + 4)]) assert.ok(!validParams('image_add', { data }));
  assert.ok(validParams('image', { hash }) && !validParams('image', { hash: hash.toUpperCase() }) && !validParams('image', { hash: '../index.html' }));
  assert.ok(validParams('image_prune', { keep: [hash] }) && !validParams('image_prune', { keep: ['x'] }));
  assert.ok(validEnvelope('image', { protocol: 1, ok: true, result: { found: true, mime: 'image/webp', data: 'UklGRg==' } }));
  assert.ok(validEnvelope('image', { protocol: 1, ok: true, result: { found: true, mime: 'text/markdown', data: 'IyBB' } }));
  assert.ok(!validEnvelope('image_add', { protocol: 1, ok: true, result: { changed: true, hash, mime: 'text/markdown', width: 0, height: 0 } }));
  assert.ok(validEnvelope('image', { protocol: 1, ok: true, result: { found: false } }));
  assert.ok(!validEnvelope('image', { protocol: 1, ok: true, result: { found: true, mime: 'image/svg+xml', data: 'UklGRg==' } }));
  assert.ok(validEnvelope('image_add', { protocol: 1, ok: true, result: { changed: true, hash, mime: 'image/png', width: 2, height: 2 } }));
  assert.ok(!validEnvelope('image_add', { protocol: 1, ok: true, result: { changed: true, hash: 'x', mime: 'image/png', width: 2, height: 2 } }));
  assert.ok(validEnvelope('image_prune', { protocol: 1, ok: true, result: { changed: true, removed: [hash] } }));
  assert.ok(!validEnvelope('image_prune', { protocol: 1, ok: true, result: { changed: true, removed: ['../x'] } }));
});
test('stats is a read-only operation with a validated result', () => {
  const result = { database: { path: '/home/u/.local/share/pinote/notes.db', bytes: 4096, modified: '2026-11-27T22:40:00.000Z' }, log: { path: '/home/u/.local/state/pinote/app.log', bytes: null },
    tasks: { active: 3, in_progress: 1, scheduled: 0, done: 2, removed: 0 }, images: { count: 1, bytes: 120 }, files: { count: 0, bytes: 0 }, events: 9 };
  assert.ok(validParams('stats', {}) && !validParams('stats', { path: '/etc/passwd' }) && !mutating('stats'));
  assert.ok(validEnvelope('stats', { protocol: 1, ok: true, result }));
  const { files: _files, ...older } = result;
  assert.ok(validEnvelope('stats', { protocol: 1, ok: true, result: older }), 'Backends before 0.98.0 count no Markdown files');
  for (const bad of [{ ...result, database: { ...result.database, path: 'notes.db' } }, { ...result, database: { ...result.database, modified: 'yesterday' } }, { ...result, log: { ...result.log, bytes: -1 } },
    { ...result, tasks: { ...result.tasks, done: 1.5 } }, { ...result, images: { count: 1 } }, { ...result, files: { count: 1 } }, { ...result, events: undefined }, { ...result, extra: 1 }])
    assert.ok(!validEnvelope('stats', { protocol: 1, ok: true, result: bad }));
});
test('template uses are a read-only operation with a validated result', () => {
  assert.ok(validParams('template_uses', { tag: 'Work', texts: ['# Bug'] }) && !mutating('template_uses'));
  for (const bad of [{ tag: null, texts: [] }, { tag: 'Work' }, { tag: 'Work', texts: [1] }, { tag: 'Work', texts: Array(101).fill('#') }]) assert.ok(!validParams('template_uses', bad));
  assert.ok(validEnvelope('template_uses', { protocol: 1, ok: true, result: ['2026-12-27T03:45:27.572127+00:00', null] }));
  for (const bad of [{}, ['yesterday'], [1]]) assert.ok(!validEnvelope('template_uses', { protocol: 1, ok: true, result: bad }));
});
test('tag usage is a read-only operation with a validated result', () => {
  assert.ok(validParams('command_history', {}) && !mutating('command_history') && !validParams('command_history', { tag: 'Work' }));
  const run = { id: 1, title: 'Audit', state: 'done', command: 'audit', args: '--cl', tag: null, started: 1, kind: 'run', finished: null, usd: null };
  assert.ok(validEnvelope('command_history', { protocol: 1, ok: true, result: { since: 1, runs: [run, (({ finished, ...queued }) => ({ ...queued, kind: 'queued' }))(run)] } }));
  for (const bad of [{ kind: 'other' }, { usd: -1 }, { args: 1 }, { extra: 1 }]) assert.ok(!validEnvelope('command_history', { protocol: 1, ok: true, result: { since: null, runs: [{ ...run, ...bad }] } }));
  assert.ok(validParams('tag_usage', { name: 'Work' }) && !mutating('tag_usage') && !validParams('tag_usage', { name: null }) && !validParams('tag_usage', {}));
  assert.ok(validEnvelope('tag_usage', { protocol: 1, ok: true, result: { tasks: 3, open: 2 } }));
  for (const bad of [{ tasks: 1, open: 2 }, { tasks: 1 }, { tasks: '1', open: 0 }, null]) assert.ok(!validEnvelope('tag_usage', { protocol: 1, ok: true, result: bad }));
});
test('unsent replies are an optional, bounded record by task', () => {
  const reply = { action: 'reply' as const, text: 'Use the staging server', about: -7 };
  for (const replies of [{}, { 7: reply, 8: { ...reply, action: 'changes' as const } }]) assert.ok(validState({ ...initialState(), replies }));
  for (const replies of [null, [], { x: reply }, { 7: { ...reply, action: 'accept' } }, { 7: { ...reply, extra: 1 } }, { 7: { action: 'reply' } }, { 7: { ...reply, about: '1' } }, { 7: { ...reply, text: 'x'.repeat(65537) } }])
    assert.ok(!validState({ ...initialState(), replies }), JSON.stringify(replies)?.slice(0, 80));
});
test('templates are an optional list of unique single-line names with bounded text', () => {
  const bug = { name: 'Bug report', text: '# Bug:\n- Steps to reproduce' };
  for (const templates of [[], [bug], [bug, { name: 'PR review', text: '# Review' }], [{ name: 'x'.repeat(64), text: '🌱'.repeat(32768) }],
    Array.from({ length: 100 }, (_, i) => ({ name: `T${i}`, text: '#' }))]) assert.ok(validState({ ...initialState(), templates }));
  for (const templates of [null, {}, 'Bug', [null], [{ name: 'Bug' }], [{ ...bug, tag: 'Work' }], [{ name: 1, text: '#' }],
    [{ ...bug, name: '' }], [{ ...bug, name: ' Bug' }], [{ ...bug, name: 'Bug\nreport' }], [{ ...bug, name: 'x'.repeat(65) }],
    [{ ...bug, text: '' }], [{ ...bug, text: ' \n' }], [{ ...bug, text: 'x'.repeat(32769) }], [bug, { ...bug, name: 'BUG REPORT' }], [{ ...bug, name: 'STRASSE' }, { ...bug, name: 'STRAẞE' }],
    Array.from({ length: 101 }, (_, i) => ({ name: `T${i}`, text: '#' }))]) assert.ok(!validState({ ...initialState(), templates }), JSON.stringify(templates).slice(0, 80));
});
test('custom actions are validated, placed like built-in actions and dropped from placements once deleted', () => {
  const action = { id: 'a1', name: 'Run tests', icon: 'flask-conical', command: ['npm', 'test', '--', '{field:Ticket}'], mode: 'background' as const, start: false, handoff: false };
  const file = { ...action, id: 'b2', icon: `${'a'.repeat(64)}.png`, mode: 'kitty' as const };
  assert.ok(validCustomActions([action, file]));
  for (const bad of [{ id: 'A1' }, { name: ' ' }, { name: 'a\nb' }, { icon: 'unknown' }, { icon: '../x.svg' }, { command: [] }, { command: ['a', ''] }, { command: ['a\nb'] }, { command: Array(65).fill('a') }, { command: ['a\u202eb'] }, { name: 'a\u202eb' }, { command: ['x'.repeat(1001), 'x'.repeat(1000)] },
    { mode: 'shell' }, { start: 1 }, { extra: true }]) assert.equal(validCustomActions([{ ...action, ...bad }]), false, JSON.stringify(bad));
  assert.equal(validCustomActions([action, action]), false);
  const placed = normalizeTaskActions(undefined, [action]);
  assert.equal(placed.active.order.at(-2), 'custom:a1'); assert.equal(placed.marked.order.at(-2), 'custom:a1');
  placed.active.row.push('custom:a1'); placed.in_progress.hidden.push('custom:a1');
  assert.ok(validState({ ...initialState(), customActions: [action], taskActions: placed }));
  // An order saved before the action existed is still valid; an unknown action is not.
  assert.ok(validState({ ...initialState(), customActions: [action], taskActions: defaultTaskActions() }));
  assert.equal(validState({ ...initialState(), taskActions: placed }), false);
  assert.deepEqual(normalizeTaskActions(placed, []), defaultTaskActions());
  // An edited Start in Kitty is saved under its own identifier and stays where `kitty` is placed; a prompt is optional.
  const kitty = { ...KITTY_ACTION, command: ['pi', '--model', '{field:Model|sonnet}'], prompt: 'Read {field:Spec}' };
  assert.ok(validState({ ...initialState(), customActions: [kitty, action] }));
  assert.deepEqual(normalizeTaskActions(undefined, [kitty]), defaultTaskActions());
  assert.deepEqual(commandFields([...kitty.command, kitty.prompt]), ['Spec']);
  // An action saved as `kitty` before this identifier existed is still its own action.
  assert.equal(normalizeTaskActions(undefined, [{ ...action, id: 'kitty' }]).active.order.at(-2), 'custom:kitty');
  for (const prompt of ['', 1, '\x1b[31m', 'x'.repeat(4001)]) assert.equal(validCustomActions([{ ...action, prompt }]), false, JSON.stringify(prompt));
  // Only the main process may send a command to the backend; both operations are well-formed there.
  assert.ok(validParams('kitty', { id: 1, revision: 'r', directory: '/x', command: ['a'], handoff: true }));
  assert.ok(validParams('kitty', { id: 1, revision: 'r', directory: '/x', command: ['pi', '--session', 's'], handoff: true, resume: 's' }));
  assert.equal(validParams('kitty', { id: 1, revision: 'r', directory: '/x', command: ['pi'], handoff: true, resume: 1 }), false);
  assert.equal(validParams('action_command', { id: 1, revision: 'r', directory: '/x', command: [], handoff: true }), false);
  assert.equal(validParams('kitty', { id: 1, revision: 'r', directory: '/x', command: ['pi'], handoff: true, piLaunch: 'yes' }), false);
  assert.equal(mutating('action_command'), false);
  // Only the whole command is bounded: one argument may take all of it.
  assert.ok(validCustomActions([{ ...action, command: ['x'.repeat(2000)] }]));
  // Tags limit an action to tasks that have one of them; a saved list is never empty.
  assert.ok(validCustomActions([{ ...action, tags: ['pinote', 'work'] }]));
  for (const tags of [[], 'pinote', [''], [1], ['a', 'a'], Array(1), Array.from({ length: 33 }, (_, i) => `t${i}`)]) assert.equal(validCustomActions([{ ...action, tags }]), false, JSON.stringify(tags));
  assert.ok(actionForTag({}, null)); assert.ok(actionForTag({ tags: ['pinote'] }, 'pinote'));
  assert.equal(actionForTag({ tags: ['pinote'] }, 'work'), false); assert.equal(actionForTag({ tags: ['pinote'] }, null), false);
  assert.equal(shownCommand(['ls', 'a b', 'x\u202ey']), 'ls "a b" "x\\u202ey"');
  assert.deepEqual(splitArguments(' npm test -- {field:Ticket No|a b}  x{id} {title|no title} {a b}'), ['npm', 'test', '--', '{field:Ticket No|a b}', 'x{id}', '{title|no title}', '{a', 'b}']);
});
test('applying the queued layout preserves actions unavailable to the manager in their original slots', () => {
  const custom = [{ ...KITTY_ACTION, id: 'a1', start: false }];
  const settings = normalizeTaskActions(undefined, custom);
  const { assigned, active, in_progress, marked } = settings;
  assigned.row = ['start', 'task-text', 'copy', 'task-tag', 'archive'];
  assigned.hidden = ['copy', 'done'];
  assigned.order.reverse();
  active.order.reverse();
  active.hidden = ['duplicate'];
  active.row = ['archive', 'start', 'task-tag', 'task-text', 'custom:a1'];
  in_progress.row = ['task-tag', 'schedule', 'task-text', 'done'];
  marked.row = ['task-tag', 'task-text'];
  applyTaskActions(settings, 'assigned', custom);
  assert.deepEqual(settings.active.row, ['archive', 'start', 'task-text', 'copy', 'custom:a1', 'task-tag']);
  assert.deepEqual(settings.in_progress.row, ['task-text', 'schedule', 'copy', 'done', 'task-tag']);
  assert.deepEqual(settings.marked.row, ['task-text', 'copy', 'task-tag']);
  assert.deepEqual(settings.active.hidden, ['duplicate', 'copy']);
  assert.deepEqual(settings.in_progress.hidden, ['copy']);
  assert.equal(settings.in_progress.order.indexOf('duplicate'), in_progress.order.indexOf('duplicate'));
  assert.ok(settings.in_progress.order.indexOf('preview') < settings.in_progress.order.indexOf('copy'));
  assert.ok(validState({ ...initialState(), customActions: custom, taskActions: settings }));
});

test('one state\'s row and menu apply to the others, which keep their own first button and actions', () => {
  const settings = normalizeTaskActions(undefined, [{ id: 'a1', name: 'Run', icon: 'play', command: ['x'], mode: 'kitty', start: false, handoff: false }]);
  settings.active = { order: ['custom:a1', ...settings.active.order.filter(id => id !== 'custom:a1')], hidden: ['copy'], row: ['task-text', 'start', 'custom:a1', 'task-tag'] };
  settings.marked.hidden = ['unmark'];
  applyTaskActions(settings, 'active');
  assert.deepEqual(settings.assigned, settings.active);
  assert.deepEqual(settings.in_progress, { ...settings.active, row: ['task-text', 'done', 'custom:a1', 'task-tag'] });
  assert.deepEqual(settings.marked, { order: ['unmark', ...settings.active.order], hidden: ['copy', 'unmark'], row: ['task-text', 'unmark', 'custom:a1', 'task-tag'] });
  assert.ok(validState({ ...initialState(), customActions: [{ id: 'a1', name: 'Run', icon: 'play', command: ['x'], mode: 'kitty', start: false, handoff: false }], taskActions: settings }));
  // From Marked for deletion: its own action stays there, and a first button the source shows too is not doubled.
  settings.marked.row = ['unmark', 'start', 'task-tag', 'task-text'];
  applyTaskActions(settings, 'marked');
  assert.deepEqual(settings.active.row, ['start', 'task-tag', 'task-text']);
  assert.deepEqual(settings.in_progress.row, ['done', 'start', 'task-tag', 'task-text']);
  assert.equal(settings.active.order.includes('unmark'), false);
  // A row showing both first buttons gives each state its own first: the two change places.
  settings.active.row = ['start', 'task-tag', 'task-text', 'done'];
  applyTaskActions(settings, 'active');
  assert.deepEqual(settings.in_progress.row, ['done', 'task-tag', 'task-text', 'start']);
  // Another state's first button alone stays what it is.
  settings.active.row = ['task-tag', 'task-text', 'done'];
  applyTaskActions(settings, 'active');
  assert.deepEqual(settings.in_progress.row, ['task-tag', 'task-text', 'done']);
  // A row without the first button gives the others none, but takes no action only they have.
  settings.active.row = ['task-tag', 'task-text'];
  applyTaskActions(settings, 'active');
  assert.deepEqual(settings.marked.row, ['unmark', 'task-tag', 'task-text']); assert.deepEqual(settings.in_progress.row, ['task-tag', 'task-text']);
});

test('chosen icons name a shipped icon or a copied file, in slots that are safe in CSS', () => {
  const accepts = (icons: unknown) => validState({ ...initialState(), icons });
  assert.ok(accepts({ 'action-force_done': 'rocket', 'toolbar-addStart': `${'a'.repeat(64)}.svg` }));
  for (const icons of [{ 'action-start': 'no-such-icon' }, { 'action-start': '../x.svg' }, { 'action:start;x': 'rocket' }, { 'action-start': 1 }, [], null]) assert.ok(!accepts(icons), JSON.stringify(icons));
});
test('selection toolbars accept saved orders from before Move to Later and Link, but not missing or duplicate actions', () => {
  const accepts = (order: string[], hidden: string[] = []) => validState({ ...initialState(), bulkActions: { order, hidden } });
  const old = ['phone', 'edit', 'archive', 'done'];
  assert.ok(accepts(old, ['edit']));
  assert.ok(accepts(['later', ...old], ['later']));
  assert.ok(accepts(['link', 'later', ...old], ['link']));
  assert.ok(!accepts(['later', ...old.slice(1)]));
  assert.ok(!accepts([...old, 'edit']));
  assert.ok(!accepts(old, ['later']));
});

test('toolbars saved with the removed field pickers still load without them', () => {
  const legacy: Parameters<typeof normalizeToolbar>[0] = { order: ['space', 'fields', 'settings'], hidden: ['fields'], compact: [] };
  const individual: typeof legacy = { order: ['field:Child', 'space', 'field:Model', 'settings'], hidden: ['field:Model'], compact: ['field:Child', 'tag'] };
  for (const toolbar of [legacy, individual]) {
    assert.ok(validState({ ...initialState(), toolbar }));
    const layout = normalizeToolbar(toolbar);
    assert.deepEqual(layout.order.slice(layout.corner.length).slice(0, 4), ['recentTags', 'space', 'phone', 'settings']);
    assert.ok(![...layout.order, ...layout.hidden, ...layout.compact].some(id => id.startsWith('field')));
  }
  assert.ok(!validState({ ...initialState(), toolbar: { ...individual, compact: ['field:Missing'] } }));
});

test('toolbar settings keep Settings shown and take items added since they were saved', () => {
  const accepts = (toolbar: unknown) => validState({ ...initialState(), toolbar });
  const defaults = defaultToolbar();
  assert.ok(accepts(defaults));
  assert.deepEqual(normalizeToolbar(), defaults);
  // Saved before the menu entries could be buttons: they follow the saved items, hidden as by default.
  const older = { order: ['settings', 'space', 'tag', 'filter'], hidden: ['filter'], compact: ['tag'] } as ReturnType<typeof defaultToolbar>;
  assert.ok(accepts(older));
  assert.deepEqual(normalizeToolbar(older), { order: ['startCommand', 'launchModel', 'launchThinking', 'launchJudge', 'settings', 'recentTags', 'space', 'phone', 'tag', 'filter', 'template', 'assign', 'manager', 'usage', 'addStart', 'launch', 'collapse', 'move', 'menu', 'scheduled', 'archive', 'drafts', 'find', 'later', 'commands', 'rowItems', 'judgeLog'], corner: ['startCommand', 'launchModel', 'launchThinking', 'launchJudge'], hidden: ['filter', 'scheduled', 'archive', 'drafts', 'find', 'later', 'commands', 'rowItems', 'judgeLog'], compact: ['tag'] });
  // The previous default takes the new one; any change to it is a custom toolbar and stays.
  const order = ['tag', 'template', 'assign', 'manager', 'startCommand', 'launchModel', 'launchThinking', 'addStart', 'space', 'phone', 'filter', 'collapse', 'move', 'menu', 'settings', 'scheduled', 'archive', 'drafts', 'find', 'later', 'commands'] as const;
  const previous = { order: [...order], hidden: ['scheduled', 'archive', 'drafts', 'find', 'later', 'commands'] as const, compact: [] };
  const saved = (change = {}) => normalizeToolbar({ ...previous, hidden: [...previous.hidden], ...change });
  assert.deepEqual(saved(), defaults);
  assert.deepEqual(saved({ hidden: [...previous.hidden, 'phone'] }).hidden, [...previous.hidden, 'phone', 'rowItems', 'judgeLog']);
  assert.deepEqual(saved({ compact: ['tag'] }).order.filter(id => id !== 'usage' && id !== 'rowItems' && id !== 'judgeLog' && id !== 'launch' && id !== 'recentTags' && id !== 'launchJudge'), order);
  // The Launch options arrow hides on its own. Layouts saved without it show it whenever they show the cat, after its presets.
  const arrowHidden = { ...defaults, hidden: [...defaults.hidden, 'launch' as const] };
  assert.ok(accepts(arrowHidden)); assert.deepEqual(normalizeToolbar(arrowHidden), arrowHidden);
  const preset = { id: 'next:0123456789ab', icon: 'rocket' } as const;
  const arrowless = (change = {}) => normalizeToolbar({ ...defaults, order: defaults.order.flatMap(id => id === 'launch' ? [] : id === 'addStart' ? [id, preset.id] : [id]), next: [preset], ...change });
  assert.deepEqual(arrowless().order.filter(id => ['addStart', preset.id, 'launch', 'space'].includes(id)), ['addStart', preset.id, 'launch', 'space']);
  assert.deepEqual(arrowless().hidden, defaults.hidden);
  assert.ok(arrowless({ hidden: [...defaults.hidden, 'addStart'] }).hidden.includes('launch'));
  assert.deepEqual(arrowless({ starts: ['addStart'] }).starts, ['addStart', 'launch']);
  assert.deepEqual(normalizeToolbar(saved({ compact: ['tag'] })), saved({ compact: ['tag'] }));
  // The corner always showed the launch values: those not in the toolbar as well stay there.
  const { corner, order: placed, hidden } = saved({ hidden: [...previous.hidden, 'launchModel'] });
  assert.deepEqual([corner, placed[0], hidden.includes('launchModel')], [['launchModel'], 'launchModel', false]);
  const empty = normalizeToolbar({ ...defaults, corner: [] }); assert.deepEqual(empty.corner, []); assert.deepEqual(normalizeToolbar(empty), empty);
  assert.ok(accepts({ ...defaults, hidden: ['menu', 'move'], compact: ['tag', 'template', 'filter'] }));
  // An item hidden without a place in the order is hidden once.
  assert.ok(accepts(normalizeToolbar({ order: ['settings', 'space'], hidden: ['archive'], compact: [] })));
  for (const invalid of [
    { ...defaults, order: defaults.order.filter(id => id !== 'settings') }, { ...defaults, hidden: ['settings'] }, { ...defaults, hidden: ['space'] },
    { ...defaults, compact: ['menu'] }, { ...defaults, order: [...defaults.order, 'tag'] }, { ...defaults, order: ['settings', 'quit'] },
    { ...defaults, corner: ['tag'] }, { ...defaults, corner: ['launchModel', 'launchModel'] }, { ...defaults, order: ['settings'] },
    { order: defaults.order, hidden: [] }, { ...defaults, extra: true }, [], null,
    { ...defaults, hidden: ['field:Missing'] }, { ...defaults, order: ['settings', 'field:'] },
    { ...defaults, order: ['settings', 'field:Bad\nName'] }, { ...defaults, order: ['settings', 'field:' + 'x'.repeat(65)] },
    { ...defaults, order: ['settings', 'field:Child', 'field:Child'] },
  ]) assert.equal(accepts(invalid), false, JSON.stringify(invalid));
});

test('next-task actions are checked and survive a toolbar reset', () => {
  const accepts = (toolbar: unknown) => validState({ ...initialState(), toolbar });
  const action = { id: 'next:0123456789ab', name: 'Max', icon: 'rocket', launchModel: 'example/nova', launchThinking: 'max' } as const;
  const layout = defaultToolbar(); addNextAction(layout, { ...action }, false, 'starts');
  assert.deepEqual([layout.order[4], layout.corner[4]], [action.id, action.id]);
  assert.ok(accepts(layout)); assert.deepEqual(normalizeToolbar(layout), layout);
  assert.ok(accepts({ ...layout, next: [{ ...action, startInKitty: true }] }));
  for (const kittyStartCommand of ['go', null, { prompt: 'Do this' }]) assert.ok(accepts({ ...layout, next: [{ ...action, kittyStartCommand, launchThinking: null }] }));
  assert.ok(!accepts({ ...layout, next: [{ ...action, kittyStartCommand: '/invalid' }] }));
  for (const invalid of [
    { ...layout, next: undefined }, { ...layout, next: [action, action] }, { ...layout, order: defaultToolbar().order }, { ...layout, hidden: [...layout.hidden, action.id] },
    { ...layout, adds: ['settings'] }, ...[{ icon: 'nope' }, { name: ' ' }, { launchModel: 'bad' }, { launchThinking: 'huge' }, { startInKitty: false }, { id: 'next:x' }, { extra: 1 }].map(change => ({ ...layout, next: [{ ...action, ...change }] })),
  ]) assert.equal(accepts(invalid), false, JSON.stringify(invalid));
  const moved = { ...layout, order: [...defaultToolbar().order, action.id], corner: [], hidden: [] };
  assert.deepEqual(resetToolbar(moved), layout);
  removeNextAction(layout, action.id); assert.deepEqual(layout, defaultToolbar());
});

test('remembered row items keep deleted custom actions but reject malformed rows', () => {
  const accepts = (rowToggles: unknown) => validState({ ...initialState(), rowToggles });
  assert.ok(accepts({ was: {} }));
  assert.ok(accepts({ last: 'origin', was: { preview: { active: ['task-text', 'custom:gone', 'preview'] } } }));
  assert.ok(accepts({ was: { preview: { active: ['field:' + '😀'.repeat(64), 'preview'] } } }));
  for (const invalid of [null, {}, { last: 1, was: {} }, { was: [] }, { was: { preview: null } }, { was: { preview: { other: [] } } },
    { was: { preview: { active: ['edit', 'edit'] } } }, { was: { preview: { active: [1] } } }, { was: {}, extra: true }]) assert.equal(accepts(invalid), false, JSON.stringify(invalid));
});

test('every shipped icon has a glyph in Pi\'s Pinote Icons font', () => {
  const glyphs: string[] = JSON.parse(readFileSync(new URL('../../pi/fonts/icons.json', import.meta.url), 'utf8'));
  assert.deepEqual(CUSTOM_ACTION_ICONS.filter(icon => !glyphs.includes(icon)), [], 'Rebuild the font: uv run --with picosvg --with fonttools pi/fonts/build.py');
  // The font has a glyph for each listed icon, plus .notdef: its maxp table holds the count.
  const font = readFileSync(new URL('../../pi/fonts/PinoteIcons.ttf', import.meta.url));
  const maxp = Array.from({ length: font.readUInt16BE(4) }, (_, index) => 12 + index * 16).find(entry => font.toString('latin1', entry, entry + 4) === 'maxp')!;
  assert.equal(font.readUInt16BE(font.readUInt32BE(maxp + 8) + 4), glyphs.length + 1, 'Commit the rebuilt PinoteIcons.ttf with icons.json');
});

test('summaries need both their switch and their own model', () => {
  const state = initialState();
  assert.equal(summaryModel(state), undefined);
  assert.equal(summaryModel({ ...state, taskSummaries: true }), undefined, 'No model chosen');
  assert.equal(summaryModel({ ...state, summaryModel: 'example/write' }), undefined, 'Off unless turned on');
  assert.equal(summaryModel({ ...state, taskSummaries: true, summaryModel: 'example/write' }), 'example/write');
});

test('an Archive layout keeps the required items and takes new items and fields hidden', () => {
  const accepts = (archiveLayout: unknown) => validState({ ...initialState(), archiveLayout }), defaults = defaultArchiveLayout();
  assert.ok(accepts(defaults)); assert.ok(accepts({ ...defaults, hidden: ['details', 'duplicate'], styles: { summary: 'icon', details: 'text' } }));
  assert.deepEqual(normalizeArchiveLayout(), defaults);
  assert.ok(!([...defaults.title, ...defaults.below] as string[]).includes('restore'));
  assert.deepEqual(defaults.hidden, ['task-id', 'more-lines', 'work-time', 'cost', 'children']);
  // Items and fields it does not know yet join hidden, except the required ones; a removed field keeps its place.
  const saved: ArchiveLayout = { title: ['archived-at', 'task-text'], below: ['field:Gone', 'cost', 'summary'], hidden: ['summary'], styles: { 'task-tag': 'icon', 'field:Gone': 'text', 'field:Never': 'both' } };
  const layout = normalizeArchiveLayout(saved, ['field:PRs']);
  assert.deepEqual(layout, { title: ['archived-at', 'task-text', 'archive-state', 'task-id', 'more-lines', 'task-tag', 'details', 'duplicate'],
    below: ['field:Gone', 'cost', 'summary', 'work-time', 'children', 'field:PRs'], hidden: ['summary', 'archive-state', 'task-id', 'more-lines', 'task-tag', 'work-time', 'children', 'field:PRs'],
    styles: { 'task-tag': 'icon', 'field:Gone': 'text' } });
  assert.ok(accepts(layout)); assert.deepEqual(normalizeArchiveLayout(layout, ['field:PRs']), layout);
  assert.deepEqual(saved.hidden, ['summary'], 'the saved layout is not changed');
  // With every place taken by current fields, those without a definition go, so that the layout can be saved.
  const fields = Array.from({ length: MAX_LAYOUT_FIELDS }, (_, i) => `field:${i}` as const), full = normalizeArchiveLayout(saved, fields);
  assert.ok(!full.below.includes('field:Gone')); assert.ok(accepts(full));
  for (const invalid of [
    null, {}, { ...defaults, extra: [] }, { ...defaults, title: [...defaults.title, 'restore'] }, { ...defaults, title: ['task-text', 'task-text'] }, { ...defaults, title: ['summary'] },
    { ...defaults, below: ['task-tag'] }, { ...defaults, below: ['field:'] }, { ...defaults, below: [...fields, 'field:More', 'summary', 'work-time', 'cost', 'children'] },
    ...['task-text', 'field:Unplaced'].map(id => ({ ...defaults, hidden: [id] })),
    { ...defaults, styles: { 'task-tag': 'large' } }, { ...defaults, styles: { 'task-text': 'icon' } }, { ...defaults, styles: { start: 'icon' } },
  ]) assert.ok(!accepts(invalid), JSON.stringify(invalid)?.slice(0, 200));
});

test('The checklist accepts a completed chain task with a long description', () => {
  const completed = { id: 1, text: 'Title\n' + 'x'.repeat(20_000), tag: null, updated_at: 'revision', accepted: false, progress: true };
  assert.ok(validEnvelope('snapshot', { protocol: 1, ok: true, result: {
    notes: [], tags: [], config: { maxVisibleNotes: 10, markdownPreview: true }, chainFinished: { 1: completed },
  } }));
});

test('Snapshots may say when tasks were started last', () => {
  const accepts = (starts: unknown) => validEnvelope('snapshot', { protocol: 1, ok: true, result: { notes: [], tags: [], config: { maxVisibleNotes: 10, markdownPreview: true }, starts } });
  for (const starts of [undefined, {}, { 1: '2026-01-01T00:00:00Z', 2: '' }]) assert.ok(accepts(starts));
  for (const starts of [null, [], { x: '' }, { 1: 5 }, { 1: null }]) assert.ok(!accepts(starts), JSON.stringify(starts));
  assert.ok(!validEnvelope('snapshot', { protocol: 1, ok: true, result: { notes: [], tags: [], config: { maxVisibleNotes: 10, markdownPreview: true }, questions: { 1: 'now' } } }));
});

test('Archive snapshots check who worked on tasks and for how long', () => {
  const accepts = (extra: object) => validEnvelope('snapshot', { protocol: 1, ok: true, result: { notes: [], tags: [], config: { maxVisibleNotes: 10, markdownPreview: true }, ...extra } });
  assert.ok(accepts({ workerTimes: { 1: 0, 2: 90_000 }, generated: [1], outdated: [1], workerTasks: [], failed: [1] }));
  for (const invalid of [{ workerTimes: { x: 1 } }, { workerTimes: { 1: -1 } }, { workerTimes: [1] }, { generated: ['1'] }, { generated: 1 }, { outdated: ['1'] }, { workerTasks: [0] }, { failed: ['1'] }]) assert.ok(!accepts(invalid), JSON.stringify(invalid));
});

test('a lock after an unconfirmed start names the task, and its number is read back from the saved text', () => {
  const failed = { message: 'Kitty launch outcome is uncertain. Check the tab.', reason: 'launch failed' }, task = { title: 'Import “bank” statements', tag: 'ledger' };
  const named = unconfirmedStart(98, task, failed);
  assert.equal(named, '#98 “Import “bank” statements” in ledger may not have started. Kitty did not confirm its tab: launch failed. Look for the tab before you start it again.');
  // Without a reason from Kitty, or from a backend that sends none, and for a task that cannot be read.
  assert.match(unconfirmedStart(98, { ...task, tag: null }, { ...failed, reason: '' }), /statements” may not have started\. Kitty did not confirm its tab\. Look/);
  const timeout = unconfirmedStart(98, undefined, { message: 'Backend response timed out.' }); assert.equal(timeout, '#98 may not have started. Backend response timed out.');
  const long = unconfirmedStart(98, { title: 'x'.repeat(65536), tag: 'a'.repeat(128) }, { message: 'y'.repeat(16384) }); assert.ok(long.length <= 4096 && validState({ ...initialState(), warning: long }));
  for (const text of [named, timeout, long]) assert.equal(unconfirmedTask(text), 98);
  for (const text of ['', 'Task #98 did not start (no folder) and may still show as in progress.', 'A previous operation may have succeeded.']) assert.equal(unconfirmedTask(text), undefined);
  assert.ok(validEnvelope('kitty', { protocol: 1, ok: false, error: { code: 'unknown', ...failed } })); assert.ok(!validEnvelope('kitty', { protocol: 1, ok: false, error: { code: 'unknown', ...failed, reason: 1 } }));
});
