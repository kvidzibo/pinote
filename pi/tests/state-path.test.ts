import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { connectPeer } from '../extension/client.ts';
import { FieldAutomation } from '../field-events.ts';
import { profileDatabase } from '../notes-version.ts';

test('Kitty database identity preserves the original joined path across trailing separators', t => {
  const env = process.env;
  process.env = { ...env, XDG_DATA_HOME: '/home/user/./data/' };
  t.after(() => { process.env = env; });
  assert.equal(profileDatabase(), '/home/user/data/pinote/notes.db');
});

test('a symlink before .. cannot share another profile’s watcher cursor or merge evidence', async t => {
  const home = await mkdtemp(join(tmpdir(), 'pinote-watch-profile-'));
  const env = process.env;
  process.env = { ...env, XDG_STATE_HOME: home, PI_CODING_AGENT_DIR: home };
  t.after(async () => { process.env = env; await rm(home, { recursive: true, force: true }); });
  await mkdir(join(home, 'profile/child'), { recursive: true });
  await symlink(join(home, 'profile/child'), join(home, 'alias'));
  const cache = async (path: string) => {
    process.env.XDG_DATA_HOME = path;
    const automation = await FieldAutomation.open();
    await automation.close();
    return automation.path;
  };
  process.env.XDG_DATA_HOME = home + '/profile/child/..';
  assert.equal(profileDatabase(), join(home, 'profile/pinote/notes.db'));
  process.env.XDG_DATA_HOME = home + '/alias/..';
  assert.equal(profileDatabase(), join(home, 'profile/pinote/notes.db'));
  const automation = await FieldAutomation.open();
  const aliased = automation.path;
  try {
    await automation.tick();
    await rm(join(home, 'alias'));
    await symlink(join(home, 'profile'), join(home, 'alias'));
    await assert.rejects(automation.tick(), /Watcher database changed/);
  } finally { await automation.close(); }
  assert.equal(aliased, await cache(join(home, 'profile')));
  assert.notEqual(aliased, await cache(home));
});

test('a watcher subprocess resolving another profile cannot supply an event cursor', async t => {
  const home = await mkdtemp(join(tmpdir(), 'pinote-watch-retarget-'));
  const env = process.env;
  process.env = { ...env, XDG_DATA_HOME: home, XDG_STATE_HOME: home, PI_CODING_AGENT_DIR: home };
  t.after(async () => { process.env = env; await rm(home, { recursive: true, force: true }); });
  // Only the child sees the other profile; the parent sees no change before or after the call.
  const command = join(home, 'note'), watcher = join(home, 'watcher');
  const note = fileURLToPath(new URL('../../backend/bin/note', import.meta.url));
  await writeFile(command, `#!/bin/sh
export XDG_DATA_HOME="$XDG_DATA_HOME/other"
exec "${note}" "$@"
`, { mode: 0o700 });
  await writeFile(watcher, '#!/bin/sh\necho "{}"\n', { mode: 0o700 });
  await writeFile(join(home, 'pi-note.json'), JSON.stringify({ fieldWatchers: [{ path: watcher, enabled: true }] }));
  const automation = await FieldAutomation.open({ noteCommand: command });
  try { await assert.rejects(automation.tick(), { code: 1, stdout: /Watcher database changed/ }); }
  finally { await automation.close(); }
});

for (const relative of [true, false]) test(`watchers and proposal receipts share state across projects with ${relative ? 'relative' : 'absolute'} XDG_STATE_HOME`, async () => {
  const home = await mkdtemp(join(tmpdir(), 'pinote-state-'));
  const state = join(home, relative ? '.local/state' : 'custom-state');
  const env = { HOME: home, XDG_STATE_HOME: relative ? 'state' : state, XDG_DATA_HOME: join(home, 'data'),
    PI_CODING_AGENT_DIR: join(home, 'agent'), PINOTE_NOTE_COMMAND: fileURLToPath(new URL('../../backend/bin/note', import.meta.url)) };
  const cwd = process.cwd(), previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  try {
    const proposal = { id: randomUUID(), text: 'Shared proposal', tag: 'Work' };
    const meta = { 'native-ui/context': { conversationId: 'test', state: { proposal } } };
    const signal = new AbortController().signal;
    let database: string | undefined;
    for (const project of ['first', 'second']) {
      await mkdir(join(home, project));
      process.chdir(join(home, project));
      const automation = await FieldAutomation.open();
      await automation.close();
      database ??= automation.path;
      assert.equal(automation.path, database);
      assert.ok(database.startsWith(join(state, 'pinote/field-events') + '/'));
      const peer = await connectPeer(() => {});
      try {
        const view = await peer.view(meta, signal) as { revision: string; state: { proposal: unknown } };
        if (project === 'first') {
          assert.deepEqual(view.state.proposal, proposal);
          await peer.action({ revision: view.revision, action: 'proposal:dismiss', _meta: meta }, signal);
        } else assert.equal(view.state.proposal, null);
      } finally { await peer.close(); }
      assert.deepEqual(await readdir('.'), []);
    }
    assert.equal(await readFile(join(state, 'pinote/mcp-proposals', proposal.id), 'utf8'), 'consumed\n');
    const path = join(home, 'override/state.db');
    const custom = await FieldAutomation.open({ path });
    await custom.close();
    assert.equal(custom.path, path);
  } finally {
    process.chdir(cwd);
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(home, { recursive: true, force: true });
  }
});
