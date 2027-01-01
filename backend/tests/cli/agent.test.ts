import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { statSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { arguments_ } from '../../src/cli.ts';
import { Store } from '../../src/store.ts';
import { LocalStore } from '../../../pi/extension/local-store.ts';
import { fixture } from './fixture.ts';
test('queue completion preserves 30 words, preview and evidence without appending usage', t => {
  const f = fixture(t);
  const store = new Store(f.database), local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); store.close(); });
  const manager = 'queue-owner';
  f.connectManager(local, manager);
  for (const [usd, value] of [[null, 'usage unavailable.'], [0, '$0.00 USD'],
    [1.875, '$1.875 USD'], [0.0000001, '<$0.000001 USD']] as const) {
    const id = store.add('task', { assign: true }), rev = () => store.get(id).updated_at;
    const key = { launch_id: 'launch-' + id, worker_session: 'worker-' + id };
    store.reserveDispatch(id, rev(), key.launch_id, manager);
    local.reserve(key.launch_id, Number(id), rev(), manager, true);
    assert.ok(local.bind(key, Number(id), rev()));
    store.agentAction(id, 'work', rev(), undefined, { boundManager: manager, launchId: key.launch_id, piSessionId: key.worker_session });
    local.finish(key, 'response', 'Worker claims $999', rev(), usd);
    const complete = ['agent', 'complete', String(id), '--expected-updated-at', rev(), '--message'];
    const response = JSON.parse(f.ok('response', String(id), '--json'));
    assert.equal(response.estimated_worker_cost_usd, usd);
    assert.equal(response.worker_cost_label, 'Estimated worker cost: ' + value);
    const summary = Array(30).fill('word').join(' ');
    const details = 'Preview: Open the app.\n\nVerification:\n' + 'long test output\n'.repeat(20).trim();
    if (usd === null) {
      assert.match(f.cli(...complete, summary + '\textra\n' + details).stdout, /30 words/);
      assert.match(f.cli(...complete, summary).stdout, /Preview:/);
      assert.match(f.cli(...complete, summary + '\nPreview:\nVerification: passed').stdout, /Preview:/);
      assert.equal(store.get(id).agent_status, 'working');
    }
    const result = JSON.parse(f.ok(...complete, summary + '\n\n' + details));
    assert.equal(result.agent_report, summary + '\n\n' + details);
    assert.equal(result.agent_report.split('\n')[0].split(/\s+/).length, 30);
  }
});

test('agent update accepts a list and reports it as an array, as Markdown and in text form to watchers',t=>{
  const f=fixture(t); let task=JSON.parse(f.ok('agent','create','--tag=Docs','--text','listed'));
  task=JSON.parse(f.ok('agent','update','1','--expected-updated-at',task.updated_at,'--set-json','{"PRs":["one","two"]}'));
  assert.deepEqual(task.agent_notes,{PRs:['one','two']}); assert.equal(task.markdown,'listed\n\n## Agent\nPRs:\n- one\n- two');
  assert.deepEqual(JSON.parse(f.ok('agent','get','1')).agent_notes.PRs,['one','two']);
  assert.equal(JSON.parse(f.ok('field-events','--after','0')).events[0].value,'one\ntwo');
  assert.match(f.ok('history','1'),/agent \{\} -> \{"PRs":\["one","two"\]\}/);
  const invalid=f.cli('agent','update','1','--expected-updated-at',task.updated_at,'--set-json','{"PRs":[]}');
  assert.equal(invalid.status,1); assert.match(invalid.stdout+invalid.stderr,/1–256 items/);
});
test('an agent shell cannot start, select, launch or assign tasks', t => {
  const f = fixture(t);
  f.env.PI_SESSION_ID = 'worker';
  const task = JSON.parse(f.ok('agent', 'create', '--text=Parent', '--tag=Docs'));
  const revision = ['--expected-updated-at', task.updated_at];
  const starts = [['start', '1'], ['agent', 'start', '1', ...revision], ['agent', 'select', '1', '--cwd', f.root],
    ['agent', 'assign', '1', ...revision], ['agent', 'create', '--text=New', '--tag=Docs', '--cwd', f.root], ['kitty', '1']];
  for (const args of starts) {
    const result = f.cli(...args);
    assert.equal(result.status, 1, args.join(' ')); assert.match(result.stdout, /Agents cannot start/);
  }
  assert.deepEqual(JSON.parse(f.ok('list', '--all', '--json')).map((item: {id:number;state:string}) => [item.id, item.state]), [[1, 'active']]);
  assert.deepEqual(JSON.parse(f.ok('agent', 'get', '1')), task);
  // The Manager's own process keeps its lease while acting for the user, without the shell's session ID.
  Object.assign(f.env, { PI_SESSION_ID: undefined, PINOTE_MANAGER_LEASE: 'lease' });
  assert.equal(JSON.parse(f.ok('agent', 'start', '1', ...revision)).state, 'in_progress');
});
test('the settings decide whether an agent shell starts, completes and removes tasks', t => {
  const f = fixture(t), agent = join(f.root, 'agent');
  Object.assign(f.env, { PI_SESSION_ID: 'worker', PI_CODING_AGENT_DIR: agent });
  const ids = ['1', '2', '3', '4', '5', '6'], revision = (id: string) => ['--expected-updated-at', f.person('agent', 'get', id).updated_at];
  for (const id of ids) f.ok('agent', 'create', `--text=Task ${id}`, '--tag=Docs');
  const settings = (text: string) => { mkdirSync(agent, { recursive: true }); writeFileSync(join(agent, 'pi-note.json'), text); };
  const refused = (message: RegExp, ...commands: string[][]) => { for (const args of commands) {
    const result = f.cli(...args);
    assert.equal(result.status, 1, args.join(' ')); assert.match(result.stdout, message);
  } };
  const done = [['done', '1'], ['agent', 'done', '1', ...revision('1')]], remove = [['rm', '1'], ['agent', 'rm', '1', ...revision('1')]];
  // By default, and with only other permissions set.
  refused(/Agents cannot complete tasks/, ...done); f.ok('rm', '6');
  settings('{"agentPermissions":{"start":true}}'); refused(/Agents cannot complete tasks/, ...done);
  f.ok('agent', 'start', '2', ...revision('2')); f.ok('rm', '5');
  settings('{"agentPermissions":{"done":true,"remove":false}}'); refused(/Agents cannot remove tasks/, ...remove);
  refused(/Agents cannot start/, ['start', '3']);
  f.ok('done', '3'); f.ok('agent', 'done', '4', ...revision('4'));
  for (const text of ['{', '{"agentPermissions":{"done":"true"}}', '{"agentPermissions":[]}', '[{"agentPermissions":{"remove":false}}]', '1']) { settings(text); refused(/cannot be read/, ...done, ...remove, ['start', '1']); }
  assert.deepEqual(ids.map(id => f.person('agent', 'get', id).state), ['active', 'in_progress', 'done', 'done', 'removed', 'removed']);
});
test('an agent shell creates at once and sees the notes that were already open', t => {
  const f = fixture(t);
  f.ok('agent', 'create', '--text=Fix backups\n\nPrivate details', '--tag=Docs');
  f.ok('agent', 'create', '--text=Later', '--tag=Docs'); f.ok('schedule', '2', '2099-01-01 09:00');
  f.ok('agent', 'create', '--text=Finished', '--tag=Docs'); f.person('done', '3');
  f.ok('add', 'x'.repeat(300));
  const docs = [{ id: 1, tag: 'Docs', title: 'Fix backups' }, { id: 2, tag: 'Docs', title: 'Later' }];
  assert.deepEqual(JSON.parse(f.ok('agent', 'open', '--tag=docs')).notes, docs);
  assert.equal(f.ok('agent', 'open', '--tag=Empty'), 'null\n');
  f.env.PI_SESSION_ID = 'worker';
  const count = () => JSON.parse(f.ok('list', '--all', '--json')).length;
  const create = (...args: string[]) => JSON.parse(f.ok(...args));
  const byTag = create('agent', 'create', '--text=New', '--tag=docs');
  assert.deepEqual([byTag.id, byTag.open_notes.notes], [5, docs]); assert.match(byTag.open_notes.status, /^Created\./);
  docs.push({ id: 5, tag: 'Docs', title: 'New' });
  assert.deepEqual(create('agent', 'create', '--text=Next', '--tag=Docs', '--follow-up-to=1').open_notes.notes, docs);
  docs.push({ id: 6, tag: 'Docs', title: 'Next' });
  const all = [...docs.slice(0, 2), { id: 4, tag: null, title: 'x'.repeat(200) }, ...docs.slice(2)];
  assert.deepEqual(create('add', '--json', 'Plain').open_notes.notes, all);
  const [added, open] = f.ok('Plain').split('\n');
  assert.equal(added, 'Added note 8.'); assert.deepEqual(JSON.parse(open!).notes, [...all, { id: 7, tag: null, title: 'Plain' }]);
  assert.equal(create('agent', 'create', '--checked', '--text=New', '--tag=Docs').open_notes, undefined);
  assert.equal(f.ok('add', '--checked', 'New'), 'Added note 10.\n');
  const first = ['agent', 'create', '--text=First', '--tag=Empty', '--follow-up-to=1', '--request-id', randomUUID()];
  f.person('agent', 'create', '--text=Old', '--tag=Empty'); f.person('done', '11');
  const child = f.ok(...first);
  assert.equal(f.ok(...first), child, 'A retry returns the committed follow-up instead of listing it');
  assert.equal(count(), 12);
});
test('agent create records provenance without delegating; manual add --json stays ordinary', t => {
  const f = fixture(t), folder = join(f.root, 'Docs');
  const ordinary = JSON.parse(f.ok('--no-notify', 'add', '--json', '--', 'Parent'));
  f.env.PI_SESSION_ID = 'inherited-id';
  assert.deepEqual(ordinary, { id: 1, text: 'Parent', state: 'active', tag: null, updated_at: ordinary.updated_at,
    agent_notes: {}, 'pi-sessions': [], markdown: 'Parent' });
  assert.deepEqual(JSON.parse(f.ok('list', '--json')), [{ id: 1, text: 'Parent', state: 'active', tag: null }]);
  const created = JSON.parse(f.ok('agent', 'create', '--checked', '--text', 'Follow up', '--tag', 'Docs', '--folder', folder,
    '--pi-session-id', 'session-1', '--related-task-id', '1'));
  assert.ok(statSync(folder).isDirectory());
  assert.deepEqual(created, { id: 2, text: 'Follow up', state: 'active', tag: 'Docs', updated_at: created.updated_at,
    agent_notes: {}, 'pi-sessions': [], markdown: 'Follow up', agent_origin: 'agent', creator_session: 'session-1',
    related_task_id: 1, agent_status: null, agent_report: null, agent_feedback: null });
  assert.deepEqual(JSON.parse(f.ok('agent', 'get', '2')), created);
  assert.equal(f.ok('agent', 'selected', '--cwd', f.root), 'null\n');
  assert.deepEqual(JSON.parse(f.ok('list', '--json')).find((task: {id:number}) => task.id === 2),
    { id: 2, text: 'Follow up', state: 'active', tag: 'Docs', agent_origin: 'agent' });
  assert.deepEqual(JSON.parse(f.ok('show', '2', '--json')), created);
  const automatic = JSON.parse(f.ok('agent', 'create', '--checked', '--tag=Docs', '--text', 'Another follow-up', '--related-task-id', '1'));
  assert.deepEqual([automatic.agent_origin, automatic.creator_session, automatic.related_task_id, automatic.agent_status],
    ['agent', 'inherited-id', 1, null]);
  const selected = f.person('agent', 'create', '--tag=Docs', '--text=Start here', '--related-task-id=1', '--cwd', f.root, '--pi-session-id=inherited-id');
  assert.deepEqual([selected.state, selected.agent_origin, selected.creator_session, selected.related_task_id,
    selected.agent_status, selected['pi-sessions']], ['in_progress', 'agent', 'inherited-id', 1, null, []]);
  assert.deepEqual(JSON.parse(f.ok('agent', 'selected', '--cwd', f.root)), selected);
  assert.equal(f.cli('agent', 'work', '2', '--expected-updated-at', created.updated_at).status, 1);
  assert.ok(!existsSync(f.capture));
});
test('add takes a tag; from an agent shell it records the agent and requires a saved tag', t => {
  const f = fixture(t);
  const person = JSON.parse(f.ok('add', '--json', '--tag=Docs', 'Mine'));
  assert.deepEqual([person.tag, person.agent_origin], ['Docs', undefined]);
  f.env.PI_SESSION_ID = 'worker';
  const agent = JSON.parse(f.ok('add', '--json', '--tag', 'Docs', 'Agent task'));
  assert.deepEqual([agent.tag, agent.state, agent.agent_origin, agent.creator_session], ['Docs', 'active', 'agent', 'worker']);
  assert.equal(JSON.parse(f.cli('add', '--json', '--tag=New', 'Other').stdout).outcome, 'tag_changed');
  assert.deepEqual(JSON.parse(f.ok('agent', 'tags')), ['Docs']);
});
test('guarded agent creation requires the exact saved tag; ordinary creation can still register or reuse one', t => {
  const f = fixture(t);
  const create = ['agent', 'create', '--text=Suggestion'];
  const guarded = [...create, '--require-saved-tag'];
  const store = new Store(f.database);
  t.after(() => store.close());
  store.create_tag('Café');
  for (const tag of ['Cafe', 'café', 'Cafe\u0301', ' Café ']) {
    const failure = f.cli(...guarded, '--tag', tag);
    assert.equal(failure.status, 1);
    assert.equal(JSON.parse(failure.stdout).outcome, 'tag_changed');
  }
  assert.equal(store.history().length, 0);
  assert.deepEqual(store.tags(), ['Café']);
  assert.equal(JSON.parse(f.ok(...guarded, '--tag=Café')).tag, 'Café');
  assert.equal(JSON.parse(f.ok(...create, '--tag=café')).tag, 'Café');
  assert.equal(JSON.parse(f.ok(...create, '--tag=New')).tag, 'New');
});
test('follow-up request IDs bind one creation, not the current contents of the child', t => {
  const f = fixture(t);
  f.ok('agent', 'create', '--text=Parent', '--tag=Docs');
  const store = new Store(f.database);
  t.after(() => store.close());
  const create = ['agent', 'create', '--follow-up-to=1', '--text=Check', '--tag=Docs', '--pi-session-id=worker'];
  const request = [...create, '--request-id', randomUUID()];
  const child = JSON.parse(f.ok(...request));
  assert.deepEqual(JSON.parse(f.ok(...request)), child);
  for (const changed of ['--text=Other', '--follow-up-to=2', '--tag=Other', '--pi-session-id=other', '--launch-id=other']) {
    const failure = f.cli(...request, changed);
    assert.equal(failure.status, 1);
    assert.match(failure.stdout, /different follow-up/);
  }
  assert.equal(store.history().length, 2);
  assert.notEqual(JSON.parse(f.ok(...create, '--request-id', randomUUID())).id, child.id);
  assert.notEqual(JSON.parse(f.ok(...create)).id, child.id);
  store.rename_tag('Docs', 'Renamed');
  const before = store.history().length;
  const recovered = JSON.parse(f.ok(...request));
  assert.deepEqual([recovered.id, recovered.tag], [child.id, 'Renamed']);
  assert.equal(store.history().length, before);
});
test('follow-ups guard parent eligibility and exact saved tags at insertion, unlike ordinary related tasks', t => {
  const f = fixture(t);
  const parent = JSON.parse(f.ok('agent', 'create', '--text=Parent', '--tag=Docs'));
  const store = new Store(f.database);
  t.after(() => store.close());
  const create = ['agent', 'create', '--follow-up-to=1', '--text=Follow-up', '--pi-session-id=worker'];
  const reject = (outcome: string, ...args: string[]) => {
    const before = store.history().length;
    const failure = f.cli(...create, ...args);
    assert.equal(failure.status, 1);
    assert.equal(JSON.parse(failure.stdout).outcome, outcome);
    assert.equal(store.history().length, before);
  };
  const [tag] = JSON.parse(f.ok('agent', 'tags'));
  store.rename_tag(tag, 'DOCS');
  reject('tag_changed', '--tag', tag);
  store.delete_tag('DOCS');
  reject('tag_changed', '--tag=DOCS');
  assert.deepEqual(store.tags(), []);
  store.create_tag('Work');
  create.push('--tag=Work');
  const assigned = store.agentAction(1n, 'assign', store.get(1n).updated_at);
  reject('parent_changed');
  store.reserveDispatch(1n, assigned.updated_at, 'launch');
  const working = store.agentAction(1n, 'work', assigned.updated_at, undefined, { piSessionId: 'worker', launchId: 'launch' });
  reject('parent_changed');
  reject('parent_changed', '--launch-id=other');
  reject('parent_changed', '--launch-id=launch', '--pi-session-id=other');
  const attached = JSON.parse(f.ok(...create, '--launch-id=launch'));
  assert.deepEqual([attached.related_task_id, attached.creator_session], [parent.id, 'worker']);
  const waiting = store.agentAction(1n, 'needs_input', working.updated_at, 'Question?');
  assert.equal(JSON.parse(f.ok(...create, '--launch-id=launch')).related_task_id, parent.id);
  store.agentAction(1n, 'unassign', waiting.updated_at);
  reject('parent_changed', '--launch-id=launch');
  store.transition(1n, 'done');
  reject('parent_changed');
  assert.equal(JSON.parse(f.ok('agent', 'create', '--tag=Docs', '--related-task-id=1', '--text=Historical link')).related_task_id, parent.id);
});
test('assignment is revision guarded, independent of origin and filterable without notifying', t => {
  const f = fixture(t);
  const task = JSON.parse(f.ok('agent', 'create', '--tag=Docs', '--text', 'Follow up'));
  const change = (action: string, revision: string) => ['agent', action, '1', '--expected-updated-at', revision];
  const assigned = JSON.parse(f.ok(...change('assign', task.updated_at)));
  assert.equal(assigned.agent_status, 'assigned');
  assert.notEqual(assigned.updated_at, task.updated_at);
  assert.deepEqual(JSON.parse(f.ok('list', '--agent-status=assigned', '--json')),
    [{ id: 1, text: task.text, state: 'active', tag: 'Docs', agent_origin: 'agent', agent_status: 'assigned' }]);
  assert.deepEqual(JSON.parse(f.ok('list', '--agent-status', 'none', '--json')), []);
  for (const action of ['assign', 'unassign']) {
    const stale = f.cli(...change(action, task.updated_at));
    assert.equal(stale.status, 1);
    assert.match(JSON.parse(stale.stdout).error, /changed elsewhere/);
  }
  assert.deepEqual(JSON.parse(f.ok('show', '1', '--json')), assigned);
  const released = JSON.parse(f.ok(...change('unassign', assigned.updated_at)));
  assert.notEqual(released.updated_at, assigned.updated_at);
  assert.deepEqual(released, { ...task, updated_at: released.updated_at });
  assert.equal(f.ok('list', '--agent-status', 'none'), '1. Follow up\n');
  f.ok('--no-notify', 'done', '1');
  assert.deepEqual(JSON.parse(f.ok('list', '--json', '--agent-status=none')), []);
  assert.deepEqual(JSON.parse(f.ok('list', '--all', '--json', '--agent-status=none')),
    [{ id: 1, text: task.text, state: 'done', tag: 'Docs', agent_origin: 'agent' }]);
  const missing = f.cli('show', '2', '--json');
  assert.equal(missing.status, 1);
  assert.match(JSON.parse(missing.stdout).error, /No note with ID 2/);
  assert.ok(!existsSync(f.capture));
});
test('delegated work requires fresh revisions, exposes feedback and leaves acceptance to the user', t => {
  const f = fixture(t);
  const agent = (...args: string[]) => JSON.parse(f.ok('agent', ...args));
  const task = JSON.parse(f.ok('--no-notify', 'add', '--json', 'Test restore'));
  const store = new Store(f.database);
  try {
    const assigned = agent('assign', '1', '--expected-updated-at', task.updated_at);
    assert.deepEqual(JSON.parse(f.ok('list', '--json')), [{ id: 1, text: task.text, state: assigned.state, tag: null, agent_status: 'assigned' }]);
    const working = agent('work', '1', '--expected-updated-at', assigned.updated_at);
    assert.equal(working.agent_status, 'working');
    assert.equal(working.agent_origin, null);
    assert.equal(f.cli('agent', 'done', '1', '--expected-updated-at', working.updated_at).status, 1);
    assert.equal(f.cli('done', '1').status, 1);
    assert.equal(f.cli('agent', 'complete', '1', '--expected-updated-at', assigned.updated_at).status, 1);
    assert.deepEqual(agent('get', '1'), working);
    const blocked = agent('needs-input', '1', '--expected-updated-at', working.updated_at, '--message', 'Which OS?');
    assert.equal(blocked.agent_status, 'needs_input');
    assert.equal(blocked.agent_report, 'Which OS?');
    assert.deepEqual(JSON.parse(f.ok('show', '1', '--json')), blocked);
    assert.deepEqual(JSON.parse(f.ok('list', '--json', '--agent-status', 'working')), []);
    assert.deepEqual(JSON.parse(f.ok('list', '--json', '--agent-status', 'needs_input')),
      [{ id: 1, text: task.text, state: 'in_progress', tag: null, agent_status: 'needs_input' }]);
    store.agentAction(1n, 'reply', blocked.updated_at, 'Linux');
    const resumed = agent('get', '1');
    assert.equal(resumed.agent_feedback, 'Linux');
    assert.equal(resumed.agent_status, 'working');
    const review = agent('complete', '1', '--expected-updated-at', resumed.updated_at, '--message', 'Verified');
    assert.equal(review.agent_status, 'complete');
    assert.equal(review.agent_report, 'Verified');
    assert.equal(review.state, 'in_progress');
    assert.equal(f.cli('agent', 'done', '1', '--expected-updated-at', review.updated_at).status, 1);
    assert.equal(f.cli('done', '1').status, 1);
    assert.deepEqual(JSON.parse(f.ok('show', '1', '--json')), review);
    store.agentAction(1n, 'changes', review.updated_at, 'Also test macOS');
    const changes = agent('get', '1');
    assert.equal(changes.agent_feedback, 'Also test macOS');
    const next = agent('work', '1', '--expected-updated-at', changes.updated_at);
    assert.equal(next.agent_feedback, 'Also test macOS');
    const finished = agent('complete', '1', '--expected-updated-at', next.updated_at);
    assert.equal(finished.agent_status, 'complete');
    assert.equal(finished.agent_report, null);
    assert.ok(!existsSync(f.capture));
  } finally { store.close(); }
});
test('managed footer finishes only the current launch and revision, never through a worker shell', t => {
  const f = fixture(t), store = new Store(f.database);
  const local = LocalStore.open(f.database, true)!;
  t.after(() => { local.close(); store.close(); });
  for (const mode of ['force', 'accept']) {
    const id = store.add('managed', { assign: true }), launch = 'launch-' + id, session = 'worker-' + id;
    const revision = () => store.get(id).updated_at;
    const assigned = revision();
    store.reserveDispatch(id, assigned, launch, 'manager');
    local.reserve(launch, Number(id), assigned, 'manager');
    const key = { launch_id: launch, worker_session: session };
    assert.ok(local.bind(key, Number(id), assigned));
    store.agentAction(id, 'work', assigned, undefined, { piSessionId: session, launchId: launch, boundManager: 'manager' });
    if (mode === 'accept') {
      store.agentAction(id, 'complete', revision(), 'Ready', { manager: 'manager' });
      local.retire(launch);
    }
    const args = (rev = revision(), worker = session, token = launch, kind = mode) =>
      ['--no-notify', 'done', String(id), '--from-footer', kind, '--pi-session-id', worker, '--launch-id', token, '--expected-updated-at', rev];
    const before = revision();
    // Even an agent allowed to complete tasks cannot accept or force its own.
    const agent = join(f.root, 'agent'); mkdirSync(agent, { recursive: true }); writeFileSync(join(agent, 'pi-note.json'), '{"agentPermissions":{"done":true}}');
    Object.assign(f.env, { PI_SESSION_ID: session, PI_CODING_AGENT_DIR: agent });
    const own = f.cli(...args());
    assert.equal(own.status, 1); assert.match(own.stdout, /from the Pi footer/);
    f.env.PI_SESSION_ID = undefined;
    for (const bad of [args(assigned), args(before, 'other'), args(before, session, 'other'),
      args(before, session, launch, mode === 'accept' ? 'force' : 'accept')]) assert.equal(f.cli(...bad).status, 1);
    assert.equal(revision(), before);
    assert.equal(store.managerCounts().occupied, mode === 'force' ? 1 : 0);
    f.ok(...args());
    assert.equal(store.get(id).state, 'done');
    assert.equal(store.managerCounts().occupied, 0);
    assert.equal(local.response(Number(id), 'manager')!.status, 'closed');
    assert.equal(store.history(id).at(-1)!.completion_kind, mode === 'force' ? 'forced' : 'accepted');
    assert.equal(f.cli(...args(before)).status, 1);
  }
});
test('invalid agent creation and worker options fail before opening the database', t => {
  const f = fixture(t), revision = '--expected-updated-at=x';
  for (const flags of [[], ['--follow-up-to=1']]) {
    const missing = f.cli('agent', 'create', '--text=x', ...flags);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /required: --tag/);
  }
  for (const args of [
    ['unassign', '1'], ['assign', '1', '--expected-updated-at= '], ['unassign', '1', revision, '--message=x'],
    ['create'], ['create', '--text=x', '--folder', f.root],
    ['create', '--tag=Docs', '--text=x', '--launch-id=launch'], ['create', '--tag=Docs', '--text=x', '--follow-up-to=0'],
    ['create', '--tag=Docs', '--text=x', '--request-id', randomUUID()], ['create', '--tag=Docs', '--text=x', '--follow-up-to=1', '--request-id=bad'],
    ['create', '--tag=Docs', '--text=x', '--follow-up-to=1', '--related-task-id=2'],
    ['create', '--tag=Docs', '--text=x', '--follow-up-to=1', '--cwd', f.root],
    ['create', '--text=x', '--follow-up-to=1', '--tag=Docs', '--folder', f.root],
    ['create', '--tag=Docs', '--text=x', '--related-task-id=0'], ['create', '--tag=Docs', '--text=x', '--related-task-id=9007199254740992'],
    ['accept', '1', revision], ['work', '1'],
    ['work', '9007199254740992', revision], ['work', '1', revision, '--message=x'], ['needs-input', '1', revision],
    ['complete', '1', '--expected-updated-at='], ['complete', '1', revision, '--cwd', f.root],
  ]) assert.throws(() => arguments_(['agent', ...args]), args.join(' '));
  assert.equal(f.cli('agent', 'assign', '1').status, 2);
  for (const args of [
    ['create', '--tag=Docs', '--text= '], ['create', '--tag=Docs', '--text=x', '--pi-session-id=bad/id'], ['create', '--tag=Docs', '--text=x', '--cwd=relative'],
    ['needs-input', '1', revision, '--message= '], ['complete', '1', revision, '--message', 'x'.repeat(32769)],
  ]) assert.equal(f.cli('agent', ...args).status, 1);
  assert.ok(!existsSync(f.database));
  assert.ok(!existsSync(join(f.root, 'data/pinote/display.lock')));
});
test('message PR remediation and clarification are exclusive and require a worker event and revision before opening the database', t => {
  const f = fixture(t), message = ['message', '1', 'Resolve the conflicts'];
  for (const flags of [
    ['--clarify'], ['--clarify', '--reply-to=w'], ['--clarify', '--expected-updated-at=r'],
    ['--clarify', '--pr-event=p', '--reply-to=w', '--expected-updated-at=r'],
    ['--pr-event=p'], ['--pr-event=p', '--reply-to=w'], ['--pr-event=p', '--expected-updated-at=r'],
    ['--pr-event= ', '--reply-to=w', '--expected-updated-at=r'],
    ['--pr-event=p', '--reply-to=w', '--expected-updated-at=r', '--pr-links=https://github.com/org/repo/pull/353'],
  ]) assert.equal(f.cli(...message, ...flags).status, 2, flags.join(' '));
  assert.ok(!existsSync(f.database));
});
