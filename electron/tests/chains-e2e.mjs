// Task chains in the running desktop: a step completed through the CLI keeps its last task listed until Start next opens the next one in Kitty, once.
// Then a chain linked, watched and completed in the window.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { saveFailure } from './diagnostics.mjs';
import { launchApp, skipUndo } from './launch.mjs';
import { closeApp } from './close-app.mjs';
import { setAutosave } from './autosave.mjs';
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
await writeFile(join(bin,'kitty'), '#!' + process.execPath + "\nconst args=process.argv.slice(2);require('node:fs').appendFileSync(process.env.TEST_KITTY_LOG,JSON.stringify(args)+'\\n');if(args.includes('launch')&&require('node:fs').existsSync(process.env.TEST_KITTY_LOG+'.refuse')){process.stderr.write('Error: launch failed\\n');process.exit(1);}if(args.includes('launch'))process.stdout.write('42\\n');if(args.includes('ls'))process.stdout.write('[]');\n",{mode:0o700});
await writeFile(join(bin,'pi'),'#!/bin/sh\n',{mode:0o700});
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env);
const cli = (...args) => execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify',...args],{env,encoding:'utf8'});
const until = async (check, text) => { for (let i=0;i<150;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };
const requests = async () => (await readFile(kittyLog,'utf8').catch(()=>'')).split('\n').filter(Boolean).map(line=>JSON.parse(line)).filter(args=>args.includes('launch'))
  .map(args=>JSON.parse(args.find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length)));
const launched = async () => (await requests()).map(request=>request.task_id);
const state = id => call('snapshot',{view:'active'}).notes.find(note=>note.id===id)?.state;
const launch = async () => {
  const app = await launchApp({ env });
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
  // Turning the switch on brings the options already set to later steps; picks then follow.
  await selectTaskAction(page,first,'Edit text…');
  const edit = page.getByRole('dialog',{name:`Task ${first}`,exact:true}), options = page.getByRole('dialog',{name:'Launch options for this task'});
  await edit.getByRole('button',{name:'Launch options',exact:true}).click();
  await options.getByRole('button',{name:/^Launch thinking:/}).click();
  await page.getByRole('button',{name:'low',exact:true}).click();
  await options.getByRole('checkbox',{name:'Also apply to later steps (4 tasks)'}).check();
  await options.getByRole('button',{name:/^Start command:/}).click();
  await page.getByRole('button',{name:'Prompt…',exact:true}).click();
  const prompt = '/review {title}\nCheck the tests too.', input = page.getByRole('textbox',{name:'Prompt',exact:true});
  await input.fill(prompt); await input.press('Control+Enter');
  await options.getByRole('button',{name:/^Start command: Prompt:/}).waitFor();
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
  await edit.waitFor({state:'detached'});
  // The page says where the task is in its chain, and leads to the next ones.
  await selectTaskAction(page,first,'Open task'); const place = page.locator('.page-chain'); await place.filter({hasText:'Step 1 of 3 · then Left, Right, No folder'}).waitFor(); await place.getByRole('button',{name:'Right',exact:true}).click();
  await place.filter({hasText:'Step 2 of 3 · then Last'}).waitFor(); await place.getByRole('button',{name:'Last',exact:true}).click(); await place.filter({hasText:'Step 3 of 3 · the last'}).waitFor();
  for (const back of [2,1,0]) { await page.keyboard.press('Escape'); await until(async()=>await page.locator('.review-page').count()===back,'Escape goes back'); }
  const stateFile = join(env.XDG_DATA_HOME,'pinote/electron/state.json');
  // Missing until the first save.
  await until(async()=>JSON.parse(await readFile(stateFile,'utf8').catch(()=>'{}')).taskLaunch?.[last]?.options.kittyStartCommand?.prompt===prompt,'Prompt reaches the last step');
  const savedLaunch = JSON.parse(await readFile(stateFile,'utf8')).taskLaunch;
  assert.equal(savedLaunch[first].options.launchThinking,'low');
  for (const id of [left,right,folderless,last]) assert.deepEqual(savedLaunch[id].options,{launchThinking:'low',kittyStartCommand:{prompt}});
  await app.evaluate(({BrowserWindow,dialog})=>{ globalThis.__dialogs=0; dialog.showOpenDialog=async()=>{globalThis.__dialogs++; return {canceled:true,filePaths:[]};}; BrowserWindow.getAllWindows()[0].hide(); });
  cli('done',String(first));
  await new Promise(r=>setTimeout(r,2500));
  assert.deepEqual(await launched(),[],'Completing a step starts nothing');
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].show());
  const finishedRow = id => page.locator(`.task-row.finished[data-id="${id}"]`);
  await finishedRow(first).waitFor();
  assert.equal(await page.locator(`.task-row[data-id="${left}"]`).count(),0,'Tasks that can start wait behind the button');
  // Right-click chooses options for every task the button starts, and for later steps on request; they are saved on start, and the other options stay.
  const startAll = page.getByRole('button',{name:'Start all 3 in Kitty: Left (work), Right (work), No folder'}), shared = page.getByRole('dialog',{name:'Launch options for these 3 tasks'});
  const thinking = async () => { const { taskLaunch } = JSON.parse(await readFile(stateFile,'utf8')); return [left,right,folderless,last].map(id=>taskLaunch[id].options.launchThinking); };
  const pick = async level => { await shared.getByRole('button',{name:/^Launch thinking:/}).click(); await page.getByRole('button',{name:level,exact:true}).click(); };
  const find = page.getByRole('textbox',{name:'Find in tasks',exact:true});
  await page.keyboard.press('Control+f'); await find.fill('Right');
  await selectTaskAction(page,right,/^Launch options…/);
  await options.getByRole('button',{name:/^Launch thinking:/}).click(); await page.getByRole('button',{name:'off',exact:true}).click();
  await page.keyboard.press('Escape'); await find.press('Escape');
  await startAll.click({button:'right'});
  await shared.getByRole('button',{name:/^Launch thinking: Differs between tasks/}).waitFor();
  await pick('medium'); await shared.getByRole('button',{name:/^Launch thinking: medium/}).waitFor();
  await page.keyboard.press('Escape');
  await shared.waitFor({state:'detached'});
  await startAll.click({button:'right'});
  await shared.getByRole('button',{name:/^Launch thinking: Differs between tasks/}).waitFor();
  assert.ok(await shared.getByRole('button',{name:'Save without starting',exact:true}).isVisible());
  assert.deepEqual(await launched(),[],'Choosing options starts nothing');
  const later = shared.getByRole('checkbox',{name:'Also apply to later steps (1 task)'});
  await later.check(); await pick('medium'); await later.uncheck(); await later.check(); await pick('high');
  await shared.getByRole('button',{name:'Start in Kitty',exact:true}).click(); await shared.waitFor({state:'detached'});
  await until(async()=>(await launched()).length===2,'Both tasks with a folder start');
  await until(async()=>(await thinking()).join()==='high,high,high,high','The pick reaches the tasks that start and later steps');
  assert.deepEqual(JSON.parse(await readFile(stateFile,'utf8')).taskLaunch[right].options.kittyStartCommand,{prompt});
  assert.deepEqual(await launched(),[left,right]);
  for (const request of await requests()) assert.deepEqual([request.startCommand,request.ownStartCommand,request.prompt],[{prompt},true,undefined]);
  assert.deepEqual([state(left),state(right)],['in_progress','in_progress']);
  // The task without a folder is reported, not started, and opens no folder picker.
  await until(async()=>await page.locator('#notice > span').textContent()==='“No folder” was not started: Its tag has no folder. Start it from its row.','Only the failed start is reported');
  assert.equal(state(folderless),'active'); await page.locator(`.task-row[data-id="${folderless}"]`).waitFor(); await finishedRow(first).waitFor({state:'detached'});
  const logs = join(env.XDG_STATE_HOME,'pinote/electron'), log = await readFile(join(logs,(await readdir(logs))[0],'app.log'),'utf8');
  assert.match(log,/Startup task list discarded: data changed\n/);
  assert.match(log,new RegExp('Chained task #' + folderless + ' was not started\\. Cause: Its tag has no folder\n'));
  assert.equal(await app.evaluate(()=>globalThis.__dialogs),0);
  // The last step becomes ready while Pinote is closed, and waits for Start next after the next launch.
  await closeApp(app); app = undefined;
  for (const id of [left,right,folderless]) cli('done',String(id));
  assert.equal(state(last),'active');
  // It starts with its own launch options, following those of its tag, then the global ones, where it sets none. Pi Child options saved by older versions are dropped.
  const old = add('Old options','work'), childOnly = add('Old child options','work');
  const created = id => call('snapshot',{view:'active'}).notes.find(note=>note.id===id).created_at;
  await writeFile(stateFile,JSON.stringify({ ...JSON.parse(await readFile(stateFile,'utf8')), launchModel:'example/global', launchThinking:'low', tagLaunch:{ work:{ launchModel:'example/tag', launchThinking:'max' } }, childModel:'example/child', childThinking:'high', kittyLaunchOptions:false,
    clearedLaunch:{ launchModel:'example/cleared', childThinking:'low' },
    edits:{ [left]:{ text:'Left draft', revision:'old', pendingLaunch:{ launchThinking:'low', childModel:'example/child' } } },
    taskLaunch:{ [last]:{ created:created(last), options:{ launchThinking:'high', childModel:null } }, [childOnly]:{ created:created(childOnly), options:{ childThinking:'low' } },
      [old]:{ created:created(old), options:{ launchThinking:'off', childModel:'example/child' } } } }));
  ({ app, page } = await launch());
  await page.getByRole('button',{name:'Start next in Kitty: Last'}).waitFor();
  await new Promise(r=>setTimeout(r,2500));
  assert.deepEqual([state(last),(await launched()).length],['active',2],'A restart starts nothing');
  await page.getByRole('button',{name:'Start next in Kitty: Last'}).click();
  await until(async()=>(await launched()).length===3,'The last step starts');
  assert.equal(state(last),'in_progress');
  assert.deepEqual(await launched(),[left,right,last],'Each task starts once');
  const latest = async () => (await readFile(kittyLog,'utf8')).split('\n').filter(Boolean).map(line=>JSON.parse(line)).filter(args=>args.includes('launch')).at(-1);
  assert.deepEqual((await latest()).slice(-4),[':--model',':example/tag',':--thinking',':high']);
  // Focus moves last, so a notice would already be there.
  await until(()=>page.locator(`.task-row[data-id="${last}"]`).evaluate(node=>node.contains(document.activeElement)),'Focus moves to the started task');
  assert.ok(await page.locator('#notice').isHidden(),'A successful start shows no notice');
  await selectTaskAction(page,old,'Start in Kitty…');
  await until(async()=>(await launched()).at(-1)===old,'Start in Kitty works with old saved options');
  assert.deepEqual((await latest()).slice(-4),[':--model',':example/tag',':--thinking',':off']);
  await until(async()=>!/child(Model|Thinking)/.test(await readFile(stateFile,'utf8')),'Old Pi Child options are dropped');
  const kept = JSON.parse(await readFile(stateFile,'utf8'));
  assert.deepEqual([kept.launchModel,kept.launchThinking,kept.clearedLaunch,kept.edits[left].pendingLaunch],['example/global','low',{launchModel:'example/cleared'},{launchThinking:'low'}]);
  assert.deepEqual(Object.fromEntries(Object.entries(kept.taskLaunch).map(([id,entry])=>[id,entry.options])),{[last]:{launchThinking:'high'},[old]:{launchThinking:'off'}});
  for (const id of [last,old,childOnly]) cli('done',String(id));
  // A step Kitty does not confirm locks Pinote, with the name of its task.
  const before = add('Before',null), refused = add('# Refused','work'); call('save_chain',{steps:[[before],[refused]]}); await writeFile(kittyLog + '.refuse',''); cli('done',String(before));
  await page.getByRole('button',{name:'Start next in Kitty: Refused (work)'}).click();
  await page.locator('#notice').getByText(`#${refused} “Refused” in work may not have started. Kitty did not confirm its tab: launch failed. Look for the tab before you start it again.`,{exact:true}).waitFor();
  assert.equal(await page.locator('#notice > span').count(),1); assert.equal(state(refused),'in_progress'); await rm(kittyLog + '.refuse');
  await page.getByRole('button',{name:'Go to Kitty tab',exact:true}).waitFor(); await page.getByRole('button',{name:'I checked, unlock Pinote',exact:true}).click(); await page.locator('#draft[aria-readonly="false"]').waitFor();
  cli('done',String(refused));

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
  assert.equal(await summary.getAttribute('aria-label'),'0 of 4 done · next: Deploy to staging (work), Update the API client (work)');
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

  // Completing the step keeps its row, first with Undo, then with its actions, beside the start of the next step.
  const both = page.getByRole('button',{name:'Start both in Kitty: Deploy to staging (work), Update the API client (work)'}), actions = row(migrate).getByRole('button',{name:'Actions for task ' + migrate});
  await row(migrate).locator('[data-row-element="start"]').click(); await row(migrate).locator('[data-row-element="done"]').click();
  await both.waitFor(); await shot('undo');
  assert.deepEqual(await keptRows(),[migrate],'The completed task of a pinned chain stays at the top');
  await row(migrate).getByRole('button',{name:/^Undo/}).focus();
  await skipUndo(page); await actions.waitFor(); await shot('ready');
  assert.ok(await actions.evaluate(node=>node===document.activeElement),'Focus never moves to the start of the next step');
  assert.deepEqual(await keptRows(),[migrate]);
  await row(migrate).getByRole('button',{name:/Unpin from top/}).click(); assert.deepEqual(await keptRows(),[]);
  await actions.click(); await row(migrate).getByRole('button',{name:'Pin to top'}).click();
  assert.deepEqual(await keptRows(),[migrate],'A waiting chain can be pinned again');
  // Opening and closing the chain moves nothing under the pointer, so a double-click never starts the next step.
  assert.equal(await both.textContent(),'×2');
  for (const width of [480,320]) {
    await app.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows()[0].setSize(width,520),width); await page.waitForFunction(width=>innerWidth===width,width);
    const boxes = async () => [await both.boundingBox(),await summary.boundingBox()].map(({x,width})=>({x,width})), closed = await boxes();
    await summary.click(); await line.locator('ul').waitFor(); assert.deepEqual(await boxes(),closed,`The line stays the same at ${width} px`); await summary.click();
  }
  await summary.click();
  assert.deepEqual(await line.locator('li').evaluateAll(nodes=>nodes.map(node=>node.lastElementChild.textContent)),['done','next','next','waiting']);
  await shot('ready-open'); await summary.click();
  await actions.click(); await shot('ready-actions'); await row(migrate).getByRole('button',{name:'Undo completion'}).click();
  await until(async()=>state(migrate)==='in_progress','Undo returns the task to in progress'); await both.waitFor({state:'detached'});
  assert.deepEqual([state(staging),state(client)],['active','active']);
  // A search that hides the completed task lets its Undo row go; it is back once the search ends.
  await row(migrate).locator('[data-row-element="done"]').click(); await both.waitFor();
  await page.keyboard.press('Control+f'); await page.keyboard.type('announce'); await row(announce).waitFor();
  await skipUndo(page); await row(migrate).waitFor({state:'detached'}); await page.keyboard.press('Escape');
  await actions.click(); await row(migrate).getByRole('button',{name:'Undo completion'}).click();
  await until(async()=>state(migrate)==='in_progress','Undo works after the search');
  await row(migrate).locator('[data-row-element="done"]').click(); await both.click();
  // Undo keeps its time after the start.
  await row(migrate).getByRole('button',{name:/^Undo/}).waitFor();
  await until(async()=>await row(staging).locator('[data-row-element="done"]').count()===1 && await row(client).locator('[data-row-element="done"]').count()===1,'Both tasks of the next step are in progress');
  assert.deepEqual([state(staging),state(client),state(announce)],['in_progress','in_progress','active']);
  await until(async()=>await summary.getAttribute('aria-label')==='1 of 4 done · next, after both: Announce the release (work)','The chain line follows');
  assert.equal(await row(announce).count(),0);
  assert.equal(await page.locator('#kept > .task-row.progress').count(),2,'The next step stays pinned');
  assert.ok(await line.evaluate(node=>node.previousElementSibling?.matches('.task-row.progress')),'The line is under the last current task');
  await skipUndo(page); await row(migrate).waitFor({state:'detached'}); assert.ok(await page.locator('#notice').isHidden(),'A successful start shows no notice');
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
  await page.getByRole('button',{name:'Start next in Kitty: Announce the release'}).click();
  await until(async()=>state(announce)==='in_progress','The last step starts');
  cli('done',String(announce)); await line.waitFor({state:'detached'});
  await until(async()=>!(await pins()).length,'Completed tasks are no longer pinned');
  // The judge can make a step ready while the one before waits for the user. The line then offers that step, and the one after it once it runs.
  const reviewed = add('Reviewed','work'), ahead = add('Early','work'), final = add('Final','work'); call('save_chain',{steps:[[reviewed],[ahead],[final]]}); cli('start',String(reviewed));
  await row(reviewed).and(page.locator('.progress')).waitFor(); assert.equal(await row(ahead).count(),0);
  const db = new DatabaseSync(join(env.XDG_DATA_HOME,'pinote/notes.db')); db.prepare("UPDATE chain_tasks SET status='ready' WHERE note_id=?").run(ahead); db.close();
  await page.getByRole('button',{name:'Start next in Kitty: Early (work)'}).waitFor(); await shot('before-review'); await page.getByRole('button',{name:'Start next in Kitty: Early (work)'}).click();
  await until(async()=>state(ahead)==='in_progress' && await summary.getAttribute('aria-label')==='0 of 3 done · next: Final (work)','The line goes on with the step after it');
  assert.equal(state(reviewed),'in_progress'); await summary.click(); assert.deepEqual(await line.locator('li').evaluateAll(nodes=>nodes.map(node=>node.lastElementChild.textContent)),['now','now','next']); await shot('before-review-started');
  for (const id of [reviewed,ahead,final]) cli('done',String(id)); await line.waitFor({state:'detached'});
  // A task-only pick must not erase the earlier, unsaved choice for later tasks.
  await setAutosave(page,false);
  const source = add('Source','work'), moved = add('Moved','work'), replaced = add('Replaced','work'), keptTask = add('Kept','work');
  const { chain } = call('save_chain',{steps:[[source],[moved,replaced,keptTask]]});
  await page.locator(`.chain-line[data-chain="${chain}"]`).waitFor();
  await selectTaskAction(page,source,'Edit text…');
  await page.getByRole('dialog',{name:`Task ${source}`}).getByRole('button',{name:'Launch options'}).click();
  const deferred = page.getByRole('dialog',{name:'Launch options for this task'});
  const propagate = deferred.getByRole('checkbox',{name:/later steps/});
  for (const [checked,level] of [[true,'low'],[false,'high']]) {
    await propagate.setChecked(checked);
    await deferred.getByRole('button',{name:/^Launch thinking:/}).click();
    await page.getByRole('button',{name:level,exact:true}).click();
  }
  await propagate.check(); // Keeps the unsaved pick for later tasks.
  await page.keyboard.press('Escape');
  await closeApp(app); app = undefined;
  const load = async () => JSON.parse(await readFile(stateFile,'utf8')), pending = await load();
  assert.equal(pending.taskLaunch?.[keptTask],undefined,'A draft does not change later tasks yet');
  // One task moves to the same step; another ID no longer identifies the original task.
  call('save_chain',{chain,steps:[[source,moved],[replaced,keptTask]]});
  pending.edits[source].pendingLaunchTargets.launchThinking.tasks[replaced] = 'old';
  // A choice made after the switch copied an option, before the draft was saved, stays.
  const keptCreated = pending.edits[source].pendingLaunchTargets.launchThinking.tasks[keptTask];
  pending.edits[source].pendingLaunchTargets.launchModel = { tasks:{ [keptTask]:keptCreated }, value:'example/copied', fill:true };
  pending.taskLaunch = { ...pending.taskLaunch, [keptTask]:{ created:keptCreated, options:{ launchModel:'example/own' } } };
  pending.edits[keptTask] = { text:'Draft', revision:'old', pendingLaunch:{ launchModel:'example/own', kittyStartCommand:'test' } };
  await writeFile(stateFile,JSON.stringify(pending));
  ({app,page} = await launch());
  await selectTaskAction(page,source,'Edit text…');
  await page.getByRole('button',{name:'Retry saving changes (Ctrl+S)'}).click();
  await until(async()=>!(await load()).edits[source],'The recovered edit saves');
  const applied = (await load()).taskLaunch;
  assert.deepEqual([source,keptTask,moved,replaced].map(id=>applied[id]?.options.launchThinking),['high','low',undefined,undefined]);
  assert.equal(applied[keptTask].options.launchModel,'example/own');
  assert.deepEqual((await load()).edits[keptTask].pendingLaunch,
    { launchModel:'example/own', kittyStartCommand:'test', launchThinking:'low' },'Reopening the draft keeps the propagated level and its own command');
  // The switch alone fills in what a later task has not chosen itself.
  await page.keyboard.press('Escape');
  await selectTaskAction(page,source,'Launch options… · Launch thinking: high');
  await page.getByRole('dialog',{name:'Launch options for this task'}).getByRole('checkbox',{name:/later steps/}).check();
  await until(async()=>(await load()).taskLaunch[replaced]?.options.launchThinking==='high','The switch applies the options already set');
  const filled = (await load()).taskLaunch;
  assert.deepEqual([keptTask,moved].map(id=>filled[id]?.options.launchThinking),['low',undefined]);
  passed = true;
} finally {
  if (!passed && app) await saveFailure(app, root).catch(()=>{});
  if (app) await closeApp(app).catch(()=>{});
  if (passed) await rm(root,{recursive:true,force:true}); else console.error('Artifacts: ' + root);
}
console.log('Task chains passed.');
