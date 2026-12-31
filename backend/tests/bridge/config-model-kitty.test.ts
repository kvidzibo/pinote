import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { restoreEnv } from '../environment.ts';
import { mkdtempSync, rmSync, rmdirSync, existsSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, renameSync, chmodSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { GuiConfig, ConfigError } from '../../src/config.ts';
import { ReminderModel } from '../../src/model.ts';
import { Store, type Note } from '../../src/store.ts';
import { LocalStore } from '../../../pi/extension/local-store.ts';
import { discoverPaths, withDisplayLock, BusyError, type Paths } from '../../src/runtime.ts';
import { start_in_kitty, custom_command, address, remote } from '../../src/kitty.ts';
import { respond } from '../../src/bridge.ts';
let root: string, paths: Paths, model: ReminderModel, env: NodeJS.ProcessEnv;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { ...platform, value });
beforeEach(() => {
  setPlatform('linux'); // Same paths on every host; a Mac must not find its real Kitty.
  env = { ...process.env }; root = realpathSync(mkdtempSync(join(tmpdir(), 'pinote-model-')));
  process.env.HOME = join(root, 'home'); process.env.XDG_DATA_HOME = join(root, 'data'); process.env.XDG_STATE_HOME = join(root, 'state'); process.env.XDG_CONFIG_HOME = join(root, 'config');
  delete process.env.DISPLAY; delete process.env.KITTY_LISTEN_ON;
  delete process.env.PINOTE_MANAGER_LEASE; delete process.env.PI_SESSION_ID;
  paths = discoverPaths(); model = new ReminderModel(paths);
});
afterEach(() => { Object.defineProperty(process, 'platform', platform); restoreEnv(env); rmSync(root, { force: true, recursive: true }); });
const store = <T>(f: (s: Store) => T): T => { const s = new Store(paths.database); try { return f(s); } finally { s.close(); } };
const add = (text: string, options: { tag?: string | null } = {}) => store(s => s.add(text, options));
const configFile = () => { const dir = join(root, 'config/pinote'); mkdirSync(dir, { recursive: true }); return join(dir, 'config.toml'); };
test('config defaults, ignored relative XDG and precise integer/boolean types', () => {
  assert.deepEqual(GuiConfig.load(), new GuiConfig()); assert.equal(existsSync(process.env.XDG_CONFIG_HOME!), false);
  const file = configFile();
  for (const contents of ['', '[gui]\n', '[other]\nx=42']) { writeFileSync(file, contents); assert.deepEqual(GuiConfig.load(), new GuiConfig()); }
  for (const limit of [1, 3, 25]) { writeFileSync(file, `[gui]\nmax_visible_notes=${limit}\nmarkdown_preview=false\n`); const config = GuiConfig.load(); assert.equal(config.max_visible_notes, BigInt(limit)); assert.equal(config.markdown_preview, false); }
  for (const value of ['0', '-1', 'true', '1.0', '1.5', '"3"', '[]', '{}']) { writeFileSync(file, `[gui]\nmax_visible_notes=${value}`); assert.throws(() => GuiConfig.load(), /max_visible_notes must be a positive integer/); }
  for (const contents of ['[gui', 'gui=3', 'gui=[]', '[gui]\nmarkdown_preview=1']) { writeFileSync(file, contents); assert.throws(() => GuiConfig.load(), ConfigError); }
  for (const value of ['false', '""', '"   "', '"Default"', '"name\\nother"']) {
    writeFileSync(file, `[gui]\nmanager_preset=${value}`); assert.throws(() => GuiConfig.load(), /manager_preset/);
  }
  writeFileSync(file, Buffer.from([255])); assert.throws(() => GuiConfig.load(), ConfigError);
  rmSync(file); mkdirSync(file); assert.throws(() => GuiConfig.load(), ConfigError);
  process.env.XDG_CONFIG_HOME = 'relative'; const fallback = join(process.env.HOME!, '.config/pinote'); mkdirSync(fallback, { recursive: true }); writeFileSync(join(fallback, 'config.toml'), '[gui]\nmax_visible_notes=2'); assert.equal(GuiConfig.load().max_visible_notes, 2n);
});
test('transitions compare displayed states and preserve stale history', async () => {
  const id = add('task');
  const move = async (action: string, state: string) => {
    const result = await respond({ protocol: 1, operation: 'transition', params: { id: Number(id), revision: store(s => s.get(id)).updated_at, state, action } }, paths);
    return result.ok ? result.result.changed : result.error.code;
  };
  assert.equal(await move('done', 'in_progress'), 'conflict');
  assert.equal(await move('start', 'active'), true);
  assert.equal(await move('done', 'active'), 'conflict');
  assert.equal(await move('reset', 'in_progress'), true);
  assert.equal(await move('done', 'in_progress'), 'conflict');
  assert.equal(await move('done', 'active'), true);
  assert.deepEqual(store(s => s.history(id).map(e => e.action)), ['add', 'start', 'reset', 'done']);
  for (const state of ['active', 'in_progress']) assert.equal(await move('rm', state), 'conflict');
  assert.deepEqual(model.completed_ids(new Set([id, 999n])), new Set([id])); assert.deepEqual(model.completed_ids(new Set()), new Set());
  assert.equal(await move('unknown', 'active'), 'invalid');
  assert.equal(await move('done', 'done'), 'invalid');
});
test('archive stale restore, rollback and no postcommit read', async () => {
  const id = add('task'), remove = () => store(s => s.transition(id, 'rm'));
  const send = (operation: string, params: object) => respond({ protocol: 1, operation, params }, paths);
  const restore = (note: Note) => send('transition', { id: Number(note.id), revision: note.updated_at, state: note.state, action: 'restore' });
  remove(); const note = (await model.snapshot('archive')).notes[0];
  assert.equal((await restore(note)).result.changed, true); assert.equal((await restore(note)).error.code, 'conflict');
  assert.equal((await restore(store(s => s.get(id)))).error.code, 'invalid');
  remove(); const archived = (await model.snapshot('archive')).notes[0];
  store(s => s.connection.exec("CREATE TRIGGER fail_restore BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'failed restore'); END"));
  assert.throws(() => store(s => s.transition(id, 'restore', { expected_updated_at: archived.updated_at })), /failed restore/);
  assert.equal((await restore(archived)).error.code, 'internal'); assert.deepEqual((await model.snapshot('archive')).notes, [archived]);
  store(s => s.connection.exec('DROP TRIGGER fail_restore'));
  const original = Store.prototype.notes; Store.prototype.notes = () => { throw new Error('read failed'); };
  try { assert.equal((await restore(archived)).result.changed, true); assert.equal((await send('add', { text: 'saved', tag: null })).ok, true); } finally { Store.prototype.notes = original; }
});
test('tags sorted by latest use, then by code point; folder, tag, edit and schedule changes', async () => {
  // In UTF-16 order the astral emoji would precede the fullwidth letter.
  for (const name of ['🌱', 'ｚ', 'Unused']) store(s => s.create_tag(name));
  const a = add('older', { tag: 'Z' }); await sleep(2); add('newer', { tag: 'A' });
  assert.deepEqual((await model.snapshot('active')).tags.map(t => t.name), ['Unused', 'ｚ', '🌱', 'Z', 'A']);
  assert.equal(store(s => s.set_tag_folder('Z', root)), true);
  assert.deepEqual((await model.snapshot('active')).tags.find(t => t.name === 'Z'), { name: 'Z', folder: root, available: true });
  assert.equal(store(s => s.rename_tag('Z', 'Project')), true); assert.equal(store(s => s.delete_tag('A')), true);
  const revision = () => ({ expected_updated_at: store(s => s.get(a)).updated_at });
  assert.equal(store(s => s.edit(a, 'edited', revision())), true);
  assert.equal(store(s => s.set_tag(a, 'Tag', revision())), true);
  const send = (operation: string, params: object) => respond({ protocol: 1, operation, params: { id: Number(a), revision: revision().expected_updated_at, ...params } }, paths);
  assert.equal((await send('create_tag', { name: 'new', folder: root })).result.tag, 'new');
  assert.equal(store(s => s.get(a)).tag, 'new');
  assert.equal(store(s => s.schedule(a, '2099-01-01T00:00:00.123456+00:00', revision())), true);
  const scheduled = await model.snapshot('scheduled');
  assert.equal(scheduled.notes.length, 1);
  const release = { state: 'scheduled', action: 'restore' };
  assert.equal((await send('transition', release)).result.changed, true);
  assert.equal((await send('transition', release)).error.code, 'conflict');
});
test('due activation uses nonblocking lock; reads do not require the lock', async () => {
  const id = add('reminder'); store(s => s.schedule(id, '2099-01-01T00:00:00.000000+00:00'));
  store(s => s.connection.exec("UPDATE notes SET remind_at='2000-01-01T00:00:00.000000+00:00'"));
  await withDisplayLock(paths, false, async () => {
    await assert.rejects(() => model.snapshot('active'), BusyError);
    assert.equal((await respond({ protocol: 1, operation: 'add', params: { text: 'blocked', tag: null } }, paths)).error.code, 'busy');
  });
  assert.equal((await model.snapshot('active')).notes[0].id, id); assert.equal(store(s => s.history(id).filter(e => e.action === 'remind').length), 1);
  await model.snapshot('active'); assert.equal(store(s => s.history(id).filter(e => e.action === 'remind').length), 1);
  await withDisplayLock(paths, false, async () => { assert.equal((await model.snapshot('active')).notes[0].id, id); });
});
test('the handshake reports the canonical database', async () => {
  mkdirSync(paths.data, { recursive: true }); const alias = join(root, 'alias'); symlinkSync(paths.data, alias);
  const database = async (path: string) => (await respond({ protocol: 1, operation: 'handshake', params: {} }, { ...paths, database: path })).result.database;
  assert.equal(await database(join(alias, 'notes.db')), await database(paths.database));
  assert.notEqual(await database(join(root, 'other.db')), await database(paths.database));
});
function fakeTools() {
  const bin = join(root, 'bin'); mkdirSync(bin); const log = join(root, 'kitty.log');
  writeFileSync(join(bin, 'kitty'), `#!${process.execPath}\nconst fs = require('node:fs');const args=process.argv.slice(2);fs.appendFileSync(process.env.TEST_KITTY_LOG,JSON.stringify(args)+'\\n');const fail=process.env.TEST_KITTY_FAIL;if(args[0]==='@'&&!args[2].startsWith(process.env.TEST_KITTY_PREFIX||'')){process.stderr.write('Error: Failed to connect to '+args[2]+' with error: connection refused\\n');process.exit(1);}if(fail==='yes'||fail&&args.includes(fail)){process.stderr.write('Error: simulated failure\\n');process.exit(1);}if(args.includes('launch')||args.includes('kitten'))process.stdout.write('42\\n');if(args[0]!=='@')setTimeout(()=>{},200);if(args.includes('ls'))process.stdout.write(process.env.TEST_KITTY_LS_AFTER&&fs.readFileSync(process.env.TEST_KITTY_LOG,'utf8').includes('"launch"')?process.env.TEST_KITTY_LS_AFTER:process.env.TEST_KITTY_LS||'[]');if(args.includes('ls')&&process.env.TEST_KITTY_DELAY_LS)setTimeout(()=>{},500);\n`, { mode: 0o700 });
  for (const name of ['pi', 'run']) writeFileSync(join(bin, name), '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  process.env.PATH = bin + ':' + env.PATH; process.env.TEST_KITTY_LOG = log;
  return { bin, log, calls: () => readFileSync(log, 'utf8').trim().split('\n').map(x => JSON.parse(x)) };
}
test('CLI kitty requires the saved tag folder and exact eligible revision, never retries a launch', () => {
  const tools = fakeTools(); process.env.KITTY_LISTEN_ON = 'unix:@explicit';
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', resolve(import.meta.dirname, '../../src/cli-entry.ts'), ...args], { encoding: 'utf8' });
  const launch = (status: number, ...args: string[]) => {
    const result = cli('kitty', '1', ...args);
    assert.equal(result.status, status, result.stdout + result.stderr);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.outcome, status === 0 ? 'launched' : status === 3 ? 'uncertain' : 'failed');
    return receipt;
  };
  for (const args of [[], ['0'], ['9007199254740992'], ['1', '--dispatch'], ['1', '--folder', root]])
    assert.equal(cli('kitty', ...args).status, 2);
  assert.match(launch(1).error, /No note/);
  const task = store(s => s.add_note('# Review this'));
  assert.match(launch(1).error, /tag/);
  const tagged = store(s => { s.set_tag(task.id, 'Project', { expected_updated_at: task.updated_at }); return s.get(task.id); });
  assert.match(launch(1).error, /folder/);
  const project = join(root, 'saved project');
  mkdirSync(project);
  store(s => s.set_tag_folder('Project', project));
  rmdirSync(project);
  assert.match(launch(1).error, /existing directory/);
  mkdirSync(project);
  assert.match(launch(1, '--expected-updated-at', task.updated_at).error, /changed/);
  assert.match(launch(1, '--dispatch', '--expected-updated-at', tagged.updated_at).error, /assigned/);
  assert.ok(!existsSync(tools.log));

  const receipt = launch(0, '--json');
  assert.equal(receipt.task_id, 1);
  assert.match(receipt.launch_id, /^[0-9a-f-]{36}$/);
  const calls = tools.calls();
  assert.deepEqual(calls.map(call => call[3]), ['ls', 'launch', 'focus-window']);
  assert.ok(calls[1].includes('--cwd=' + project));
  assert.ok(calls[1].includes('--tab-title=[Project] Review this'));
  assert.ok(!calls[1].includes('--keep-focus'));
  assert.equal(calls[1].some((arg: string) => arg.startsWith('--location=')), false);
  const handoff = (args: string[]) => JSON.parse(args.find(a => a.startsWith('--env=PINOTE_LAUNCH_TASK='))!.slice('--env=PINOTE_LAUNCH_TASK='.length));
  assert.deepEqual(handoff(calls[1]), { task_id: 1, updated_at: tagged.updated_at, launch_id: receipt.launch_id, prompt: 'is task clear?' });
  assert.equal(store(s => s.get(task.id)).state, 'active', 'Kitty alone is not a task start');
  assert.equal(cli('--no-notify', 'start', '1').status, 0);
  assert.equal(tools.calls().length, 3, 'start never launches Kitty');
  const assigned = store(s => s.agentAction(task.id, 'assign', s.get(task.id).updated_at));
  assert.match(launch(1).error, /dispatch/);
  process.env.PI_SESSION_ID = 'manager';
  const dispatch = ['--dispatch', '--expected-updated-at', assigned.updated_at];
  process.env.TEST_KITTY_FAIL = 'ls';
  assert.match(launch(1, ...dispatch).error, /remote control failed/);
  const read = () => cli('response', '1', '--json');
  assert.match(JSON.parse(read().stdout).error, /No execution/, 'definite failure cancels the reservation');
  process.env.TEST_KITTY_FAIL = 'kitten';
  const lost = launch(3, ...dispatch);
  assert.match(lost.error, /Check Kitty/);
  const reservation = JSON.parse(read().stdout);
  assert.equal(reservation.status, 'starting');
  assert.equal(reservation.launch_id, lost.launch_id);
  assert.match(JSON.parse(cli('message', '1', 'premature').stdout).error, /No current worker/);
  process.env.PI_SESSION_ID = 'other';
  assert.match(JSON.parse(read().stdout).error, /No execution/);
  delete process.env.PI_SESSION_ID;
  assert.match(JSON.parse(read().stdout).error, /PI_SESSION_ID/);
  assert.equal(cli('message', '1', '   ').status, 2);
  assert.notEqual(lost.launch_id, receipt.launch_id);
  assert.deepEqual(tools.calls().slice(3).map(call => call[3]), ['ls', 'ls', 'kitten']);
  assert.ok(tools.calls().at(-1).includes('--tab-title=🤖 [Project] Review this'));
  assert.deepEqual(handoff(tools.calls().at(-1)), { task_id: 1, updated_at: assigned.updated_at, dispatch: true, launch_id: lost.launch_id });
  assert.ok(tools.calls().at(-1).includes(`pinote-worker-${lost.launch_id}`));
  assert.ok(tools.calls().at(-1).includes(':XDG_DATA_HOME=' + process.env.XDG_DATA_HOME));
  assert.ok(!tools.calls().at(-1).includes('--location=first'), 'an ordinary Pi session is not the queue manager');
  assert.deepEqual(store(s => s.get(task.id)), assigned);
  store(s => { s.agentAction(task.id, 'unassign', assigned.updated_at); s.transition(task.id, 'done'); });
  assert.match(launch(1).error, /restore/);
  assert.equal(tools.calls().length, 6);
});

test('a worker dispatched by the connected queue manager opens in the first Kitty tab', () => {
  const tools = fakeTools(); process.env.KITTY_LISTEN_ON = 'unix:@explicit';
  const task = store(s => {
    const id = s.add('worker', { assign: true, tag: 'Project' });
    s.set_tag_folder('Project', root);
    return s.get(id);
  });
  const local = LocalStore.open(paths.database, true)!;
  try {
    const { token } = local.startManager();
    assert.ok(local.connectManager(token, 'manager'));
    const result = spawnSync(process.execPath, ['--experimental-strip-types', resolve(import.meta.dirname, '../../src/cli-entry.ts'),
      'kitty', String(task.id), '--dispatch', '--expected-updated-at', task.updated_at],
      { encoding: 'utf8', env: { ...process.env, PI_SESSION_ID: 'manager', PINOTE_MANAGER_LEASE: token } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const calls = tools.calls();
    assert.deepEqual(calls.map(args => args[3]), ['ls', 'kitten']);
    assert.deepEqual(calls[1].slice(4, 7), [resolve(import.meta.dirname, '../../src/worker_tab.py'), '--type=tab', '--location=first']);
    assert.ok(calls[1].includes('--tab-title=🤖 [Project] worker'));
    assert.equal(calls[1][calls[1].indexOf('/bin/sh') + 3], `pinote-worker-${JSON.parse(result.stdout).launch_id}`);
  } finally { local.close(); }
});

test('Kitty existing address, exact launch envelope and literal argv, no shell', async () => {
  const tools = fakeTools(); process.env.KITTY_LISTEN_ON = 'unix:@explicit';
  const id = add('task'), note = store(s => s.get(id));
  const title = 'current; $(touch bad)', prompt = 'say "hello"\n🌱';
  mkdirSync(join(root, 'project/sub'), { recursive: true }); symlinkSync('project/sub', join(root, 'link'));
  await start_in_kitty(`${root}/link/..`, note, title, prompt, ['pi'], true);
  const calls = tools.calls(); assert.deepEqual(calls[0], ['@', '--to', 'unix:@explicit', 'ls']);
  assert.deepEqual(calls[1].slice(0, 5), ['@', '--to', 'unix:@explicit', 'launch', '--type=tab']);
  assert.ok(calls[1].includes(`--cwd=${root}/project`));
  const launch = JSON.parse(calls[1].find((x: string) => x.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length));
  assert.deepEqual(launch, { task_id: Number(id), updated_at: note.updated_at, prompt });
  assert.ok(calls[1].includes(`--tab-title=${title}`)); assert.deepEqual(calls[2].slice(3), ['focus-window', '--match=id:42']);
  process.env.TEST_KITTY_FAIL = 'yes'; await assert.rejects(() => address(join(tools.bin, 'kitty')), /remote control failed/);
  assert.equal(tools.calls().slice(3).every((a: string[]) => a[0] === '@' && a[2] === 'unix:@explicit'), true);
  await assert.rejects(() => remote(join(tools.bin, 'missing'), 'unix:@x', 'ls'), /remote control failed/);
});
test('changes to a task the judge completed resume its closed session, or start one with them', async () => {
  const tools = fakeTools(); process.env.KITTY_LISTEN_ON = 'unix:@explicit';
  const id = add('Judged'), session = 'a1234567-89ab-4cde-8fab-0123456789ab', file = join(root, 'session.jsonl');
  store(s => { s.create_tag('work', { folder: root }); s.set_tag_with_revision(id, 'work', { expected_updated_at: s.get(id).updated_at }); });
  const change = async (run: string) => {
    store(s => { s.transition(id, 'start'); });
    LocalStore.recordRun(paths.database, { id: run, task: Number(id), file, started: Date.now(), finished: Date.now(), usd: null }); LocalStore.recordStop(paths.database, Number(id), run);
    LocalStore.recordVerdict(paths.database, Number(id), run, { verdict: 'finished', reason: 'x', model: null, thinking: null, usd: null, commits: {} }, 'x');
    assert.ok(LocalStore.finish(paths.database, Number(id), run, 'x', [], () => store(s => s.transition(id, 'done'))));
    const { result } = await respond({ protocol: 1, operation: 'request_changes', params: { id: Number(id), revision: store(s => s.get(id)).updated_at, run, message: 'Fix it', command: ['pi'], launchModel: 'x/large', piLaunch: true } }, paths);
    const args = tools.calls().filter((a: string[]) => a[3] === 'launch').at(-1);
    return { result, command: args.slice(args.indexOf('/bin/sh') + 4), launch: JSON.parse(args.find((x: string) => x.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length)) };
  };
  const target = () => ({ task_id: Number(id), updated_at: store(s => s.get(id)).updated_at });
  writeFileSync(file, ''); LocalStore.openTask(paths.database, session, file, Number(id)); LocalStore.openTask(paths.database, session, file, undefined);
  const resumed = await change('one');
  assert.deepEqual([resumed.result, resumed.launch], [{ changed: true, id: Number(id), session: 'closed', resumed: session }, { ...target(), resume: session }]);
  assert.deepEqual(resumed.command.slice(1), [':--session', ':' + session]); assert.equal(LocalStore.requestedChanges(paths.database, file)?.text, 'Fix it');
  store(s => { s.transition(id, 'reset'); }); rmSync(file);
  const fresh = await change('two'); assert.equal(fresh.result.session, 'gone');
  assert.deepEqual({ ...fresh.launch, startCommand: undefined }, { ...target(), startCommand: undefined, ownStartCommand: true }); assert.match(fresh.launch.startCommand.prompt, /needs changes.*\n\nFix it$/s);
  assert.ok(fresh.command.includes(':x/large'), fresh.command.join(' '));
});
test('Resume hands the task to its session, except for an agent task', async () => {
  const tools = fakeTools(); process.env.KITTY_LISTEN_ON = 'unix:@explicit';
  const id = add('Resume me'), resume = 'a1234567-89ab-4cde-8fab-0123456789ab';
  const run = (extra = {}) => respond({ protocol: 1, operation: 'kitty', params: { id: Number(id), revision: store(s => s.get(id)).updated_at,
    directory: root, command: ['pi', '--session', resume], handoff: true, resume, ...extra } }, paths);
  const handoff = () => tools.calls().filter((a: string[]) => a[3] === 'launch').at(-1).find((x: string) => x.startsWith('--env=PINOTE_LAUNCH_TASK='));
  assert.equal((await run()).ok, true);
  assert.deepEqual(JSON.parse(handoff().slice('--env=PINOTE_LAUNCH_TASK='.length)), { task_id: Number(id), updated_at: store(s => s.get(id)).updated_at, resume });
  for (const bad of [{ resume: '' }, { handoff: false }, { startCommand: 'go' }]) assert.equal((await run(bad)).ok, false);
  assert.equal((await run({ prompt: 'continue' })).ok, true);
  assert.equal(JSON.parse(handoff().slice('--env=PINOTE_LAUNCH_TASK='.length)).draft, 'continue');
  store(s => s.agentAction(id, 'assign', s.get(id).updated_at));
  assert.equal((await run()).ok, true);
  assert.equal(handoff(), undefined);
  assert.equal((await run({ prompt: 'continue' })).ok, true);
  assert.equal(JSON.parse(handoff().slice('--env=PINOTE_LAUNCH_TASK='.length)).draft, 'continue');
});
test('Resume reuses an idle pane of a tab named after the task', async () => {
  const tools = fakeTools(); process.env.KITTY_LISTEN_ON = 'unix:@test-12'; process.env.TEST_KITTY_PREFIX = 'unix:@test-'; // Not this host's Kitty.
  const id = add('Resume me', { tag: 'work' }), resume = 'a1234567-89ab-4cde-8fab-0123456789ab', title = '[work] Resume me';
  const shell = (extra = {}) => ({ id: 7, pid: 70, cmdline: ['/bin/bash'], at_prompt: true, last_reported_cmdline: '', foreground_processes: [{ pid: 70 }], ...extra });
  // The remote commands after the listing, up to the folder.
  const run = async (window: object, tab = {}, resumed = true, background = false) => {
    rmSync(tools.log, { force: true });
    process.env.TEST_KITTY_LS = JSON.stringify([{ tabs: [{ title: 'other', windows: [shell({ id: 6 })] }, { title, windows: [window], ...tab }] }]);
    assert.equal((await respond({ protocol: 1, operation: 'kitty', params: { id: Number(id), revision: store(s => s.get(id)).updated_at,
      directory: root, command: ['pi'], handoff: true, ...(resumed && { resume }), ...(background && { background }) } }, paths)).ok, true);
    return tools.calls().filter((args: string[]) => args[3] !== 'ls').map((args: string[]) => args.slice(3, args.includes('launch') ? args.indexOf(`--cwd=${root}`) : undefined));
  };
  const focus = ['focus-window', '--match=id:42'], inPane = (type: string) => ['launch', `--type=${type}`, '--match=window_id:7', '--next-to=id:7'];
  const replaced = [inPane('window'), ['send-text', '--match=id:7', '\\x04'], focus], fresh = [['launch', '--type=tab', `--tab-title=${title}`], focus];
  try {
    assert.deepEqual(await run(shell()), replaced);
    assert.deepEqual(await run(shell(), { title: `🤖 ${title}` }), replaced);
    process.env.TEST_KITTY_LS_AFTER = JSON.stringify([{ tabs: [{ title, windows: [shell({ last_reported_cmdline: 'vim' })] }] }]);
    assert.deepEqual(await run(shell()), [inPane('window'), focus], 'A shell used meanwhile stays open'); delete process.env.TEST_KITTY_LS_AFTER;
    assert.deepEqual(await run(shell({ at_prompt: false, cmdline: custom_command(['pi'], true) })), replaced, 'A failed Pi waiting for Enter');
    assert.deepEqual(await run(shell({ last_reported_cmdline: 'vim' })), [inPane('overlay-main'), focus], 'A used shell stays below');
    assert.deepEqual(await run(shell({ at_prompt: false, cmdline: ['vim'] })), fresh);
    assert.deepEqual(await run(shell({ foreground_processes: [{ pid: 70 }, { pid: 71 }] })), fresh);
    assert.deepEqual(await run(shell(), { groups: [{ windows: [7, 8] }] }), fresh, 'Covered by another pane');
    assert.deepEqual(await run(shell(), { title: 'renamed' }), fresh);
    assert.deepEqual(await run(shell(), {}, false), fresh, 'Only Resume');
    assert.deepEqual((await run(shell(), {}, true, true)).map(args => [args[0], args[2]]), [['kitten', '--type=tab']], 'A background Resume opens a new tab');
  } finally { delete process.env.TEST_KITTY_LS; delete process.env.TEST_KITTY_LS_AFTER; delete process.env.TEST_KITTY_PREFIX; }
});
test('launch arguments fill placeholders independently without changing fields or prompts', async () => {
  const id = add('Launch');
  const note = store(s => s.update_agent(id, { Model: 'one/opus:high' }, [], { expected_updated_at: s.get(id).updated_at }));
  const command = ['pi', '--model', '{launch:model}', '--thinking', '{launch:thinking}'];
  const expand = (options: object) => respond({ protocol: 1, operation: 'action_command', params: {
    id: Number(id), revision: note.updated_at, directory: root, command, handoff: true, prompt: '{field:Model}', ...options,
  } }, paths);
  const launchModel = 'two/org/astra', launchThinking = 'off';
  assert.deepEqual((await expand({})).result.command, ['pi']);
  assert.deepEqual((await expand({ launchModel })).result.command, ['pi', '--model', launchModel]);
  assert.deepEqual((await expand({ launchThinking })).result.command, ['pi', '--thinking', 'off']);
  const both = await expand({ launchModel, launchThinking });
  assert.deepEqual(both.result.command, ['pi', '--model', launchModel, '--thinking', 'off']);
  assert.equal(JSON.parse(both.result.launch).prompt, 'one/opus:high');
  assert.deepEqual((await expand({ launchModel, command: ['run', '--use={launch:model}', '{field:Model}'] })).result.command,
    ['run', '--use=two/org/astra', 'one/opus:high']);
  const defaults = ['pi', '--model', '{launch:model|sonnet}', '--thinking={launch:thinking|low}'];
  assert.deepEqual((await expand({ command: defaults })).result.command, ['pi', '--model', 'sonnet', '--thinking=low']);
  assert.deepEqual((await expand({ command: defaults, launchModel, launchThinking })).result.command, ['pi', '--model', launchModel, '--thinking=off']);
  // Only direct Pi starts opt into automatic arguments. Preserve ordinary action templates.
  const pi = async (command: string[], options: object) => (await expand({ command, piLaunch: true, ...options })).result.command;
  const legacy = ['pi', '--model', '{field:Model}', '{field:Child}'];
  assert.deepEqual(await pi(legacy, {}), ['pi', '--model', 'one/opus:high']);
  assert.deepEqual(await pi(legacy, { launchThinking }), ['pi', '--model', 'one/opus:high', '--thinking', 'off']);
  assert.deepEqual(await pi(legacy, { launchModel }), ['pi', '--model', launchModel]);
  assert.deepEqual(await pi(['pi'], { launchModel, launchThinking }), ['pi', '--model', launchModel, '--thinking', 'off']);
  assert.deepEqual(await pi(['pi', '--offline', '--provider', 'old', '{field:Child}'], { launchModel }),
    ['pi', '--offline', '--model', launchModel]);
  assert.deepEqual(await pi(['pi', '--model=old', '--offline', '--model', 'again', '{field:Child}', '--models', 'a,b', '--', '--thinking', 'text'], { launchModel, launchThinking }),
    ['pi', '--model', launchModel, '--offline', '--models', 'a,b', '--thinking', 'off', '--', '--thinking', 'text']);
  assert.deepEqual(await pi(['pi', '--thinking=high', '--pi-child'], { launchThinking }), ['pi', '--thinking', 'off', '--pi-child']);
  for (const bad of [{ piLaunch: 'yes' }, { launchModel: 'missing-provider' }, { launchThinking: 'none' }]) assert.equal((await expand(bad)).ok, false);
});
test('custom action commands expand to literal arguments, drop empty ones with their flag and run in the tab or come back', async () => {
  const tools = fakeTools(); process.env.KITTY_LISTEN_ON = 'unix:@explicit';
  const id = add('# Fix; $(touch bad)\nbody', { tag: 'work' });
  const note = store(s => s.update_agent(id, { PR: 'a b', Labels: ['x', 'y'] }, [], { expected_updated_at: s.get(id).updated_at }));
  const command = ['run', '--pr', '{field:PR}', '--labels={field:Labels}', '--branch', '{field:Branch}', '-v', '--', '{tag}/{id}', '{title}', '--x={field:Branch}', '{unknown}'];
  const params = { id: Number(id), revision: note.updated_at, directory: root, command, handoff: false };
  const expanded = ['run', '--pr', 'a b', '--labels=x,y', '-v', '--', `work/${id}`, 'Fix; $(touch bad)', '{unknown}'];
  const background = await respond({ protocol: 1, operation: 'action_command', params }, paths);
  assert.deepEqual(background, { protocol: 1, ok: true, result: { changed: false, id: Number(id), command: expanded, directory: root } });
  assert.equal(existsSync(tools.log), false);
  const handed = await respond({ protocol: 1, operation: 'action_command', params: { ...params, handoff: true, prompt: 'go' } }, paths);
  assert.deepEqual(JSON.parse(handed.result.launch), { task_id: Number(id), updated_at: note.updated_at, prompt: 'go' });
  // The folder, state and whole text are values too; text after `|` stands in for an empty one, in the prompt as well.
  const filled = await respond({ protocol: 1, operation: 'action_command', params: { ...params, handoff: true, prompt: 'PR {field:PR}, {field:Branch|none} in {folder}',
    command: ['run', '{folder}', '{state}', '--model', '{field:Model|sonnet}', '--branch', '{field:Branch|}', '{text}'] } }, paths);
  assert.deepEqual(filled.result.command, ['run', root, 'active', '--model', 'sonnet', '# Fix; $(touch bad)\nbody']);
  assert.equal(JSON.parse(filled.result.launch).prompt, `PR a b, none in ${root}`);
  assert.equal((await respond({ protocol: 1, operation: 'kitty', params }, paths)).ok, true);
  const launch = tools.calls()[1];
  assert.equal(launch.some((x: string) => x.startsWith('--env=PINOTE_LAUNCH_TASK=')), false);
  // The tab is named as it opens: a command that has already ended leaves nothing to rename, and that is no failure.
  assert.ok(launch.some((x: string) => x.startsWith('--tab-title=')));
  process.env.TEST_KITTY_FAIL = 'focus-window'; assert.equal((await respond({ protocol: 1, operation: 'kitty', params }, paths)).ok, true); delete process.env.TEST_KITTY_FAIL;
  const shell = launch.indexOf('/bin/sh');
  // The program is found on Pinote's PATH, not the tab's; one that is nowhere on it starts nothing.
  assert.deepEqual(launch.slice(shell), custom_command([join(tools.bin, 'run'), ...expanded.slice(1)], false));
  assert.match((await respond({ protocol: 1, operation: 'kitty', params: { ...params, command: ['absent-program'] } }, paths)).error.message, /cannot find absent-program on PATH/);
  // The tab's own command: literal arguments, the named program rather than a shell builtin or an option of env,
  // no task without the handoff, and a failure held until Enter.
  const tab = (command: string[], handoff = false) => { const [program, ...args] = custom_command(command, handoff); return spawnSync(program, args, { input: '\n', encoding: 'utf8', env: { PATH: process.env.PATH, PINOTE_LAUNCH_TASK: 'stale' } }); };
  assert.deepEqual([tab(['/usr/bin/printf', '%s|', '@selection', ':a', 'b c; $(id)']).stdout, tab(['/usr/bin/printf', '%s|', '@selection', ':a', 'b c; $(id)']).status], ['@selection|:a|b c; $(id)|', 0]);
  assert.equal(tab(['/usr/bin/printenv', 'PINOTE_LAUNCH_TASK']).stdout.split('\n')[0], ''); assert.equal(tab(['/usr/bin/printenv', 'PINOTE_LAUNCH_TASK'], true).stdout, 'stale\n');
  const failed = tab(['/bin/test', '1', '=', '2']); assert.equal(failed.status, 1); assert.match(failed.stdout, /\[exit status 1\] Press Enter to close\. $/);
  // A path may hold what a shell or env would read as its own: `=`, or a leading `-`.
  const odd = join(root, 'x=y', '-run'); mkdirSync(join(root, 'x=y')); writeFileSync(odd, '#!/bin/sh\necho ran "$1"\n', { mode: 0o700 });
  assert.equal(tab([odd, 'a=b']).stdout, 'ran a=b\n');
  // Nothing starts when the program itself is empty for the task, or the request is malformed.
  const before = tools.calls().length;
  assert.match((await respond({ protocol: 1, operation: 'kitty', params: { ...params, command: ['{field:Branch}', 'x'] } }, paths)).error.message, /no program/);
  for (const bad of [{ command: [] }, { command: [''] }, { command: ['a\0'] }, { command: Array(65).fill('a') }, { handoff: 'yes' }])
    assert.equal((await respond({ protocol: 1, operation: 'kitty', params: { ...params, ...bad } }, paths)).error.code, 'invalid');
  assert.equal(tools.calls().length, before);
});
test('focus_kitty focuses only the pane where a running Pi holds the task', { skip: !existsSync('/proc/self/environ') }, async () => {
  const tools = fakeTools(); process.env.KITTY_LISTEN_ON = 'unix:@test-12'; process.env.TEST_KITTY_PREFIX = 'unix:@test-'; // Not this host's Kitty.
  const id = Number(add('Task')), send = () => respond({ protocol: 1, operation: 'focus_kitty', params: { id } }, paths);
  const pi = spawn('sleep', ['60'], { env: process.env }); await once(pi, 'spawn');
  const pane = (window: number, task: number, name: string) => ({ id: window, user_vars: { pinote_task: String(task) }, foreground_processes: [{ pid: pi.pid, cmdline: [name] }] });
  const focused = () => tools.calls().filter((args: string[]) => args.includes('focus-window')).map((args: string[]) => args.slice(2));
  try {
    process.env.TEST_KITTY_LS = JSON.stringify([{ tabs: [{ windows: [pane(3, id + 1, 'pi'), pane(4, id, 'sh')] }] }]);
    assert.deepEqual((await send()).result, { found: false }); assert.deepEqual(focused(), []);
    process.env.TEST_KITTY_LS = JSON.stringify([{ tabs: [{ windows: [pane(3, id + 1, 'pi'), pane(4, id, 'sh')] }, { windows: [pane(5, id, 'pi')] }] }]);
    assert.deepEqual((await send()).result, { found: true }); assert.deepEqual(focused(), [['unix:@test-12', 'focus-window', '--match=id:5']]);
  } finally { pi.kill(); delete process.env.TEST_KITTY_LS; delete process.env.TEST_KITTY_PREFIX; }
});
test('duplicate_open copies only a task a running Pi in Kitty holds, with only the kept fields', async () => {
  const tools = fakeTools(); process.env.KITTY_LISTEN_ON = 'unix:@test-12'; process.env.TEST_KITTY_PREFIX = 'unix:@test-'; // Not this host's Kitty.
  const id = add('# Task\nbody', { tag: 'work' });
  const note = store(s => s.update_agent(id, { PRs: ['https://example.test/1'], Worktrees: ['/tmp/w'], Next: 'Review', Model: 'sonnet' }, [], { expected_updated_at: s.get(id).updated_at }));
  const send = (params = {}) => respond({ protocol: 1, operation: 'duplicate_open', params: { id: Number(id), revision: note.updated_at, keepFields: ['Model', 'Absent'], ...params } }, paths);
  // Stands in for Pi: its environment names the database. A Mac has no /proc, where the ID alone decides.
  const proc = existsSync('/proc/self/environ'); if (!proc) setPlatform('darwin');
  const holder = (data: string) => spawn('sleep', ['60'], { env: { ...process.env, XDG_DATA_HOME: data } });
  const pi = holder(process.env.XDG_DATA_HOME!), foreign = holder(join(root, 'other')); await Promise.all([pi, foreign].map(child => once(child, 'spawn')));
  const listed = (task: string, programs: string[], { pid } = pi) => { process.env.TEST_KITTY_LS = JSON.stringify([{ tabs: [{ windows: [{}, { user_vars: { pinote_task: task }, foreground_processes: programs.map(name => ({ pid, cmdline: [name, '-c'] })) }] }] }]); };
  const unchanged = { protocol: 1, ok: true, result: { changed: false, id } };
  try {
    assert.deepEqual(await send(), unchanged);
    listed(`${id}0`, ['pi']); assert.deepEqual(await send(), unchanged);
    listed(String(id), ['/bin/sh']); assert.deepEqual(await send(), unchanged, 'A crashed Pi leaves its marker behind');
    if (proc) { listed(String(id), ['/bin/sh', 'pi'], foreign); assert.deepEqual(await send(), unchanged, 'The same ID in another database'); }
    listed(String(id), ['/bin/sh', 'pi']);
    assert.equal((await send({ revision: 'old' })).error.code, 'conflict');
    assert.equal((await send({ keepFields: 'Model' })).error.code, 'invalid');
    assert.equal(store(s => s.notes({ all_states: true }).length), 1);
    const { result } = await send();
    const copy = store(s => s.get(BigInt(result.id)));
    assert.deepEqual([copy.text, copy.tag, copy.state, copy.agent_notes, copy.pi_sessions], [note.text, 'work', 'active', { Model: 'sonnet' }, []]);
    assert.deepEqual([result.changed, result.revision], [true, copy.updated_at]);
    assert.deepEqual(store(s => s.get(id)), note);
    process.env.TEST_KITTY_FAIL = 'ls'; assert.match((await send()).error.message, /remote control failed/); delete process.env.TEST_KITTY_FAIL;
    // Every reachable Kitty is asked, not only the one a launch would use.
    setPlatform('darwin'); delete process.env.KITTY_LISTEN_ON; process.env.TMPDIR = root; process.env.TEST_KITTY_PREFIX = `unix:${root}/`;
    const servers = [1, 2].map(pid => createServer().listen(join(root, `mykitty-${pid}`)));
    try {
      await Promise.all(servers.map(server => server.listening || once(server, 'listening')));
      listed(`${id}0`, ['pi']); assert.deepEqual(await send(), unchanged);
      assert.deepEqual(tools.calls().slice(-2).map((args: string[]) => args[2]), [1, 2].map(pid => `unix:${root}/mykitty-${pid}`));
    } finally { for (const server of servers) server.close(); }
    assert.equal(tools.calls().some((args: string[]) => args.includes('launch')), false);
  } finally { pi.kill(); foreign.kill(); delete process.env.TEST_KITTY_LS; delete process.env.TEST_KITTY_FAIL; delete process.env.TEST_KITTY_PREFIX; }
});
test('a field named with a | is still read, and values brought into the prompt keep to its rules', async () => {
  const id = add('Task');
  const note = store(s => s.update_agent(id, { 'QA|owner': 'me', Note: 'a\u202eb' + 'x'.repeat(3000) }, [], { expected_updated_at: s.get(id).updated_at }));
  const params = { id: Number(id), revision: note.updated_at, directory: root, handoff: true, prompt: '{field:Note}{field:Note}', command: ['run', '{field:QA|owner}', '{field:QA|nobody}'] };
  const { result } = await respond({ protocol: 1, operation: 'action_command', params }, paths);
  assert.deepEqual(result.command, ['run', 'me', 'nobody']);
  assert.equal(JSON.parse(result.launch).prompt, ('ab' + 'x'.repeat(3000)).repeat(2).slice(0, 4000));
});
function dispatchStandaloneAndManaged() {
  for (const manager of [false, true]) {
    if (manager) process.env.PI_SESSION_ID = 'manager';
    else delete process.env.PI_SESSION_ID;
    const task = store(s => s.add_note('# Review this task with a very long title', { tag: 'Project' }));
    store(s => s.set_tag_folder('Project', root));
    const assigned = store(s => s.agentAction(task.id, 'assign', task.updated_at));
    const result = spawnSync(process.execPath, ['--experimental-strip-types', resolve(import.meta.dirname, '../../src/cli-entry.ts'),
      'kitty', String(task.id), '--dispatch', '--expected-updated-at', assigned.updated_at], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
}
test('only manager dispatches and background launches keep the active Kitty tab and pane focused', async () => {
  const tools = fakeTools();
  process.env.KITTY_LISTEN_ON = 'unix:@explicit';
  dispatchStandaloneAndManaged();
  const calls = tools.calls();
  assert.deepEqual(calls.map(args => args[3]), ['ls', 'launch', 'focus-window', 'ls', 'kitten']);
  assert.ok(!calls[1].includes('--keep-focus'));
  for (const args of [calls[1], calls[4]]) {
    const handoff = args.find((arg: string) => arg.startsWith('--env=PINOTE_LAUNCH_TASK='));
    const { launch_id } = JSON.parse(handoff.slice('--env=PINOTE_LAUNCH_TASK='.length));
    assert.equal(args[args.indexOf('/bin/sh') + 3], `pinote-worker-${launch_id}`);
  }
  assert.deepEqual(calls[2].slice(3), ['focus-window', '--match=id:42']);
  assert.deepEqual(calls[4].slice(4, 6), [resolve(import.meta.dirname, '../../src/worker_tab.py'), '--type=tab']);
  assert.ok(calls[4].includes('--tab-title=🤖 [Project] Review this task with a very l'));
  const task = store(s => s.add_note('# Next step', { tag: 'Project' }));
  assert.ok((await respond({ protocol: 1, operation: 'kitty', params: { id: Number(task.id), revision: task.updated_at, directory: root, command: ['pi'], handoff: true, background: true } }, paths)).ok);
  assert.deepEqual(tools.calls().slice(5).map(args => args[3]), ['ls', 'kitten']); assert.ok(tools.calls()[6].includes('--tab-title=[Project] Next step'));
});
test('the worker kitten uses --keep-focus only when Kitty already has OS focus', t => {
  // Run the bundled handler's two paths without a display or a live Kitty.
  const result = spawnSync('python3', ['-I', '-c', `
import runpy, sys
from types import SimpleNamespace
from unittest.mock import Mock, call

sys.modules['kittens.tui.handler'] = SimpleNamespace(result_handler=lambda *, no_ui: lambda f: f)
sys.modules['kitty.fast_data_types'] = SimpleNamespace(current_focused_os_window_id=lambda: focused)
launch = runpy.run_path(sys.argv[1])['handle_result']
args = ['worker_tab.py', '--type=tab', '--location=first', '--tab-title=🤖 [Project] worker']
tab = SimpleNamespace(os_window_id=7)
boss = Mock(active_tab=tab)
boss.call_remote_control.return_value = '42'
focused = 7
assert launch(args, None, 1, boss) == '42'
assert boss.mock_calls == [call.call_remote_control(None, ('launch', '--keep-focus', *args[1:]))]
boss.reset_mock()
focused = 0
assert launch(args, None, 1, boss) == '42'
assert boss.mock_calls == [call.call_remote_control(None, ('launch', *args[1:])), call.set_active_tab(tab)]
`, resolve(import.meta.dirname, '../../src/worker_tab.py')], { encoding: 'utf8' });
  if (result.error && 'code' in result.error && result.error.code === 'ENOENT') return t.skip('No standalone Python for the Kitty stub');
  assert.equal(result.status, 0, result.stderr);
});
test('new Kitty windows start minimized and marked only for manager dispatches', async () => {
  const tools = fakeTools();
  dispatchStandaloneAndManaged();
  await sleep(300); // The fake Kitty window and remote control log independently.
  const calls = tools.calls(), windows = calls.filter(args => args[0] === '--session=none');
  const titles = ['[Project] Review this task with a very l', '🤖 [Project] Review this task with a very l'];
  assert.deepEqual(windows.map(args => args.includes('--start-as=minimized')), [false, true]);
  assert.deepEqual(windows.map(args => args.find((arg: string) => arg.startsWith('--title='))), titles.map(title => '--title=' + title));
  assert.deepEqual(calls.filter(args => args[3] === 'set-tab-title').map(args => args.at(-1)), titles);
});
test('Kitty new-window argv and unavailable tool/directory validation', async () => {
  const tools = fakeTools(), id = add('task'), note = store(s => s.get(id));
  assert.equal(await address(join(tools.bin, 'kitty')), null);
  await start_in_kitty(root, note, 'title', 'prompt', ['pi'], true); await sleep(300);
  const calls = tools.calls(), launch = calls.find((a: string[]) => a[0] === '--session=none');
  assert.ok(launch.includes('--listen-on=unix:@mykitty-{kitty_pid}')); assert.ok(launch.includes('--override=allow_remote_control=socket-only')); assert.ok(launch.includes('/usr/bin/env')); assert.equal(launch.at(-1), `:${join(tools.bin, 'pi')}`);
  await assert.rejects(() => start_in_kitty(join(root, 'absent'), note, 'title', 'prompt', ['pi'], true));
  process.env.TEST_KITTY_FAIL = 'set-tab-title'; // A window that closed with status 0 ran its command.
  await start_in_kitty(root, note, 'title', 'prompt', ['pi'], true);
  process.env.PATH = '/nonexistent'; await assert.rejects(() => start_in_kitty(root, note, 'title', 'prompt', ['pi'], true), /cannot find kitty and pi on PATH\. PATH: \/nonexistent$/);
  process.env.PATH = '/x'.repeat(10000); await assert.rejects(() => start_in_kitty(root, note, 'title', 'prompt', ['pi'], true), (error: Error) => error.message.length < 1200 && error.message.endsWith('…'));
});
test('Kitty on macOS finds pi in ~/.pi/agent/bin, passes PATH and reuses only private $TMPDIR sockets', async () => {
  const tools = fakeTools(), id = add('task'), note = store(s => s.get(id)), agent = join(process.env.HOME!, '.pi/agent/bin');
  mkdirSync(agent, { recursive: true }); mkdirSync(join(root, 'tmp'), { mode: 0o700 }); renameSync(join(tools.bin, 'pi'), join(agent, 'pi'));
  const temp = realpathSync(join(root, 'tmp')); // The host's temporary directory may be a symlink, as on macOS.
  symlinkSync(temp, join(root, 'tmp-link')); // Sockets use the resolved, checked directory.
  process.env.PATH = tools.bin; process.env.TMPDIR = join(root, 'tmp-link/'); process.env.DISPLAY = ':0'; process.env.TEST_KITTY_PREFIX = `unix:${temp}/`;
  process.env.KITTY_LISTEN_ON = 'unix:@stale'; // An unreachable explicit address still finds the running Kitty.
  const server = createServer(); await new Promise<void>(done => server.listen(join(temp, 'mykitty-1'), done));
  setPlatform('darwin');
  try {
    await start_in_kitty(root, note, 'title', 'prompt', ['pi'], true);
    let calls = tools.calls(); assert.deepEqual(calls.slice(0, 2), [['@', '--to', 'unix:@stale', 'ls'], ['@', '--to', `unix:${temp}/mykitty-1`, 'ls']]); delete process.env.KITTY_LISTEN_ON; calls = calls.slice(1);
    assert.deepEqual(calls[1].slice(2, 5), [`unix:${temp}/mykitty-1`, 'launch', '--type=tab']); assert.ok(calls[1].includes(`--env=PATH=${tools.bin}`)); assert.equal(calls[1].at(-1), `:${join(agent, 'pi')}`);
    chmodSync(temp, 0o777); rmSync(tools.log); // A shared directory is neither searched nor used.
    await assert.rejects(() => start_in_kitty(root, note, 'title', 'prompt', ['pi'], true), /needs TMPDIR to be a private directory/); assert.equal(existsSync(tools.log), false);
    chmodSync(temp, 0o700); await new Promise(done => server.close(done));
    await start_in_kitty(root, note, 'title', 'prompt', ['pi'], true); await sleep(300);
    calls = tools.calls(); assert.equal(calls.some((a: string[]) => a[3] === 'ls'), false);
    assert.ok(calls.find((a: string[]) => a[0] === '--session=none').includes(`--listen-on=unix:${temp}/mykitty-{kitty_pid}`));
    assert.match(calls.find((a: string[]) => a[0] === '@')[2], new RegExp(`^unix:${temp}/mykitty-\\d+$`)); // Fake processes log in any order.
  } finally { server.close(); }
});
test('bridge Kitty headings, stale revisions and unknown partial launch outcomes', async () => {
  const tools = fakeTools(); process.env.KITTY_LISTEN_ON = 'unix:@explicit';
  const tabName = () => tools.calls().at(-2).find((x: string) => x.startsWith('--tab-title=')).slice('--tab-title='.length);
  for (const [text, tag, expected] of [['# kitty tab name\n- keep source', 'pinote', '[pinote] kitty tab name'], ['   ######\t' + 'x'.repeat(40), null, 'x'.repeat(30)], ['#hashtag', 'Tag', '[Tag] #hashtag'], ['####### literal', null, '####### literal'], ['C# issue #42', null, 'C# issue #42']] as const) {
    const id = add(text, { tag }), note = store(s => s.get(id));
    const params = { id: Number(id), revision: note.updated_at, directory: root, command: ['pi'], handoff: true };
    const result = await respond({ protocol: 1, operation: 'kitty', params }, paths); assert.equal(result.ok, true);
    assert.equal(tabName(), expected); assert.deepEqual(store(s => s.get(id)), note);
    assert.equal((await respond({ protocol: 1, operation: 'kitty', params: { ...params, revision: 'old' } }, paths)).error.code, 'conflict');
    process.env.TEST_KITTY_FAIL = 'launch'; const failed = await respond({ protocol: 1, operation: 'kitty', params }, paths); assert.equal(failed.error.code, 'unknown'); assert.match(failed.error.message, /uncertain \(Kitty remote control failed at unix:@explicit: Error: simulated failure\)\. Check the tab/); delete process.env.TEST_KITTY_FAIL;
  }
  // A configured tab name: {title} is uncut, {title:N} keeps N characters, other braces stay literal.
  const long = add('# ' + 'y'.repeat(40) + '\nbody', { tag: 'os' }), longNote = store(s => s.get(long));
  for (const [tabTitle, expected] of [['{tag}{title}', '[os] ' + 'y'.repeat(40)], ['#{id} {title:5} {other}', `#${long} yyyyy {other}`], ['  {tag}  ', '[os]'], ['{title}'.repeat(32), 'y'.repeat(1024)]]) {
    const params = { id: Number(long), revision: longNote.updated_at, directory: root, command: ['pi'], handoff: true, tabTitle };
    assert.equal((await respond({ protocol: 1, operation: 'kitty', params }, paths)).ok, true); assert.equal(tabName(), expected);
  }
  // Electron's start prompt reaches Pi's launch handoff; without one, the default is drafted.
  const handoff = () => JSON.parse(tools.calls().filter((a: string[]) => a[3] === 'launch').at(-1).find((x: string) => x.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length)).prompt;
  for (const prompt of ['Check scope\n🌱', '', '🌱'.repeat(4000)]) {
    assert.equal((await respond({ protocol: 1, operation: 'kitty', params: { id: Number(long), revision: longNote.updated_at, directory: root, command: ['pi'], handoff: true, prompt } }, paths)).ok, true); assert.equal(handoff(), prompt);
  }
  assert.equal((await respond({ protocol: 1, operation: 'kitty', params: { id: Number(long), revision: longNote.updated_at, directory: root, command: ['pi'], handoff: true } }, paths)).ok, true); assert.equal(handoff(), 'is task clear?');
  const launches = tools.calls().length;
  for (const prompt of ['\x1b[31m', '\u202e', '\u200e', '\u061c', '🌱'.repeat(4001), 42])
    assert.equal((await respond({ protocol: 1, operation: 'kitty', params: { id: Number(long), revision: longNote.updated_at, directory: root, command: ['pi'], handoff: true, prompt } }, paths)).error.code, 'invalid');
  for (const tabTitle of ['', '   ', 'a\tb', '‮{title}', 'x'.repeat(257), 42])
    assert.equal((await respond({ protocol: 1, operation: 'kitty', params: { id: Number(long), revision: longNote.updated_at, directory: root, command: ['pi'], handoff: true, tabTitle } }, paths)).error.code, 'invalid');
  assert.equal(tools.calls().length, launches);
  const id = add('task'), note = store(s => s.get(id)); process.env.TEST_KITTY_FAIL = 'yes';
  // Nothing launches when the Kitty at the explicit address rejects the command.
  assert.deepEqual((await respond({ protocol: 1, operation: 'kitty', params: { id: Number(id), revision: note.updated_at, directory: root, command: ['pi'], handoff: true } }, paths)).error, { code: 'invalid', message: 'Kitty remote control failed at unix:@explicit: Error: simulated failure' });
  assert.equal(tools.calls().length, launches + 1); delete process.env.TEST_KITTY_FAIL; process.env.TEST_KITTY_PREFIX = 'unix:@mykitty-';
  // An unreachable explicit address, such as one inherited from a Kitty that has exited, falls back to a new window.
  assert.equal((await respond({ protocol: 1, operation: 'kitty', params: { id: Number(id), revision: note.updated_at, directory: root, command: ['pi'], handoff: true } }, paths)).ok, true); await sleep(300);
  const fallback = tools.calls().slice(launches + 1);
  assert.deepEqual(fallback[0], ['@', '--to', 'unix:@explicit', 'ls']); assert.ok(fallback.some((a: string[]) => a[0] === '--session=none')); assert.equal(fallback.some((a: string[]) => a.includes('launch')), false);
});
test('interruption preserves signal status and prevents later Kitty launch steps', async () => {
  const tools = fakeTools(); process.env.KITTY_LISTEN_ON = 'unix:@explicit'; process.env.TEST_KITTY_DELAY_LS = 'yes';
  const id = add('task'), note = store(s => s.get(id));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', resolve('src/bridge-entry.ts')], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = ''; child.stdout.on('data', data => { output += data; }); child.stderr.resume();
  child.stdin.end(JSON.stringify({ protocol: 1, operation: 'kitty', params: { id: Number(id), revision: note.updated_at, directory: root, command: ['pi'], handoff: true } }));
  const deadline = performance.now() + 5000;
  while (!existsSync(tools.log) && performance.now() < deadline) await sleep(10);
  assert.equal(existsSync(tools.log), true); child.kill('SIGTERM');
  const [code, signal] = await once(child, 'exit'); assert.equal(code, 143); assert.equal(signal, null);
  assert.equal(JSON.parse(output).error.code, 'unknown'); assert.equal(tools.calls().some((args: string[]) => args.includes('launch')), false);
});
