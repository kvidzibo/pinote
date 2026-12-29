// The Archive list: day groups, what its rows show, the search in it, its settings, and duplicating instead of restoring.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { _electron } from 'playwright';
import { saveFailure } from './diagnostics.mjs';
import { closeApp } from './close-app.mjs';
import { bridgeCaller } from './bridge-call.mjs';
import { settingsSaved } from './autosave.mjs';
import { initialState } from '../src/protocol.ts';
import { LocalStore } from '../../pi/extension/local-store.ts';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-archive-e2e-'));
const bin = join(root,'bin'), asked = join(root,'model-asked');
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory', PATH: bin + ':' + process.env.PATH };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_WINDOW_ID','KITTY_LISTEN_ON','ELECTRON_RUN_AS_NODE','PINOTE_LAUNCH_TASK','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name],{recursive:true,mode:0o700});
await mkdir(bin);
// Any call to a model leaves a mark.
await writeFile(join(bin,'pi'),`#!/bin/sh\ntouch '${asked}'\nexit 1\n`,{mode:0o700});
const stateFile = join(env.XDG_DATA_HOME,'pinote/electron/state.json');
await mkdir(join(env.XDG_DATA_HOME,'pinote/electron'),{recursive:true}); await writeFile(join(env.XDG_DATA_HOME,'pinote/electron/window.json'),JSON.stringify({width:880,height:620}));
// The Archive has its button in the toolbar, and summaries are on: opening a task may ask the model, listing it may not.
const initial = initialState(); initial.toolbar.hidden = initial.toolbar.hidden.filter(id => id !== 'archive' && id !== 'commands');
await writeFile(stateFile,JSON.stringify({...initial,taskSummaries:true,summaryModel:'example/org/astra'}));
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env);
const until = async (check, text) => { for (let i=0;i<150;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };

const day = (days, hour) => { const at = new Date(); at.setDate(at.getDate()-days); at.setHours(hour,0,0,0); return at; };
const old = new Date(2020,4,6,9,30), longUrl = 'https://example.com/' + 'a'.repeat(400) + '/tail-of-log';
call('create_tag',{name:'app',folder:null}); call('create_tag',{name:'home',folder:null});
const database = call('handshake',{}).database;
// Last changed long ago: work on a task completed within a day is summarized without opening it.
const archived = (text, tag, state, at, report = null, fields = {}) => {
  const { id } = call('add',{text,tag}), note = call('snapshot',{view:'active'}).notes.find(n=>n.id===id);
  call('transition',{id,revision:note.updated_at,state:'active',action:state==='done'?'done':'rm'});
  const db = new DatabaseSync(database);
  db.prepare("UPDATE events SET occurred_at=? WHERE note_id=? AND action IN ('done','rm')").run(at.toISOString(),id);
  db.prepare('UPDATE notes SET agent_report=?, agent_notes=?, updated_at=? WHERE id=?').run(report,JSON.stringify(fields),old.toISOString(),id); db.close();
  return id;
};
const oldLog = archived('Old log review',null,'done',old,`## Summary\n\n[](${longUrl})\n\nSee [the log](${longUrl}).\n\nAgain [the log](${longUrl}).`);
const trip = archived('Plan I\u0307stanbul gezisi','home','removed',day(1,9));
const icons = archived('Clean up icons','app','done',day(1,10),'Removed 23 icons.');
const login = archived('Fix the login redirect\n\nKeep the open page.','app','done',new Date(),'The login returns to the open page.\n\nVerification: checked with Firefox.',{PRs:['https://github.com/org/repo/pull/12'],Area:'gateway'});
const run = (id, task, started, finished) => LocalStore.recordRun(database,{id,task,file:join(root,id+'.jsonl'),started,finished,usd:0.25});
const children = (task, run, ...prices) => LocalStore.recordChildren(database,task,run,prices.map((usd,child)=>({child,usd,partial:false})));
// The icons' summary was written by a model, and work followed it; the login's report is the agent's own.
children(login,'one',0.01,0.01); children(login,'two',0.01);
const at = Date.now()-60_000; run('icons',icons,at-61_000,at); run('login',login,at-754_000,at); LocalStore.summarizing(database,icons,'Removed 23 icons.',null);
await writeFile(join(root,'login.jsonl'),JSON.stringify({type:'message',timestamp:new Date(at-1000).toISOString(),message:{role:'assistant',stopReason:'stop',content:'Done.'}})+'\n');

const launch = async () => {
  const app = await _electron.launch({ executablePath:createRequire(import.meta.url)('electron'), args:['--class=pinote-electron',resolve('dist/main.cjs')], env, chromiumSandbox:true, timeout:20000 });
  const page = await app.firstWindow(); await page.locator('#draft[aria-readonly="false"]').waitFor();
  return { app, page };
};
let app, page, passed = false;
try {
  ({ app, page } = await launch());
  const archive = () => page.getByRole('dialog',{name:'Archive',exact:true}), row = id => archive().locator(`[data-task="${id}"]`);
  const search = () => page.getByRole('searchbox',{name:'Find in archive',exact:true});
  const open = async () => { await page.getByRole('button',{name:'Archive',exact:true}).click(); await search().waitFor(); };
  const shot = async name => { for (const width of [420,880]) {
    await app.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows()[0].setSize(width,620),width);
    await page.waitForFunction(width=>innerWidth===width,width); await page.screenshot({path:join(root,`${name}-${width}.png`)});
  } };
  const items = (id, zone) => row(id).locator(`${zone} > [data-item]`).evaluateAll(nodes=>nodes.map(node=>node.dataset.item));
  const listed = () => archive().locator('[data-task]').evaluateAll(nodes=>nodes.map(node=>Number(node.dataset.task)));
  await open(); await row(login).waitFor();

  // Rows by day, newest first, each with its badge, one title line and the first line of its summary.
  const groups = await archive().locator('.aux-list > *').evaluateAll(nodes=>nodes.map(node=>node.matches('h3') ? node.textContent : Number(node.dataset.task)));
  const oldDay = await page.evaluate(at=>new Date(at).toLocaleDateString([],{weekday:'short',day:'numeric',month:'short',year:'numeric'}),old.getTime());
  assert.deepEqual(groups,['Today',login,'Yesterday',icons,trip,oldDay,oldLog]);
  assert.match(await row(login).getByRole('img').first().getAttribute('alt'),/^Completed · /);
  assert.match(await row(trip).getByRole('img').first().getAttribute('alt'),/^Deleted · /);
  assert.deepEqual(await items(login,'.aux-heading'),['archive-state','task-text','task-tag','archived-at','details','duplicate']);
  assert.deepEqual([await items(login,'.archive-below'),await items(trip,'.archive-below')],[['summary'],[]]);
  const summary = id => row(id).locator('.archive-summary-text');
  assert.equal(await summary(login).textContent(),'The login returns to the open page.');
  assert.equal(await summary(oldLog).textContent(),'See the log.');
  assert.deepEqual([await row(login).locator('.archive-earlier').textContent(),await row(icons).locator('.archive-earlier').textContent(),await row(oldLog).locator('.archive-earlier').count()],['Maybe earlier:','Earlier:',0]);
  assert.equal(await archive().getByRole('button',{name:/restore/i}).count(),0,'An archived task is duplicated, not restored');
  await shot('archive');

  // The search marks the original text, also where lower case has another length.
  const mark = id => row(id).locator('mark');
  for (const [typed, marked] of [['istanbul','I\u0307stanbul'],['gezi','gezi'],['I\u0307STANBUL GEZI','I\u0307stanbul gezi']]) {
    await search().fill(typed); await until(async()=>(await listed()).join()===String(trip),typed);
    assert.equal(await mark(trip).textContent(),marked);
    assert.equal(await row(trip).locator('.task-title').textContent(),'Plan I\u0307stanbul gezisi');
  }
  // It reads the whole summary, and the addresses its links hide.
  await search().fill('firefox'); await until(async()=>(await listed()).join()===String(login),'A later line of the summary');
  assert.equal(await summary(login).textContent(),'Verification: checked with Firefox.');
  await search().fill('tail-of-log'); await until(async()=>(await listed()).join()===String(oldLog),'The end of a long address');
  assert.match(await summary(oldLog).textContent(),/^…?.*tail-of-log$/);
  assert.equal(await mark(oldLog).textContent(),'tail-of-log');
  // A field is searched only while shown.
  await search().fill('gateway'); await archive().getByText('No archived tasks match.').waitFor();
  await search().fill('');

  // The gear opens the layout; its changes save themselves and reach the open list.
  await archive().getByRole('button',{name:'Choose what Archive rows show…',exact:true}).click();
  const settings = page.locator('#settings-pane-actions'), shown = label => settings.getByRole('checkbox',{name:`Show ${label} in Archive`,exact:true});
  assert.equal(await settings.getByRole('tab',{name:'Archive',exact:true}).getAttribute('aria-selected'),'true');
  for (const label of ['Task text','Show details','Duplicate task']) assert.equal(await shown(label).count(),0,label + ' always stays');
  assert.equal(await settings.getByText('Always',{exact:true}).count(),3);
  assert.equal(await settings.locator('.archive-layout').getByText(/restore/i).count(),0);
  assert.equal(await settings.locator('.archive-preview').getByRole('button',{name:/restore/i,includeHidden:true}).count(),0);
  for (const label of ['Agent time','Agent cost','Pi Child tasks','Task ID','Body character count','PRs']) assert.equal(await shown(label).isChecked(),false,label + ' starts hidden');
  for (const label of ['Agent time','Agent cost','Pi Child tasks','Task ID','PRs']) await shown(label).check();
  await shown('Tag').uncheck();
  assert.deepEqual(await settings.locator('.archive-preview .archive-below > [data-item]').evaluateAll(nodes=>nodes.map(node=>node.dataset.item)),['summary','work-time','cost','children','field:PRs'],'The preview follows');
  await settings.getByRole('button',{name:'Reorder Agent cost',exact:true}).focus(); await page.keyboard.press('ArrowUp'); await page.keyboard.press('ArrowUp');
  await settingsSaved(page,'Actions');
  await shot('settings');
  const layout = async () => JSON.parse(await readFile(stateFile,'utf8')).archiveLayout;
  await until(async()=>(await layout())?.below[0]==='cost','The layout is saved');
  assert.deepEqual((await layout()).below.slice(0,3),['cost','summary','work-time']);
  await page.getByRole('dialog',{name:'Settings',exact:true}).getByRole('button',{name:'Back',exact:true}).click();
  const check = async () => {
    await until(async()=>(await items(login,'.archive-below')).join()==='cost,summary,work-time,children,field:PRs','The rows follow the layout');
    assert.deepEqual(await items(login,'.aux-heading'),['archive-state','task-id','task-text','archived-at','details','duplicate']);
    assert.deepEqual(await row(login).locator('.archive-metric').allTextContents(),['≈$0.250','00:12:34','3 · ≈$0.030']);
    assert.equal(await row(icons).locator('[data-item="children"]').count(),0,'A task without Pi Child shows none');
    assert.equal(await row(login).locator('.archive-field').textContent(),'#12');
    await search().fill('pull/12'); await until(async()=>(await listed()).join()===String(login),'A shown field is searched');
    await search().fill('');
  };
  await check(); await shot('archive-fields');
  await closeApp(app); app = undefined;
  ({ app, page } = await launch()); await open(); await check();

  // Duplicating adds the task again without its fields; the archived one stays.
  await row(login).getByRole('button',{name:'Duplicate task without its fields',exact:true}).click();
  await search().waitFor({state:'detached'});
  const copies = call('snapshot',{view:'active'}).notes;
  assert.deepEqual(copies.map(n=>[n.text,n.tag,n.agent_notes]),[['Fix the login redirect\n\nKeep the open page.','app',{}]]);
  assert.deepEqual(call('snapshot',{view:'archive'}).notes.map(n=>n.id),[login,icons,trip,oldLog]);
  await assert.rejects(readFile(asked),{code:'ENOENT'},'Listing the Archive asks no model');
  // Showing details lets the summary check run: the agent's own report stays, and so does its age.
  await open(); await row(login).getByRole('button',{name:'Show details',exact:true}).click();
  await until(()=>call('snapshot',{view:'archive'}).taskRuns[login].pending===false,'The latest work is covered');
  await row(login).getByText('Pi Child tasks: 3 · ≈$0.030, not in the agent cost',{exact:true}).waitFor();
  await row(login).getByText('The agent summary may be from before the latest work.').waitFor();
  await row(login).getByRole('button',{name:'Hide details',exact:true}).click();
  assert.equal(await row(login).locator('.archive-earlier').textContent(),'Maybe earlier:');

  // The list and the open Archive start the backend only for changes, or once in 10 s.
  await app.evaluate(()=>{ const child = process.getBuiltinModule('node:child_process'), spawn = child.spawn; globalThis.__spawns = 0; child.spawn = (...args)=>{ globalThis.__spawns++; return spawn(...args); }; });
  const spawns = () => app.evaluate(()=>globalThis.__spawns);
  await new Promise(r=>setTimeout(r,12_000));
  const idle = await spawns();
  assert.ok(idle >= 2 && idle <= 6,`Two views refresh once or twice in 12 idle seconds, not every second: ${idle} starts`);
  // Right after a recheck, only noticing the change itself can show it this soon.
  const soon = async (change, shown, text) => {
    const before = await spawns(); await until(async()=>await spawns() >= before + 2,'An unchanged database is still read again');
    await new Promise(r=>setTimeout(r,1500)); change();
    await shown.waitFor({state:'attached',timeout:4000}).catch(()=>assert.fail(text));
  };
  await soon(()=>call('add',{text:'Added elsewhere',tag:null}),page.getByText('Added elsewhere',{exact:true}).first(),'A task added elsewhere appears without waiting for the recheck');
  await soon(()=>run('oldLog',oldLog,at-83_000,at),row(oldLog).getByText('00:01:23'),'Agent time recorded elsewhere appears without waiting for the recheck');
  await page.keyboard.press('Escape');
  // Command history: pick a command, filter by tag, open an archived and an open task.
  const audit = call('add',{text:'Audit the parser',tag:'home'}).id;
  const use = (id, task, command, args, started, finished, usd = null) => { LocalStore.recordRun(database,{id,task,file:join(root,id+'.jsonl'),started,finished,usd}); LocalStore.recordCommand(database,{id,task,command,args,started,queued:false}); };
  use('c1',login,'audit','--cl src/login',Date.now()-2*86400e3,Date.now()-2*86400e3+18*60e3,1.42); use('c2',audit,'audit','',Date.now()-4*60e3-5000,null); use('c3',icons,'review','',Date.now()-3*86400e3,Date.now()-3*86400e3+5000,0.5);
  await page.getByRole('button',{name:'Command history',exact:true}).click();
  const commands = page.getByRole('dialog',{name:'Command history',exact:true}), rows = commands.locator('button.history-row');
  await rows.nth(1).waitFor();
  assert.deepEqual(await rows.evaluateAll(all=>all.map(row=>row.getAttribute('aria-label'))),['Audit the parser, tag home, 4m ago, Working · 4m','Fix the login redirect, --cl src/login, tag app, 2d ago, 18m, $1.420']);
  await shot('commands');
  await commands.getByRole('button',{name:'Tag: All tags',exact:true}).click();
  await page.getByRole('dialog',{name:'Tag',exact:true}).getByRole('button',{name:'app',exact:true}).click();
  assert.equal(await rows.count(),1); await rows.click();
  await archive().getByText('The login returns to the open page.').first().waitFor(); await page.keyboard.press('Escape');
  await commands.getByRole('button',{name:'Command: /audit',exact:true}).click(); await shot('commands-pick');
  await page.getByRole('searchbox',{name:'Search commands…',exact:true}).fill('rev'); await page.keyboard.press('Enter');
  assert.deepEqual([await rows.count(),await commands.getByRole('button',{name:'Tag: All tags',exact:true}).count()],[1,1]);
  await commands.getByRole('button',{name:'Command: /review',exact:true}).click(); await page.getByRole('dialog',{name:'Command',exact:true}).getByRole('button',{name:'/audit',exact:true}).click();
  await rows.first().click(); await page.getByRole('dialog',{name:`Edit task ${audit}`,exact:true}).waitFor();
  passed = true;
} finally {
  if (!passed && app) await saveFailure(app, root).catch(()=>{});
  if (app) await closeApp(app).catch(()=>{});
  if (passed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true}); else console.error('Artifacts: ' + root);
}
console.log('Archive passed.');
