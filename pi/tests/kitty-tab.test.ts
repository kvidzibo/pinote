import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { kittySession } from './kitty-session.ts';

test('completing a task exits Pi, launched or not, unless Pi is to stay open', async (t) => {
  const { cli, open, temp } = kittySession(t);
  // By default, acknowledged completion exits Pi, so Kitty closes a launched tab.
  const closingTask = cli('add', '--json', '--', 'Close dedicated Kitty tab');
  const dedicated = await open({ task_id: closingTask.id, updated_at: closingTask.updated_at });
  dedicated.setIdle(false);
  await dedicated.choose('Complete');
  dedicated.setIdle(true);
  await dedicated.choose(undefined); // Cancel the task menu.
  assert.equal(dedicated.shutdowns, 0);
  assert.equal(cli('agent', 'get', String(closingTask.id)).state, 'in_progress');
  dedicated.notices.length = 0;
  await dedicated.choose('Complete');
  assert.equal(dedicated.shutdowns, 1);
  assert.deepEqual(dedicated.notices, [], 'completion exits without Git warnings');
  assert.equal(cli('agent', 'get', String(closingTask.id)).state, 'done');
  assert.equal(dedicated.selection().selectedId, null);

  // The setting applies to every Pi session, launched or not.
  const next = cli('add', '--json', '--', 'Normal Pi completion exits too');
  const normal = await open(undefined);
  await normal.choose('Normal Pi completion exits too');
  await normal.choose('Complete');
  assert.equal(normal.shutdowns, 1);
  assert.equal(cli('agent', 'get', String(next.id)).state, 'done');

  writeFileSync(join(temp, 'agent', 'pi-note.json'), JSON.stringify({ onTaskComplete: 'keep-open' }));
  const keptTask = cli('add', '--json', '--', 'Launched Pi stays open');
  const kept = await open({ task_id: keptTask.id, updated_at: keptTask.updated_at });
  await kept.choose('Complete');
  assert.equal(kept.shutdowns, 0);
  assert.equal(cli('agent', 'get', String(keptTask.id)).state, 'done');
});

test('a new conversation in a Kitty tab continues the task the tab was opened for', async (t) => {
  const { cli, open, temp, setExec } = kittySession(t);
  // A Kitty tab keeps the task it was opened for: a new conversation there continues it, one agent per task.
  const tabTask = cli('add', '--json', '--', 'Continue in this Kitty tab'), otherTask = cli('add', '--json', '--', 'Another task');
  let holder: string | undefined;
  mkdirSync(join(temp, 'run'), { mode: 0o700 });
  Object.assign(process.env, { KITTY_WINDOW_ID: '42', KITTY_LISTEN_ON: 'unix:/tmp/isolated-kitty-test', KITTY_PID: String(process.pid), XDG_RUNTIME_DIR: join(temp, 'run') });
  delete process.env.SSH_CONNECTION; delete process.env.SSH_TTY;
  setExec(async (_command, args) => ({ code: 0, stderr: '', stdout: args[3] !== 'ls' ? '' : JSON.stringify([{ tabs: [
    { id: 4, windows: [{ id: 41, foreground_processes: [{ pid: process.pid }], user_vars: { pinote_task: String(tabTask.id) } }] },
    { id: 5, windows: [{ id: 42, foreground_processes: [{ pid: process.pid }], user_vars: {} }, { id: 43, user_vars: holder === undefined ? {} : { pinote_task: holder } }] }] }]) }));
  await open({ task_id: tabTask.id, updated_at: tabTask.updated_at });
  assert.equal(readFileSync(join(temp, 'run/pinote/kitty-tabs', `${process.pid}-5`), 'utf8'), `${tabTask.id}\n${join(temp, 'data/pinote/notes.db')}`);
  holder = String(tabTask.id);
  assert.equal((await open(undefined)).selection().selectedId, null, 'Another Pi in the tab already holds the task');
  holder = String(otherTask.id);
  // A pre-upgrade tab kept the alias spelling even for link/child/..
  symlinkSync(join(temp, 'data'), join(temp, 'link'));
  mkdirSync(join(temp, 'data/child'));
  writeFileSync(join(temp, 'run/pinote/kitty-tabs', `${process.pid}-5`), `${tabTask.id}\n${join(temp, 'link/pinote/notes.db')}`);
  process.env.XDG_DATA_HOME = join(temp, 'link/child') + '/..';
  const continued = await open(undefined);
  process.env.XDG_DATA_HOME = join(temp, 'data');
  assert.equal(continued.selection().selectedId, tabTask.id);
  assert.deepEqual(continued.cards(), [{ id: tabTask.id, text: tabTask.text }]);
  assert.deepEqual(continued.notices, [`Pinote: continuing this Kitty tab's task #${tabTask.id}.`]);
  await continued.choose('Clear');
  assert.equal((await open(undefined, [], 'new')).selection().selectedId, tabTask.id, '/new continues the tab task too');
  assert.equal((await open(undefined, [{ type: 'message' }])).selection().selectedId, null, 'A resumed conversation keeps its own state');
  assert.equal((await open('not-json')).selection().selectedId, null, 'A rejected launch handoff selects nothing');
  process.env.KITTY_WINDOW_ID = '41';
  assert.equal((await open(undefined)).selection().selectedId, null, 'Other tabs are unaffected');
  // A task that changes while it is picked up fails closed and leaves the ordinary task list.
  process.env.KITTY_WINDOW_ID = '42';
  const delegate = (action: string) => {
    const revision = cli('agent', 'get', String(tabTask.id)).updated_at;
    const input = JSON.stringify({ protocol: 1, operation: 'agent_action', params: { id: tabTask.id, revision, action } });
    const bridge = join(dirname(process.env.PINOTE_NOTE_COMMAND!), 'pinote-electron-backend');
    assert.equal(JSON.parse(execFileSync(bridge, { input, encoding: 'utf8' })).ok, true);
  };
  delegate('assign');
  const delegated = await open(undefined);
  assert.equal(delegated.selection().selectedId, null);
  assert.deepEqual(delegated.notices, [], 'No pickup or manual selection hint for delegated tasks');
  delegate('unassign');
  const racing: any[] = [];
  racing.push = (...items: any[]) => {
    if (items[0]?.data?.state?.launch) execFileSync(process.env.PINOTE_NOTE_COMMAND!, ['--no-notify', 'done', String(tabTask.id)]);
    return Array.prototype.push.apply(racing, items);
  };
  const changed = await open(undefined, racing);
  assert.deepEqual(changed.notices, [`Pinote: this Kitty tab's task #${tabTask.id} was not selected. Use /pinote to select manually.`]);
  assert.deepEqual([changed.selection().selectedId, changed.selection().launch], [null, undefined]);
});
