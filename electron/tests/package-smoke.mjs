import assert from 'node:assert/strict';
import { access, constants, mkdtemp, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { bridgeCaller } from './bridge-call.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use Xvfb and a private D-Bus session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'));
const root = await mkdtemp(join(tmpdir(),'pinote-electron-package-'));
// An optional external copy supports relocation checks. CI keeps the provisioned
// root-owned SUID sandbox helper in place rather than copying away its ownership.
const packaged = resolve(process.argv[2] || `out/pinote-electron-linux-${process.arch}`);
const binary = join(packaged, 'pinote-electron');
const backend = join(packaged, 'resources/pinote-backend/bridge.mjs');
const env = { ...process.env, PINOTE_NODE:process.execPath, HOME:join(root,'home'), XDG_DATA_HOME:join(root,'data'), XDG_STATE_HOME:join(root,'state'), XDG_CONFIG_HOME:join(root,'config'), XDG_CACHE_HOME:join(root,'cache'), XDG_RUNTIME_DIR:join(root,'runtime'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for(const key of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_LISTEN_ON','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE','NODE_OPTIONS','PINOTE_BRIDGE_COMMAND']) delete env[key];
for(const key of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR']) await mkdir(env[key],{recursive:true,mode:0o700});
await mkdir(join(root,'bin'));
for(const command of ['node','i3','i3-msg','xdotool','import','which']) {
  const located=spawnSync('which',[command],{encoding:'utf8'}); assert.equal(located.status,0);
  await symlink(located.stdout.trim(),join(root,'bin',command));
}
env.PATH=join(root,'bin');
// The desktop runs field watchers for exactly its own lifetime: one enabled watcher records its input.
Object.assign(env,{PINOTE_NOTE_COMMAND:resolve('../backend/bin/note'),PI_CODING_AGENT_DIR:join(root,'pi-agent')});
const watcher=join(root,'watcher.mjs'), watched=join(root,'watched.json');
await writeFile(watcher,`#!/usr/bin/env node\nimport {readFileSync,writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(watched)},readFileSync(0,'utf8'));console.log('{}');\n`,{mode:0o700});
await mkdir(env.PI_CODING_AGENT_DIR);
await writeFile(join(env.PI_CODING_AGENT_DIR,'pi-note.json'),JSON.stringify({fieldWatchers:[{path:watcher,enabled:true}]}));
const run = (command,args,options={})=>spawnSync(command,args,{env,encoding:'utf8',timeout:10000,...options});
const call = bridgeCaller(process.execPath,[backend],env);
const wait = async condition => { const until=Date.now()+10000; while(!await condition()){assert.ok(Date.now()<until,'Packaged workflow timed out');await new Promise(r=>setTimeout(r,60));} };
let wm, app, windowId; let stderr='';
const statePath=join(env.XDG_DATA_HOME,'pinote/electron/state.json');
const savedDraft=()=>readFile(statePath,'utf8').then(text=>JSON.parse(text).draft,()=>undefined);
const socket=join(root,'i3.sock'); await writeFile(join(root,'i3.conf'),`font pango:monospace 9\nipc-socket ${socket}\n`);
try {
  wm=spawn('i3',['-a','-c',join(root,'i3.conf')],{env,stdio:'ignore'});
  await wait(()=>run('i3-msg',['-s',socket,'-t','get_tree']).status===0); env.I3SOCK=socket;
  call('add',{text:'Packaged Pinote keeps CLI available',tag:null});
  app=spawn(binary,[],{env,cwd:root,stdio:['ignore','ignore','pipe']}); app.stderr.on('data',b=>stderr+=b);
  await wait(()=>{ const p=run('xdotool',['search','--all','--pid',String(app.pid),'--name','^Pinote$']); windowId=p.stdout.trim().split('\n')[0]; return p.status===0&&!!windowId; });
  await new Promise(r=>setTimeout(r,650));
  await access(join(packaged,'resources/pinote-backend/service/watchers/github-pr.mjs'),constants.X_OK);
  const note=(...args)=>{const p=run(env.PINOTE_NOTE_COMMAND,['--no-notify',...args]); assert.equal(p.status,0,p.stderr); return JSON.parse(p.stdout);};
  const watchedTask=note('agent','add','--text=Packaged watcher task');
  note('agent','update',String(watchedTask.id),'--expected-updated-at',watchedTask.updated_at,'--set-json',JSON.stringify({Build:'queued'}));
  await wait(()=>readFile(watched,'utf8').then(input=>JSON.parse(input).value==='queued',()=>false));
  const tree=JSON.parse(run('i3-msg',['-s',socket,'-t','get_tree']).stdout);
  const find=n=>n.window_properties?.title==='Pinote'?n:[...(n.nodes||[]),...(n.floating_nodes||[])].map(find).find(Boolean);
  const node=find(tree); assert.ok(node); assert.ok(node.floating==='auto_on'||node.floating==='user_on'); assert.ok(node.rect.width<=420);
  console.log('Packaged WM_CLASS:',node.window_properties.class,'bounds:',node.rect);
  assert.equal(run('xdotool',['windowfocus',windowId]).status,0);
  assert.equal(run('xdotool',['mousemove','--window',windowId,'80',String(node.rect.height-55),'click','1']).status,0);
  assert.equal(run('xdotool',['type','--clearmodifiers','Packaged workflow task']).status,0);
  assert.equal(run('xdotool',['key','Return']).status,0);
  await wait(()=>call('snapshot',{view:'active'}).notes.some(n=>n.text==='Packaged workflow task'));
  // The draft was saved before the add was sent: an empty one is the composer cleared once the add returned.
  await wait(async()=>await savedDraft()==='');
  if(run('which',['import']).status===0) { const capture=run('import',['-window',windowId,join(root,'packaged.png')]); assert.equal(capture.status,0,capture.stderr); }
  // Click into the composer again, as focus may have moved. The window grows upwards with its bottom fixed,
  // so the pointer left by the first click stays over the composer whether or not the resize has landed.
  assert.equal(run('xdotool',['windowfocus',windowId]).status,0);
  assert.equal(run('xdotool',['click','1']).status,0);
  assert.equal(run('xdotool',['type','--clearmodifiers','Packaged unfinished draft']).status,0);
  // Its autosave shows the composer took the text; closing must keep it.
  await wait(async()=>await savedDraft()==='Packaged unfinished draft');
  const stopped=new Promise(r=>app.once('close',r));
  run('xdotool',['key','Escape']); await stopped; app=undefined;
  const logs=join(env.XDG_STATE_HOME,'pinote/electron'), log=await readFile(join(logs,(await readdir(logs))[0],'app.log'),'utf8');
  assert.match(log,/Pinote field watchers started/); assert.match(log,/Pinote field watchers stopped/); assert.doesNotMatch(log,/failed|did not/);
  assert.equal(await savedDraft(),'Packaged unfinished draft');
  // Corrupt drafts must remain intact even if the read-only window is opened and closed.
  await writeFile(statePath,'unreadable draft JSON');
  app=spawn(binary,[],{env,cwd:root,stdio:['ignore','ignore','pipe']}); app.stderr.on('data',b=>stderr+=b);
  await wait(()=>{const p=run('xdotool',['search','--all','--pid',String(app.pid),'--name','^Pinote$']);windowId=p.stdout.trim().split('\n')[0];return p.status===0&&!!windowId;});
  await new Promise(r=>setTimeout(r,500));
  run('xdotool',['windowfocus',windowId]);
  const closed=new Promise(r=>app.once('close',r)); run('xdotool',['key','Escape']); await closed; app=undefined;
  assert.equal(await readFile(statePath,'utf8'),'unreadable draft JSON');
  const absent=spawnSync(binary,[],{env:{...env,PINOTE_NODE:join(root,'missing')},cwd:root,encoding:'utf8',timeout:10000});
  assert.equal(absent.status,1); assert.match(absent.stdout,/Install Node/);
  console.log(`Packaged workflow artifacts: ${root}`);
} catch(error) {
  // The whole screen when the window is gone.
  if(!windowId || run('import',['-window',windowId,join(root,'failure.png')]).status!==0) run('import',['-window','root',join(root,'failure.png')]);
  console.error(stderr); console.error(`Package failure artifacts: ${root}`); throw error; }
finally { app?.kill('SIGTERM'); wm?.kill('SIGTERM'); }
