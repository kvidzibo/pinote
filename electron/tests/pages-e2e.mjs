// The new-task editor stays usable on every page and while tasks are selected.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { saveFailure } from './diagnostics.mjs';
import { _electron } from 'playwright';
import { closeApp } from './close-app.mjs';
import { bridgeCaller } from './bridge-call.mjs';
import { initialState } from '../src/protocol.ts';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-pages-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_WINDOW_ID','KITTY_LISTEN_ON','ELECTRON_RUN_AS_NODE','PINOTE_LAUNCH_TASK','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name],{recursive:true,mode:0o700});
const saved = join(env.XDG_DATA_HOME,'pinote/electron');
await mkdir(saved,{recursive:true}); await writeFile(join(saved,'window.json'),JSON.stringify({width:880,height:900}));
const initial = initialState(); initial.toolbar.hidden = initial.toolbar.hidden.filter(id => !['settings','archive','usage','commands','later','find','collapse'].includes(id));
await writeFile(join(saved,'state.json'),JSON.stringify({...initial,composerStartAsMarkdown:true,draft:'# '}),{mode:0o600});
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env);
const until = async (check, text) => { for (let i=0;i<100;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };
call('create_tag',{name:'harbor',folder:null});
const tasks = () => call('snapshot',{view:'active'}).notes;
const ids = ['First task\nMore about it','Second task','Third task'].map(text => call('add',{text,tag:'harbor'}).id);

let app, page, passed = false;
try {
  app = await _electron.launch({ executablePath:createRequire(import.meta.url)('electron'), args:['--class=pinote-electron',resolve('dist/main.cjs')], env, chromiumSandbox:true, timeout:20000 });
  page = await app.firstWindow(); const errors = []; page.on('pageerror',error=>errors.push(String(error)));
  await page.locator('#draft[aria-readonly="false"]').waitFor(); await page.locator('.task-row').nth(2).waitFor();
  const resize = async (width, height) => {
    await app.evaluate(({BrowserWindow},[width,height])=>BrowserWindow.getAllWindows()[0].setContentSize(width,height),[width,height]);
    await until(()=>page.evaluate(([width,height])=>innerWidth===width && innerHeight===height,[width,height]),`The window becomes ${width} × ${height}`);
  };
  await resize(880,800);
  const draft = page.locator('#draft'), composer = page.locator('#composer'), pages = page.locator('.overlay.page'), added = page.locator('.composer-added');
  const tool = name => page.locator('#toolbar').getByRole('button',{name,exact:true}), dialog = name => page.getByRole('dialog',{name,exact:true});
  const focusIn = selector => page.evaluate(selector=>!!document.activeElement.closest(selector),selector);
  const box = async locator => { const at = await locator.boundingBox(); return {top:at.y,bottom:at.y+at.height,height:at.height}; };
  const near = (a, b, text) => assert.ok(Math.abs(a-b)<=1,`${text}: ${a}, ${b}`);
  const shot = name => page.screenshot({path:join(root,name+'.png')});
  const find = text => tasks().find(task=>task.text===text);
  const openers = {
    Task: () => page.locator(`[data-id="${ids[0]}"] .task-title`).click(), Settings: () => tool('Settings').click(), Archive: () => tool('Archive').click(),
    Later: () => tool('Later').click(), Usage: () => page.locator('#toolbar .usage-control').click(), 'Command history': () => tool('Command history').click() };

  const place = await box(composer);
  for (const [name, open] of Object.entries(openers)) {
    await open(); await pages.waitFor(); await shot(name);
    assert.deepEqual(await box(composer),place,`${name}: the editor keeps its place`);
    near((await box(pages)).bottom,place.top-5,`${name}: the page ends above the editor`); assert.equal(await page.locator('.task-row').first().isVisible(),false);
    await draft.click(); await page.keyboard.type(`From ${name}`); await page.keyboard.press('Enter');
    await until(()=>find(`# From ${name}`),`${name}: Enter adds`); await until(async()=>await added.textContent()===`Added #${find(`# From ${name}`).id}`,`${name}: the editor says so`);
    assert.equal(await pages.count(),1,`${name}: the page stays`); assert.ok(await focusIn('#draft'));
    await page.keyboard.type('x'); assert.equal(await added.textContent(),''); await page.keyboard.press('Backspace');
    // F6 and Tab go between both.
    await page.keyboard.press('F6'); assert.ok(await focusIn('.overlay.page'),`${name}: F6`); await page.keyboard.press('F6'); assert.ok(await focusIn('#draft'),`${name}: F6 again`);
    await page.keyboard.press('Shift+Tab'); assert.ok(await focusIn('.overlay.page'),`${name}: Shift+Tab`); await page.keyboard.press('Tab'); assert.ok(await focusIn('#draft'),`${name}: Tab`);
    await page.locator('#toolbar button:not(:disabled)').last().focus(); await page.keyboard.press('Tab'); assert.ok(await focusIn('.overlay.page'),`${name}: Tab after the toolbar`);
    // Closing it while typing leaves the caret alone.
    await draft.click(); await page.keyboard.press('Escape'); await pages.waitFor({state:'detached'}); assert.ok(await focusIn('#draft'),`${name}: Escape`);
  }

  // The editor's menus open beside their buttons, over the page, and close first.
  await openers.Task(); await page.locator('#toolbar .creation-tag').click(); await dialog('New-task tag').waitFor(); await shot('menu');
  assert.equal(await page.locator('.overlay.beside').count(),1);
  // Opened with the pointer, which stays over the editor.
  assert.ok(await dialog('New-task tag').evaluate(menu=>{ const at = menu.getBoundingClientRect(); return menu.contains(document.elementFromPoint(at.left+20,at.bottom-5)); }),'The menu is above the editor');
  await page.keyboard.press('Escape'); assert.equal(await pages.count(),1);
  // One page over another: Back returns to it, and so does asking for it.
  await openers.Archive(); await openers.Settings(); await page.locator('.settings-page').waitFor(); assert.equal(await pages.count(),3);
  await openers.Archive(); assert.equal(await pages.count(),2); assert.ok(await focusIn('.aux-page'));
  await dialog('Archive').getByRole('button',{name:'Back',exact:true}).click(); assert.equal(await pages.count(),1); await dialog(`Task ${ids[0]}`).getByRole('button',{name:'Back to tasks',exact:true}).click(); assert.equal(await pages.count(),0);

  // A setting that saves while the user types does not take the focus.
  await openers.Settings(); await page.locator('#settings-tab-kitty').click(); const box1 = page.locator('#settings-pane-kitty textarea:enabled').first(); await box1.fill('Changed prompt'); await draft.click();
  await page.keyboard.type('Typing on',{delay:120}); await page.waitForTimeout(500); assert.ok(await focusIn('#draft')); assert.equal(await draft.innerText(),'# Typing on');
  // The cat and its switch in Settings stay the same: a click past Next only turns both on, another turns them off.
  const enter = page.locator('#settings-pane-kitty').getByLabel('Enter adds and starts',{exact:true}), cat = tool('Enter adds and starts in Kitty');
  for (const [step, on] of [['mixed',false],['true',true],['false',false]]) { await cat.click(); assert.deepEqual([await cat.getAttribute('aria-pressed'),await enter.isChecked()],[step,on]); }
  // Collapse and Find return to the tasks first, once Settings has saved.
  await box1.fill('Changed again');
  await tool('Find tasks (Ctrl+F)').click(); await page.getByRole('textbox',{name:'Find in tasks',exact:true}).waitFor(); assert.equal(await pages.count(),0); await page.keyboard.press('Escape');
  await openers.Archive(); await tool('Collapse checklist').click(); await until(()=>page.evaluate(()=>innerHeight<200),'It collapses'); assert.equal(await pages.count(),0);
  // From a collapsed window a page gets room above the editor.
  await openers.Settings(); await pages.waitFor(); await until(async()=>(await box(pages)).height>=300,'The page has room'); near((await box(pages)).bottom,(await box(composer)).top-5,'Collapsed'); await shot('collapsed');
  await page.keyboard.press('Escape'); await pages.waitFor({state:'detached'}); await until(()=>page.evaluate(()=>innerHeight<200),'It is collapsed again'); await tool('Expand checklist').click(); await page.locator('.task-row').first().waitFor();

  // Collapsing ends a selection, whose bar would take the editor's room.
  await page.locator(`[data-id="${ids[1]}"] .task-title`).click({modifiers:['Control']}); await tool('Collapse checklist').click(); await until(()=>page.evaluate(()=>innerHeight<200),'It collapses'); assert.equal(await page.locator('.bulk-bar').isVisible(),false); await tool('Expand checklist').click(); await page.locator('.task-row').first().waitFor();
  // While tasks are selected.
  await draft.fill(''); const before = await box(composer); await page.locator(`[data-id="${ids[1]}"] .task-title`).click({modifiers:['Control']}); await page.locator('.bulk-bar').waitFor();
  assert.deepEqual(await box(composer),before,'The editor keeps its place'); await draft.click(); await page.keyboard.type('While selecting'); await page.keyboard.press('Enter'); await until(()=>find('While selecting'),'Added');
  await page.locator(`[data-id="${find('While selecting').id}"] input`).waitFor(); assert.match(await page.locator('.bulk-bar').innerText(),/1 selected/); await shot('selecting');
  await tool('Find tasks (Ctrl+F)').click(); await page.locator('.bulk-bar').waitFor({state:'hidden'}); assert.ok(await focusIn('.find-field'),'Find ends the selection'); await page.keyboard.press('Escape');

  // A window too short for both shows the page alone.
  await resize(420,360); await openers.Archive(); await pages.waitFor(); await shot('short'); assert.equal(await composer.isVisible(),false); near((await box(pages)).height,360,'The whole window');
  await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab'); assert.ok(await focusIn('.overlay.page')); await page.keyboard.press('Escape'); await pages.waitFor({state:'detached'}); assert.ok(await composer.isVisible()); await resize(880,800);

  // Editor at top: the page fills the space below it.
  await openers.Settings(); await page.locator('#settings-tab-editor').click(); await page.locator('#settings-pane-editor').getByLabel('Editor at top',{exact:true}).check();
  await until(async()=>(await box(composer)).top<20,'The editor moves'); await shot('top'); near((await box(pages)).top,(await box(composer)).bottom+5,'Below the editor'); near((await box(pages)).bottom,await page.evaluate(()=>innerHeight),'To the edge');
  assert.deepEqual(errors,[]); passed = true;
} finally {
  if (!passed) await saveFailure(page,root).catch(()=>{});
  if (app) await closeApp(app).catch(()=>{});
  if (passed && !process.env.E2E_KEEP) await rm(root,{recursive:true,force:true}); else console.log(`Pages e2e artifacts: ${root}`);
}
console.log('The new-task editor on every page passed.');
