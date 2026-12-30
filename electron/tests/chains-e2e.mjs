// Task chains in the running desktop: completing a step through the CLI starts the next one in Kitty, once, with the window hidden.
// Then a chain linked, watched and completed in the window.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { saveFailure } from './diagnostics.mjs';
import { _electron } from 'playwright';
import { closeApp } from './close-app.mjs';
import { bridgeCaller } from './bridge-call.mjs';
import { selectTaskAction } from './task-actions.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-chains-e2e-'));
const bin = join(root,'bin'), project = join(root,'project'), kittyLog = join(root,'kitty.log');
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory',
  PATH: bin + ':' + process.env.PATH, KITTY_LISTEN_ON:'unix:@pinote-chains-e2e', TEST_KITTY_LOG: kittyLog };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE','PINOTE_LAUNCH_TASK','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name],{recursive:true,mode:0o700});
await mkdir(bin); await mkdir(project);
await mkdir(join(env.XDG_DATA_HOME,'pinote/electron'),{recursive:true}); await writeFile(join(env.XDG_DATA_HOME,'pinote/electron/window.json'),JSON.stringify({width:480,height:520}));
// Kitty only records what it was asked to do.
await writeFile(join(bin,'kitty'), '#!' + process.execPath + "\nconst args=process.argv.slice(2);require('node:fs').appendFileSync(process.env.TEST_KITTY_LOG,JSON.stringify(args)+'\\n');if(args.includes('launch'))process.stdout.write('42\\n');if(args.includes('ls'))process.stdout.write('[]');\n",{mode:0o700});
await writeFile(join(bin,'pi'),'#!/bin/sh\n',{mode:0o700});
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env);
const cli = (...args) => execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify',...args],{env,encoding:'utf8'});
const until = async (check, text) => { for (let i=0;i<150;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };
const launched = async () => (await readFile(kittyLog,'utf8').catch(()=>'')).split('\n').filter(Boolean).map(line=>JSON.parse(line)).filter(args=>args.includes('launch'))
  .map(args=>JSON.parse(args.find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length)).task_id);
const state = id => call('snapshot',{view:'active'}).notes.find(note=>note.id===id)?.state;
const launch = async () => {
  const app = await _electron.launch({ executablePath:createRequire(import.meta.url)('electron'), args:['--class=pinote-electron',resolve('dist/main.cjs')], env, chromiumSandbox:true, timeout:20000 });
  const page = await app.firstWindow();
  await page.locator('#draft[aria-readonly="false"]').waitFor();
  return { app, page };
};

call('create_tag',{name:'work',folder:project});
const add = (text, tag) => call('add',{text,tag}).id;
const first = add('First',null), left = add('Left','work'), right = add('Right','work'), folderless = add('No folder',null), last = add('Last','work');
call('save_chain',{steps:[[first],[left,right,folderless],[last]]});
// A task added just after the backend reads the first list, before the page asks for it.
const bridge = env.PINOTE_BRIDGE_COMMAND, early = join(root,'early-task');
await writeFile(join(bin,'bridge'), `#!${process.execPath}
const { execFileSync } = require('node:child_process'), fs = require('node:fs');
const input = fs.readFileSync(0,'utf8'), output = execFileSync(${JSON.stringify(bridge)},{input,maxBuffer:1e8});
if (JSON.parse(input).operation === 'snapshot' && !fs.existsSync(${JSON.stringify(early)}))
  fs.writeFileSync(${JSON.stringify(early)},execFileSync(${JSON.stringify(env.PINOTE_NOTE_COMMAND)},['--no-notify','add','--json','--','Added during startup']));
process.stdout.write(output);
`,{mode:0o700});
let app, page, passed = false;
try {
  env.PINOTE_BRIDGE_COMMAND = join(bin,'bridge');
  ({ app, page } = await launch());
  env.PINOTE_BRIDGE_COMMAND = bridge;
  // Sooner than the periodic refresh, which would hide an outdated first list.
  await page.locator('.task-row',{hasText:'Added during startup'}).waitFor({timeout:5000});
  cli('done',String(JSON.parse(await readFile(early,'utf8')).id));
  await app.evaluate(({BrowserWindow,dialog})=>{ globalThis.__dialogs=0; dialog.showOpenDialog=async()=>{globalThis.__dialogs++; return {canceled:true,filePaths:[]};}; BrowserWindow.getAllWindows()[0].hide(); });
  cli('done',String(first));
  await until(async()=>(await launched()).length===2,'Both tasks with a folder start');
  assert.deepEqual(await launched(),[left,right]);
  assert.deepEqual([state(left),state(right)],['in_progress','in_progress']);
  // The task without a folder is reported, not started, and opens no folder picker.
  await until(async()=>(await page.locator('#notice').textContent()).includes('Task #' + folderless + ' is next in its chain but was not started: Its tag has no folder.'),'The failed start is reported');
  assert.equal(state(folderless),'active');
  const logs = join(env.XDG_STATE_HOME,'pinote/electron'), log = await readFile(join(logs,(await readdir(logs))[0],'app.log'),'utf8');
  assert.match(log,/Startup task list discarded: data changed\n/);
  assert.match(log,new RegExp('Chained task #' + folderless + ' was not started\\. Cause: Its tag has no folder\n'));
  assert.equal(await app.evaluate(()=>globalThis.__dialogs),0);
  // The last step becomes ready while Pinote is closed, and starts at the next launch.
  await closeApp(app); app = undefined;
  for (const id of [left,right,folderless]) cli('done',String(id));
  assert.equal(state(last),'active');
  // It starts with its own launch options, following the global ones it leaves unset. Pi Child options saved by older versions are dropped.
  const old = add('Old options','work'), childOnly = add('Old child options','work');
  const stateFile = join(env.XDG_DATA_HOME,'pinote/electron/state.json'), created = id => call('snapshot',{view:'active'}).notes.find(note=>note.id===id).created_at;
  await writeFile(stateFile,JSON.stringify({ ...JSON.parse(await readFile(stateFile,'utf8')), launchModel:'example/global', launchThinking:'low', childModel:'example/child', childThinking:'high', kittyLaunchOptions:false,
    clearedLaunch:{ launchModel:'example/cleared', childThinking:'low' },
    edits:{ [left]:{ text:'Left draft', revision:'old', pendingLaunch:{ launchThinking:'low', childModel:'example/child' } } },
    taskLaunch:{ [last]:{ created:created(last), options:{ launchThinking:'high', childModel:null } }, [childOnly]:{ created:created(childOnly), options:{ childThinking:'low' } },
      [old]:{ created:created(old), options:{ launchThinking:'off', childModel:'example/child' } } } }));
  ({ app, page } = await launch());
  await until(async()=>state(last)==='in_progress','The last step starts after a restart');
  await new Promise(r=>setTimeout(r,2500));
  assert.deepEqual(await launched(),[left,right,last],'Each task starts once');
  const latest = async () => (await readFile(kittyLog,'utf8')).split('\n').filter(Boolean).map(line=>JSON.parse(line)).filter(args=>args.includes('launch')).at(-1);
  assert.deepEqual((await latest()).slice(-4),[':--model',':example/global',':--thinking',':high']);
  await page.getByText('Started in Kitty: Last').waitFor();
  await page.getByRole('button',{name:'Dismiss notice'}).click();
  await selectTaskAction(page,old,'Start in Kitty…');
  await until(async()=>(await launched()).at(-1)===old,'Start in Kitty works with old saved options');
  assert.deepEqual((await latest()).slice(-4),[':--model',':example/global',':--thinking',':off']);
  await until(async()=>!/child(Model|Thinking)/.test(await readFile(stateFile,'utf8')),'Old Pi Child options are dropped');
  const kept = JSON.parse(await readFile(stateFile,'utf8'));
  assert.deepEqual([kept.launchModel,kept.launchThinking,kept.clearedLaunch,kept.edits[left].pendingLaunch],['example/global','low',{launchModel:'example/cleared'},{launchThinking:'low'}]);
  assert.deepEqual(Object.fromEntries(Object.entries(kept.taskLaunch).map(([id,entry])=>[id,entry.options])),{[last]:{launchThinking:'high'},[old]:{launchThinking:'off'}});
  for (const id of [last,old,childOnly]) cli('done',String(id));

  // Link tasks from one of them.
  const migrate = add('Migrate the schema',null), staging = add('Deploy to staging','work'), client = add('Update the API client','work'), announce = add('Announce the release','work'), other = add('Fix the redirect','work');
  const row = id => page.locator(`.task-row[data-id="${id}"]`), line = page.locator('.chain-line'), summary = line.locator('.chain-summary');
  const shot = async name => { for (const width of [480,320]) {
    await app.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows()[0].setSize(width,520),width);
    await page.waitForFunction(width=>innerWidth===width,width); await page.screenshot({path:join(root,`${name}-${width}.png`)});
  } };
  await row(other).waitFor();
  await selectTaskAction(page,migrate,'Link tasks…');
  const link = page.locator('.bulk-bar').getByRole('button',{name:'Link selected tasks'});
  assert.equal(await row(migrate).getByRole('checkbox').isChecked(),true);
  assert.equal(await link.isDisabled(),true,'One task is no chain');
  for (const id of [announce,client,staging]) await row(id).getByRole('checkbox').check();
  await shot('select'); await link.click();
  const editor = page.getByRole('dialog',{name:'Link 4 tasks'});
  const steps = () => editor.locator('.chain-step').evaluateAll(nodes=>nodes.map(node=>[node.querySelector('h3').textContent,...Array.from(node.querySelectorAll('.chain-task'),task=>task.textContent)]));
  assert.deepEqual(await steps(),[['Step 1 · starts first','Migrate the schema'],['Step 2 · after all of step 1','Deploy to staging'],['Step 3 · after all of step 2','Update the API client'],['Step 4 · after all of step 3','Announce the release']]);
  // Dragging and the arrow keys both move a task into another step, or into a new one between two.
  await editor.locator('.chain-task',{hasText:'Update the API client'}).dragTo(editor.locator('.chain-step').nth(1));
  assert.deepEqual((await steps()).map(step=>step.slice(1)),[['Migrate the schema'],['Deploy to staging','Update the API client'],['Announce the release']]);
  await editor.locator('.chain-task',{hasText:'Update the API client'}).dragTo(editor.locator('.chain-gap').first());
  assert.deepEqual((await steps()).map(step=>step.slice(1)),[['Update the API client'],['Migrate the schema'],['Deploy to staging'],['Announce the release']]);
  const handle = editor.getByRole('button',{name:'Move Update the API client'});
  await handle.focus();
  for (const count of [3,4,3]) { await page.keyboard.press('ArrowDown'); assert.equal((await steps()).length,count); }
  assert.deepEqual((await steps()).map(step=>step.slice(1)),[['Migrate the schema'],['Deploy to staging','Update the API client'],['Announce the release']]);
  assert.ok(await handle.evaluate(node=>node===document.activeElement),'The moved task keeps the focus');
  await shot('steps');
  assert.equal(call('snapshot',{view:'active'}).chains,undefined,'Nothing is saved before Save');
  await editor.getByRole('button',{name:'Save'}).click(); await editor.waitFor({state:'detached'});

  // The current task stands for its chain; Find and a filter that hides it still reach the waiting ones.
  await line.waitFor();
  assert.equal(await summary.getAttribute('aria-label'),'0 of 4 done · next: Deploy to staging, Update the API client');
  const listed = () => page.locator('.task-row').evaluateAll(nodes=>nodes.map(node=>Number(node.dataset.id)));
  assert.deepEqual((await listed()).sort((a,b)=>a-b),[migrate,other]);
  await page.keyboard.press('Control+f'); await page.keyboard.type('announce'); await row(announce).waitFor();
  await row(announce).locator('.task-title').click({modifiers:['Control']});
  assert.ok(await row(announce).getByRole('checkbox').isChecked());
  await page.keyboard.press('Escape'); await row(announce).waitFor({state:'detached'});
  await page.getByRole('button',{name:/^Filter by tag/}).click(); await page.getByRole('checkbox',{name:/^No tag/}).click(); await page.keyboard.press('Escape');
  await row(migrate).waitFor({state:'detached'}); await row(announce).waitFor(); assert.equal(await line.count(),1);
  await page.getByRole('button',{name:'Show all tasks'}).click(); await row(announce).waitFor({state:'detached'});
  // A task is in one chain only.
  await row(migrate).locator('.task-title').click({modifiers:['Control']}); await row(other).getByRole('checkbox').check(); await link.click();
  await page.getByText('is already in another chain').waitFor(); assert.equal(await page.getByRole('dialog').count(),0);
  await page.getByRole('button',{name:'Dismiss notice'}).click(); await page.getByRole('button',{name:'Cancel selection'}).click();

  // Pinning one task pins its chain, at once even with the pointer in the window.
  const pins = async () => Object.keys(JSON.parse(await readFile(stateFile,'utf8')).pins ?? {}).map(Number).sort((a,b)=>a-b);
  const keptRows = () => page.locator('#kept > .task-row').evaluateAll(nodes=>nodes.map(node=>Number(node.dataset.id)));
  await selectTaskAction(page,other,'Pin to top'); await selectTaskAction(page,migrate,'Pin to top');
  assert.deepEqual(await keptRows(),[migrate,other]);
  assert.ok(await line.evaluate(node=>node.previousElementSibling?.matches('#kept > .task-row')),'The chain line stays with its task');
  await until(async()=>(await pins()).join()===[migrate,staging,client,announce,other].join(),'The whole chain is pinned');
  await row(other).getByRole('button',{name:/Unpin from top/}).click();
  assert.deepEqual(await keptRows(),[migrate]);
  assert.ok(await row(other).evaluate(node=>node.contains(document.activeElement)),'Focus follows the moved task');
  await shot('pinned');

  // Completing the step shows the next one, started, in its place.
  await row(migrate).locator('[data-row-element="start"]').click(); await row(migrate).locator('[data-row-element="done"]').click();
  await page.getByText('Started in Kitty: Deploy to staging, Update the API client').waitFor();
  await until(async()=>await row(staging).locator('[data-row-element="done"]').count()===1 && await row(client).locator('[data-row-element="done"]').count()===1,'Both tasks of the next step are in progress');
  assert.deepEqual([state(staging),state(client),state(announce)],['in_progress','in_progress','active']);
  await until(async()=>await summary.getAttribute('aria-label')==='1 of 4 done · next, after both: Announce the release','The chain line follows');
  assert.equal(await row(announce).count(),0);
  assert.equal(await page.locator('#kept > .task-row.progress').count(),2,'The next step stays pinned');
  assert.ok(await line.evaluate(node=>node.previousElementSibling?.matches('.task-row.progress')),'The line is under the last current task');
  await row(migrate).waitFor({state:'detached'}); await page.getByRole('button',{name:'Dismiss notice'}).click();
  await shot('chain');
  await summary.click();
  assert.deepEqual(await line.locator('li').evaluateAll(nodes=>nodes.map(node=>node.lastElementChild.textContent)),['done','now','now','next']);
  await shot('chain-open');

  // The editor of a saved chain changes it only on Save; its line leaves with the last task.
  await selectTaskAction(page,staging,'Link tasks…');
  const saved = page.getByRole('dialog',{name:'Linked tasks'}); await shot('saved-steps');
  await saved.locator('.chain-task',{hasText:'Announce the release'}).dragTo(saved.locator('.chain-gap').first());
  assert.ok(await saved.getByRole('button',{name:'Save'}).isDisabled(),'A finished step cannot interrupt future launches');
  await page.keyboard.press('Escape');
  assert.deepEqual(call('snapshot',{view:'active'}).chains[0].steps.map(step=>step.length),[1,2,1]);
  await selectTaskAction(page,staging,'Link tasks…');
  await saved.waitFor();
  cli('done',String(staging));
  await saved.getByText(/This chain changed/).waitFor();
  assert.ok(await saved.getByRole('button',{name:'Unlink all'}).isDisabled());
  await page.keyboard.press('Escape');
  cli('done',String(client));
  await until(async()=>state(announce)==='in_progress','The last step starts');
  cli('done',String(announce)); await line.waitFor({state:'detached'});
  await until(async()=>!(await pins()).length,'Completed tasks are no longer pinned');
  passed = true;
} finally {
  if (!passed && app) await saveFailure(app, root).catch(()=>{});
  if (app) await closeApp(app).catch(()=>{});
  if (passed) await rm(root,{recursive:true,force:true}); else console.error('Artifacts: ' + root);
}
console.log('Task chains passed.');
