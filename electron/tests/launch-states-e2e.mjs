// Judge, the cat and presets: off, for the next task only, or on.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { saveFailure } from './diagnostics.mjs';
import { closeApp } from './close-app.mjs';
import { launchApp } from './launch.mjs';
import { bridgeCaller } from './bridge-call.mjs';
import { KITTY_ACTION, defaultTaskActions, initialState } from '../src/protocol.ts';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-launch-states-e2e-'));
const bin = join(root,'bin'), project = join(root,'project'), kittyLog = join(root,'kitty.log');
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory',
  PATH: `${bin}:${process.env.PATH}`, KITTY_LISTEN_ON:'unix:@pinote-e2e', TEST_KITTY_LOG: kittyLog };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE','PINOTE_LAUNCH_TASK','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name],{recursive:true,mode:0o700});
await mkdir(bin); await mkdir(project); await writeFile(kittyLog,'');
// Kitty only records what it was asked to do. While `refuse` exists, it fails to open a tab.
const refuse = join(root,'refuse');
await writeFile(join(bin,'kitty'),`#!${process.execPath}\nconst args=process.argv.slice(2);require('node:fs').appendFileSync(process.env.TEST_KITTY_LOG,JSON.stringify(args)+'\\n');if(args.includes('launch')&&require('node:fs').existsSync(${JSON.stringify(refuse)})){process.stderr.write('Error: launch failed\\n');process.exit(1);}if(args.includes('launch'))process.stdout.write('42\\n');if(args.includes('ls'))process.stdout.write('[]');\n`,{mode:0o700});
await writeFile(join(bin,'pi'),'#!/bin/sh\nexit 1\n',{mode:0o700});
const folder = join(env.XDG_DATA_HOME,'pinote/electron'), stateFile = join(folder,'state.json');
await mkdir(folder,{recursive:true}); await writeFile(join(folder,'window.json'),JSON.stringify({width:880,height:560}));
// Saved before presets could start tasks: a pinned preset, with the cat on.
const strong = 'next:0000000000a1', other = 'next:0000000000b2', initial = initialState(), layout = initial.toolbar, taskActions = defaultTaskActions();
taskActions.active.row.unshift('kitty');
layout.corner = layout.corner.filter(id => id !== 'launchJudge'); layout.compact.push('launchJudge',strong,other);
layout.order = [...layout.corner,'tag','launchJudge','addStart',strong,other,...layout.order.filter(id => ![...layout.corner,'tag','launchJudge','addStart'].includes(id))];
layout.next = [{id:strong,name:'Astra M',icon:'letter-a-triple-plus-column',launchModel:'example/astra',launchThinking:'max'},{id:other,name:'Opus Max',icon:'letter-o-triple-plus-column',launchModel:'example/opus',launchJudge:null}];
await writeFile(stateFile,JSON.stringify({...initial,taskActions,kittyStartCommand:{prompt:'Implement the task'},launchModel:'example/base',launchThinking:'high',enterStarts:true,pinnedPreset:strong,creationTag:'webshop'}),{mode:0o600});
const saved = async () => JSON.parse(await readFile(stateFile,'utf8'));
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env);
const until = async (check, text) => { for (let i=0;i<100;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };
for (const name of ['webshop','mobile','infra','docs']) call('create_tag',{name,folder:project});
call('add',{text:'Rotate the staging certificates',tag:'infra'}); call('add',{text:'Shorten the install guide',tag:'docs'});
const tasks = () => call('snapshot',{view:'active'}).notes;

let app, page, passed = false; const errors = [];
const launch = async (locked = false) => {
  app = await launchApp({ env });
  page = await app.firstWindow(); page.on('pageerror',error=>errors.push(String(error)));
  await page.locator(`#draft[aria-readonly="${locked}"]`).waitFor(); await page.locator('.task-row').nth(1).waitFor();
};
try {
  await launch();
  const shot = name => page.screenshot({path:join(root,`${name}.png`)});
  const tool = selector => page.locator(`#toolbar ${selector}`), judge = () => page.locator('#toolbar').getByRole('button',{name:/^Judge:/}), cat = () => tool('#add-start');
  const astra = () => tool(`[data-next="${strong}"]`), opus = () => tool(`[data-next="${other}"]`), dialog = name => page.getByRole('dialog',{name,exact:true});
  const steps = async () => Object.fromEntries(await Promise.all(Object.entries({judge,cat,astra,opus}).map(async ([name,button]) => [name,await button().getAttribute('data-step')])));
  const are = async (expected, text) => assert.deepEqual(await steps(),{judge:'off',cat:'off',astra:'off',opus:'off',...expected},text);
  const starts = () => page.locator('#composer').evaluate(node=>node.classList.contains('enter-starts'));
  const launches = async () => (await readFile(kittyLog,'utf8')).split('\n').filter(line=>line.includes('"launch"')).length;
  const enter = async text => {
    await page.locator('#draft').fill(text); await page.keyboard.press('Enter');
    await until(()=>tasks().some(task=>task.text===text),`Enter adds ${text}`); await until(async()=>!await cat().isDisabled(),'The add is finished');
    return tasks().find(task=>task.text===text);
  };
  const own = async task => (await saved()).taskLaunch?.[task.id]?.options;

  await are({cat:'on',astra:'on'},'A pinned preset and the cat stay on after the update');
  await cat().click(); await are({astra:'on'},'Turning the cat off keeps the preset'); assert.equal(await starts(),false);
  await astra().click(); await are({});
  // Three clicks return to the start. The button keeps its place and size, so fast clicks count one by one.
  const looks = {next:['rgb(53, 76, 107)','rgb(137, 180, 250)','"1"'],on:['rgb(44, 74, 56)','rgb(166, 227, 161)','none'],off:['rgba(0, 0, 0, 0)','rgba(0, 0, 0, 0)','none']};
  for (const button of [judge,cat,astra,opus]) {
    const box = await button().boundingBox();
    for (const [step, look] of Object.entries(looks)) {
      await button().click(); await page.mouse.move(400,20);
      assert.deepEqual(await button().evaluate(node=>[getComputedStyle(node).backgroundColor,getComputedStyle(node).borderTopColor,getComputedStyle(node,'::after').content]),look,step);
      assert.deepEqual(await button().boundingBox(),box,'The button keeps its place');
    }
    await button().dblclick(); assert.equal(await button().getAttribute('data-step'),'on','Two fast clicks are two steps');
    await button().focus(); await page.keyboard.press('Space'); assert.equal(await button().getAttribute('data-step'),'off','Space is a step too');
    assert.equal(await starts(),false);
  }
  await are({});

  // Right clicks lead to what each button uses.
  assert.match(await judge().getAttribute('title'),/^Judge: Off · Click for the next task only · Right-click for the judge model$/);
  await judge().click({button:'right'}); await page.waitForFunction(()=>document.activeElement?.title==='Judge model: None'); assert.equal(await page.getByRole('tab',{name:/^Judge\b/}).getAttribute('aria-selected'),'true'); await shot('judge-settings');
  await page.keyboard.press('Escape'); await dialog('Settings').waitFor({state:'detached'});
  await astra().focus(); await page.keyboard.press('Shift+F10'); const preset = dialog('Edit preset'); await preset.waitFor();
  const kitty = preset.getByRole('button',{name:/^Start in Kitty:/}); assert.equal(await kitty.locator('.launch-value').textContent(),'Default');
  await kitty.click(); assert.equal(await kitty.locator('.launch-value').textContent(),'On'); await shot('edit-preset');
  await preset.getByRole('button',{name:'Save preset'}).click(); await preset.waitFor({state:'detached'});
  await until(async()=>(await saved()).toolbar.next[0].startInKitty===true,'Start in Kitty is saved with the preset');

  // The preset starts its tasks while the cat stays off.
  await astra().dblclick(); await judge().click(); await are({astra:'on',judge:'next'}); assert.equal(await starts(),true);
  assert.equal(await cat().getAttribute('title'),'Enter adds and starts in Kitty: Off, but Astra M starts tasks · Click for the next task only · Right-click for launch options');
  assert.equal(await page.locator('.launch-scope').textContent(),'On: Astra M'); await page.mouse.move(400,20); await shot('main');
  await cat().click({button:'right'}); const options = dialog('Launch options'); await options.waitFor();
  assert.deepEqual(await options.locator('.launch-value').allTextContents(),['Off · Astra M starts','Prompt: Implement the task','example/base','high','Next only · no judge model']);
  assert.deepEqual(await options.locator('.preset-state').allTextContents(),['On','Off']); assert.match(await options.locator('.preset-info small').first().textContent(),/ · starts$/); await shot('launch-options');
  const row = options.locator('.launch-row').first(); await row.click(); assert.equal(await row.locator('.launch-value').textContent(),'Next only'); assert.match(await row.getAttribute('aria-label'),/: Next task only · Click to keep on/); await row.click(); await row.click();
  await options.locator('.preset-row button').nth(2).click(); assert.deepEqual(await options.locator('.preset-state').allTextContents(),['On','Next only']);
  await shot('launch-options-next'); await page.keyboard.press('Escape'); await options.waitFor({state:'detached'});
  // For one add, here with two tags, the other preset and Judge come first. That preset follows the cat, so Enter only adds.
  assert.equal(await starts(),false);
  await tool('.creation-tag').click(); await dialog('New-task tag').getByRole('checkbox',{name:'mobile',exact:true}).check(); await page.keyboard.press('Escape'); await dialog('New-task tag').waitFor({state:'detached'});
  await enter('Judged once'); const once = tasks().filter(task=>task.text==='Judged once'); assert.equal(once.length,2);
  for (const task of once) { await until(async()=>!!await own(task),'The options are saved with the task'); assert.deepEqual(await own(task),{launchModel:'example/opus',launchJudge:true},'Judge for the next task beats the preset'); }
  assert.equal(await launches(),0); await are({astra:'on'},'Next only ends with the add'); await tool('.creation-tag').click({button:'right'});
  await judge().dblclick(); await opus().click(); const unjudged = await enter('Not judged'); await until(async()=>!!await own(unjudged),'The options are saved with the task');
  assert.deepEqual(await own(unjudged),{launchModel:'example/opus',launchJudge:null},'The preset beats Judge on'); await judge().click(); await are({astra:'on'});
  const started = await enter('Started by its preset'); await until(async()=>await launches()===1,'The preset starts the task with the cat off');
  assert.deepEqual(await own(started),{launchModel:'example/astra',launchThinking:'max'},'Start in Kitty is not saved on the task');
  await astra().click(); await cat().click(); await are({cat:'next'}); await enter('Started once'); await until(async()=>await launches()===2,'The cat starts one task');
  await are({}); await enter('Only added'); assert.equal(await launches(),2);

  // Choices made while a pasted picture is still being stored are for the task after it.
  const paste = async (text, during) => {
    await app.evaluate(({ipcMain})=>{
      const backend = ipcMain._invokeHandlers.get('backend'); ipcMain.removeHandler('backend');
      ipcMain.handle('backend',async(event,op,params)=>{ if (op==='image_add') { await new Promise(resolve=>{globalThis.__store=resolve;}); ipcMain.removeHandler('backend'); ipcMain.handle('backend',backend); } return backend(event,op,params); });
    });
    await page.locator('#draft').fill(`${text} `); await page.evaluate(async()=>{
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 8; const blob = await new Promise(resolve=>canvas.toBlob(resolve)), data = new DataTransfer(); data.items.add(new File([blob],'a.png',{type:'image/png'}));
      document.querySelector('#draft').dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
    });
    await until(()=>app.evaluate(()=>!!globalThis.__store),'The picture is being stored'); await page.locator('#draft').press('Enter'); await during(); await app.evaluate(()=>{ globalThis.__store(); delete globalThis.__store; });
    await until(()=>tasks().some(task=>task.text.startsWith(text)),'The task with the picture is added'); await until(async()=>!await cat().isDisabled(),'The add is finished');
  };
  await paste('Pasted',async()=>{ await cat().click(); await opus().click(); });
  assert.equal(await launches(),2); await are({cat:'next',opus:'next'}); await opus().dblclick(); await cat().dblclick(); await are({});
  // Enter uses up what was set to Next only. Set again during that wait, it is kept for the task after it.
  await judge().click(); await opus().click();
  await paste('Judged',async()=>{ for (const button of [judge,astra,opus]) await button().click(); });
  const judged = tasks().find(task=>task.text.startsWith('Judged')); await until(async()=>!!await own(judged),'The options are saved with the task');
  // Options saved for the first task would be saved by now too.
  assert.deepEqual(await own(judged),{launchModel:'example/opus',launchJudge:true}); assert.equal(await own(tasks().find(task=>task.text.startsWith('Pasted'))),undefined); await are({judge:'next',opus:'next'}); await opus().dblclick(); await judge().dblclick(); await are({});

  // A failed add gives back every choice made for it, a restart none of them.
  await app.evaluate(({ipcMain})=>{
    const backend = ipcMain._invokeHandlers.get('backend'); ipcMain.removeHandler('backend');
    ipcMain.handle('backend',(event,op,params)=>{ if (op!=='add') return backend(event,op,params); ipcMain.removeHandler('backend'); ipcMain.handle('backend',backend); return {protocol:1,ok:false,error:{code:'busy',message:'Not now'}}; });
  });
  for (const button of [judge,cat,opus]) await button().click();
  await page.locator('#draft').fill('Fails once'); await page.keyboard.press('Enter'); await page.locator('#notice').getByText(/Not now/).waitFor();
  await until(async()=>(await steps()).cat==='next','The choices return with the text'); await are({judge:'next',cat:'next',opus:'next'}); assert.equal(await page.locator('#draft').textContent(),'Fails once'); await shot('next-only');
  await cat().dblclick(); await enter('Fails once'); await are({},'Another try uses them up'); assert.equal(await launches(),2);
  await judge().dblclick(); await cat().dblclick(); await astra().dblclick(); await opus().click(); await are({judge:'on',cat:'on',astra:'on',opus:'next'});
  await until(async()=>{ const state = await saved(); return state.launchJudge && state.enterStarts && state.pinnedPreset===strong; },'What is on is saved');
  assert.ok(await closeApp(app)); await launch(); await are({judge:'on',cat:'on',astra:'on'},'On survives a restart, Next only does not'); await page.mouse.move(400,20); await shot('restarted');
  // Off for all tasks: a click changes nothing, the tooltip says why, and a right-click leads to the switch. The choice comes back with it.
  assert.ok(await closeApp(app)); await writeFile(stateFile,JSON.stringify({...await saved(),judgeModel:'example/large',judgeOff:true,alertSession:{model:'example/alerts',auto:'judge'}})); await launch(); await are({cat:'on',astra:'on'});
  assert.equal(await judge().getAttribute('title'),'Judge: Off for all tasks · Turn Judge back on in Settings → Pi → Judge to use this'); assert.equal(await judge().getAttribute('aria-disabled'),'true'); await judge().click({force:true}); await are({cat:'on',astra:'on'}); await shot('judge-off');
  await judge().click({button:'right',force:true}); const all = page.getByRole('checkbox',{name:'Judge',exact:true}); await until(()=>all.evaluate(node=>node===document.activeElement),'The switch has the focus'); assert.equal(await all.isChecked(),false); await shot('judge-off-settings');
  await all.press('Space'); await page.keyboard.press('Control+s'); await until(async()=>!('judgeOff' in await saved()),'Judge is on again'); await page.keyboard.press('Escape'); await until(async()=>(await steps()).judge==='on','The toolbar shows the saved choice'); await are({judge:'on',cat:'on',astra:'on'});
  // Turned off over a wrong number that only Judge decides uses: the number is put back. An add meanwhile leaves Next only for later.
  await judge().dblclick(); await cat().click(); await are({judge:'next',astra:'on'}); const pi = name => page.getByRole('tab',{name:new RegExp(`^${name}\\b`)});
  await judge().click({button:'right'}); await all.waitFor(); await pi('Agent tasks').click(); const decides = page.getByRole('radio',{name:'Judge decides',exact:true}), size = page.getByRole('spinbutton',{name:'Own agent up to',exact:true});
  assert.ok(await decides.isEnabled()); await size.fill('0'); await pi('Judge').click(); await all.press('Space'); await page.keyboard.press('Control+s'); await until(async()=>(await saved()).judgeOff===true,'A wrong number does not keep Judge on');
  await pi('Agent tasks').click(); assert.deepEqual([await decides.isChecked(),await decides.isDisabled(),await size.isDisabled()],[true,true,true]); assert.notEqual(await size.inputValue(),'0'); await shot('judge-off-alerts'); await page.keyboard.press('Escape');
  const meanwhile = await enter('Added while Judge is off'); await are({astra:'on'}); assert.ok(!('launchJudge' in (await own(meanwhile) ?? {})));
  await judge().click({button:'right',force:true}); await all.press('Space'); await page.keyboard.press('Control+s'); await until(async()=>!('judgeOff' in await saved()),'Judge is on once more'); await page.keyboard.press('Escape'); await until(async()=>(await steps()).judge==='next','The toolbar shows Next only again'); await are({judge:'next',astra:'on'});
  await judge().click(); await cat().dblclick(); await are({judge:'on',cat:'on',astra:'on'});
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Editor',exact:true}).click();
  for (const [mode, step] of [['adds','off'],['starts','on']]) assert.equal(await page.locator(`.composer-preview.${mode} #add-start`).getAttribute('data-step'),step);
  await page.locator('.toolbar-modes').scrollIntoViewIfNeeded(); await shot('settings-preview');
  // A preset in use that is hidden colours the arrow, also in the preview.
  const showAstra = page.getByLabel('When to show Astra M',{exact:true}); await showAstra.selectOption('hidden'); await until(async()=>await tool('.launch-drop').getAttribute('data-step')==='on','The arrow shows the hidden preset');
  assert.equal(await page.locator('.composer-preview.adds .launch-drop').getAttribute('data-step'),'on'); await showAstra.selectOption('always'); await until(async()=>await astra().count()===1,'The preset is back');
  // Editing the preset in Settings changes what Enter does at once.
  await cat().click(); assert.equal(await starts(),true);
  await page.getByRole('button',{name:'Edit Astra M',exact:true}).click(); await dialog('Edit preset').getByRole('button',{name:/^Start in Kitty:/}).click(); await dialog('Edit preset').getByRole('button',{name:'Save preset'}).click();
  await until(async()=>!await starts() && !(await saved()).toolbar.next[0].startInKitty,'Enter only adds once the preset is saved'); assert.match(await cat().getAttribute('title'),/: Off · /);

  // The task page starts the agent, like the first start button of the row.
  await page.keyboard.press('Escape'); await dialog('Settings').waitFor({state:'detached'});
  const task = text => tasks().find(task=>task.text===text), open = async text => { const { id } = task(text); await page.locator(`.task-row[data-id="${id}"] .task-title`).click(); const view = dialog(`Task ${id}`); await view.waitFor(); return view; };
  const buttons = view => view.locator('.controls button').evaluateAll(nodes=>nodes.map(node=>node.textContent).filter(Boolean)), opened = await launches();
  const only = await open('Only added'); assert.deepEqual(await buttons(only),['Start in Kitty']); await shot('page');
  await only.getByRole('button',{name:'Start in Kitty',exact:true}).click(); await until(async()=>await launches()===opened+1,'The page starts the agent');
  await only.getByRole('button',{name:'Complete',exact:true}).waitFor(); assert.equal(task('Only added').state,'in_progress'); await page.keyboard.press('Escape');

  // A start Kitty did not confirm: the lock names the task, also after a restart. The log has no title and nothing Kitty said.
  const unlock = async () => { await page.getByRole('button',{name:'I checked, unlock Pinote',exact:true}).click(); await page.locator('#draft[aria-readonly="false"]').waitFor(); };
  const unconfirmed = ({id,text}, tag) => `#${id} “${text}” in ${tag} may not have started. Kitty did not confirm its tab: launch failed. Look for the tab before you start it again.`;
  const locked = (task, tag) => page.locator('#notice').getByText(unconfirmed(task,tag),{exact:true}).waitFor();
  const rotate = task('Rotate the staging certificates'); await writeFile(refuse,'');
  await (await open(rotate.text)).getByRole('button',{name:'Start in Kitty',exact:true}).click(); await locked(rotate,'infra'); await shot('unconfirmed');
  assert.deepEqual(await page.locator('#notice button').allTextContents(),['Go to Kitty tab','I checked, unlock Pinote']);
  await until(async()=>(await saved()).warning===unconfirmed(rotate,'infra'),'The warning is saved'); assert.ok(await closeApp(app));
  const logs = join(env.XDG_STATE_HOME,'pinote/electron'), log = await readFile(join(logs,(await readdir(logs))[0],'app.log'),'utf8');
  assert.match(log,new RegExp(`Start of task #${rotate.id} not confirmed; .* Cause: Kitty remote control failed\n`)); assert.doesNotMatch(log,/staging certificates|launch failed|@pinote-e2e/);
  // With Start in Kitty only for another tag.
  await writeFile(stateFile,JSON.stringify({...await saved(),customActions:[{...KITTY_ACTION,tags:['webshop','infra']}]}));
  await launch(true); await locked(rotate,'infra');
  await page.getByRole('button',{name:'Go to Kitty tab',exact:true}).click(); await page.locator('#notice').getByText(`Task #${rotate.id} is not open in a running Pi in Kitty.`,{exact:true}).waitFor(); await locked(rotate,'infra'); await unlock();
  const docs = await open('Shorten the install guide'); assert.deepEqual(await buttons(docs),['Start'],'Start stays where Start in Kitty is not available'); await page.keyboard.press('Escape');
  assert.deepEqual(await buttons(await open('Not judged')),['Start in Kitty']); await page.keyboard.press('Escape');
  // From its row, and with Enter.
  const unjudgedTask = task('Not judged'); await page.locator(`.task-row[data-id="${unjudgedTask.id}"] [data-row-element="kitty"]`).click(); await locked(unjudgedTask,'webshop'); await unlock();
  for (let i=0; await cat().getAttribute('data-step')!=='next'; i++) { assert.ok(i<3); await cat().click(); }
  await page.locator('#draft').fill('Entered'); await page.keyboard.press('Enter'); await until(()=>task('Entered'),'Enter adds the task'); await locked(task('Entered'),'webshop');
  assert.equal(await page.locator('#notice > span').count(),1,'The lock says it once'); await unlock();
  assert.deepEqual(errors,[]);
  console.log(process.env.PINOTE_E2E_KEEP ? `Launch states e2e passed; screenshots in ${root}` : 'Launch states e2e passed'); passed = true;
} catch (error) {
  await saveFailure(app, root); console.error(`Launch states e2e failed; artifacts in ${root}`); throw error;
} finally {
  const closed = await closeApp(app);
  if (passed && closed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true});
}
