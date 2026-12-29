import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../../backend/src/store.ts';
import { FieldAutomation } from '../field-events.ts';
import { discoverFieldWatchers } from '../field-watchers.ts';

test('the scheduler writes its lease only near expiry, and others take over after a stop or expiry', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-lease-')), names = ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'PI_CODING_AGENT_DIR'];
  const previous = names.map((name) => process.env[name]);
  names.forEach((name) => { process.env[name] = dir; });
  const path = join(dir, 'state.db'), script = join(dir, 'watch.mjs'), started = join(dir, 'started'), finish = join(dir, 'finish');
  const open: { close(): unknown }[] = [];
  try {
    new Store(join(dir, 'pinote', 'notes.db')).close();
    await writeFile(script, `#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(started)}, '');
while (!existsSync(${JSON.stringify(finish)})) await new Promise((resolve) => setTimeout(resolve, 20));
console.log('{}');\n`, { mode: 0o700 });
    // Released versions left a rollback-journal database.
    await writeFile(path, '', { mode: 0o600 });
    const db = new DatabaseSync(path); open.push(db);
    db.exec("CREATE TABLE fw_scheduler (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0); INSERT INTO fw_scheduler VALUES (1,'crashed',0)");
    db.prepare('UPDATE fw_scheduler SET lease_until=?').run(Date.now() + 60_000);
    const lease = () => db.prepare('SELECT owner, lease_until AS until FROM fw_scheduler').get() as { owner: string; until: number };
    const commits = () => db.prepare('PRAGMA data_version').get()!.data_version;
    const automation = async (events: string[] = []) => {
      const opened = await FieldAutomation.open({ path, watchers: () => discoverFieldWatchers({ fieldWatchers: events.length ? [{ path: script, enabled: true, fieldEvents: [], appEvents: events }] : [] }) });
      open.push(opened); return opened;
    };
    const first = await automation(['startup']), second = await automation();
    assert.deepEqual([first.journal, second.journal], ['wal', 'wal']);

    await first.tick();
    assert.equal(lease().owner, 'crashed', 'A crashed scheduler keeps its lease until it expires');
    db.exec('UPDATE fw_scheduler SET lease_until=1');
    const running = first.tick();
    while (!existsSync(started)) await new Promise((resolve) => setTimeout(resolve, 20));
    const held = lease(), writes = commits();
    assert.notEqual(held.owner, 'crashed');
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(commits(), writes, 'A running watcher does not rewrite a fresh lease');
    db.prepare('UPDATE fw_scheduler SET lease_until=?').run(Date.now() + 10_000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(lease().until > Date.now() + 80_000, 'It renews a lease close to expiry');
    await writeFile(finish, ''); await running;

    const idle = commits(), kept = lease();
    await first.tick(); await second.tick();
    assert.equal(commits(), idle, 'Idle steps write nothing');
    assert.deepEqual(lease(), kept);
    await first.close(); open.splice(open.indexOf(first), 1);
    await second.tick();
    assert.notEqual(lease().owner, kept.owner, 'A normal stop hands over at once');
    assert.ok(lease().until > Date.now());
  } finally {
    await writeFile(finish, '');
    for (const item of open.reverse()) await item.close();
    names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
    await rm(dir, { recursive: true, force: true });
  }
});
