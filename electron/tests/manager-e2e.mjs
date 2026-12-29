// Exercise the real sandboxed UI and IPC through a one-request bridge fixture. No Kitty or Pi is started.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { saveFailure } from './diagnostics.mjs';
import { _electron } from 'playwright';
import { closeApp } from './close-app.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-manager-e2e-'));
const env = { ...process.env, HOME: join(root, 'home'), XDG_DATA_HOME: join(root, 'data'), XDG_STATE_HOME: join(root, 'state'),
  XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'cache'), XDG_RUNTIME_DIR: join(root, 'runtime'),
  PI_CODING_AGENT_DIR: join(root, 'pi-agent'), NO_AT_BRIDGE: '1', GIO_USE_VFS: 'local', GSETTINGS_BACKEND: 'memory',
  PINOTE_BRIDGE_COMMAND: join(root, 'bridge.cjs'), TEST_MANAGER_ROOT: root };
for (const name of Object.keys(env)) if (/^(KITTY_|PINOTE_(?!BRIDGE_COMMAND$)|PI_SESSION)|^(WAYLAND_DISPLAY|I3SOCK|SWAYSOCK|ELECTRON_RUN_AS_NODE)$/.test(name)) delete env[name];
for (const key of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[key], { mode: 0o700 });
const data = join(env.XDG_DATA_HOME, 'pinote'), profile = join(data, 'electron');
await mkdir(profile, { recursive: true });
await writeFile(join(profile, 'window.json'), JSON.stringify({ startup: { size: { width: 568, height: 380 } } }));
const stateFile = join(root, 'manager.json'), record = join(root, 'requests');
// The test and bridge processes read this file while the other writes it, so replace it atomically.
const set = async (state, occupied = 0, waiting = 0, tasks) => {
  await writeFile(`${stateFile}.tmp`, JSON.stringify({ state, occupied, waiting, max_parallel: 3, tasks }));
  await rename(`${stateFile}.tmp`, stateFile);
};
await set('stopped');
await writeFile(record, '');
await writeFile(env.PINOTE_BRIDGE_COMMAND, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const root = process.env.TEST_MANAGER_ROOT, file = path.join(root, 'manager.json');
const { operation, params } = JSON.parse(fs.readFileSync(0, 'utf8'));
const save = state => { const temp = file + '.' + process.pid; fs.writeFileSync(temp, JSON.stringify(state)); fs.renameSync(temp, file); };
const success = result => console.log(JSON.stringify({ protocol: 1, ok: true, result }));
switch (operation) {
  case 'handshake': success({ version: '0.91.0', database: ${JSON.stringify(join(data, 'notes.sqlite'))}, protocol: 1 }); break;
  case 'snapshot': {
    const task = { id: 1, text: 'Managed task', state: 'in_progress', created_at: '1', updated_at: '1', tag: null,
      remind_at: null, reminder_due_at: null, archived_at: null, agent_notes: {}, agent_event_id: 0, pi_sessions: [],
      agent_status: 'working', agent_report: null, agent_feedback: null, agent_origin: null, creator_session: null, related_task_id: null };
    const { occupied, tasks } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const notes = tasks ? tasks.map(fields => ({ ...task, ...fields })) : occupied ? [task] : [];
    success({ notes, tags: [], config: { maxVisibleNotes: 10, markdownPreview: false } }); break;
  }
  case 'completions': success([]); break;
  case 'image_prune': console.log(JSON.stringify({ protocol: 1, ok: false, error: { code: 'internal', message: 'Backend response timed out.' } })); break;
  case 'add': {
    assert.equal(params.assign, true);
    const current = JSON.parse(fs.readFileSync(file, 'utf8'));
    current.state = 'starting';
    current.tasks = [{ id: 2, state: 'active', agent_status: 'assigned' }];
    save(current);
    success({ changed: true, id: 2, managerWake: 'uncertain' }); break;
  }
  case 'manager': {
    assert.deepEqual(Object.keys(params), ['action']);
    assert.ok(['status', 'start', 'stop', 'focus'].includes(params.action));
    fs.appendFileSync(path.join(root, 'requests'), params.action + '\\n');
    const { tasks, ...current } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (params.action === 'start') {
      assert.ok(['stopped', 'disconnected'].includes(current.state));
      setTimeout(() => { current.state = 'starting'; save(current); success(current); }, 400);
    } else if (params.action === 'stop') {
      assert.ok(['running', 'starting'].includes(current.state));
      current.state = current.occupied ? 'disconnected' : 'stopped';
      save(current); success(current);
    } else success(current);
    break;
  }
  default: throw Error('Unexpected test operation: ' + operation);
}
`, { mode: 0o700 });
const calls = async () => (await readFile(record, 'utf8')).trim().split('\n').filter(Boolean);
const pause = ms => new Promise(done => setTimeout(done, ms));
const until = async (check, description) => {
  for (let i = 0; i < 100; i++) { if (await check()) return; await pause(50); }
  assert.fail(description);
};
let app, page, passed = false; const errors = [];
try {
  app = await _electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: [resolve('dist/main.cjs')], env, chromiumSandbox: true, timeout: 20000 });
  page = await app.firstWindow();
  // Playwright otherwise emulates focus, overriding Electron's actual window lifecycle.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  page.on('pageerror', error => errors.push(String(error)));
  const control = page.locator('#toolbar .manager-control'), panel = page.getByRole('dialog', { name: 'Queue manager', exact: true });
  const waitName = name => page.getByRole('button', { name, exact: true }).waitFor();
  await waitName('Start manager');
  const initial = await calls(); assert.ok(initial.length >= 1 && initial.every(action => action === 'status'));
  await pause(2250); assert.deepEqual(await calls(), initial, 'Stopped managers are not polled');
  await until(async () => {
    const logs = join(env.XDG_STATE_HOME, 'pinote/electron');
    return (await Promise.all((await readdir(logs)).map(name => readFile(join(logs, name, 'app.log'), 'utf8').catch(() => '')))).join('').includes('Unused images were not deleted');
  }, 'A failed image cleanup is logged');
  assert.ok(await page.locator('#notice').isHidden(), 'A failed image cleanup shows no notice');
  for (const params of [{ action: 'resume' }, { action: 'start', session: 'override' }, { action: 'focus', path: '/override' }, { action: 'status', command: ['kitty'] }]) {
    assert.equal((await page.evaluate(params => window.pinote.manager(params), params)).error.code, 'invalid');
  }
  assert.deepEqual(await calls(), initial, 'Malformed IPC never reaches the bridge');

  await control.press('Enter');
  await waitName('Queue manager: Connecting'); assert.ok(await control.isDisabled());
  // A second click while the start request is pending must not enqueue another one.
  await control.evaluate(el => el.click());
  // Once Kitty acknowledges the launch, the user can still revoke it before Pi connects.
  await page.waitForFunction(() => document.querySelector('.manager-control')?.disabled === false);
  await control.click();
  await panel.getByRole('button', { name: 'Stop manager' }).click();
  await waitName('Start manager');
  assert.deepEqual((await calls()).filter(action => action !== 'status'), ['start', 'stop']);
  await control.click();
  await until(async () => JSON.parse(await readFile(stateFile, 'utf8')).state === 'starting', 'The bridge acknowledged start');
  await set('running');
  await waitName('Queue manager: Idle · 0 of 3 slots in use');
  assert.equal((await calls()).filter(action => action === 'start').length, 2);
  await set('running', 2, 1);
  await waitName('Queue manager: Running · 2 of 3 slots in use');
  assert.equal(await control.textContent(), '2/3');
  await control.press('Enter'); await panel.waitFor();
  assert.deepEqual(await panel.locator('dd').allTextContents(), ['2 of 3', '1']);
  const open = panel.getByRole('button', { name: 'Open in Kitty', exact: true });
  assert.ok(await open.evaluate(el => el === document.activeElement));
  assert.ok(await panel.locator('img').evaluateAll(images => images.every(img => img.complete && img.naturalWidth > 0)));
  await page.keyboard.press('Escape'); await panel.waitFor({ state: 'hidden' });
  assert.ok(await control.evaluate(el => el === document.activeElement));
  await control.click(); await panel.waitFor();
  await page.locator('#ordinary').click({ position: { x: 15, y: 15 } }); await panel.waitFor({ state: 'hidden' });
  await control.click(); await open.click();
  await until(async () => (await calls()).includes('focus'), 'Open in Kitty forwarded focus');
  // Simulate the running manager going away while the desktop is inactive.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
  await until(() => page.evaluate(() => document.hidden || !document.hasFocus()), 'The hidden window is inactive');
  await pause(200); const hidden = await calls(); assert.equal(hidden.filter(action => action === 'focus').length, 1);
  await set('disconnected', 1);
  await pause(2250); assert.deepEqual(await calls(), hidden, 'Manager polling pauses while the window is hidden');
  await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.show(); w.focus(); });
  await waitName('Resume manager');
  const disconnected = await calls();
  await pause(2250); assert.deepEqual(await calls(), disconnected, 'Disconnected managers are not polled');
  await control.click();
  await waitName('Queue manager: Connecting');
  await until(async () => JSON.parse(await readFile(stateFile, 'utf8')).state === 'starting', 'The bridge acknowledged start');
  await set('running', 1);
  await waitName('Queue manager: Running · 1 of 3 slots in use');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(280, 120));
  await page.waitForFunction(() => innerWidth === 280 && innerHeight === 120);
  assert.ok(await page.locator('#toolbar').evaluate(el => el.scrollWidth <= el.clientWidth), 'Default toolbar fits the minimum width');
  await control.click();
  const stop = panel.getByRole('button', { name: 'Stop manager', exact: true });
  assert.match(await stop.getAttribute('title'), /Current workers keep running/);
  await page.locator('.task-row[data-id="1"]').waitFor();
  await stop.click(); await waitName('Resume manager'); await panel.waitFor({ state: 'hidden' });
  // The last worker is removed while Electron stays in the foreground.
  await set('stopped');
  await waitName('Start manager');
  // With no remaining worker, a lost manager also shows Start and isn't
  // polled. A reconnect reported by the bridge must refresh it without
  // sending a second Start from Electron.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(568, 380));
  const draft = page.locator('#draft[aria-readonly="false"]');
  await page.locator('#toolbar button').filter({ has: page.locator('img[src*="view-filter-symbolic"]') }).click();
  await page.locator('#agent-filter').selectOption('working');
  await page.keyboard.press('Escape');
  await page.locator('#agent-filter').waitFor({ state: 'hidden' });
  await page.locator('#assign-agent').click();
  await draft.fill('Reconnect the manager');
  await draft.press('Enter');
  await waitName('Queue manager: Connecting');
  const clear = page.getByRole('button', { name: 'Show task (clear filters)' });
  await clear.waitFor();
  assert.match(await page.locator('#notice').innerText(), /Check Kitty before retrying\.[\s\S]*hidden by the agent filter/);
  await page.locator('#notice').getByRole('img', { name: 'Warning', exact: true }).waitFor();
  assert.deepEqual(await page.locator('#notice > button').evaluateAll(buttons => buttons.map(button => button.title)), ['Show task (clear filters)', 'Dismiss notice']);
  await clear.click();
  await page.locator('#ordinary [data-id="2"]').waitFor();
  assert.deepEqual((await calls()).filter(action => action !== 'status'), ['start', 'stop', 'start', 'focus', 'start', 'stop']);

  // Only In Progress groups managed rows. Use snapshot order, not ID, origin or badge order.
  // Keep the window clear of Xvfb's centered pointer, even on the 800×600 screen.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ x: 20, y: 20, width: 360, height: 380 }));
  await page.waitForFunction(() => innerWidth === 360 && innerHeight === 380);
  await page.locator('#draft').hover();
  await page.mouse.move(-20, -20);
  const order = list => page.locator(`#${list} .task-row`).evaluateAll(rows => rows.map(row => Number(row.dataset.id)));
  const queued = { id: 7, state: 'active', agent_status: 'assigned' }, ordinary = { id: 8, state: 'active', agent_status: null };
  const show = progress => set('stopped', 0, 0, [queued, ...progress, ordinary]);
  const reply = { id: 5, agent_status: 'needs_input' }, working = { id: 1, agent_status: 'working' }, review = { id: 3, agent_status: 'complete' };
  const origin = { id: 6, agent_status: null, agent_origin: 'agent' }, manual = { id: 2, agent_status: null };
  await show([reply, origin, working, manual, review]);
  await page.locator('#pinned [data-id="6"]').waitFor();
  assert.deepEqual(await order('pinned'), [6, 2, 5, 1, 3]);
  assert.deepEqual(await order('ordinary'), [7, 8], 'Queued assignments stay in place');
  await show([{ ...reply, agent_status: 'complete' }, origin, working, manual, review]);
  await page.locator('#pinned [data-id="5"] .complete').waitFor();
  assert.deepEqual(await order('pinned'), [6, 2, 5, 1, 3], 'A report does not reprioritize managed work');
  await page.locator('#draft').hover();
  const unassigned = { ...reply, agent_status: null };
  await show([unassigned, origin, working, manual, review]);
  await page.locator('#pinned [data-id="5"] .in-progress-check').waitFor();
  assert.deepEqual(await order('pinned'), [6, 2, 5, 1, 3], 'Unassign updates controls without moving rows under the pointer');
  await page.mouse.move(-20, -20);
  assert.deepEqual(await order('pinned'), [5, 6, 2, 1, 3]);
  // Spare height goes above the first task, not between the lists.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ x: 20, y: 20, width: 360, height: 560 }));
  await page.waitForFunction(() => innerHeight === 560);
  const { above, between } = await page.evaluate(() => {
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    return { above: box('#ordinary .task-row').top - box('#checklist').top, between: box('#pinned .task-row').top - box('#ordinary .task-row:last-child').bottom };
  });
  assert.ok(above > 100 && between >= 0 && between < 10, `Both lists stay next to the new-task field: ${above} px above, ${between} px between`);
  assert.deepEqual(errors, []);
  passed = true; console.log('Queue manager states, keyboard, IPC, foreground polling and task ordering verified.');
} finally {
  if (!passed && page) await saveFailure(app, root);
  const closed = await closeApp(app);
  if (passed && closed) await rm(root, { recursive: true, force: true });
  else console.error(`Manager E2E artifacts: ${root}`);
}
