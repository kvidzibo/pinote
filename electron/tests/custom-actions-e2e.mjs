// Custom actions in the running desktop: defined in Settings, confirmed natively, run in the background and in a Kitty tab.
import assert from 'node:assert/strict';
import { appendFile, chmod, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { saveFailure } from './diagnostics.mjs';
import { _electron } from 'playwright';
import { closeApp } from './close-app.mjs';
import { bridgeCaller } from './bridge-call.mjs';
import { selectTaskAction } from './task-actions.mjs';
import { LocalStore } from '../../pi/extension/local-store.ts';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-actions-e2e-'));
const bin = join(root,'bin'), project = join(root,'project'), kittyLog = join(root,'kitty.log');
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory',
  PATH: `${bin}:${process.env.PATH}`, KITTY_LISTEN_ON:'unix:@pinote-e2e', TEST_KITTY_LOG: kittyLog, TEST_KITTY_LS: join(root,'kitty-ls.json') };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE','PINOTE_LAUNCH_TASK','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name], {recursive:true,mode:0o700});
await mkdir(bin); await mkdir(project);
// Kitty only records what it was asked to do.
await writeFile(join(bin,'kitty'), `#!${process.execPath}\nconst args=process.argv.slice(2);require('node:fs').appendFileSync(process.env.TEST_KITTY_LOG,JSON.stringify(args)+'\\n');if(args.includes('launch'))process.stdout.write('42\\n');if(args.includes('ls'))process.stdout.write(require('node:fs').readFileSync(process.env.TEST_KITTY_LS));\n`);
await chmod(join(bin,'kitty'),0o700); await writeFile(env.TEST_KITTY_LS,'[]');
// Programs named without a folder are found on Pinote's PATH before the tab is asked for.
await writeFile(join(bin,'show'),'#!/bin/sh\n',{mode:0o700});
await writeFile(join(bin,'pi'),`#!/bin/sh
if [ "$1" = "--mode" ]; then echo "$*" > '${join(root,'pi-args')}'; cat > /dev/null; [ -e '${join(root,'answer')}' ] && exec cat '${join(root,'answer')}'; exit 1; fi
[ "$*" = "--list-models" ] && [ "$PWD" = "$HOME" ] && [ -z "$PINOTE_LAUNCH_TASK" ] || exit 1
echo 'extension diagnostic'
echo 'provider   model       context  max-out  thinking  images'
echo 'example    org/astra   200K     32K      yes       no'
echo 'example    claude-opus-5-6 200K 32K      yes       yes'
echo 'other      mini        100K     16K      no        yes'
`,{mode:0o700});
const iconFile = join(root,'own.svg');
await writeFile(iconFile,'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#f38ba8"/></svg>');
// A narrow fixed size, like the window in use: the saved geometry disables the content-height fit.
await mkdir(join(env.XDG_DATA_HOME,'pinote/electron'),{recursive:true,mode:0o700});
await writeFile(join(env.XDG_DATA_HOME,'pinote/electron/window.json'),JSON.stringify({width:420,height:640}));
// An interrupted window save, removed at startup.
const oldSave = join(env.XDG_DATA_HOME,'pinote/electron/window.json.02eed875-4303-4699-97b3-b9ffa8203600.tmp');
await writeFile(oldSave,'');
const stateFile = join(env.XDG_DATA_HOME,'pinote/electron/state.json');
const saved = async () => JSON.parse(await readFile(stateFile,'utf8'));
await writeFile(join(env.PI_CODING_AGENT_DIR,'pi-note.json'), JSON.stringify({ footer:{ fields:[{name:'Ticket',instructions:'Save the ticket.'},
  {name:'Hidden'}, {name:'Child'}, {name:'Model'}] } }));
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env);
const note = (...args) => JSON.parse(execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify',...args],{env,encoding:'utf8'}));
const until = async (check, text) => { for (let i=0;i<100;i++) { if (await check().catch(()=>false)) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };
call('create_tag',{name:'work',folder:project});
let task = note('agent','create','--text=Run me','--tag=work');
task = note('agent','update',String(task.id),'--expected-updated-at',task.updated_at,'--set-json',JSON.stringify({ Ticket:'T-1', Model:'one/opus:high' }));
const current = () => note('agent','get',String(task.id));
const elsewhereProject = join(root,'elsewhere'); await mkdir(elsewhereProject);
call('create_tag',{name:'misc',folder:elsewhereProject});
const other = note('agent','create','--text=Elsewhere','--tag=misc');

let app, holder, passed = false, exitedItself = false; const errors = [];
try {
  app = await _electron.launch({ executablePath:createRequire(import.meta.url)('electron'), args:['--class=pinote-electron',resolve('dist/main.cjs')], env, chromiumSandbox:true, timeout:20000 });
  const page = await app.firstWindow();
  page.on('pageerror',e=>errors.push(String(e)));
  await page.locator('#draft[aria-readonly="false"]').waitFor();
  await assert.rejects(readFile(oldSave),{code:'ENOENT'});
  // A new profile shows every task, tagged or not.
  await page.locator(`.task-row[data-id="${task.id}"]`).waitFor();
  assert.ok(await page.locator('.filter-bar').isHidden());
  // The native dialogs are supplied directly.
  await app.evaluate(({dialog},file)=>{
    globalThis.__confirmations=[];
    dialog.showMessageBox=async(_window,options)=>{globalThis.__confirmations.push(options.detail); return {response:1,checkboxChecked:false};};
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
  },iconFile);
  const confirmations = () => app.evaluate(()=>globalThis.__confirmations);
  const shot = name => page.screenshot({path:join(root,`${name}.png`)});

  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Actions',exact:true}).click();
  const pane = page.locator('#settings-pane-actions');
  // One page: the lists of the task states, and the editor in their place in this narrow window.
  await pane.getByRole('button',{name:'New custom action…',exact:true}).click();
  const editor = page.getByRole('region',{name:'New custom action',exact:true});
  await editor.getByRole('textbox',{name:'Name',exact:true}).fill('Fail loudly');
  await editor.getByRole('button',{name:'Choose icon…',exact:true}).click();
  const icons = page.getByRole('dialog',{name:'Icon',exact:true});
  await icons.getByRole('searchbox',{name:'Search icons',exact:true}).fill('flask conical');
  assert.equal(await icons.locator('.icon-grid button:visible').count(),1);
  await icons.getByRole('button',{name:'flask conical',exact:true}).click();
  // One argument per line: the script, then what it gets as $1 and $2. Nothing is parsed by a shell on the way.
  // It leaves a process behind that holds its output open: the failure is still reported at once, and closing Pinote ends it.
  const script = 'echo "$1|$2" >> out.txt; sleep 120 & echo $! > pid; echo boom >&2; exit 3';
  // A first line written like a shell command would run as one program name: it is split on request, placeholders kept whole.
  const commandBox = editor.getByRole('textbox',{name:/^Command/}), split = editor.locator('.action-split');
  await commandBox.fill('sh -c {field:Ticket|no ticket}\nlast');
  await split.getByRole('button',{name:'Split into 3 arguments',exact:true}).click();
  assert.equal(await commandBox.inputValue(),'sh\n-c\n{field:Ticket|no ticket}\nlast'); assert.ok(await split.isHidden());
  await commandBox.fill(['/bin/sh','-c',script,'sh','{field:Ticket}','--missing','{field:Nope}','{title}; $(touch bad)'].join('\n'));
  assert.equal(await editor.getByRole('status').textContent(),'No field named “Nope”: empty unless a task has a value under that name.');
  const actionCommand = ['/bin/sh','-c',script,'sh','{field:Ticket}','--hidden','{field:Hidden}','{title}; $(touch bad)'];
  await commandBox.fill(actionCommand.join('\n'));
  // Only for tasks tagged `work`, and in the row of a task not started.
  await editor.getByRole('combobox',{name:'Add a tag',exact:true}).selectOption('work');
  await editor.getByRole('button',{name:'Remove tag work',exact:true}).waitFor();
  await editor.getByRole('group',{name:'Show in row',exact:true}).getByRole('checkbox',{name:'Not started',exact:true}).check();
  await editor.getByRole('radio',{name:'Kitty tab',exact:true}).press('ArrowRight');
  assert.ok(await editor.getByRole('radio',{name:'Background',exact:true}).isChecked());
  // The preview fills the command in for a task with that tag, and runs nothing.
  const preview = editor.locator('.action-preview');
  await until(async()=>(await preview.locator('code').textContent()).endsWith(' sh T-1 "Run me; $(touch bad)"'),'The preview shows the command for the task');
  assert.equal(await preview.locator('.settings-hint').textContent(),`in ${project} · background`);
  assert.equal(await editor.getByText(`Preview with task #${task.id}`,{exact:true}).count(),1);
  assert.ok(await editor.getByRole('button',{name:'Test run: save the action first',exact:true}).isDisabled());
  await shot('action-editor');
  // Editing runs nothing; saving asks first, naming the command.
  await editor.getByRole('button',{name:'Save custom action',exact:true}).click();
  await pane.getByRole('button',{name:'Edit Fail loudly…',exact:true}).waitFor();
  assert.equal((await confirmations()).length,1); assert.match((await confirmations())[0],/Fail loudly \(background\):\n\/bin\/sh -c /);
  assert.equal(await pane.getByRole('checkbox',{name:'Show Fail loudly in row',exact:true}).getAttribute('title'),'Show Fail loudly in row · On: Not started · Click to show in every state');
  await shot('actions-page');
  const [action] = (await saved()).customActions; const id = `custom:${action.id}`;
  assert.deepEqual({ ...action, id:'' },{ id:'', name:'Fail loudly', icon:'flask-conical', command:actionCommand, mode:'background', start:false, handoff:false, tags:['work'] });
  await until(async()=>(await saved()).taskActions?.active.row.includes(id),'The row placement is saved');
  assert.equal((await saved()).taskActions.in_progress.row.includes(id),false);
  assert.ok((await saved()).taskActions.in_progress.order.includes(id),'A new action joins every menu');
  await page.keyboard.press('Escape'); await pane.waitFor({state:'detached'});

  // A task with another tag has the action neither in its row nor in its menu.
  const elsewhere = page.locator(`[data-id="${other.id}"]`);
  assert.equal(await elsewhere.getByRole('button',{name:/Fail loudly/}).count(),0);
  await page.getByRole('button',{name:`Actions for task ${other.id}`,exact:true}).click();
  const otherBar = page.getByRole('toolbar',{name:new RegExp(`^Actions for task ${other.id}:`)});
  await otherBar.getByRole('button',{name:'Copy note',exact:true}).waitFor();
  assert.equal(await otherBar.getByRole('button',{name:'Fail loudly',exact:true}).count(),0);
  await page.keyboard.press('Escape');
  // Background: the failure is shown with its exit status and error output; the task is not started.
  const row = page.locator(`[data-id="${task.id}"]`), rowButton = row.getByRole('button',{name:new RegExp(`^Task ${task.id}: Fail loudly`)});
  assert.match(await rowButton.locator('img').getAttribute('src'),/icons\/lucide-flask-conical\.svg$/);
  await rowButton.click();
  await page.locator('#notice').getByText(`Fail loudly failed on task ${task.id}: exit status 3\nboom`).waitFor();
  await shot('task-row-failure');
  assert.equal(await readFile(join(project,'out.txt'),'utf8'),'T-1|Run me; $(touch bad)\n');
  assert.equal(current().state,'active');
  await page.getByRole('button',{name:'Dismiss notice',exact:true}).click();

  // A page cannot run a command of its own, or change a saved one without the confirmation.
  assert.equal(await page.evaluate(()=>typeof window.pinote.kitty),'undefined');
  // Nor name the folder a saved one runs in: without one settled by the main process nothing runs.
  await assert.rejects(page.evaluate(({action,id,revision})=>window.pinote.runAction(action,{id,revision}),{action:action.id,id:task.id,revision:current().updated_at}),/Invalid action/);
  // Settling a real folder for a different project cannot bypass Only for tags.
  await assert.rejects(page.evaluate(async({action,id,revision})=>{
    await window.pinote.actionFolder(id);
    return window.pinote.runAction(action,{id,revision});
  },{action:action.id,id:other.id,revision:other.updated_at}),/Invalid action/);
  await page.evaluate(async()=>{ const state = await window.pinote.loadState(); state.customActions[0].command=['touch','direct']; await window.pinote.saveState(state); });
  assert.equal((await saved()).customActions[0].command[0],'/bin/sh');

  // Hold a real Start reply until another frontend has committed a retag, before launch reads its snapshot.
  const retagDuringStart = async () => {
    const {id} = note('agent','create','--text=Retag during Start','--tag=work');
    await app.evaluate(({ipcMain},id)=>{
      const backend = ipcMain._invokeHandlers.get('backend');
      ipcMain.removeHandler('backend');
      ipcMain.handle('backend',async(event,op,params)=>{
        const reply = await backend(event,op,params);
        if (op==='transition' && params.id===id && params.action==='start' && reply.ok) {
          ipcMain.removeHandler('backend'); ipcMain.handle('backend',backend);
          await new Promise(resolve=>{globalThis.__releaseStart=resolve;});
        }
        return reply;
      });
    },id);
    await selectTaskAction(page,id,'Fail loudly');
    await until(()=>app.evaluate(()=>!!globalThis.__releaseStart),'The committed Start reply is held');
    const started = note('agent','get',String(id));
    assert.equal(started.state,'in_progress');
    const {revision} = call('tag',{id,revision:started.updated_at,tag:'misc'});
    await app.evaluate(()=>{globalThis.__releaseStart(); delete globalThis.__releaseStart;});
    await page.locator('#notice').getByText(/Task changed before Fail loudly could start/).waitFor();
    await page.getByRole('button',{name:'Dismiss notice',exact:true}).click();
    const changed = note('agent','get',String(id));
    assert.deepEqual([changed.state,changed.tag,changed.updated_at],['in_progress','misc',revision]);
    assert.equal(await readFile(join(project,'out.txt'),'utf8'),'T-1|Run me; $(touch bad)\n');
    await assert.rejects(readFile(join(elsewhereProject,'out.txt')),{code:'ENOENT'});
    assert.equal(await readFile(kittyLog,'utf8'),'');
  };
  const editAction = async () => {
    await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Actions',exact:true}).click();
    await pane.getByRole('button',{name:'Edit Fail loudly…',exact:true}).click();
  };
  const editing = page.getByRole('region',{name:'Edit Fail loudly',exact:true});
  await editAction();
  const queued = editing.getByRole('checkbox',{name:'Assigned to manager',exact:true});
  const handoff = editing.getByRole('checkbox',{name:/^Pass PINOTE_LAUNCH_TASK/});
  await queued.check();
  await handoff.check();
  assert.ok(await queued.isDisabled());
  await handoff.uncheck();
  assert.ok(await queued.isEnabled());
  await editing.getByRole('checkbox',{name:'Start the task first',exact:true}).check();
  assert.ok(await queued.isDisabled());
  await editing.getByRole('checkbox',{name:'All supported states',exact:true}).check();
  await editing.getByRole('button',{name:'Save custom action',exact:true}).click();
  await editing.waitFor({state:'detached'});
  await until(async()=>{ const placed = (await saved()).taskActions; return ['active','assigned','in_progress','marked'].filter(state=>placed[state].row.includes(id)).join()==='active,in_progress,marked'; },'The row placements are saved in every supported state');
  await page.keyboard.press('Escape'); await pane.waitFor({state:'detached'});
  await writeFile(kittyLog,'');
  await retagDuringStart();

  // Kitty tab with the task started first and handed over, and an icon from a file.
  await editAction();
  // The editor takes the place of the lists in a narrow window and sits beside them in a wide one.
  const stateTab = pane.getByRole('tab',{name:'Not started',exact:true});
  const resize = async width => { await app.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows()[0].setSize(width,640),width); await page.waitForFunction(width=>innerWidth===width,width); };
  assert.ok(await stateTab.isHidden());
  await resize(900); assert.ok(await stateTab.isVisible()); assert.ok(await editing.isVisible());
  assert.ok(await pane.evaluate(n=>n.scrollWidth<=n.clientWidth),'The two columns must not clip horizontally');
  const footer = pane.locator('.settings-footer');
  assert.ok(await footer.evaluate(n=>n.scrollWidth<=n.clientWidth && n.querySelector('p').clientWidth>60),'Leave space for the save status beside the action editor');
  await shot('action-editor-wide');
  await resize(420);
  await editing.getByRole('button',{name:'Choose icon…',exact:true}).click();
  await icons.getByRole('button',{name:'Use an SVG or PNG file…',exact:true}).click();
  await editing.getByText('Your own image',{exact:true}).waitFor();
  await editing.getByRole('radio',{name:'Kitty tab',exact:true}).click();
  await editing.getByRole('checkbox',{name:/^Pass PINOTE_LAUNCH_TASK/}).check();
  await editing.getByRole('button',{name:'Save custom action',exact:true}).click();
  // The list under the editor already names the action: only the editor closing shows the save is done. An Escape
  // before that asks about discarding the changes instead of closing the list.
  await editing.waitFor({state:'detached'});
  await pane.getByRole('button',{name:'Edit Fail loudly…',exact:true}).waitFor();
  assert.equal((await confirmations()).length,2);
  await page.keyboard.press('Escape'); await pane.waitFor({state:'detached'});
  await until(()=>rowButton.locator('img').evaluate(image=>/action-icons\/[0-9a-f]{64}\.svg$/.test(image.src) && image.naturalWidth>0),'The icon file is shown');
  await retagDuringStart();
  // A persistent launch preference, not a field of the already-created task or an option for other actions.
  await mkdir(join(env.PI_CODING_AGENT_DIR,'prompts'));
  await writeFile(join(env.PI_CODING_AGENT_DIR,'prompts','review.md'),'---\nargument-hint: "[--cl] [scope]"\n---\nReview this task.');
  await writeFile(join(env.PI_CODING_AGENT_DIR,'prompts','test.md'),'Test this task.');
  const startCommand = page.getByRole('button',{name:/^Start command:/});
  const launchModel = page.getByRole('button',{name:/^Launch model:/});
  const thinking = page.getByRole('button',{name:/^Launch thinking:/});
  // Model, thinking and command share one menu: right-click the cat button.
  const addStart = page.locator('#toolbar').getByRole('button',{name:'Enter adds and starts in Kitty',exact:true}), launchDialog = page.getByRole('dialog',{name:'Launch options',exact:true});
  assert.equal(await launchModel.count(),0,'The pickers are not in the default toolbar');
  const catIs = async (background,border,message) => assert.deepEqual(await addStart.evaluate(node=>{ const style = getComputedStyle(node); return [style.backgroundColor,style.borderTopColor]; }),[background,border],message);
  await catIs('rgba(0, 0, 0, 0)','rgba(0, 0, 0, 0)','The button is plain while Enter only adds');
  // Off, the next task only, on: a mouse click each.
  const turnOn = async button => { await button.click(); assert.equal(await button.getAttribute('aria-pressed'),'mixed'); await button.click(); assert.equal(await button.getAttribute('aria-pressed'),'true'); };
  await addStart.click({button:'right'});
  assert.equal(await addStart.getAttribute('aria-pressed'),'false','A right-click does not switch Enter');
  await launchModel.click();
  const models = page.getByRole('dialog',{name:'Launch model',exact:true});
  await models.getByRole('searchbox').fill('astra');
  await models.getByRole('button',{name:'example/org/astra',exact:true}).waitFor();
  await page.keyboard.press('Enter');
  await thinking.click();
  await page.getByRole('dialog',{name:'Launch thinking'}).getByRole('button',{name:'low',exact:true}).click();
  await startCommand.click();
  const commandPicker = page.getByRole('dialog',{name:'Start command',exact:true});
  await commandPicker.getByRole('searchbox').fill('/rev');
  assert.equal(await commandPicker.getByRole('button',{name:'/review',exact:true}).textContent(),'/review [--cl] [scope]','The picker shows arguments');
  await page.screenshot({path:join(root,'start-command-arguments.png')});
  await page.keyboard.press('Enter');
  await until(async()=>(await saved()).kittyStartCommand==='review','Start command is saved');
  await page.screenshot({path:join(root,'launch-options.png')});
  await page.keyboard.press('Escape'); await launchDialog.waitFor({state:'detached'});
  // The composer's corner shows compact global choices over its top edge.
  const summary = page.locator('#draft-host').getByRole('button',{name:'Launch options · Add only · Enter only adds · Start command: /review · Launch model: example/org/astra · Launch thinking: low · Judge: Off',exact:true});
  assert.deepEqual(await summary.locator('span > span').allTextContents(),['/review','org/astra','low']);
  const editorBox = await page.locator('#draft-host').boundingBox(), summaryBox = await summary.boundingBox();
  const textBox = await page.locator('#draft .cm-line').first().boundingBox();
  assert.ok(summaryBox.y >= editorBox.y && Math.abs(textBox.y+textBox.height/2-editorBox.y-editorBox.height/2)<2,'The text keeps the middle');
  assert.ok(Math.abs(editorBox.x+editorBox.width-summaryBox.x-summaryBox.width)<8);
  await summary.click(); await launchDialog.waitFor();
  for (const row of [startCommand,launchModel,thinking]) await row.click({button:'right'});
  assert.equal(await page.locator('.draft-options').count(),0,'Clearing the last option hides the summary');
  for (const row of [startCommand,launchModel,thinking]) await row.click({button:'right'});
  assert.ok(await summary.isVisible(),'Restoring the options restores their summary');
  await page.keyboard.press('Escape'); await launchDialog.waitFor({state:'detached'});
  // A typed prompt shows its own text.
  await summary.click(); await startCommand.click();
  await commandPicker.getByRole('button',{name:'Prompt…',exact:true}).click();
  const promptText = page.getByRole('textbox',{name:'Prompt',exact:true});
  await promptText.fill('Check the\nedge cases'); await promptText.press('Control+Enter');
  const command = page.locator('.draft-options .kittyStartCommand');
  assert.equal(await command.textContent(),'Check the edge cases');
  await page.screenshot({path:join(root,'launch-prompt.png')});
  await startCommand.click(); await commandPicker.getByRole('button',{name:'/review',exact:true}).click();
  await until(async()=>(await saved()).kittyStartCommand==='review','The command replaces the prompt');
  await page.keyboard.press('Escape'); await launchDialog.waitFor({state:'detached'});
  // Launch values can stand in the toolbar instead, as separate pickers.
  const place = async (name,corner) => {
    const inCorner = () => page.locator('.toolbar-settings-list').evaluate((list,label)=>{
      const rows=[...list.children]; return rows.indexOf(list.querySelector(`[aria-label="${label}"]`).closest('[data-element]'))<rows.findIndex(row=>row.dataset.element==='#toolbar');
    },`Reorder ${name}`);
    await page.getByRole('button',{name:`Reorder ${name}`,exact:true}).focus();
    while (await inCorner()!==corner) await page.keyboard.press(corner?'ArrowUp':'ArrowDown');
  };
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Editor',exact:true}).click();
  for (const name of ['Start command','Launch model','Launch thinking','Judge']) await place(name,false);
  await until(async()=>(await saved()).toolbar?.corner.length===0,'The pickers are saved in the toolbar');
  await page.keyboard.press('Escape');
  await page.reload(); await page.locator('#draft[aria-readonly="false"]').waitFor();
  assert.equal(await startCommand.textContent(),'/review');
  assert.equal(await launchModel.textContent(),'org/astra');
  assert.equal(await thinking.textContent(),'low');
  const example = await page.evaluate(target=>window.pinote.previewAction(
    ['pi','--model','{launch:model|sonnet}','--thinking','{launch:thinking|high}','{field:Model}'],target),{id:task.id,revision:current().updated_at});
  assert.deepEqual(example.command,['pi','--model','example/org/astra','--thinking','low','one/opus:high']);
  await selectTaskAction(page,task.id,'Fail loudly');
  await until(async()=>(await readFile(kittyLog,'utf8')).includes('"launch"'),'Kitty was asked for a tab');
  const launch = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).find(args=>args.includes('launch'));
  assert.ok(launch.includes(`--cwd=${project}`));
  const customRequest = JSON.parse(launch.find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length));
  assert.equal(customRequest.task_id,task.id);
  assert.equal(customRequest.startCommand,undefined);
  assert.deepEqual(launch.slice(launch.indexOf('sh',launch.indexOf('/bin/sh')+3)+1),['/bin/sh','-c',script,'sh','T-1','Run me; $(touch bad)'].map(part=>`:${part}`));
  assert.ok(launch.some(arg=>arg.startsWith('--tab-title=')),'The tab is named as it opens');
  await until(async()=>current().state==='in_progress','The task is started first');

  // Start in Kitty as shipped runs Pi with the task, under the saved tab name and draft prompt, placeholders filled.
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Pi',exact:true}).click();
  const kittyPane = page.locator('#settings-pane-kitty'), tabName = kittyPane.getByRole('textbox',{name:'Tab name',exact:true});
  await until(async()=>!await tabName.isDisabled(),'Kitty settings load');
  const startPrompt = 'Ticket {field:Ticket}; hidden: {field:Hidden|none}';
  await tabName.fill('#{id} {title}'); await kittyPane.getByRole('textbox',{name:'Draft prompt',exact:true}).fill(startPrompt);
  await page.keyboard.press('Control+s');
  await until(async()=>(await saved()).kittyStartPrompt===startPrompt,'The Kitty settings are saved');
  await page.keyboard.press('Escape'); await kittyPane.waitFor({state:'detached'});
  // The task turns each global option off for itself.
  const ownDialog = page.getByRole('dialog',{name:'Launch options for this task',exact:true}), rowBar = page.getByRole('toolbar',{name:new RegExp(`^Actions for task ${task.id}:`)});
  const own = async () => (await saved()).taskLaunch?.[task.id]?.options;
  const pickOwn = async (row,choice) => {
    await ownDialog.getByRole('button',{name:new RegExp(`^${row}:`)}).click();
    const picker = page.getByRole('dialog',{name:row,exact:true}); await picker.getByRole('button',{name:choice,exact:true}).click(); await picker.waitFor({state:'detached'});
  };
  await selectTaskAction(page,task.id,'Launch options…');
  assert.deepEqual(await ownDialog.locator('.launch-value').allTextContents(),['Default: /review','Default: org/astra','Default: low','Default: Off']);
  await pickOwn('Start command','None'); await pickOwn('Launch model','Pi default'); await pickOwn('Launch thinking','Model default');
  assert.deepEqual(await ownDialog.locator('.launch-value').allTextContents(),['None','Pi default','Model default','Default: Off']);
  await page.keyboard.press('Escape'); await ownDialog.waitFor({state:'detached'});
  await until(async()=>Object.values(await own()??{}).filter(value=>value===null).length===3,'The options are saved with the task');
  await writeFile(kittyLog,'');
  await selectTaskAction(page,task.id,'Start in Kitty…');
  await until(async()=>(await readFile(kittyLog,'utf8')).includes('"launch"'),'Kitty was asked for a tab by Start in Kitty');
  const shipped = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).find(args=>args.includes('launch'));
  assert.equal(shipped.at(-1),`:${join(bin,'pi')}`,'None on the task turns the global launch options off');
  assert.ok(shipped.includes(`--tab-title=#${task.id} Run me`));
  const shippedRequest = JSON.parse(shipped.find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length));
  assert.equal(shippedRequest.startCommand,undefined);
  assert.match(shippedRequest.prompt,/^Ticket T-1; hidden: /);
  assert.equal(current().text,'Run me');

  // While green, Enter turns the draft into a task in progress with a Kitty tab; an empty draft adds nothing.
  const draft = page.getByRole('textbox',{name:'Add a task…',exact:true});
  const tasks = () => call('snapshot',{view:'active'}).notes;
  const count = tasks().length;
  await writeFile(kittyLog,'');
  await page.locator('#toolbar .creation-tag').click();
  await page.getByRole('dialog').getByRole('button',{name:/work/}).first().click();
  await turnOn(addStart);
  await page.keyboard.press('Enter');
  await draft.fill('Straight from the editor');
  await page.getByRole('button',{name:'Assign next task to agent',exact:true}).click();
  assert.ok(await addStart.isDisabled(),'Assigning and starting exclude each other');
  await addStart.click({button:'right',force:true}); await launchDialog.waitFor();
  await page.keyboard.press('Escape'); await launchDialog.waitFor({state:'detached'});
  await page.getByRole('button',{name:'Assign next task to agent',exact:true}).click();
  await shot('add-and-start');
  await draft.press('Enter');
  await until(async()=>(await readFile(kittyLog,'utf8')).includes('"launch"'),'Kitty was asked for a tab from the editor');
  assert.equal(tasks().length,count+1);
  const direct = tasks().find(note=>note.text==='Straight from the editor');
  assert.deepEqual([direct.state,direct.tag,direct.agent_status??null],['in_progress','work',null]);
  const directLaunch = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).filter(args=>args.includes('launch'));
  assert.equal(directLaunch.length,1);
  const withOptions = (args,id) => {
    const request = JSON.parse(args.find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length));
    assert.deepEqual(args.slice(-5),[`:${join(bin,'pi')}`,':--model',':example/org/astra',':--thinking',':low']);
    assert.deepEqual([request.task_id,request.startCommand],[id,'review']);
    assert.equal(request.prompt,undefined,'Older Pi extensions must not fall through to task autostart');
  };
  withOptions(directLaunch[0],direct.id);
  assert.equal(await draft.textContent(),'Add a task…');
  // The button switches whether Enter also starts the task, also after a restart.
  const launches = async () => (await readFile(kittyLog,'utf8')).split('\n').filter(line=>line.includes('"launch"')).length;
  const enter = async text => {
    await draft.fill(text); await page.keyboard.press('Enter');
    await until(async()=>tasks().some(note=>note.text===text),`Enter adds ${text}`);
    await until(async()=>await draft.textContent()==='Add a task…' && !await page.getByRole('button',{name:'Assign next task to agent',exact:true}).isDisabled(),'The add is finished');
    return tasks().find(note=>note.text===text);
  };
  const beforeToggle = tasks().length;
  await writeFile(kittyLog,'');
  await addStart.click();
  const editorColours = () => page.locator('#draft-host .cm-editor').evaluate(node=>{ const style = getComputedStyle(node); return [style.backgroundColor,style.outlineColor,getComputedStyle(node.querySelector('.cm-content')).outlineColor]; });
  const green = ['rgb(29, 48, 41)','rgb(166, 227, 161)','rgb(166, 227, 161)'], normal = ['rgb(28, 33, 42)','rgb(137, 180, 250)','rgb(137, 180, 250)'];
  assert.equal(await addStart.getAttribute('aria-pressed'),'false');
  await draft.focus(); assert.deepEqual(await editorColours(),normal);
  await turnOn(addStart);
  assert.deepEqual(await editorColours(),green,'The editor shows that Enter starts the task');
  await catIs('rgb(44, 74, 56)','rgb(166, 227, 161)','Enter mode colours the button');
  assert.equal(await page.locator('.composer-hint').textContent(),'Enter starts · Shift+Enter newline');
  assert.ok(await draft.evaluate(node=>node===document.activeElement),'Enter works right after the click');
  assert.equal(tasks().length,beforeToggle,'A click adds nothing');
  await shot('enter-starts');
  await draft.fill('Typed'); assert.deepEqual(await editorColours(),green); await shot('enter-starts-typed'); await draft.fill('');
  await until(async()=>(await saved()).enterStarts===true,'The Enter choice is saved');
  await page.reload(); await page.locator('#draft[aria-readonly="false"]').waitFor();
  assert.equal(await addStart.getAttribute('aria-pressed'),'true');
  await page.locator('.task-row').first().waitFor(); // Adding needs the loaded tasks.
  const entered = await enter('Started with Enter');
  await until(async()=>await launches()===1,'Enter asked Kitty for a tab');
  await until(async()=>tasks().find(note=>note.id===entered.id).state==='in_progress','Enter started the task');
  // While the button is off, Enter only adds.
  await page.getByRole('button',{name:'Assign next task to agent',exact:true}).click();
  assert.equal(await addStart.getAttribute('aria-pressed'),'false');
  assert.deepEqual(await editorColours(),normal,'The editor is not green while Enter only adds');
  await enter('Assigned with Enter');
  assert.equal(await addStart.getAttribute('aria-pressed'),'true','The choice returns after the assigned task');
  await addStart.click();
  assert.equal(await addStart.getAttribute('aria-pressed'),'false');
  // Double-clicking blank editor space switches the mode; on text it selects the word.
  await draft.dblclick();
  assert.equal(await addStart.getAttribute('aria-pressed'),'true','Double-clicking the empty editor turns the mode on');
  await draft.fill('Select these words');
  const { width, height } = await draft.boundingBox();
  await draft.dblclick({position:{x:20,y:height/2}});
  assert.equal(await addStart.getAttribute('aria-pressed'),'true','Double-clicking text keeps the mode');
  assert.equal(await page.evaluate(()=>getSelection().toString().trim()),'Select');
  await page.locator('#draft-host .cm-editor').click({position:{x:5,y:10}});
  assert.ok(await page.evaluate(()=>getSelection().isCollapsed),'Clicking beside the options places the caret instead of keeping the selected word');
  await draft.dblclick({position:{x:width-20,y:height/2}});
  assert.equal(await addStart.getAttribute('aria-pressed'),'false','Double-clicking beside text turns the mode off');
  await page.keyboard.type('!');
  assert.equal(await draft.textContent(),'Select these words!','Typing afterwards replaces nothing');
  await draft.fill('');
  // Clicking the green button turns the mode off without submitting the draft.
  await turnOn(addStart);
  await draft.fill('Keep this draft');
  const beforeClick = tasks().length;
  await addStart.click();
  assert.equal(await addStart.getAttribute('aria-pressed'),'false');
  assert.equal(await draft.textContent(),'Keep this draft');
  assert.ok(await draft.evaluate(node=>node===document.activeElement));
  assert.deepEqual(await editorColours(),normal);
  assert.equal(tasks().length,beforeClick);
  assert.equal((await enter('Only added with Enter')).state,'active');
  assert.equal(await launches(),1,'Only one Enter started a task');
  await until(async()=>(await saved()).enterStarts===false,'The cleared Enter choice is saved');
  const setKitty = async (label,on,key) => {
    await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Pi',exact:true}).click();
    const toggle = kittyPane.getByRole('checkbox',{name:label,exact:true});
    await until(async()=>!await tabName.isDisabled(),'Kitty settings load');
    assert.equal(await toggle.isChecked(),!on); await toggle.setChecked(on);
    await until(async()=>!!(await saved())[key]===on,`${label} is saved`);
    await page.keyboard.press('Escape'); await kittyPane.waitFor({state:'detached'});
  };
  // The choice is also in Settings, so it stays while the button is hidden.
  await turnOn(addStart);
  const showAddStart = async shown => {
    await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Editor',exact:true}).click();
    await page.getByLabel('When to show Enter adds and starts in Kitty',{exact:true}).selectOption(shown?'always':'hidden');
    await until(async()=>await addStart.count()===(shown?1:0),'The toolbar follows Settings');
    await page.keyboard.press('Escape'); await page.locator('#settings-pane-editor').waitFor({state:'detached'});
  };
  // The arrow hides without the cat, whose right-click still opens the same dialog.
  const arrow = page.locator('#toolbar .launch-drop');
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Editor',exact:true}).click();
  const arrowShow = page.getByLabel('When to show Launch options',{exact:true});
  await arrowShow.selectOption('hidden'); await until(async()=>await arrow.count()===0,'The arrow is hidden');
  await shot('launch-arrow-hidden');
  assert.equal(await addStart.count(),1);
  await page.keyboard.press('Escape'); await page.locator('#settings-pane-editor').waitFor({state:'detached'});
  await addStart.click({button:'right'}); await launchDialog.waitFor(); await page.keyboard.press('Escape'); await launchDialog.waitFor({state:'detached'});
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Editor',exact:true}).click();
  await arrowShow.selectOption('always'); await until(async()=>await arrow.count()===1,'The arrow is back');
  await page.keyboard.press('Escape'); await page.locator('#settings-pane-editor').waitFor({state:'detached'});
  await showAddStart(false);
  assert.equal(await page.locator('.composer-hint').textContent(),'Enter starts · Shift+Enter newline');
  await draft.focus(); assert.deepEqual(await editorColours(),green,'The editor stays green with the button hidden');
  await setKitty('Enter adds and starts',false,'enterStarts');
  assert.equal(await page.locator('.composer-hint').textContent(),'Enter adds · Shift+Enter newline');
  assert.equal((await enter('Added with the button hidden')).state,'active');
  await showAddStart(true);
  assert.equal(await addStart.getAttribute('aria-pressed'),'false');
  assert.equal(await launches(),1);
  await setKitty('Enter adds and starts',true,'enterStarts');
  assert.equal(await addStart.getAttribute('aria-pressed'),'true');
  await setKitty('Enter adds and starts',false,'enterStarts');
  // A next-task action gives one task its own model and thinking level, then turns off.
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Editor',exact:true}).click();
  const createPreset = page.getByRole('button',{name:'New preset',exact:true});
  const card = page.getByRole('dialog',{name:/^(New|Edit) preset$/});
  await createPreset.click(); await card.waitFor();
  await page.keyboard.press('Escape'); await card.waitFor({state:'detached'});
  assert.equal(await page.locator('.toolbar-settings-list .action-edit').count(),0);
  await createPreset.click(); await card.getByLabel('Name',{exact:true}).fill('Max');
  await card.getByRole('button',{name:/^Launch model:/}).click();
  await models.getByRole('button',{name:'other/mini',exact:true}).click();
  await card.getByRole('button',{name:/^Launch thinking:/}).click();
  await page.getByRole('dialog',{name:'Launch thinking'}).getByRole('button',{name:'max',exact:true}).click();
  await card.getByRole('button',{name:'Create preset'}).click();
  await place('Max',true);
  await page.getByLabel('When to show Max',{exact:true}).selectOption('starts');
  await shot('next-task-action');
  await place('Launch model',true);
  await until(async()=>(await saved()).toolbar.starts?.length===1 && (await saved()).toolbar.corner.length===2,'The action is saved in the corner');
  const { id: nextId, ...nextSaved } = (await saved()).toolbar.next[0];
  assert.deepEqual(nextSaved,{icon:'rocket',name:'Max',launchThinking:'max',launchModel:'other/mini'});
  await page.getByRole('button',{name:'Edit Max',exact:true}).click();
  await card.getByLabel('Name',{exact:true}).focus(); await page.keyboard.press('Escape');
  assert.ok(await page.getByRole('button',{name:'Edit Max',exact:true}).evaluate(node=>node===document.activeElement),'Escape closes the editor first');
  await page.keyboard.press('Escape'); await page.locator('#settings-pane-editor').waitFor({state:'detached'});
  const max = page.locator('.draft-options .next-action'), hint = page.locator('.composer-hint');
  assert.equal(await max.count(),0,'Hidden while Enter only adds');
  await turnOn(addStart); await max.click();
  assert.equal(await max.getAttribute('aria-pressed'),'mixed');
  assert.equal(await hint.textContent(),'Enter starts · Max · Shift+Enter newline');
  await shot('next-task-on');
  const nextSummary = page.locator('.draft-options .summary');
  assert.equal(await nextSummary.textContent(),'Next only: Maxmini▾');
  assert.match(await nextSummary.getAttribute('aria-label'),/Next only: Max .*Launch model: other\/mini · Launch thinking: max · Judge: Off · Then: Default$/);
  await writeFile(kittyLog,'');
  const strong = await enter('Needs the strong model');
  await until(async()=>await launches()===1,'The task starts');
  assert.deepEqual(JSON.parse((await readFile(kittyLog,'utf8')).trim().split('\n').find(line=>line.includes('"launch"'))).slice(-4),[':--model',':other/mini',':--thinking',':max']);
  await until(async()=>!!(await saved()).taskLaunch?.[strong.id],'The task keeps them for later starts');
  assert.deepEqual((await saved()).taskLaunch[strong.id].options,{launchModel:'other/mini',launchThinking:'max'});
  assert.equal(await max.getAttribute('aria-pressed'),'false','It is off after one task');
  assert.doesNotMatch(await nextSummary.getAttribute('aria-label'),/other\/mini/);
  // Even in add-only mode the task keeps the override. No Kitty launch.
  await max.click(); await addStart.click();
  assert.match(await nextSummary.textContent(),/^Next only: Max/);
  const plain = await enter('Added in blue'); await turnOn(addStart);
  assert.equal(await launches(),1);
  assert.equal(await max.getAttribute('aria-pressed'),'false');
  await until(async()=>!!(await saved()).taskLaunch[plain.id],'Add-only override saved');
  assert.deepEqual((await saved()).taskLaunch[plain.id].options,(await saved()).taskLaunch[strong.id].options);
  await max.click({button:'right'}); await card.waitFor();
  assert.equal(await card.getByLabel('Name',{exact:true}).inputValue(),'Max');
  await card.getByRole('button',{name:/^Launch model:/}).click();
  await models.getByRole('button',{name:'example/org/astra',exact:true}).click();
  await page.keyboard.press('Escape');
  await max.dblclick();
  await until(async()=>(await saved()).pinnedPreset===nextId,'Two fast clicks turn it on');
  assert.equal((await saved()).modelHistory[0].model,'other/mini','A cancelled edit did not reorder the models');
  await page.reload(); await page.locator('#draft[aria-readonly="false"]').waitFor();
  assert.match(await nextSummary.textContent(),/On: Max/);
  await page.getByRole('button',{name:'Assign next task to agent',exact:true}).click();
  assert.equal(await max.count(),0,'Assigning means Enter only adds');
  await page.getByRole('button',{name:'Assign next task to agent',exact:true}).click();
  await page.locator('#toolbar .launch-drop').click();
  await launchDialog.getByRole('button',{name:'New preset',exact:true}).click();
  await card.getByLabel('Name',{exact:true}).fill('Check');
  await card.getByRole('button',{name:/^Start command:/}).click();
  await commandPicker.getByRole('button',{name:'/test',exact:true}).click();
  await card.getByRole('button',{name:'Create preset'}).click();
  await card.waitFor({state:'detached'}); await page.keyboard.press('Escape');
  const check = page.locator('#toolbar .next-action');
  await check.click();
  assert.match(await nextSummary.getAttribute('aria-label'),/Next only: Check .*Then: Max/);
  const once = await enter('Command for one task');
  await until(async()=>await launches()===2,'One-shot launch');
  assert.deepEqual((await saved()).taskLaunch[once.id].options,{kittyStartCommand:'test'});
  assert.match(await nextSummary.textContent(),/On: Max/);
  const pinned = await enter('On resumed');
  await until(async()=>await launches()===3,'Launch with the preset that is on');
  assert.deepEqual((await saved()).taskLaunch[pinned.id].options,(await saved()).taskLaunch[strong.id].options);
  await max.click(); await until(async()=>!(await saved()).pinnedPreset,'A click turns the preset off'); assert.equal(await addStart.getAttribute('aria-pressed'),'true','The cat stays on');
  await check.click({button:'right'}); await card.getByRole('button',{name:'Remove Check',exact:true}).click();
  await page.getByRole('button',{name:'Remove preset',exact:true}).click();
  await until(async()=>(await saved()).toolbar.next.length===1,'Only the command preset is removed');
  assert.deepEqual((await saved()).taskLaunch[once.id].options,{kittyStartCommand:'test'});
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Editor',exact:true}).click();
  await place('Launch model',false); await until(async()=>(await saved()).toolbar.corner.join()===nextId,'Only the action stays in the corner');
  await page.keyboard.press('Escape'); await page.locator('#settings-pane-editor').waitFor({state:'detached'});
  // Another client's edit right after the add is not launched.
  const holdAdd = () => app.evaluate(({ipcMain})=>{
    const backend = ipcMain._invokeHandlers.get('backend');
    ipcMain.removeHandler('backend');
    ipcMain.handle('backend',async(event,op,params)=>{
      const reply = await backend(event,op,params);
      if (op==='add') {
        ipcMain.removeHandler('backend'); ipcMain.handle('backend',backend);
        await new Promise(resolve=>{globalThis.__releaseAdd=resolve;});
      }
      return reply;
    });
  });
  await holdAdd();
  await writeFile(kittyLog,'');
  await draft.fill('Retagged while adding'); await draft.press('Enter');
  await until(()=>app.evaluate(()=>!!globalThis.__releaseAdd),'The add reply is held');
  const raced = tasks().find(note=>note.text==='Retagged while adding');
  call('tag',{id:raced.id,revision:raced.updated_at,tag:'misc'});
  await app.evaluate(()=>{globalThis.__releaseAdd(); delete globalThis.__releaseAdd;});
  await page.locator('#notice').getByText(/was added but not started/).waitFor();
  assert.equal(tasks().find(note=>note.id===raced.id).state,'active');
  assert.equal(await readFile(kittyLog,'utf8'),'');
  await page.getByRole('button',{name:'Dismiss notice',exact:true}).click();
  await addStart.click(); // Later adds must not start by themselves.
  assert.equal(await addStart.getAttribute('aria-pressed'),'false');

  // One option set on the task wins; the others follow the global ones. The editor opens the same dialog.
  await selectTaskAction(page,task.id,'Edit text…');
  const taskEditor = page.getByRole('dialog',{name:`Task ${task.id}`,exact:true}); await taskEditor.getByRole('button',{name:/^Launch options · Start command: None/}).click();
  for (const row of await ownDialog.locator('.launch-row').all()) await row.click({button:'right'});
  await pickOwn('Launch thinking','high');
  assert.deepEqual(await ownDialog.locator('.launch-value').allTextContents(),['Default: /review','Default: org/astra','high','Default: Off']);
  await shot('task-launch-options');
  await page.keyboard.press('Escape'); await taskEditor.getByRole('button',{name:'Launch options · Launch thinking: high',exact:true}).waitFor();
  await until(async()=>JSON.stringify(await own())==='{"launchThinking":"high"}','Only thinking is the task’s own'); await shot('task-launch-editor');
  await page.keyboard.press('Escape'); await taskEditor.waitFor({state:'detached'});
  // A right-click on Start in Kitty holds picks until its dialog starts the task.
  const startWithOptions = async () => {
    await page.getByRole('button',{name:`Actions for task ${task.id}`,exact:true}).click();
    await rowBar.getByRole('button',{name:'Start in Kitty…',exact:true}).click({button:'right'}); await ownDialog.waitFor();
  };
  await startWithOptions(); await pickOwn('Launch thinking','off');
  assert.deepEqual(await ownDialog.locator('.launch-value').allTextContents(),['Default: /review','Default: org/astra','off','Default: Off']);
  await shot('task-start-options'); await ownDialog.getByRole('button',{name:'Cancel',exact:true}).click(); await ownDialog.waitFor({state:'detached'});
  assert.equal(await launches(),0,'Cancel starts nothing');
  await startWithOptions(); assert.deepEqual(await ownDialog.locator('.launch-value').allTextContents(),['Default: /review','Default: org/astra','high','Default: Off'],'Cancel drops the picks');
  // A task changed meanwhile, here its title, neither starts nor saves picks.
  await pickOwn('Launch thinking','off'); const title = current().text;
  execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','edit',String(task.id),'Run something else'],{env});
  await page.locator(`.task-row[data-id="${task.id}"] .task-title`,{hasText:'Run something else'}).waitFor();
  await ownDialog.getByRole('button',{name:'Start in Kitty',exact:true}).click();
  await page.locator('#notice').getByText('Task changed while its launch options were open.').waitFor();
  assert.equal(await launches(),0); assert.deepEqual(await own(),{launchThinking:'high'});
  await page.keyboard.press('Escape'); await ownDialog.waitFor({state:'detached'});
  execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','edit',String(task.id),title],{env});
  await page.locator(`.task-row[data-id="${task.id}"] .task-title`,{hasText:title}).waitFor(); await startWithOptions();
  await page.keyboard.press('Control+Enter'); await ownDialog.waitFor({state:'detached'});
  await until(async()=>await launches()===1,'The task starts with its own thinking level');
  const ownLaunch = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).find(args=>args.includes('launch'));
  assert.deepEqual(ownLaunch.slice(-4),[':--model',':example/org/astra',':--thinking',':high']);
  await writeFile(kittyLog,'');
  const ownButton = rowBar.getByRole('button',{name:'Launch options… · Launch thinking: high',exact:true});
  // A refresh after the start can close the bar.
  await until(async()=>{
    if (!await rowBar.count()) await page.getByRole('button',{name:`Actions for task ${task.id}`,exact:true}).click();
    return await ownButton.evaluate(node=>getComputedStyle(node).backgroundColor,undefined,{timeout:1000}).catch(()=>'')==='rgb(53, 76, 107)';
  },'Options of its own highlight the button');
  await shot('task-launch-action');
  // Commands with the placeholders take the task's own options too, except on a task assigned to an agent.
  const expanded = id => page.evaluate(async target=>(await window.pinote.previewAction(['pi','{launch:model}','{launch:thinking}'],target)).command,{id,revision:tasks().find(note=>note.id===id).updated_at});
  assert.deepEqual(await expanded(task.id),['pi','example/org/astra','high']);
  // The row can show an icon only while its action is active, or only while it is not.
  const rowLaunch = page.locator(`.task-row[data-id="${other.id}"] [data-row-element="launch"]`);
  const showLaunch = async when => {
    await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Actions',exact:true}).click(); await page.getByRole('tab',{name:'Not started',exact:true}).click();
    const actionsPane = page.getByRole('dialog',{name:'Settings',exact:true}), inRow = actionsPane.getByRole('checkbox',{name:'Show Launch options… in row',exact:true});
    const condition = actionsPane.getByRole('combobox',{name:'When to show Launch options… in row',exact:true});
    if (when === undefined) { await condition.selectOption(''); await inRow.uncheck(); assert.ok(await condition.isHidden()); }
    else { await inRow.check(); await condition.selectOption(when); await condition.scrollIntoViewIfNeeded(); await shot(`row-condition-${when}`); }
    await page.keyboard.press('Control+s');
    await until(async()=>{ const { row, when: saves } = (await saved()).taskActions.active; return row.includes('launch')===(when!==undefined) && saves?.launch===when; },'The row condition is saved');
    await page.keyboard.press('Escape'); await actionsPane.waitFor({state:'detached'});
  };
  await showLaunch('active'); await rowLaunch.waitFor({state:'detached'});
  await selectTaskAction(page,other.id,'Launch options…'); await pickOwn('Launch thinking','off');
  await page.keyboard.press('Escape'); await ownDialog.waitFor({state:'detached'});
  await until(async()=>(await saved()).taskLaunch?.[other.id]?.options.launchThinking==='off','The other task has its own options');
  await rowLaunch.waitFor(); await shot('row-launch-active');
  await showLaunch('inactive'); await rowLaunch.waitFor({state:'detached'});
  await showLaunch();
  // Off by default, the start button can show the matching preset, and its options then have a Save button.
  const startIcons = page.locator(`.task-row[data-id="${other.id}"] [data-row-element="kitty"] img`);
  const showPreset = async () => {
    await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Actions',exact:true}).click(); await page.getByRole('tab',{name:'Not started',exact:true}).click();
    const actionsPane = page.getByRole('dialog',{name:'Settings',exact:true}), preset = actionsPane.getByRole('checkbox',{name:'Show Preset icon in row',exact:true}), on = !await preset.isChecked();
    await actionsPane.getByRole('checkbox',{name:'Show Start in Kitty… in row',exact:true}).setChecked(on); await preset.setChecked(on); await shot('preset-icon-setting'); await page.keyboard.press('Control+s');
    await until(async()=>!!(await saved()).taskActions.active.launchIcon===on,'The preset icon setting is saved');
    await page.keyboard.press('Escape'); await actionsPane.waitFor({state:'detached'});
  };
  await showPreset(); await until(async()=>await startIcons.count()===2,'The start button shows the launch options');
  const kittyCalls = await readFile(kittyLog,'utf8'), startButton = startIcons.first().locator('..');
  assert.match(await startButton.getAttribute('title'),/Start in Kitty… · Launch thinking: off; right-click for launch options$/);
  const pickAndSave = async (name) => {
    await startButton.click({button:'right'}); await ownDialog.getByRole('button',{name:/^Launch thinking:/}).click();
    await page.getByRole('dialog',{name:'Launch thinking',exact:true}).getByRole('button',{name,exact:true}).click();
    await shot('launch-save'); await ownDialog.getByRole('button',{name:'Save without starting',exact:true}).click(); await ownDialog.waitFor({state:'detached'});
    await until(()=>startButton.evaluate(node=>node===document.activeElement),'Saving returns the focus to the start button');
  };
  await pickAndSave('Use default: low'); await until(async()=>await startIcons.count()===1 && !(await saved()).taskLaunch?.[other.id],'Following Default shows no second icon');
  await pickAndSave('off'); await until(async()=>await startIcons.count()===2 && (await saved()).taskLaunch?.[other.id]?.options.launchThinking==='off','Saved without a start');
  assert.equal(await readFile(kittyLog,'utf8'),kittyCalls); await shot('preset-icon-row');
  // Like a start, Save keeps no picks for a task changed meanwhile.
  const otherText = tasks().find(note=>note.id===other.id).text, otherTitle = text => page.locator(`.task-row[data-id="${other.id}"] .task-title`,{hasText:text}).waitFor();
  await startButton.click({button:'right'}); await pickOwn('Launch thinking','high');
  execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','edit',String(other.id),'Changed while open'],{env}); await otherTitle('Changed while open');
  await ownDialog.getByRole('button',{name:'Save without starting',exact:true}).click();
  await page.locator('#notice').getByText('Task changed while its launch options were open.').waitFor();
  assert.equal((await saved()).taskLaunch[other.id].options.launchThinking,'off');
  await page.keyboard.press('Escape'); await ownDialog.waitFor({state:'detached'});
  execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','edit',String(other.id),otherText],{env}); await otherTitle(otherText.split('\n')[0]);
  // A preset that the options match gives its icon as soon as it exists.
  const launchIconSrc = await startIcons.last().getAttribute('src');
  await page.locator('#toolbar .launch-drop').click(); await launchDialog.getByRole('button',{name:'New preset',exact:true}).click();
  await card.getByLabel('Name',{exact:true}).fill('No thinking'); await card.getByRole('button',{name:/^Launch thinking:/}).click();
  await page.getByRole('dialog',{name:'Launch thinking',exact:true}).getByRole('button',{name:'off',exact:true}).click();
  await card.getByRole('button',{name:'Create preset'}).click(); await card.waitFor({state:'detached'});
  assert.match(await startButton.getAttribute('title'),/ · Preset: No thinking · Launch thinking: off; /); assert.notEqual(await startIcons.last().getAttribute('src'),launchIconSrc);
  await page.keyboard.press('Escape'); await launchDialog.waitFor({state:'detached'});
  await page.locator('#toolbar .next-action').last().click({button:'right'}); await card.getByRole('button',{name:'Remove No thinking',exact:true}).click();
  await page.getByRole('button',{name:'Remove preset',exact:true}).click(); await card.waitFor({state:'detached'});
  assert.equal(await startIcons.last().getAttribute('src'),launchIconSrc);
  await showPreset(); await startIcons.first().waitFor({state:'detached'});
  assert.deepEqual(await expanded(other.id),['pi','example/org/astra','off']);
  const assign = action => call('agent_action',{id:other.id,revision:tasks().find(note=>note.id===other.id).updated_at,action});
  assign('assign'); assert.deepEqual(await expanded(other.id),['pi','example/org/astra','low'],'An agent task follows the global options');
  // Seen assigned first: otherwise the row from before `assign` passes for the unassigned one.
  const startOther = page.locator(`.task-row[data-id="${other.id}"] [data-row-element="start"]`);
  await startOther.waitFor({state:'detached'}); assign('unassign'); await startOther.waitFor();
  // A duplicate gets a copy.
  const known = new Set(tasks().map(note=>note.id));
  await selectTaskAction(page,other.id,'Duplicate task');
  await until(async()=>{ const copy = tasks().find(note=>!known.has(note.id)); return copy && (await saved()).taskLaunch?.[copy.id]?.options.launchThinking==='off'; },'The duplicate has the same options');
  for (const id of [other.id,tasks().find(note=>!known.has(note.id)).id]) {
    await selectTaskAction(page,id,'Launch options… · Launch thinking: off'); await ownDialog.getByRole('button',{name:/^Launch thinking:/}).click({button:'right'});
    await page.keyboard.press('Escape'); await ownDialog.waitFor({state:'detached'});
  }
  await selectTaskAction(page,task.id,'Launch options… · Launch thinking: high');
  await pickOwn('Launch thinking','Use default: low');
  await page.keyboard.press('Escape'); await ownDialog.waitFor({state:'detached'});
  await until(async()=>!(await own()) && !(await saved()).taskLaunch[other.id],'Following the default leaves the preset tasks untouched');
  // A tag's own model and thinking level replace the global ones for its tasks, and give way to a task's own.
  const tag = other.tag, settings = page.getByRole('dialog',{name:'Settings',exact:true}), tagLaunch = async () => (await saved()).tagLaunch;
  const openTag = async name => {
    await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Tags',exact:true}).click();
    await settings.locator('.tag-list').getByRole('button',{name,exact:true}).click();
  };
  const renameTag = async (from,to) => {
    await openTag(from); await settings.getByLabel('Tag name',{exact:true}).fill(to); await settings.getByRole('button',{name:'Rename tag',exact:true}).click();
    await settings.getByRole('heading',{name:to,exact:true}).waitFor(); await page.keyboard.press('Escape'); await settings.waitFor({state:'detached'});
  };
  await showPreset(); await until(async()=>await startIcons.count()===1,'Following Default shows no second icon');
  await openTag(tag); await settings.getByRole('button',{name:'Launch model: Use default (example/org/astra)',exact:true}).click();
  await models.getByRole('button',{name:'other/mini',exact:true}).click(); await settings.getByRole('button',{name:/^Launch model: other\/mini/}).waitFor();
  await shot('tag-launch'); await page.keyboard.press('Escape'); await settings.waitFor({state:'detached'});
  await until(async()=>!!(await tagLaunch())?.[tag],'The tag has launch options');
  const { launchThinking: level } = (await tagLaunch())[tag]; assert.deepEqual(await tagLaunch(),{[tag]:{launchModel:'other/mini',launchThinking:level}});
  assert.ok(level && level!=='low','The model brings its last thinking level');
  assert.deepEqual(await expanded(other.id),['pi','other/mini',level]);
  // The row shows the preset that the tag's options match, or that they come from the tag.
  await until(async()=>/ · Preset: .+ · From tag /.test(await startButton.getAttribute('title')),'The matching preset is shown');
  assert.doesNotMatch(await startIcons.last().getAttribute('src'),/tag-play/); await shot('tag-launch-preset');
  await selectTaskAction(page,other.id,'Launch options…'); await ownDialog.getByRole('button',{name:`Launch thinking: Use tag default (${level})`,exact:true}).waitFor(); await shot('tag-launch-task');
  await pickOwn('Launch thinking','off'); await until(async()=>(await saved()).taskLaunch?.[other.id]?.options.launchThinking==='off','The task has its own level');
  assert.deepEqual(await expanded(other.id),['pi','other/mini','off']);
  await pickOwn('Launch thinking',`Use tag default: ${level}`); await page.keyboard.press('Escape'); await ownDialog.waitFor({state:'detached'});
  const setLevel = async value => {
    await openTag(tag); await settings.getByRole('button',{name:/^Launch thinking:/}).click(); await page.getByRole('dialog',{name:'Launch thinking',exact:true}).getByRole('button',{name:value,exact:true}).click();
    await page.keyboard.press('Escape'); await settings.waitFor({state:'detached'}); await until(async()=>(await tagLaunch())[tag].launchThinking===value,'The level of the tag is saved');
  };
  await setLevel('minimal'); await until(async()=>/tag-play/.test(await startIcons.last().getAttribute('src')),'Without a match the row shows the tag icon');
  assert.match(await startButton.getAttribute('title'),new RegExp(` · From tag ${tag} · Launch model: other/mini · Launch thinking: minimal; `)); await shot('tag-launch-row');
  await setLevel(level);
  assign('assign'); assert.deepEqual(await expanded(other.id),['pi','example/org/astra','low'],'An agent task follows the global options');
  await startOther.waitFor({state:'detached'}); assign('unassign'); await startOther.waitFor();
  await renameTag(tag,'renamed'); await until(async()=>!!(await tagLaunch())?.renamed && !(await tagLaunch())[tag],'A renamed tag keeps its launch options');
  assert.deepEqual(await expanded(other.id),['pi','other/mini',level]); await renameTag('renamed',tag);
  await openTag(tag); for (const row of ['model','thinking']) await settings.getByRole('button',{name:new RegExp(`^Launch ${row}:`)}).click({button:'right'});
  await page.keyboard.press('Escape'); await settings.waitFor({state:'detached'}); await until(async()=>await tagLaunch()===undefined,'Without options the tag follows Default');
  assert.deepEqual(await expanded(other.id),['pi','example/org/astra','low']);
  await showPreset();
  // An existing task starts with the global launch options too.
  await selectTaskAction(page,task.id,'Start in Kitty…');
  await until(async()=>await launches()===1,'Kitty was asked for a tab with the launch options');
  const optionsLaunch = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).find(args=>args.includes('launch'));
  withOptions(optionsLaunch,task.id);

  // Successful commands and explicit model picks have independent histories.
  await startCommand.click();
  await commandPicker.getByRole('button',{name:'/test',exact:true}).click();
  assert.equal(await thinking.textContent(),'low','An unused command leaves the overrides alone');
  await thinking.click();
  await page.getByRole('dialog',{name:'Launch thinking'}).getByRole('button',{name:'off',exact:true}).click();
  await selectTaskAction(page,task.id,'Start in Kitty…');
  await until(async()=>(await saved()).launchHistory?.[0]?.kittyStartCommand==='test','The command is ranked by successful uses');
  await launchModel.click();
  await models.getByRole('button',{name:'other/mini',exact:true}).click();
  assert.equal(await thinking.textContent(),'max','A preset selection updates the shared model memory');
  await thinking.click({button:'right'});
  await selectTaskAction(page,task.id,'Start in Kitty…');
  await until(async()=>await launches()===3 && (await saved()).modelHistory?.[0]?.model==='other/mini','The new model is launched');

  // A stale task revision reaches the Kitty operation but fails before a tab can open.
  await startCommand.click();
  await commandPicker.getByRole('button',{name:'/review',exact:true}).click();
  await thinking.click();
  await page.getByRole('dialog',{name:'Launch thinking'}).getByRole('button',{name:'high',exact:true}).click();
  await until(async()=>(await saved()).launchThinking==='high','Overrides for a rejected launch saved');
  const rejected = await page.evaluate(async id=>{
    await window.pinote.actionFolder(id);
    return window.pinote.runAction('start-in-kitty',{id,revision:'old'});
  },task.id);
  assert.equal(rejected.error.code,'conflict');
  // The change to high is remembered even though the launch failed. The rejected command is not promoted.
  await page.reload(); await page.locator('#draft[aria-readonly="false"]').waitFor();
  await launchModel.click();
  const astra = models.getByRole('button',{name:'example/org/astra',exact:true});
  await astra.waitFor();
  assert.deepEqual(await models.getByRole('group').locator('.tag-choice').evaluateAll(rows=>rows.map(b=>b.ariaLabel)),
    ['Pi default','other/mini','example/org/astra','example/claude-opus-5-6']);
  assert.equal(await models.locator('.model-level').first().textContent(),'high');
  await astra.click();
  assert.equal(await thinking.textContent(),'off','Astra remembers its latest use across commands');
  await startCommand.click();
  const review = commandPicker.getByRole('button',{name:'/review',exact:true});
  await review.waitFor();
  assert.deepEqual(await commandPicker.getByRole('group').getByRole('button').allTextContents(),['None','Prompt…','/test','/review [--cl] [scope]']);
  await review.click();
  assert.equal(await thinking.textContent(),'off','The command never changes Thinking');
  await startCommand.click();
  await commandPicker.getByRole('button',{name:'/test',exact:true}).click();
  assert.equal(await launchModel.textContent(),'org/astra');
  assert.equal(await thinking.textContent(),'off');
  await startCommand.click(); await review.click();
  await thinking.click();
  await page.getByRole('dialog',{name:'Launch thinking'}).getByRole('button',{name:'low',exact:true}).click();
  // A right-click clears a picker; another restores just that picker, also after a restart or a clear with None.
  await startCommand.click({button:'right'});
  assert.equal(await startCommand.textContent(),'');
  await until(async()=>!(await saved()).kittyStartCommand && (await saved()).clearedLaunch?.kittyStartCommand==='review','The cleared command is saved');
  await page.reload(); await page.locator('#draft[aria-readonly="false"]').waitFor();
  await thinking.click();
  await page.getByRole('dialog',{name:'Launch thinking'}).getByRole('button',{name:'Model default',exact:true}).click();
  assert.equal(await thinking.textContent(),'');
  await startCommand.click({button:'right'});
  assert.equal(await startCommand.textContent(),'/review');
  assert.equal(await thinking.textContent(),'','Restoring the command leaves the other pickers alone');
  await thinking.click({button:'right'});
  assert.equal(await thinking.textContent(),'low');
  assert.equal(await launchModel.textContent(),'org/astra');
  await writeFile(kittyLog,'');
  assert.equal(current().agent_notes.Model,'one/opus:high');
  await launchModel.click({button:'right'});
  await thinking.click();
  await page.getByRole('dialog',{name:'Launch thinking'}).getByRole('button',{name:'Model default',exact:true}).click();
  await startCommand.click({button:'right'});
  await selectTaskAction(page,task.id,'Start in Kitty…');
  await until(async()=>(await readFile(kittyLog,'utf8')).includes('"launch"'),'Start in Kitty returns to the configured prompt');
  assert.equal((await saved()).kittyStartCommand,undefined,'Start flushes a right-click clear before launching');
  const restored = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).find(args=>args.includes('launch'));
  assert.deepEqual(restored.slice(-1),[`:${join(bin,'pi')}`],'Clearing leaves the model to Pi');
  assert.equal(JSON.parse(restored.find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length)).prompt,'Ticket T-1; hidden: none');
  assert.equal((await confirmations()).length,2,'Start in Kitty as shipped needs no confirmation');

  // Opt-in: a task Pi has open in Kitty stays as it is, and a copy without the agent's fields starts instead.
  const duplicates = kittyPane.getByRole('checkbox',{name:'Duplicate open tasks',exact:true});
  const setDuplicates = async on => {
    await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Pi',exact:true}).click();
    await until(async()=>!await duplicates.isDisabled(),'Kitty settings load');
    assert.equal(await duplicates.isChecked(),!on);
    await duplicates.setChecked(on); await page.keyboard.press('Control+s');
    await until(async()=>(await saved()).kittyDuplicateOpen===(on||undefined),'The duplicate setting is saved');
    if (on) { await duplicates.scrollIntoViewIfNeeded(); await shot('kitty-duplicate-open'); }
    await page.keyboard.press('Escape'); await kittyPane.waitFor({state:'detached'});
  };
  {
    // Summaries are opt-in.
    await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Pi',exact:true}).click();
    await kittyPane.getByRole('tab',{name:'Agent tasks',exact:true}).click();
    const summaries = kittyPane.getByRole('checkbox',{name:'Task summaries',exact:true});
    await until(async()=>!await summaries.isDisabled(),'Agent task settings load');
    assert.equal(await summaries.isChecked(),false); await summaries.check();
    await kittyPane.getByRole('button',{name:'Summary model: None',exact:true}).click();
    const search = page.getByRole('searchbox',{name:'Search Pi models',exact:true}); await search.fill('ASTRA');
    const summaryModels = page.getByRole('dialog',{name:'Summary model',exact:true});
    await summaryModels.getByRole('button',{name:/Choose example\/org\/astra and set thinking/}).click();
    const levels = page.getByRole('dialog',{name:'Summary thinking',exact:true});
    await levels.getByRole('button',{name:'high',exact:true}).click();
    const level = kittyPane.getByLabel('Summary thinking',{exact:true});
    assert.equal(await level.inputValue(),'high');
    await page.keyboard.press('Control+s');
    await until(async()=>{ const s=await saved(); return s.taskSummaries===true&&s.summaryModel==='example/org/astra'&&s.summaryThinking==='high'; },'Summary model and thinking saved together');
    await kittyPane.getByRole('tab',{name:'Start in Kitty',exact:true}).click();
    await page.keyboard.press('Escape'); await kittyPane.waitFor({state:'detached'});
  }
  {
    // Work on an ordinary task is timed and summarized when its preview opens.
    const worked = note('agent','create','--text=Summarize me','--tag=work'), file = join(root,'worked.jsonl'), at = Date.now()-60_000;
    await writeFile(file, JSON.stringify({type:'message',timestamp:new Date(at).toISOString(),message:{role:'assistant',stopReason:'stop',content:'All fixed.'}})+'\n');
    LocalStore.recordRun(call('handshake',{}).database,{id:'run',task:worked.id,file,started:at-845_000,finished:at,usd:0.123});
    await page.locator(`.task-row[data-id="${worked.id}"]`).waitFor();
    await selectTaskAction(page,worked.id,'Open task');
    const details = page.locator('.review-page');
    const retry = details.getByRole('button',{name:'Retry summary',exact:true}); await retry.waitFor();
    assert.match(await details.locator('.run-time.final').textContent(),/^00:14:05 · finished /);
    assert.equal(await details.locator('.run-cost').textContent(),'≈$0.123');
    await writeFile(join(root,'answer'),JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Build fixed.\n\nVerification: tests pass\n'}]}})+'\n');
    await retry.click(); await details.getByText('Build fixed.').waitFor();
    await details.locator('.summary-status').waitFor({state:'detached'});
    assert.match(await readFile(join(root,'pi-args'),'utf8'),/--thinking high/);
    await shot('ordinary-summary');
    await page.keyboard.press('Escape'); await details.waitFor({state:'detached'});
    const { id, updated_at: revision } = note('agent','get',String(worked.id));
    call('transition',{id,revision,state:'active',action:'rm'});
  }
  {
    // A task with Judge on is judged once its agent stopped.
    await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Pi',exact:true}).click();
    await kittyPane.getByRole('tab',{name:'Agent tasks',exact:true}).click();
    const judgeRow = kittyPane.getByRole('button',{name:'Judge model: None',exact:true});
    const merges = kittyPane.getByRole('checkbox',{name:'Merge approved PRs',exact:true}), ends = name => kittyPane.getByRole('radio',{name,exact:true});
    await until(async()=>!await judgeRow.isDisabled(),'Agent task settings load'); assert.ok(await merges.isDisabled(),'Only a judge approves'); await judgeRow.click();
    await page.getByRole('dialog',{name:'Judge model',exact:true}).getByRole('button',{name:'example/org/astra',exact:true}).click();
    await merges.click({force:true}); await ends('Done').check({force:true}); await page.keyboard.press('Control+s');
    await until(async()=>{ const { judgeModel, judgeMergesSince, judgeMarksDone } = await saved(); return judgeModel==='example/org/astra' && judgeMergesSince>Date.now()-60_000 && judgeMarksDone; },'Judge settings saved');
    await ends('Agent complete').scrollIntoViewIfNeeded(); await shot('judge-model');
    await merges.click({force:true}); await ends('Agent complete').check({force:true}); await page.keyboard.press('Control+s');
    await until(async()=>{ const state = await saved(); return !('judgeMergesSince' in state) && !('judgeMarksDone' in state); },'The defaults are not saved');
    await kittyPane.getByRole('tab',{name:'Start in Kitty',exact:true}).click();
    await page.keyboard.press('Escape'); await kittyPane.waitFor({state:'detached'});
    const judged = note('agent','create','--text=Judge me','--tag=work'), file = join(root,'judged.jsonl'), at = Date.now()-60_000, database = call('handshake',{}).database;
    call('transition',{id:judged.id,revision:judged.updated_at,state:'active',action:'start'});
    await writeFile(file, JSON.stringify({type:'message',timestamp:new Date(at).toISOString(),message:{role:'assistant',stopReason:'stop',content:'All fixed.'}})+'\n');
    await page.locator(`.task-row[data-id="${judged.id}"]`).waitFor();
    await selectTaskAction(page,judged.id,'Launch options…');
    const own = page.getByRole('dialog',{name:'Launch options for this task',exact:true}), judge = own.getByRole('button',{name:/^Judge: /});
    assert.equal(await judge.getAttribute('aria-label'),'Judge: Use default (Off)');
    await judge.click(); assert.match(await judge.getAttribute('aria-label'),/^Judge: On/);
    await judge.click(); assert.match(await judge.getAttribute('aria-label'),/^Judge: Off/);
    await judge.click(); await shot('judge-switch'); await page.keyboard.press('Escape'); await own.waitFor({state:'detached'});
    await until(async()=>(await saved()).taskLaunch?.[judged.id]?.options.launchJudge===true,'The switch is saved');
    // Pi also tries again while the database is locked.
    const record = run => until(async()=>{ LocalStore.recordRun(database,run); return true; },'The run is recorded');
    const says = text => writeFile(join(root,'answer'),JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',usage:{cost:{total:0.015}},content:[{type:'text',text}]}})+'\n');
    await says('{"reason":"The person has to choose a color.","verdict":"needs_user"}');
    await record({id:'judged',task:judged.id,file,started:at-1000,finished:at,usd:0.1}); await until(async()=>{ LocalStore.recordStop(database,judged.id,'judged'); return true; },'The stop is recorded');
    const icon = page.locator(`.task-row[data-id="${judged.id}"] .verdict`); await icon.waitFor();
    assert.equal(await icon.getAttribute('title'),'Judge: Needs you\nThe person has to choose a color.');
    await shot('judge-row'); await says('All fixed.');
    await selectTaskAction(page,judged.id,'Open task');
    const line = page.locator('.review-page .verdict-line'); await line.waitFor();
    assert.equal(await line.textContent(),'Judge: Needs you. The person has to choose a color.');
    assert.match(await line.getAttribute('title'),/^example\/org\/astra · high thinking · \$0\.015 · /); await shot('judge-page');
    assert.equal(note('agent','get',String(judged.id)).state,'in_progress','Needs you leaves it open');
    await page.keyboard.press('Escape'); await page.locator('.review-page').waitFor({state:'detached'});
    await record({id:'next',task:judged.id,file,started:at+1000,finished:null,usd:null});
    await page.locator(`.task-row[data-id="${judged.id}"] .verdict.outdated`).waitFor();
    // With nothing left it waits for the user as Agent complete. Changes go to its session, and it can be accepted.
    await says('{"reason":"All of it is done.","verdict":"finished"}');
    await appendFile(file, JSON.stringify({type:'message',timestamp:new Date(at+1500).toISOString(),message:{role:'assistant',stopReason:'stop',content:'It is blue.'}})+'\n');
    await record({id:'next',task:judged.id,file,started:at+1000,finished:at+2000,usd:null}); await until(async()=>{ LocalStore.recordStop(database,judged.id,'next'); return true; },'The stop is recorded');
    const review = page.locator(`.task-row[data-id="${judged.id}"]`).getByRole('button',{name:`Review — Agent complete: task ${judged.id}`,exact:true}); await review.waitFor(); await shot('judge-complete-row');
    await says('It is blue.'); await review.click();
    const pane = page.locator('.review-page'), card = pane.locator('.judge-card'); await card.waitFor(); await shot('judge-complete-page');
    assert.match(await card.textContent(),/^Judge: Finished. All of it is done.MergedNo PR.Sent backNeverJudge/);
    await pane.getByRole('button',{name:'Request changes',exact:true}).click(); await pane.locator('.review-reply textarea').fill('Make it green'); await shot('judge-complete-changes');
    await pane.getByRole('button',{name:'Cancel',exact:true}).click();
    await pane.getByRole('button',{name:'Accept & mark Done',exact:true}).click(); await pane.waitFor({state:'detached'});
    assert.equal(note('agent','get',String(judged.id)).state,'done');
  }
  const activeIds = () => call('snapshot',{view:'active'}).notes.map(note=>note.id);
  // Its environment names the database, as Pi's does.
  holder = spawn('sleep',['600'],{env,stdio:'ignore'});
  const heldPane = user_vars => JSON.stringify([{tabs:[{windows:[{id:7,user_vars,foreground_processes:[{cmdline:['/bin/sh','-c']},{pid:holder.pid,cmdline:['pi']}]}]}]}]);
  {
    const launched = async () => {
      await writeFile(kittyLog,''); await selectTaskAction(page,task.id,'Start in Kitty…');
      await until(async()=>(await readFile(kittyLog,'utf8')).includes('"launch"'),'Start in Kitty opens a tab');
      const args = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).find(args=>args.includes('launch'));
      await until(async()=>await page.locator(`[data-id="${task.id}"] button:disabled`).count()===0,'The launch settles');
      return { cwd: args.find(arg=>arg.startsWith('--cwd=')), request: JSON.parse(args.find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length)), args };
    };
    const known = activeIds();
    await writeFile(env.TEST_KITTY_LS,heldPane({pinote_task:String(task.id)}));
    assert.equal((await launched()).request.task_id,task.id,'Off by default');
    await writeFile(kittyLog,''); await selectTaskAction(page,task.id,'Go to Kitty tab');
    await until(async()=>(await readFile(kittyLog,'utf8')).includes('"focus-window","--match=id:7"'),'Go to Kitty tab focuses the pane holding the task');
    // A shown task number does the same.
    const showId = async on => {
      await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Actions',exact:true}).click();
      await page.getByRole('tab',{name:'In progress',exact:true}).click();
      await page.getByRole('checkbox',{name:'Show Task ID in row',exact:true}).setChecked(on); await page.keyboard.press('Control+s');
      await until(async()=>!!(await saved()).taskActions?.in_progress.row.includes('task-id')===on,'The task number setting is saved');
      await page.keyboard.press('Escape'); await page.getByRole('tab',{name:'In progress',exact:true}).waitFor({state:'detached'});
    };
    await showId(true); await writeFile(kittyLog,'');
    await page.getByRole('button',{name:`Task ${task.id}: Go to Kitty tab`,exact:true}).click();
    await until(async()=>(await readFile(kittyLog,'utf8')).includes('"focus-window","--match=id:7"'),'The task number focuses the pane');
    await shot('task-id-focus'); await showId(false);
    await writeFile(env.TEST_KITTY_LS,'[]'); await selectTaskAction(page,task.id,'Go to Kitty tab');
    await page.getByText(`Task #${task.id} is not open in a running Pi in Kitty.`).waitFor();
    await setDuplicates(true);
    await writeFile(env.TEST_KITTY_LS,heldPane({pinote_task:String(other.id)}));
    assert.equal((await launched()).request.task_id,task.id,'A task open nowhere starts itself');
    assert.deepEqual(activeIds(),known);
    await writeFile(env.TEST_KITTY_LS,heldPane({pinote_task:String(task.id)}));
    const before = current(), { cwd, request, args } = await launched();
    assert.equal(activeIds().length,known.length+1);
    const copy = note('agent','get',String(activeIds().find(id=>!known.includes(id))));
    assert.deepEqual([request.task_id,request.updated_at,cwd],[copy.id,copy.updated_at,`--cwd=${project}`]);
    assert.deepEqual([copy.text,copy.tag,copy.state,copy.agent_notes],['Run me','work','in_progress',{Model:'one/opus:high'}]);
    assert.deepEqual(args.slice(-1),[`:${join(bin,'pi')}`]);
    assert.deepEqual(current(),before,'The open task is unchanged');
    await setDuplicates(false);
    await writeFile(env.TEST_KITTY_LS,'[]');
    call('transition',{id:copy.id,revision:copy.updated_at,state:copy.state,action:'rm'});
    await page.locator(`[data-id="${copy.id}"]`).waitFor({state:'detached'});
  }

  // A saved action is tried from its editor, and duplicated as a new one that is confirmed like any other.
  await editAction();
  await writeFile(kittyLog,'');
  await editing.getByRole('button',{name:`Test run: run the saved action for task #${task.id} now, without starting the task`,exact:true}).click();
  await until(async()=>(await readFile(kittyLog,'utf8')).includes('"launch"'),'The test run asked Kitty for a tab');
  await editing.getByRole('button',{name:'Duplicate Fail loudly…',exact:true}).click();
  await editor.getByRole('button',{name:'Remove tag work',exact:true}).waitFor();
  // The copy starts in the rows of its original. Ctrl+S in the editor saves the action.
  assert.ok(await editor.getByRole('group',{name:'Show in row',exact:true}).getByRole('checkbox',{name:'Not started',exact:true}).isChecked());
  await editor.getByRole('textbox',{name:'Name',exact:true}).focus(); await page.keyboard.press('Control+s');
  await pane.getByRole('button',{name:'Edit Fail loudly copy…',exact:true}).waitFor();
  assert.equal((await confirmations()).length,3);
  const [original, copy] = (await saved()).customActions;
  assert.notEqual(copy.id,original.id); assert.deepEqual({ ...copy, id:original.id, name:original.name },original);
  await until(async()=>(await saved()).taskActions.active.row.includes(`custom:${copy.id}`),'The copy is saved in the row of its original');
  await pane.getByRole('button',{name:'Edit Fail loudly copy…',exact:true}).click();
  const copied = page.getByRole('region',{name:'Edit Fail loudly copy',exact:true});
  await copied.getByRole('button',{name:'Delete Fail loudly copy…',exact:true}).click();
  await page.getByRole('dialog',{name:'Delete custom action',exact:true}).getByRole('button',{name:'Delete action',exact:true}).click();
  await until(async()=>(await saved()).customActions.length===1,'The copy is deleted');
  await copied.waitFor({state:'detached'});
  // Deleting an action removes its placements.
  await pane.getByRole('button',{name:'Edit Fail loudly…',exact:true}).click();
  await editing.getByRole('button',{name:'Delete Fail loudly…',exact:true}).click();
  await page.getByRole('dialog',{name:'Delete custom action',exact:true}).getByRole('button',{name:'Delete action',exact:true}).click();
  await until(async()=>!(await saved()).customActions,'The action is deleted');
  assert.equal(JSON.stringify(await saved()).includes('custom:'),false);
  assert.equal((await confirmations()).length,3,'Deleting needs no confirmation of a command');
  // As above: the list is drawn again once the editor has closed.
  await editing.waitFor({state:'detached'});
  await pane.getByRole('button',{name:'New custom action…',exact:true}).waitFor();
  assert.equal(await pane.getByRole('button',{name:'Edit Fail loudly…',exact:true}).count(),0);
  // Start in Kitty is edited like a custom action: it keeps its place, runs its own command and prompt, and resets to Pi.
  await pane.getByRole('button',{name:'Edit Start in Kitty…',exact:true}).click();
  const kitty = page.getByRole('region',{name:'Edit Start in Kitty',exact:true});
  assert.equal(await kitty.getByRole('textbox',{name:/^Command/}).inputValue(),'pi');
  assert.equal(await kitty.getByRole('button',{name:/^Reset Start in Kitty/}).count(),0);
  // Saved as shipped, it stays the built-in: nothing is stored or confirmed.
  await kitty.getByRole('button',{name:'Save custom action',exact:true}).click();
  await kitty.waitFor({state:'detached'});
  assert.equal((await saved()).customActions,undefined); assert.equal((await confirmations()).length,3);
  await pane.getByRole('button',{name:'Edit Start in Kitty…',exact:true}).click();
  await kitty.getByRole('textbox',{name:/^Command/}).fill(['show','%s','{folder}','--model','{field:Ticket|none}','--effort','{field:Ticket2}','{state}'].join('\n'));
  await kitty.getByRole('textbox',{name:/^Draft prompt/}).fill('Ticket {field:Ticket} is {state}, {field:Ticket2|unset}');
  await kitty.getByRole('button',{name:'Save custom action',exact:true}).scrollIntoViewIfNeeded();
  await shot('start-in-kitty-editor');
  await kitty.getByRole('button',{name:'Save custom action',exact:true}).click();
  await kitty.waitFor({state:'detached'});
  assert.equal((await confirmations()).length,4);
  assert.deepEqual((await saved()).customActions.map(saved=>saved.id),['start-in-kitty']);
  assert.equal(JSON.stringify(await saved()).includes('custom:'),false);
  await page.keyboard.press('Escape'); await pane.waitFor({state:'detached'});
  await writeFile(kittyLog,'');
  await selectTaskAction(page,task.id,'Start in Kitty…');
  await until(async()=>(await readFile(kittyLog,'utf8')).includes('"launch"'),'Kitty was asked for a tab by the edited Start in Kitty');
  const started = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).find(args=>args.includes('launch'));
  assert.deepEqual(started.slice(started.indexOf('sh',started.indexOf('/bin/sh')+3)+1),[join(bin,'show'),'%s',project,'--model','T-1','in_progress'].map(part=>`:${part}`));
  assert.equal(JSON.parse(started.find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length)).prompt,'Ticket T-1 is in_progress, unset');
  await setDuplicates(true); await writeFile(env.TEST_KITTY_LS,heldPane({pinote_task:String(task.id)}));
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Actions',exact:true}).click();
  await pane.getByRole('button',{name:'Edit Start in Kitty…',exact:true}).click();
  // A test run is for the previewed task, never a copy.
  const beforeTest = activeIds(); await writeFile(kittyLog,'');
  await kitty.getByRole('button',{name:`Test run: run the saved action for task #${task.id} now, without starting the task`,exact:true}).click();
  await until(async()=>(await readFile(kittyLog,'utf8')).includes('"launch"'),'The test run asked Kitty for a tab');
  assert.deepEqual(activeIds(),beforeTest);
  await writeFile(env.TEST_KITTY_LS,'[]');
  await kitty.getByRole('button',{name:'Reset Start in Kitty to default…',exact:true}).click();
  await page.getByRole('dialog',{name:'Reset Start in Kitty',exact:true}).getByRole('button',{name:'Reset action',exact:true}).click();
  await until(async()=>!(await saved()).customActions,'Start in Kitty is reset');
  await kitty.waitFor({state:'detached'});
  await pane.getByRole('button',{name:'New custom action…',exact:true}).waitFor();
  // Leaving the editor with changes asks first.
  await pane.getByRole('button',{name:'New custom action…',exact:true}).click();
  await editor.getByRole('textbox',{name:'Name',exact:true}).fill('Unsaved');
  await page.keyboard.press('Escape');
  await page.getByRole('dialog',{name:'Discard changes?',exact:true}).getByRole('button',{name:'Discard changes',exact:true}).click();
  await editor.waitFor({state:'detached'});

  // The task's saved values reach the command.
  await pane.getByRole('button',{name:'Edit Start in Kitty…',exact:true}).click();
  await kitty.getByRole('button',{name:'Choose icon…',exact:true}).click();
  await icons.getByRole('searchbox',{name:'Search icons'}).fill('pi-child');
  await icons.getByRole('button',{name:'pi child',exact:true}).click();
  await until(()=>kitty.locator('img[src$="/pi-child.svg"]').evaluate(img=>img.naturalWidth>0),'Pi child icon loaded');
  await kitty.getByRole('textbox',{name:/^Command/}).fill('pi\n--model\n{field:Model}\n{field:Child}');
  // The launch arguments work independently of passing the task to Pi.
  await kitty.getByRole('checkbox',{name:/^Pass PINOTE_LAUNCH_TASK/}).uncheck();
  await kitty.getByRole('button',{name:'Save custom action',exact:true}).click();
  await kitty.waitFor({state:'detached'});
  await page.keyboard.press('Escape'); await pane.waitFor({state:'detached'});
  await page.getByRole('button',{name:/^New-task tag:/}).click();
  await page.getByRole('dialog',{name:'New-task tag'}).locator('[data-tag="work"]').click();
  for (const child of [true,false]) {
    const text = child ? 'Child task' : 'Normal task';
    await page.locator('#draft').click();
    await page.keyboard.type(text); await page.keyboard.press('Enter');
    const row = page.locator('.task-row',{hasText:text});
    const id = await row.getAttribute('data-id');
    await page.locator('#draft .cm-placeholder').waitFor();
    if (child) note('agent','update',id,'--expected-updated-at',note('agent','get',id).updated_at,'--set-json',JSON.stringify({ Child:'--pi-child' }));
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await writeFile(kittyLog,'');
    // A saved pre-picker Start command gets the overrides for this launch only.
    const before = (await saved()).customActions, confirmed = (await confirmations()).length;
    if (child) {
      await launchModel.click();
      await models.getByRole('button',{name:'example/claude-opus-5-6',exact:true}).click();
      assert.match(await launchModel.getAttribute('title'),/^Launch model: example\/claude-opus-5-6 /);
      await thinking.click();
      await page.getByRole('dialog',{name:'Launch thinking'}).getByRole('button',{name:'low',exact:true}).click();
    } else {
      await launchModel.click({button:'right'});
      await thinking.click({button:'right'});
    }
    await selectTaskAction(page,Number(id),'Start in Kitty…');
    await until(async()=>(await readFile(kittyLog,'utf8')).includes('"launch"'),'Kitty launch for '+text);
    const launch = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).find(args=>args.includes('launch'));
    assert.ok(!launch.some(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')));
    const args = child ? ['--pi-child','--model','example/claude-opus-5-6','--thinking','low'] : [];
    assert.deepEqual(launch.slice(launch.indexOf('sh',launch.indexOf('/bin/sh')+3)+1),[join(bin,'pi'),...args].map(arg=>':'+arg));
    assert.deepEqual((await saved()).customActions,before);
    assert.equal((await confirmations()).length,confirmed);
    const item = note('agent','get',id);
    assert.equal(item.agent_notes.Model,undefined);
    const preview = await page.evaluate(({command,target})=>window.pinote.previewAction(command,target,true),
      {command:before[0].command,target:{id:item.id,revision:item.updated_at}});
    assert.deepEqual(preview.command,['pi',...args]);
  }
  // Resume uses the selected session, not the edited Start command, and hands it this task without a prompt.
  const one = 'a1234567-89ab-4cde-8fab-0123456789ab', two = 'b1234567-89ab-4cde-8fab-0123456789ab';
  const resumeTask = (...sessions) => {
    let item = note('agent','create','--text=Resume me','--tag=work');
    for (const session of sessions) item = note('agent','start',String(item.id),'--expected-updated-at',item.updated_at,'--pi-session-id',session);
    call('transition',{id:item.id,revision:item.updated_at,state:item.state,action:'reset'});
    return note('agent','get',String(item.id));
  };
  await thinking.click();
  await page.getByRole('dialog',{name:'Launch thinking'}).getByRole('button',{name:'high',exact:true}).click();
  const single = resumeTask(one), multiple = resumeTask(one,two);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  // A poll during the external fixture writes can show a still-working
  // revision. Wait for both resets before choosing an action on that snapshot.
  for (const item of [single, multiple]) await page.locator(`.task-row:not(.progress)[data-id="${item.id}"]`).waitFor();
  const picker = page.getByRole('dialog',{name:'Resume in Kitty',exact:true});
  for (const item of [single, multiple]) {
    await writeFile(kittyLog,'');
    await selectTaskAction(page,item.id,'Resume in Kitty…');
    if (item === multiple) {
      const first = picker.getByRole('button',{name:`Resume Pi session ${one}`,exact:true});
      await first.waitFor();
      assert.ok(await picker.getByText(two,{exact:true}).isVisible());
      await page.keyboard.press('Escape'); await picker.waitFor({state:'detached'});
      assert.equal(await readFile(kittyLog,'utf8'),'');
      await selectTaskAction(page,item.id,'Resume in Kitty…');
      await first.click();
    }
    await until(async()=>(await readFile(kittyLog,'utf8')).includes('"launch"'),'Resume in Kitty asked for a tab');
    const launches = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).filter(args=>args.includes('launch'));
    assert.equal(launches.length,1);
    assert.deepEqual(launches[0].slice(-3),[`:${join(bin,'pi')}`,':--session',':'+one]);
    assert.ok(launches[0].includes('--cwd='+project));
    assert.deepEqual(JSON.parse(launches[0].find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length)),
      { task_id:item.id,updated_at:item.updated_at,resume:one });
    assert.deepEqual(note('agent','get',String(item.id)),item);
  }
  // The plug marks a started task whose Pi is gone and resumes its last session without asking which.
  const lostTask = note('agent','start',String(multiple.id),'--expected-updated-at',multiple.updated_at);
  const carried = 'c1234567-89ab-4cde-8fab-0123456789ab';
  const openTask = (pid,moved=false) => {
    const db = new DatabaseSync(join(env.XDG_DATA_HOME,'pinote/notes.db.local.db'));
    db.exec('PRAGMA busy_timeout=2000');
    db.exec('DELETE FROM task_sessions');
    for (const [session,used] of [[carried,2],[one,1]]) db.prepare('INSERT OR REPLACE INTO task_sessions VALUES(?,?,?,?,NULL,1,?)').run(lostTask.id,session,iconFile,pid,used);
    if (moved) db.prepare('INSERT INTO task_sessions VALUES(?,?,?,?,NULL,1,3)').run(single.id,carried,iconFile,process.pid);
    db.close();
  };
  LocalStore.open(join(env.XDG_DATA_HOME,'pinote/notes.db'),true).close();
  openTask(process.pid);
  const plug = page.locator('.lost-session'), lostRow = page.locator(`.task-row.progress[data-id="${lostTask.id}"]`);
  await lostRow.waitFor(); assert.equal(await plug.count(),0);
  // A running Pi moved the session to another task: a second copy opens only when confirmed.
  openTask(2147483647,true);
  await lostRow.getByRole('button',{name:`Pi session still open without task ${lostTask.id} — resume in Kitty…`,exact:true}).waitFor();
  await writeFile(kittyLog,'');
  await plug.click();
  const second = page.getByRole('dialog',{name:'Session still open',exact:true});
  await second.getByRole('button',{name:'Open second copy',exact:true}).waitFor();
  await shot('live-session');
  await page.keyboard.press('Escape'); await second.waitFor({state:'detached'});
  assert.doesNotMatch(await readFile(kittyLog,'utf8'),/"launch"/);
  openTask(2147483647);
  await lostRow.getByRole('button',{name:`Pi session closed — resume task ${lostTask.id} in Kitty`,exact:true}).waitFor();
  assert.equal(await plug.count(),1);
  assert.equal(await plug.getAttribute('aria-label'),`Pi session closed — resume task ${lostTask.id} in Kitty`);
  await until(()=>plug.locator('img').evaluate(img=>img.naturalWidth>0),'plug icon loaded');
  assert.ok(await lostRow.locator('.task-content').evaluate(content=>content.scrollWidth<=content.clientWidth),'the plug fits a narrow row');
  await shot('lost-session');
  await writeFile(kittyLog,'');
  await plug.click();
  await until(async()=>(await readFile(kittyLog,'utf8')).includes('"launch"'),'the plug asked for a tab');
  assert.equal(await picker.count(),0);
  const reopened = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).find(args=>args.includes('launch'));
  assert.deepEqual(reopened.slice(-3),[`:${join(bin,'pi')}`,':--session',':'+carried]);
  assert.equal(JSON.parse(reopened.find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length)).draft,'continue');
  openTask(process.pid);
  await plug.waitFor({state:'detached'});
  // A watcher alert waits on the row. Its icon hands it to the running Pi, or resumes a closed one without a draft.
  {
    const settingsFile = join(env.PI_CODING_AGENT_DIR,'pi-note.json'), settings = await readFile(settingsFile,'utf8'), script = join(root,'build-status.mjs');
    await writeFile(script,`#!${process.execPath}\nimport {readFileSync} from 'node:fs'; const {value}=JSON.parse(readFileSync(0,'utf8'));\nconsole.log(JSON.stringify({state:'failed',notification:{key:'build'+value,message:'Build failed'}}));\n`,{mode:0o700});
    await writeFile(settingsFile,JSON.stringify({...JSON.parse(settings),fieldWatchers:[{path:script,enabled:true,fields:['Build']}]}));
    const flagged = note('agent','get',String(lostTask.id));
    note('agent','update',String(flagged.id),'--expected-updated-at',flagged.updated_at,'--set-json',JSON.stringify({Build:'queued'}));
    const alertIcon = text => lostRow.getByRole('button',{name:`Build failed — ${text} · task ${lostTask.id}`,exact:true}), nobody = alertIcon('nobody works on it, choose an agent');
    const choose = async (icon,name) => { await icon.click(); await page.locator('.alert-choice',{hasText:name}).click(); };
    await nobody.waitFor({timeout:45_000}); await shot('watcher-alert');
    // An agent still in its turn may be fixing it already: the alert waits for the turn to end.
    const turn = working => LocalStore.recordTurn(join(env.XDG_DATA_HOME,'pinote/notes.db'),working);
    turn(true); await nobody.waitFor({state:'detached'});
    turn(false); await nobody.waitFor();
    const agentTasks = async change => {
      await page.getByRole('button',{name:'Settings',exact:true}).first().click(); await page.locator('#settings-tab-kitty').click(); await page.locator('#pi-tab-3').click();
      await change(name => page.locator('.setting-row',{hasText:name}).locator('input').first());
      await page.getByText('Autosave on: all changes saved.').filter({visible:true}).waitFor(); await page.keyboard.press('Escape'); await page.locator('#settings-tab-kitty').waitFor({state:'detached'});
    };
    await agentTasks(async input => { assert.equal(await input('Alert tab name').inputValue(),'Pinote alerts'); await input('Alert tab name').fill('[alerts] Watcher'); await shot('alert-tab-name'); });
    // The first use asks for a model, then opens the alert session once and queues the alert.
    await writeFile(kittyLog,'');
    await choose(nobody,'Send to alert session');
    const alertModels = page.getByRole('dialog',{name:'Alert session model',exact:true});
    await alertModels.getByRole('button',{name:/Choose example\/org\/astra and set thinking · high/}).click();
    await page.getByRole('dialog',{name:'Alert session thinking',exact:true}).getByRole('button',{name:'minimal',exact:true}).click();
    await shot('alert-setup');
    await page.getByRole('dialog',{name:'Alert session',exact:true}).getByRole('button',{name:'Send alert',exact:true}).click();
    const queued = alertIcon('next in the alert session’s queue'); await queued.waitFor();
    const logged = async command => (await readFile(kittyLog,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)).filter(args=>args.includes(command));
    await until(async()=>(await logged('launch')).length===1,'the alert session opened in Kitty');
    const [session] = await logged('launch');
    assert.ok(session.includes('--tab-title=[alerts] Watcher') && session.includes(':PINOTE_ALERT_SESSION=1') && session.includes(`:XDG_STATE_HOME=${env.XDG_STATE_HOME}`) && session.includes(':--model'),session.join(' '));
    assert.equal(session[session.indexOf(':--thinking')+1],':minimal');
    assert.equal((await saved()).summaryThinking,'high','Alert thinking does not change Summary');
    // Its Pi takes the alert and asks: the line above the composer leads to its tab.
    const states = join(env.XDG_STATE_HOME), store = (await readdir(states,{recursive:true})).find(name=>/field-events\/[^/]+\/state\.db$/.test(name));
    const db = new DatabaseSync(join(states,store)); db.exec('PRAGMA busy_timeout=5000');
    db.prepare('UPDATE fw_alert_session SET pid=?,identity=NULL,starting=0').run(process.pid);
    db.exec("UPDATE fw_alert_jobs SET state='needs_you',note='Keep which side?'"); db.close();
    const listing = await readFile(env.TEST_KITTY_LS,'utf8').catch(()=>undefined);
    await writeFile(env.TEST_KITTY_LS,JSON.stringify([{tabs:[{windows:[{id:42,foreground_processes:[{pid:process.pid,cmdline:['pi']}]}]}]}]));
    await page.locator('.alert-part',{hasText:'asks you'}).waitFor(); await shot('alert-asks');
    await page.getByRole('button',{name:'Answer the alert session in Kitty',exact:true}).click();
    await until(async()=>(await logged('focus-window')).some(args=>args.includes('--match=id:42')),'the line opened the session');
    if (listing === undefined) await rm(env.TEST_KITTY_LS); else await writeFile(env.TEST_KITTY_LS,listing);
    // The user gives it to the task's own agent instead.
    await writeFile(kittyLog,'');
    await choose(alertIcon('the alert session needs your answer'),'Wake the task’s own agent');
    await lostRow.getByRole('button',{name:`Build failed — waiting for the agent on task ${lostTask.id}`,exact:true}).and(page.locator(':disabled')).waitFor(); await shot('watcher-alert-waiting');
    assert.doesNotMatch(await readFile(kittyLog,'utf8'),/"launch"/,'A running Pi needs no new tab');
    openTask(2147483647);
    await choose(nobody,'Wake the task’s own agent');
    await until(async()=>(await readFile(kittyLog,'utf8')).includes('"launch"'),'the alert resumed the closed session');
    const woken = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).find(args=>args.includes('launch'));
    assert.equal(JSON.parse(woken.find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length)).draft,undefined);
    // 'Send all alerts' sends a new one without a click, until it is turned off. The one given to the own agent stays there.
    const sendAll = () => agentTasks(input => input('Send all alerts').click({force:true}));
    const jobs = () => { const db = new DatabaseSync(join(states,store),{readOnly:true}); try { return db.prepare('SELECT state FROM fw_alert_jobs').all().map(({state})=>state); } finally { db.close(); } };
    const build = value => { const task = note('agent','get',String(lostTask.id)); note('agent','update',String(task.id),'--expected-updated-at',task.updated_at,'--set-json',JSON.stringify({Build:value})); };
    // With Judge on, too: the judge waits until it is fixed.
    await selectTaskAction(page,lostTask.id,/^Launch options…/);
    const own = page.getByRole('dialog',{name:'Launch options for this task',exact:true}); await own.getByRole('button',{name:/^Judge: /}).click();
    await page.keyboard.press('Escape'); await own.waitFor({state:'detached'});
    await until(async()=>(await saved()).taskLaunch?.[lostTask.id]?.options.launchJudge===true,'The Judge switch is saved');
    await sendAll(); await page.waitForTimeout(6000); assert.deepEqual(jobs(),[]);
    build('second'); await alertIcon('next in the alert session’s queue').waitFor({timeout:45_000});
    await sendAll(); build('third'); await nobody.waitFor({timeout:45_000});
    await page.waitForTimeout(6000); assert.deepEqual(jobs(),[],'Nothing is sent once it is off'); assert.equal(await nobody.count(),1);
    await writeFile(settingsFile,settings); openTask(process.pid);
    await plug.waitFor({state:'detached'});
  }
  // One button resumes every closed session. One that cannot start does not stop the others and is named.
  {
    call('create_tag',{name:'unplaced',folder:null});
    const closed = ['d','e','e','f'].map((letter,index)=>{
      const item = note('agent','create',`--text=Closed ${index}`,`--tag=${index ? 'work' : 'unplaced'}`);
      return { ...note('agent','start',String(item.id),'--expected-updated-at',item.updated_at), session:`${letter}1234567-89ab-4cde-8fab-0123456789ab` };
    });
    const [noFolder,,shared,last] = closed;
    await app.evaluate(({dialog})=>{ dialog.showOpenDialog = async()=>({canceled:true,filePaths:[]}); });
    await writeFile(kittyLog,'');
    const db = new DatabaseSync(join(env.XDG_DATA_HOME,'pinote/notes.db.local.db'));
    db.exec('PRAGMA busy_timeout=2000');
    for (const {id,session} of closed) db.prepare('INSERT INTO task_sessions VALUES(?,?,?,?,NULL,1,1)').run(id,session,iconFile,2147483647);
    db.close();
    const all = page.getByRole('button',{name:'Resume 3 closed Pi sessions in Kitty',exact:true});
    await all.waitFor(); await shot('resume-all');
    await all.click();
    await page.locator('#notice').getByText(`Not resumed: #${noFolder.id}: no folder chosen`,{exact:true}).waitFor();
    const launches = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).filter(args=>args.includes('launch'))
      .map(args=>JSON.parse(args.find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length)));
    assert.deepEqual(launches.map(({task_id,resume,draft})=>({task_id,resume,draft})).sort((a,b)=>a.task_id-b.task_id),
      [shared,last].map(({id,session})=>({task_id:id,resume:session,draft:'continue'})),'A session shared by two tasks opens once');
    await page.locator('.resume-all').waitFor({state:'detached'});
    // A Pi that opens the session on its task again while the folder is picked keeps it: no second copy.
    await app.evaluate(({dialog},folder)=>{ dialog.showOpenDialog = ()=>new Promise(resolve=>{ globalThis.pickFolder = ()=>resolve({canceled:false,filePaths:[folder]}); }); },project);
    await writeFile(kittyLog,'');
    await page.locator(`.task-row[data-id="${noFolder.id}"] .lost-session`).click();
    await until(()=>app.evaluate(()=>!!globalThis.pickFolder),'The folder is asked for');
    const opened = new DatabaseSync(join(env.XDG_DATA_HOME,'pinote/notes.db.local.db'));
    opened.exec('PRAGMA busy_timeout=2000');
    opened.prepare('UPDATE task_sessions SET pid=? WHERE task_id=?').run(process.pid,noFolder.id);
    opened.close();
    await app.evaluate(()=>globalThis.pickFolder());
    await page.locator('#notice').getByText(`conflict: Task #${noFolder.id} not resumed: its session was opened meanwhile`,{exact:true}).waitFor();
    assert.doesNotMatch(await readFile(kittyLog,'utf8'),/"launch"/);
  }
  const invalid = await page.evaluate(async ({id,updated_at,session})=>{
    await window.pinote.actionFolder(id);
    return window.pinote.runAction({session},{id,revision:updated_at});
  },{...single,session:two});
  assert.equal(invalid.error.code,'invalid','A renderer cannot choose an unrelated session');

  // Even a renderer that loaded history can fill the entire 1 MiB draft budget.
  {
    const original = await page.evaluate(()=>window.pinote.loadState());
    assert.ok(original.launchHistory.length);
    const {launchHistory,modelHistory,...full} = structuredClone(original);
    for (let id=1;id<=16;id++) full.edits[id] = {text:'x'.repeat(65536),revision:'rev'};
    const excess = Buffer.byteLength(JSON.stringify(full)) - 1024 * 1024;
    full.edits[16].text = full.edits[16].text.slice(0,65536-excess);
    await page.evaluate(state=>window.pinote.saveState(state),{...full,launchHistory,modelHistory});
    const stored = await saved();
    assert.equal(stored.launchHistory,undefined); assert.equal(stored.modelHistory,undefined);
    assert.deepEqual(stored.edits,full.edits);
    await page.evaluate(state=>window.pinote.saveState(state),original);
    assert.deepEqual((await saved()).launchHistory,launchHistory,'History persists again once there is room');
  }
  // Only overflow changes when the hidden cat switches mode and a fourth shortcut appears.
  {
    const original = await page.evaluate(()=>window.pinote.loadState());
    const ids = [1,2,3,4].map(n=>'next:00000000000'+n), drop = page.locator('#toolbar .launch-drop');
    const toolbar = { order:['addStart',...ids,'settings'], hidden:['addStart'], compact:ids, starts:[ids[3]],
      next:ids.map((id,i)=>({id,icon:'rocket',name:'Preset '+(i+1),launchThinking:'high'})) };
    await page.evaluate(state=>window.pinote.saveState(state),{...original,toolbar,enterStarts:false});
    await page.reload(); await page.locator('#draft[aria-readonly="false"]').waitFor();
    assert.equal(await page.locator('#toolbar .next-action').count(),3);
    assert.equal(await drop.count(),0);
    await draft.dblclick(); await until(async()=>(await saved()).enterStarts,'Start mode saved');
    assert.equal(await drop.textContent(),'+1 ▾');
    await drop.click(); await launchDialog.getByRole('button',{name:'Edit Preset 4'}).waitFor(); await page.keyboard.press('Escape');
    await draft.dblclick(); await until(async()=>!(await saved()).enterStarts,'Add-only mode saved');
    assert.equal(await drop.count(),0);
    await page.evaluate(state=>window.pinote.saveState(state),original);
  }
  {
    // Each checked tag gets its own task, started in turn with the next-task action. One that cannot start does not hold back the rest.
    const picker = page.getByRole('dialog',{name:'New-task tag',exact:true}), several = page.getByRole('button',{name:'New-task tags: work, misc',exact:true});
    const openPicker = () => page.locator('#toolbar .creation-tag').click();
    const reload = async () => { await page.reload(); await page.locator('#draft[aria-readonly="false"]').waitFor(); await page.locator('.task-row').first().waitFor(); };
    await reload();
    await openPicker(); await picker.locator('[data-tag="work"]').click();
    await openPicker(); await page.keyboard.type('misc');
    for (const key of ['ArrowDown','ArrowLeft','Space']) await page.keyboard.press(key);
    assert.ok(await picker.getByRole('checkbox',{name:'misc',exact:true}).evaluate(node=>node.checked && node===document.activeElement),'The keyboard checks a tag and stays on it');
    await picker.getByRole('searchbox').fill('');
    assert.deepEqual(await picker.getByRole('checkbox',{checked:true}).evaluateAll(nodes=>nodes.map(node=>node.value).sort()),['misc','work']);
    await shot('new-task-tags');
    await page.keyboard.press('Escape'); await several.waitFor();
    assert.ok(await draft.evaluate(node=>node===document.activeElement),'The draft comes next');
    await until(async()=>(await saved()).creationTag?.length===2,'The tags are saved');
    await reload(); await several.waitFor(); await shot('new-task-tags-picked');
    if (await addStart.getAttribute('aria-pressed')==='false') await turnOn(addStart);
    await app.evaluate(({ipcMain})=>{
      const run = ipcMain._invokeHandlers.get('run-action');
      ipcMain.removeHandler('run-action');
      ipcMain.handle('run-action',()=>{ ipcMain.removeHandler('run-action'); ipcMain.handle('run-action',run); return {protocol:1,ok:false,error:{code:'busy',message:'Not now'}}; });
    });
    await writeFile(kittyLog,''); await max.click(); await enter('One task per tag');
    const each = tasks().filter(note=>note.text==='One task per tag').sort((a,b)=>a.id-b.id);
    assert.deepEqual(each.map(note=>note.tag),['work','misc']);
    await page.locator('#notice').getByText(`Task ${each[0].id} was added but not started in Kitty: busy: Not now`,{exact:true}).waitFor();
    await until(async()=>await launches()===1,'The other task starts');
    assert.ok((await readFile(kittyLog,'utf8')).includes(`"--cwd=${elsewhereProject}"`),'It starts in the folder of its own tag');
    for (const {id} of each) assert.deepEqual((await saved()).taskLaunch[id].options,{launchModel:'other/mini',launchThinking:'max'});
    // Linked tasks follow each other in the checked order: only the first starts.
    await openPicker(); await picker.getByRole('checkbox',{name:'Link the new tasks',exact:true}).check(); await shot('new-task-tags-linked');
    await page.keyboard.press('Escape'); await page.getByRole('button',{name:'New-task tags, linked: work → misc',exact:true}).waitFor();
    const assign = page.getByRole('button',{name:'Assign next task to agent',exact:true});
    await assign.click(); await draft.fill('Linked tasks'); await page.keyboard.press('Enter');
    await page.locator('#notice').getByText(/^Not added: linked tasks wait for each other/).waitFor(); await assign.click();
    await writeFile(kittyLog,''); await enter('Linked tasks');
    const links = tasks().filter(note=>note.text==='Linked tasks').sort((a,b)=>a.id-b.id);
    assert.deepEqual(links.map(note=>note.tag),['work','misc']);
    await until(async()=>await launches()===1 && tasks().find(note=>note.id===links[0].id).state==='in_progress','The first linked task starts');
    assert.equal(tasks().find(note=>note.id===links[1].id).state,'active');
    assert.ok(call('snapshot',{view:'active'}).chains.some(chain=>JSON.stringify(chain.steps.map(step=>step.map(task=>task.id)))===JSON.stringify(links.map(note=>[note.id]))));
    await shot('new-task-tags-chain');
    const chainLine = page.locator('.chain-line').filter({hasText:'Linked tasks'});
    assert.equal(await chainLine.locator('.badge').textContent(),'misc','The waiting task shows its tag');
    await chainLine.locator('.chain-summary').click();
    assert.deepEqual(await chainLine.locator('li').allTextContents(),['workLinked tasksnow','miscLinked tasksnext']);
    await chainLine.scrollIntoViewIfNeeded(); await shot('new-task-tags-chain-open');
    // One right-click goes back to a single tag.
    const single = page.getByRole('button',{name:'New-task tag: work',exact:true});
    await page.locator('#toolbar .creation-tag').click({button:'right'}); await single.waitFor();
    await openPicker(); await picker.getByRole('checkbox',{name:'misc',exact:true}).check();
    assert.equal(await picker.getByRole('checkbox',{name:'Link the new tasks',exact:true}).isChecked(),false,'A new selection starts unlinked');
    await page.keyboard.press('Escape'); await several.click({button:'right'}); await single.waitFor();
  }
  // Closing while a task is being added still gives it the model of the next-task action.
  await page.reload(); await page.locator('#draft[aria-readonly="false"]').waitFor(); await page.locator('.task-row').first().waitFor();
  if (await addStart.getAttribute('aria-pressed')==='false') await turnOn(addStart);
  // A failed add gives the action back with the text.
  await app.evaluate(({ipcMain})=>{
    const backend = ipcMain._invokeHandlers.get('backend');
    ipcMain.removeHandler('backend');
    ipcMain.handle('backend',(event,op,params)=>{
      if (op!=='add') return backend(event,op,params);
      ipcMain.removeHandler('backend'); ipcMain.handle('backend',backend);
      return {protocol:1,ok:false,error:{code:'busy',message:'Not now'}};
    });
  });
  await max.click(); await draft.fill('Fails once'); await page.keyboard.press('Enter');
  await until(async()=>await draft.textContent()==='Fails once' && await max.getAttribute('aria-pressed')==='mixed','The action returns with the text');
  await draft.fill(''); await holdAdd();
  await draft.fill('Added while closing'); await page.keyboard.press('Enter');
  await until(()=>app.evaluate(()=>!!globalThis.__releaseAdd),'The add reply is held');
  const exited = new Promise(resolve=>app.once('close',resolve));
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close());
  await page.locator('#draft[aria-readonly="true"]').waitFor();
  await app.evaluate(()=>{globalThis.__releaseAdd();}); await exited; exitedItself = true;
  const late = tasks().find(note=>note.text==='Added while closing');
  assert.deepEqual((await saved()).taskLaunch[late.id].options,{launchModel:'other/mini',launchThinking:'max'});
  assert.deepEqual(errors,[]);
  console.log(process.env.PINOTE_E2E_KEEP ? `Custom actions e2e passed; screenshots in ${root}` : 'Custom actions e2e passed'); passed = true;
} catch (error) {
  await saveFailure(app, root);
  console.error(`Custom actions e2e failed; artifacts in ${root}`);
  throw error;
} finally {
  holder?.kill();
  const closed = exitedItself || await closeApp(app);
  if (passed) await until(async()=>{ try { process.kill(Number(await readFile(join(project,'pid'),'utf8')),0); return false; } catch { return true; } },'The process a background command left behind ends with Pinote');
  // A failure keeps its artifacts for inspection and CI upload.
  if (passed && closed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true});
}
