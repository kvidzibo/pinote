// Whose turn it is on started tasks, menus beside the control that opened them, and what Find counts.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { judgedContent, LocalStore } from '../../pi/extension/local-store.ts';
import { saveFailure } from './diagnostics.mjs';
import { launchApp } from './launch.mjs';
import { closeApp } from './close-app.mjs';
import { bridgeCaller } from './bridge-call.mjs';
import { settingsSaved } from './autosave.mjs';
import { selectTaskAction } from './task-actions.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-turn-menus-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_WINDOW_ID','KITTY_LISTEN_ON','ELECTRON_RUN_AS_NODE','PINOTE_LAUNCH_TASK','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name],{recursive:true,mode:0o700});
const saved = join(env.XDG_DATA_HOME,'pinote/electron');
await mkdir(saved,{recursive:true}); await writeFile(join(saved,'window.json'),JSON.stringify({width:880,height:700}));
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env);
const cli = (...args) => execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify',...args],{env,encoding:'utf8'});
const until = async (check, text) => { for (let i=0;i<100;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };
const tags = ['harbor','pinboard','ledger',...Array.from({length:17},(_,i)=>`tag-${i+1}`)];
for (const name of tags) call('create_tag',{name,folder:null});
const add = (text, tag, start) => {
  const { id } = call('add',{text,tag});
  if (start) { const task = call('snapshot',{view:'active'}).notes.find(note=>note.id===id); call('transition',{id,revision:task.updated_at,state:'active',action:'start'}); }
  return id;
};
const step = add('Bank feed: map old categories','ledger'), next = add('Bank feed: import the last 90 days','ledger');
call('save_chain',{steps:[[step],[next]]}); cli('done',String(step));
for (let i=1;i<=9;i++) add(`Waiting task ${i}`,tags[i]);
const plain = add('Release notes for 4.2','harbor',true), waiting = add('Keyboard move between columns skips hidden ones\nMore about it\n/go','pinboard',true), working = add('Currency picker forgets the last choice','ledger',true);
const { database } = call('handshake',{}), minute = 60_000, now = Date.now();
const record = (id, task, started, finished) => LocalStore.recordRun(database,{id,task,file:join(root,id+'.jsonl'),started,finished,usd:null});
// An agent that stopped before its task was started again has no status.
{ const db = new DatabaseSync(database); db.prepare("UPDATE events SET occurred_at=? WHERE action='start'").run(new Date(now-60*minute).toISOString()); db.close(); }
record('ended',waiting,now-30*minute,now-12*minute); record('running',working,now-4*minute,null);

let app, page, passed = false;
const launch = async () => {
  app = await launchApp({ env });
  page = await app.firstWindow(); await page.locator('#draft[aria-readonly="false"]').waitFor(); await row(waiting).waitFor();
};
const row = id => page.locator(`#checklist .task-row[data-id="${id}"]`), badge = id => row(id).locator('.task-status');
const resize = async (width, height) => {
  await app.evaluate(({BrowserWindow},[width,height])=>BrowserWindow.getAllWindows()[0].setContentSize(width,height),[width,height]);
  await until(()=>page.evaluate(([width,height])=>innerWidth===width && innerHeight===height,[width,height]),`The window becomes ${width} × ${height}`);
  // Its resize event comes with the next frame.
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
};
const shot = name => page.screenshot({path:join(root,name+'.png')});
const box = locator => locator.boundingBox();
const tagButton = () => page.getByRole('button',{name:/^New-task tag/});
const launchDrop = () => page.locator('#toolbar .launch-drop');
const menu = name => page.getByRole('dialog',{name,exact:true});
/** Where an open menu is: beside `opener` with 4px between them, inside the window. */
const beside = async (panel, opener, side, width) => {
  const at = await box(panel), from = await box(opener), size = await page.evaluate(()=>({width:innerWidth,height:innerHeight}));
  assert.ok(Math.abs((side==='above' ? from.y-(at.y+at.height) : at.y-(from.y+from.height))-4)<=1,`${side}: ${JSON.stringify({at,from})}`);
  assert.equal(Math.round(at.width),width);
  assert.ok(at.x>=6 && at.y>=6 && at.x+at.width<=size.width-6 && at.y+at.height<=size.height-6,JSON.stringify({at,size}));
  return at;
};
const centred = async panel => { const at = await box(panel), width = await page.evaluate(()=>innerWidth); assert.equal(await page.locator('.overlay.beside').count(),0); assert.equal(Math.round(at.width),width-14); };
try {
  await launch();
  await until(async()=>await badge(working).count()===1,'Runs show');
  await shot('880');
  assert.deepEqual([await badge(waiting).textContent(),await badge(working).textContent()],['Your turn · 12m','Working · 4m']);
  assert.equal(await badge(plain).count(),0,'Without a recorded run nothing shows');
  assert.equal(await page.locator('.task-status').count(),2);
  assert.match(await badge(waiting).getAttribute('aria-label'),/^Task \d+: Your turn for 12m: its agent stopped\. Click: goes to its Kitty tab$/);
  await badge(waiting).click();
  await until(async()=>(await page.locator('#notice').innerText()).includes(`Task #${waiting} is not open in a running Pi in Kitty.`),'A click looks for the Kitty tab');
  await page.getByRole('button',{name:'Dismiss notice',exact:true}).click();
  // A finished run changes the badge.
  record('running',working,now-4*minute,Date.now());
  await until(async()=>await badge(working).textContent()==='Your turn · <1m','The agent stops');

  await tagButton().click();
  let at = await beside(menu('New-task tag'),tagButton(),'above',420); assert.ok(at.height<=460);
  await shot('tags');
  await resize(880,300); await beside(menu('New-task tag'),tagButton(),'above',420);
  await resize(880,220); await centred(menu('New-task tag')); await resize(880,700);
  // A click outside only closes it: the task under it stays as it is.
  const under = await box(row(waiting).locator('.task-title'));
  await page.mouse.click(under.x+under.width-20,under.y+5); await menu('New-task tag').waitFor({state:'detached'});
  assert.equal(await page.locator('.overlay').count(),0);
  await tagButton().click(); await page.keyboard.press('Escape');
  assert.ok(await tagButton().evaluate(node=>node===document.activeElement),'Focus returns to the control');
  await row(plain).getByRole('button',{name:/^Change tag:/}).click(); at = await beside(menu('Task tag'),row(plain),'above',420); assert.ok(at.x+at.width>=870,'At the right edge');
  // The menu follows its row when the list changes.
  // Under the pointer a started task keeps its place, so a refresh between adding and starting it would move nothing.
  await page.evaluate(()=>document.documentElement.dispatchEvent(new PointerEvent('pointerleave')));
  const before = (await box(row(plain))).y; add('Started elsewhere','harbor',true);
  await until(async()=>(await box(row(plain))).y!==before,'The list changes'); await beside(menu('Task tag'),row(plain),'above',420);
  await shot('row-tags'); await page.keyboard.press('Escape');
  // The same from the row's actions, which close first.
  await selectTaskAction(page,plain,'Later or reminder…');
  const reminder = menu(`Later or reminder for task ${plain}`); await beside(reminder,row(plain),'above',420); await shot('reminder'); await page.keyboard.press('Escape');
  await launchDrop().click(); await beside(menu('Launch options'),launchDrop(),'above',470); await shot('launch');
  // A dialog over a menu stays where it was.
  await menu('Launch options').getByRole('button',{name:/^Launch thinking:/}).click(); await shot('launch-picker');
  assert.equal(await page.locator('.overlay').count(),2); assert.equal(await page.locator('.overlay').last().evaluate(node=>node.classList.contains('beside')),false);
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape');

  const find = page.getByRole('textbox',{name:'Find in tasks',exact:true}), count = page.locator('.find-count');
  await page.keyboard.press('Control+f'); await find.fill('map old');
  await until(async()=>/^1 of \d+$/.test(await count.innerText()),'Find counts the completed step');
  assert.equal(await tagButton().isVisible(),true); await shot('find');
  assert.equal(await page.locator('#checklist .task-row').count(),1);
  await find.press('Enter');
  assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),`Actions for task ${step}`);
  await find.fill('a'); const rows = await page.locator('#checklist .task-row').count();
  assert.equal(Number((await count.innerText()).split(' ')[0]),rows);
  await resize(690,700); await tagButton().waitFor({state:'detached'}); assert.equal(await find.inputValue(),'a');
  // What is not in the list can be in the archive.
  await find.fill('no such task'); await page.getByRole('button',{name:'Search the archive',exact:true}).click({delay:500}); // Held while the list is drawn again.
  const archive = page.getByRole('searchbox',{name:'Find in archive',exact:true}); await archive.waitFor(); assert.equal(await archive.inputValue(),'no such task'); await shot('find-archive');
  assert.equal(await page.evaluate(()=>getSelection().toString()),'no such task','Typing replaces it');
  await page.getByText('No archived tasks match',{exact:false}).waitFor();
  await page.keyboard.press('Escape'); await archive.waitFor({state:'detached'}); assert.equal(await find.inputValue(),'no such task');
  await find.press('Escape');
  assert.match(await badge(waiting).innerText(),/^1\dm$/);
  for (const [width,height] of [[560,380],[280,360],[280,120],[880,1000]]) {
    await resize(width,height); await shot(`${width}x${height}`);
    if (height>200) assert.ok(await row(waiting).locator('[data-row-element="done"]').isVisible(),`The main button stays at ${width}px`);
    await tagButton().click(); await shot(`${width}x${height}-tags`);
    if (height<=200) await centred(menu('New-task tag')); else await beside(menu('New-task tag'),tagButton(),'above',Math.min(420,width-14));
    await page.keyboard.press('Escape');
  }
  await closeApp(app); app = undefined;

  // Editor at top: menus open below their control.
  const state = JSON.parse(await readFile(join(saved,'state.json'),'utf8'));
  await writeFile(join(saved,'state.json'),JSON.stringify({...state,composerAtTop:true,progressSort:'turn'}));
  await launch(); await resize(880,700);
  await tagButton().click(); await beside(menu('New-task tag'),tagButton(),'below',420); await shot('top-tags'); await page.keyboard.press('Escape');
  await row(plain).getByRole('button',{name:/^Change tag:/}).click(); await beside(menu('Task tag'),row(plain),'below',420); await shot('top-row'); await page.keyboard.press('Escape');
  // Your turn first: then tasks to review, waiting and working ones, then the rest.
  const bank = add('Import rates from a second bank','ledger',true), begun = Date.now();
  const taskOrder = async () => { const ids = await page.locator('#pinned .task-row').evaluateAll(rows=>rows.map(row=>Number(row.dataset.id))); return ids.filter(id=>[waiting,working,bank,plain].includes(id)).join(); };
  const pointer = type => page.evaluate(type=>{ document.documentElement.dispatchEvent(new PointerEvent(type)); },type);
  await pointer('pointerleave'); record('bank',bank,begun,null); await until(async()=>await taskOrder()===[working,waiting,bank,plain].join(),'An agent works');
  await pointer('pointerenter'); record('bank',bank,begun,Date.now()); await row(bank).locator('.task-status[data-status=turn]').waitFor();
  assert.equal(await taskOrder(),[working,waiting,bank,plain].join(),'The pointer holds the rows');
  await pointer('pointerleave'); await until(async()=>await taskOrder()===[bank,working,waiting,plain].join(),'Its stop is your turn');
  const { notes, starts } = call('snapshot',{view:'active'}), { tag, text, agent_notes } = notes.find(note=>note.id===bank), content = judgedContent({started:starts[bank],tag,text,agent_notes});
  LocalStore.recordStop(database,bank,'bank'); assert.ok(LocalStore.recordVerdict(database,bank,'bank',{verdict:'finished',reason:'The rates are there.',model:'example/large',thinking:'low',usd:null,commits:{}},content));
  assert.ok(LocalStore.finish(database,bank,'bank',content,[],()=>true,true)); await until(async()=>await taskOrder()===[working,waiting,bank,plain].join(),'Its review comes after that');
  // Settings can hide the badge, for tasks in progress only.
  await resize(880,800); await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.locator('#settings-tab-actions').click();
  const pane = page.locator('#settings-pane-actions'), shown = pane.getByRole('checkbox',{name:'Show Status in row',exact:true});
  await shot('settings');
  assert.equal(await pane.locator('.layout-preview .task-status').count(),2,'All but Not started');
  await pane.getByRole('tab',{name:'Not started',exact:true}).click(); assert.equal(await shown.count(),0);
  await pane.getByRole('tab',{name:'In progress',exact:true}).click(); await shown.uncheck(); await settingsSaved(page,'Actions');
  await page.keyboard.press('Escape'); await badge(waiting).waitFor({state:'detached'});
  await closeApp(app); app = undefined;

  // A layout from before every item had a place of its own shows each where it stood. A style, a hidden and a moved item are kept over a restart.
  const file = join(saved,'state.json'), layoutState = JSON.parse(await readFile(file,'utf8')), { order } = layoutState.taskActions.active, started = call('snapshot',{view:'active'}).notes.find(note=>note.id===waiting);
  assert.equal(layoutState.taskActions.in_progress.shown.status,false);
  const old = { order, hidden:[], row:['task-tag','done','kitty','task-text','run-state','agent-status','more-lines','preview'], when:{pin:'active'}, launchIcon:true };
  await writeFile(file,JSON.stringify({...layoutState,taskActions:{active:old,in_progress:old,marked:{...old,order:['unmark',...order]}},taskLaunch:{[waiting]:{created:started.created_at,options:{launchModel:'example/astra',launchThinking:'high'}}}}));
  const actions = () => page.locator('#settings-pane-actions'), elements = () => row(waiting).locator('.task-content > [data-row-element]').evaluateAll(nodes=>nodes.filter(node=>!node.hidden).map(node=>node.dataset.rowElement));
  await launch(); await until(async()=>await badge(waiting).count()===1,'Runs show');
  assert.deepEqual(await elements(),['task-tag','progress','done','preset','kitty','task-text','status','slash','more-lines','preview']);
  await row(waiting).locator('[data-row-element="preset"]').click(); await menu('Launch options for this task').waitFor(); await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.locator('#settings-tab-actions').click(); await actions().getByRole('tab',{name:'In progress',exact:true}).click();
  await actions().getByRole('combobox',{name:'Preset style',exact:true}).selectOption({label:'Text only'});
  await actions().getByRole('checkbox',{name:'Show In-progress count in row',exact:true}).uncheck();
  for (let i=0;i<3;i++) await actions().getByRole('button',{name:'Reorder Slash command',exact:true}).press('ArrowDown');
  await settingsSaved(page,'Actions'); await closeApp(app); app = undefined; await launch(); await until(async()=>await badge(waiting).count()===1,'Runs show');
  assert.deepEqual(await elements(),['task-tag','done','preset','kitty','task-text','status','more-lines','slash','preview']);
  assert.equal(await row(waiting).locator('[data-row-element="preset"]').textContent(),'astra high'); assert.equal(await row(waiting).locator('[data-row-element="preset"] img').count(),0);
  assert.match(await row(waiting).locator('.badge').getAttribute('title'),/ in progress$/,'The tooltip of the tag keeps the number'); await shot('own-places');
  await closeApp(app); app = undefined;

  // Without the button that completes the task, the preset stands close to the status, whose right-click menu completes it.
  const places = JSON.parse(await readFile(file,'utf8')), { in_progress } = places.taskActions, lead = ['status','actions','preset']; // Actions is off.
  await writeFile(file,JSON.stringify({...places,taskActions:{...places.taskActions,in_progress:{...in_progress,row:[...lead,...in_progress.row.filter(id=>![...lead,'done'].includes(id))],shown:{...in_progress.shown,actions:false},styles:{...in_progress.styles,status:'icon',preset:'icon'}}}}));
  await launch(); await until(async()=>await badge(waiting).count()===1 && await badge(working).count()===1,'Runs show');
  assert.deepEqual((await elements()).slice(0,2),['status','preset']); assert.equal(await row(working).locator('.preset').count(),0);
  const left = async (id, part) => (await row(id).locator(part).boundingBox()).x, status = await badge(waiting).boundingBox();
  assert.ok(await left(waiting,'.preset')-status.x-status.width<=2,'The preset stands close to the status');
  assert.equal(await left(waiting,'.badge'),await left(working,'.badge'),'A task on Default keeps the place of the preset'); await shot('preset-by-status');
  await badge(waiting).click({button:'right'}); const actionBar = row(waiting).getByRole('toolbar');
  await actionBar.getByRole('button',{name:/^Launch options…/}).waitFor(); await actionBar.getByRole('button',{name:'Complete',exact:true}).waitFor(); await shot('status-menu');
  await page.keyboard.press('Escape'); await actionBar.waitFor({state:'detached'}); assert.ok(await badge(waiting).evaluate(node=>node===document.activeElement));
  await closeApp(app); app = undefined;

  // A collapsed window has no room beside its controls.
  const last = JSON.parse(await readFile(join(saved,'state.json'),'utf8'));
  await writeFile(join(saved,'state.json'),JSON.stringify({...last,collapsed:true}));
  app = await launchApp({ env }); page = await app.firstWindow(); await page.locator('#draft[aria-readonly="false"]').waitFor();
  await tagButton().click(); await centred(menu('New-task tag')); await shot('collapsed');
  passed = true;
} finally {
  if (!passed && app) await saveFailure(app, root).catch(()=>{});
  if (app) await closeApp(app).catch(()=>{});
  if (passed && !process.env.KEEP) await rm(root,{recursive:true,force:true}); else console.error('Artifacts: ' + root);
}
console.log('Turn badges, menus and Find passed.');
