import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { connectPeer } from '../extension/client.ts';
import { FieldAutomation } from '../field-events.ts';

for (const relative of [true, false]) test(`watchers and proposal receipts share state across projects with ${relative ? 'relative' : 'absolute'} XDG_STATE_HOME`, async () => {
  const home = await mkdtemp(join(tmpdir(), 'pinote-state-'));
  const state = join(home, relative ? '.local/state' : 'custom-state');
  const env = { HOME: home, XDG_STATE_HOME: relative ? 'state' : state, XDG_DATA_HOME: join(home, 'data'),
    PI_CODING_AGENT_DIR: join(home, 'agent'), PINOTE_NOTE_COMMAND: fileURLToPath(new URL('../../backend/bin/note', import.meta.url)) };
  const cwd = process.cwd(), previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  try {
    const proposal = { id: randomUUID(), text: 'Shared proposal' };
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
