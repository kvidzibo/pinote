// The shared usage gauge and page, with live local Codex data and canned Claude readings.
import { codexStream } from '../../pi/extension/codex-limits.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launchApp } from './launch.mjs';
import { bridgeCaller } from './bridge-call.mjs';
import { closeApp } from './close-app.mjs';
import { DEFAULT_LIMIT_CONTENT, DEFAULT_USAGE_SETTINGS } from '../src/protocol.ts';

const root = await mkdtemp(join(tmpdir(), 'pinote-usage-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'), NO_AT_BRIDGE: '1', GIO_USE_VFS: 'local', GSETTINGS_BACKEND: 'memory' };
for (const [name, path] of Object.entries({ HOME: 'home', XDG_DATA_HOME: 'data', XDG_STATE_HOME: 'state', XDG_CONFIG_HOME: 'config', XDG_CACHE_HOME: 'cache', XDG_RUNTIME_DIR: 'runtime', PI_CODING_AGENT_DIR: 'pi-agent', CLAUDE_CONFIG_DIR: 'claude' })) {
  env[name] = join(root, path); await mkdir(env[name], { recursive: true, mode: 0o700 });
}
for (const name of ['WAYLAND_DISPLAY', 'I3SOCK', 'SWAYSOCK', 'KITTY_WINDOW_ID', 'KITTY_LISTEN_ON', 'ELECTRON_RUN_AS_NODE', 'PINOTE_LAUNCH_TASK', 'PI_SESSION_ID']) delete env[name];
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env);
const first = call('add', { text: 'First task', tag: null }).id, second = call('add', { text: 'Second task', tag: null }).id;
const HOUR = 3_600_000;
const reading = (used, shares, runsOut = null) => {
  const now = Date.now(), limit = { used, reset: now + 2 * HOUR, seen: now, start: now - 3 * HOUR, full: false, stale: false, forecast: { likely: used + 20, low: used, high: used + 30, pace: 10, safe: 25, runsOut }, points: [[now - 3 * HOUR, 0], [now, used]] };
  return { protocol: 1, ok: true, result: { now, five: limit, seven: { ...limit, start: now - 160 * HOUR, reset: now + 8 * HOUR }, week: null, recent: { minutes: 30, models: [{ name: 'claude-opus-5-6', share: 80 }, { name: 'claude-sonnet-5', share: 15 }, { name: 'claude-haiku-4-5', share: 5 }] },
    agents: shares.map(([task, share, state = 'working']) => ({ task, title: '## Task ' + task, state, model: 'claude-opus-5-6', context: 1000, share })) } };
};
const app = await launchApp({ env });
let passed = false;
try {
  const page = await app.firstWindow(), errors = []; page.on('pageerror', error => errors.push(String(error)));
  await page.locator('#draft[aria-readonly="false"]').waitFor();
  const answer = result => app.evaluate(({ ipcMain }, result) => { ipcMain.removeHandler('usage'); ipcMain.handle('usage', () => result); }, result);
  const gauge = page.locator('#toolbar .usage-control'), dialog = page.getByRole('dialog', { name: 'Usage', exact: true });
  const says = text => page.waitForFunction(text => document.querySelector('#toolbar .usage-control').getAttribute('aria-label').includes(text), text);
  await page.locator('.task-row').nth(1).waitFor();
  // No provider is on at first: no gauge and no reading, until Settings turns one on.
  // Settings cannot be saved until the window is placed.
  const save = settings => page.evaluate(settings => window.pinote.saveUsageSettings(settings), settings);
  for (const end = Date.now() + 5000; ;) try { await save(DEFAULT_USAGE_SETTINGS); break; } catch (error) { if (Date.now() > end || !String(error).includes('still placing')) throw error; await new Promise(done => setTimeout(done, 50)); }
  const settingsTab = async () => { await page.locator('#toolbar').getByRole('button', { name: 'Settings', exact: true }).click(); await page.locator('#settings-tab-usage').click(); };
  const back = async () => { await page.keyboard.press('Escape'); await page.locator('.settings-page').waitFor({ state: 'detached' }); };
  const provider = name => page.locator('#settings-pane-usage').getByRole('checkbox', { name, exact: true });
  const stored = async () => JSON.parse(await readFile(join(env.XDG_DATA_HOME, 'pinote/electron/window.json'), 'utf8'));
  const storedProviders = async expected => { for (const end = Date.now() + 5000; JSON.stringify((await stored()).usageProviders) !== JSON.stringify(expected);) { assert.ok(Date.now() < end, 'The providers are saved'); await new Promise(done => setTimeout(done, 50)); } };
  await settingsTab(); for (const name of ['Claude', 'Codex']) { await provider(name).and(page.locator(':enabled')).waitFor(); assert.equal(await provider(name).isChecked(), false); }
  assert.equal(await gauge.isVisible(), false); await assert.rejects(page.evaluate(() => window.pinote.usage('Claude')), /Claude is off/);
  const cached = async () => (await readdir(env.XDG_STATE_HOME, { recursive: true })).some(name => name.includes('claude-usage-')); assert.equal(await cached(), false);
  // Settings arranges the gauge also while it is off.
  await page.locator('#settings-tab-editor').click(); await page.locator('#settings-pane-editor .toolbar-preview .usage-control').first().waitFor(); await page.locator('#settings-tab-usage').click();
  await provider('Codex').check(); await storedProviders(['Codex']); await says('Codex usage');
  await provider('Claude').check(); await storedProviders(['Claude', 'Codex']); await back(); await gauge.waitFor(); await says('Claude usage: no reading yet');
  // The list can appear before the first reading ends. Readings queue, so another one ends after it.
  // The minutes reach the real backend, and its reading comes back.
  const minutes = () => page.evaluate(async () => { const reading = await window.pinote.usage('Claude'); return reading.ok ? reading.result.recent.minutes : reading.error.message; });
  const count = minutes => save({ ...DEFAULT_USAGE_SETTINGS, usageProviders: ['Claude', 'Codex'], limitContent: { ...DEFAULT_LIMIT_CONTENT, minutes } });
  assert.equal(await minutes(), 30); assert.equal(await cached(), true);
  await count(60);
  assert.equal(await minutes(), 60); await count(30);
  // A weekly primary is the only tank. The real backend supplies the chart, not local tokens.
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = env.PI_CODING_AGENT_DIR;
  try {
    const now = Date.now(), reset_at = Math.floor((now + 2 * HOUR) / 1000);
    for (const [seen, used_percent] of [[now - HOUR, 65], [now, 80]]) {
      codexStream({ type: 'codex.rate_limits', rate_limits: { primary: { used_percent, window_minutes: 10080, reset_at } } }, seen);
    }
    await mkdir(join(env.PI_CODING_AGENT_DIR, 'sessions'));
    await writeFile(join(env.PI_CODING_AGENT_DIR, 'sessions', 'test.jsonl'), JSON.stringify({ type: 'message', id: 'a', timestamp: new Date(now).toISOString(),
      message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-test', usage: { input: 200, cacheRead: 300 } } }) + '\n');
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
  }
  await gauge.click();
  const select = name => dialog.getByRole('radio', { name, exact: true }).check();
  await select('Codex'); await says('Codex usage: 7d 80%, runs out');
  await dialog.getByText('Read from cache').waitFor();
  assert.equal(await dialog.locator('.usage-limit').count(), 1);
  assert.doesNotMatch(await dialog.locator('.usage-body').innerText(), /5h|Claude/);
  assert.match(await dialog.innerText(), /gpt-test/);
  assert.match(await dialog.locator('.usage-limit').innerText(), /safe .*%\/day/);
  await page.locator('.limit-strip').waitFor();
  await page.reload(); await page.locator('#draft[aria-readonly="false"]').waitFor();
  await says('Codex usage: 7d 80%');
  await gauge.click(); await select('Claude'); await dialog.getByText('No current Claude usage reading').waitFor();
  await dialog.getByRole('button', { name: 'Back to tasks' }).click();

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
  // Only agents at work are active. Idle ones are listed for their share, and the line below counts the others.
  await answer(reading(45, [[second, 50], [first, 30, 'idle'], [null, 0, 'idle'], [null, 0, 'idle']])); await page.clock.fastForward(61_000); await dialog.getByText(/^1 agent active/).waitFor();
  assert.deepEqual(await dialog.locator('.usage-agent[data-state]').evaluateAll(nodes => nodes.map(node => node.dataset.state)), ['working', 'idle']); assert.match(await dialog.locator('.usage-agent .usage-task').first().innerText(), /^Task /);
  await dialog.getByText('2 more open sessions idle', { exact: true }).waitFor();
  await answer(reading(50, [[first, 90]])); await page.clock.fastForward(61_000); await says('5h 50%');

  // The 5h limit at the top of the window: only when red by default, and it opens the same page.
  const strip = page.locator('#app > .limit-strip'), height = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds().height);
  const choose = async name => { await settingsTab();
    const choice = page.getByRole('radiogroup', { name: 'Usage limit at the top of the window', exact: true }).getByRole('radio', { name, exact: true }); await choice.check(); };
  await dialog.getByRole('button', { name: 'Back to tasks' }).click(); assert.equal(await strip.isVisible(), false); const before = await height();
  await answer(reading(60, [[first, 90], [second, 10, 'idle']], Date.now() + HOUR)); await page.clock.fastForward(61_000); await strip.waitFor();
  assert.match(await strip.getAttribute('aria-label'), /^Claude 5h 60% used · pace 10%\/h · safe 25%\/h · 1 active · Opus 5\.6 ~80% · Sonnet 5 ~15%, runs out ~\d\d:\d\d · resets \d\d:\d\d\. Open Claude usage$/);
  for (const end = Date.now() + 5000; await height() <= before;) { assert.ok(Date.now() < end, 'The window grows by the row'); await new Promise(done => setTimeout(done, 50)); }
  await strip.click(); await dialog.waitFor();
  await answer(reading(50, [[first, 90]])); await page.clock.fastForward(61_000); await strip.waitFor({ state: 'hidden' });
  await dialog.getByRole('button', { name: 'Back to tasks' }).click();
  await choose('Always'); await strip.waitFor(); await back(); assert.match(await strip.innerText(), /^5h 50%/);
  assert.match(await strip.getAttribute('title'), /\nModels, last 30 min: Opus 5\.6 ~80%, Sonnet 5 ~15%, Haiku 4\.5 ~5%\n/);
  // What it shows is configurable, and extras leave a window without room for them, models first.
  await choose('Always'); const shows = page.getByRole('group', { name: 'Usage limit shows', exact: true });
  for (const name of ['Safe pace', 'Forecast and reset']) await shows.getByRole('checkbox', { name, exact: true }).uncheck();
  const saved = async () => (await stored()).limitContent;
  await page.getByRole('spinbutton', { name: 'Models named', exact: true }).fill('1'); await page.getByRole('spinbutton', { name: 'Minutes counted', exact: true }).fill('60');
  const label = /^Claude 5h 50% used · pace 10%\/h · 1 active · Opus 5\.6 ~80%\. Open/;
  for (const end = Date.now() + 5000; (await saved())?.minutes !== 60;) { assert.ok(Date.now() < end, 'The settings are saved'); await new Promise(done => setTimeout(done, 50)); }
  assert.deepEqual(await saved(), { show: ['pace', 'agents', 'models'], models: 1, minutes: 60 }); await back(); assert.match(await strip.getAttribute('aria-label'), label);
  const resize = width => app.evaluate(({ BrowserWindow }, width) => { const window = BrowserWindow.getAllWindows()[0]; window.setBounds({ ...window.getBounds(), width }); }, width);
  const extras = count => page.waitForFunction(count => [...document.querySelectorAll('.limit-strip .extra')].filter(node => !node.hidden).length === count, count);
  await resize(600); await extras(2); await resize(300); await extras(1); await resize(600); await extras(2);
  await choose('Never'); await strip.waitFor({ state: 'hidden' }); await back();
  assert.equal((await stored()).limitStrip, 'never');

  await gauge.click(); await dialog.locator('button.usage-agent').click(); await page.getByRole('dialog', { name: `Task ${first}`, exact: true }).waitFor(); await page.keyboard.press('Escape');
  // The page offers only providers that are on, and says so when none is.
  await page.getByRole('dialog', { name: `Task ${first}`, exact: true }).waitFor({ state: 'detached' }); await dialog.getByRole('button', { name: 'Usage settings…' }).click();
  await provider('Claude').uncheck(); await storedProviders(['Codex']); await back(); await says('Codex usage');
  assert.deepEqual(await dialog.getByRole('radio').evaluateAll(inputs => inputs.filter(input => input.checkVisibility()).map(input => input.value)), ['Codex']);
  await dialog.getByRole('button', { name: 'Usage settings…' }).click(); await provider('Codex').uncheck(); await storedProviders(undefined); await back();
  await dialog.getByText('No provider is on.').waitFor(); assert.equal(await dialog.getByRole('radio').first().isVisible(), false);
  await dialog.getByRole('button', { name: 'Back to tasks' }).click(); assert.equal(await gauge.isVisible(), false); assert.equal((await stored()).limitStrip, 'never');
  assert.deepEqual(errors, []); passed = true;
} finally { await closeApp(app); if (passed) await rm(root, { recursive: true, force: true }); else console.log('Kept', root); }
