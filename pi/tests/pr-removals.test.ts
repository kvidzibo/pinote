import assert from 'node:assert/strict';
import { releasedNotices } from './released-notices.ts';
import test, { type TestContext } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FieldAutomation } from '../field-events.ts';
import { discoverFieldWatchers } from '../field-watchers.ts';

type Event = { id: number; taskId: number; field: string; event: string; value: string | null; previousValue: string | null };
const url = 'https://github.com/example/repo/pull/225', live = 5000;

/** One PR watcher with a day-long cooldown: a second invocation in a test means the first was wasted. */
function fixture(t: TestContext, { file = 'forgejo-pr.mjs', bundled = true, cooldownSeconds = 86400 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pinote-pr-removals-'));
  // The fake CLI has no notes.db; never watch the developer's real one for changes.
  const dataHome = process.env.XDG_DATA_HOME; process.env.XDG_DATA_HOME = dir;
  const path = join(dir, 'state.db'), history = join(dir, 'history.json'), calls = join(dir, 'calls.jsonl'), note = join(dir, 'note.mjs'), handler = join(dir, file);
  const task = { id: live, state: 'in_progress', updated_at: '1', agent_notes: {} as Record<string, string> };
  const events: Event[] = [];
  const save = () => writeFileSync(history, JSON.stringify({ task, events }));
  save();
  writeFileSync(note, `#!${process.execPath}
import fs from 'node:fs';
const { task, events } = JSON.parse(fs.readFileSync(${JSON.stringify(history)}, 'utf8')), args = process.argv.slice(2).filter((arg) => arg !== '--no-notify');
if (args[0] === 'agent') console.log(JSON.stringify(Number(args[2]) === task.id ? task : { id: Number(args[2]), state: 'done', updated_at: '1', agent_notes: {} }));
else {
  const after = Number(args[args.indexOf('--after') + 1]), batch = events.filter((event) => event.id > after).slice(0, Number(args[args.indexOf('--limit') + 1]));
  console.log(JSON.stringify({ cursor: batch.at(-1)?.id ?? after, events: batch }));
}`, { mode: 0o700 });
  writeFileSync(handler, `#!${process.execPath}
import fs from 'node:fs';
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify([input.taskId, input.event]) + '\\n');
console.log(JSON.stringify(input.value === null ? {} : { state: 'failed', items: [{ url: input.value, state: 'failed', notification: { key: 'head', message: 'CI failed' } }], recheckAfterSeconds: 60 }));`, { mode: 0o700 });
  const watchers = () => discoverFieldWatchers({ fieldWatchers: [{ path: handler, enabled: true, fieldEvents: ['added', 'changed', 'removed'], fields: ['PRs', 'PR'], cooldownSeconds }] })
    .filter((watcher) => watcher.path === handler).map((watcher) => ({ ...watcher, bundled }));
  let automation: FieldAutomation | undefined;
  t.after(async () => {
    await automation?.close();
    if (dataHome === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = dataHome;
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    task,
    open: async () => { await automation?.close(); return automation = await FieldAutomation.open({ path, noteCommand: note, watchers }); },
    /** Changes the live task's field, or records the removal of another task's. */
    change: (value: string | null, taskId = live) => {
      const previousValue = taskId === live ? task.agent_notes.PRs ?? null : url;
      if (taskId === live) { if (value === null) delete task.agent_notes.PRs; else task.agent_notes.PRs = value; task.updated_at += '1'; }
      events.push({ id: events.length + 1, taskId, field: 'PRs', event: value === null ? 'removed' : previousValue === null ? 'added' : 'changed', value, previousValue });
      save();
    },
    /** Removals an older version queued, all due before anything new. */
    queue: (count: number) => {
      const db = new DatabaseSync(path), { id } = watchers()[0];
      try {
        db.prepare("INSERT INTO fw_watchers(id,path) VALUES (?,?)").run(id, handler);
        const insert = db.prepare('INSERT INTO fw_jobs(watcher_id,task_id,field,job) VALUES (?,?,?,?)');
        db.exec('BEGIN');
        for (let taskId = 1; taskId <= count; taskId++) insert.run(id, taskId, 'PRs', JSON.stringify({ watcherId: id, due: taskId, attempts: 0,
          event: { id: 0, taskId, field: 'PRs', event: 'removed', value: null, previousValue: url } }));
        db.exec('COMMIT');
      } finally { db.close(); }
    },
    rows: (table: string) => {
      const db = new DatabaseSync(path, { readOnly: true });
      try { return db.prepare(`SELECT * FROM ${table}`).all().length; } finally { db.close(); }
    },
    calls: () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [],
  };
}

for (const file of ['github-pr.mjs', 'forgejo-pr.mjs']) {
  test(`${file}: a queued removal backlog is cleared at once and the live PR is checked first`, async (t) => {
    const f = fixture(t, { file });
    await f.open(); f.queue(1000); f.change(url);
    const automation = await f.open();
    await automation.tick(); await automation.tick();
    assert.deepEqual(f.calls(), [[live, 'added']]);
    assert.equal(f.rows('fw_jobs'), 1);
    assert.equal(automation.statuses(f.task)[0].result.state, 'failed');
  });
}

test('incoming removals clear results and notices without running the script', async (t) => {
  const f = fixture(t, { cooldownSeconds: 0 }), automation = await f.open();
  f.change(url);
  await automation.tick(); await automation.tick();
  assert.equal(releasedNotices(automation, f.task, 'owner').length, 1);
  assert.equal(f.rows('fw_pr_notices'), 1);
  f.change(null);
  for (let taskId = 1; taskId <= 40; taskId++) f.change(null, taskId);
  for (let i = 0; i < 4; i++) await automation.tick();
  assert.deepEqual(f.calls(), [[live, 'added']]);
  assert.deepEqual(releasedNotices(automation, f.task, 'owner'), []);
  for (const table of ['fw_jobs', 'fw_notices', 'fw_pr_notices']) assert.equal(f.rows(table), 0, table);
});

test('a removed and re-added PR is checked afresh, whether the changes arrive together or apart', async (t) => {
  const f = fixture(t, { cooldownSeconds: 0 }), automation = await f.open();
  f.change(url); f.change(null); f.change(url);
  await automation.tick(); await automation.tick();
  assert.deepEqual(f.calls(), [[live, 'added']]);
  f.change(null); await automation.tick();
  f.change(url); await automation.tick();
  assert.deepEqual(automation.statuses(f.task), [], 'The result from before the removal is gone');
  await automation.tick();
  assert.deepEqual(f.calls(), [[live, 'added'], [live, 'added']]);
  assert.equal(releasedNotices(automation, f.task, 'owner').length, 1);
});

for (const file of ['deploy.mjs', 'forgejo-pr.mjs']) {
  test(`custom ${file} still receives queued and incoming removals`, async (t) => {
    const f = fixture(t, { file, bundled: false, cooldownSeconds: 0 });
    await f.open(); f.queue(1); f.change(null, 2);
    const automation = await f.open();
    for (let i = 0; i < 4; i++) await automation.tick();
    assert.deepEqual(f.calls(), [[1, 'removed'], [2, 'removed']]);
    assert.equal(f.rows('fw_jobs'), 0);
  });
}
