// Watchers settings in the running desktop: declared parameters, event selection and a real worktree cleanup.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { saveFailure } from './diagnostics.mjs';
import { launchApp } from './launch.mjs';
import { closeApp } from './close-app.mjs';
import { piSection, setAutosave, settingsSaved } from './autosave.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-watchers-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_LISTEN_ON','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name], {recursive:true,mode:0o700});
// Keep automatic content fits from undoing the settings viewport sizes.
const dataDir = join(env.XDG_DATA_HOME,'pinote/electron');
await mkdir(dataDir,{recursive:true});
await writeFile(join(dataDir,'window.json'),JSON.stringify({width:760,height:640}));
const settingsFile = join(env.PI_CODING_AGENT_DIR,'pi-note.json');
const saved = async () => JSON.parse(await readFile(settingsFile,'utf8'));
const note = (...args) => JSON.parse(execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify',...args],{env,encoding:'utf8'}));
const git = (...args) => execFileSync('git',args,{env,stdio:'pipe'});
const until = async (check, text, timeout = 15_000) => {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= deadline) assert.fail(text);
    await new Promise(r=>setTimeout(r,100));
  }
};
// FieldAutomation backs off for 30s after a failed poll. Allow one retry plus the usual delivery time.
const untilWatcher = (check, text) => until(check, text, 45_000);

await writeFile(settingsFile, JSON.stringify({ handoffPrompt:'Keep me', forgejoInstances:[{url:'https://forgejo.example',tokenEnv:'FORGEJO_TOKEN'}], footer:{fields:[{name:'Deploy'}]} }));
const repo = join(root,'repo'), worktrees = join(root,'worktrees'), worktree = join(worktrees,'task'), dirty = join(worktrees,'dirty');
await mkdir(worktrees); git('init','-q',repo);
git('-C',repo,'-c','user.name=t','-c','user.email=t@example.invalid','commit','-q','--allow-empty','-m','first');
git('-C',repo,'worktree','add','-q','-b','task',worktree); git('-C',repo,'worktree','add','-q','-b','dirty',dirty);
await writeFile(join(dirty,'unsaved.txt'),'keep');
const custom = join(root,'deploy-status.mjs'), calls = join(root,'calls.jsonl');
await writeFile(custom, `#!${process.execPath}\nimport fs from 'node:fs';fs.appendFileSync(${JSON.stringify(calls)},fs.readFileSync(0,'utf8')+'\\n');console.log('{}');\n`);
await chmod(custom,0o755);
await writeFile(join(root,'deploy-status.params.json'), JSON.stringify({ name:'Deploy status', fieldEvents:['changed'], params:[
  {key:'environment',label:'Environment',type:'select',options:['staging','production'],required:true},
  {key:'timeout',label:'Timeout seconds',type:'number',default:30}, {key:'recovery',label:'Notify on recovery',type:'boolean',default:true}] }));
const withField = (text, fields) => { const task = note('add','--json','--',text); return note('agent','update',String(task.id),'--expected-updated-at',task.updated_at,'--set-json',JSON.stringify(fields)); };
const earlier = join(worktrees,'earlier');
git('-C',repo,'worktree','add','-q','--detach',earlier);
const before = withField('Completed before the watcher was enabled',{Worktrees:earlier});
note('agent','done',String(before.id),'--expected-updated-at',before.updated_at);

// The scheduler first reads the current tail, then polls task-events --after that cursor.
// Only instrument the desktop's CLI calls, not the test's own task updates.
const watcherNote = join(root,'watcher-note');
await writeFile(watcherNote, `#!/bin/sh
if [ "$2" = task-events ] && [ "$3" = --after ]; then : > "$0.ready"; fi
exec "$REAL_NOTE" "$@"
`, {mode:0o700});
let app, passed = false; const errors = [];
try {
  app = await launchApp({ env:{...env,REAL_NOTE:env.PINOTE_NOTE_COMMAND,PINOTE_NOTE_COMMAND:watcherNote} });
  const page = await app.firstWindow();
  page.on('pageerror',e=>errors.push(String(e)));
  await page.locator('#draft-host').waitFor();
  // The native dialogs are supplied directly.
  await app.evaluate(({ipcMain,dialog},script)=>{
    globalThis.__confirmations=[]; globalThis.__script=script;
    dialog.showMessageBox=async(_window,options)=>{globalThis.__confirmations.push(options.detail); return {response:1,checkboxChecked:false};};
    dialog.showOpenDialog=async(_window,options)=>({canceled:false,filePaths:[options.properties.includes('openFile')?globalThis.__script:globalThis.__folder]});
  },custom);
  await app.evaluate((_electron,folder)=>{globalThis.__folder=folder;},worktrees);
  // Watchers keeps its Save button; the Kitty and Fields checks use theirs, shown with Autosave off.
  await setAutosave(page,false);
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Watchers',exact:true}).click();
  const dialog = page.locator('#settings-pane-watchers'), list = dialog.getByRole('group',{name:'Watchers',exact:true});
  const save = dialog.getByRole('button',{name:'Save watcher settings…',exact:true}), status = dialog.getByRole('status');
  const saveAll = async () => { await save.click(); await settingsSaved(page,'Watchers'); assert.equal(await status.textContent(),'No unsaved changes.'); };
  const resize = async width => {
    await app.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows()[0].setSize(width,640),width);
    await page.waitForFunction(width=>innerWidth===width && innerHeight===640,width);
  };
  const capture = async name => {
    const box = await save.boundingBox(), height = await page.evaluate(()=>innerHeight);
    assert.ok(box.y>=0 && box.y+box.height<=height,'Save stays visible while the editor scrolls');
    await page.screenshot({path:join(root,`${name}.png`)});
  };
  await resize(760);
  for (const [name,requirement] of [[/^GitHub PR:/,/gh.*signed in/],[/^Forgejo PR:/,/at least one configured Forgejo instance/]]) {
    await list.getByRole('button',{name}).click();
    assert.ok(await dialog.getByText(requirement).isVisible());
    assert.deepEqual(await dialog.locator('.watcher-editor .settings-heading').allTextContents(),['Options','Runs on','Limits']);
    assert.ok(await dialog.getByRole('region',{name:'Options'}).getByText('Check interval (seconds)',{exact:true}).isVisible());
  }
  await list.getByRole('button',{name:/^Worktree cleanup: disabled$/}).click();
  assert.deepEqual(await list.getByRole('button').evaluateAll(nodes=>nodes.map(node=>node.textContent)),['Worktree cleanup','Forgejo PR','GitHub PR','Run command']);
  assert.equal(await save.isDisabled(),true,'Nothing to save before a change');

  // Bundled task-event watcher: declared defaults, a directory parameter and the trust confirmation.
  const events = dialog.getByRole('group',{name:'Task events',exact:true});
  assert.deepEqual(await events.getByRole('checkbox').evaluateAll(nodes=>nodes.filter(node=>node.checked).map(node=>node.parentElement.textContent)),['completed']);
  assert.equal(await dialog.locator('.watcher-chip').textContent(),'Worktrees');
  const directory = dialog.getByRole('textbox',{name:'Worktrees directory *',exact:true});
  assert.equal(await directory.inputValue(),'/tmp');
  await dialog.getByRole('button',{name:'Choose Worktrees directory',exact:true}).click();
  await until(async()=>await directory.inputValue()===worktrees,'The chosen directory is shown');
  await dialog.getByRole('checkbox',{name:'Enabled while Pinote is open',exact:true}).check();
  await status.getByText('Unsaved changes. Saving asks for confirmation.',{exact:true}).waitFor();
  await capture('watchers-cleanup-760');
  await saveAll();
  const cleanup = (await saved()).fieldWatchers.find(entry=>entry.path.endsWith('cleanup-worktree.mjs'));
  assert.deepEqual(cleanup,{path:cleanup.path,enabled:true,params:{dir:worktrees}},'Only settings that differ from the script defaults are written');
  assert.ok((await saved()).fieldWatchers.every(entry=>entry.path===cleanup.path || Object.keys(entry).join()==='path,enabled'),'Untouched entries stay readable by earlier versions');
  assert.match((await app.evaluate(()=>globalThis.__confirmations)).at(-1),/trusted code, not sandboxed[\s\S]*cleanup-worktree\.mjs/);
  assert.equal((await saved()).handoffPrompt,'Keep me','Unrelated settings are preserved');

  // Completing tasks as Pi does removes only the clean recorded worktree; the earlier completion is not replayed.
  await untilWatcher(()=>existsSync(watcherNote+'.ready'),'The cleanup watcher must establish its task event cursor');
  const finishOrdinary = path => {
    const task = withField('Clean up',{Worktrees:path});
    note('agent','done',String(task.id),'--expected-updated-at',task.updated_at);
  };
  finishOrdinary(dirty); finishOrdinary(worktree);
  await untilWatcher(()=>!existsSync(worktree),'Completing the task must remove its clean worktree');
  assert.ok(existsSync(earlier),'A completion from before the watcher was enabled must not remove its worktree');
  assert.ok(existsSync(join(dirty,'unsaved.txt')),'A changed worktree is kept');
  assert.match(git('-C',repo,'branch','--list','task').toString(),/task/,'The branch is kept');

  // A worker's report is not a completion. Only accepting it through Electron releases the worktree.
  const delegated = join(worktrees,'delegated');
  git('-C',repo,'worktree','add','-q','--detach',delegated);
  const {id} = withField('Review before cleanup',{Worktrees:delegated});
  const current = () => note('agent','get',String(id));
  const human = async (action,message) => {
    const response = await page.evaluate(params=>window.pinote.agent_action(params),
      {id,revision:current().updated_at,action,...(message ? {message} : {})});
    assert.equal(response.ok,true,response.error?.message);
  };
  const report = message => {
    note('agent','work',String(id),'--expected-updated-at',current().updated_at);
    note('agent','complete',String(id),'--expected-updated-at',current().updated_at,'--message',message);
    const task = current();
    assert.equal(task.state,'in_progress','Reporting completion leaves the task in progress');
    assert.equal(task.agent_status,'complete');
  };
  const completions = () => note('events','--after','0').events.filter(event=>event.task_id===id);
  const archiveEvents = () => note('task-events','--after','0').events.filter(event=>event.taskId===id && ['completed','removed'].includes(event.event));
  const stillOpen = async stage => {
    // Wait for the same watcher to process a later completion before checking for premature cleanup.
    const barrier = join(worktrees,stage);
    git('-C',repo,'worktree','add','-q','--detach',barrier);
    finishOrdinary(barrier);
    await untilWatcher(()=>!existsSync(barrier),`Watcher must process the ordinary completion after ${stage}`);
    assert.ok(existsSync(join(delegated,'.git')),`The delegated worktree must survive ${stage}`);
    assert.deepEqual(completions(),[]);
    assert.deepEqual(archiveEvents(),[]);
  };
  await human('assign');
  report('Ready for review');
  assert.throws(()=>execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','agent','done',String(id),'--expected-updated-at',current().updated_at],{env,stdio:'pipe'}),
    error=>error.status===1,'The worker cannot bypass review with done');
  await stillOpen('report');
  await human('changes','Add a regression test');
  assert.equal(current().agent_status,'assigned','Requesting changes returns the task to the queue');
  await stillOpen('changes');
  report('Regression test added');
  await stillOpen('revised-report');
  await human('accept');
  await untilWatcher(()=>!existsSync(delegated),'Human acceptance must clean up the delegated worktree');
  assert.equal(current().state,'done');
  const completed = completions();
  assert.equal(completed.length,1);
  assert.deepEqual(archiveEvents(),[{id:completed[0].id,taskId:id,event:'completed',fields:{Worktrees:delegated}}]);

  // Custom script: a required parameter blocks enabling; fields are suggested from the configured footer fields.
  await dialog.getByRole('button',{name:'Add watcher script…',exact:true}).click();
  await dialog.getByRole('heading',{name:'Deploy status',exact:true}).waitFor();
  const enabled = dialog.getByRole('checkbox',{name:'Enabled while Pinote is open',exact:true});
  assert.equal(await dialog.locator('.watcher-problem').textContent(),'Needs parameter: Environment');
  assert.equal(await enabled.isDisabled(),true);
  await dialog.getByRole('combobox',{name:'Environment *',exact:true}).selectOption('production');
  assert.equal(await dialog.locator('.watcher-problem').isHidden(),true);
  await enabled.check();
  await dialog.getByRole('spinbutton',{name:'Timeout seconds',exact:true}).fill('45');
  await dialog.getByRole('group',{name:'Task events',exact:true}).getByRole('checkbox',{name:'completed',exact:true}).check();
  // Startup, the time limit and the cooldown; enabling a startup watcher does not run it until the next start.
  await dialog.getByRole('group',{name:'App events',exact:true}).getByRole('checkbox',{name:'startup',exact:true}).check();
  const timeLimit = dialog.getByRole('spinbutton',{name:'Time limit (seconds)',exact:true}), cooldown = dialog.getByRole('spinbutton',{name:'Cooldown (seconds)',exact:true});
  assert.deepEqual([await timeLimit.inputValue(),await cooldown.inputValue()],['30','0'],'Defaults: 30-second time limit, no cooldown');
  await timeLimit.fill('0');
  assert.equal(await dialog.locator('.watcher-problem').textContent(),'Time limit must be a whole number of seconds from 1 to 600');
  await timeLimit.fill('45'); await cooldown.fill('2');
  assert.equal(await dialog.locator('.watcher-problem').isHidden(),true);
  const addField = dialog.getByRole('combobox',{name:'Add field',exact:true});
  assert.ok((await dialog.locator('#watcher-field-names option').evaluateAll(nodes=>nodes.map(node=>node.value))).includes('Deploy'),'Configured fields are suggested');
  await addField.fill('Deploy'); await addField.press('Enter');
  assert.equal(await dialog.locator('.watcher-chip').textContent(),'Deploy');
  await capture('watchers-custom-760');
  await saveAll();
  assert.deepEqual((await saved()).fieldWatchers.find(entry=>entry.path===custom),
    {path:custom,enabled:true,taskEvents:['completed'],fields:['Deploy'],appEvents:['startup'],timeoutSeconds:45,cooldownSeconds:2,params:{environment:'production',timeout:45}});
  const task = withField('Deploy',{Deploy:'1',Other:'x'});
  const changed = note('agent','update',String(task.id),'--expected-updated-at',task.updated_at,'--set-json',JSON.stringify({Deploy:'2',Other:'y'}));
  const received = async () => existsSync(calls) ? (await readFile(calls,'utf8')).trim().split('\n').map(line=>JSON.parse(line)) : [];
  // Field checks describe the current value: completing first would withdraw the pending one.
  await untilWatcher(async()=>(await received()).length>=1,'The custom script must receive the field change');
  note('agent','done',String(changed.id),'--expected-updated-at',changed.updated_at);
  await untilWatcher(async()=>(await received()).length>=2,'The custom script must receive the completion');
  const params = {environment:'production',timeout:45,recovery:true};
  assert.deepEqual((await received()).map(({eventId,previousValue,...rest})=>rest),[
    {version:1,taskId:task.id,field:'Deploy',event:'changed',value:'2',params},
    {version:1,scope:'task',event:'completed',taskId:task.id,fields:{Deploy:'2',Other:'y'},params}]);

  // Forgejo instances stay in the shared forgejoInstances key the script reads.
  await list.getByRole('button',{name:/^Forgejo PR:/}).click();
  assert.equal(await dialog.getByRole('textbox',{name:'Base URL 1',exact:true}).inputValue(),'https://forgejo.example');
  await dialog.getByRole('button',{name:'Add Instances row',exact:true}).click();
  await dialog.getByRole('textbox',{name:'Base URL 2',exact:true}).fill('http://127.0.0.1:3000');
  await dialog.getByRole('button',{name:'Add Instances row',exact:true}).click();
  await capture('watchers-forgejo-760');
  await saveAll();
  assert.deepEqual((await saved()).forgejoInstances,[{url:'https://forgejo.example',tokenEnv:'FORGEJO_TOKEN'},{url:'http://127.0.0.1:3000'}],'A blank row is not saved');
  assert.match((await app.evaluate(()=>globalThis.__confirmations)).at(-1),/forgejoInstances: \{"url":"https:\/\/forgejo\.example","tokenEnv":"FORGEJO_TOKEN"\}\nforgejoInstances: \{"url":"http:\/\/127\.0\.0\.1:3000"\}/,'The confirmation names where each token variable is sent');

  // Removing a custom watcher keeps its file; narrow windows stay usable.
  await list.getByRole('button',{name:/^Deploy status:/}).click();
  for (const width of [420,280]) {
    await resize(width);
    assert.equal(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth),true,`No horizontal overflow at ${width}px`);
    await capture(`watchers-custom-${width}`);
  }
  await dialog.getByRole('button',{name:'Remove watcher',exact:true}).click();
  await saveAll();
  assert.equal((await saved()).fieldWatchers.some(entry=>entry.path===custom),false);
  assert.ok(existsSync(custom));
  // A save refused because Pi changed the file meanwhile says so, although the draft is still unsaved.
  await list.getByRole('button',{name:/^GitHub PR:/}).click();
  await dialog.getByRole('group',{name:'Field events',exact:true}).getByRole('checkbox',{name:'removed',exact:true}).uncheck();
  await writeFile(settingsFile,`${await readFile(settingsFile,'utf8')}\n`);
  await save.click();
  await status.getByText('Not saved: pi-note.json changed elsewhere.',{exact:true}).waitFor();

  // Kitty: Pi's one-task-per-tab and completion keys, saved without touching the rest of the shared file.
  await page.keyboard.press('Escape'); await page.getByRole('dialog',{name:'Discard changes?',exact:true}).getByRole('button',{name:'Discard changes',exact:true}).click(); await dialog.waitFor({state:'detached'});
  const kitty = page.locator('#settings-pane-kitty'), oneTask = kitty.getByRole('checkbox',{name:'One task per tab',exact:true});
  const choice = (name) => kitty.getByRole('radio',{name,exact:true}), autostart = kitty.getByRole('combobox',{name:'When',exact:true});
  const kittyTab = page.getByRole('tab',{name:'Pi',exact:true});
  const invoke = kitty.getByRole('checkbox',{name:'Last-line command',exact:true}), prefix = kitty.getByRole('textbox',{name:'Command prefix',exact:true});
  const kittySave = kitty.getByRole('button',{name:'Save Pi settings',exact:true});
  const openKitty = async () => { await page.getByRole('button',{name:'Settings',exact:true}).click(); await piSection(page,'Sessions'); await until(async()=>!await oneTask.isDisabled(),'Kitty settings must load'); };
  const shared = await saved();
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await kittyTab.click(); await piSection(page,'Sessions'); await until(async()=>!await oneTask.isDisabled(),'Kitty settings must load');
  assert.equal(await oneTask.isChecked(),false,'Off by default');
  assert.equal(await choice('Close Pi').isChecked(),true,'Completion closes Pi by default');
  assert.equal(await choice('Append only').isChecked(),true,'Task context is append-only by default');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'Autostart','Arrow keys move between the section tabs');
  assert.equal(await oneTask.count(),0,'Only the chosen section shows');
  assert.equal(await autostart.inputValue(),'text-ends-with','A task ending with ? autostarts by default');
  const endings = kitty.getByRole('textbox',{name:'Endings',exact:true});
  assert.equal(await endings.inputValue(),'?');
  const autoPrompt = kitty.getByRole('textbox',{name:'Prompt',exact:true});
  const sendPrompt = kitty.getByRole('checkbox',{name:'Send a prompt',exact:true});
  assert.equal(await sendPrompt.isChecked(),true,'Autostart without a prompt is opt-in');
  assert.equal(await autoPrompt.inputValue(),'?');
  await autoPrompt.fill('\u202e'); await sendPrompt.uncheck(); assert.equal(await autoPrompt.count(),0,'Off hides the prompt');
  await sendPrompt.check(); assert.equal(await autoPrompt.inputValue(),'?','Hiding an invalid prompt restores the saved value');
  await autoPrompt.fill('Check scope\nthen wait'); await sendPrompt.uncheck(); await page.locator('#settings-tab-kitty.unsaved').waitFor();
  await piSection(page,'Sessions'); await choice('Latest only').check(); await piSection(page,'Autostart');
  assert.deepEqual([await invoke.isChecked(),await prefix.inputValue()],[false,'/'],'Command autostart is opt-in');
  const priority = kitty.getByRole('group',{name:'Start priority',exact:true}), priorityOrder = () => priority.locator('[data-element]').evaluateAll(rows=>rows.map(row=>row.dataset.element));
  assert.deepEqual(await priorityOrder(),['start-command','last-line-command','autostart'],'The Start command wins by default');
  const lastLine = priority.getByRole('button',{name:'Reorder Last-line command',exact:true});
  await lastLine.focus(); await page.keyboard.press('ArrowUp');
  assert.deepEqual(await priorityOrder(),['last-line-command','start-command','autostart']);
  assert.equal(await lastLine.evaluate(node=>node===document.activeElement),true,'The moved item keeps the focus');
  await invoke.check(); await prefix.fill('/ ');
  await kitty.getByText('Not saved: the command prefix needs',{exact:false}).waitFor();
  assert.equal(await kittySave.isDisabled(),true);
  await prefix.fill('::');
  await piSection(page,'Sessions'); await oneTask.check(); await choice('Close Pi and its pane').check(); await piSection(page,'Autostart'); await autostart.selectOption({label:'If the title ends with'}); await endings.fill(' !! ');
  const level = (control, lineHeight = '') => control.evaluate((node,lineHeight)=>{
    const row=node.closest('.setting-row'); row.style.lineHeight=lineHeight;
    const label=document.createRange(), box=node.getBoundingClientRect(); label.selectNodeContents(node.labels[0]);
    const line=label.getClientRects()[0]; row.style.removeProperty('line-height');
    return Math.abs(line.top+line.height/2-box.top-box.height/2)<=1;
  },lineHeight);
  for (const width of [760,280,420]) {
    await resize(width);
    assert.equal(await level(invoke),true,`A switch with a long hint is level with its label at ${width}px`);
    assert.equal(await level(invoke,'24px'),true,`A switch stays level with a taller line box at ${width}px`);
    assert.equal(await kitty.evaluate(node=>node.scrollWidth<=node.clientWidth),true,`No horizontal overflow at ${width}px`);
    await piSection(page,'Sessions'); await choice('Latest only').scrollIntoViewIfNeeded();
    await page.screenshot({path:join(root,`kitty-${width}.png`)});
    await piSection(page,'Autostart'); await priority.scrollIntoViewIfNeeded(); await page.screenshot({path:join(root,`kitty-priority-${width}.png`)});
  }
  await piSection(page,'Agent tasks'); await kitty.getByRole('textbox',{name:'Alert prompt',exact:true}).fill('Fix it, then stop.');
  await piSection(page,'Permissions');
  const allowed = name => kitty.getByLabel(name,{exact:true}), permissions = ['Start tasks','Mark tasks Done','Remove tasks'];
  assert.deepEqual(await Promise.all(permissions.map(name=>allowed(name).isChecked())),[false,false,true],'By default agents may only remove tasks');
  await allowed('Mark tasks Done').check(); await allowed('Remove tasks').uncheck(); await page.screenshot({path:join(root,'kitty-permissions.png')}); await piSection(page,'Agent tasks');
  const rule = n => kitty.getByRole('group',{name:`Rule ${n}`,exact:true}), ruleField = (n,name) => rule(n).getByRole('textbox',{name,exact:true}), add = kitty.getByRole('button',{name:'Add title ending rule',exact:true});
  assert.equal(await rule(1).count(),0,'No rules by default');
  await add.click(); await page.keyboard.type('!!'); await ruleField(1,'Prepend to task').fill('URGENT');
  await add.click(); await ruleField(2,'Append to task').fill('::review'); await kitty.getByText('Not saved: rule 2 needs 1 to 100 title endings',{exact:false}).waitFor();
  await ruleField(2,'Title ends with').fill('?\n!!'); await kitty.getByText('can’t start with the command prefix',{exact:false}).waitFor(); await ruleField(2,'Append to task').fill('- READ ONLY');
  await rule(2).getByRole('button',{name:'Reorder rule 2',exact:true}).focus(); await page.keyboard.press('ArrowUp');
  assert.equal(await ruleField(1,'Append to task').inputValue(),'- READ ONLY');
  assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'Reorder rule 1','The moved rule keeps the focus');
  await rule(1).getByRole('button',{name:'Remove rule 1: ?, !!',exact:true}).click(); await add.click();
  await kitty.getByRole('button',{name:'Undo: restore the removed rule',exact:true}).click();
  assert.deepEqual([await ruleField(1,'Append to task').inputValue(),await rule(3).count()],['- READ ONLY',1],'Undo survives adding a rule; the blank one is not saved');
  await page.screenshot({path:join(root,'kitty-alert-prompt.png')});
  await kittySave.click(); await settingsSaved(page,'Kitty');
  assert.equal(await kittyTab.getAttribute('aria-label'),'Pi','Saving clears the unsaved mark and keeps the page open');
  await page.keyboard.press('Escape'); await kitty.waitFor({state:'detached'});
  assert.deepEqual(await saved(),{...shared,kittyOneTaskPerTab:true,onTaskComplete:'close-pane',taskContextUpdates:'latest-only',autostart:'title-ends-with',autostartSuffix:'!!',autostartWithoutPrompt:true,autostartPrompt:'Check scope\nthen wait',
    commandOnStart:true,commandPrefix:'::',startPriority:['last-line-command','start-command','autostart'],watcherPrompt:'Fix it, then stop.',agentPermissions:{start:false,done:true,remove:false},taskAdditions:[{endings:['?','!!'],prepend:'',append:'- READ ONLY'},{endings:['!!'],prepend:'URGENT',append:''}]},'Only the Kitty keys change');
  await openKitty(); assert.equal(await kittyTab.getAttribute('aria-selected'),'true','The last-used tab reopens');
  assert.equal(await oneTask.isChecked(),true,'The saved value loads');
  await piSection(page,'Autostart'); assert.deepEqual([await sendPrompt.isChecked(),await autoPrompt.count()],[false,0],'The saved prompt-free setting loads');
  await piSection(page,'Start in Kitty'); assert.equal(await kitty.getByRole('textbox',{name:'Draft prompt',exact:true}).inputValue(),'is task clear?');
  await piSection(page,'Sessions');
  assert.equal(await choice('Latest only').isChecked(),true,'The saved context mode loads');
  assert.equal(await choice('Close Pi and its pane').isChecked(),true,'The saved completion loads');
  await piSection(page,'Autostart'); assert.deepEqual([await autostart.inputValue(),await endings.inputValue()],['title-ends-with','!!'],'The saved autostart loads');
  assert.deepEqual([await invoke.isChecked(),await prefix.inputValue()],[true,'::'],'The saved command autostart loads');
  assert.deepEqual(await priorityOrder(),['last-line-command','start-command','autostart'],'The saved priority loads');
  await endings.fill('  \n ');
  assert.equal(await kittySave.isDisabled(),true,'Blank lines cannot match every task');
  await endings.fill('?\n' + '!'.repeat(101));
  assert.equal(await kittySave.isDisabled(),true,'Each ending must fit the limit');
  await autostart.selectOption('never'); assert.equal(await endings.isHidden(),true); await autostart.selectOption({label:'If any line ends with'});
  assert.equal(await endings.inputValue(),'!!','Hiding invalid endings restores the saved value');
  await endings.fill(' ? \n\n ! ');
  await kittySave.click(); await settingsSaved(page,'Kitty');
  assert.deepEqual((await saved()).autostartSuffix,['?', '!']);
  await page.keyboard.press('Escape'); await kitty.waitFor({state:'detached'}); await openKitty();
  await piSection(page,'Autostart'); assert.equal(await autostart.inputValue(),'any-line-ends-with','Any-line autostart reopens with the saved endings');
  assert.equal(await endings.inputValue(),'?\n!','Multiple endings reopen one per line');
  assert.equal(await kittyTab.getAttribute('aria-label'),'Pi','Reloading multiple endings does not mark settings dirty');
  // Both tabs write pi-note.json: a save in one leaves the other's unsaved draft saveable.
  await page.locator('#settings-tab-watchers').click(); await list.getByRole('button',{name:/^GitHub PR:/}).click();
  const removed = dialog.getByRole('group',{name:'Field events',exact:true}).getByRole('checkbox',{name:'removed',exact:true});
  await removed.uncheck();
  await page.locator('#settings-tab-kitty').click(); await piSection(page,'Sessions'); await choice('Close Pi').check(); await choice('Append only').check(); await piSection(page,'Autostart'); await sendPrompt.check();
  assert.equal(await autoPrompt.inputValue(),'Check scope\nthen wait','Re-enabling shows the saved prompt');
  await kittySave.click(); await settingsSaved(page,'Kitty');
  await page.locator('#settings-tab-watchers').click();
  assert.equal(await removed.isChecked(),false,'The unsaved watcher draft is kept');
  await saveAll();
  const updated = await saved();
  assert.deepEqual(updated.autostartSuffix,['?', '!'],'Other settings edits preserve both endings');
  assert.equal(updated.onTaskComplete,'close-pi');
  assert.equal(updated.taskContextUpdates,'append-only');
  assert.deepEqual([updated.autostartWithoutPrompt,updated.autostartPrompt],[false,'Check scope\nthen wait'],'Turning off prompt-free autostart preserves the prompt');
  assert.deepEqual([updated.commandOnStart,updated.commandPrefix],[true,'::'],'Other Kitty edits preserve command settings');
  // Hidden tabs stay out of the keyboard loop.
  await page.locator('#draft').focus(); await page.keyboard.press('Shift+Tab');
  assert.ok(await page.evaluate(()=>document.querySelector('#settings-pane-watchers').contains(document.activeElement)),'Shift+Tab goes from the new-task editor to the visible tab');
  // A change made elsewhere is not adopted: after a tab that read it saves, the older draft is still refused.
  await removed.check();
  await writeFile(settingsFile,`${await readFile(settingsFile,'utf8')}\n`);
  const refused = status.getByText('Not saved: pi-note.json changed elsewhere.',{exact:true});
  await save.click(); await refused.waitFor();
  await page.locator('#settings-tab-fields').click();
  const fields = page.locator('#settings-pane-fields'), fieldSave = fields.getByRole('button',{name:'Save field settings',exact:true});
  await fields.getByRole('button',{name:'Add field',exact:true}).click();
  await page.getByRole('dialog',{name:'New field',exact:true}).getByRole('textbox',{name:'Name',exact:true}).fill('Owner'); await page.keyboard.press('Enter');
  await fieldSave.click(); await settingsSaved(page,'Fields');
  await page.locator('#settings-tab-watchers').click();
  await until(async()=>(await dialog.locator('#watcher-field-names option').evaluateAll(nodes=>nodes.map(node=>node.value))).includes('Owner'),'A field saved in Fields is suggested');
  assert.equal(await removed.isChecked(),true,'The draft survives the refreshed suggestions');
  assert.equal(await refused.isVisible(),true,'The refusal stays shown');
  await list.getByRole('button',{name:/^GitHub PR:/}).click(); assert.equal(await refused.isVisible(),true,'Also after reselecting');
  await dialog.getByRole('button',{name:'Reload and keep my edit',exact:true}).click(); await refused.waitFor({state:'detached'});
  assert.equal(await removed.isChecked(),true,'The edit is kept');
  await saveAll();
  const kept = await saved();
  assert.ok(kept.footer.fields.some(field=>field.name==='Owner')); assert.equal('fieldEvents' in kept.fieldWatchers.find(w=>w.path.endsWith('github-pr.mjs')),false,'The edit is back at the default events');
  await page.keyboard.press('Escape'); await dialog.waitFor({state:'detached'});
  assert.deepEqual(errors,[]);
  console.log(process.env.PINOTE_E2E_KEEP ? `Watchers e2e passed; screenshots in ${root}` : 'Watchers e2e passed'); passed = true;
} catch (error) {
  await saveFailure(app, root);
  console.error(`Watchers e2e failed; artifacts in ${root}`);
  throw error;
} finally {
  const closed = await closeApp(app);
  // A failure keeps its artifacts for inspection and CI upload.
  if (passed && closed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true});
}
