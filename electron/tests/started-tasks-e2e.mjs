// Started tasks: their titles begin in one column, and a line below the title says why one waits for the user.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { saveFailure } from './diagnostics.mjs';
import { launchApp } from './launch.mjs';
import { closeApp } from './close-app.mjs';
import { bridgeCaller } from './bridge-call.mjs';
import { settingsSaved } from './autosave.mjs';
import { defaultTaskActions, initialState } from '../src/protocol.ts';
import { defaultStatuses } from '../src/task-status.ts';
import { judgedContent, LAST_START, LocalStore } from '../../pi/extension/local-store.ts';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-started-tasks-e2e-')), bin = join(root,'bin');
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory', PATH: bin + ':' + process.env.PATH };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_WINDOW_ID','KITTY_LISTEN_ON','ELECTRON_RUN_AS_NODE','PINOTE_LAUNCH_TASK','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name],{recursive:true,mode:0o700});
await mkdir(bin); for (const name of ['pi','gh']) await writeFile(join(bin,name),'#!/bin/sh\nexit 1\n',{mode:0o700}); // No request leaves the test.
// PR 88 fails its checks; the others pass.
const checks = join(root,'pr-checks.mjs');
await writeFile(checks,`#!${process.execPath}\nimport {readFileSync} from 'node:fs'; const {value}=JSON.parse(readFileSync(0,'utf8'));
console.log(JSON.stringify({items:value.split('\\n').map(url=>url.endsWith('/88') ? {url,state:'failed',notification:{key:url,message:'PR checks failed'}} : {url,state:'passing'})}));\n`,{mode:0o700});
await writeFile(join(env.PI_CODING_AGENT_DIR,'pi-note.json'),JSON.stringify({footer:{fields:[{name:'PRs',type:'list',taskList:true}]},fieldWatchers:[{path:checks,enabled:true,fields:['PRs']}]}),{mode:0o600});
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env), database = call('handshake',{}).database, minute = 60_000, now = Date.now();
const until = async (check, text) => { for (let i=0;i<150;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };
const find = id => call('snapshot',{view:'active'}).notes.find(note=>note.id===id), ids = [];
const started = (text, tag, prs) => {
  const { id } = call('add',{text,tag}); ids.push(id);
  if (prs) call('agent',{id,revision:find(id).updated_at,fields:{PRs:prs.map(number=>`https://github.com/acme/app/pull/${number}`)}});
  call('transition',{id,revision:find(id).updated_at,state:'active',action:'start'}); return id;
};
for (const name of ['home','relay','pinboard','ledger','docs']) call('create_tag',{name,folder:null});
const plain = started('Book the train to Basel','home'), failed = started('Webhooks: show why a delivery failed','relay',[88]), asks = started('Keyboard move between columns skips hidden ones while another board is open, and then it selects a wrong card in the next one','pinboard'),
  done = started('Invoices: round VAT per line, not per total','ledger',[89]), works = started('Docs: one page per error code','docs');
const reason = 'You have to decide whether a card wraps around at the last column: the task does not say it,\nand both boards do it in another way today.';
const edit = (file, sql, ...values) => { const db = new DatabaseSync(file); db.exec('PRAGMA busy_timeout=2000'); db.prepare(sql).run(...values); db.close(); };
edit(database,"UPDATE events SET occurred_at=? WHERE action='start'",new Date(now-60*minute).toISOString());
const run = (task, finished, id = `run-${task}`) => { LocalStore.recordRun(database,{id,task,file:join(root,task+'.jsonl'),started:now-20*minute,finished,usd:null}); if (finished) LocalStore.recordStop(database,task,id,finished); return id; };
const judged = (task, verdict, reason) => {
  const id = run(task,now-12*minute), db = new DatabaseSync(database), row = db.prepare(`SELECT tag,text,agent_notes,${LAST_START} AS started FROM notes WHERE id=?`).get(task); db.close();
  assert.ok(LocalStore.recordVerdict(database,task,id,{verdict,reason,model:'example/large',thinking:'low',usd:0.01,commits:{}},judgedContent({...row,agent_notes:JSON.parse(row.agent_notes)})));
};
run(failed,now-9*minute); judged(asks,'needs_user',reason); judged(done,'finished','It does what the task asks for.'); run(works,null);
// A layout from before the reason was an item, with what comes and goes in front of the title. Only the task without an agent will be judged.
const stateFile = join(env.XDG_DATA_HOME,'pinote/electron/state.json'), layout = defaultTaskActions(), front = ['status','done','preset','field:PRs','judge','task-text'];
layout.in_progress.shown = {preset:true}; layout.in_progress.row = [...front,...layout.in_progress.row.filter(id=>!front.includes(id))];
await mkdir(join(env.XDG_DATA_HOME,'pinote/electron'),{recursive:true}); await writeFile(join(env.XDG_DATA_HOME,'pinote/electron/window.json'),JSON.stringify({width:880,height:860}));
await writeFile(stateFile,JSON.stringify({...initialState(),taskActions:layout,judgeModel:'example/large',taskLaunch:{[plain]:{created:find(plain).created_at,options:{launchJudge:true}}}}),{mode:0o600});
const load = async () => JSON.parse(await readFile(stateFile,'utf8'));

let app, page, passed = false; const errors = [];
const row = id => page.locator(`#checklist .task-row[data-id="${id}"]`), line = id => row(id).locator('.task-reason'), shot = name => page.screenshot({path:join(root,name+'.png')});
const launch = async () => { app = await launchApp({ env }); page = await app.firstWindow(); page.on('pageerror',error=>errors.push(String(error))); await page.locator('#draft[aria-readonly="false"]').waitFor(); await line(failed).waitFor({state:'attached',timeout:45_000}); };
const resize = async (width, height) => {
  await app.evaluate(({BrowserWindow},[width,height])=>BrowserWindow.getAllWindows()[0].setContentSize(width,height),[width,height]);
  await until(()=>page.evaluate(([width,height])=>innerWidth===width && innerHeight===height,[width,height]),`The window becomes ${width} × ${height}`);
  await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
};
/** The left edges and widths of what the rows of started tasks show. */
// In one step: `evaluateAll` measures after it has found the rows, and one drawn again in between has no size.
const places = item => page.evaluate(item=>[...document.querySelectorAll('#checklist .task-row.progress')].flatMap(row=>[...row.querySelectorAll(item)].filter(node=>node.getClientRects().length).map(node=>{ const { left, width } = node.getBoundingClientRect(); return [Math.round(left*10)/10,Math.round(width)]; })),item);
const aligned = async (item, count) => { const all = await places(item); assert.equal(all.length,count,item); assert.equal(new Set(all.map(([left])=>left)).size,1,`${item} begins in one column: ${JSON.stringify(all)}`); return all; };
try {
  await launch(); await row(plain).locator('[data-row-element="judge"]').waitFor(); await row(works).locator('[data-status="work"]').waitFor();
  assert.deepEqual([await row(plain).locator('.task-status').count(),await row(works).locator('.pr-status').count()],[0,0]);
  for (const size of [[880,860],[560,380],[420,860]]) {
    await resize(...size); const titles = await aligned('.task-title',5); await aligned('[data-row-element="done"]',5); await aligned('.task-status',4); await aligned('.pr-status',2); await shot(size.join('x'));
    console.log(`Titles at ${size.join(' × ')}: ${titles.map(([,width])=>width).join(', ')} px`);
  }
  // The line says why each one waits, and nothing of the others. A narrow window has no room for it.
  assert.equal(await line(failed).isVisible(),false); await resize(880,860);
  assert.deepEqual(await Promise.all([failed,asks,done].map(id=>line(id).textContent())),['PR #88 checks failed',reason.replace('\n',' '),'Finished. Waits until you merge #89']);
  assert.deepEqual(await Promise.all([plain,works].map(id=>line(id).count())),[0,0]);
  const [tall,low] = await Promise.all([failed,works].map(async id=>(await row(id).boundingBox()).height)); assert.ok(tall-low>=5 && tall-low<=10,`The row grows by ${tall-low}px`);
  assert.ok(await line(asks).evaluate(node=>node.scrollWidth>node.clientWidth && getComputedStyle(node).textOverflow==='ellipsis'),'A long reason is cut');
  // Its page says the same, until the PR is merged.
  const verdict = page.locator('.review-page .verdict-line'); await row(done).locator('.task-title').click(); await verdict.waitFor();
  assert.equal(await verdict.textContent(),'Judge: Finished. Waits until you merge #89. It does what the task asks for.'); await shot('page-waits');
  // The alert of the other task stands in the judge's line, above the page too.
  const strip = page.locator('#judge-strip'), alerts = strip.locator('.alert-bar'); await alerts.getByText('1 alert',{exact:true}).waitFor();
  for (const size of [[420,860],[560,380],[880,860]]) { await resize(...size); assert.ok(await strip.evaluate(node=>node.scrollWidth<=node.clientWidth && !node.querySelector('.alert-parts [inert]')),`The line fits at ${size}`); await shot('strip-'+size[0]); }
  await app.evaluate(({ipcMain})=>{ const real = ipcMain._invokeHandlers.get('pr-states'), set = handler => { ipcMain.removeHandler('pr-states'); ipcMain.handle('pr-states',handler); }; globalThis.unmerge = () => set(real);
    set(async(...args)=>(await real(...args)).map(({states,...rest})=>({...rest,states:Object.fromEntries(Object.entries(states).map(([url,state])=>[url,url.endsWith('/89') ? 'merged' : state]))}))); });
  await until(async()=>!(await verdict.textContent()).includes('Waits until you merge'),'The line changes with the PR'); await app.evaluate(()=>globalThis.unmerge()); await page.keyboard.press('Escape'); await page.locator('.review-page').waitFor({state:'detached'});
  // An agent that goes on takes the line away.
  run(asks,null,'again'); await line(asks).waitFor({state:'detached',timeout:20_000}); await aligned('.task-title',5);
  // Settings has it for In progress only. Off, the rows keep one height.
  const settings = () => page.locator('#settings-pane-actions'), item = () => settings().locator('.row-items-list [data-element="reason"]');
  const open = async () => { await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.locator('#settings-tab-actions').click(); await item().waitFor(); }, leave = async () => { await settingsSaved(page,'Actions'); await page.keyboard.press('Escape'); await page.getByRole('dialog',{name:'Settings',exact:true}).waitFor({state:'detached'}); };
  await open(); await item().getByText('For In progress only',{exact:true}).waitFor(); assert.equal(await settings().locator('.layout-preview .task-reason').count(),1); await item().scrollIntoViewIfNeeded(); await shot('settings');
  await item().getByRole('checkbox',{name:'Show Reason in row',exact:true}).uncheck(); assert.equal(await settings().locator('.layout-preview .task-reason').count(),0);
  await settings().getByRole('tab',{name:'Not started',exact:true}).click(); await item().waitFor({state:'detached'}); await leave();
  await until(async()=>!await page.locator('#checklist .task-reason').count(),'The lines are gone'); assert.deepEqual((await load()).taskActions.in_progress.shown,{preset:true,reason:false}); assert.ok(!(await load()).taskActions.in_progress.row.includes('reason'));
  await open(); await item().getByRole('checkbox').check(); await leave(); await line(failed).waitFor(); assert.deepEqual((await load()).taskActions.in_progress.shown,{preset:true});
  await closeApp(app); app = undefined;
  // The line stays out where the text of the status has the reason. Without a preset in any of them, none has a place for it.
  const statuses = defaultStatuses(), { taskLaunch, ...rest } = await load(); statuses[0].text = statuses[1].text = '{name}: {reason} · {time}'; rest.taskActions.in_progress.row.push('kitty','edit','copy','start','tag','schedule'); rest.taskActions.in_progress.styles = {kitty:'both'};
  // The Actions button is off and has its place in front: it only comes to the rows that hide a button.
  rest.taskActions.in_progress.row = ['actions',...rest.taskActions.in_progress.row.filter(id=>id!=='actions')]; rest.taskActions.in_progress.shown = {preset:true,actions:false};
  await writeFile(stateFile,JSON.stringify({...rest,statuses}),{mode:0o600});
  app = await launchApp({ env }); page = await app.firstWindow(); await row(done).locator('.task-status',{hasText:'Needs you: decision'}).waitFor({timeout:45_000}); assert.deepEqual(await places('.task-reason'),[]); await aligned('.task-title',5); await shot('reason-in-status');
  assert.deepEqual(await places('.preset, .preset-gap'),[]);
  // Too narrow for every button, all rows keep the same column and lose what stands after the titles.
  for (let width=900;width>=340;width-=14) { await resize(width,860); await aligned('.task-title',5); assert.equal((await places('.task-reason')).length,width<700 && width>=560 ? 2 : 0,`Below 700px a status with a time drops its words, and the line is back: ${width}px`); assert.ok(await page.locator('#checklist .task-content').evaluateAll(rows=>rows.every(row=>row.scrollWidth<=row.clientWidth)),`The rows fit at ${width}px`); if (width===460 || width===340) await shot('crowded-'+width); }
  await resize(880,860); await open(); assert.equal(await settings().locator('.layout-preview .task-reason').isVisible(),false); await leave();
  assert.deepEqual(errors,[]); passed = true;
  console.log('Started tasks e2e passed');
} catch (error) {
  await saveFailure(app, root);
  console.error(`Started tasks e2e failed; artifacts in ${root}`);
  throw error;
} finally {
  const closed = await closeApp(app);
  if (passed && closed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true});
}
