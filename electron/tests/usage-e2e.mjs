// The Claude usage gauge and page, with canned readings in place of the backend's.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright';
import { bridgeCaller } from './bridge-call.mjs';
import { closeApp } from './close-app.mjs';

const root = await mkdtemp(join(tmpdir(), 'pinote-usage-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'), NO_AT_BRIDGE: '1', GIO_USE_VFS: 'local', GSETTINGS_BACKEND: 'memory' };
for (const [name, path] of Object.entries({ HOME: 'home', XDG_DATA_HOME: 'data', XDG_STATE_HOME: 'state', XDG_CONFIG_HOME: 'config', XDG_CACHE_HOME: 'cache', XDG_RUNTIME_DIR: 'runtime', PI_CODING_AGENT_DIR: 'pi-agent', CLAUDE_CONFIG_DIR: 'claude' })) {
  env[name] = join(root, path); await mkdir(env[name], { recursive: true, mode: 0o700 });
}
for (const name of ['WAYLAND_DISPLAY', 'I3SOCK', 'SWAYSOCK', 'KITTY_WINDOW_ID', 'KITTY_LISTEN_ON', 'ELECTRON_RUN_AS_NODE', 'PINOTE_LAUNCH_TASK', 'PI_SESSION_ID']) delete env[name];
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env);
const first = call('add', { text: 'First task', tag: null }).id, second = call('add', { text: 'Second task', tag: null }).id;
const HOUR = 3_600_000;
const reading = (used, shares) => {
  const now = Date.now(), limit = { used, reset: now + 2 * HOUR, seen: now, start: now - 3 * HOUR, full: false, stale: false, forecast: { likely: used + 20, low: used, high: used + 30, pace: 10, safe: 25, runsOut: null }, points: [[now - 3 * HOUR, 0], [now, used]] };
  return { protocol: 1, ok: true, result: { now, five: limit, seven: { ...limit, start: now - 160 * HOUR, reset: now + 8 * HOUR }, week: null,
    agents: shares.map(([task, share]) => ({ task, title: 'Task ' + task, state: 'working', model: 'claude-opus-5-6', context: 1000, share })) } };
};
const app = await _electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: ['--class=pinote-electron', resolve('dist/main.cjs')], env, chromiumSandbox: true, timeout: 20000 });
let passed = false;
try {
  const page = await app.firstWindow(), errors = []; page.on('pageerror', error => errors.push(String(error)));
  await page.locator('#draft[aria-readonly="false"]').waitFor();
  const answer = result => app.evaluate(({ ipcMain }, result) => { ipcMain.removeHandler('claude-usage'); ipcMain.handle('claude-usage', () => result); }, result);
  const gauge = page.locator('#toolbar .usage-control'), dialog = page.getByRole('dialog', { name: 'Claude usage', exact: true });
  const says = text => page.waitForFunction(text => document.querySelector('#toolbar .usage-control').getAttribute('aria-label').includes(text), text);
  await page.locator('.task-row').nth(1).waitFor(); await says('no reading yet');
  // The list can appear before the first reading ends. Readings queue, so another one ends after it.
  await page.evaluate(() => window.pinote.claudeUsage());
  await answer(reading(30, [[first, 60], [second, 30]]));
  // Opening the page reads again once the last reading is ten seconds old.
  await page.clock.install(); await page.clock.fastForward(11_000);
  await gauge.click(); await says('5h 30%, ~50% at reset'); await dialog.getByText('5h is on track: ~50% by reset').waitFor();

  // The focused agent keeps the keyboard when a refresh changes the order.
  const row = dialog.locator(`[data-task="${second}"]`); await row.focus();
  await answer(reading(40, [[second, 70], [first, 20]])); await page.clock.fastForward(61_000); await says('5h 40%');
  assert.equal(await dialog.locator('button.usage-agent').first().evaluate(node => node === document.activeElement && node.dataset.task), String(second));

  // Old limits must not pass for current ones.
  await answer({ protocol: 1, ok: false, error: { code: 'internal', message: 'Injected failure' } }); await page.clock.fastForward(61_000); await says('unavailable');
  await dialog.getByText('Could not read Claude usage.').waitFor();
  await answer(reading(50, [[first, 90]])); await page.clock.fastForward(61_000); await says('5h 50%');

  await dialog.locator('button.usage-agent').click(); await page.getByRole('dialog', { name: `Edit task ${first}`, exact: true }).waitFor();
  assert.deepEqual(errors, []); passed = true;
} finally { await closeApp(app); if (passed) await rm(root, { recursive: true, force: true }); else console.log('Kept', root); }
