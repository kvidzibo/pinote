import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { releasedNotices } from './released-notices.ts';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify, stripVTControlCharacters } from 'node:util';
import { visibleWidth } from '@earendil-works/pi-tui';
import { NativeFooter } from '../extension/footer.ts';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../../backend/src/store.ts';
import { connectEngine } from './host.ts';
import { FieldAutomation, prDisplay, runFieldHandler, type FieldStatus, type WatcherFailureLog } from '../field-events.ts';
import { discoverFieldWatchers } from '../field-watchers.ts';
import { ViewSchema } from '../extension/protocol.ts';
import { agentMessage, prStatus } from '../engine.ts';

const exec = promisify(execFile);
// This end-to-end case runs many real CLI subprocesses; allow slower CI runners.
// Watcher execution deadlines are asserted separately and remain unchanged.
test('durable field lifecycle: checks, restart, scoped notices, styles, stale results and bounded scripts', { timeout: 90_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-fields-'));
  const names = ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'PI_CODING_AGENT_DIR', 'PINOTE_NOTE_COMMAND'];
  const previous = names.map((n) => process.env[n]);
  const command = fileURLToPath(new URL('../../backend/bin/note', import.meta.url));
  Object.assign(process.env, { XDG_DATA_HOME: dir, XDG_STATE_HOME: dir, PI_CODING_AGENT_DIR: pathToFileURL(dir).href, PINOTE_NOTE_COMMAND: command });
  const path = join(dir, 'state.db'), handler = join(dir, 'handler.mjs'), mode = join(dir, 'mode.json'), calls = join(dir, 'calls.jsonl');
  await writeFile(handler, `#!/usr/bin/env node
import {readFileSync,appendFileSync,existsSync} from 'node:fs';
const input=JSON.parse(readFileSync(0,'utf8'));
appendFileSync(${JSON.stringify(calls)},JSON.stringify(input)+'\\n');
const result=JSON.parse(readFileSync(${JSON.stringify(mode)},'utf8'));
if(input.field==='PR' && Array.isArray(result.items)) {
 const item=result.items.find(item=>input.value?.includes(item.url));
 if(item) {const {url,...single}=item;if(single.notification)single.state='failed';single.recheckAfterSeconds=result.recheckAfterSeconds;console.log(JSON.stringify(single));process.exit(0);}
}
if(result.wait) { while(!existsSync(${JSON.stringify(join(dir, 'release'))})) await new Promise(r=>setTimeout(r,10)); }
if(result.invalid) console.log('not json');
else if(result.large) console.log('x'.repeat(100000));
else {delete result.wait; console.log(JSON.stringify(result));}
`, { mode: 0o700 });
  const note = async (...args: string[]) => JSON.parse((await exec(command, ['--no-notify', ...args])).stdout);
  const setMode = (value: unknown) => writeFile(mode, JSON.stringify(value));
  const callLog = async () => (await readFile(calls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  let automation: FieldAutomation | undefined, client: ReturnType<typeof connectEngine> | undefined;
  let changes = 0, errors = 0;
  const diagnostics: WatcherFailureLog[] = [];
  const open = () => FieldAutomation.open({ watchers: () => discoverFieldWatchers({ fieldWatchers: [{ path: handler, enabled: true }] })
    .map((watcher) => watcher.path === handler ? { ...watcher, bundled: true, name: 'GitHub PR' } : watcher), path, noteCommand: command, changed: () => changes++, log: (failure) => { errors++; if ('reason' in failure) diagnostics.push(failure); } });
  const forceDue = (field?: string) => {
    const db = new DatabaseSync(path);
    try {
      if (field) db.prepare("UPDATE fw_jobs SET job=json_set(job, '$.due', 0) WHERE field=?").run(field);
      else db.exec("UPDATE fw_jobs SET job=json_set(job, '$.due', 0)");
    } finally { db.close(); }
  };
  try {
    await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ fieldWatchers: [{ path: handler, enabled: true }], footer: { fields: [{ name: 'PR', format: '#<number>' }] } }));
    let task = await note('add', '--json', '--', 'Watch PR');
    const update = async (fields: Record<string, string>, remove: string[] = []) => {
      task = await note('agent', 'get', String(task.id));
      task = await note('agent', 'update', String(task.id), '--expected-updated-at', task.updated_at, '--set-json', JSON.stringify(fields), ...remove.map((field) => `--remove=${field}`));
    };
    const pr = 'https://github.com/example/repo/pull/42';
    await update({ PR: pr });
    automation = await open();
    await setMode({ state: 'pending', recheckAfterSeconds: 10 });
    await automation.tick(); // Durable event intake.
    await automation.tick(); // First invocation.
    assert.equal((await callLog())[0].event, 'added');
    assert.equal(automation.statuses(task)[0].result.state, 'pending');
    await automation.close(); automation = await open();
    await automation.tick();
    assert.equal((await callLog()).length, 1, 'restart retains the future deadline');

    await setMode({ state: 'failed', display: { color: 'error' }, notification: { key: 'head:failed', message: 'CI failed' }, recheckAfterSeconds: 10 });
    forceDue(); await automation.tick();
    assert.equal((await callLog()).at(-1).event, 'check');
    const notices = releasedNotices(automation, task);
    assert.equal(notices.length, 1);
    forceDue(); await automation.tick();
    assert.deepEqual(releasedNotices(automation, task), notices, 'identical failure has a stable receipt ID');

    // A draft is visible through `agent get` but Undo before checkpoint emits no field event.
    const beforeUndo = await callLog();
    const store = new Store(join(dir, 'pinote/notes.db'));
    try {
      const id = BigInt(task.id), { cursor } = store.field_events();
      const draft = store.update_agent(id, { PR: `${pr}0` }, [], { expected_updated_at: task.updated_at, autosave: true });
      forceDue(); await automation.tick();
      assert.deepEqual(releasedNotices(automation, { ...task, agent_notes: draft.agent_notes }), []);
      const restored = store.update_agent(id, { PR: pr }, [], { expected_updated_at: draft.updated_at, autosave: true });
      assert.equal(store.checkpoint(id, restored.updated_at), false);
      assert.deepEqual(store.field_events(cursor).events, []);
    } finally { store.close(); }
    task = await note('agent', 'get', String(task.id));
    await automation.close(); automation = await open();
    assert.deepEqual(await callLog(), beforeUndo);
    assert.deepEqual(releasedNotices(automation, task), notices, 'Undo retains the receipt across restart');
    const state = new DatabaseSync(path, { readOnly: true });
    try {
      const jobs = state.prepare("SELECT json_extract(job, '$.due') AS due FROM fw_jobs").all();
      assert.equal(jobs.length, 1);
      assert.ok(Number(jobs[0].due) > 0, 'the mismatch deferred the check without stopping it');
    } finally { state.close(); }
    forceDue(); await automation.tick(); await automation.tick();
    assert.deepEqual((await callLog()).slice(beforeUndo.length).map(({ event, eventId, value }) => [event, eventId, value]),
      [['check', beforeUndo[0].eventId, pr]], 'only the original scheduled check resumes');
    assert.deepEqual(releasedNotices(automation, task), notices);

    const configPath = join(dir, 'pi-note.json'), originalConfig = await readFile(configPath, 'utf8');
    // Views and agent context use the same durable status, without changing the URL/task revision.
    client = connectEngine({ fieldAutomation: automation, watcherLogPath: join(dir, 'app.log') });
    const meta = (feature = true, selectedId: number | null = task.id) => ({ 'native-ui/context': { conversationId: 'session-a', state: { selectedId } }, 'native-ui/features': { fieldEvents: feature, watcherDiagnostics: feature, footerNativeActions: true } });
    const view = async (feature = true, selectedId: number | null = task.id) => {
      return ViewSchema.parse(JSON.parse(await client!.readView(meta(feature, selectedId))));
    };
    const agentContext = () => client!.readContext(meta());
    const beforeRecheck = await agentContext();
    assert.match(beforeRecheck, /CI failed/);
    const beforeCheckTime = automation.statuses(task)[0].checkedAt;
    forceDue(); await automation.tick();
    assert.notEqual(automation.statuses(task)[0].checkedAt, beforeCheckTime);
    assert.deepEqual(await agentContext(), beforeRecheck, 'an unchanged recheck must not append a prompt update');
    assert.equal((await view()).fieldNotifications?.length, 1);
    const acknowledged = await client.readView({
      ...meta(), 'native-ui/context': { ...meta()['native-ui/context'], fieldReceipts: notices.map((notice) => notice.id) },
    });
    assert.deepEqual(ViewSchema.parse(JSON.parse(acknowledged)).fieldNotifications, []);
    assert.deepEqual((await view(true, null)).fieldNotifications, []);
    const legacy = await view(false);
    assert.equal(legacy.fieldNotifications, undefined);
    assert.equal(legacy.watcherDiagnostics, undefined);
    assert.ok(legacy.footer!.every((item) => !item.style));

    for (const result of [{ state: 'pending', display: { color: 'warning' } }, { state: 'passing' }]) {
      await setMode({ ...result, recheckAfterSeconds: 10 }); forceDue(); await automation.tick();
      assert.doesNotMatch(await agentContext(), /"checks"/);
    }
    await setMode({ state: 'conflict', recheckAfterSeconds: 10 }); forceDue(); await automation.tick();
    assert.match(await agentContext(), /conflict/, 'Even without an alert');
    await setMode({ state: 'failed', diff: { additions: 128, deletions: 43 }, recheckAfterSeconds: 10 }); forceDue(); await automation.tick();
    assert.match(await agentContext(), /failed/);
    const diffField = { name: 'PRs', label: '', format: '#<number> <diff>' };
    await writeFile(configPath, JSON.stringify({ footer: { fields: [diffField] } }));
    const legacyDiff = (await view()).footer!.filter(item => item.url === pr);
    assert.deepEqual(legacyDiff.map(item => [item.text, item.style?.color, item.style?.italic]), [
      [' · #42 ', 'error', undefined], ['+128', 'success', true], [' −43', 'error', true],
    ], 'Legacy PR stats stay linked and inherit neither status colour nor upright text');

    // Invalid output and reported errors retain the last known result, marked stale.
    await setMode({ invalid: true }); forceDue(); await automation.tick();
    assert.equal(errors, 1);
    assert.equal(automation.statuses(task)[0].stale, true);
    assert.equal(automation.statuses(task)[0].result.state, 'failed');
    assert.equal(diagnostics[0].reason, 'Invalid watcher JSON or result schema');
    assert.equal(diagnostics[0].taskId, task.id);
    assert.equal(diagnostics[0].field, 'PR');
    assert.ok(diagnostics[0].lastSuccess);
    assert.ok(Date.parse(diagnostics[0].retryAt!) > Date.now());
    assert.ok(!JSON.stringify(diagnostics).includes(pr), 'No field values or script output in diagnostics');
    const failureView = await view();
    assert.deepEqual(failureView.footer!.filter(item => item.url === pr).map(item => item.text), [' · #42'], 'Stale stats leave no trailing space');
    await writeFile(configPath, originalConfig);
    assert.equal(failureView.watcherDiagnostics?.logPath, join(dir, 'app.log'));
    assert.deepEqual(failureView.watcherDiagnostics?.failures, [], 'A single failed check is only logged');
    assert.doesNotMatch(await agentContext(), /"checks"|Invalid watcher|app\.log/);
    assert.deepEqual(releasedNotices(automation, task), []);
    await setMode({ state: 'error' }); forceDue(); await automation.tick();
    assert.equal(automation.statuses(task)[0].stale, true);
    assert.deepEqual((await view()).watcherDiagnostics?.failures[0].fields, ['PR']);

    await setMode({ state: 'merged', display: { strikethrough: true, color: 'muted' }, recheckAfterSeconds: null });
    forceDue(); await automation.tick();
    const merged = await view();
    assert.deepEqual(merged.watcherDiagnostics?.failures, []);
    assert.ok(merged.footer!.some((item) => item.text.includes('#42') && item.style?.color === 'muted' && item.style.strikethrough),
      'Merged PRs are dimmed and struck');
    assert.ok(merged.footer!.some((item) => item.url === pr), 'link stays clickable');
    assert.deepEqual(merged.fieldNotifications, []);
    assert.doesNotMatch(await agentContext(), /"checks"/, 'Routine results stay in the UI; recovery clears the failure');
    const unchanged = await note('agent', 'get', String(task.id));
    assert.equal(unchanged.updated_at, task.updated_at);
    assert.equal(unchanged.agent_notes.PR, pr);
    const count = (await callLog()).length;
    await automation.tick(); assert.equal((await callLog()).length, count, 'terminal result stops scheduling');

    // Remove/re-add the same URL while the subprocess runs: revision fencing rejects it.
    await setMode({ state: 'passing', wait: true, recheckAfterSeconds: 10 });
    forceDue();
    const running = automation.tick();
    for (let i = 0; i < 200 && (await callLog()).length === count; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal((await callLog()).length, count + 1);
    await update({}, ['PR']); await update({ PR: pr });
    await writeFile(join(dir, 'release'), ''); await running;
    assert.equal(automation.statuses(task)[0].result.state, 'merged', 'stale output is never applied');
    await automation.tick(); // Intake invalidates old results even with the same URL.
    assert.deepEqual(automation.statuses(task), []);
    await setMode({ state: 'pending', recheckAfterSeconds: 10 }); await automation.tick();
    const beforeRemoval = (await callLog()).length;
    await update({}, ['PR']); await automation.tick(); await automation.tick();
    assert.equal((await callLog()).length, beforeRemoval, 'A bundled PR watcher does not run for a removal');
    assert.deepEqual(automation.statuses(task), []);

    // A competing process cannot execute while the durable lease is held.
    await update({ PR: pr }); await automation.tick();
    const db = new DatabaseSync(path);
    db.prepare('UPDATE fw_scheduler SET owner=?,lease_until=?').run('another-process', Date.now() + 60_000);
    const beforeLease = (await callLog()).length;
    await automation.tick(); assert.equal((await callLog()).length, beforeLease);
    db.exec('UPDATE fw_scheduler SET lease_until=0'); db.close();
    await automation.tick();
    assert.ok(changes > 0);

    await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ footer: { maxFields: 1, fields: [{ name: 'PR', label: '', format: '<value>', width: 1000 }] } }));
    for (const value of ['Needs review', '[Review](https://forgejo.example/repo/pulls/42)', `Needs review\n${pr}`]) {
      await update({ PR: value });
      const legacyValue = await view();
      assert.ok(legacyValue.footer!.some((item) => item.text.includes(value.startsWith('[') ? 'Review' : value.split('\n')[0])), 'Legacy non-GitHub <value> content stays visible');
      if (value.startsWith('[')) assert.ok(legacyValue.footer!.some((item) => item.url === 'https://forgejo.example/repo/pulls/42'));
      await update({ PRs: pr });
      const combined = await view();
      assert.ok(combined.footer!.some((item) => item.url === pr), 'Plural PR links remain visible');
      assert.ok(combined.footer!.some((item) => item.text.includes(value.startsWith('[') ? 'Review' : value.split('\n')[0])), 'Legacy custom values coexist in the same field slot');
      if (value.startsWith('[')) {
        const link = 'https://forgejo.example/repo/pulls/42';
        assert.ok(combined.footer!.some((item) => item.url === link));
        await setMode({ state: 'multiple', items: [{ url: pr, state: 'passing', diff: { additions: 128, deletions: 43 } }] });
        for (let i = 0; i < 3; i++) await automation.tick();
        const mixed = (width: number) => writeFile(configPath, JSON.stringify({ footer: {
          fields: [{ name: 'PRs', label: '', format: '<value> <diff>', width }],
        } }));
        await mixed(100);
        const wide = (await view()).footer!;
        assert.ok(wide.some(item => item.text === '+128'));
        await mixed(visibleWidth(` · ${pr} · Review ↗`));
        const tight = (await view()).footer!;
        assert.ok(tight.some(item => item.url === link));
        assert.ok(tight.some(item => item.text.includes('Review')), 'Counts never displace a legacy link or its label');
        assert.ok(!tight.some(item => item.style?.italic));
        await update({ PR: 'alpha\nbeta' });
        await mixed(visibleWidth(` · ${pr} +128 −43 · alphabeta`));
        const multiline = (await view()).footer!;
        assert.ok(multiline.some(item => item.text === ' · alpha beta'), 'A legacy line break occupies one cell in the footer');
        assert.ok(!multiline.some(item => item.style?.italic));
        await mixed(1000);
      }
      await update({}, ['PRs']);
    }
    await update({ PR: pr });
    await setMode({ state: 'failed', notification: { key: 'early-failure', message: 'Legacy CI failed' }, recheckAfterSeconds: 10 });
    await automation.tick(); forceDue();
    for (let index = 0; index < 4 && !automation.statuses(task).some((status) => status.field === 'PR' && status.result.state === 'failed'); index++) await automation.tick();
    assert.ok(automation.statuses(task).some((status) => status.field === 'PR' && status.result.state === 'failed'));

    // Multiple PRs share one field slot but keep separate links and current statuses.
    const urls = Array.from({ length: 6 }, (_, index) => `https://github.com/example/repo/pull/${42 + index}`);
    urls[3] = 'https://forgejo.example/git/example/repo/pulls/45';
    await update({ PRs: urls.map((url) => `[Review](${url})`).join('\n'), Next: 'Review all' });
    assert.ok(releasedNotices(automation, task).some((notice) => notice.field === 'PR'), 'Fresh bundled legacy alerts are not hidden before the plural job finishes');
    await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ footer: { maxFields: 2, fields: ['PR', 'Next'] } }));
    const batchResult = { state: 'multiple', items: urls.map((url, index) => ({ url,
      state: ['passing', 'failed', 'pending', 'merged', 'closed', 'error'][index],
      ...(index === 1 ? { notification: { key: 'pr-43-failed', message: 'CI failed' } } : {}),
      ...([1, 3].includes(index) ? { diff: { additions: index * 10, deletions: 0 } } : {}),
    })), notification: { key: 'batch-failure', message: 'PR #43 failed' }, recheckAfterSeconds: 10 };
    await setMode(batchResult);
    await automation.tick(); forceDue();
    for (let index = 0; index < 3; index++) await automation.tick();
    for (const native of [false, true]) {
      const multiple = ViewSchema.parse(JSON.parse(await client.readView({
        ...meta(), 'native-ui/features': { fieldEvents: true, footerNativeActions: native },
      })));
      const links = multiple.footer!.filter((item) => item.url);
      assert.deepEqual(links.map((item) => item.url), urls, 'Legacy duplicate is displayed once');
      assert.deepEqual(links.map((item) => item.style?.color), ['success', 'error', 'warning', 'muted', 'muted', 'muted']);
      assert.equal(multiple.prStatus, 'failing', 'The tab status shows the most urgent PR');
      assert.ok(links.every((item, index) => item.text.includes(`#${42 + index}`)));
      assert.deepEqual(links.map((item) => item.style?.strikethrough), [undefined, undefined, undefined, true, undefined, undefined], 'Only the merged PR is struck');
      assert.ok(multiple.footer!.some((item) => item.text.includes('Next: Review all')), 'PRs consume only one field slot');
    }
    const formatDiff = (width: number) => writeFile(configPath, JSON.stringify({ footer: { maxFields: 2, fields: [{ ...diffField, width }, 'Next'] } }));
    await formatDiff(60);
    const diffView = await view();
    const prText = (v: typeof diffView) => v.footer!.filter(item => item.url).map(item => item.text).join('');
    assert.equal(prText(diffView), ' · #42 #43 +10 −0 #44 #45 #46 #47');
    assert.deepEqual(diffView.footer!.filter(item => item.style?.italic).map(item => item.url), [urls[1], urls[1]]);
    assert.ok(diffView.footer!.some(item => item.text.includes('Next: Review all')), 'Diff segments consume no extra field slots');
    const theme = { fg: (_color: string, text: string) => text, italic: (text: string) => text, strikethrough: (text: string) => `\x1b[9m${text}\x1b[29m` } as any;
    const footer = new NativeFooter(() => [{ uri: 'pinote://ui', view: diffView }], theme, async () => false, () => {});
    const wide = footer.render(160)[0];
    assert.match(stripVTControlCharacters(wide), /#43 \+10 −0/);
    assert.deepEqual(wide.match(/\x1b\[9m.*?\x1b\[29m/g), ['\x1b[9m#45\x1b[29m'], 'Only the merged number is struck');
    const narrow = stripVTControlCharacters(footer.render(visibleWidth(wide) - 5)[0]);
    assert.match(narrow, /#42 #43 #44 #45 #46 #47 · Next: Review all$/, 'Resizing favours links over counts without a new watcher check');
    assert.equal(footer.render(160)[0], wide);
    footer.dispose();
    await writeFile(configPath, JSON.stringify({ footer: { fields: [{ ...diffField, label: 'PRs', format: '<diff> #<number>', width: 100 }] } }));
    await setMode({ state: 'multiple', items: [{ url: urls[0], state: 'merged', diff: { additions: 1, deletions: 2 } }] });
    await update({ PRs: urls[0] }, ['PR']);
    for (let index = 0; index < 3; index++) await automation.tick();
    const mergedView = await view();
    const mergedFooter = new NativeFooter(() => [{ uri: 'pinote://ui', view: mergedView }], theme, async () => false, () => {});
    const mergedWide = mergedFooter.render(160)[0];
    assert.doesNotMatch(stripVTControlCharacters(mergedWide), /\+1|−2/, 'Merged PRs hide their counts');
    assert.deepEqual(mergedWide.match(/\x1b\[9m.*?\x1b\[29m/g), ['\x1b[9m#42\x1b[29m'], 'Labels stay plain');
    for (let width = 1; width < visibleWidth(mergedWide); width++) {
      const clipped = mergedFooter.render(width)[0];
      assert.ok(visibleWidth(clipped) <= width && !stripVTControlCharacters(clipped).includes('[0m'), 'Clipping never splits terminal codes');
    }
    mergedFooter.dispose();
    await writeFile(configPath, JSON.stringify({ footer: { fields: [{ ...diffField, format: '<diff>', width: 100 }] } }));
    assert.deepEqual((await view()).footer!.filter((item) => item.url).map((item) => item.text), [' · #42'], 'A counts-only format keeps the merged link');
    await update({ PR: pr, PRs: urls.map((url) => `[Review](${url})`).join('\n') });
    await setMode(batchResult);
    for (let index = 0; index < 3; index++) await automation.tick();
    await formatDiff(28);
    assert.equal(prText(await view()), ' · #42 #43 #44 #45 #46 #47', 'Drop counts before clipping PR links');
    await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ footer: { fields: [{ name: 'PR', label: '', format: '<value>', width: 1000 }] } }));
    const labeled = (await view()).footer!.filter((item) => item.url);
    assert.deepEqual(labeled.map((item) => item.url), urls);
    assert.ok(labeled.every((item) => item.text.includes('Review') && !item.text.includes('https://')), 'Legacy <value> formats preserve Markdown labels');
    await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ footer: { maxFields: 2, fields: ['PR', 'Next'] } }));
    forceDue('PRs'); await automation.tick();
    assert.ok((await view()).watcherDiagnostics?.failures.some((failure) => failure.fields.includes('PRs')), 'Repeated partial errors remain visible in terminal-only diagnostics');
    const observations = JSON.parse(await agentContext()).checks.fields;
    assert.deepEqual(observations.find((status: any) => status.field === 'PRs').result.items, [batchResult.items[1]],
      'Only the actionable item enters context, not routine or unavailable observations');
    assert.equal(task.agent_notes.PR, pr, 'Legacy values are preserved without migrating task data');
    await update({ PR: urls[1] }); // Both fields now contain the same failing PR.
    await automation.tick(); forceDue();
    for (let index = 0; index < 3; index++) await automation.tick();
    forceDue('PRs'); await automation.tick();
    const currentNotices = releasedNotices(automation, task).filter((notice) => ['PR', 'PRs'].includes(notice.field));
    assert.equal(currentNotices.length, 1, 'Overlapping legacy/new fields deliver only the plural alert');
    assert.equal(currentNotices[0].field, 'PRs');
    const outage = { ...batchResult, items: batchResult.items.map((item) => item.notification ? { ...item, state: 'error' } : item) };
    await setMode(outage); forceDue();
    for (let index = 0; index < 3; index++) await automation.tick();
    const fallback = releasedNotices(automation, task).filter((notice) => ['PR', 'PRs'].includes(notice.field));
    assert.equal(fallback.length, 1, 'Fresh legacy failures remain visible while the plural check is unavailable');
    assert.equal((await view()).footer!.find((item) => item.url === urls[1])?.style?.color, 'error', 'Fresh legacy observations also supply the fallback colour');
    assert.equal(fallback[0].id, currentNotices[0].id, 'Fallback never retriggers an acknowledged failure');
    assert.deepEqual(releasedNotices(automation, task, [currentNotices[0].id]).filter((notice) => ['PR', 'PRs'].includes(notice.field)), []);
    await setMode({ state: 'error' }); forceDue();
    for (let index = 0; index < 3; index++) await automation.tick();
    assert.ok(!releasedNotices(automation, task).some((notice) => ['PR', 'PRs'].includes(notice.field)), 'Unavailable failures never trigger workers');
    await setMode({ ...batchResult, notification: { ...batchResult.notification, message: 'PR #43 checks still failing' } });
    forceDue();
    for (let index = 0; index < 3; index++) await automation.tick();
    const recoveredNotices = releasedNotices(automation, task).filter((notice) => ['PR', 'PRs'].includes(notice.field));
    assert.equal(recoveredNotices.length, 1);
    assert.equal(recoveredNotices[0].id, currentNotices[0].id, 'Recovery and message changes preserve the failure receipt');
    assert.deepEqual(releasedNotices(automation, task, [currentNotices[0].id]).filter((notice) => ['PR', 'PRs'].includes(notice.field)), []);
    await setMode({ ...batchResult, items: batchResult.items.map((item) => item.notification ? { ...item, state: 'passing', notification: undefined } : item), notification: undefined });
    forceDue('PRs'); await automation.tick();
    assert.equal((await view()).footer!.find((item) => item.url === urls[1])?.style?.color, 'success');
    assert.equal((await view()).prStatus, 'pending', 'Closed and unavailable PRs rank below every other tab status');
    await setMode({ state: 'failed', notification: { key: 'new-legacy-head', message: 'Fresh legacy CI failure' }, recheckAfterSeconds: 10 });
    forceDue('PR'); await automation.tick();
    assert.ok(releasedNotices(automation, task).some((notice) => notice.field === 'PR' && notice.message === 'Fresh legacy CI failure'), 'An older plural passing result never suppresses a newer legacy failure');
    assert.equal((await view()).footer!.find((item) => item.url === urls[1])?.style?.color, 'error', 'Footer colours use the latest available observation');
    await setMode(batchResult); forceDue('PRs'); await automation.tick();
    await setMode({ state: 'passing', recheckAfterSeconds: 10 }); forceDue('PR'); await automation.tick();
    assert.ok(!releasedNotices(automation, task).some((notice) => ['PR', 'PRs'].includes(notice.field)), 'An older plural failure never alerts after a newer legacy recovery');
    assert.equal((await view()).footer!.find((item) => item.url === urls[1])?.style?.color, 'success');
    const twoFailures = { ...batchResult, items: batchResult.items.map((item, index) => index === 0
      ? { ...item, state: 'failed', notification: { key: 'other-pr', message: 'Other PR CI failed' } } : item),
      notification: { key: 'two-failures', message: `${urls[0]} failed\n${urls[1]} failed` } };
    await setMode(twoFailures); forceDue('PRs'); await automation.tick();
    releasedNotices(automation, task);
    const oldClientNotices = (await view()).fieldNotifications!.filter((notice) => notice.field === 'PRs');
    assert.equal(oldClientNotices.length, 2);
    assert.ok(oldClientNotices.every((notice) => !notice.receiptIds), 'Older clients receive individual compatible notices');
    const groupedResource = await client.readView({ ...meta(), 'native-ui/features': { ...meta()['native-ui/features'], fieldReceiptGroups: true } });
    const groupedNotices = ViewSchema.parse(JSON.parse(groupedResource)).fieldNotifications!.filter((notice) => notice.field === 'PRs');
    assert.equal(groupedNotices.length, 1);
    assert.deepEqual(new Set(groupedNotices[0].receiptIds), new Set(oldClientNotices.map((notice) => notice.id)), 'Opted-in clients get one group with every independent receipt');
    await setMode({ state: 'passing', recheckAfterSeconds: 10 }); forceDue('PR'); await automation.tick();
    const remaining = releasedNotices(automation, task).filter((notice) => notice.field === 'PRs');
    assert.equal(remaining.length, 1);
    assert.equal((await view()).footer!.find((item) => item.url === urls[1])?.style?.color, 'success', 'The newer legacy recovery remains the displayed observation');
    assert.ok(remaining[0].message.includes(urls[0]) && !remaining[0].message.includes(urls[1]), 'A remaining plural alert excludes the newer legacy recovery');
    const partialOutage = { ...twoFailures, items: twoFailures.items.map((item, index) => index === 0 ? { ...item, state: 'error' }
      : index === 1 ? { ...item, state: 'passing', notification: undefined } : item),
      notification: { key: 'remaining-failure', message: `${urls[0]} failed` } };
    await setMode(partialOutage); forceDue('PRs'); await automation.tick();
    assert.ok(!releasedNotices(automation, task).some((notice) => notice.field === 'PRs'));
    await setMode({ ...partialOutage, items: partialOutage.items.map((item, index) => index === 0 ? { ...item, state: 'failed' } : item) });
    forceDue('PRs'); await automation.tick();
    assert.deepEqual(releasedNotices(automation, task, [remaining[0].id]).filter((notice) => ['PR', 'PRs'].includes(notice.field)), [], 'A shrinking known failure set preserves its acknowledged receipt through partial outage and recovery');
    const latestFailure = { key: 'multi', message: 'Latest legacy CI failed' };
    await setMode({ state: 'failed', notification: latestFailure, recheckAfterSeconds: 10 }); forceDue('PR'); await automation.tick();
    const latestLegacy = releasedNotices(automation, task).find((notice) => notice.field === 'PR')!;
    assert.ok(latestLegacy);
    const caughtUp = { ...twoFailures, items: twoFailures.items.map((item, index) => index === 1 ? { ...item, notification: latestFailure } : item),
      notification: { key: 'caught-up', message: 'Both PRs failed' } };
    await setMode(caughtUp); forceDue('PRs'); await automation.tick();
    const receipts = [remaining[0].id, latestLegacy.id];
    assert.deepEqual(releasedNotices(automation, task, receipts).filter((notice) => ['PR', 'PRs'].includes(notice.field)), [], 'Plural catch-up inherits the receipt of a failure already reported by the legacy alias');
    const newOther = { ...caughtUp, items: caughtUp.items.map((item, index) => index === 0 ? { ...item, notification: { key: 'new-other-head', message: 'New other PR failure' } } : item), notification: { key: 'new-other', message: 'New other PR failure' } };
    await setMode(newOther); forceDue('PRs'); await automation.tick();
    const newNotice = releasedNotices(automation, task, receipts).find((notice) => notice.field === 'PRs');
    assert.ok(newNotice, 'A genuinely new failure still gets a new receipt');
    receipts.push(newNotice.id);
    const added = { url: 'https://github.com/example/repo/pull/99', state: 'passing' };
    await update({ PRs: `${urls[0]}\n${urls[1]}\n${added.url}` }); await automation.tick();
    assert.ok(!automation.statuses(task).some((status) => status.field === 'PRs' && !status.stale), 'Edited fields still require a fresh observation');
    await setMode({ ...newOther, items: [...newOther.items.slice(0, 2), added], notification: { key: 'edited-list', message: 'Same failures after list edit' } });
    forceDue('PRs'); await automation.tick();
    assert.deepEqual(releasedNotices(automation, task, receipts).filter((notice) => ['PR', 'PRs'].includes(notice.field)), [], 'Adding a passing PR and removing other URLs preserves acknowledged failures for unchanged links');
    await setMode({ state: 'failed', notification: { key: 'custom-legacy', message: 'Custom PR alert' }, recheckAfterSeconds: 10 });
    forceDue();
    for (let index = 0; index < 3; index++) await automation.tick();
    assert.ok(releasedNotices(automation, task).some((notice) => notice.field === 'PR'), 'Custom non-batch watchers keep their independent legacy alerts');
    await update({ PR: pr, PRs: urls[1] });
    const edited = await view();
    assert.deepEqual(edited.footer!.filter((item) => item.url).map((item) => item.url), [urls[1], pr]);
    assert.equal(edited.footer!.find((item) => item.url === urls[1])?.style?.color, 'muted', 'Edited values never inherit stale statuses');
    assert.equal(edited.prStatus, 'unknown', 'A PR without a current status is unknown on the tab');

    // Valid large fields/results must not break otherwise-readable task context.
    await update(Object.fromEntries(Array.from({ length: 32 }, (_, index) => [`Field${index}`, 'v'.repeat(900)])), ['PR', 'PRs', 'Next']);
    await setMode({ state: 'passing', summary: 's'.repeat(1000), notification: { key: 'large', message: 'n'.repeat(1000) } });
    await automation.tick();
    for (let index = 0; index < 20; index++) await automation.tick();
    const largeContext = await agentContext();
    assert.ok(largeContext.length <= 64_000);
    assert.match(largeContext, /"omitted":[1-9]/);
    assert.ok(largeContext.includes('v'.repeat(900)), 'complete field values remain in task context');
    // The budget applies to the delivered message, where each markup character takes six.
    await update(Object.fromEntries(Array.from({ length: 32 }, (_, index) => [`Field${index}`, '<&>'.repeat(100)])), ['PR', 'PRs', 'Next']);
    for (let index = 0; index < 8; index++) await automation.tick();
    const markup = JSON.parse(await agentContext());
    assert.ok(JSON.stringify(markup.task).length < 12_000, 'Unescaped, the task is far below the budget');
    const delivered = agentMessage(markup); // Throws over budget.
    assert.ok(delivered.length > 57_000 && delivered.length <= 64_000);
    assert.ok(!markup.checks || markup.checks.omitted > 0, 'Optional checks are dropped first');
    assert.equal(markup.task.fields.Field31, '<&>'.repeat(100), 'complete field values remain in task context');

    await setMode({ large: true });
    await assert.rejects(runFieldHandler(handler, {}, new AbortController().signal));
    const sleeper = join(dir, 'sleep.mjs');
    await writeFile(sleeper, '#!/usr/bin/env node\nsetInterval(()=>{},1000);\n', { mode: 0o700 });
    await assert.rejects(runFieldHandler(sleeper, {}, new AbortController().signal, 50));
  } finally {
    await client?.close(); await automation?.close();
    names.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]; });
    await rm(dir, { recursive: true, force: true });
  }
});

test('idle ticks start no CLI process; a committed change is read on the next tick', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-idle-'));
  const names = ['XDG_DATA_HOME', 'XDG_STATE_HOME'];
  const previous = names.map((n) => process.env[n]);
  Object.assign(process.env, { XDG_DATA_HOME: dir, XDG_STATE_HOME: dir });
  const real = fileURLToPath(new URL('../../backend/bin/note', import.meta.url));
  const command = join(dir, 'note'), handler = join(dir, 'handler.mjs'), log = join(dir, 'cli.log');
  await writeFile(command, `#!/bin/sh\necho "$2" >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o700 });
  await writeFile(handler, '#!/usr/bin/env node\nconsole.log("{}");\n', { mode: 0o700 });
  const note = async (...args: string[]) => JSON.parse((await exec(real, ['--no-notify', ...args])).stdout);
  const reads = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter((line) => line === 'field-events').length;
  let enabled = true;
  const automation = await FieldAutomation.open({ path: join(dir, 'state.db'), noteCommand: command,
    watchers: () => discoverFieldWatchers({ fieldWatchers: [{ path: handler, enabled }] }) });
  try {
    let task = await note('add', '--json', '--', 'Idle');
    for (let i = 0; i < 3; i++) await automation.tick(); // Drain history, then settle.
    const settled = await reads();
    assert.ok(settled > 0);
    for (let i = 0; i < 5; i++) await automation.tick();
    assert.equal(await reads(), settled);
    task = await note('agent', 'update', String(task.id), '--expected-updated-at', task.updated_at, '--set-json', '{"Build":"1"}');
    await automation.tick();
    assert.equal(await reads(), settled + 1);
    const jobs = () => { const db = new DatabaseSync(join(dir, 'state.db')); try { return db.prepare('SELECT count(*) AS jobs FROM fw_jobs').get()!.jobs; } finally { db.close(); } };
    assert.equal(jobs(), 1);
    for (let i = 0; i < 3; i++) await automation.tick(); // Run the check and settle again.
    // A reader never erases saved state; the scheduler does once a tick sees the watcher disabled.
    enabled = false; assert.deepEqual(automation.failures(), []);
    assert.equal(jobs(), 1);
    // Re-enabling resets the watcher's cursor: history is read again without a new commit.
    await automation.tick(); enabled = true;
    assert.equal(jobs(), 0);
    await automation.tick();
    assert.equal(jobs(), 1);
  } finally {
    await automation.close();
    names.forEach((n, i) => { if (previous[i] === undefined) delete process.env[n]; else process.env[n] = previous[i]; });
    await rm(dir, { recursive: true, force: true });
  }
});

test('a database locked by another process delays checks only by a moment', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-locked-'));
  const names = ['XDG_DATA_HOME', 'XDG_STATE_HOME'];
  const previous = names.map((n) => process.env[n]);
  Object.assign(process.env, { XDG_DATA_HOME: dir, XDG_STATE_HOME: dir });
  const real = fileURLToPath(new URL('../../backend/bin/note', import.meta.url));
  const command = join(dir, 'note'), handler = join(dir, 'handler.mjs'), log = join(dir, 'cli.log'), locked = join(dir, 'locked'), ran = join(dir, 'ran');
  // The second read of history ends once the test holds the lock, so the scheduler meets it before it starts the check.
  await writeFile(command, `#!/bin/sh\nout=$('${real}' "$@") || exit\necho "$2" >> '${log}'\nif [ "$(grep -c field-events '${log}')" = 2 ]; then while [ ! -e '${locked}' ]; do sleep 0.02; done; fi\nprintf '%s\\n' "$out"\n`, { mode: 0o700 });
  await writeFile(handler, `#!/usr/bin/env node\nimport fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(ran)}, '');\nconsole.log('{}');\n`, { mode: 0o700 });
  const until = async (check: () => Promise<boolean>, text: string) => {
    for (const end = Date.now() + 8000; !await check();) { assert.ok(Date.now() < end, text); await new Promise((done) => setTimeout(done, 20)); }
  };
  const store = new Store(join(dir, 'pinote/notes.db')), id = store.add('Locked');
  store.update_agent(id, { Build: '1' }, [], { expected_updated_at: store.get(id).updated_at }); store.close();
  const writer = new DatabaseSync(join(dir, 'pinote/notes.db')), failures: string[] = [];
  const automation = await FieldAutomation.open({ path: join(dir, 'state.db'), noteCommand: command,
    watchers: () => discoverFieldWatchers({ fieldWatchers: [{ path: handler, enabled: true }] }),
    log: (failure) => { failures.push(JSON.stringify(failure)); writer.exec('ROLLBACK'); } });
  try {
    automation.start();
    await until(async () => (await readFile(log, 'utf8').catch(() => '')) === 'field-events\nfield-events\n', 'history is read twice before the check');
    writer.exec('BEGIN EXCLUSIVE'); await writeFile(locked, '');
    await until(() => readFile(ran).then(() => true, () => false), 'the check runs once the database is free');
    assert.equal(failures.length, 1); assert.match(failures[0], /"step".*errcode=5/);
  } finally {
    await automation.close(); writer.close();
    names.forEach((n, i) => { if (previous[i] === undefined) delete process.env[n]; else process.env[n] = previous[i]; });
    await rm(dir, { recursive: true, force: true });
  }
});

test('a reset PR watcher checks the PRs of open tasks without replaying history', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-reset-'));
  const names = ['XDG_DATA_HOME', 'XDG_STATE_HOME'];
  const previous = names.map((n) => process.env[n]);
  Object.assign(process.env, { XDG_DATA_HOME: dir, XDG_STATE_HOME: dir });
  const command = fileURLToPath(new URL('../../backend/bin/note', import.meta.url));
  const path = join(dir, 'state.db'), handler = join(dir, 'handler.mjs');
  await writeFile(handler, '#!/usr/bin/env node\nconsole.log(JSON.stringify({state:"passing"}));\n', { mode: 0o700 });
  const url = (number: number) => `https://github.com/example/repo/pull/${number}`;
  let interval = 60;
  const automation = await FieldAutomation.open({ path, noteCommand: command,
    watchers: () => discoverFieldWatchers({ fieldWatchers: [{ path: handler, enabled: true }] })
      .map((watcher) => ({ ...watcher, bundled: true, name: 'GitHub PR', params: { interval } })) });
  const jobs = () => { const db = new DatabaseSync(path); try {
    return db.prepare("SELECT task_id AS id, json_extract(job,'$.event.value') AS value, json_extract(job,'$.result') IS NOT NULL AS checked FROM fw_jobs ORDER BY task_id").all().map((row) => ({ ...row }));
  } finally { db.close(); } };
  const store = new Store(join(dir, 'pinote/notes.db'));
  try {
    const add = (text: string, PRs: string[]) => { const id = store.add(text); return store.update_agent(id, { PRs }, [], { expected_updated_at: store.get(id).updated_at }); };
    const open = add('Open', [url(1), url(2)]), done = add('Done', [url(3)]);
    store.transition(done.id, 'done');
    // More history than one read returns.
    for (let i = 0; i < 40; i++) store.add(`Filler ${i}`);
    await automation.tick(); await automation.tick();
    const id = Number(open.id), value = `${url(1)}\n${url(2)}`;
    assert.deepEqual(jobs(), [{ id, value, checked: 1 }]);

    // An undone draft emits no event, so a reset must not pick it up.
    store.update_agent(open.id, { PRs: [url(9)] }, [], { expected_updated_at: open.updated_at, autosave: true });
    interval = 120;
    await automation.tick();
    assert.deepEqual(jobs(), [{ id, value, checked: 0 }], 'The next tick queues the committed PRs again');

    const late = add('Late', [url(4)]);
    await automation.tick();
    assert.deepEqual(jobs().map((job) => job.value), [value, url(4)], 'Later changes still arrive');
    assert.equal(jobs()[1].id, Number(late.id));
  } finally {
    store.close();
    await automation.close();
    names.forEach((n, i) => { if (previous[i] === undefined) delete process.env[n]; else process.env[n] = previous[i]; });
    await rm(dir, { recursive: true, force: true });
  }
});

test('alerts wait for the user, reach one conversation once, and return only for a new failure', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-wake-'));
  const names = ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'PI_CODING_AGENT_DIR'];
  const previous = names.map((n) => process.env[n]);
  Object.assign(process.env, { XDG_DATA_HOME: dir, XDG_STATE_HOME: dir, PI_CODING_AGENT_DIR: dir });
  const command = fileURLToPath(new URL('../../backend/bin/note', import.meta.url));
  const path = join(dir, 'state.db'), handler = join(dir, 'handler.mjs'), states = join(dir, 'states.json');
  await writeFile(handler, `#!/usr/bin/env node
import {readFileSync} from 'node:fs';
const {value}=JSON.parse(readFileSync(0,'utf8')), states=JSON.parse(readFileSync(${JSON.stringify(states)},'utf8'));
if(value.split('\\n').some(url=>states[url]==='crash')) process.exit(1);
const items=value.split('\\n').map(url=>{const [state,head]=states[url].split(' ');
  return {url,state,...(['conflict','failed'].includes(state)&&{notification:{key:url+state+head,message:state}})};});
console.log(JSON.stringify({state:'multiple',items,recheckAfterSeconds:10}));
`, { mode: 0o700 });
  const note = async (...args: string[]) => JSON.parse((await exec(command, ['--no-notify', ...args])).stdout);
  const automation = await FieldAutomation.open({ path, noteCommand: command,
    watchers: () => discoverFieldWatchers({ fieldWatchers: [{ path: handler, enabled: true }] }).map((watcher) => ({ ...watcher, bundled: true, name: 'GitHub PR' })) });
  try {
    const url = 'https://github.com/example/repo/pull/', tasks: any[] = [];
    for (const number of [1, 2]) {
      let task = await note('add', '--json', '--', 'PR ' + number);
      task = await note('agent', 'start', String(task.id), '--expected-updated-at', task.updated_at);
      tasks.push(await note('agent', 'update', String(task.id), '--expected-updated-at', task.updated_at, '--set-json', JSON.stringify({ PRs: url + number })));
    }
    const [task] = tasks;
    const check = async (first: string) => {
      await writeFile(states, JSON.stringify({ [url + 1]: first, [url + 2]: 'conflict a' }));
      await automation.tick();
      const db = new DatabaseSync(path); db.exec("UPDATE fw_jobs SET job=json_set(job, '$.due', 0)"); db.close();
      for (let index = 0; index < 4; index++) await automation.tick();
    };
    await check('conflict a');
    assert.deepEqual(automation.alerts().map(({ ids, ...alert }) => alert), [1, 2].map((number, index) => ({ taskId: tasks[index].id, messages: ['PR #' + number + ' conflict'], waiting: false, released: false })), 'Every conflict is shown');
    assert.deepEqual(automation.notices(task), [], 'Nothing reaches Pi before the user asks');
    assert.equal(automation.wake(task.id, [randomUUID()]), 0, 'An alert the user has not seen is not released');
    assert.equal(automation.wake(task.id, automation.alerts()[0].ids), 1);
    assert.deepEqual(automation.alerts().map(({ waiting }) => waiting), [true, false], 'Only this task is released');
    const [notice] = automation.notices(task);
    assert.match(notice.message, /conflict/);
    assert.equal(automation.accept(task.id, [notice.id]), true);
    assert.equal(automation.accept(task.id, [notice.id]), false, 'Only one conversation can send it');
    assert.equal(automation.accept(task.id, [notice.id], true), true);
    assert.equal(automation.notices(task).length, 1, 'A failed send can be retried');
    assert.equal(automation.accept(task.id, [notice.id, randomUUID()]), false, 'A group is taken whole or not at all');
    assert.equal(automation.notices(task).length, 1);
    assert.deepEqual(automation.notices(task, [notice.id]), []);
    assert.deepEqual(automation.alerts().map(({ taskId }) => taskId), [tasks[1].id], 'A received alert leaves the list');
    assert.deepEqual(automation.notices(task), [], 'Another conversation does not start on it again');
    await check('conflict b');
    assert.deepEqual(automation.alerts().map(({ waiting }) => waiting), [false, false], 'A new conflict is shown again');
    assert.deepEqual(automation.notices(task), []);
    await check('passing');
    assert.deepEqual(automation.alerts().map(({ taskId }) => taskId), [tasks[1].id], 'A resolved alert disappears');
  } finally {
    await automation.close();
    names.forEach((n, i) => { if (previous[i] === undefined) delete process.env[n]; else process.env[n] = previous[i]; });
    await rm(dir, { recursive: true, force: true });
  }
});

test('a Pi session brings only its own healthy PR checks forward', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-recheck-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const names = ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'PI_CODING_AGENT_DIR'];
  const previous = names.map((name) => process.env[name]);
  t.after(() => names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; }));
  for (const name of names) process.env[name] = dir;
  const path = join(dir, 'state.db'), pr = 'https://github.com/example/repo/pull/1';
  const watchers = () => discoverFieldWatchers({}).map((watcher) => ({ ...watcher, enabled: ['GitHub PR', 'Run command'].includes(watcher.name) }));
  const github = watchers().find((watcher) => watcher.name === 'GitHub PR')!.id, other = watchers().find((watcher) => watcher.name === 'Run command')!.id;
  const automation = await FieldAutomation.open({ path, watchers });
  const db = new DatabaseSync(path);
  t.after(async () => { db.close(); await automation.close(); });
  const now = Date.now(), later = now + 60_000, checked = (ago: number) => new Date(now - ago).toISOString();
  const add = (watcherId: string, taskId: number, field: string, job: object) => db.prepare('INSERT INTO fw_jobs VALUES (?,?,?,?)').run(watcherId, taskId, field,
    JSON.stringify({ watcherId, event: { id: 1, taskId, field, event: 'added', value: pr, previousValue: null }, attempts: 0, due: later, checkedAt: checked(30_000), ...job }));
  const due = (watcherId: string, taskId: number, field = 'PRs') =>
    (db.prepare("SELECT json_extract(job,'$.due') AS due FROM fw_jobs WHERE watcher_id=? AND task_id=? AND field=?").get(watcherId, taskId, field) as { due: number | null }).due;
  add(github, 1, 'PRs', {}); add(github, 1, 'PR', { checkedAt: checked(2000) }); add(other, 1, 'PRs', {}); add(github, 2, 'PRs', {});
  add(github, 3, 'PRs', { failures: 1, stale: true }); add(github, 4, 'PRs', { due: null }); add(github, 5, 'PRs', { due: now - 1000 });
  add(github, 6, 'PRs', { due: null, result: { state: 'multiple', items: [{ url: pr, state: 'closed' }] } });
  for (const id of [1, 3, 4, 5, 6]) automation.recheckPRs(id);
  assert.ok(due(github, 1)! >= now && due(github, 1)! <= Date.now(), 'due at once');
  assert.equal(due(github, 1, 'PR'), now + 8000, 'two observations stay at least 10 seconds apart');
  assert.equal(due(other, 1), later, 'other watchers keep their schedule');
  assert.equal(due(github, 2), later, 'other tasks keep their schedule');
  assert.equal(due(github, 3), later, 'failed checks keep their retry delay');
  assert.equal(due(github, 4), null, 'final results stay final');
  assert.ok(due(github, 6)! >= now, 'a closed PR may be open again');
  assert.equal(due(github, 5), now - 1000, 'a due or running check is not replaced');
});

test('PR display selects a usable observation and returns only display data', () => {
  const url = 'https://github.com/example/repo/pull/1', other = `${url}2`, unchecked = `${url}3`;
  const diff = { additions: 6, deletions: 0 };
  const batch: FieldStatus = { watcherId: 'batch', field: 'PRs', value: `- [Review](https://github.com/Example/Repo/pull/1/)\n${other}\n${unchecked}`,
    checkedAt: '2026-01-02T00:00:00Z', stale: false, result: { state: 'multiple', items: [
      { url, state: 'error', diff },
      { url: other, state: 'merged', diff, display: { color: 'warning' }, summary: 'Private summary', notification: { key: 'key', message: 'Private message' } },
    ] } };
  const legacy: FieldStatus = { watcherId: 'legacy', field: 'PR', value: url, checkedAt: '2026-01-01T00:00:00Z', stale: false,
    result: { state: 'passing', diff } };
  assert.deepEqual(prDisplay([batch, legacy], url), { state: 'passing', color: 'success', diff }, 'A fresh legacy result beats a newer error');
  assert.deepEqual(prDisplay([batch, legacy], other), { state: 'merged', color: 'accent', diff });
  assert.deepEqual(prDisplay([batch], url), { state: 'error', color: 'muted' });
  assert.deepEqual(prDisplay([{ ...batch, stale: true }], other), { state: 'stale', color: 'muted' });
  assert.deepEqual(prDisplay([batch], unchecked), { color: 'muted' }, 'A batch result is not an observation for an omitted URL');
  assert.deepEqual(prDisplay([{ ...legacy, value: other }], url), { color: 'muted' }, 'A result for another URL is not displayed');
  assert.deepEqual(prDisplay([{ ...legacy, result: { state: 'constructor', display: { color: 'text' } } }], url), { state: 'constructor', color: 'text' });
});

test('the tab PR status ignores newer observations without a PR state', () => {
  const url = 'https://github.com/example/repo/pull/1';
  const task: any = { id: 1, agent_notes: { PRs: url } };
  const status = (watcherId: string, checkedAt: string, result: object) => ({ watcherId, field: 'PRs', value: url, result, checkedAt, stale: false });
  const failed = status('pr', '2026-01-01T00:00:00Z', { state: 'failed' });
  assert.equal(prStatus({ task, fieldStatuses: [failed, status('notes', '2026-01-02T00:00:00Z', { summary: 'Reviewed' })] }), 'failing');
  assert.equal(prStatus({ task, fieldStatuses: [failed, status('pr2', '2026-01-02T00:00:00Z', { state: 'closed' })] }), 'closed', 'A newer closed state still wins');
  assert.equal(prStatus({ task, fieldStatuses: [] }), 'unknown', 'An unchecked PR is unknown');
  const pair: any = { id: 1, agent_notes: { PRs: `${url}\n${url}0` } };
  const mixed = { ...failed, value: pair.agent_notes.PRs, result: { state: 'multiple', items: [{ url, state: 'closed' }, { url: `${url}0`, state: 'error' }] } };
  assert.equal(prStatus({ task: pair, fieldStatuses: [mixed] }), 'unknown', 'An unavailable PR outranks a closed one');
  assert.equal(prStatus({ task: { id: 1, agent_notes: {} } as any, fieldStatuses: [] }), undefined, 'No PR, no status');
  const passing = Array.from({ length: 64 }, (_, index) => `https://github.com/example/repo/pull/${index + 2}`);
  const full: any = { id: 1, agent_notes: { PRs: passing.join('\n'), PR: url } };
  const batch = { watcherId: 'pr', field: 'PRs', value: full.agent_notes.PRs, result: { state: 'multiple', items: passing.map((item) => ({ url: item, state: 'passing' })) }, checkedAt: '2026-01-01T00:00:00Z', stale: false };
  assert.equal(prStatus({ task: full, fieldStatuses: [batch, { ...failed, field: 'PR' }] }), 'failing', 'A full PRs field never hides the legacy PR');
  const value = [...passing, url].join('\n');
  const extended = { ...batch, value, result: { ...batch.result, items: [...batch.result.items, { url, state: 'failed' }] } };
  assert.equal(prStatus({ task: { ...full, agent_notes: { PRs: value } }, fieldStatuses: [extended] }), 'failing');
});
