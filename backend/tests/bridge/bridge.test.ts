import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { piSays, restoreEnv } from '../environment.ts';
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, statSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { PNG } from 'pngjs';
import { decode, validate, respond } from '../../src/bridge.ts';
import { Store } from '../../src/store.ts';
import { readMarkdown } from '../../src/preview.ts';
import { judgedContent, LocalStore } from '../../../pi/extension/local-store.ts';
import { MAX_REQUEST, discoverPaths, withDisplayLock, jsonStringify, type Paths } from '../../src/runtime.ts';
let root: string, paths: Paths, saved: NodeJS.ProcessEnv;
beforeEach(() => {
  saved = { ...process.env }; root = realpathSync(mkdtempSync(join(tmpdir(), 'pinote-bridge-')));
  for (const [name, folder] of Object.entries({ HOME: 'home', XDG_DATA_HOME: 'data', XDG_STATE_HOME: 'state', XDG_CONFIG_HOME: 'config', XDG_CACHE_HOME: 'cache', XDG_RUNTIME_DIR: 'runtime' })) process.env[name] = join(root, folder);
  for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'KITTY_LISTEN_ON', 'I3SOCK']) delete process.env[name];
  process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/nonexistent-bridge-test'; paths = discoverPaths();
});
afterEach(() => { restoreEnv(saved); rmSync(root, { recursive: true, force: true }); });
const request = (operation: string, params: any = {}) => ({ protocol: 1, operation, params });
async function call(op: string, params: any = {}): Promise<any> { const r = await respond(request(op, params), paths); assert.equal(r.ok, true, jsonStringify(r)); return r.result; }
function target(id: bigint): any { const s = new Store(paths.database); try { return { id: Number(id), revision: s.get(id).updated_at }; } finally { s.close(); } }
const bridgeCommand = [process.execPath, '--disable-warning=ExperimentalWarning', '--experimental-strip-types', resolve('src/bridge-entry.ts')] as const;
function processRequest(data: Buffer | string, args: string[] = []) {
  const [node, ...flags] = bridgeCommand;
  return spawnSync(node, [...flags, ...args], { input: data, env: process.env, encoding: 'utf8', timeout: 10000 });
}
test('the archive tells which tasks a Manager’s agent had and which reports a model wrote', async t => {
  const store = new Store(paths.database), local = LocalStore.open(paths.database, true)!;
  t.after(() => { local.close(); store.close(); });
  const managed = store.add('Managed'), written = store.add('Written'), own = store.add('Own report');
  const sql = (query: string, ...values: any[]) => { const db = new DatabaseSync(paths.database); try { db.prepare(query).run(...values); } finally { db.close(); } };
  const history = new DatabaseSync(paths.database + '.local.db');
  history.prepare("INSERT INTO executions(launch_id,task_id,manager_session,worker_session,revision,status,started) VALUES('l',?,'m','w','r','closed',1)").run(managed); history.close();
  LocalStore.summarizing(paths.database, Number(written), 'Written by a model', null);
  sql('UPDATE notes SET agent_report=? WHERE id=?', 'Written by a model', written);
  // The agent replaced what the model had written.
  LocalStore.summarizing(paths.database, Number(own), 'Written by a model', null);
  sql('UPDATE notes SET agent_report=? WHERE id=?', 'Written by its agent', own);
  for (const id of [managed, written, own]) await call('transition', { ...target(id), state: 'active', action: 'done' });
  const { generated, workerTasks } = await call('snapshot', { view: 'archive' });
  assert.deepEqual([generated.map(Number), workerTasks.map(Number)], [[Number(written)], [Number(managed)]]);
  const active = await call('snapshot', { view: 'active' });
  assert.deepEqual([active.generated, active.workerTasks], [undefined, undefined]);
});

test('the active snapshot says when each task in progress was started last', async () => {
  const store = new Store(paths.database), [started, open, unrecorded] = ['Started', 'Not started', 'No start recorded'].map(text => store.add(text)); store.close();
  const starts = async () => (await call('snapshot', { view: 'active' })).starts;
  assert.deepEqual(await starts(), {});
  const start = async () => call('transition', { ...target(started), state: 'active', action: 'start' });
  await start(); const [first] = Object.values<string>(await starts());
  await call('transition', { ...target(started), state: 'in_progress', action: 'reset' }); assert.deepEqual(await starts(), {});
  await start(); const db = new DatabaseSync(paths.database); db.prepare("UPDATE notes SET state='in_progress' WHERE id=?").run(unrecorded); db.close();
  const last = await starts();
  assert.deepEqual(Object.keys(last), [String(started), String(unrecorded)]); assert.ok(last[String(started)] > first); assert.equal(last[String(unrecorded)], '');
  await call('edit', { ...target(started), text: 'Edited' }); assert.deepEqual(await starts(), last, 'An edit does not count');
  assert.equal(last[String(open)], undefined); assert.equal((await call('snapshot', { view: 'archive' })).starts, undefined);
});

test('the archive lists a removed task as failed only if its last removal interrupted it', async () => {
  const store = new Store(paths.database), [failed, deleted, again] = ['Failed', 'Deleted', 'Failed, then deleted'].map(text => store.add(text)); store.close();
  const move = async (id: bigint, action: string, state: string) => assert.equal((await call('transition', { ...target(id), action, state })).changed, true);
  for (const id of [failed, again]) { await move(id, 'start', 'active'); await move(id, 'rm', 'in_progress'); }
  await move(deleted, 'rm', 'active');
  const listed = async () => (await call('snapshot', { view: 'archive' })).failed.map(Number);
  assert.deepEqual(await listed(), [Number(failed), Number(again)]);
  await move(again, 'restore', 'removed'); await move(again, 'rm', 'active');
  assert.deepEqual(await listed(), [Number(failed)]);
});

test('handshake, help and version are side-effect free', async () => {
  const r = processRequest(JSON.stringify(request('handshake'))); assert.equal(r.status, 0); assert.equal(r.stderr, '');
  assert.deepEqual(JSON.parse(r.stdout), { protocol: 1, ok: true, result: { version: '0.143.0', protocol: 1, database: paths.database } });
  process.env.PINOTE_TIMING = '42';
  const timed = processRequest(JSON.stringify(request('handshake')));
  delete process.env.PINOTE_TIMING;
  assert.equal(timed.status, 0);
  assert.equal(timed.stdout, r.stdout, 'Timing leaves protocol 1 unchanged');
  const line = /^pinote-timing (.+)\n$/.exec(timed.stderr);
  assert.ok(line);
  const { call, readyAt, lockMs, dispatchMs, writeMs } = JSON.parse(line[1]);
  assert.equal(call, 42);
  for (const value of [readyAt, lockMs, dispatchMs, writeMs]) assert.ok(Number.isFinite(value) && value >= 0);
  for (const flag of ['--help', '--version']) assert.equal(processRequest('', [flag]).status, 0);
  assert.equal(existsSync(paths.data), false); assert.equal(existsSync(paths.state), false);
  assert.equal((await respond(request('handshake'), paths)).ok, true);
});
test('symlink/.. in XDG_DATA_HOME resolves through the filesystem and honours a display lock held elsewhere', () => {
  mkdirSync(join(root, 'actual', 'nested'), { recursive: true });
  symlinkSync('actual/nested', join(root, 'link'));
  process.env.XDG_DATA_HOME = `${root}/link/../profile`;
  const expected = join(root, 'actual', 'profile', 'pinote', 'notes.db');
  const handshake = processRequest(JSON.stringify(request('handshake')));
  assert.equal(handshake.status, 0, handshake.stderr);
  assert.equal(JSON.parse(handshake.stdout).result.database, expected);
  assert.equal(existsSync(join(root, 'actual', 'profile')), false);
  assert.equal(existsSync(paths.state), false);

  // Another process holds display.lock in the physical directory.
  mkdirSync(dirname(expected), { recursive: true, mode: 0o700 });
  const holder = `const {DatabaseSync}=require('node:sqlite');const {spawnSync}=require('node:child_process');new DatabaseSync(${JSON.stringify(join(dirname(expected), 'display.lock'))}).exec('BEGIN EXCLUSIVE');const r=spawnSync(${JSON.stringify(bridgeCommand[0])},${JSON.stringify(bridgeCommand.slice(1))},{input:require('node:fs').readFileSync(0),encoding:'utf8'});process.stdout.write(r.stdout);process.stderr.write(r.stderr);process.exitCode=r.status;`;
  const locked = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', holder],
    { input: JSON.stringify(request('add', { text: 'blocked', tag: null })), env: process.env, encoding: 'utf8', timeout: 10000 });
  assert.equal(locked.status, 0, locked.stderr);
  assert.equal(JSON.parse(locked.stdout).error.code, 'busy');
  assert.match(readFileSync(paths.log, 'utf8'), /Electron bridge request failed: add \(busy\)\./);
  assert.equal(existsSync(expected), false);

  const added = processRequest(JSON.stringify(request('add', { text: 'shared note', tag: null })));
  assert.equal(added.status, 0, added.stderr);
  assert.equal(JSON.parse(added.stdout).ok, true);
  const shared = new DatabaseSync(expected, { readOnly: true });
  try { assert.equal(shared.prepare('SELECT text FROM notes WHERE id = 1').get()!.text, 'shared note'); } finally { shared.close(); }
  assert.equal(existsSync(join(root, 'profile')), false);
});
test('strict JSON rejects malformed UTF8, duplicate decoded keys, floats, unsafe numeric tokens, nesting and oversize without side effects', () => {
  const bad = ['', '{}{}', '{"x":NaN}', '{"x":Infinity}', '{"x":1e999}', '{"x":1.0}', '{"x":1e0}', '{"protocol":1,"protoc\\u006fl":1}', '['.repeat(18) + ']'.repeat(18), '['.repeat(1100) + ']'.repeat(1100), ' '.repeat(MAX_REQUEST + 1), '\ufeff{}'];
  for (const data of [...bad.map(x => Buffer.from(x)), Buffer.from([255]), Buffer.from([0xc0, 0xaf])]) {
    assert.throws(() => decode(data)); const r = processRequest(data); assert.equal(r.status, 0); assert.equal(JSON.parse(r.stdout).error.code, 'invalid');
    assert.equal(existsSync(paths.data), false); assert.equal(existsSync(paths.state), false);
  }
  for (const data of ['{"protocol":1.0,"operation":"handshake","params":{}}', '{"protocol":1e0,"operation":"handshake","params":{}}', '{"protocol":9007199254740993,"operation":"handshake","params":{}}']) assert.throws(() => validate(decode(Buffer.from(data))));
  assert.deepEqual((decode(Buffer.from('{"__proto__":{"x":1}}')) as any).__proto__, Object.assign(Object.create(null), { x: 1 }));
});
test('exact fields, primitives and read-only domain validation', async () => {
  const phoneTask = { id: 1, text: 'a', tag: null, state: 'open' };
  const bad = [{}, request('phone_transfer', { batch: '5f0c2c0e-8f0e-4a43-9d0b-0d0c4b8d2f11', tasks: [phoneTask, { ...phoneTask, text: 'b' }] }), request('phone_transfer', { batch: '5f0c2c0e-8f0e-4a43-9d0b-0d0c4b8d2f11', tasks: [{ ...phoneTask, pc: 7 }, { ...phoneTask, id: 2, pc: 7 }] }),
    request('phone_transfer', { link: null, last: -1, tasks: [] }), request('phone_transfer', { batch: '5f0c2c0e-8f0e-4a43-9d0b-0d0c4b8d2f11', tasks: [{ ...phoneTask, state: 'scheduled' }] }), request('handshake', { extra: true }), { ...request('handshake'), protocol: true }, request('get', { id: 1 }), request('snapshot', { view: 'all' }), request('add', { text: 1, tag: null }), request('add', { text: 'a', tag: false }), request('edit', { id: true, revision: 'x', text: 'a' }), request('edit', { id: 2 ** 53, revision: 'x', text: 'a' }), request('edit', { id: 1, revision: '', text: 'a' }), request('edit', { id: 1, revision: 'x', text: '\ud800' }), request('create_tag', { name: 'a', folder: null, id: 1 }), request('transition', { id: 1, revision: 'x', state: 'done', action: 'start' }), request('completions', { ids: [false] }), request('completions', { ids: Array(1001).fill(1) }), request('add', { text: ' ', tag: null }), request('create_tag', { name: ' ', folder: null }), request('kitty', { id: 1, revision: 'x', directory: join(root, 'missing') }), request('kitty', { id: 1, revision: 'x', directory: '\0' }), request('schedule', { id: 1, revision: 'x', when: '2000-01-01T00:00:00Z' }), request('tag_folder', { name: '', folder: null }), request('tag_folder', { name: 'invalid\nname', folder: null })];
  for (const r of bad) { assert.equal((await respond(r, paths)).error.code, 'invalid'); assert.equal(existsSync(paths.data), false); assert.equal(existsSync(paths.state), false); }
  const r = processRequest(JSON.stringify(request('add', { text: ' ', tag: null }))); assert.equal(JSON.parse(r.stdout).error.code, 'invalid'); assert.equal(existsSync(paths.state), false);
});
test('only a Kitty task handoff accepts a personal prompt name, never arguments or placeholders', () => {
  const run = { id: 1, revision: 'x', directory: root, command: ['pi'], handoff: true, startCommand: 'review.私' };
  assert.doesNotThrow(() => validate(request('kitty', run)));
  validate(request('kitty', { ...run, startCommand: { prompt: '/audit\n{title}' } }));
  validate(request('kitty', { ...run, ownStartCommand: true }));
  assert.throws(() => validate(request('kitty', { id: 1, revision: 'x', directory: root, command: ['pi'], handoff: true, ownStartCommand: true })));
  for (const startCommand of [null, { prompt: ' ' }, { prompt: 'a'.repeat(4001) }, { prompt: 'a\0b' }, { prompt: 'a', extra: true }, '', '/audit', 'audit more', '{title}', 'a\nb', 'a'.repeat(129)])
    assert.throws(() => validate(request('kitty', { ...run, startCommand })));
  assert.throws(() => validate(request('kitty', { ...run, handoff: false })));
  assert.throws(() => validate(request('kitty', { ...run, prompt: 'draft' })));
  assert.throws(() => validate(request('action_command', run)));
});
test('the live capability is restricted to a fixed Pi Kitty handoff', () => {
  const live = { id: 1, revision: 'x', directory: root, command: ['pi'], handoff: true, live: '9c5efb9f-3d68-4502-ab60-c5ca85a6aae2' };
  assert.doesNotThrow(() => validate(request('kitty', live)));
  for (const patch of [{ command: ['pi', '--extra'] }, { handoff: false }, { prompt: 'text' }, { startCommand: 'review' }, { live: 'bad' }]) {
    assert.throws(() => validate(request('kitty', { ...live, ...patch })));
  }
  assert.throws(() => validate(request('action_command', live)));
});

test('all routes, canonical tags, revision acknowledgements, schedules and metadata', async () => {
  assert.equal((await call('create_tag', { name: ' Work ', folder: root })).tag, 'Work');
  assert.equal((await call('snapshot', { view: 'active' })).tags[0].available, true);
  const id = (await call('add', { text: '你好 🌱\nsecond line', tag: 'work' })).id;
  const first = target(id);
  const edited = await call('edit', { ...first, text: 'task edited' }); assert.equal(edited.changed, true); assert.notEqual(edited.revision, first.revision);
  assert.equal((await call('edit', { id: Number(id), revision: edited.revision, text: 'task edited' })).changed, false);
  assert.equal((await call('tag', { ...target(id), tag: null })).changed, true);
  const attached = await call('create_tag', { ...target(id), name: 'WORK', folder: root }); assert.equal(attached.tag, 'Work'); assert.equal(attached.revision, target(id).revision);
  // folderIfNew is created and saved only for a tag the call inserts; an existing (case-folded) tag keeps its folder.
  const fresh = join(root, 'Fresh'), loop = join(root, 'loop'); writeFileSync(join(root, 'Blocked'), ''); symlinkSync(loop, loop);
  await call('tag_folder', { name: 'Work', folder: null }); await call('create_tag', { name: 'WORK', folder: null, folderIfNew: loop }); // never touched for an existing tag
  await call('create_tag', { ...target(id), name: 'Fresh', folder: null, folderIfNew: fresh });
  assert.match((await respond(request('create_tag', { name: 'Blocked', folder: null, folderIfNew: join(root, 'Blocked') }), paths)).error.message, /exists but is not a folder/);
  symlinkSync(join(root, 'outside'), join(root, 'Dangling'));
  assert.match((await respond(request('create_tag', { name: 'Dangling', folder: null, folderIfNew: join(root, 'Dangling') }), paths)).error.message, /exists but is not a folder/);
  assert.equal(existsSync(join(root, 'outside')), false);
  assert.deepEqual((await call('snapshot', { view: 'active' })).tags.filter((t: { name: string }) => ['Work', 'Fresh', 'Blocked', 'Dangling'].includes(t.name)).map((t: { name: string; folder: string | null }) => [t.name, t.folder]).sort(), [['Fresh', fresh], ['Work', null]]);
  assert.equal(statSync(fresh).isDirectory(), true);
  await call('tag', { ...target(id), tag: 'Work' }); await call('tag_folder', { name: 'Work', folder: root }); await call('delete_tag', { name: 'Fresh', archive: true });
  assert.equal((await respond(request('delete_tag', { name: 'Work', archive: 'yes' }), paths)).error.code, 'invalid');
  for (const [op, params] of [['rename_tag', { name: 'Work', newName: 'Project' }], ['tag_folder', { name: 'Project', folder: null }], ['delete_tag', { name: 'Project' }]] as const) assert.equal((await call(op, params)).changed, true);
  for (const [action, state] of [['start', 'active'], ['reset', 'in_progress'], ['done', 'active']]) assert.equal((await call('transition', { ...target(id), action, state })).changed, true);
  assert.deepEqual(await call('completions', { ids: [Number(id), 9999] }), [id]);
  assert.ok((await call('snapshot', { view: 'archive' })).notes[0].archived_at);
  for (const [action, state] of [['restore', 'done'], ['rm', 'active'], ['restore', 'removed']]) assert.equal((await call('transition', { ...target(id), action, state })).changed, true);
  const beforeSchedule = (await call('snapshot', { view: 'active' })).notes[0].reminder_event_at;
  assert.equal((await call('schedule', { ...target(id), when: '2099-01-01T00:00:00.123456Z' })).changed, true);
  assert.deepEqual((await call('snapshot', { view: 'active' })).notes, []);
  const scheduled = (await call('snapshot', { view: 'scheduled' })).notes[0];
  assert.equal(scheduled.remind_at, '2099-01-01T00:00:00.123456+00:00');
  assert.notEqual(scheduled.reminder_event_at, beforeSchedule);
  await call('transition', { ...target(id), action: 'restore', state: 'scheduled' }); assert.deepEqual(await call('completions', { ids: [Number(id)] }), []);
  assert.equal((await call('snapshot', { view: 'active' })).notes[0].reminder_event_at, scheduled.reminder_event_at);
});

test('add saves one task per tag, all or none', async () => {
  await call('create_tag', { name: 'Work', folder: null });
  const active = () => call('snapshot', { view: 'active' });
  const { id, ids } = await call('add', { text: 'task', tags: ['work', 'Home', 'WORK'] });
  assert.equal(id, ids[0]);
  assert.deepEqual((await active()).notes.map((note: any) => [note.id, note.text, note.tag]).sort(), [[ids[0], 'task', 'Work'], [ids[1], 'task', 'Home']]);
  const store = new Store(paths.database);
  store.connection.exec("CREATE TRIGGER fail_last BEFORE INSERT ON events WHEN NEW.tag='Last' BEGIN SELECT RAISE(ABORT,'failed event'); END"); store.close();
  assert.equal((await respond(request('add', { text: 'rollback', tags: ['New', 'Last'] }), paths)).ok, false);
  const after = await active();
  assert.deepEqual([after.notes.length, after.tags.map((tag: any) => tag.name).sort()], [2, ['Home', 'Work']]);
  const linked = await call('add', { text: 'linked', tags: ['Home', 'Work'], link: true });
  assert.deepEqual((await active()).chains.map((chain: any) => chain.steps.map((step: any[]) => step.map(task => [task.id, task.status]))), [linked.ids.map((task: bigint) => [[task, 'waiting']])]);
  for (const params of [{}, { tag: null, link: true }, { tags: ['Work', 'Home'], link: 1 }, { tag: null, assign: true }, { tag: null, tags: ['Work'] }, ...[[], [''], [null], 'Work', Array(33).fill('Work')].map(tags => ({ tags }))])
    assert.throws(() => validate(request('add', { text: 'task', ...params })));
});

test('a separate model summarizes settled ordinary work once, without tool output', async t => {
  const store = new Store(paths.database);
  t.after(() => store.close());
  const id = store.add('Fix the build'), file = join(root, 'session.jsonl'), bin = join(root, 'bin'), asked = join(root, 'asked');
  const entry = (at: number, message: object) => JSON.stringify({ type: 'message', timestamp: new Date(at).toISOString(), message }) + '\n';
  const says = (text: string, stopReason = 'stop') => ({ role: 'assistant', stopReason, content: [{ type: 'text', text }] });
  writeFileSync(file, entry(500, says('Earlier task')) + entry(1000, { role: 'user', content: 'Please fix it' }) + entry(1100, says('Looking', 'toolUse')) +
    entry(1200, { role: 'toolResult', content: [{ type: 'text', text: 'secret output' }] }) + entry(1500, says('Fixed. Tests pass.')));
  mkdirSync(bin); process.env.PATH = bin + ':' + process.env.PATH; process.env.PI_CODING_AGENT_DIR = root;
  const answer = (script: string) => writeFileSync(join(bin, 'pi'), "#!/bin/sh\ncase \" $* \" in *' --list-models '*) echo 'pinote-provider \"/opt/bridge.ts\"'; exit;; esac\ncat > '" + asked + "'\n" + script + '\n', { mode: 0o700 });
  const run = { id: 'one', task: Number(id), file, started: 1000, finished: 2000, usd: 0.1 };
  LocalStore.recordRun(paths.database, run);
  const pending = async () => (await call('snapshot', { view: 'active' })).taskRuns[String(id)].pending;
  const summarize = (launchThinking?: string) => respond(request('summarize', { id: Number(id), model: 'bridge/small', ...(launchThinking && { launchThinking }) }), paths), revision = store.get(id).updated_at;
  answer('echo "No models match: Please fix it" >&2; exit 1');
  assert.deepEqual((await summarize()).error, { code: 'invalid', message: 'The summary model did not answer: model not available.', reason: 'model not available' });
  const models = join(root, 'models.json'); writeFileSync(models, JSON.stringify({ providers: { bridge: { baseUrl: 'http://127.0.0.1:1/v1' } } }));
  assert.equal((await summarize()).error.reason, 'the request failed', 'A local server that is down'); rmSync(models);
  assert.ok(await pending(), 'A failure can be retried');
  assert.equal((await summarize('invalid')).error.code, 'invalid');
  answer("case \" $* \" in *' --thinking high '*' --no-extensions -e /opt/bridge.ts '*) ;; *) exit 1;; esac\n" + piSays('Build fixed.\n\nVerification: tests pass\n'));
  assert.deepEqual((await summarize('high')).result, { changed: true });
  answer(piSays('Build fixed.\n\nVerification: tests pass\n'));
  assert.deepEqual(JSON.parse(readFileSync(asked, 'utf8')), { task: 'Fix the build', fields: {},
    conversation: [{ from: 'person', text: 'Please fix it' }, { from: 'agent', text: 'Fixed. Tests pass.' }] });
  assert.deepEqual([store.get(id).agent_report, store.get(id).updated_at], ['Build fixed.\n\nVerification: tests pass', revision]);
  assert.equal(await pending(), false);
  rmSync(asked);
  assert.deepEqual((await summarize()).result, { changed: false });
  assert.ok(!existsSync(asked), 'Nothing new to summarize');
  store.query('UPDATE notes SET agent_report=NULL WHERE id=?', id);
  // Work moves to another session and back; a missing file is never passed off as summarized.
  const second = join(root, 'second.jsonl');
  LocalStore.recordRun(paths.database, { ...run, id: 'two', file: second, started: 3000, finished: 4000 });
  assert.equal((await summarize()).ok, false); assert.ok(await pending());
  writeFileSync(second, entry(3500, says('Second')));
  appendFileSync(file, entry(5500, says('Third')));
  const finished = Date.now();
  LocalStore.recordRun(paths.database, { ...run, id: 'three', started: 5000, finished });
  const unsummarized = async () => (await call('snapshot', { view: 'active' })).unsummarized ?? {};
  assert.deepEqual(await unsummarized(), {}, 'Open work waits for its preview');
  store.transition(id, 'done');
  assert.deepEqual(await unsummarized(), { [String(id)]: finished });
  assert.deepEqual((await summarize()).result, { changed: true });
  assert.deepEqual(JSON.parse(readFileSync(asked, 'utf8')).conversation.map((message: { text: string }) => message.text), ['Please fix it', 'Fixed. Tests pass.', 'Second', 'Third']);
  assert.deepEqual(await unsummarized(), {});
  rmSync(asked);
  LocalStore.recordRun(paths.database, { ...run, id: 'four', started: finished, finished: finished + 1 });
  assert.ok(store.setSummary(id, 'Worker report', 'Build fixed.\n\nVerification: tests pass'));
  assert.deepEqual((await summarize()).result, { changed: false });
  assert.deepEqual([store.get(id).agent_report, existsSync(asked)], ['Worker report', false], 'A report from elsewhere is kept, and nothing is sent');
  // Covered work no longer waits for a summary, but the kept report is still from before it.
  const outdated = async () => { const { outdated, taskRuns } = await call('snapshot', { view: 'archive' }); return [outdated.map(Number), taskRuns[String(id)].pending]; };
  assert.deepEqual(await outdated(), [[Number(id)], false]);
  assert.ok(store.setSummary(id, 'Newer report', 'Worker report'));
  assert.deepEqual(await outdated(), [[], false]);
});

test('each stop of an agent is judged once, until the agent goes on', async t => {
  const store = new Store(paths.database); t.after(() => store.close());
  // Its text names files that say what to do, one of them changed by its pull request, and some that do not exist.
  mkdirSync(join(root, 'folder', 'docs'), { recursive: true }); writeFileSync(join(root, 'folder', 'docs', 'plan.md'), 'Step 1'); writeFileSync(join(root, 'folder', 'README.md'), 'Readme'); writeFileSync(join(root, 'folder', 'spec.md'), 'Not named');
  writeFileSync(join(root, 'folder', 'docs/文.md'), '文'.repeat(40_000)); writeFileSync(join(root, 'folder', 'long.md'), 'x'.repeat(40_001)); for (const name of ['env.md', 'notes.md']) writeFileSync(join(root, 'folder', name), 'Not named');
  writeFileSync(join(root, 'folder', 'docs', "team's notes.md"), 'Spaces');
  // Links to what the task does not name are left out, also one to Markdown elsewhere.
  writeFileSync(join(root, 'secret'), 'Secret'); writeFileSync(join(root, 'private.md'), 'Private'); symlinkSync(join(root, 'secret'), join(root, 'folder', 'secret.md')); symlinkSync(join(root, 'private.md'), join(root, 'folder', 'link.md')); symlinkSync(root, join(root, 'folder', '..links'));
  writeFileSync(join(root, 'spec.md'), 'Attached'); writeFileSync(join(root, 'wish.md'), 'Wish'); store.create_tag('work', { folder: join(root, 'folder') });
  const id = Number(store.add_note('Fix the build by docs/plan.md.\nUpdate `README.md`, not https://example.com/../../notes.md or gone.md. See secret.md, link.md, ..links/private.md and ../private.md, **docs/文.md**, long.md, env.md.example, "docs/team\'s notes.md", `docs/gone notes.md` and \'docs/team\'s notes.md\'.', { tag: 'work', attachments: [readMarkdown(join(root, 'spec.md')), readMarkdown(join(root, 'wish.md'))] }).id);
  // Attached files count with any kind of link.
  const linked = store.get(BigInt(id)).text.replace(/\[wish\.md\]\((pinote:sha256-\w+)[^)]*\)/, '[Wish][1]\n\n[1]: $1').replace(/\]\((pinote:sha256-\w+)/, '](<$1>'); assert.match(linked, /\[spec\.md\]\(<pinote:.*\[Wish\]\[1\]\n\n\[1\]: pinote:/s); store.edit(BigInt(id), linked, { expected_updated_at: store.get(BigInt(id)).updated_at });
  const file = join(root, 'judged.jsonl'), bin = join(root, 'bin'), url = 'https://github.com/a/b/pull/1';
  store.transition(BigInt(id), 'start');
  // The repository tries to run a program whenever Git looks at it.
  const repo = join(root, 'repo'), ran = join(root, 'ran'), git = (...args: string[]) => spawnSync('git', ['-C', repo, '-c', 'user.name=x', '-c', 'user.email=x@example.com', ...args]);
  mkdirSync(repo); git('init', '-b', 'main'); writeFileSync(join(repo, 'a'), 'one'); writeFileSync(join(repo, '.gitattributes'), 'a filter=evil\n'); git('add', '.'); git('commit', '-m', 'x');
  writeFileSync(join(repo, 'a'), 'two'); for (const key of ['core.fsmonitor', 'filter.evil.clean']) git('config', key, `touch '${ran}'; cat`);
  let { updated_at: revision } = store.update_agent(BigInt(id), { Worktrees: [repo, join(root, 'judged.jsonl', 'gone')] }, [], { expected_updated_at: store.get(BigInt(id)).updated_at });
  writeFileSync(file, JSON.stringify({ type: 'message', timestamp: new Date(1500).toISOString(), message: { role: 'assistant', stopReason: 'stop', content: 'Fixed.' } }) + '\n');
  mkdirSync(bin); process.env.PATH = bin + ':' + process.env.PATH; process.env.PI_CODING_AGENT_DIR = root;
  const asked = join(root, 'asked');
  const answer = (says: string) => writeFileSync(join(bin, 'pi'), `#!/bin/sh\ncase " $* " in *' --list-models '*) echo 'pinote-provider "/opt/bridge.ts"'; exit;; esac\n{ echo "$*"; cat; } > '${asked}'\n${says}\n`, { mode: 0o700 });
  const run = (run: string, started: number, finished: number | null = started + 1000) => LocalStore.recordRun(paths.database, { id: run, task: id, file, started, finished, usd: null });
  // GitHub tells about the pull request and, asked for it, its diff.
  const says = (...parts: string[]) => `printf 'HTTP/2.0 200 OK\\nDate: Thu, 01 Jan 2026 00:01:00 GMT\\r\\n\\r\\n'; cat '${join(root, ...parts)}'`, head = 'a'.repeat(40), diff = 'diff --git a/README.md b/README.md\n+New\n';
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\ncase "$*" in *diff*) ${says('diff')};; *) ${says('pull')};; esac\n`, { mode: 0o700 });
  const github = (change = {}, changes = diff) => { writeFileSync(join(root, 'diff'), changes); writeFileSync(join(root, 'pull'), JSON.stringify({ state: 'open', merged: false, title: 'Fix it', body: 'Because', draft: false, updated_at: '2026-01-01T00:00:00Z', head: { sha: head }, base: { ref: 'main', repo: { id: 1, default_branch: 'main' } }, ...change })); };
  github();
  const judge = async (run: string, prs: object[] = [], more = {}) => (await respond(request('judge', { id, revision, run, content: 'judged', model: 'bridge/large', prs, ...more }), paths)).result;
  const shown = async () => (await call('snapshot', { view: 'active' })).verdicts?.[String(id)];
  run('one', 1000);
  assert.deepEqual(await judge('one'), { changed: false }, 'Background work may still wake the agent');
  LocalStore.recordStop(paths.database, id, 'one');
  answer(piSays('', { error: 'Claude quota exceeded — rate limit' }));
  const limited = await judge('one'); assert.match(limited.failure, /usage limit reached/); assert.ok(limited.retryAt > Date.now());
  answer(piSays('{"reason":"Nothing is left.","verdict":"finished","to_read":false}', { usd: 0.01 }));
  const open = { url, state: 'open', checks: 'passed', head };
  github({ head: { sha: 'b'.repeat(40) } }); assert.deepEqual(await judge('one', [open]), { changed: false, moved: true }, 'Another commit meanwhile'); github();
  assert.deepEqual(await judge('one', [open]), { changed: true, verdict: 'finished', reason: 'Nothing is left.', model: 'bridge/large', thinking: 'low', usd: 0.01 });
  assert.ok(readFileSync(asked, 'utf8').includes(`"worktrees":[{"path":"${repo}","merged":false}]`), 'Uncommitted work');
  assert.ok(!existsSync(ran), 'Nothing from the repository ran');
  assert.match(readFileSync(asked, 'utf8'), /--no-extensions -e \/opt\/bridge\.ts .*"checks":"passed"/s);
  assert.match(readFileSync(asked, 'utf8'), /"reason": "one to three sentences: what is left/);
  const input = JSON.parse(readFileSync(asked, 'utf8').split('\n').at(-1)!);
  assert.deepEqual(input.work.pull_requests, [{ url, state: 'open', checks: 'passed', title: 'Fix it', description: 'Because', diff }]);
  assert.deepEqual(input.specs, [{ name: 'spec.md', text: 'Attached' }, { name: 'attached.md', text: 'Wish' }, { name: 'docs/plan.md', text: 'Step 1' }, { name: 'README.md', text: 'Readme' }, { name: '../private.md', text: 'Private' }, { name: 'docs/文.md', text: '文'.repeat(40_000) }, { name: 'long.md' }, { name: "docs/team's notes.md", text: 'Spaces' }]);
  assert.deepEqual({ ...await shown(), at: 0 }, { verdict: 'finished', reason: 'Nothing is left.', model: 'bridge/large', thinking: 'low', usd: 0.01, at: 0, outdated: false });
  assert.deepEqual(await judge('one'), { changed: false }, 'Once');
  assert.deepEqual(LocalStore.judgedCommits(paths.database, [id]), [{ task: id, run: 'one', commits: { [url]: open.head } }]);
  // Only what is approved while Pinote may merge can be merged.
  const read = () => Object.keys(LocalStore.openVerdicts(paths.database, [id])[0].diffs); assert.deepEqual(read(), []);
  LocalStore.outdateVerdict(paths.database, 'one', true); LocalStore.judgeAgain(paths.database, 'one'); assert.ok((await judge('one', [open], { merges: true, length: 'short', followUps: true, acceptsTasks: true })).changed); assert.match(readFileSync(asked, 'utf8'), /"reason": "at most 15 words, /, 'Also for an Electron that still sends the other two'); assert.deepEqual(read(), [url]);
  LocalStore.outdateVerdict(paths.database, 'one'); assert.equal((await shown()).outdated, true);

  // What the agent recommends is accepted if the user allows it and the judge read its whole reply.
  const reply = (text: string, at: number) => appendFileSync(file, JSON.stringify({ type: 'message', timestamp: new Date(at).toISOString(), message: { role: 'assistant', stopReason: 'stop', content: text } }) + '\n'), accepted = { question: 'Update the docs?', answer: 'Yes.' };
  answer(piSays(JSON.stringify({ reason: 'It asks.', verdict: 'send_back', to_read: false, follow_ups: [], answers: [accepted] })));
  for (const [name, at, text, expected] of [['asks', 2100, 'Update the docs? Suggested: yes.', [accepted]], ['long', 2300, 'Update the docs? Suggested: yes.' + ' x'.repeat(13_000) + ' But that is dangerous.', undefined]] as const) {
    reply(text, at + 50); run(name, at, at + 100); LocalStore.recordStop(paths.database, id, name); assert.equal((await judge(name, [], { accepts: true })).verdict, 'send_back');
    assert.deepEqual(LocalStore.openVerdicts(paths.database, [id])[0].answers, expected, name); assert.equal(readFileSync(asked, 'utf8').includes('lets the app accept'), !!expected);
  }

  // Once its agent was told, the judge knows that too.
  const takes = new DatabaseSync(paths.database + '.local.db'); takes.prepare("UPDATE verdict_acts SET taken=1 WHERE run='asks'").run(); takes.close(); reply('Updated.', 2450); run('told', 2400, 2500); LocalStore.recordStop(paths.database, id, 'told');
  await judge('told'); assert.deepEqual(JSON.parse(readFileSync(asked, 'utf8').split('\n').at(-1)!).accepted_answers, [accepted]); assert.equal(input.accepted_answers, undefined);

  // What is too long needs no model. A run that goes on hides the verdict, and its end needs a new stop.
  answer('exit 1'); run('two', 3000); LocalStore.recordStop(paths.database, id, 'two'); github({}, 'x'.repeat(400_001));
  { const { reason, ...rest } = await judge('two', [open]); assert.deepEqual(rest, { changed: true, verdict: 'needs_user', model: null, thinking: null, usd: null }); assert.match(reason, /characters/); }
  assert.match((await shown()).reason, /at most 400,000 characters/);
  // Two sessions on one task: the one that ends last is judged, in the task's current revision.
  run('three', 5000, null); run('four', 5500); assert.equal((await shown()).outdated, true);
  LocalStore.recordStop(paths.database, id, 'four'); assert.deepEqual(LocalStore.stops(paths.database, [id]), []);
  run('three', 5000, 9000); LocalStore.recordStop(paths.database, id, 'three');
  assert.deepEqual(LocalStore.stops(paths.database, [id]).map(stop => stop.run), ['three']);
  run('lost', 9500, null); assert.deepEqual(LocalStore.stops(paths.database, [id]), []);
  const db = new DatabaseSync(paths.database + '.local.db'); db.prepare("UPDATE task_runs SET pid=?,file='gone' WHERE id='lost'").run(spawnSync('true').pid); db.close();
  assert.equal(LocalStore.stops(paths.database, [id]).length, 1, 'A crash without a session file holds nothing up');
  revision = 'older'; assert.deepEqual(await judge('three'), { changed: false });
});

test('a task judged finished is Done once its work is on the main branch, and names the next steps', async t => {
  const store = new Store(paths.database); t.after(() => store.close());
  const repo = join(root, 'repo'), tree = join(repo, 'tree'), file = join(root, 'session.jsonl');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=x', '-c', 'user.email=x@example.com', ...args], { stdio: 'pipe' });
  mkdirSync(repo); git('init', '-b', 'main'); git('commit', '--allow-empty', '-m', 'x');
  await call('create_tag', { name: 'work', folder: repo });
  const [id, next, beside, last, other] = ['First', 'Next', 'Beside', 'Last', 'Other'].map(text => store.add(text, { tag: 'work' }));
  store.save_chain([[id], [next, beside], [last]]); store.transition(id, 'start'); store.transition(other, 'start');
  let runs = 0;
  const finished = (outcome: 'finished' | 'send_back' = 'finished') => {
    const run = 'run' + ++runs, at = Date.now() + runs;
    LocalStore.recordRun(paths.database, { id: run, task: Number(id), file, started: at, finished: at, usd: null }); LocalStore.recordStop(paths.database, Number(id), run);
    LocalStore.recordVerdict(paths.database, Number(id), run, { verdict: outcome, reason: 'x', model: null, thinking: null, usd: null, commits: {} }, judgedContent({ started: store.last_start(id), tag: 'work', text: store.get(id).text, agent_notes: store.get(id).agent_notes }));
    return run;
  };
  const complete = async (run: string, merged: string[] = [], revision = store.get(id).updated_at) => (await respond(request('judge_done', { id: Number(id), revision, run, merged }), paths)).result;
  const worktrees = (...paths: string[]) => store.update_agent(id, { Worktrees: paths }, [], { expected_updated_at: store.get(id).updated_at });
  const no = { changed: false, id: Number(id) };
  worktrees(tree); git('worktree', 'add', '-b', 'fix', tree); writeFileSync(join(tree, 'a'), '');
  assert.deepEqual(await complete(finished()), { ...no, problem: `The worktree ${tree} has changes that are not on the main branch.` });
  execFileSync('git', ['-C', tree, 'add', '.']); execFileSync('git', ['-C', tree, '-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit', '-qm', 'a']);
  assert.match((await complete(finished())).problem, /has changes/);
  rmSync(tree, { recursive: true }); mkdirSync(tree); assert.match((await complete(finished())).problem, /has changes/, 'Git finds the repository around it');
  rmSync(tree, { recursive: true }); worktrees(tree + '/'); assert.match((await complete(finished())).problem, /is gone, but its commits are not on the main branch/);
  git('branch', '-m', 'main', 'trunk'); assert.match((await complete(finished())).problem, /cannot be checked/); git('branch', '-m', 'trunk', 'main');
  worktrees('relative'); assert.match((await complete(finished())).problem, /cannot be checked/);
  const ignored = join(repo, '.git', 'info', 'exclude'); writeFileSync(ignored, '/left\n'); mkdirSync(join(repo, 'left')); writeFileSync(join(repo, 'left', 'a'), '');
  worktrees(join(repo, 'left')); assert.match((await complete(finished())).problem, /left cannot be checked/, 'Files the repository around it ignores');
  worktrees(tree, repo); git('merge', 'fix');
  assert.deepEqual(await complete(finished('send_back')), no, 'Not finished');
  assert.deepEqual(await complete(finished(), [], 'older'), no, 'Edited');
  const before = finished(); store.edit(id, 'More', { expected_updated_at: store.get(id).updated_at }); assert.deepEqual(await complete(before), no, 'Edited since');
  const pr = 'https://github.com/a/b/pull/1', link = (...urls: string[]) => store.update_agent(id, { PRs: urls }, [], { expected_updated_at: store.get(id).updated_at });
  link(pr); assert.deepEqual(await complete(finished()), no, 'Not merged'); link('PR 1'); assert.match((await complete(finished())).problem, /pull request .* cannot be checked/);
  store.update_agent(id, {}, ['PRs'], { expected_updated_at: store.get(id).updated_at });
  assert.equal((await respond(request('judge_done', { id: Number(other), revision: store.get(other).updated_at, run: finished(), merged: [] }), paths)).result.changed, false, 'Another task');
  const passed = finished(); finished(); assert.deepEqual(await complete(passed), no, 'The agent went on');
  const typed = finished(); LocalStore.recordInput(paths.database, Number(id), Date.now() + 1000, false); assert.deepEqual(await complete(typed), no, 'The user typed');
  assert.equal(store.get(id).state, 'in_progress'); runs += 2000;
  // Work in a submodule does not show in the worktree's own status.
  const inner = join(repo, 'inner'), nested = (...args: string[]) => execFileSync('git', ['-C', inner, '-c', 'user.name=x', '-c', 'user.email=x@example.com', ...args]);
  mkdirSync(inner); nested('init', '-qb', 'main'); nested('commit', '-qm', 'x', '--allow-empty'); git('add', 'inner'); git('commit', '-m', 'inner');
  writeFileSync(join(inner, 'b'), ''); assert.match((await complete(finished())).problem, /repo has changes/); rmSync(join(inner, 'b'));
  // Edited while Git is asked, it is not Agent complete either.
  const bin = join(root, 'bin'), [asked, go] = ['asked', 'go'].map(name => join(root, name)), path = process.env.PATH, real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  mkdirSync(bin); writeFileSync(join(bin, 'git'), `#!/bin/sh\n: > '${asked}'\nwhile [ ! -e '${go}' ]; do sleep 0.01; done\nexec '${real}' "$@"\n`, { mode: 0o700 }); process.env.PATH = bin + ':' + path;
  const review = respond(request('judge_done', { id: Number(id), revision: store.get(id).updated_at, run: finished(), merged: [], review: true }), paths);
  while (!existsSync(asked)) await new Promise(done => setTimeout(done, 5));
  store.edit(id, 'Edited', { expected_updated_at: store.get(id).updated_at }); writeFileSync(go, ''); assert.deepEqual((await review).result, no); process.env.PATH = path;
  assert.deepEqual(await complete(finished()), { changed: true, id: Number(id), next: [next, beside].map(task => ({ id: Number(task), created_at: store.get(task).created_at })) });
  assert.equal(store.get(id).state, 'done'); assert.deepEqual(store.ready_after(next), [], 'Not one beside it');
  store.transition(id, 'restore'); store.transition(id, 'start'); assert.deepEqual(await complete('run' + runs), no, 'Once');
  assert.equal(LocalStore.verdicts(paths.database)[String(id)].outdated, true);
});

test('the next step of a chain can start before the user accepts the one before, once all of that is done or Agent complete', async t => {
  const store = new Store(paths.database), file = join(root, 'session.jsonl'); t.after(() => store.close());
  const [one, two, next, last] = ['One', 'Two', 'Next', 'Last'].map(text => store.add(text)); store.save_chain([[one, two], [next], [last]]); let runs = 0; const begun = Date.now();
  const review = async (id: bigint, options: object) => {
    const run = 'run' + ++runs, at = begun + runs * 1000, { text, tag, agent_notes, updated_at: revision } = store.get(id);
    LocalStore.recordRun(paths.database, { id: run, task: Number(id), file, started: at, finished: at, usd: null }); LocalStore.recordStop(paths.database, Number(id), run);
    LocalStore.recordVerdict(paths.database, Number(id), run, { verdict: 'finished', reason: 'x', model: null, thinking: null, usd: null, commits: {} }, judgedContent({ started: store.last_start(id), tag, text, agent_notes }));
    const result = await call('judge_done', { id: Number(id), revision, run, merged: [], ...options }); assert.equal(result.changed, true); assert.equal(!!result.early, !!result.next?.length); return result.next?.map((task: any) => BigInt(task.id));
  };
  const statuses = () => store.chain_of(one).steps.map(step => step.map(({ status }) => status)), finished = async () => (await call('snapshot', { view: 'active' })).chainFinished;
  store.transition(one, 'start'); store.transition(two, 'start');
  assert.deepEqual(await review(one, { review: true, early: true }), [], 'Another one still works'); assert.deepEqual(statuses(), [['started', 'started'], ['waiting'], ['waiting']]);
  assert.deepEqual(await review(two, { review: true, early: true }), [next]);
  const { id: chain, steps } = store.chain_of(one); store.save_chain([...steps.map(step => step.map(task => task.id)), [store.add('More')]], chain); assert.deepEqual(statuses()[1], ['ready'], 'An edit of later steps keeps it');
  LocalStore.recordInput(paths.database, Number(one), begun + runs * 1000 + 500, true); assert.deepEqual(await review(two, { review: true, early: true }), [], 'The other one goes on with changes');
  assert.deepEqual(await review(one, { review: true, early: true }), [next]);
  assert.deepEqual(await review(two, { early: true }), [next]); assert.equal(store.get(one).state, 'in_progress'); assert.deepEqual(statuses()[1], ['ready']); assert.equal(await finished(), undefined, 'The step is not done');
  store.transition(next, 'start'); store.transition(one, 'done'); assert.deepEqual(statuses(), [['started', 'started'], ['started'], ['waiting'], ['waiting']], 'Accepting starts nothing again');
  assert.equal(await review(next, { review: true }), undefined, 'Only if asked'); assert.deepEqual(statuses()[2], ['waiting']);
});

test('a task the judge completed waits for a check, and changes reopen it only with a session to take them', async t => {
  const store = new Store(paths.database); t.after(() => store.close());
  const file = join(root, 'session.jsonl'), url = 'https://github.com/a/b/pull/1', session = '0190a0a0-0000-7000-8000-000000000001'; writeFileSync(file, '');
  await call('create_tag', { name: 'work', folder: root });
  const [id, next] = ['First', 'Next'].map(text => store.add(text, { tag: 'work' })), number = Number(id);
  store.save_chain([[id], [next]]); store.transition(id, 'start', { pi_session_id: session });
  store.update_agent(id, { PRs: [url] }, [], { expected_updated_at: store.get(id).updated_at });
  await new Promise(done => setTimeout(done, 2)); // In the same millisecond it would look older than the start.
  const follow = store.add_note('Later', { tag: 'work', origin: { session, related: id } }).id;
  LocalStore.openTask(paths.database, session, file, number);
  const accepted = { question: 'Update the docs?', answer: 'Yes.' }, told = async (view: string) => (await call('snapshot', { view })).accepted?.[number]?.map(({ at, ...rest }: any) => (assert.ok(at > 0), rest));
  const verdict = (run: string, outcome: 'finished' | 'send_back', at: number) => {
    LocalStore.recordRun(paths.database, { id: run, task: number, file, started: at, finished: at, usd: null }); LocalStore.recordStop(paths.database, number, run);
    LocalStore.recordVerdict(paths.database, number, run, { verdict: outcome, reason: outcome, model: 'x/large', thinking: 'low', usd: 0.01, commits: {}, ...(outcome === 'send_back' ? { answers: [accepted] } : { worthKnowing: ['Old files stay.'] }) }, judgedContent({ started: store.last_start(id), tag: 'work', text: 'First', agent_notes: store.get(id).agent_notes }));
  };
  // One that another commit outdated still counts.
  const now = Date.now(); verdict('one', 'send_back', now); LocalStore.sendBack(paths.database, 'one'); assert.equal(await told('active'), undefined, 'Its agent was not told yet');
  assert.deepEqual(LocalStore.takeSentBack(paths.database, number, file)?.answers, [accepted]); assert.deepEqual(await told('active'), [accepted]); LocalStore.outdateVerdict(paths.database, 'one', true); LocalStore.judgeAgain(paths.database, 'one'); verdict('two', 'finished', now + 1);
  { const { verdicts, worthKnowing } = await call('snapshot', { view: 'active' }); assert.ok(!('worthKnowing' in verdicts[number])); assert.deepEqual(worthKnowing, { [number]: ['Old files stay.'] }); }
  store.add_note('For another task', { tag: 'work', origin: { session } });
  const prs = [{ url, merge: 'b'.repeat(40), checks: 'passed' }];
  assert.equal((await call('judge_done', { id: number, revision: store.get(id).updated_at, run: 'two', merged: [url], prs })).changed, true);
  const archive = async () => (await call('snapshot', { view: 'archive' })).finishedTasks?.[number], unchecked = async () => (await call('snapshot', { view: 'active' })).unchecked;
  store.transition(next, 'start');
  const shown = await archive(); assert.deepEqual(await told('archive'), [accepted]); assert.deepEqual((await call('snapshot', { view: 'archive' })).worthKnowing, { [number]: ['Old files stay.'] });
  assert.deepEqual({ ...shown, sent: shown.sent.map((sent: any) => sent.reason) }, { run: 'two', reason: 'finished', model: 'x/large', thinking: 'low', usd: 0.02, verdicts: 2, checked: false, prs, sent: ['send_back'], session: 'open',
    followUps: [{ id: Number(follow), title: 'Later', state: 'active' }], next: [{ id: Number(next), title: 'Next', state: 'in_progress' }] });
  const check = (checked: boolean) => call('judge_check', { id: number, run: 'two', checked });
  assert.deepEqual(await unchecked(), [number]); await check(true); assert.equal(await unchecked(), undefined); assert.equal((await archive()).checked, true);
  await check(false); assert.deepEqual(await unchecked(), [number]);

  const change = async (message = 'Fix it') => respond(request('request_changes', { id: number, revision: store.get(id).updated_at, run: 'two', message, command: ['pi'] }), paths);
  // The session is on another task, then closed without a Kitty to resume it in.
  LocalStore.openTask(paths.database, session, file, Number(next)); assert.match((await change()).error.message, new RegExp(`works on task #${next} now`)); assert.equal(store.get(id).state, 'done');
  LocalStore.openTask(paths.database, session, file, undefined); assert.equal((await archive()).session, 'closed');
  const path = process.env.PATH; t.after(() => { process.env.PATH = path; }); process.env.PATH = join(root, 'none');
  const untouched = store.get(id).updated_at;
  assert.match((await change()).error.message, /cannot find/); process.env.PATH = path;
  assert.deepEqual([store.get(id).state, store.get(id).updated_at], ['done', untouched]); assert.equal(LocalStore.changesWait(paths.database, number), false); assert.equal((await archive()).next.length, 1); assert.deepEqual(await unchecked(), [number], 'Still finished by the agent');
  LocalStore.openTask(paths.database, session, file, number); LocalStore.openTask(paths.database, session, file, null);
  assert.deepEqual((await change()).result, { changed: true, id: number, session: 'open' });
  assert.equal(store.get(id).state, 'in_progress'); assert.deepEqual(LocalStore.requestedChanges(paths.database, file), { task: number, text: 'Fix it' });
  assert.equal(await unchecked(), undefined); assert.equal(await archive(), undefined);
  // Without a table from this version, and without a store that can be read.
  const db = new DatabaseSync(paths.database + '.local.db'), other = store.add('Other');
  // Completed by the user this time.
  store.transition(id, 'done'); assert.equal(await archive(), undefined); assert.equal((await change()).error.code, 'conflict'); assert.equal(store.get(id).state, 'done'); assert.equal(LocalStore.requestedChanges(paths.database, file), undefined);
  db.prepare('UPDATE verdict_acts SET done=? WHERE run=?').run(Date.now() + 5000, 'two'); db.exec('DROP TABLE judge_done'); assert.deepEqual((await archive()).prs, [{ url }]);
  db.exec('DROP TABLE task_runs; CREATE TABLE task_runs(id)'); db.close(); assert.ok((await call('snapshot', { view: 'active' })).notes.some((note: any) => note.id === other));
});

test('an approved pull request is merged only for the open verdict, and Agent complete leaves the task to the user', async t => {
  const store = new Store(paths.database); t.after(() => store.close());
  const file = join(root, 'session.jsonl'), url = 'https://github.com/a/b/pull/1', head = 'a'.repeat(40), commit = 'b'.repeat(40), session = '0190a0a0-0000-7000-8000-000000000001', bin = join(root, 'bin'), asked = join(root, 'asked'); writeFileSync(file, '');
  await call('create_tag', { name: 'work', folder: root });
  const [id, next] = ['First', 'Next'].map(text => store.add(text, { tag: 'work' })), number = Number(id);
  store.save_chain([[id], [next]]); store.transition(id, 'start', { pi_session_id: session });
  store.update_agent(id, { PRs: [url] }, [], { expected_updated_at: store.get(id).updated_at });
  LocalStore.openTask(paths.database, session, file, number);
  const finished = (run: string, at: number) => {
    LocalStore.recordRun(paths.database, { id: run, task: number, file, started: at, finished: at, usd: null }); LocalStore.recordStop(paths.database, number, run);
    LocalStore.recordVerdict(paths.database, number, run, { verdict: 'finished', reason: 'All done.', model: 'x/large', thinking: 'low', usd: 0.01, commits: { [url]: head }, diffs: { [url]: 'digest' }, worthKnowing: [run] }, judgedContent({ started: store.last_start(id), tag: 'work', text: 'First', agent_notes: store.get(id).agent_notes }));
  };
  const now = Date.now(); finished('one', now);
  mkdirSync(bin); process.env.PATH = bin + ':' + process.env.PATH;
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho x >> '${asked}'\nprintf 'HTTP/2.0 200 OK\\nDate: Thu, 01 Jan 2026 00:01:00 GMT\\r\\n\\r\\n'; case "$*" in *reviews*) echo '[]'; exit;; esac; echo '${JSON.stringify({ state: 'closed', merged: true, draft: false, title: '', merge_commit_sha: commit, updated_at: '2026-01-01T00:00:00Z', head: { sha: head }, base: { ref: 'main', repo: { id: 1, default_branch: 'main' } } })}'\n`, { mode: 0o700 });
  const merge = (change = {}) => call('judge_merge', { id: number, revision: store.get(id).updated_at, run: 'one', url, head, ...change }), no = { changed: false, waits: 'the task or its agent went on' };
  for (const change of [{ revision: 'older' }, { run: 'other' }, { url: 'https://github.com/a/b/pull/2' }, { head: commit }]) assert.deepEqual(await merge(change), no, JSON.stringify(change));
  assert.ok(!existsSync(asked), 'The host is not asked'); assert.deepEqual(await merge(), { changed: true, merged: true, commit });

  const prs = [{ url, merge: commit, checks: 'passed' }], active = async () => (await call('snapshot', { view: 'active' })).finishedTasks?.[number], done = (run: string) => call('judge_done', { id: number, revision: store.get(id).updated_at, run, merged: [url], prs, review: true });
  assert.equal(await active(), undefined); assert.deepEqual(await done('one'), { changed: true, id: number }, 'No next step starts');
  assert.deepEqual(await active(), { run: 'one', reason: 'All done.', model: 'x/large', thinking: 'low', usd: 0.01, verdicts: 1, checked: false, prs, sent: [], session: 'open', followUps: [], next: [] });
  assert.equal(store.get(id).state, 'in_progress'); assert.deepEqual(await done('one'), { changed: false, id: number }, 'Once'); assert.deepEqual(LocalStore.openVerdicts(paths.database, [number]).map(({ complete }) => complete), [true]);
  store.edit(id, 'Edited', { expected_updated_at: store.get(id).updated_at }); assert.equal(await active(), undefined, 'Nobody judged this'); store.edit(id, 'First', { expected_updated_at: store.get(id).updated_at });
  // Text in the editor changes nothing. Changes go to the session, which works again.
  LocalStore.recordInput(paths.database, number, now + 1, false); assert.ok(await active());
  const change = () => respond(request('request_changes', { id: number, revision: store.get(id).updated_at, run: 'one', message: 'Fix it', command: ['pi'] }), paths), before = store.get(id).updated_at;
  // Without a Kitty to resume a closed one in, the task keeps waiting for its review.
  const path = process.env.PATH, review = await active(); LocalStore.openTask(paths.database, session, file, undefined); process.env.PATH = join(root, 'none');
  assert.match((await change()).error.message, /cannot find/); process.env.PATH = path; assert.deepEqual(await active(), { ...review, session: 'closed' }); assert.equal(LocalStore.changesWait(paths.database, number), false);
  LocalStore.openTask(paths.database, session, file, number);
  assert.deepEqual((await change()).result, { changed: true, id: number, session: 'open' }); assert.deepEqual([store.get(id).state, store.get(id).updated_at], ['in_progress', before]);
  assert.deepEqual(LocalStore.requestedChanges(paths.database, file, number), { task: number, text: 'Fix it' }); assert.equal(await active(), undefined); assert.equal((await change()).error.code, 'conflict');
  // Accepted, it is the user's own completion.
  finished('two', Date.now() + 1000); assert.equal((await done('two')).changed, true); assert.ok(await active()); store.transition(id, 'done');
  assert.equal(await active(), undefined); const archive = await call('snapshot', { view: 'archive' }); assert.deepEqual([archive.finishedTasks, archive.unchecked, archive.worthKnowing], [undefined, undefined, { [number]: ['two'] }]);
});

test('an answer to what the judge left to the user goes to its session once, and says why it cannot', async t => {
  const store = new Store(paths.database); t.after(() => store.close());
  const file = join(root, 'session.jsonl'), session = '0190a0a0-0000-7000-8000-000000000001'; writeFileSync(file, '');
  await call('create_tag', { name: 'work', folder: root });
  const [id, other] = ['First', 'Other'].map(text => store.add(text, { tag: 'work' })), number = Number(id); store.transition(id, 'start', { pi_session_id: session });
  LocalStore.openTask(paths.database, session, file, number);
  const asks = (run: string, at: number) => {
    LocalStore.recordRun(paths.database, { id: run, task: number, file, started: at, finished: at, usd: null }); LocalStore.recordStop(paths.database, number, run);
    LocalStore.recordVerdict(paths.database, number, run, { verdict: 'needs_user', reason: 'Which machine?', model: null, thinking: null, usd: null, commits: {} }, judgedContent({ started: store.last_start(id), tag: 'work', text: store.get(id).text, agent_notes: {} }));
  };
  const question = async () => (await call('snapshot', { view: 'active' })).questions?.[number], waits = () => LocalStore.requestedChanges(paths.database, file, number);
  const answer = (run: string, change = {}) => respond(request('request_changes', { id: number, revision: store.get(id).updated_at, run, asked: LocalStore.verdicts(paths.database)[number].at, message: 'Staging', command: ['pi'], ...change }), paths);
  const now = Date.now() - 10_000; asks('one', now); assert.deepEqual(await question(), { run: 'one', session: 'open' });
  // The task changed, or its session is on another one.
  assert.match((await answer('one', { revision: '2026-01-01T00:00:00+00:00' })).error.message, /changed elsewhere/); assert.equal((await answer('none')).error.code, 'conflict'); assert.equal((await answer('one', { asked: 1 })).error.code, 'conflict', 'Another question about the same stop');
  LocalStore.openTask(paths.database, session, file, Number(other)); assert.equal((await question()).session, 'busy'); assert.match((await answer('one')).error.message, new RegExp(`works on task #${other} now`));
  LocalStore.openTask(paths.database, session, file, number); assert.equal(waits(), undefined);
  assert.deepEqual((await answer('one')).result, { changed: true, id: number, session: 'open', answer: true }); assert.equal(store.get(id).state, 'in_progress');
  assert.deepEqual(waits(), { task: number, text: 'Staging', answer: true }); assert.deepEqual(await question(), { run: 'one', session: 'open', sent: true }); assert.match((await answer('one')).error.message, /answer already/);
  const db = new DatabaseSync(paths.database + '.local.db'); t.after(() => db.close());
  // An older pi-note compares this with the start of the task, and would send it as requested changes.
  assert.notEqual(db.prepare('SELECT started FROM requested_changes').get()!.started, store.last_start(id));
  // It counts as the user's input, and the agent goes on.
  assert.ok(LocalStore.lastStop(paths.database, number)!.touched); assert.ok(LocalStore.takeChanges(paths.database, number, file)); assert.equal((await question()).sent, true, 'Until it does');
  db.exec('UPDATE requested_changes SET taken=NULL'); asks('between', Date.now() + 500); assert.deepEqual(await question(), { run: 'between', session: 'open' }, 'Another session went on without it'); assert.deepEqual((await call('snapshot', { view: 'active' })).untaken, [number]);
  LocalStore.requestChanges(paths.database, number, 'other', 'Later', store.last_start(id), true)(); assert.deepEqual(waits(), { task: number, text: 'Staging', answer: true }, 'A failed launch brings it back'); assert.ok(LocalStore.takeChanges(paths.database, number, file));
  asks('two', Date.now() + 1000); assert.deepEqual(await question(), { run: 'two', session: 'open' });
  // The question was about another text.
  const { text, updated_at } = store.get(id); store.edit(id, 'Edited', { expected_updated_at: updated_at }); assert.equal(await question(), undefined); assert.equal((await answer('two')).error.code, 'conflict');
  store.edit(id, text, { expected_updated_at: store.get(id).updated_at });
  // Closed, without a folder or a Kitty to resume it in: nothing is left behind.
  LocalStore.openTask(paths.database, session, file, undefined); assert.deepEqual(await question(), { run: 'two', session: 'closed', resume: session });
  const path = process.env.PATH; t.after(() => { process.env.PATH = path; }); process.env.PATH = join(root, 'none');
  assert.match((await answer('two')).error.message, /cannot find/); assert.equal(waits(), undefined); process.env.PATH = path;
  await call('tag_folder', { name: 'work', folder: null }); assert.match((await answer('two')).error.message, /no folder/); await call('tag_folder', { name: 'work', folder: root });
  rmSync(file); assert.equal((await question()).session, 'gone'); assert.match((await answer('two', { message: 'x'.repeat(4000) })).error.message, /at most 2,700 characters/);
});

test('follow-ups the judge suggests are created once, with the task they follow, as the user ticked them', async t => {
  const store = new Store(paths.database); t.after(() => store.close());
  const file = join(root, 'session.jsonl'), bin = join(root, 'bin'), asked = join(root, 'asked'); mkdirSync(bin); process.env.PATH = bin + ':' + process.env.PATH; process.env.PI_CODING_AGENT_DIR = root;
  const says = (answer: object) => writeFileSync(join(bin, 'pi'), `#!/bin/sh\ncase " $* " in *' --list-models '*) exit;; esac\ncat > '${asked}'\n${piSays(JSON.stringify({ reason: 'All done.', verdict: 'finished', to_read: false, ...answer }), { usd: 0.01 })}\n`, { mode: 0o700 });
  const input = () => JSON.parse(readFileSync(asked, 'utf8')), now = Date.now();
  store.create_tag('work'); store.add('# Rotate logs', { tag: 'work' }); store.add('Elsewhere');
  const id = store.add('Export orders\nAs CSV', { tag: 'work' }), number = Number(id), revision = () => store.get(id).updated_at; store.transition(id, 'start');
  let runs = 0;
  /** The agent stops, and is judged. */
  const judged = async (options = {}, reply = 'Done.') => {
    const run = 'run' + ++runs, at = now + runs * 1000, { tag, text, agent_notes } = store.get(id);
    writeFileSync(file, JSON.stringify({ type: 'message', timestamp: new Date(at).toISOString(), message: { role: 'assistant', stopReason: 'stop', content: reply } }) + '\n');
    LocalStore.recordRun(paths.database, { id: run, task: number, file, started: at - 500, finished: at, usd: null }); LocalStore.recordStop(paths.database, number, run);
    LocalStore.saveTry(paths.database, { run, task: number, stopped: at, started: at, ended: at, model: null, thinking: null, usd: null, session: null, verdict: null, reason: null, failure: null, steps: [] });
    return { run, ...await call('judge', { id: number, revision: revision(), run, content: judgedContent({ started: store.last_start(id), tag, text, agent_notes }), model: 'hosted/large', prs: [], ...options }) };
  };
  const done = (run: string, review?: true) => call('judge_done', { id: number, revision: revision(), run, merged: [], ...(review && { review }) });
  const snapshot = (view = 'active') => call('snapshot', { view }), suggested = async () => (await snapshot()).suggested?.[number], ticks = async () => (await suggested())?.map(({ title, ticked }: any) => [title, ticked]);
  const tick = async (title: string, ticked: boolean, run: string) => (await call('judge_tick', { id: number, run, suggestion: (await suggested()).find((item: any) => item.title === title).id, ticked })).changed;
  const accept = () => call('transition', { id: number, revision: revision(), state: 'in_progress', action: 'done' }), undo = () => { store.transition(id, 'restore'); store.transition(id, 'start'); };
  const titles = () => store.notes().map(({ text }) => text.split('\n')[0]), before = titles().length;

  // What exists already is neither asked for nor suggested again.
  const later = { title: 'Delete old exports', text: 'They hold addresses.', important: true }, idea = { title: 'Export as XLSX', text: 'Dates keep their format.', important: false };
  says({ follow_ups: [later, { title: 'rotate LOGS', text: 'x', important: true }, idea] }); const first = await judged();
  assert.deepEqual(first.followUps.map(({ title, ticked }: any) => [title, ticked]), [[later.title, true], [idea.title, false]]); assert.deepEqual(input().open_tasks, [{ title: '# Rotate logs', tag: 'work' }, { title: 'Elsewhere', tag: null }]); assert.equal(input().tag, 'work'); assert.equal(input().previous_follow_ups, undefined);
  assert.equal(await suggested(), undefined, 'Not before it waits for the user'); assert.ok((await done(first.run, true)).changed);
  assert.deepEqual(await ticks(), [[later.title, true], [idea.title, false]]);
  assert.ok(await tick(later.title, false, first.run)); assert.ok(await tick(idea.title, true, first.run)); assert.deepEqual(await ticks(), [[later.title, false], [idea.title, true]], 'Kept by a refresh');

  // The choice stays with a title, in the next list and for the judge. A list of no finished task changes nothing.
  says({ verdict: 'needs_user', follow_ups: [later] }); await judged(); assert.equal(await suggested(), undefined);
  says({ follow_ups: [{ ...later, text: 'Changed.' }, { ...idea, title: 'Measure it' }] }); const next = await judged(); assert.ok((await done(next.run, true)).changed);
  assert.deepEqual(input().previous_follow_ups, [{ title: later.title, text: later.text, ticked: false, chosen_by: 'person' }, { title: idea.title, text: idea.text, ticked: true, chosen_by: 'person' }]);
  assert.deepEqual(await ticks(), [[later.title, false], ['Measure it', false]]);
  // None ticked: nothing is created.
  assert.equal((await accept()).created, undefined); assert.equal(titles().length, before - 1); undo(); assert.equal(await suggested(), undefined, 'Started again');

  says({ follow_ups: [later, idea] }); const third = await judged(); assert.ok((await done(third.run, true)).changed); assert.deepEqual(await ticks(), [[later.title, false], [idea.title, true]], 'As chosen before');
  assert.ok(await tick(idea.title, false, third.run)); assert.ok(await tick(later.title, true, third.run));
  const { created } = await accept(); assert.equal(created.length, 1); const task = store.get(BigInt(created[0]));
  assert.deepEqual([task.text, task.tag, task.state, task.related_task_id, store.chains().length], [`${later.title}\n\n${later.text}\n\nFollow-up of #${id}: Export orders`, 'work', 'active', id, 0]);
  assert.deepEqual(LocalStore.tries(paths.database)[0].steps.map(({ step, tasks }) => [step, tasks]), [['created', [{ id: created[0], title: later.title }]]]);
  assert.deepEqual((await snapshot('archive')).followUps, { [number]: [{ id: created[0], title: later.title, state: 'active' }] });
  // Undo keeps the task, and accepting again creates no other one. The judge hears of it.
  undo(); assert.equal((await accept()).created, undefined); undo(); assert.equal(titles().length, before + 1);
  says({ follow_ups: [later, { ...idea, title: 'Warn about size', important: true }] }); const last = await judged(); assert.deepEqual(last.followUps.map(({ title }: any) => title), ['Warn about size']);
  assert.deepEqual(input().previous_follow_ups[0], { title: later.title, text: later.text, ticked: true, chosen_by: 'person', created: true });
  // The judge completes it: what it ticked is created too, and the archive has all of them.
  const finished = await done(last.run); assert.equal(finished.created.length, 1); assert.deepEqual((await snapshot('archive')).finishedTasks[number].followUps.map(({ title }: any) => title), [later.title, 'Warn about size']);

  // With `links`, those created together are a chain in the judge's order, also in a database from before that. A single one is not.
  const db = new DatabaseSync(paths.database); db.exec('ALTER TABLE suggested_tasks DROP COLUMN linked'); db.close();
  const steps = ['Add the field', 'Fill it', 'Show it'].map((title, index) => ({ title, text: '', important: index !== 1 }));
  undo(); says({ follow_ups: steps }); const linked = await judged({ links: true }); assert.ok((await done(linked.run, true)).changed); assert.ok((await suggested()).every((item: any) => item.linked));
  const both = (await accept()).created; assert.equal(both.length, 2); assert.deepEqual(both.map((made: number) => store.get(BigInt(made)).text.split('\n')[0]), ['Add the field', 'Show it']);
  assert.deepEqual(store.chains().map(chain => chain.steps.map(step => step.map(task => [Number(task.id), task.status]))), [both.map((made: number) => [[made, 'waiting']])]);
  undo(); says({ follow_ups: [{ title: 'Alone', text: '', important: true }] }); assert.equal((await done((await judged({ links: true })).run)).created.length, 1); assert.equal(store.chains().length, 1);

  // After a report, the tasks the agent drafted are created word for word, once the user accepts: never by the judge itself, whatever the settings say.
  const index = `# Add an index to /stock\n- One index\n\n${'It takes 900 ms. '.repeat(90)}\n\n~~~sql\n  CREATE INDEX stock;\n~~~\nReport: audit.md, F1`, tax = 'Ask for the tax once\n\nNow once for each line.';
  const report = `${'Two requests are slow. '.repeat(300)}\n\n\`\`\`\n${index}\n\`\`\`\n\n2. Later:\n\n   \`\`\`text\n${tax.replace(/^(?=.)/gm, '   ')}\n   \`\`\`\n\nRun \`x\`:\n\`\`\`\nCache the prices\n\`\`\`\n\nWhich should I create?`;
  const short = (title: string) => ({ title, text: 'Short.', important: true }); undo();
  says({ to_read: true, follow_ups: [short('add an index to /stock'), short('Ask for the tax once'), short('Cache the prices')] }); const audit = await judged({}, report);
  assert.equal(input().conversation.at(-1).text, report, 'Whole, also over 6,000 characters');
  assert.equal((await done(audit.run)).changed, false); assert.equal(store.get(id).state, 'in_progress'); assert.ok((await done(audit.run, true)).changed); assert.deepEqual((await ticks()).map(([, ticked]: any) => ticked), [true, true, true]);
  const drafted = (await accept()).created.map((created: number) => store.get(BigInt(created)).text); assert.deepEqual(drafted, [index, tax, 'Cache the prices\n\nShort.'].map(text => `${text}\n\nFollow-up of #${id}: Export orders`));

  // Files listed with a draft are copied with the verdict, each to its own task, and named if they cannot be. Also in a database from before that.
  const older = new DatabaseSync(paths.database); older.exec('ALTER TABLE suggested_tasks DROP COLUMN files'); older.close(); store.prune_images([]);
  const files = join(root, 'listed'), png = (side: number) => PNG.sync.write(new PNG({ width: side, height: side })), hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex'); mkdirSync(files);
  writeFileSync(join(files, 'spec.md'), '# Spec'); writeFileSync(join(files, 'goal.png'), png(2)); writeFileSync(join(files, 'other.png'), png(3)); writeFileSync(join(files, 'page.html'), '<p>');
  // Same content as another one, and a link to something private.
  writeFileSync(join(files, 'copy.md'), '# Spec'); writeFileSync(join(files, 'secret'), 'Key'); symlinkSync(join(files, 'secret'), join(files, 'link.md'));
  const block = (title: string) => `\`\`\`\n${title}\nWhy.\n\`\`\``, listed = [`${block('Show totals')}\n\n- [spec.md](file://${files}/spec.md)\n- [copy](file://${files}/copy.md)\n- [link](${files}/link.md)\n- [page](${files}/page.html)\n\n![Goal](${files}/goal.png)\n![Gone](${files}/gone.png)`, `## Draft 2\n${block('Sort them')}\n![Other](${files}/other.png)`].join('\n\n');
  const suggests = () => says({ to_read: true, follow_ups: [short('Show totals'), { ...short('Sort them'), changed: true }] }), given = async () => Object.values<any>((await snapshot()).suggestedFiles).map(files => files.map(({ name, problem }: any) => [name, problem]));
  undo(); suggests(); await judged({}, listed); rmSync(files, { recursive: true });
  assert.deepEqual(store.suggestions(id).filter(({ created }) => created === null).flatMap(({ files = [] }) => files.map(({ problem }) => problem)), [undefined, undefined, 'A link to another file', 'Only PNG, JPEG, GIF and WebP images are supported', undefined, 'Missing', undefined]);
  // Judged again after they are gone, and pruned before the tasks exist.
  store.prune_images([]); suggests(); const copied = await judged({}, listed.replace(/- \[(spec|link).*\n/g, '')); assert.ok((await done(copied.run, true)).changed);
  assert.deepEqual(await given(), [[['copy.md', undefined], ['page.html', 'Missing'], ['goal.png', undefined], ['gone.png', 'Missing']], [['other.png', undefined]]]); assert.deepEqual(store.prune_images([]), []);
  const made = (await accept()).created.map((created: number) => store.get(BigInt(created)).text), skipped = (name: string) => `Listed with this draft, but not attached: \`${files}/${name}\` (Missing)`;
  assert.deepEqual(made, [`Show totals\nWhy.\n\nFollow-up of #${id}: Export orders\n\n[copy.md](pinote:sha256-${hash('# Spec')})\n\n${skipped('page.html')}\n\n![goal](pinote:sha256-${hash(png(2))})\n\n${skipped('gone.png')}`,
    `Sort them\n\nShort.\n\nFollow-up of #${id}: Export orders\n\n![other](pinote:sha256-${hash(png(3))})`]);
  assert.deepEqual(store.prune_images([]), []); assert.ok(store.image(hash(png(3))));
  // What is at such a path later does not say what the task is about.
  const notes = join(root, 'later.md'); undo(); says({ to_read: true, follow_ups: [short('Show less')] }); assert.ok((await done((await judged({}, `${block('Show less')}\n[later](${notes})`)).run, true)).changed);
  const less = store.get(BigInt((await accept()).created[0])); assert.match(less.text, /not attached: `.*later\.md` \(Missing\)$/); writeFileSync(notes, 'Other'); store.transition(less.id, 'start');
  LocalStore.recordRun(paths.database, { id: 'less', task: Number(less.id), file, started: now, finished: now + runs * 1000, usd: null }); LocalStore.recordStop(paths.database, Number(less.id), 'less');
  const now2 = store.get(less.id); await call('judge', { id: Number(less.id), revision: now2.updated_at, run: 'less', content: judgedContent({ started: store.last_start(less.id), tag: now2.tag, text: now2.text, agent_notes: now2.agent_notes }), model: 'hosted/large', prs: [] }); assert.deepEqual([input().task, input().specs], [less.text, undefined]);
  // A file the task has no room for is not kept.
  store.prune_images([]); mkdirSync(files); const many = Array.from({ length: 12 }, (_, i) => join(files, `${i}.png`)); many.forEach((path, i) => writeFileSync(path, png(10 + i))); undo(); says({ to_read: true, follow_ups: [short('Long')] });
  await judged({}, `${block('Long\n' + 'x '.repeat(15_980))}\n${many.map(path => `![](${path})`).join('\n')}`); const problems = store.suggestions(id).at(-1)!.files!.map(({ problem }) => problem);
  assert.ok(!problems[0] && problems.at(-1) === 'Note text cannot exceed 32768 characters'); assert.deepEqual(store.prune_images([]), []); rmSync(files, { recursive: true });
  // Once a suggestion is gone, so are its files.
  mkdirSync(files); writeFileSync(join(files, 'goal.png'), png(4)); writeFileSync(join(files, 'page.html'), '<p>'); undo(); const shown = `${block('Show more')}\n![Goal](${files}/goal.png)\n[page](${files}/page.html)`;
  says({ to_read: true, follow_ups: [short('Show more')] }); assert.ok((await done((await judged({}, shown)).run, true)).changed); assert.deepEqual(await given(), [[['goal.png', undefined], ['page.html', 'Only PNG, JPEG, GIF and WebP images are supported']]]);
  assert.ok(!store.prune_images([]).includes(hash(png(4)))); says({ to_read: true, follow_ups: [] }); await judged({}, shown); assert.deepEqual(store.prune_images([]), [hash(png(4))]);

  // With very many newer tasks elsewhere, the judge no longer sees one of the same tag, but its title is still not suggested again.
  if (store.get(id).state !== 'in_progress') undo();
  for (let i = 0; i < 300; i++) store.add(`Elsewhere ${i}`);
  says({ follow_ups: [{ title: 'rotate LOGS', text: 'x', important: true }] }); const crowded = await judged(); assert.equal(crowded.verdict, 'finished'); assert.equal(crowded.followUps, undefined);
  assert.equal(input().open_tasks.length, 300); assert.ok(!input().open_tasks.some(({ title }: any) => title === '# Rotate logs'));
});

test('a check the user asked for with Judge off gives advice: follow-ups with any verdict, also of an interrupted agent, created once the task is completed', async t => {
  const store = new Store(paths.database); t.after(() => store.close());
  const file = join(root, 'session.jsonl'), bin = join(root, 'bin'), asked = join(root, 'asked'); mkdirSync(bin); process.env.PATH = bin + ':' + process.env.PATH; process.env.PI_CODING_AGENT_DIR = root;
  const tasks = [{ title: 'Keep the queue', text: 'It is lost.', important: true }, { title: 'Show the time', text: '', important: false }];
  writeFileSync(join(bin, 'pi'), `#!/bin/sh\ncase " $* " in *' --list-models '*) exit;; esac\nprintf '%s\\n' "$*" > '${asked}'; cat >> '${asked}'\n${piSays(JSON.stringify({ reason: 'Read it.', verdict: 'needs_user', follow_ups: tasks }))}\n`, { mode: 0o700 });
  const id = store.add('READ ONLY: review the queue'), number = Number(id), at = Date.now(), said = (role: string, stopReason: string, text: string) => JSON.stringify({ type: 'message', timestamp: new Date(at).toISOString(), message: { role, stopReason, content: text } }) + '\n'; store.transition(id, 'start');
  const judge = (run: string, options: { asked?: boolean } = {}) => { const { tag, text, agent_notes, updated_at } = store.get(id); if (options.asked) LocalStore.requestJudge(paths.database, number, Date.now() + 1); return call('judge', { id: number, revision: updated_at, run, content: judgedContent({ started: store.last_start(id), tag, text, agent_notes }), model: 'hosted/large', prs: [], ...options }); };
  const snapshot = () => call('snapshot', { view: 'active' }), advice = { asked: true, advice: true };
  // Nothing was recorded as a stop, and the agent had not replied.
  writeFileSync(file, said('user', '', 'go') + said('assistant', 'toolUse', 'Reading the queue.')); LocalStore.recordRun(paths.database, { id: 'one', task: number, file, started: at - 5, finished: at + 5, usd: null });
  assert.deepEqual(await judge('one', { asked: true }), { changed: false }, 'Its Pi may be reloading'); LocalStore.recordInterruption(paths.database, number, 'one');
  assert.deepEqual(await judge('one'), { changed: false }, 'Only for a request'); assert.ok((await judge('one', advice)).changed); const sent = readFileSync(asked, 'utf8');
  assert.match(sent, /The person asked for this check only to see/); assert.match(sent, /The agent's last run was cut off/); assert.match(sent, /"text":"Reading the queue\.","interrupted":true/); assert.equal(LocalStore.judgeRequests(paths.database).size, 0, 'Used up');
  assert.deepEqual(await judge('one', advice), { changed: false }, 'Once');
  const shown = await snapshot(); assert.deepEqual([shown.advised, shown.suggested[number].map(({ title, ticked }: any) => [title, ticked])], [{ [number]: 'one' }, [['Keep the queue', true], ['Show the time', false]]]);
  assert.ok((await call('judge_tick', { id: number, run: 'one', suggestion: shown.suggested[number][1].id, ticked: true })).changed);
  // After an edit it no longer counts, so its list is neither shown nor created. The next one keeps the choice.
  const done = () => call('transition', { id: number, revision: store.get(id).updated_at, state: 'in_progress', action: 'done' });
  store.edit(id, 'READ ONLY: review all of it', { expected_updated_at: store.get(id).updated_at }); const edited = await snapshot(); assert.deepEqual([edited.advised, edited.suggested], [undefined, undefined]); assert.equal((await done()).created, undefined);
  store.transition(id, 'restore'); store.transition(id, 'start'); const again = async (text: string) => { store.edit(id, text, { expected_updated_at: store.get(id).updated_at }); LocalStore.outdateVerdict(paths.database, 'one'); LocalStore.judgeAgain(paths.database, 'one', true); return judge('one', advice); };
  const long = Array.from({ length: 11 }, (_, i) => join(root, `long${i}.md`)); for (const path of long) writeFileSync(path, 'x'.repeat(40_000));
  const most = await again('READ ONLY: review ' + long.join(' ')); assert.deepEqual([most.changed, most.verdict, most.model], [true, 'needs_user', null]); assert.equal((await snapshot()).suggested, undefined, 'Too long to read, so nothing from before counts');
  assert.ok((await again('READ ONLY: review all of it')).changed);
  assert.deepEqual((await done()).created.map((made: number) => store.get(BigInt(made)).text), [`Keep the queue\n\nIt is lost.\n\nFollow-up of #${id}: READ ONLY: review all of it`, `Show the time\n\nFollow-up of #${id}: READ ONLY: review all of it`]);
  // A crash before anything was saved does not pass an earlier reply for the outcome.
  store.transition(id, 'restore'); store.transition(id, 'start'); appendFileSync(file, said('assistant', 'stop', 'All is done.')); LocalStore.recordRun(paths.database, { id: 'two', task: number, file, started: at + 1000, finished: at + 999, usd: null });
  { const db = new DatabaseSync(paths.database + '.local.db'); db.exec("UPDATE task_runs SET pid=0 WHERE id='two'"); db.close(); } assert.ok((await judge('two', advice)).changed); assert.match(readFileSync(asked, 'utf8'), /Cut off before the agent wrote anything/); assert.deepEqual((await snapshot()).advised, { [number]: 'two' });
  // Its file may not even exist. The earlier messages then come with the same note.
  LocalStore.recordRun(paths.database, { id: 'three', task: number, file: join(root, 'gone.jsonl'), started: at + 2000, finished: null, usd: null }); { const db = new DatabaseSync(paths.database + '.local.db'); db.prepare("UPDATE task_runs SET pid=? WHERE id='three'").run(spawnSync('true').pid); db.close(); }
  assert.ok((await judge('three', advice)).changed); assert.match(readFileSync(asked, 'utf8'), /last run was cut off[^]*All is done\./);
  // A reply before the run went on does not pass for its outcome either.
  const four = join(root, 'four.jsonl'), later = (text: string) => text.replace(new Date(at).toISOString(), new Date(at + 3000).toISOString()); writeFileSync(four, later(said('assistant', 'stop', 'The job runs.')) + later(said('assistant', 'toolUse', 'Reading its result.')));
  LocalStore.recordRun(paths.database, { id: 'four', task: number, file: four, started: at + 3000, finished: at + 3001, usd: null }); LocalStore.recordInterruption(paths.database, number, 'four'); assert.equal((await snapshot()).advised, undefined, 'Later work counts');
  assert.ok((await judge('four', advice)).changed); assert.match(readFileSync(asked, 'utf8'), /last run was cut off[^]*Reading its result\./);
  // Nothing completes the task by it, also not a desktop that does not know advice: that compares the content as it is saved.
  const content = judgedContent({ started: store.last_start(id), tag: store.get(id).tag, text: store.get(id).text, agent_notes: store.get(id).agent_notes });
  { const db = new DatabaseSync(paths.database + '.local.db'); assert.match(String(db.prepare("SELECT content FROM verdict_acts WHERE run='four'").get()!.content), new RegExp(`^idle:${content}$`)); db.close(); }
  LocalStore.changeVerdict(paths.database, 'four', 'finished', 'Done.'); assert.equal(LocalStore.finish(paths.database, number, 'four', content, [], () => true, true), false);
});

test('accepting a task asks the Pi that has it to close, unless it was not accepted', async () => {
  const store = new Store(paths.database), id = store.add('First'), number = Number(id), session = 'a1234567-89ab-4cde-8fab-0123456789ab';
  try {
    LocalStore.open(paths.database, true)!.close(); store.transition(id, 'start'); LocalStore.openTask(paths.database, session, join(root, 'pi.jsonl'), number);
    const done = (change = {}) => respond(request('transition', { id: number, revision: store.get(id).updated_at, state: 'in_progress', action: 'done', closePi: true, ...change }), paths);
    assert.equal((await done({ revision: 'older' })).error.code, 'conflict'); assert.equal(LocalStore.takeClose(paths.database, session), undefined);
    assert.equal((await done()).result.changed, true); assert.equal(LocalStore.takeClose(paths.database, session), number); assert.equal(LocalStore.takeClose(paths.database, session), undefined, 'Once');
    assert.equal((await done({ state: 'done', action: 'restore' })).error.code, 'invalid');
  } finally { store.close(); }
});

test('work cut off by a crash keeps its time, marks the cost partial and can be summarized', async t => {
  const store = new Store(paths.database), local = LocalStore.open(paths.database, true)!, db = new DatabaseSync(paths.database + '.local.db');
  t.after(() => { db.close(); local.close(); store.close(); });
  const id = store.add('Fix the build'), other = store.add('Other'), file = join(root, 'cut.jsonl'), bin = join(root, 'bin'), asked = join(root, 'asked');
  const entry = (at: number, type: string, message?: object) => JSON.stringify({ type, timestamp: new Date(at).toISOString(), message }) + '\n';
  const says = (text: string, stopReason: string) => ({ role: 'assistant', stopReason, content: [{ type: 'text', text }] });
  const run = { task: Number(id), file, finished: null, usd: null };
  const work = async () => (await call('snapshot', { view: 'active' })).taskRuns ?? {};
  writeFileSync(file, entry(1000, 'message', { role: 'user', content: 'Please fix it' }) + entry(3000, 'message', says('Found the cause', 'toolUse')));
  LocalStore.recordRun(paths.database, { ...run, id: 'cut', started: 1000 });
  assert.deepEqual((await work())[String(id)], { worked: 0, running: [1000], finished: null, usd: null, partial: false, pending: false });
  const crash = (run: string) => db.prepare('UPDATE task_runs SET pid=? WHERE id=?').run(spawnSync('true').pid, run);
  crash('cut');
  // Resumed later for another task: neither its messages nor what reopening adds belong to the dead run.
  LocalStore.recordRun(paths.database, { ...run, id: 'next', task: Number(other), started: 90_000, finished: 95_000, usd: 1 });
  appendFileSync(file, '{"type":"mess\n' + entry(80_000, 'custom') + entry(91_000, 'message', says('x'.repeat(100_000), 'stop')));
  assert.deepEqual((await work())[String(id)], { worked: 2000, running: [], finished: 3000, usd: null, partial: true, pending: true });

  mkdirSync(bin); process.env.PATH = bin + ':' + process.env.PATH; process.env.PI_CODING_AGENT_DIR = root;
  writeFileSync(join(bin, 'pi'), "#!/bin/sh\ncase \" $* \" in *' --list-models '*) exit;; esac\ncat > '" + asked + "'\n" + piSays('Interrupted after finding the cause.') + '\n', { mode: 0o700 });
  assert.deepEqual((await respond(request('summarize', { id: Number(id), model: 'hosted/small' }), paths)).result, { changed: true });
  assert.deepEqual(JSON.parse(readFileSync(asked, 'utf8')).conversation,
    [{ from: 'person', text: 'Please fix it', interrupted: true }, { from: 'agent', text: 'Found the cause', interrupted: true }]);
  assert.equal(store.get(id).agent_report, 'Interrupted after finding the cause.');

  // Without text of its own, the run still counts as interrupted. A queued message belongs to it, a later one does not.
  const again = join(root, 'again.jsonl');
  writeFileSync(again, entry(5000, 'message', says('', 'toolUse')) + entry(8000, 'message', { role: 'toolResult', content: [] }) +
    entry(8005, 'message', { role: 'user', content: 'Also this' }) + entry(8500, 'compaction') +
    JSON.stringify({ type: 'custom_message', customType: 'pinote-context', timestamp: new Date(8500).toISOString() }) + '\n' + entry(9000, 'message', says('', 'toolUse')) +
    '{"type":"mess' + entry(70_000, 'message', { role: 'user', content: 'Private' }) + entry(71_000, 'message', says('Private', 'stop')));
  LocalStore.recordRun(paths.database, { ...run, id: 'again', file: again, started: 4000 }); crash('again');
  assert.deepEqual((await work())[String(id)], { worked: 7000, running: [], finished: 9000, usd: null, partial: true, pending: true });
  assert.ok((await respond(request('summarize', { id: Number(id), model: 'hosted/small' }), paths)).ok);
  assert.deepEqual(JSON.parse(readFileSync(asked, 'utf8')).conversation.slice(2), [{ from: 'person', text: 'Also this', interrupted: true },
    { from: 'agent', text: '(Cut off before the agent wrote anything.)', interrupted: true }]);


  // A request saved as the run started is work, even without a reply.
  const asking = join(root, 'asking.jsonl'), third = store.add('Third');
  writeFileSync(asking, entry(500, 'message', says('Before', 'toolUse')) + '{"type":"mess\n' + entry(1000, 'message', { role: 'user', content: 'Go on' }));
  LocalStore.recordRun(paths.database, { ...run, id: 'asking', task: Number(third), file: asking, started: 1000 }); crash('asking');
  for (let read = 0; read < 2; read++)
    assert.deepEqual((await work())[String(third)], { worked: 0, running: [], finished: 1000, usd: null, partial: true, pending: true });

  // The run died before its first message, and the session went on without a task.
  const unsaved = join(root, 'unsaved.jsonl');
  writeFileSync(unsaved, entry(1000, 'message', says('', 'toolUse')) + entry(70_000, 'message', { role: 'user', content: 'Private' }) + entry(71_000, 'message', says('Private', 'stop')));
  LocalStore.recordRun(paths.database, { ...run, id: 'unsaved', file: unsaved, started: 2000 }); crash('unsaved');
  assert.equal((await work())[String(id)].worked, 7000);
  rmSync(again); rmSync(unsaved);
  assert.equal((await work())[String(id)].worked, 7000, 'The files are read once');

  // Without its session file the end is unknown, but the rest is still not the whole cost.
  LocalStore.recordRun(paths.database, { ...run, id: 'lost', task: Number(other), file: join(root, 'missing.jsonl'), started: 1000 }); crash('lost');
  assert.deepEqual((await work())[String(other)], { worked: 5000, running: [], finished: 95_000, usd: 1, partial: true, pending: true });
});

test('snapshot names the last Pi session of started tasks with no live one', async t => {
  const store = new Store(paths.database), local = LocalStore.open(paths.database, true)!, db = new DatabaseSync(paths.database + '.local.db');
  t.after(() => { db.close(); local.close(); store.close(); });
  const id = store.add('Resume me'), file = paths.database;
  const lost = async () => (await call('snapshot', { view: 'active' })).lostSessions?.[String(id)];
  const row = (session: string, used: number, open: 0 | 1, pid = process.pid, identity: string | null = null, saved = file) =>
    db.prepare('INSERT OR REPLACE INTO task_sessions VALUES(?,?,?,?,?,?,?)').run(id, session, saved, pid, identity, open, used);
  store.transition(id, 'start');
  assert.equal(await lost(), undefined, 'untracked sessions are unknown');
  row('one', 1, 0); row('two', 2, 1, 2147483647); row('unsaved', 3, 0, process.pid, null, file + '.missing');
  assert.equal(await lost(), 'two');
  row('two', 2, 1);
  assert.equal(await lost(), undefined, 'another process still has the session open');
  row('two', 2, 1, process.pid, 'previous boot');
  assert.equal(await lost(), 'two', 'a reused PID is not the session');
  LocalStore.openTask(paths.database, 'two', file, Number(id));
  row('two', 2, 1, 2147483647);
  assert.equal(await lost(), undefined, 'a second process ending leaves the first');
  row('one', Date.now() + 60_000, 0);
  LocalStore.openTask(paths.database, 'two', file, undefined);
  assert.equal(await lost(), 'one', 'closing an idle session is not using it');
  store.transition(id, 'reset');
  assert.equal(await lost(), undefined);
});

test('snapshots carry agent creation metadata', async () => {
  const store = new Store(paths.database);
  try {
    const related = store.add('Original');
    const created = store.add_note('Follow-up', { origin: { session: 'session-1', related } });
    const snapshot = await call('snapshot', { view: 'active' });
    const note = snapshot.notes.find((n: { id: bigint }) => n.id === created.id);
    assert.deepEqual([note.agent_status, note.agent_origin, note.creator_session, note.related_task_id], [null, 'agent', 'session-1', related]);
  } finally { store.close(); }
});

test('duplicate creates a fresh task with saved fields in a single add event, only from a current live revision', async () => {
  const { id } = await call('add', { text: '# Task\nDetails', tag: 'Work' });
  const stale = target(id);
  const fields = { Owner: 'Ana', Steps: ['one','two'] };
  await call('agent', { ...stale, fields });
  const store = new Store(paths.database);
  try {
    store.transition(id, 'start', { pi_session_id: 'session-1' });
    const source = store.get(id), before = store.history(id);
    assert.equal((await respond(request('duplicate', stale), paths)).error.code, 'conflict');
    const copy = await call('duplicate', target(id));
    assert.notEqual(copy.id, id);
    const task = store.get(copy.id);
    assert.deepEqual([task.text, task.tag, task.agent_notes], [source.text, source.tag, fields]);
    assert.deepEqual([task.state, task.agent_event_id, task.pi_sessions, task.remind_at], ['active', 0n, [], null]);
    assert.deepEqual(store.history(copy.id).map(e => e.action), ['add']);
    assert.deepEqual(store.field_events(before.at(-1)!.id).events.map(e => [e.taskId, e.event, e.field]), [[copy.id,'added','Owner'], [copy.id,'added','Steps']]);
    assert.deepEqual(store.get(id), source);
    assert.deepEqual(store.history(id), before);
    store.schedule(id, '2999-01-01T00:00:00.123456+00:00');
    assert.equal((await respond(request('duplicate', target(id)), paths)).error.code, 'conflict');
    assert.equal(store.notes({ all_states: true }).length, 2);
  } finally { store.close(); }
});
test('duplicate of an archived task starts without fields and leaves the source archived', async () => {
  const { id } = await call('add', { text: '# Task\nDetails', tag: 'Work' });
  await call('agent', { ...target(id), fields: { Owner: 'Ana', Worktrees: '/tmp/example' } });
  const store = new Store(paths.database);
  try {
    const copied = async () => {
      const source = store.get(id), copy = store.get((await call('duplicate', target(id))).id);
      assert.deepEqual([copy.text, copy.tag, copy.state, copy.agent_notes], [source.text, 'Work', 'active', {}]);
      assert.deepEqual(store.get(id), source);
    };
    for (const action of ['done', 'rm']) { store.transition(id, action); await copied(); store.transition(id, 'restore'); }
  } finally { store.close(); }
});
test('agent sets and removes handoff fields against the task revision', async () => {
  const id = (await call('add', { text: 'task', tag: null })).id, first = target(id);
  const set = await call('agent', { ...first, fields: { PRs: 'https://example.test/pulls/1\nhttps://example.test/pulls/2', Worktree: '/tmp/work' } });
  assert.equal(set.changed, true); assert.notEqual(set.revision, first.revision); assert.ok(set.agentEvent > 0);
  assert.equal((await respond(request('agent', { ...first, fields: { Worktree: '/tmp/stale' } }), paths)).error.code, 'conflict');
  for (const fields of [{ Worktree: 1 }, { Worktree: ' ' }, { ' ': 'value' }, [], 'x', Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`f${i}`, null]))]) assert.equal((await respond(request('agent', { id: Number(id), revision: set.revision, fields }), paths)).error.code, 'invalid');
  const same = await call('agent', { id: Number(id), revision: set.revision, fields: { Worktree: '/tmp/work' } });
  assert.deepEqual([same.changed, same.revision, same.agentEvent], [false, set.revision, set.agentEvent]);
  const removed = await call('agent', { id: Number(id), revision: set.revision, fields: { Worktree: null, Notes: 'kept' } });
  assert.ok(removed.agentEvent > set.agentEvent);
  assert.deepEqual({ ...(await call('snapshot', { view: 'active' })).notes[0].agent_notes }, { Notes: 'kept', PRs: 'https://example.test/pulls/1\nhttps://example.test/pulls/2' });
  // A list is saved and returned as a JSON array.
  const listed = await call('agent', { id: Number(id), revision: removed.revision, fields: { PRs: ['https://example.test/pulls/1', 'https://example.test/pulls/2'] } });
  assert.equal(listed.changed, true);
  assert.deepEqual((await call('snapshot', { view: 'active' })).notes[0].agent_notes.PRs, ['https://example.test/pulls/1', 'https://example.test/pulls/2']);
  for (const fields of [{ PRs: [] }, { PRs: ['a\nb'] }, { PRs: [1] }, { PRs: [null] }, { PRs: Array(257).fill('x') }]) assert.equal((await respond(request('agent', { id: Number(id), revision: listed.revision, fields }), paths)).error.code, 'invalid');
});
test('stale writes preserve history and create no tags; display and SQLite busy', async () => {
  const id = (await call('add', { text: 'task', tag: null })).id, old = target(id);
  await call('edit', { ...old, text: 'new' });
  const s = new Store(paths.database);
  try {
    const before = s.history();
    for (const [op, p] of [['edit', { text: 'bad' }], ['tag', { tag: 'bad' }], ['schedule', { when: '2099-01-01T00:00:00Z' }], ['transition', { state: 'active', action: 'done' }], ['create_tag', { name: 'bad', folder: null }]] as const) assert.equal((await respond(request(op, { ...old, ...p }), paths)).error.code, 'conflict');
    assert.deepEqual(s.history(), before); assert.deepEqual(s.tags(), []);
    await withDisplayLock(paths, false, async () => { assert.equal((await respond(request('add', { text: 'blocked', tag: null }), paths)).error.code, 'busy'); });
    s.connection.exec('BEGIN IMMEDIATE');
    try { assert.equal((await respond(request('add', { text: 'blocked', tag: null }), paths)).error.code, 'busy'); } finally { s.connection.exec('ROLLBACK'); }
    assert.equal(s.notes().length, 1);
  } finally { s.close(); }
});
test('actions require the settled project even when given a fresh revision', async () => {
  await call('create_tag', { name: 'A', folder: root });
  const { id } = await call('add', { text: 'task', tag: 'A' });
  const started = await call('transition', { ...target(id), state: 'active', action: 'start' });
  assert.equal(started.revision, target(id).revision);
  const run = { ...target(id), tag: 'A', folder: root, directory: root, command: ['pi', '{tag}', '{folder}'], handoff: true };
  const expanded = await call('action_command', run);
  assert.deepEqual(expanded.command, ['pi', 'A', root]);
  assert.equal(JSON.parse(expanded.launch).updated_at, started.revision);
  const refuses = async (folder = root) => {
    for (const op of ['action_command', 'kitty']) {
      const result = await respond(request(op, { ...run, ...target(id), folder }), paths);
      assert.equal(result.error?.code, 'conflict', jsonStringify(result));
    }
  };
  const offline = join(root, 'offline'); mkdirSync(offline);
  await call('tag_folder', { name: 'A', folder: offline });
  await refuses(); // Changing the folder alone leaves the task revision unchanged.
  rmSync(offline, { recursive: true });
  await call('action_command', { ...run, folder: offline }); // Native pick while the saved path is unavailable.
  mkdirSync(offline);
  const picked = await call('action_command', { ...run, folder: offline });
  assert.equal(picked.directory, root); // Remounting the same path doesn't cancel or redirect a pick.
  rmSync(offline, { recursive: true });
  await call('tag_folder', { name: 'A', folder: null });
  await refuses(offline); // The saved path was cleared while the picker was open.
  await call('create_tag', { ...target(id), name: 'B', folder: root });
  await refuses(); // Even a tag sharing A's folder is a different project.
  await call('tag', { ...target(id), tag: null });
  await refuses();
  await call('action_command', { ...run, ...target(id), tag: null, folder: null }); // Native picker.
});
test('no postcommit reads, exact revisions even after an external writer', async () => {
  const originalGet = Store.prototype.get, originalNotes = Store.prototype.notes;
  Store.prototype.get = () => { throw new Error('read failed'); }; Store.prototype.notes = () => { throw new Error('read failed'); };
  let id: bigint;
  try {
    id = (await call('add', { text: 'task', tag: null })).id;
    const s = new Store(paths.database); let revision: string; try { revision = s.row('SELECT updated_at FROM notes')!.updated_at; } finally { s.close(); }
    const r = await call('create_tag', { id: Number(id), revision, name: 'Tag', folder: null });
    await call('transition', { id: Number(id), revision: r.revision, state: 'active', action: 'start' });
    assert.equal((await respond(request('snapshot', { view: 'active' }), paths)).error.code, 'internal');
  } finally { Store.prototype.get = originalGet; Store.prototype.notes = originalNotes; }
  const original = Store.prototype.edit_with_revision;
  let committed: string = '';
  Store.prototype.edit_with_revision = function (...args) { const result = original.apply(this, args); committed = result[1]; const external = new Store(paths.database); try { original.call(external, args[0], 'external', { expected_updated_at: result[1] }); } finally { external.close(); } return result; };
  try { const r = await call('edit', { ...target(id!), text: 'final' }); assert.equal(r.revision, committed); assert.notEqual(r.revision, target(id!).revision); }
  finally { Store.prototype.edit_with_revision = original; }
});
test('subprocess unicode framing, private logging, redacted conflicts', () => {
  const added = processRequest(JSON.stringify(request('add', { text: '你好 🌱\nsecond line', tag: 'é' })));
  assert.equal(added.status, 0); assert.equal(added.stdout.trim().split('\n').length, 1); const id = JSON.parse(added.stdout).result.id;
  const snap = JSON.parse(processRequest(JSON.stringify(request('snapshot', { view: 'active' }))).stdout); assert.equal(snap.result.notes[0].text, '你好 🌱\nsecond line');
  const stale = processRequest(JSON.stringify(request('edit', { id, revision: 'old', text: 'SECRET' })));
  assert.equal(JSON.parse(stale.stdout).error.code, 'conflict'); assert.equal(stale.stderr.includes('SECRET'), false); assert.equal(readFileSync(paths.log, 'utf8').includes('SECRET'), false); assert.equal(statSync(paths.log).mode & 0o777, 0o600);
});
test('stats reports task states, images, history and file sizes without writing', async () => {
  const missing = processRequest(JSON.stringify(request('stats')));
  assert.equal(JSON.parse(missing.stdout).ok, false); assert.deepEqual([existsSync(paths.database), existsSync(paths.log)], [false, false]);
  const s = new Store(paths.database);
  try {
    const [, progress, scheduled, done, removed] = ['a', 'b', 'c', 'd', 'e'].map(text => s.add(text));
    s.transition(progress, 'start'); s.schedule(scheduled, '2999-01-01T00:00:00.000000+00:00'); s.transition(done, 'done'); s.transition(removed, 'rm');
  } finally { s.close(); }
  const before = await call('stats');
  assert.deepEqual(before.tasks, { active: 1, in_progress: 1, scheduled: 1, done: 1, removed: 1 });
  assert.deepEqual([before.images, before.events, before.log], [{ count: 0, bytes: 0 }, 9, { path: paths.log, bytes: null }]);
  assert.equal(before.database.path, paths.database); assert.ok(before.database.bytes > 0);
  assert.equal(before.database.modified, new Date(statSync(paths.database).mtimeMs).toISOString());
  assert.deepEqual(JSON.parse(processRequest(JSON.stringify(request('stats'))).stdout).result.log, before.log); assert.equal(existsSync(paths.log), false);
  const image = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.from([0, 0, 0, 13]), Buffer.from('IHDR'), Buffer.from([0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0])]);
  await call('image_add', { data: image.toString('base64') });
  const after = await call('stats');
  assert.deepEqual(after.images, { count: 1, bytes: image.length }); assert.deepEqual(after.tasks, before.tasks); assert.equal(after.events, 9);
});
test('template uses report the last task the user added per tag and title', async () => {
  const s = new Store(paths.database); let last = '';
  try {
    const parent = s.add('# Bug\n- old', { tag: 'work' });
    const edited = s.add('# Bug', { tag: 'work' }); last = s.get(edited).created_at;
    s.edit(edited, '# Bug crash', { expected_updated_at: last }); s.transition(edited, 'rm');
    s.add('# Bug crash', { tag: 'work' }); s.add('# Review', { tag: 'home' }); s.add('# Review');
    s.addFollowUp(parent, '# Review', 'work');
  } finally { s.close(); }
  assert.deepEqual(await call('template_uses', { tag: 'work', texts: ['\u0085\n# Bug\n- new', '# Review', '# bug', '\ufeff# Bug'] }), [last, null, null, null]);
  assert.deepEqual(await call('template_uses', { tag: 'gone', texts: ['# Bug'] }), [null]);
  for (const bad of [{ tag: null, texts: [] }, { tag: 'work', texts: [1] }, { tag: 'work', texts: '# Bug' }])
    assert.equal((await respond(request('template_uses', bad), paths)).error.code, 'invalid');
});
test('tag usage counts what deleting the tag changes: every task, and the open ones it can archive', async () => {
  const s = new Store(paths.database);
  try {
    s.create_tag('work'); s.create_tag('idle');
    const [open, running, later, done] = ['open', 'running', 'later', 'done'].map(text => s.add(text, { tag: 'work' }));
    s.add('other'); assert.ok(open);
    s.transition(running, 'start'); s.schedule(later, '2099-01-01T12:00:00.000000+00:00'); s.transition(done, 'done');
  } finally { s.close(); }
  assert.deepEqual(await call('tag_usage', { name: 'work' }), { tasks: 4, open: 3 });
  assert.deepEqual(await call('tag_usage', { name: 'idle' }), { tasks: 0, open: 0 });
  for (const name of [null, 'gone', '']) assert.equal((await respond(request('tag_usage', { name }), paths)).error.code, 'invalid');
});
test('bad config and unsupported database IDs return bounded errors', async () => {
  const dir = join(process.env.XDG_CONFIG_HOME!, 'pinote'); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'config.toml'), '[gui]\nmarkdown_preview=42\n');
  assert.equal((await respond(request('snapshot', { view: 'active' }), paths)).error.code, 'invalid');
  rmSync(dir, { recursive: true }); const s = new Store(paths.database);
  try { s.add('large'); s.connection.exec('DELETE FROM events; UPDATE notes SET id=9007199254740992'); } finally { s.close(); }
  assert.equal((await respond(request('snapshot', { view: 'active' }), paths)).error.code, 'internal');
});
for (const [view, method] of [['active', 'notes'], ['archive', 'archived_notes'], ['scheduled', 'scheduled_notes']] as const) {
  test(`${view} snapshot pins notes, tag order and folders across concurrent commits`, async t => {
    const writer = new Store(paths.database, { timeout: 0 });
    try {
      writer.connection.exec('PRAGMA journal_mode=WAL');
      writer.create_tag('A', { folder: root });
      writer.create_tag('Unused');
      const id = writer.add('original', { tag: 'A' });
      if (view === 'archive') writer.transition(id, 'done');
      if (view === 'scheduled') writer.schedule(id, '2999-01-01T00:00:00.000000+00:00');
      writer.connection.exec("UPDATE notes SET created_at='2000-01-01T00:00:00.000000+00:00'");
      const read = Store.prototype[method];
      t.mock.method(Store.prototype, method, function (this: Store) {
        const notes = read.call(this);
        writer.rename_tag('A', 'B');
        writer.add('newer', { tag: 'Unused' });
        return notes;
      }, { times: 1 });
      const snapshot = await call('snapshot', { view });
      assert.deepEqual(snapshot.notes.map((n: { tag: string }) => n.tag), ['A']);
      const unused = { name: 'Unused', folder: null, available: false };
      assert.deepEqual(snapshot.tags, [unused, { name: 'A', folder: root, available: true }]);
      assert.deepEqual((await call('snapshot', { view })).tags, [{ name: 'B', folder: root, available: true }, unused]);
    } finally { writer.close(); }
  });
}
test('only active snapshots recover abandoned edits and activate due reminders; ordinary reads need no writer lock', async () => {
  const store = new Store(paths.database);
  try {
    const edited = store.add('before'), due = store.add('due');
    store.edit(edited, 'after', { expected_updated_at: store.get(edited).updated_at, autosave: true });
    store.schedule(due, '2999-01-01T00:00:00.000000+00:00');
    store.connection.exec("UPDATE pending_edits SET saved_at=0; UPDATE notes SET remind_at='2000-01-01T00:00:00.000000+00:00' WHERE state='scheduled'");
    await withDisplayLock(paths, false, async () => {
      await call('snapshot', { view: 'archive' });
      assert.equal((await call('snapshot', { view: 'scheduled' })).notes[0].id, due);
      assert.equal((await respond(request('snapshot', { view: 'active' }), paths)).error.code, 'busy');
    });
    const active = await call('snapshot', { view: 'active' });
    assert.deepEqual(active.notes.map((n: { text: string }) => n.text), ['after', 'due']);
    assert.equal(store.hasAbandonedEdits(), false);
    assert.equal(store.history(edited).filter(e => e.action === 'edit').length, 1);
    assert.equal(store.history(due).filter(e => e.action === 'remind').length, 1);
    store.connection.exec('BEGIN IMMEDIATE');
    await withDisplayLock(paths, false, async () => {
      for (const view of ['active', 'archive', 'scheduled']) await call('snapshot', { view });
    });
    store.connection.exec('ROLLBACK');
  } finally { store.close(); }
});
test('snapshots match the reference for schema8 metadata, config and ordering', async () => {
  // A frozen database and its expected snapshots; see fixtures/reference/README.md.
  const reference = (name: string) => readFileSync(new URL('../fixtures/reference/' + name, import.meta.url), 'utf8');
  const config = join(process.env.XDG_CONFIG_HOME!, 'pinote'); mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'config.toml'), '[gui]\nmax_visible_notes=4\nmarkdown_preview=false');
  mkdirSync(paths.data, { recursive: true, mode: 0o700 });
  // The dump inserts rows before the tables their foreign keys name exist.
  const database = new DatabaseSync(paths.database, { enableForeignKeyConstraints: false });
  try { database.exec(reference('bridge-snapshots.sql')); } finally { database.close(); }
  const expected = JSON.parse(reference('bridge-snapshots.json'));
  // The start prompt has since moved to Electron's own settings; snapshots keep the default for older releases.
  for (const view of Object.values(expected) as any[]) view.result.config.kittyStartPrompt = 'is task clear?';
  // Later also carries the latest scheduling/completion/removal event (event 6 for note 3).
  for (const task of expected.active.result.notes) task.reminder_event_at = null;
  // Since then the list also says when its task in progress was started.
  expected.active.result.starts = { 1: '2026-11-22T00:28:57.235337+00:00' };
  expected.scheduled.result.notes[0].reminder_event_at = '2026-11-22T00:28:57.236337+00:00';
  for (const view of ['active', 'archive', 'scheduled']) {
    const actual = JSON.parse(jsonStringify(await respond(request('snapshot', { view }), paths)));
    for (const task of actual.result.notes) {
      for (const key of ['agent_status','agent_report','agent_feedback','agent_origin','creator_session','related_task_id']) {
        assert.equal(task[key], null);
        delete task[key];
      }
    }
    assert.deepEqual(actual, expected[view]);
  }
});
test('a chain is saved, shown, started once in Kitty and removed through the bridge', async () => {
  const bin = join(root, 'bin'), project = join(root, 'project'), log = join(root, 'kitty.log'), path = process.env.PATH;
  mkdirSync(bin); mkdirSync(project);
  writeFileSync(join(bin, 'pi'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(bin, 'kitty'), `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in *launch*) echo 42;; *) echo '[]';; esac
`, { mode: 0o755 });
  Object.assign(process.env, { PATH: `${bin}:${path}`, KITTY_LISTEN_ON: 'unix:@pinote-chain-test' });
  const launches = () => existsSync(log) ? readFileSync(log, 'utf8').split(/^(?=@ )/m).filter(entry => entry.includes(' launch ')) : [];
  await call('create_tag', { name: 'work', folder: project });
  const ids: number[] = [];
  for (const [text, tag] of [['First', null], ['Second', 'work'], ['No folder', null], ['Other tag', 'work'], ['Last', 'work']]) ids.push(Number((await call('add', { text, tag })).id));
  const [first, second, folderless, , last] = ids, start = { database: paths.database, later: [], command: ['pi'], handoff: true, launchModel: 'example/model', piLaunch: true };
  for (const steps of [[], [[first]], [[first], []], [[first], [first]], [[first], ['2']], [first, second]]) assert.throws(() => validate(request('save_chain', { steps })));
  for (const patch of [{ later: [{ id: second }] }, { directory: project }, { command: [] }, { tags: 'work' }, { own: [{ id: second }] }, { own: [{ id: second, created: 'x', launchModel: 'bad' }] }, { own: [{ id: second, created: 'x', command: ['sh'] }] }]) assert.throws(() => validate(request('chain_start', { ...start, ...patch })));
  const { chain } = await call('save_chain', { steps: [[first], [second, folderless], [last]] });
  assert.deepEqual(await call('chain_start', start), { changed: false });
  const done = async (id: number, state: string) => call('transition', { ...target(BigInt(id)), state, action: 'done' });
  const originalSteps = [[first], [second, folderless], [last]], expected = JSON.stringify(originalSteps.map(step => step.map(id => [id, 'active', 'waiting'])));
  await call('save_chain', { chain: Number(chain), steps: originalSteps, expected });
  await done(first, 'active');
  for (const op of ['save_chain', 'remove_chain']) {
    const params = { chain: Number(chain), expected, ...(op === 'save_chain' && { steps: originalSteps }) };
    assert.equal((await respond(request(op, params), paths)).ok, false, 'The chain advanced before the write');
  }
  // Another task's own options, or those of an earlier database's task, are not used.
  const others = [{ id: last, created: 'x', launchModel: 'example/other', piLaunch: true }, { id: second, created: 'x', launchModel: 'example/other', piLaunch: true }];
  assert.deepEqual(await call('chain_start', { ...start, own: others }), { changed: true, id: BigInt(second) });
  assert.equal(launches().length, 1);
  assert.match(launches()[0], new RegExp(`--cwd=${project} .*"task_id":${second},.*:--model :example/model`, 's'));
  assert.deepEqual(await call('chain_start', start), { changed: true, id: BigInt(folderless), error: 'Its tag has no folder.' });
  assert.deepEqual(await call('chain_start', start), { changed: false });
  const steps = JSON.parse(jsonStringify((await call('snapshot', { view: 'archive' })).chains))[0].steps;
  assert.deepEqual(steps.map((step: any[]) => step.map(task => [task.id, task.title, task.state, task.status])),
    [[[first, 'First', 'done', 'started']], [[second, 'Second', 'in_progress', 'started'], [folderless, 'No folder', 'active', 'failed']], [[last, 'Last', 'active', 'waiting']]]);
  await done(second, 'in_progress'); await done(folderless, 'active');
  assert.equal((await respond(request('chain_start', { ...start, database: join(root, 'other.db') }), paths)).error.code, 'conflict');
  // Nothing opened: the task is not started again and says why.
  const failed = await call('chain_start', { ...start, command: ['missing-pi'] });
  assert.match(failed.error, /cannot find missing-pi on PATH/);
  const [note] = (await call('snapshot', { view: 'active' })).notes.filter((n: any) => Number(n.id) === last);
  assert.equal(note.state, 'active');
  assert.deepEqual(await call('chain_start', start), { changed: false });
  assert.deepEqual(await call('remove_chain', { chain: Number(chain) }), { changed: true });
  assert.equal((await respond(request('remove_chain', { chain: Number(chain) }), paths)).ok, false);
  assert.equal((await call('snapshot', { view: 'active' })).chains, undefined);
  // A task with its own options takes only those: what they leave out is off, not shared.
  const [before, own] = [Number((await call('add', { text: 'Before', tag: null })).id), Number((await call('add', { text: 'Own options', tag: 'work' })).id)];
  await call('save_chain', { steps: [[before], [own]] }); await done(before, 'active');
  const { created_at: created } = (await call('snapshot', { view: 'active' })).notes.find((n: any) => Number(n.id) === own);
  // Options resolved for another tag than the task has now start nothing.
  assert.equal((await respond(request('chain_start', { ...start, own: [{ id: own, created, tag: 'other', launchThinking: 'high', piLaunch: true }] }), paths)).error.code, 'conflict');
  assert.equal((await call('snapshot', { view: 'active' })).notes.find((n: any) => Number(n.id) === own).state, 'active');
  assert.deepEqual(await call('chain_start', { ...start, own: [{ id: own, created, tag: 'work', launchThinking: 'high', piLaunch: true }], ownPrompt: 'Own prompt' }), { changed: true, id: BigInt(own) });
  assert.match(launches().at(-1)!, /:--thinking :high/); assert.match(launches().at(-1)!, /Own prompt/); assert.doesNotMatch(launches().at(-1)!, /--model/);
});
test('an uncertain chained launch stays in progress and is never repeated', async () => {
  const bin = join(root, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'pi'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(bin, 'kitty'), '#!/bin/sh\ncase "$*" in *launch*) exit 1;; *) echo "[]";; esac\n', { mode: 0o755 });
  Object.assign(process.env, { PATH: `${bin}:${process.env.PATH}`, KITTY_LISTEN_ON: 'unix:@pinote-chain-test' });
  await call('create_tag', { name: 'work', folder: root });
  await call('add', { text: 'First', tag: null }); await call('add', { text: 'Second', tag: 'work' });
  await call('save_chain', { steps: [[1], [2]] });
  await call('transition', { ...target(1n), state: 'active', action: 'done' });
  const start = { database: paths.database, later: [], command: ['pi'], handoff: true };
  assert.equal((await respond(request('chain_start', start), paths)).error.code, 'unknown');
  assert.equal((await call('snapshot', { view: 'active' })).notes[0].state, 'in_progress');
  assert.deepEqual(await call('chain_start', start), { changed: false });
});
test('command history keeps the tag at the start, follows renamed tags and estimates older tasks', async t => {
  process.env.PI_CODING_AGENT_DIR = root;
  const s = new Store(paths.database); t.after(() => s.close());
  const old = s.add('Audit all\n/audit --cl src', { tag: 'web' }), plain = s.add('No command', { tag: 'web' }), idle = s.add('Not started\n/audit', { tag: 'web' });
  s.transition(old, 'start'); s.transition(plain, 'start');
  const history = async () => (await call('command_history', {})) as { since: number | null; runs: any[] };
  for (const [text, commands] of [['Unsafe\n/audit \u202eargument', 0], [`Preview\n/audit\n\n![Draft](pinote:sha256-${'a'.repeat(64)} "pinote:preview")`, 1], ['Tab\n/audit\t--deep', 0],
    [`Fence\n~~~\n/audit\n~~~\n\n![Draft](pinote:sha256-${'a'.repeat(64)} "pinote:preview:fence")`, 1]] as const) {
    const id = s.add(text); s.transition(id, 'start');
    assert.equal((await history()).runs.filter(run => run.id === Number(id)).length, commands, text);
    s.connection.prepare("DELETE FROM events WHERE note_id=? AND action='start'").run(id);
  }
  s.transition(plain, 'reset'); s.edit(plain, 'No command\n/review', { expected_updated_at: s.get(plain).updated_at }); s.transition(plain, 'start');
  assert.deepEqual((await history()).runs.map(run => [run.id, run.command]), [[Number(plain), 'review'], [Number(old), 'audit']], 'Every start counts');
  s.connection.prepare("DELETE FROM events WHERE note_id=? AND action='start'").run(plain);
  const [estimate, ...others] = (await history()).runs;
  assert.deepEqual([others.length, estimate.id, estimate.title, estimate.command, estimate.args, estimate.tag, estimate.kind], [0, Number(old), 'Audit all', 'audit', '--cl src', 'web', 'estimated']);

  s.connection.prepare("UPDATE events SET occurred_at='2020-01-01T00:00:00.000000+00:00'").run();
  const started = Date.now(), use = { task: Number(plain), command: 'audit', args: '--deep', started, queued: false };
  LocalStore.recordRun(paths.database, { id: 'one', task: Number(plain), file: join(root, 'one.jsonl'), started, finished: started + 5000, usd: 0.5 });
  LocalStore.recordCommand(paths.database, { ...use, id: 'one' });
  LocalStore.recordCommand(paths.database, { ...use, id: 'two', task: Number(idle), started: started + 1, queued: true });
  // Moving the task later does not move its run; renaming the tag does, and deleting it clears it.
  s.create_tag('api'); s.set_tag(plain, 'api', { expected_updated_at: s.get(plain).updated_at });
  s.connection.prepare("UPDATE events SET occurred_at='2999-01-01T00:00:00.000000+00:00' WHERE action='tag'").run();
  const tags = async () => { const { since, runs } = await history(); assert.equal(since, started); return runs.map(run => [run.id, run.kind, run.tag, run.finished, run.usd]); };
  const shown = (tag: string | null) => [[Number(idle), 'queued', tag, undefined, null], [Number(plain), 'run', tag, started + 5000, 0.5], [Number(old), 'estimated', tag, undefined, null]];
  assert.deepEqual(await tags(), shown('web'));
  s.rename_tag('web', 'site'); assert.deepEqual(await tags(), shown('site'));
  // Also without a task left on the tag, and when its old name is used again.
  for (const id of [old, idle]) s.set_tag(id, 'api', { expected_updated_at: s.get(id).updated_at });
  s.connection.prepare("UPDATE events SET occurred_at='2999-01-01T00:00:00.000000+00:00' WHERE action='tag'").run();
  s.rename_tag('site', 'page'); s.create_tag('web'); assert.deepEqual(await tags(), shown('page'));
  s.delete_tag('page'); assert.deepEqual(await tags(), shown(null));
  assert.equal((await respond(request('command_history', { tag: 'web' }), paths)).error.code, 'invalid');
});
