import assert from 'node:assert/strict';
import { releasedNotices } from './released-notices.ts';
import { randomUUID } from 'node:crypto';
import { PinoteSession } from '../extension/session.ts';
import { PinoteUI } from '../extension/ui.ts';
import { ViewSchema, type NativeView } from '../extension/protocol.ts';
import test from 'node:test';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { discoverFieldWatchers, parseFieldWatchers, validateWatcherExecutable } from '../field-watchers.ts';
import { FieldAutomation, type WatcherFailureLog } from '../field-events.ts';

test('watcher health is grouped, deduplicated and recovered only through terminal UI', () => {
  for (const fullscreen of [false, true]) {
    const notices: { message: string; level: string }[] = [];
    const base: NativeView = { version: 1, title: 'Pinote', revision: 'v1', state: {}, controls: [], footer: [] };
    const session: any = { fullscreen, view: base };
    const ui = new PinoteUI({ sendMessage: () => assert.fail('No model turn'), appendEntry: () => assert.fail('No transcript entry') } as any, session);
    ui.attach({ mode: 'tui', ui: { theme: {}, setWidget() {}, setStatus() {},
      notify: (message: string, level: string) => notices.push({ message, level }),
    } } as any);
    const diagnostics = { logPath: '/state/watchers.log', failures: [
      { watcherId: 'github', name: 'GitHub PR', fields: ['PR'], moreFields: 0 },
      { watcherId: 'deploy', name: 'Deploy', fields: ['Build', 'URL'], moreFields: 2 },
    ] };
    session.view = ViewSchema.parse({ ...base, watcherDiagnostics: diagnostics });
    session.onChange(); session.onChange();
    assert.deepEqual(notices, [{ message: 'Pinote watchers failing: GitHub PR [PR], Deploy [Build, URL, +2 fields].\nDetails: /state/watchers.log', level: 'warning' }]);
    session.view = undefined; session.onChange();
    session.view = base; session.onChange();
    assert.equal(notices.length, 1, 'Unavailable or legacy views are not recovery');
    session.view = { ...base, watcherDiagnostics: { ...diagnostics, failures: diagnostics.failures.slice(1) } };
    session.onChange();
    assert.equal(notices.length, 2, 'A changed failure set prints once');
    session.view = { ...base, watcherDiagnostics: { ...diagnostics, failures: [] } };
    session.onChange(); session.onChange();
    assert.deepEqual(notices.at(-1), { message: 'Pinote watcher failures cleared.', level: 'info' });
    assert.equal(notices.length, 3);
    ui.detach();
  }
});

test('one failed check is only logged; two in a row notify once, then clear once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'watcher-notices-'));
  const dataHome = process.env.XDG_DATA_HOME; process.env.XDG_DATA_HOME = dir;
  let automation: FieldAutomation | undefined;
  try {
    const url = 'https://github.com/owner/repo/pull/1', note = join(dir, 'note.mjs'), mode = join(dir, 'mode.json');
    const script = join(dir, 'github-pr.mjs'), path = join(dir, 'state.db');
    const task = { id: 1, state: 'active', updated_at: 'v1', agent_notes: { PRs: url } };
    writeFileSync(note, `#!${process.execPath}\nconst args=process.argv.slice(2); console.log(JSON.stringify(args.includes('field-events') ? {cursor:1,events:Number(args[args.indexOf('--after')+1])===0 ? [{id:1,taskId:1,field:'PRs',event:'added',value:${JSON.stringify(url)},previousValue:null}] : []} : ${JSON.stringify(task)}));`, { mode: 0o700 });
    writeFileSync(script, `#!${process.execPath}\nprocess.stdout.write(require('node:fs').readFileSync(${JSON.stringify(mode)}));`.replace("require('node:fs')", "(await import('node:fs'))"), { mode: 0o700 });
    const logged: WatcherFailureLog[] = [], notices: string[] = [];
    const open = () => FieldAutomation.open({ path, noteCommand: note, log: (failure) => { if ('reason' in failure) logged.push(failure); },
      watchers: () => discoverFieldWatchers({ fieldWatchers: [{ path: script, enabled: true }] }) });
    automation = await open();
    const base: NativeView = { version: 1, title: 'Pinote', revision: 'v1', state: {}, controls: [], footer: [] };
    const session: any = { view: base };
    const ui = new PinoteUI({} as any, session);
    ui.attach({ mode: 'tui', ui: { theme: {}, setWidget() {}, setStatus() {}, notify: (message: string) => notices.push(message.split('\n')[0]) } } as any);
    const check = async (result: object) => {
      writeFileSync(mode, JSON.stringify(result));
      const db = new DatabaseSync(path);
      try { db.exec("UPDATE fw_jobs SET job=json_set(job,'$.due',0)"); } finally { db.close(); }
      await automation!.tick();
      session.view = { ...base, watcherDiagnostics: { logPath: '/log', failures: automation!.failures() } };
      session.onChange();
    };
    const item = (state: string, cause?: string) => ({ state: 'multiple', items: [{ url, state, ...(cause && { cause }) }], recheckAfterSeconds: 60 });
    const failing = 'Pinote watchers failing: GitHub PR [PRs].', cleared = 'Pinote watcher failures cleared.';
    writeFileSync(mode, JSON.stringify(item('passing')));
    await automation.tick(); await automation.tick();
    // Failed items, failed invocations and their combination count alike.
    for (const [first, second] of [[item('error', 'timeout'), item('error', 'network')], [{ state: 'error', cause: 'not found' }, { invalid: true }],
      [item('error', 'other'), { state: 'error' }], [{ state: 'error' }, item('error')]]) {
      logged.length = notices.length = 0;
      await check(first); await check(item('passing'));
      assert.deepEqual(notices, []);
      assert.equal(logged.length, 1, 'A single failure is still logged');
      await check(first);
      await automation.close(); automation = await open();
      await check(second); await check(second);
      assert.deepEqual(notices, [failing]);
      await check(item('passing')); await check(item('passing'));
      assert.deepEqual(notices, [failing, cleared]);
      assert.equal(logged.length, 4);
    }
    logged.length = 0;
    await check(item('error', 'rate limit'));
    assert.deepEqual(logged[0].causes, ['rate limit']);
    assert.ok(Math.abs(Date.parse(logged[0].retryAt!) - Date.now() - 60_000) < 5000, 'Retry timing is unchanged');
    assert.doesNotMatch(JSON.stringify(automation.statuses(task)), /rate limit/, 'Causes are only logged');
    await check({ state: 'error', cause: 'authentication' });
    assert.deepEqual(logged[1].causes, ['authentication']);
    await check(item('error', 'SECRET output'));
    assert.equal(logged[2].reason, 'Invalid watcher JSON or result schema');
    assert.doesNotMatch(JSON.stringify(logged), /SECRET|github\.com/);
    ui.detach();
  } finally {
    await automation?.close();
    if (dataHome === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = dataHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bounded configuration, inert fixed discovery and disabled legacy migration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'watcher-config-'));
  try {
    const path = join(dir, 'custom.mjs'), marker = join(dir, 'ran');
    writeFileSync(path, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o700 });
    validateWatcherExecutable(path);
    const watchers = discoverFieldWatchers({ fieldHandler: path });
    assert.equal(watchers.find((w) => w.path === path)?.enabled, false);
    assert.equal(watchers.find((w) => w.path === path)?.bundled, false);
    for (const name of ['GitHub PR', 'Forgejo PR']) assert.ok(watchers.some((w) => w.name === name && w.bundled && !w.enabled));
    assert.equal(existsSync(marker), false);
    assert.deepEqual(parseFieldWatchers({ fieldWatchers: [], fieldHandler: 'bad' }), []);
    for (const fieldWatchers of [null, [{ path: 'relative', enabled: true }], [{ path, enabled: 1 }], [{ path, enabled: true }, { path: join(dir, '.', 'custom.mjs'), enabled: false }], Array(33).fill({ path, enabled: true }), [{ path: '/a\n', enabled: false }], [{ path: '/' + 'a'.repeat(4096), enabled: true }]]) {
      assert.throws(() => parseFieldWatchers({ fieldWatchers }));
    }
    assert.deepEqual(parseFieldWatchers({ fieldHandler: null }), [], 'A disabled legacy configuration stays disabled');
    assert.throws(() => validateWatcherExecutable(dir));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('independent durable watchers, ignored results, immediate disable/removal and in-flight cancellation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'watcher-scheduler-'));
  let automation: FieldAutomation | undefined;
  // The fake CLI has no notes.db; never watch the developer's real one for changes.
  const dataHome = process.env.XDG_DATA_HOME; process.env.XDG_DATA_HOME = dir;
  try {
    const path = join(dir, 'state.db'), note = join(dir, 'note.mjs');
    const task = { id: 1, state: 'active', updated_at: 'v1', agent_notes: { PR: 'url' } };
    writeFileSync(note, `#!${process.execPath}\nconst args=process.argv.slice(2); console.log(JSON.stringify(args.includes('field-events') ? {cursor:1,events:Number(args[args.indexOf('--after')+1])===0 ? [{id:1,taskId:1,field:'PR',event:'added',value:'url',previousValue:null}] : []} : ${JSON.stringify(task)}));`, { mode: 0o700 });
    const scripts = ['first', 'second', 'ignored', 'slow'].map((name) => join(dir, `${name}.mjs`));
    scripts.forEach((script, i) => writeFileSync(script, `#!${process.execPath}\n${i === 3 ? `setInterval(()=>{},1000);` : `console.log(JSON.stringify(${i === 2 ? '{}' : JSON.stringify({ state: String(i), notification: { key: 'same', message: String(i) } })}));`}`, { mode: 0o700 }));
    let configs = scripts.slice(0, 3).map((path) => ({ path, enabled: true }));
    const watchers = () => discoverFieldWatchers({ fieldWatchers: configs });
    const open = () => FieldAutomation.open({ path, noteCommand: note, watchers });
    automation = await open();
    await automation.tick();
    for (let i = 0; i < 3; i++) await automation.tick();
    assert.deepEqual(automation.statuses(task).map((s) => s.result.state), ['0', '1']);
    const notices = releasedNotices(automation, task, 'a');
    assert.equal(notices.length, 2);
    assert.notEqual(notices[0].id, notices[1].id);
    assert.deepEqual(releasedNotices(automation, task, 'b'), []);
    await automation.close(); automation = await open();
    assert.deepEqual(releasedNotices(automation, task, 'a'), notices);
    configs[0].enabled = false;
    assert.deepEqual(automation.statuses(task).map((s) => s.result.state), ['1']);
    configs = [configs[0]];
    assert.deepEqual(releasedNotices(automation, task, 'a'), []);
    // Reads never clear saved state; disabling in settings resets that watcher explicitly, with the desktop closed too.
    for (const watcher of discoverFieldWatchers({ fieldWatchers: scripts.slice(0, 2).map((path) => ({ path, enabled: false })) }).filter((w) => scripts.slice(0, 2).includes(w.path))) automation.reset(watcher.id);
    configs[0].enabled = true;
    assert.deepEqual(releasedNotices(automation, task, 'a'), [], 'old notices cannot reappear before new checks');
    await automation.tick(); await automation.tick();
    assert.equal(releasedNotices(automation, task, 'a').length, 1);
    configs = [{ path: scripts[3], enabled: true }];
    await automation.tick();
    const running = automation.tick();
    await new Promise((r) => setTimeout(r, 250));
    configs = [];
    assert.deepEqual(automation.statuses(task), []);
    await running;
    assert.deepEqual(releasedNotices(automation, task, 'a'), []);
    const db = new DatabaseSync(path);
    try { assert.equal(db.prepare('SELECT count(*) AS n FROM fw_jobs').get()?.n, 0); } finally { db.close(); }

    // Two watchers x 33 persistent field alerts exceed the wire page limit.
    configs = scripts.slice(0, 2).map((path) => ({ path, enabled: true }));
    automation.statuses(task);
    const many = { ...task, agent_notes: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`F${i}`, 'url'])) };
    const seed = new DatabaseSync(path);
    try {
      for (const watcher of watchers().filter((w) => w.enabled)) for (const field of Object.keys(many.agent_notes)) {
        const result = { notification: { key: field, message: 'Still failing' } };
        const job = { watcherId: watcher.id, event: { id: 1, taskId: 1, field, value: 'url', previousValue: null, event: 'added' }, result, due: null, attempts: 0 };
        seed.prepare('INSERT INTO fw_jobs VALUES (?,?,?,?)').run(watcher.id, 1, field, JSON.stringify(job));
        seed.prepare('INSERT INTO fw_notices VALUES (?,?,?,?,?)').run(watcher.id, 1, field, randomUUID(), 'Still failing');
      }
    } finally { seed.close(); }
    const failed = new DatabaseSync(path);
    try { failed.exec("UPDATE fw_jobs SET job=json_set(job, '$.stale', json('true'), '$.attempts', 2)"); } finally { failed.close(); }
    const failures = automation.failures();
    assert.equal(failures.length, 2);
    assert.deepEqual(failures.map((f) => f.name), ['first', 'second']);
    assert.ok(failures.every((f) => f.fields.length === 8 && f.moreFields === 25));
    const recovered = new DatabaseSync(path);
    try { recovered.exec("UPDATE fw_jobs SET job=json_set(job, '$.stale', json('false'), '$.attempts', 0)"); } finally { recovered.close(); }
    assert.deepEqual(automation.failures(), []);
    const received: string[] = [];
    const session = new PinoteSession(() => {}, async () => ({
      view: async (meta) => {
        const caller = meta['native-ui/context'] as { fieldReceipts: string[] };
        const fieldNotifications = releasedNotices(automation!, many, 'a', caller.fieldReceipts);
        assert.ok(fieldNotifications.length <= 64);
        return { version: 1, title: 'Alerts', revision: 'r', state: { selectedId: 1 }, controls: [], fieldNotifications };
      },
      context: async () => ({ task: null }), tool: async () => ({ result: null }), action: async () => { throw new Error('No action expected'); }, close: async () => {},
    }));
    session.onFieldNotification = (notice) => { received.push(notice.id); return true; };
    try {
      await session.start([], 'paging');
      assert.equal(received.length, 64);
      for (let i = 0; i < 20 && received.length < 66; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(new Set(received).size, 66, 'Acknowledged alerts cannot starve the next page');
      await session.refresh();
      assert.equal(received.length, 66, 'Persistent conditions remain deduplicated');
    } finally { await session.stop(); }
  } finally {
    await automation?.close(); rmSync(dir, { recursive: true, force: true });
    if (dataHome === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = dataHome;
  }
});
