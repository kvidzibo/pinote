// Task chains in the running desktop: completing a step through the CLI starts the next one in Kitty, once, with the window hidden.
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
let app, page, passed = false;
try {
  ({ app, page } = await launch());
  await app.evaluate(({BrowserWindow,dialog})=>{ globalThis.__dialogs=0; dialog.showOpenDialog=async()=>{globalThis.__dialogs++; return {canceled:true,filePaths:[]};}; BrowserWindow.getAllWindows()[0].hide(); });
  cli('done',String(first));
  await until(async()=>(await launched()).length===2,'Both tasks with a folder start');
  assert.deepEqual(await launched(),[left,right]);
  assert.deepEqual([state(left),state(right)],['in_progress','in_progress']);
  // The task without a folder is reported, not started, and opens no folder picker.
  await until(async()=>(await page.locator('#notice').textContent()).includes('Task #' + folderless + ' is next in its chain but was not started: Its tag has no folder.'),'The failed start is reported');
  assert.equal(state(folderless),'active');
  assert.equal(await app.evaluate(()=>globalThis.__dialogs),0);
  // The last step becomes ready while Pinote is closed, and starts at the next launch.
  await closeApp(app); app = undefined;
  for (const id of [left,right,folderless]) cli('done',String(id));
  assert.equal(state(last),'active');
  ({ app, page } = await launch());
  await until(async()=>state(last)==='in_progress','The last step starts after a restart');
  await new Promise(r=>setTimeout(r,2500));
  assert.deepEqual(await launched(),[left,right,last],'Each task starts once');
  passed = true;
} finally {
  if (!passed && app) await saveFailure(app, root).catch(()=>{});
  if (app) await closeApp(app).catch(()=>{});
  if (passed) await rm(root,{recursive:true,force:true}); else console.error('Artifacts: ' + root);
}
console.log('Task chains passed.');
