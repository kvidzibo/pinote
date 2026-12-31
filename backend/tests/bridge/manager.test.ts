import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { beforeEach, afterEach, test } from 'node:test';
import { LocalStore } from '../../../pi/extension/local-store.ts';
import { respond } from '../../src/bridge.ts';
import { discoverPaths, withDisplayLock, type Paths } from '../../src/runtime.ts';
import { Store } from '../../src/store.ts';
import { restoreEnv } from '../environment.ts';

let root: string, paths: Paths, saved: NodeJS.ProcessEnv, bin: string, log: string;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' }); // Never look up real macOS tools.
  saved = { ...process.env };
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pinote-manager-')));
  bin = join(root, 'bin'); log = join(root, 'kitty.log'); mkdirSync(bin);
  Object.assign(process.env, { HOME: root, TMPDIR: root, PATH: bin, XDG_DATA_HOME: join(root, 'data'),
    XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'),
    PI_CODING_AGENT_DIR: join(root, 'agent'), TEST_KITTY_LOG: log });
  for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'KITTY_LISTEN_ON', 'TEST_KITTY_FAIL']) delete process.env[name];
  paths = discoverPaths();
});
const calls = (): string[][] => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  restoreEnv(saved);
  rmSync(root, { recursive: true, force: true });
});
const request = (params: unknown) => ({ protocol: 1, operation: 'manager', params });
const manager = (action: string) => respond(request({ action }), paths);
function bridgeProcess(action: string) {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', resolve(import.meta.dirname, '../../src/bridge-entry.ts')],
    { input: JSON.stringify(request({ action })), encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
const status = (state: string, occupied = 0, max_parallel = 3, waiting = 0) => ({ protocol: 1, ok: true, result: { state, occupied, max_parallel, waiting } });
const withStore = <T>(action: (store: Store) => T): T => {
  const store = new Store(paths.database); try { return action(store); } finally { store.close(); }
};
const managerState = () => {
  const local = LocalStore.open(paths.database, false)!; try { return local.managerState(); } finally { local.close(); }
};

function fakeKitty() {
  writeFileSync(join(bin, 'kitty'), `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
const log = process.env.TEST_KITTY_LOG;
fs.appendFileSync(log, JSON.stringify(args) + '\\n');
// The bridge probes readiness in a separate process that can start before the detached window.
if (args[3] === 'set-tab-title' && !fs.readFileSync(log, 'utf8').includes('"--session=none"')) process.exit(1);
if (args[3] && args[3] === process.env.TEST_KITTY_FAIL) {
  process.stderr.write('Error: simulated failure\\n'); process.exit(1);
}
if (args[3] === 'launch') console.log('42');
if (args[3] === 'ls') console.log('[]');
`, { mode: 0o700 });
  writeFileSync(join(bin, 'pi'), '#!/bin/sh\nexit 99\n', { mode: 0o700 });
}

test('manager validates actions before touching a fresh profile; status does not create it', async () => {
  for (const params of [{}, { action: 'close' }, { action: false }, { action: 'start', command: ['other'] },
    { action: 'start', directory: '/tmp' }, { action: 'focus', token: randomUUID() }]) {
    assert.equal((await respond(request(params), paths)).error.code, 'invalid');
  }
  assert.deepEqual(bridgeProcess('status'), status('stopped'));
  assert.equal(existsSync(paths.data), false);
  assert.equal(existsSync(paths.state), false);
  assert.deepEqual(calls(), []);
});

test('status uses profile-wide slot and waiting counts without creating a local manager store', async () => {
  withStore(store => {
    store.executions(7);
    for (const [text, state] of [['active work', 'working'], ['first reply', 'needs_input'], ['second reply', 'needs_input']]) {
      const id = store.add(text, { assign: true });
      store.agentAction(id, 'work', store.get(id).updated_at);
      if (state === 'needs_input') store.agentAction(id, 'needs_input', store.get(id).updated_at, text);
    }
    const reserved = store.add('reservation', { assign: true });
    store.reserveDispatch(reserved, store.get(reserved).updated_at, randomUUID());
    store.add('plain assignment', { assign: true });
  });
  assert.deepEqual(await manager('status'), status('stopped', 4, 7, 2));
  assert.equal(existsSync(paths.database + '.local.db'), false);
  assert.deepEqual(calls(), []);
});

test('start reserves once, launches fixed Pi argv in an existing Kitty and focuses by token; stop never closes Kitty', async () => {
  fakeKitty(); process.env.KITTY_LISTEN_ON = 'unix:@existing';
  process.env.PATH = `${join(root, 'preferred')}:${bin}`;
  const [started, duplicate] = await Promise.all([manager('start'), manager('start')]);
  assert.deepEqual(started, status('starting'));
  assert.equal(duplicate.error.code, 'busy');
  const { token } = managerState(); assert.ok(token);
  const launch = calls().find(args => args[3] === 'launch')!;
  assert.ok(launch.includes('--type=tab'));
  assert.ok(launch.includes('--tab-title=Pinote Queue Manager'));
  assert.ok(!launch.includes('--keep-focus'));
  assert.ok(calls().some(args => args[3] === 'focus-window'));
  assert.ok(launch.includes('--location=first'));
  assert.ok(launch.includes('--cwd=/'));
  assert.ok(launch.includes(`:PATH=${process.env.PATH}:${dirname(process.execPath)}`));
  assert.ok(launch.includes(`:PINOTE_QUEUE_MANAGER=${token}`));
  assert.ok(launch.includes(`:XDG_DATA_HOME=${dirname(paths.data)}`));
  assert.equal(launch.some(arg => arg.startsWith('--env=PINOTE_LAUNCH_TASK')), false);
  assert.equal(launch.at(-1), `:${join(bin, 'pi')}`);
  assert.equal(calls().filter(args => args[3] === 'launch').length, 1);
  assert.deepEqual(await manager('focus'), status('starting'));
  assert.deepEqual(calls().at(-1), ['@', '--to', 'unix:@existing', 'focus-tab', `--match=cmdline:PINOTE_QUEUE_MANAGER=${token}`]);
  const beforeStop = calls().length;
  await withDisplayLock(paths, false, async () => {
    assert.equal((await manager('stop')).error.code, 'busy', 'dispatch holds the same lock');
    assert.equal(managerState().token, token);
  });
  assert.deepEqual(await manager('stop'), status('stopped'));
  assert.deepEqual(await manager('status'), status('stopped'));
  assert.equal((await manager('focus')).ok, false);
  assert.equal(calls().length, beforeStop);
});

function reserve(session: string) {
  return withStore(store => {
    const id = store.add('managed task', { assign: true }), launchId = randomUUID();
    store.reserveDispatch(id, store.get(id).updated_at, launchId, session);
    return { id, launchId };
  });
}

test('a disconnected manager starts fresh with only queued assignments', async () => {
  fakeKitty(); process.env.KITTY_LISTEN_ON = 'unix:@existing';
  assert.deepEqual(await manager('start'), status('starting'));
  const { token } = managerState(); assert.ok(token);
  const local = LocalStore.open(paths.database)!;
  try {
    assert.ok(local.connectManager(token, randomUUID()));
    local.disconnectManager(token, false);
    withStore(store => store.add('queued task', { assign: true }));
    assert.deepEqual(await manager('status'), status('stopped'));
    assert.deepEqual(await manager('start'), status('starting'));
    const next = local.managerState();
    assert.equal(next.session, null);
    assert.equal(calls().filter(args => args[3] === 'launch').at(-1)!.at(-1), `:${join(bin, 'pi')}`);
    assert.ok(local.connectManager(next.token!, randomUUID()));
  } finally { local.close(); }
});

function pastWorker(local: LocalStore, session: string, task: number) {
  const key = { launch_id: randomUUID(), worker_session: randomUUID() };
  local.reserve(key.launch_id, task, 'assigned', session);
  assert.ok(local.bind(key, task, 'assigned'));
  local.finish(key, 'response', 'Report', 'working');
  local.finish(key, 'interrupted');
  local.detached(key, 'busy');
  local.detached(key, 'settled');
  local.response(task, session);
  local.retire(key.launch_id);
  return key;
}

for (const queued of [false, true])
test(`old exits with an ${queued ? 'unreserved assignment' : 'empty queue'} start a fresh Manager across restarts`, async () => {
  fakeKitty(); process.env.KITTY_LISTEN_ON = 'unix:@existing';
  await manager('start');
  const local = LocalStore.open(paths.database)!, session = randomUUID();
  try {
    const token = managerState().token!;
    assert.ok(local.connectManager(token, session));
    const tasks = [1399, 1417, 1424, 1428];
    const keys = tasks.map(id => pastWorker(local, session, id));
    for (const key of keys) local.finish(key, 'exited');
    assert.deepEqual(await manager('status'), status('running'));
    assert.deepEqual(local.notifications(session).map(event => event.task_id), tasks);
    local.disconnectManager(token, false);
    if (queued) withStore(store => store.add('new assignment', { assign: true }));
    // Start must reconcile even if no toolbar status was requested first.
    if (!queued) {
      assert.deepEqual(bridgeProcess('status'), status('stopped'));
      assert.deepEqual(local.notifications(session), []);
      assert.deepEqual(bridgeProcess('status'), status('stopped'));
    }
    assert.deepEqual(bridgeProcess('start'), status('starting'));
    assert.equal(managerState().session, null);
    assert.equal(calls().filter(args => args[3] === 'launch').at(-1)!.at(-1), `:${join(bin, 'pi')}`);
    assert.deepEqual(local.notifications(session), []);
    for (const key of keys) assert.equal(local.inspect(key.launch_id, session)?.last_outcome, 'exited');
    assert.ok(local.connectManager(managerState().token!, randomUUID()));
  } finally { local.close(); }
});

test('a late retired exit stays quiet across stop and replacement without releasing the new reservation', async () => {
  fakeKitty(); process.env.KITTY_LISTEN_ON = 'unix:@existing';
  await manager('start');
  const local = LocalStore.open(paths.database)!, session = randomUUID(), replacement = randomUUID();
  try {
    assert.ok(local.connectManager(managerState().token!, session));
    const { id, launchId } = reserve(session);
    const old = { launch_id: launchId, worker_session: randomUUID() };
    local.reserve(launchId, Number(id), 'assigned', session);
    assert.ok(local.bind(old, Number(id), 'assigned'));
    withStore(store => {
      store.agentAction(id, 'work', store.get(id).updated_at, undefined, { launchId, piSessionId: old.worker_session, boundManager: session });
      store.agentAction(id, 'complete', store.get(id).updated_at, 'Done', { manager: session });
    });
    local.finish(old, 'error');
    local.retire(launchId);
    assert.deepEqual(await manager('stop'), status('disconnected'));
    // Explicit replacement, not Request changes, releases this ownership.
    withStore(store => store.agentAction(id, 'requeue', store.get(id).updated_at));
    assert.deepEqual(await manager('status'), status('stopped'));
    assert.equal(local.inspect(launchId, session)?.last_outcome, 'error');
    assert.deepEqual(bridgeProcess('start'), status('starting'));
    assert.ok(local.connectManager(managerState().token!, replacement));
    const next = randomUUID();
    withStore(store => {
      store.reserveDispatch(id, store.get(id).updated_at, next, replacement);
    });
    local.finish(old, 'exited');
    local.finish(old, 'exited');
    assert.deepEqual(local.notifications(session).map(e => e.outcome), ['error']);
    assert.equal(local.inspect(launchId, session)?.unread, 2);
    assert.deepEqual(local.response(Number(id), session)?.events.map(e => e.outcome), ['error', 'exited']);
    assert.deepEqual(bridgeProcess('stop'), status('disconnected', 1));
    assert.deepEqual(bridgeProcess('start'), status('starting', 1));
    assert.equal(managerState().session, replacement);
    assert.equal(withStore(store => store.get(id).agent_status), 'assigned');
  } finally { local.close(); }
});

test('mixed queue keeps current exits and other events, even when the old launch was for the same task', async () => {
  fakeKitty(); process.env.KITTY_LISTEN_ON = 'unix:@existing';
  await manager('start');
  const local = LocalStore.open(paths.database)!, session = randomUUID(), other = randomUUID();
  try {
    const token = managerState().token!;
    assert.ok(local.connectManager(token, session));
    const { id, launchId } = reserve(session);
    local.finish(pastWorker(local, other, 42), 'exited');
    local.finish(pastWorker(local, session, Number(id)), 'exited');
    const key = { launch_id: launchId, worker_session: randomUUID() };
    local.reserve(launchId, Number(id), 'assigned', session);
    assert.ok(local.bind(key, Number(id), 'assigned'));
    withStore(store => {
      store.agentAction(id, 'work', store.get(id).updated_at, undefined, { launchId, piSessionId: key.worker_session, boundManager: session });
      store.add('unreserved', { assign: true });
    });
    local.finish(key, 'interrupted', 'Paused', 'working');
    assert.deepEqual(await manager('stop'), status('disconnected', 1));
    assert.deepEqual(local.notifications(session).map(e => e.outcome), ['interrupted']);
    local.finish(key, 'exited');
    assert.deepEqual(bridgeProcess('status'), status('disconnected'));
    assert.deepEqual(bridgeProcess('start'), status('starting'));
    assert.equal(managerState().session, session);
    assert.deepEqual(calls().filter(args => args[3] === 'launch').at(-1)!.slice(-2), [':--session-id', `:${session}`]);
    assert.deepEqual(local.notifications(session).map(e => e.outcome), ['interrupted', 'exited']);
    assert.deepEqual(local.notifications(other).map(e => e.outcome), ['exited']);
    assert.equal(withStore(store => store.get(id).agent_status), 'working');
  } finally { local.close(); }
});

test('a disconnected manager resumes its own worker waiting for input with a fresh token', async () => {
  fakeKitty(); process.env.KITTY_LISTEN_ON = 'unix:@existing';
  assert.deepEqual(await manager('start'), status('starting'));
  const { token } = managerState(); assert.ok(token);
  const session = randomUUID(), local = LocalStore.open(paths.database, false)!;
  try {
    assert.equal(local.connectManager(token, session), true);
    assert.deepEqual(await manager('status'), status('running'));
    assert.equal((await manager('start')).error.code, 'busy');
    const { id, launchId } = reserve(session);
    withStore(store => {
      store.agentAction(id, 'work', store.get(id).updated_at, undefined, { launchId, piSessionId: randomUUID(), boundManager: session });
      store.agentAction(id, 'needs_input', store.get(id).updated_at, 'Which OS?', { manager: session });
    });
    local.disconnectManager(token, false);
    assert.deepEqual(await manager('status'), status('disconnected', 1, 3, 1));
    assert.deepEqual(await manager('start'), status('starting', 1, 3, 1));
    const resumed = local.managerState(); assert.ok(resumed.token); assert.notEqual(resumed.token, token);
    assert.equal(resumed.session, session);
    const launch = calls().filter(args => args[3] === 'launch').at(-1)!;
    assert.ok(launch.includes(`:PINOTE_QUEUE_MANAGER=${resumed.token}`));
    assert.ok(launch.includes('--location=first'));
    assert.deepEqual(launch.slice(-3), [`:${join(bin, 'pi')}`, ':--session-id', `:${session}`]);
    assert.ok(local.connectManager(resumed.token, session));
    withStore(store => store.agentAction(id, 'reply', store.get(id).updated_at, 'Linux'));
    assert.deepEqual(await manager('stop'), status('disconnected', 1));
    // Start must recheck ownership even if the last status still offered Resume.
    withStore(store => store.agentAction(id, 'requeue', store.get(id).updated_at));
    reserve(randomUUID());
    assert.deepEqual(await manager('start'), status('starting', 1));
    assert.equal(local.managerState().session, null);
    assert.ok(!calls().filter(args => args[3] === 'launch').at(-1)!.includes(':--session-id'));
  } finally { local.close(); }
});

const add = (assign = true) => respond({ protocol: 1, operation: 'add', params: { text: 'another task', tag: null, assign } }, paths);
const launches = () => calls().filter(args => args[3] === 'launch');
function connected() {
  fakeKitty(); process.env.KITTY_LISTEN_ON = 'unix:@existing';
  withStore(() => {});
  const local = LocalStore.open(paths.database, true)!, session = randomUUID();
  const { token } = local.startManager();
  assert.ok(local.connectManager(token, session));
  return { local, session, token };
}

test('assignment does not opt in, replace a running manager or undo Stop even with resumable work', async () => {
  assert.ok((await add()).ok);
  assert.equal(existsSync(paths.database + '.local.db'), false);
  const { local, session, token } = connected();
  try {
    assert.ok((await add()).ok);
    assert.equal(managerState().token, token);
    assert.deepEqual(local.queueNotices(paths.database, session, token).map(n => n.task_id), [1, 2]);
    reserve(session);
    assert.deepEqual(await manager('stop'), status('disconnected', 1));
    assert.ok((await add()).ok);
    assert.equal(managerState().state, 'stopped');
    assert.deepEqual(calls(), []);
  } finally { local.close(); }
});

test('assigning an existing task after disconnect launches once, fresh without owned work', async () => {
  const { local, token } = connected();
  try {
    local.disconnectManager(token, false);
    reserve(randomUUID()); // Not this manager's worker.
    const { id } = (await add(false)).result;
    const assign = (revision: string) => respond({ protocol: 1, operation: 'agent_action',
      params: { action: 'assign', id: Number(id), revision } }, paths);
    assert.equal((await assign('stale')).error.code, 'conflict');
    assert.deepEqual(calls(), []);
    const saved = await assign(withStore(store => store.get(id).updated_at));
    assert.equal(saved.result.managerWake, 'started');
    assert.equal(saved.result.revision, withStore(store => store.get(id).updated_at));
    assert.ok((await add()).ok);
    assert.equal(launches().length, 1);
    assert.equal(launches()[0].at(-1), ':' + join(bin, 'pi'));
    const next = managerState();
    assert.equal(next.state, 'starting');
    assert.equal(next.session, null);
    assert.ok(local.connectManager(next.token!, randomUUID()));
  } finally { local.close(); }
});

test('assign on create after a missed heartbeat resumes the owner of a reserved launch', async t => {
  const { local, token, session } = connected();
  try {
    reserve(session);
    const expired = Date.now() + 60_000;
    t.mock.method(Date, 'now', () => expired);
    assert.equal((await add()).result.managerWake, 'started');
    const next = managerState();
    assert.notEqual(next.token, token);
    assert.deepEqual(launches()[0].slice(-2), [':--session-id', ':' + session]);
    assert.ok(!local.heartbeat(token, session));
    assert.ok(local.connectManager(next.token!, session));
    assert.ok((await add()).ok);
    assert.equal(launches().length, 1);
  } finally { local.close(); }
});

for (const action of ['changes', 'requeue']) test(`${action} reconnects according to ownership after the assignment`, async () => {
  const { local, token, session } = connected();
  try {
    const { id, launchId } = reserve(session);
    const revision = withStore(store => {
      store.agentAction(id, 'work', store.get(id).updated_at, undefined, { launchId, piSessionId: randomUUID(), boundManager: session });
      return store.agentAction(id, 'complete', store.get(id).updated_at, 'Ready', { manager: session }).updated_at;
    });
    local.disconnectManager(token, false);
    const saved = await respond({ protocol: 1, operation: 'agent_action',
      params: { action, id: Number(id), revision, ...(action === 'changes' && { message: 'Please revise' }) } }, paths);
    assert.equal(saved.result.managerWake, 'started');
    assert.equal(withStore(store => store.get(id).agent_status), 'assigned');
    assert.equal(launches().length, 1);
    // Corrections keep the review worker; a reset detaches it.
    assert.equal(managerState().session, action === 'changes' ? session : null);
  } finally { local.close(); }
});

test('a failed reconnect leaves the assignment saved and a later assignment can reconnect', async () => {
  const { local, token } = connected();
  try {
    local.disconnectManager(token, false);
    rmSync(join(bin, 'pi'));
    const saved = await add();
    assert.equal(saved.result.managerWake, 'failed');
    assert.equal(withStore(store => store.get(saved.result.id).agent_status), 'assigned');
    assert.equal(managerState().state, 'disconnected');
    // Trying the toolbar while Pi is still unavailable must not act as Stop.
    assert.equal((await manager('start')).error.code, 'invalid');
    assert.equal(managerState().state, 'disconnected');
    fakeKitty();
    assert.equal((await add()).result.managerWake, 'started');
    assert.equal(launches().length, 1);
  } finally { local.close(); }
});

test('an uncertain reconnect is not repeated even after the handoff expires', async t => {
  const { local, token, session } = connected();
  try {
    reserve(session);
    local.disconnectManager(token, false);
    process.env.TEST_KITTY_FAIL = 'launch';
    const saved = await add();
    assert.equal(saved.result.managerWake, 'uncertain');
    assert.equal(withStore(store => store.get(saved.result.id).agent_status), 'assigned');
    assert.equal(managerState().state, 'starting');
    assert.ok((await add()).ok);
    const expired = Date.now() + 130_000;
    t.mock.method(Date, 'now', () => expired);
    assert.equal(managerState().state, 'disconnected');
    assert.ok((await add()).ok);
    assert.equal(launches().length, 1);
  } finally { local.close(); }
});

function setupPreset() {
  fakeKitty(); process.env.KITTY_LISTEN_ON = 'unix:@existing';
  const dir = join(root, 'config/pinote'), context = join(root, 'agent/extensions/pi-context/bin');
  mkdirSync(dir, { recursive: true }); mkdirSync(context, { recursive: true });
  writeFileSync(join(dir, 'config.toml'), '[gui]\nmanager_preset = "My Manager"\n');
  return join(context, 'pi-context.js');
}

test('a configured queue preset is resolved anew on start and resume, without a shell wrapper', async () => {
  const planner = setupPreset();
  const args = ['-e', '/path with spaces/verify.ts', '--tools', 'read,bash', '--no-extensions', '-e', '/pinote.ts'];
  const configure = (fingerprint: string) => writeFileSync(planner, `
    if (process.cwd() !== '/' || process.argv[2] !== 'launch' || process.argv[3] !== '--preset=My Manager') process.exit(1);
    console.log(JSON.stringify({ args: ${JSON.stringify(args)}, env: {
      PI_CONTEXT_PRESET: 'My Manager', PI_CONTEXT_FINGERPRINT: '${fingerprint}', OTHER: 'not forwarded'
    }}));`);
  const session = randomUUID();
  for (const [index, fingerprint] of ['a'.repeat(64), 'b'.repeat(64)].entries()) {
    configure(fingerprint);
    if (index) reserve(session);
    assert.deepEqual(await manager('start'), status('starting', index));
    const launch = calls().filter(call => call[3] === 'launch').at(-1)!;
    assert.ok(launch.includes(':PI_CONTEXT_PRESET=My Manager'));
    assert.ok(launch.includes(`:PI_CONTEXT_FINGERPRINT=${fingerprint}`));
    assert.ok(launch.includes(`:PI_CODING_AGENT_DIR=${join(root, 'agent')}`));
    assert.ok(!launch.includes(':OTHER=not forwarded'));
    const pi = `:${join(bin, 'pi')}`;
    assert.deepEqual(launch.slice(launch.indexOf(pi)), [pi, ...(index ? [':--session-id', ':' + session] : []),
      ...args.map(arg => ':' + arg), ':--models', ':']);
    const local = LocalStore.open(paths.database)!;
    try {
      assert.ok(local.connectManager(managerState().token!, session));
      local.disconnectManager(managerState().token!, false);
    } finally { local.close(); }
  }
});

test('a Manager preset with normal extension discovery keeps Pi’s configured model list', async () => {
  const planner = setupPreset();
  writeFileSync(planner, `console.log(JSON.stringify({
    env: { PI_CONTEXT_PRESET: 'My Manager', PI_CONTEXT_FINGERPRINT: 'a'.repeat(64) },
    args: ['-e', '/verify.ts', '--tools', 'read,bash']
  }))`);
  assert.deepEqual(await manager('start'), status('starting'));
  const launch = calls().find(call => call[3] === 'launch')!;
  assert.ok(!launch.includes(':--models'));
});

test('missing or invalid preset plans cancel the reservation instead of launching ordinary Pi', async () => {
  const planner = setupPreset();
  for (const script of [undefined, 'console.log("invalid")', `console.log(JSON.stringify({
    env: { PI_CONTEXT_PRESET: 'My Manager', PI_CONTEXT_FINGERPRINT: 'a'.repeat(64) },
    args: ['-e', '/verify.ts', '--tools', 'read,bash', '--session-id', 'other']
  }))`]) {
    if (script) writeFileSync(planner, script);
    assert.equal((await manager('start')).error.code, 'invalid');
    assert.deepEqual(await manager('status'), status('stopped'));
    assert.deepEqual(calls(), []);
  }
});

test('a new Kitty window passes the handoff only to its first command', () => {
  fakeKitty();
  assert.deepEqual(bridgeProcess('start'), status('starting'));
  const { token } = managerState(); assert.ok(token);
  const launch = calls().find(args => args[0] === '--session=none');
  assert.ok(launch, 'Kitty recorded the new window launch');
  assert.ok(launch.includes('--directory=/'));
  assert.ok(launch.includes('--title=Pinote Queue Manager'));
  assert.ok(!launch.includes('--start-as=minimized'));
  assert.ok(launch.includes(`:PINOTE_QUEUE_MANAGER=${token}`));
  assert.equal(launch.some(arg => arg.startsWith('--override=env=')), false);
});

test('start cancels a definite failure but retains the reservation after a remote launch failure', async () => {
  fakeKitty(); process.env.KITTY_LISTEN_ON = 'unix:@existing';
  rmSync(join(bin, 'pi'));
  assert.equal((await manager('start')).error.code, 'invalid');
  assert.deepEqual(await manager('status'), status('stopped'));
  assert.deepEqual(calls(), []);
  fakeKitty(); process.env.TEST_KITTY_FAIL = 'launch';
  assert.equal((await manager('start')).error.code, 'unknown');
  assert.deepEqual(await manager('status'), status('starting'));
  assert.equal((await manager('start')).error.code, 'busy');
  assert.equal(calls().filter(args => args[3] === 'launch').length, 1);
});
