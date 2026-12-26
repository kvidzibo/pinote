import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { connectPeer, type PeerFactory } from '../extension/client.ts';
import { PinoteSession } from '../extension/session.ts';

async function until(condition: () => boolean, message: string, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

const note = fileURLToPath(new URL('../../backend/bin/note', import.meta.url));
function useProfile(dir: string) {
  // Node 24 can inherit the original environment for execFile without an explicit env.
  // Mutate its keys so fixture commands and the engine use the same temporary database.
  const profile = { PINOTE_NOTE_COMMAND: note, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir, PI_CODING_AGENT_DIR: pathToFileURL(dir).href };
  const names = Object.keys(profile), previous = names.map(name => process.env[name]);
  Object.assign(process.env, profile);
  return () => names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
}

test('an explicit retry recovers a committed follow-up after losing the CLI response', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-retry-'));
  const restore = useProfile(dir);
  const session = new PinoteSession(() => {});
  t.after(async () => {
    try { await session.stop(); }
    finally { restore(); await rm(dir, { recursive: true, force: true }); }
  });
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(note, ['--no-notify', ...args])).stdout);
  const parent = await cli('agent', 'create', '--text=Parent', '--tag=Docs');
  await session.start([], 'conversation', { scope: 'local', contextId: 'retry', state: { selectedId: parent.id } }, 'creator');
  const create = (title: string) => session.tool('create_follow_up', { task_id: parent.id, task: { title, tag: 'Docs' } });
  // Run the real CLI through commit, then drop just its reply. Reconnecting must not itself replay the tool.
  const wrapper = join(dir, 'lose-reply');
  await writeFile(wrapper, `#!${process.execPath}
const args = process.argv.slice(2);
const output = require('node:child_process').execFileSync(${JSON.stringify(note)}, args);
if (args.includes('--follow-up-to')) process.exit(1);
process.stdout.write(output);
`, { mode: 0o700 });
  process.env.PINOTE_NOTE_COMMAND = wrapper;
  await assert.rejects(create('Check docs'), /may have committed/);
  process.env.PINOTE_NOTE_COMMAND = note;
  await session.refresh(true);
  const tasks = await cli('list', '--all', '--json');
  assert.equal(tasks.length, 2);
  const first = tasks.find((task: { id: number }) => task.id !== parent.id);
  await create('Other follow-up');
  const recovered = await create('Check docs');
  assert.deepEqual(recovered, { id: first.id, related_task_id: parent.id });
  assert.equal((await cli('list', '--all', '--json')).length, 3);
  assert.notDeepEqual(await create('Check docs'), recovered, 'A separate approval can create an identical follow-up');
  assert.equal((await cli('list', '--all', '--json')).length, 4);
  assert.equal(session.view?.state.selectedId, parent.id);
});

test('two sessions automatically recover from an unavailable CLI without replaying writes', { timeout: 40_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-reconnect-'));
  const restore = useProfile(dir);
  const exec = promisify(execFile);
  const cli = async (...args: string[]) => JSON.parse((await exec(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', ...args], { timeout: 5000 })).stdout);
  const sessions: PinoteSession[] = [];
  const calls: string[] = [];
  // Observe real peers without replacing engine behavior or driving recovery.
  const factory: PeerFactory = async (...args) => {
    const peer = await connectPeer(...args);
    return {
      ...peer,
      view: (...args) => { calls.push('view'); return peer.view(...args); },
      context: (...args) => { calls.push('context'); return peer.context(...args); },
      action: (...args) => { calls.push('action'); return peer.action(...args); },
      tool: (...args) => { calls.push('tool'); return peer.tool(...args); },
    };
  };
  try {
    const tasks = await Promise.all(['First isolated task', 'Second isolated task'].map(text => cli('add', '--json', '--', text)));
    const piIds = ['12345678-1234-4234-8234-123456789012', '12345678-1234-4234-8234-123456789013'];
    for (let i = 0; i < tasks.length; i++) {
      const session = new PinoteSession(() => {}, factory);
      sessions.push(session);
      await session.start([], `conversation-${i}`, undefined, piIds[i]);
      const view = session.view!;
      const select = view.controls.find(control => control.id === `select:${tasks[i].id}`);
      assert.ok(select);
      await session.action(view, select);
      assert.equal(session.view?.state.selectedId, tasks[i].id);
    }
    const saved = sessions.map(session => session.snapshot()!);
    assert.notEqual(saved[0].contextId, saved[1].contextId);
    const before = await Promise.all(tasks.map(task => cli('agent', 'get', String(task.id))));
    before.forEach((task, i) => {
      assert.equal(task.state, 'in_progress');
      assert.deepEqual(task['pi-sessions'], [piIds[i]]);
    });
    const listBefore = await cli('list', '--all', '--json');
    const command = process.env.PINOTE_NOTE_COMMAND!;
    process.env.PINOTE_NOTE_COMMAND = join(dir, 'missing-note');
    await Promise.all(sessions.map(session => assert.rejects(session.refresh())));
    assert.ok(sessions.every(session => session.view === undefined), 'Both sessions must become unavailable while the CLI is missing');
    sessions.forEach((session, i) => assert.deepEqual(session.snapshot(), saved[i]));
    const recoveryStart = calls.length;
    process.env.PINOTE_NOTE_COMMAND = command;
    // No refresh, context, tool, action or start calls may trigger these reads.
    await until(() => sessions.every(session => !!session.view), 'Both sessions must recover automatically');
    sessions.forEach((session, i) => {
      assert.equal(session.view?.state.selectedId, tasks[i].id);
      assert.equal(session.snapshot()?.contextId, saved[i].contextId);
    });
    const recoveredCalls = calls.slice(recoveryStart);
    assert.ok(recoveredCalls.length >= 2);
    assert.ok(recoveredCalls.every(call => call === 'view'), 'Recovery only reads the view; actions and tools must never replay');
    const after = await Promise.all(tasks.map(task => cli('agent', 'get', String(task.id))));
    assert.deepEqual(after.map(task => task.updated_at), before.map(task => task.updated_at), 'Recovery must not change task revisions');
    assert.deepEqual(after, before, 'Task contents and independent Pi session associations remain unchanged');
    assert.deepEqual(await cli('list', '--all', '--json'), listBefore, 'Recovery must not create or remove tasks');
    // A stale selection and an external completion are definite rejections, not uncertain writes.
    const followUp = (task_id: number) => sessions[0].tool('create_follow_up', { task_id, task: { title: 'Follow-up', tag: 'Docs' } });
    assert.match(JSON.stringify(await followUp(tasks[1].id)), /No task created.*active Pinote task changed/);
    assert.equal(sessions[0].view?.state.selectedId, tasks[0].id);
    await cli('agent', 'done', String(tasks[0].id), '--expected-updated-at', after[0].updated_at);
    assert.match(JSON.stringify(await followUp(tasks[0].id)), /No task created.*active Pinote task changed/);
    assert.equal(sessions[0].view?.state.selectedId, null, 'Refresh shows the cleared selection without disconnecting');
    assert.equal((await cli('list', '--all', '--json')).length, listBefore.length);
  } finally {
    try { await Promise.allSettled(sessions.map(session => session.stop())); }
    finally {
      restore();
      await rm(dir, { recursive: true, force: true });
    }
  }
});
