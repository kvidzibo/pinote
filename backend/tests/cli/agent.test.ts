import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { statSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { arguments_ } from '../../src/cli.ts';
import { Store } from '../../src/store.ts';
import { fixture } from './fixture.ts';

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
test('an agent shell cannot start, select or launch tasks', t => {
  const f = fixture(t);
  f.env.PI_SESSION_ID = 'worker';
  const task = JSON.parse(f.ok('agent', 'create', '--text=Parent', '--tag=Docs'));
  const revision = ['--expected-updated-at', task.updated_at];
  const starts = [['start', '1'], ['agent', 'start', '1', ...revision], ['agent', 'select', '1', '--cwd', f.root],
    ['agent', 'create', '--text=New', '--tag=Docs', '--cwd', f.root], ['kitty', '1']];
  for (const args of starts) {
    const result = f.cli(...args);
    assert.equal(result.status, 1, args.join(' ')); assert.match(result.stdout, /Agents cannot start/);
  }
  assert.deepEqual(JSON.parse(f.ok('list', '--all', '--json')).map((item: {id:number;state:string}) => [item.id, item.state]), [[1, 'active']]);
  assert.deepEqual(JSON.parse(f.ok('agent', 'get', '1')), task);
  f.env.PI_SESSION_ID = undefined;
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
test('agent create records provenance; manual add --json stays ordinary', t => {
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
  for (const changed of ['--text=Other', '--follow-up-to=2', '--tag=Other', '--pi-session-id=other']) {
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
  store.transition(1n, 'done');
  reject('parent_changed');
  assert.equal(JSON.parse(f.ok('agent', 'create', '--tag=Docs', '--related-task-id=1', '--text=Historical link')).related_task_id, parent.id);
});
test('invalid agent creation options fail before opening the database', t => {
  const f = fixture(t), revision = '--expected-updated-at=x';
  for (const flags of [[], ['--follow-up-to=1']]) {
    const missing = f.cli('agent', 'create', '--text=x', ...flags);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /required: --tag/);
  }
  for (const args of [
    ['assign', '1', revision], ['work', '1', revision], ['executions'],
    ['create'], ['create', '--text=x', '--folder', f.root],
    ['create', '--tag=Docs', '--text=x', '--follow-up-to=1', '--launch-id=launch'], ['create', '--tag=Docs', '--text=x', '--follow-up-to=0'],
    ['create', '--tag=Docs', '--text=x', '--request-id', randomUUID()], ['create', '--tag=Docs', '--text=x', '--follow-up-to=1', '--request-id=bad'],
    ['create', '--tag=Docs', '--text=x', '--follow-up-to=1', '--related-task-id=2'],
    ['create', '--tag=Docs', '--text=x', '--follow-up-to=1', '--cwd', f.root],
    ['create', '--text=x', '--follow-up-to=1', '--tag=Docs', '--folder', f.root],
    ['create', '--tag=Docs', '--text=x', '--related-task-id=0'], ['create', '--tag=Docs', '--text=x', '--related-task-id=9007199254740992'],
  ]) assert.throws(() => arguments_(['agent', ...args]), args.join(' '));
  for (const args of [
    ['create', '--tag=Docs', '--text= '], ['create', '--tag=Docs', '--text=x', '--pi-session-id=bad/id'], ['create', '--tag=Docs', '--text=x', '--cwd=relative'],
  ]) assert.equal(f.cli('agent', ...args).status, 1);
  assert.ok(!existsSync(f.database));
  assert.ok(!existsSync(join(f.root, 'data/pinote/display.lock')));
});
