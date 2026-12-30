// Settings → Window → Open tasks above the list: the list and the new-task editor stay usable below an open task.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { saveFailure } from './diagnostics.mjs';
import { _electron } from 'playwright';
import { closeApp } from './close-app.mjs';
import { bridgeCaller } from './bridge-call.mjs';
import { settingsSaved } from './autosave.mjs';
import { selectTaskAction } from './task-actions.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-above-list-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_WINDOW_ID','KITTY_LISTEN_ON','ELECTRON_RUN_AS_NODE','PINOTE_LAUNCH_TASK','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name],{recursive:true,mode:0o700});
const saved = join(env.XDG_DATA_HOME,'pinote/electron');
await mkdir(saved,{recursive:true}); await writeFile(join(saved,'window.json'),JSON.stringify({width:880,height:900}));
await writeFile(join(saved,'state.json'),JSON.stringify({draft:'',filters:null,read:{},edits:{},warning:'',taskSort:'newest'}),{mode:0o600});
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env);
const cli = (...args) => execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify',...args],{env,encoding:'utf8'});
const until = async (check, text) => { for (let i=0;i<100;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };
call('create_tag',{name:'harbor',folder:null}); call('create_tag',{name:'ledger',folder:null});
const add = (text, tag = 'harbor') => call('add',{text,tag}).id;
const task = id => call('snapshot',{view:'active'}).notes.find(note=>note.id===id);
const start = id => call('transition',{id,revision:task(id).updated_at,state:'active',action:'start'});
const open = Array.from({length:4},(_,i)=>add(`Open task ${i+1}\nMore about it`,i ? 'harbor' : 'ledger'));
// More started tasks than half of what is left below the open task.
const started = Array.from({length:8},(_,i)=>{ const id = add(`Started task ${i+1}`); start(id); return id; });

let app, page, passed = false;
const options = { executablePath:createRequire(import.meta.url)('electron'), args:['--class=pinote-electron',resolve('dist/main.cjs')], env, chromiumSandbox:true, timeout:20000 };
const row = id => page.locator(`#checklist .task-row[data-id="${id}"]`), title = id => row(id).locator('.task-title');
const resize = async (width, height) => {
  await app.evaluate(({BrowserWindow},[width,height])=>BrowserWindow.getAllWindows()[0].setContentSize(width,height),[width,height]);
  await until(()=>page.evaluate(([width,height])=>innerWidth===width && innerHeight===height,[width,height]),`The window becomes ${width} × ${height}`);
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
};
const shot = name => page.screenshot({path:join(root,name+'.png')});
const top = async id => Math.round((await row(id).boundingBox()).y);
const pageOf = id => page.getByRole('dialog',{name:`Task ${id}`,exact:true}), taskPage = () => page.locator('.review-page');
const bottom = async () => { const at = await taskPage().boundingBox(); return Math.round(at.y+at.height); };
const above = () => page.locator('.review-page.docked').count();
const focusIn = selector => page.evaluate(selector=>!!document.activeElement.closest(selector),selector);
/** Rows are held in place while the pointer is in the window. */
const pointerOut = () => page.evaluate(()=>{ document.documentElement.dispatchEvent(new PointerEvent('pointerleave')); });
const draft = page => page.locator('#draft');
const setting = async (tab, change) => {
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.locator(`#settings-tab-${tab}`).click();
  await change(page.locator(`#settings-pane-${tab}`)); await settingsSaved(page,tab==='window' ? 'Window' : 'Editor');
  await shot('settings-'+tab); await page.keyboard.press('Escape');
};
try {
  app = await _electron.launch(options);
  page = await app.firstWindow(); await page.locator('#draft[aria-readonly="false"]').waitFor(); await row(open[0]).waitFor();
  await resize(880,900);

  // Off by default: the task covers the list.
  await title(open[1]).click(); await pageOf(open[1]).waitFor(); assert.equal(await above(),0); assert.equal(await row(open[0]).isVisible(),false);
  await page.keyboard.press('Escape');
  await setting('window',pane=>pane.getByRole('checkbox',{name:'Open tasks above the list',exact:true}).check());
  assert.equal(JSON.parse(await readFile(join(saved,'state.json'),'utf8')).tasksAboveList,true);

  // Above the list: no row moves, not even among many started ones.
  const rows = [...open,...started], places = async () => Promise.all(rows.map(top)), before = await places(), first = Math.min(...before);
  assert.ok(first>=360,`Room above the first row: ${first}`);
  await title(open[1]).click(); await pageOf(open[1]).waitFor(); await shot('above');
  assert.equal(await above(),1); assert.deepEqual(await places(),before); assert.ok(Math.abs(first-await bottom()-8)<=1,`Ends 8px above: ${first}, ${await bottom()}`);
  assert.equal(await row(open[1]).getAttribute('aria-current'),'true'); assert.ok(await focusIn('.review-page'));
  // F6 goes round the task, the list and the editor.
  for (const [key,place] of [['F6','#checklist'],['F6','#composer'],['F6','.review-page'],['Shift+F6','#composer']]) { await page.keyboard.press(key); assert.ok(await focusIn(place),`${key} → ${place}`); }
  // A change to the open task leaves the caret in the editor, and so does closing it.
  await draft(page).press('Control+End'); await page.keyboard.type('Typed '); cli('edit',String(open[1]),'Open task 2, changed\nMore about it');
  await until(async()=>(await taskPage().innerText()).includes('changed'),'The change shows'); await page.keyboard.type('on');
  assert.match(await draft(page).innerText(),/Typed on/);
  // What was opened from the list closes first.
  await row(open[2]).getByRole('button',{name:/^Change tag:/}).click(); await page.getByRole('dialog',{name:'Task tag',exact:true}).waitFor(); await shot('menu');
  await page.keyboard.press('Escape'); assert.equal(await page.locator('#popups .overlay').count(),0); assert.equal(await above(),1);
  await draft(page).click(); await page.keyboard.press('Escape'); await taskPage().waitFor({state:'detached'}); assert.ok(await focusIn('#composer'));

  // New tasks wait above the rows, which stay in place; your own shows.
  await title(open[1]).click(); const end = await bottom(); await pointerOut();
  const agents = [add('Added by an agent 1'),add('Added by an agent 2')]; await row(agents[1]).waitFor(); await shot('grown');
  assert.deepEqual(await places(),before); assert.equal(await bottom(),end); assert.ok(await top(agents[1])<end);
  await page.mouse.move(400,await top(open[3])+5); await page.mouse.wheel(0,-400); await until(async()=>await top(agents[1])>=end,'They can be scrolled to');
  await page.mouse.wheel(0,400); await until(async()=>await top(open[1])===before[1],'Back at the editor'); await pointerOut();
  await draft(page).press('Enter'); await page.locator('.task-row',{hasText:'Typed on'}).waitFor();
  const own = Number(await page.locator('.task-row',{hasText:'Typed on'}).getAttribute('data-id')); await until(async()=>await top(own)>=end,'The task just added shows');

  // Another task takes its place and saves the edit.
  await taskPage().getByRole('button',{name:/^Edit text/}).click(); await page.locator('.review-page .cm-content').click(); await page.keyboard.press('Control+End'); await page.keyboard.type(' and edited');
  const kept = await top(open[3]); await title(open[3]).click(); await pageOf(open[3]).waitFor();
  assert.equal(await taskPage().count(),1); assert.equal(await bottom(),end); assert.equal(await top(open[3]),kept);
  await until(()=>task(open[1]).text.endsWith('and edited'),'The edit is saved');
  // Without Autosave it asks first. Cancel keeps the task and its edit.
  await setting('editor',async pane=>{ await pane.getByRole('checkbox',{name:'Autosave',exact:true}).uncheck(); await page.keyboard.press('Control+s'); });
  await taskPage().getByRole('button',{name:/^Edit text/}).click(); await page.locator('.review-page .cm-content').click(); await page.keyboard.type('Unsaved ');
  const ask = page.getByRole('dialog',{name:'Discard changes?',exact:true});
  await title(open[1]).click(); await ask.waitFor(); await page.keyboard.press('Escape'); await ask.waitFor({state:'detached'}); await pageOf(open[3]).waitFor(); assert.match(await page.locator('.review-page .cm-content').innerText(),/Unsaved/);
  // Escape then stops only the editing again.
  await draft(page).click(); await page.keyboard.press('Escape'); await ask.getByRole('button',{name:'Discard changes',exact:true}).click(); await page.locator('.review-page.editing').waitFor({state:'detached'}); await pageOf(open[3]).waitFor();
  await taskPage().getByRole('button',{name:/^Edit text/}).click(); await page.locator('.review-page .cm-content').click(); await page.keyboard.type('Unsaved ');
  await title(open[1]).click(); await ask.getByRole('button',{name:'Discard changes',exact:true}).click(); await pageOf(open[1]).waitFor();
  assert.equal(await above(),1); assert.equal(await bottom(),end); assert.doesNotMatch(task(open[3]).text,/Unsaved/);

  // Without a row to go to, F6 goes on to the task.
  await page.keyboard.press('Control+f'); await page.getByRole('textbox',{name:'Find in tasks',exact:true}).fill('no such task'); await page.locator('#checklist .empty').waitFor();
  await page.keyboard.press('F6'); assert.ok(await focusIn('.review-page')); await page.keyboard.press('F6'); assert.ok(await focusIn('#composer'));
  await page.getByRole('button',{name:'Clear search',exact:true}).click(); await row(open[1]).waitFor();
  // The same round while tasks are selected.
  await row(open[2]).locator('.task-title').click({modifiers:['Control']}); await page.locator('.bulk-bar').waitFor();
  await page.locator('.review-report').focus(); for (const place of ['#checklist','.bulk-bar','#composer','.review-page']) { await page.keyboard.press('F6'); assert.ok(await focusIn(place),`F6 → ${place}`); }
  await page.keyboard.press('Escape'); await taskPage().waitFor({state:'detached'}); await page.keyboard.press('Escape'); await page.locator('.bulk-bar').waitFor({state:'hidden'});
  for (const id of [...agents,own]) cli('rm',String(id)); await row(own).waitFor({state:'detached'}); await pointerOut(); await until(async()=>await top(open[3])===before[3],'The list is as before');
  // Edit text… in the row of the open task, also while it is edited: one Escape returns to the list.
  await title(open[1]).click(); await taskPage().getByRole('button',{name:/^Edit text/}).click(); await page.locator('.review-page .cm-content').waitFor();
  await selectTaskAction(page,open[1],'Edit text…'); await page.locator('.review-page .cm-content').waitFor(); await page.keyboard.press('Escape'); await taskPage().waitFor({state:'detached'});
  await title(open[1]).click(); await pageOf(open[1]).waitFor();

  // The button covers the list and brings the task back; a shorter window has no room for it.
  await page.getByRole('button',{name:'Cover the list',exact:true}).click(); assert.equal(await above(),0); assert.equal(await row(open[0]).isVisible(),false); assert.ok(Math.abs(await page.evaluate(()=>document.querySelector('#composer').getBoundingClientRect().top)-await bottom()-5)<=1);
  await page.keyboard.press('Escape');
  await resize(880,900-(first-360)); await title(open[1]).click(); assert.equal(await above(),1); assert.ok(Math.abs(await bottom()-352)<=1); await shot('least');
  await resize(880,900-(first-360)-2); assert.equal(await above(),0); assert.ok(await focusIn('.review-page')); await page.keyboard.press('Escape');
  // Few tasks leave the list 40 % of the window.
  await resize(880,1300); await title(open[1]).click(); assert.equal(await bottom(),Math.round(1300*.6)-8); await page.keyboard.press('Escape'); await resize(880,900);
  // The tag filter's bar stays in view, just above the rows.
  await page.getByRole('button',{name:/^Filter by tag:/}).click(); await page.getByRole('group',{name:'Tag filters',exact:true}).getByRole('checkbox',{name:/^ledger:/}).click(); await page.keyboard.press('Escape');
  await row(open[0]).waitFor({state:'detached'}); await pointerOut(); const filtered = await top(open[1]);
  await title(open[1]).click(); await shot('filter'); const bar = await page.locator('.filter-bar').boundingBox();
  assert.equal(await above(),1); assert.equal(await top(open[1]),filtered); assert.ok(bar.y>=await bottom() && bar.y+bar.height<=await top(open[3]),JSON.stringify(bar));
  await page.keyboard.press('Escape'); await page.getByRole('button',{name:'Show all tasks',exact:true}).click(); await row(open[0]).waitFor();
  // In the default order new tasks belong below the others, and wait there.
  await setting('window',async pane=>{ await pane.getByRole('radio',{name:'Oldest first',exact:true}).check(); await page.keyboard.press('Control+s'); });
  await title(open[1]).click(); await pageOf(open[1]).waitFor(); await pointerOut(); const oldest = await places();
  const last = add('Added by an agent 3'); await row(last).waitFor(); await page.waitForTimeout(300); await shot('oldest'); assert.deepEqual(await places(),oldest);
  // Cancel drops the next task, even when the window became too short meanwhile.
  await taskPage().getByRole('button',{name:/^Edit text/}).click(); await page.locator('.review-page .cm-content').click(); await page.keyboard.type('Saved ');
  await title(open[2]).click(); await ask.waitFor(); await resize(880,500); await page.keyboard.press('Escape'); await ask.waitFor({state:'detached'}); assert.equal(await above(),0);
  await page.locator('.review-page .cm-content').click(); await page.keyboard.press('Control+s'); await until(()=>task(open[1]).text.includes('Saved'),'Saved');
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await taskPage().waitFor({state:'detached'}); await page.waitForTimeout(300); assert.equal(await taskPage().count(),0);
  await resize(880,900); await title(open[1]).click(); await pageOf(open[1]).waitFor();
  // Editor at top: the open task covers the list at once.
  await setting('editor',async pane=>{ await pane.getByRole('checkbox',{name:'Editor at top',exact:true}).check(); await page.keyboard.press('Control+s'); });
  await pageOf(open[1]).waitFor(); assert.equal(await above(),0); assert.equal(await bottom(),900);
  passed = true;
} finally {
  if (!passed) await saveFailure(page,root).catch(()=>{});
  if (app) await closeApp(app).catch(()=>{});
  if (passed && !process.env.E2E_KEEP) await rm(root,{recursive:true,force:true}); else console.log(`Above-list e2e artifacts: ${root}`);
}
console.log('Tasks above the list passed.');
