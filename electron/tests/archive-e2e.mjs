// The Archive list: day groups, what its rows show, the search in it, its settings, and duplicating instead of restoring.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import './noon.mjs';
import { launchApp } from './launch.mjs';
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
// The Archive, Command history and Row items have their buttons in the toolbar, and summaries are on: opening a task may ask the model, listing it may not.
const initial = initialState(); initial.toolbar.hidden = initial.toolbar.hidden.filter(id => !['archive','commands','rowItems'].includes(id));
await writeFile(stateFile,JSON.stringify({...initial,taskSummaries:true,summaryModel:'example/org/astra'}));
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env);
const until = async (check, text) => { for (let i=0;i<150;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };

const day = (days, hour) => { const at = new Date(); at.setDate(at.getDate()-days); at.setHours(hour,0,0,0); return at; };
const old = new Date(2020,4,6,9,30), longUrl = 'https://example.com/' + 'a'.repeat(400) + '/tail-of-log';
call('create_tag',{name:'app',folder:null}); call('create_tag',{name:'home',folder:null});
const database = call('handshake',{}).database;
// The app reads and writes these files at the same time, so wait for its locks.
const openStore = path => new DatabaseSync(path,{timeout:5000});
// Last changed long ago: work on a task completed within a day is summarized without opening it.
const archived = (text, tag, state, at, report = null, fields = {}) => {
  const { id } = call('add',{text,tag}), note = call('snapshot',{view:'active'}).notes.find(n=>n.id===id);
  call('transition',{id,revision:note.updated_at,state:'active',action:state==='done'?'done':'rm'});
  const db = openStore(database);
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
  const app = await launchApp({ env });
  const page = await app.firstWindow(); await page.locator('#draft[aria-readonly="false"]').waitFor();
  return { app, page };
};
let app, page, passed = false;
try {
  ({ app, page } = await launch());
  const archive = () => page.getByRole('dialog',{name:'Archive',exact:true}), row = id => archive().locator(`[data-task="${id}"]`);
  const search = () => page.getByRole('searchbox',{name:'Find in archive',exact:true});
  const focused = () => search().evaluate(node=>node===document.activeElement);
  const open = async () => { await page.getByRole('button',{name:'Archive',exact:true}).click(); await search().waitFor(); assert.ok(await focused(),'The Archive opens in its search'); };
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
    await search().fill(typed); await until(async()=>(await listed()).join()===String(trip) && await mark(trip).textContent()===marked,typed);
    assert.equal(await row(trip).locator('.task-title').textContent(),'Plan I\u0307stanbul gezisi');
  }
  // It reads the whole summary, and the addresses its links hide.
  await search().fill('firefox'); await until(async()=>(await listed()).join()===String(login),'A later line of the summary');
  assert.equal(await summary(login).textContent(),'Verification: checked with Firefox.');
  await search().fill('tail-of-log'); await until(async()=>(await listed()).join()===String(oldLog),'The end of a long address');
  assert.match(await summary(oldLog).textContent(),/^…?.*tail-of-log$/);
  assert.equal(await mark(oldLog).textContent(),'tail-of-log');
  // What the row does not show is searched too, and its line is then on the row.
  const match = id => row(id).locator('.archive-match');
  for (const [typed, line] of [['gateway','Area:gateway'],['pull/12','PRs:https://github.com/org/repo/pull/12'],['keep the open','Task text:Keep the open page.'],['#12','PRs:#12']]) {
    await search().fill(typed); await until(async()=>(await listed()).join()===String(login) && (await match(login).allTextContents()).join()===line,`${typed}: ${line}`);
  }
  await search().fill('login redirect'); await until(async()=>await mark(login).textContent().catch(()=>'')==='login redirect','The title');
  assert.equal(await match(login).count(),0,'A match the row shows is not repeated');
  // A range that hides matches says so.
  const range = name => archive().locator('.segmented label').filter({hasText:name}), older = archive().locator('.archive-older');
  await search().fill('log'); await range('7d').click(); await older.getByText('1 other task matches.',{exact:true}).waitFor();
  assert.deepEqual(await listed(),[login]); await shot('archive-older');
  await older.getByRole('button',{name:'Search all',exact:true}).click();
  await until(async()=>(await listed()).join()===[login,oldLog].join(),'Search all');
  assert.deepEqual([await older.isVisible(),await focused()],[false,true]);
  // A click on a title line opens the details, and Ctrl+F returns to the search.
  await row(login).locator('.task-title').click(); await row(login).locator('.preview').waitFor(); assert.equal(await focused(),false);
  await page.keyboard.press('Control+f'); assert.ok(await focused(),'Ctrl+F'); assert.equal(await page.evaluate(()=>getSelection().toString()),'log');
  await row(login).locator('.archive-state').click(); await row(login).locator('.preview').waitFor({state:'detached'});
  await search().fill(''); await until(async()=>(await listed()).length===4,'All tasks');
  // Another order shows what it sorts by, and full dates where no day heading gives them.
  const sorting = () => archive().getByRole('combobox',{name:'Sort archive by',exact:true}), headings = () => archive().locator('.archive-day').allTextContents();
  const saved = async () => JSON.parse(await readFile(stateFile,'utf8')).archiveSort;
  for (const [choice, order, days] of [['Created',[login,icons,trip,oldLog],['Today']],['Title',[icons,login,oldLog,trip],[]],['Tag',[login,icons,trip,oldLog],[]],['Agent cost',[login,icons,trip,oldLog],[]],['Agent time',[login,icons,trip,oldLog],[]]]) {
    await sorting().selectOption({label:choice}); await until(async()=>(await listed()).join()===order.join(),choice);
    assert.deepEqual(await headings(),days,choice);
  }
  assert.ok((await items(login,'.archive-below')).includes('work-time'),'Agent time is hidden in the layout, but sorted by');
  assert.equal(await row(oldLog).locator('.archive-time').textContent(),await page.evaluate(at=>new Date(at).toLocaleDateString(),old.getTime()));
  await until(async()=>await saved()==='time','The order is saved'); await shot('archive-sorted');
  await page.getByRole('button',{name:'Back to tasks',exact:true}).click(); await open(); await row(login).waitFor();
  assert.equal(await sorting().inputValue(),'time');
  await sorting().selectOption({label:'Archived'}); await until(async()=>(await headings()).length===3,'Days again');
  await until(async()=>await saved()===undefined,'The default is not written');
  // In a narrow window the time makes room for the buttons.
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(340,620)); await page.waitForFunction(()=>innerWidth===340);
  assert.equal(await row(login).locator('.archive-time').isVisible(),false);
  const tops = await row(login).locator('.aux-heading').evaluate(node=>[...node.querySelectorAll('.task-title, button')].map(n=>{ const box = n.getBoundingClientRect(); return box.top + box.height/2; }));
  assert.ok(Math.max(...tops)-Math.min(...tops) < 6,'One title line: '+tops); await page.screenshot({path:join(root,'archive-340.png')});
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(880,620)); await page.waitForFunction(()=>innerWidth===880);

  // The gear opens the layout; its changes save themselves and reach the open list.
  await archive().getByRole('button',{name:'Choose what Archive rows show…',exact:true}).click();
  const settings = page.locator('#settings-pane-actions'), shown = label => settings.getByRole('checkbox',{name:`Show ${label} in Archive`,exact:true});
  assert.equal(await settings.getByRole('tab',{name:'Archive',exact:true}).getAttribute('aria-selected'),'true');
  assert.equal(await shown('Task text').count(),0,'The text always stays'); assert.equal(await settings.getByText('Always',{exact:true}).count(),1);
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
    await until(async()=>(await items(login,'.aux-heading')).join()==='archive-state,task-id,task-text,archived-at,details,duplicate','The title line follows the layout');
    assert.deepEqual(await row(login).locator('.archive-metric').allTextContents(),['≈$0.250','00:12:34','3 · ≈$0.030']);
    assert.equal(await row(icons).locator('[data-item="children"]').count(),0,'A task without Pi Child shows none');
    assert.equal(await row(login).locator('.archive-field').textContent(),'#12');
    await search().fill('pull/12'); await until(async()=>(await listed()).join()===String(login),'A shown field is searched');
    await search().fill('');
  };
  await check(); await shot('archive-fields');
  // Without Show details a click on the row, or the title by keyboard, still opens them. An item moves in the preview too, on its own line.
  const gear = () => archive().getByRole('button',{name:'Choose what Archive rows show…',exact:true}).click(), back = async () => { await settingsSaved(page,'Actions'); await page.getByRole('dialog',{name:'Settings',exact:true}).getByRole('button',{name:'Back',exact:true}).click(); };
  const moving = settings.locator('.archive-preview').getByRole('button',{name:'Reorder Task ID in Archive row',exact:true}), duplicateStyle = settings.getByRole('combobox',{name:'Duplicate task style',exact:true});
  await gear(); await shown('Show details').uncheck(); await duplicateStyle.selectOption({label:'Icon + text'}); await moving.press('ArrowRight');
  assert.ok(await moving.evaluate(node=>node===document.activeElement)); await back();
  await until(async()=>(await items(login,'.aux-heading')).join()==='archive-state,task-text,task-id,archived-at,duplicate','The title line follows');
  assert.equal(await row(login).locator('[data-item="duplicate"]').textContent(),'Duplicate task');
  await row(login).locator('.task-title').press('Enter'); await row(login).locator('.preview').waitFor();
  await row(login).locator('.aux-heading').click({position:{x:3,y:3}}); await row(login).locator('.preview').waitFor({state:'detached'}); await shot('no-details');
  await gear(); await shown('Show details').check(); await duplicateStyle.selectOption({label:'Icon only'}); await moving.press('ArrowLeft'); await back(); await check();
  // A hidden summary that matches still says that it is old.
  await archive().getByRole('button',{name:'Choose what Archive rows show…',exact:true}).click(); await shown('Agent summary').uncheck(); await settingsSaved(page,'Actions');
  await page.getByRole('dialog',{name:'Settings',exact:true}).getByRole('button',{name:'Back',exact:true}).click();
  await search().fill('23 icons'); await until(async()=>(await match(icons).allTextContents()).join()==='Earlier agent summary:Removed 23 icons.','The age of a hidden summary');
  await archive().getByRole('button',{name:'Choose what Archive rows show…',exact:true}).click(); await shown('Agent summary').check(); await settingsSaved(page,'Actions');
  await page.getByRole('dialog',{name:'Settings',exact:true}).getByRole('button',{name:'Back',exact:true}).click(); await search().fill('');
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
  await until(async()=>await spawns() >= idle + 2,'An unchanged database is still read again'); await new Promise(r=>setTimeout(r,1500));
  const soon = async (change, shown, text) => { change(); await shown.waitFor({state:'attached',timeout:4000}).catch(()=>assert.fail(text)); };
  await soon(()=>call('add',{text:'Added elsewhere',tag:null}),page.getByText('Added elsewhere',{exact:true}).first(),'A task added elsewhere appears without waiting for the recheck');
  await soon(()=>run('oldLog',oldLog,at-83_000,at),row(oldLog).getByText('00:01:23'),'Agent time recorded elsewhere appears without waiting for the recheck');

  // A long archive is drawn in parts, and searched whole.
  await page.getByRole('button',{name:'Back to tasks',exact:true}).click();
  const db = openStore(database), columns = db.prepare('PRAGMA table_info(notes)').all().map(c=>c.name).filter(name=>name!=='id');
  const copy = db.prepare(`INSERT INTO notes (${columns}) SELECT ${columns.map(name=>name==='text' ? '?' : name)} FROM notes WHERE id=?`);
  copy.run('A title '+'that goes on '.repeat(30)+'to its lastword',trip);
  db.exec('BEGIN'); for (let i=1;i<=250;i++) copy.run(`Bulk ${String(i).padStart(3,'0')}`,trip); db.exec('COMMIT'); db.close();
  // Until the first read succeeds, the page says what it waits for.
  await app.evaluate(()=>{ const child = process.getBuiltinModule('node:child_process'), spawn = child.spawn; globalThis.__broken = true;
    child.spawn = (command,args,options)=>globalThis.__broken ? spawn('/bin/sh',['-c','sleep 1; exit 1'],options) : spawn(command,args,options); });
  await open(); await archive().getByText('Loading archive…',{exact:true}).waitFor();
  await archive().getByText('The archive could not be read. Trying again…',{exact:true}).waitFor();
  await app.evaluate(()=>{ globalThis.__broken = false; });
  await until(async()=>(await listed()).length===100,'The first 100 rows');
  const more = count => archive().getByRole('button',{name:`Show ${count} more`,exact:true});
  await more(100).click(); await until(async()=>(await listed()).length===200,'100 more');
  await more(55).click(); await until(async()=>(await listed()).length===255,'The rest'); assert.equal(await archive().locator('.archive-more').count(),0);
  await search().fill('bulk 001'); await until(async()=>(await listed()).length===1,'A task beyond the first 100');
  await search().fill('lastword'); await until(async()=>(await archive().locator('mark').allTextContents()).join()==='lastword','The end of a long title');
  assert.ok(await archive().locator('mark').evaluate(node=>node.getBoundingClientRect().right <= node.closest('.task-title').getBoundingClientRect().right),'The match in a long title is in sight');
  await page.screenshot({path:join(root,'archive-long.png')});
  const failing = call('add',{text:'Move the backups',tag:null}), { revision } = call('transition',{id:failing.id,revision:call('snapshot',{view:'active'}).notes.find(n=>n.id===failing.id).updated_at,state:'active',action:'start'});
  call('transition',{id:failing.id,revision,state:'in_progress',action:'rm'}); await search().fill('');
  await until(async()=>/^Failed · /.test(await row(failing.id).getByRole('img').first().getAttribute('alt')),'A task removed while in progress is listed as failed');
  await page.screenshot({path:join(root,'archive-failed.png')});
  await page.keyboard.press('Escape');
  // Command history: pick a command, filter by tag, open an archived and an open task.
  const audit = call('add',{text:'Audit the parser',tag:'home'}).id;
  // The history opens a task for editing only once the task list has it.
  await page.locator(`[data-id="${audit}"]`).waitFor({state:'attached'});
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
  await rows.first().click(); await page.getByRole('dialog',{name:`Task ${audit}`,exact:true}).waitFor();
  // The history also opens an archived task past the first 100 rows.
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await commands.waitFor({state:'detached'});
  use('c4',oldLog,'deep','',Date.now()-86400e3,Date.now()-86400e3+5000);
  await page.getByRole('button',{name:'Command history',exact:true}).click(); await rows.first().waitFor();
  await commands.getByRole('button',{name:/^Command: /}).click(); await page.getByRole('dialog',{name:'Command',exact:true}).getByRole('button',{name:'/deep',exact:true}).click();
  await rows.first().click(); await row(oldLog).locator('.preview').waitFor();
  assert.ok((await listed()).indexOf(oldLog) >= 100,'Past the first 100 rows');
  assert.ok(await row(oldLog).evaluate(node=>{ const box = node.getBoundingClientRect(); return box.top >= 0 && box.top < innerHeight; }),'The task is in sight');
  await page.keyboard.press('Escape'); await archive().waitFor({state:'detached'}); await page.keyboard.press('Escape'); await page.locator('.aux-page').waitFor({state:'detached'});
  // Row items switches parts of the task rows; hidden ones return to their places, in any order and after a restart.
  const agentTask = JSON.parse(execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','agent','create','--text=Check the row','--tag=app','--pi-session-id','a1234567-89ab-4cde-8fab-0123456789ab'],{env,encoding:'utf8'})).id;
  const elements = () => page.locator(`.task-row[data-id="${agentTask}"] [data-row-element]`).evaluateAll(nodes=>nodes.map(node=>node.dataset.rowElement));
  const same = (row, text) => until(async()=>JSON.stringify(await elements())===JSON.stringify(row),text);
  const rowItems = () => page.getByRole('button',{name:/^Row items/}), item = id => page.locator(`#row-items [data-item="${id}"]`);
  await page.locator(`.task-row[data-id="${agentTask}"]`).waitFor(); await rowItems().click();
  if (!(await elements()).includes('task-id')) await item('task-id').click();
  const full = await elements(); assert.ok(['task-id','task-tag','origin'].every(id=>full.includes(id)),full.join());
  await item('task-id').click(); await item('origin').click();
  await same(full.filter(id=>id!=='task-id'&&id!=='origin'),'Both items leave the row while the switches stay open');
  assert.equal(await item('origin').getAttribute('aria-pressed'),'false'); await shot('row-items');
  await page.keyboard.press('Escape'); await page.locator('#row-items').waitFor({state:'detached'});
  await until(async()=>JSON.parse(await readFile(stateFile,'utf8')).rowToggles?.last==='origin','The switches are saved');
  // A task with an unsent answer to what the judge asked before it found the task finished, below.
  const answered = call('add',{text:'Judged with a PR',tag:'app'});
  await closeApp(app); await writeFile(stateFile,JSON.stringify({...JSON.parse(await readFile(stateFile,'utf8')),replies:{[answered.id]:{action:'changes',text:'Yes, both',about:7}}}));
  ({ app, page } = await launch()); await page.locator(`.task-row[data-id="${agentTask}"]`).waitFor();
  assert.equal(await rowItems().getAttribute('title'),'Row items · Right-click to show Agent origin');
  await rowItems().click({button:'right'}); await same(full.filter(id=>id!=='task-id'),'Right-click repeats the last switch');
  await rowItems().click(); await item('task-id').click(); await same(full,'The items are back in their places');
  assert.deepEqual(full.slice(-2),['preview','actions']);
  for (const id of ['preview','actions']) await item(id).click();
  await same(full.slice(0,-2),'Neighbouring actions leave the row');
  for (const id of ['preview','actions']) await item(id).click();
  await same(full,'Neighbouring actions keep their order');
  const counted = page.locator('.task-row .character-count');
  if (!await counted.count()) throw new Error('A listed task needs text below its title');
  await item('more-lines').click(); await until(async()=>!await counted.count(),'The body character count leaves every row');
  await item('more-lines').click(); await until(async()=>await counted.count(),'The body character count returns');
  // Selecting tasks closes the switches, so one Escape leaves the selection.
  await page.locator(`.task-row[data-id="${agentTask}"] .task-title`).click({modifiers:['Control']}); await page.locator('#row-items').waitFor({state:'detached'});
  await page.keyboard.press('Escape'); await page.locator('#composer').waitFor();
  // The shortest window still shows the switches and the toolbar.
  await rowItems().click(); await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(280,120)); await page.waitForFunction(()=>innerHeight<=130);
  assert.ok(await page.locator('#toolbar').evaluate(node=>node.getBoundingClientRect().bottom<=innerHeight),'The toolbar stays in the window'); await page.screenshot({path:join(root,'row-items-short.png')});
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(880,620)); await page.waitForFunction(()=>innerWidth===880); await page.keyboard.press('Escape');
  // Tasks the judge completed: counted until checked, and changes stay with the task when no session can take them.
  const judge = ({ id }, at, thinking, prs) => {
    const run = 'judged'+id, file = join(root,run+'.jsonl'), db = openStore(database), local = () => openStore(database+'.local.db');
    db.prepare('UPDATE notes SET agent_notes=? WHERE id=?').run(JSON.stringify(prs.length ? {PRs:prs.map(pr=>pr.url)} : {}),id); db.close();
    const note = () => call('snapshot',{view:'active'}).notes.find(n=>n.id===id);
    call('transition',{id,revision:note().updated_at,state:'active',action:'start'});
    LocalStore.recordRun(database,{id:run,task:id,file,started:at,finished:at,usd:0.1}); LocalStore.recordStop(database,id,run,at);
    assert.ok(LocalStore.recordVerdict(database,id,run,{verdict:'finished',reason:`Merged ${prs[0]?.url ?? 'by hand'}.`,model:'example/astra',thinking,usd:0.02,commits:{}},'content'));
    assert.ok(LocalStore.finish(database,id,run,'content',prs,()=>{ call('transition',{id,revision:note().updated_at,state:'in_progress',action:'done'}); return true; }));
    const store = local(); store.prepare('INSERT INTO task_sessions VALUES(?,?,?,?,?,0,?)').run(id,randomUUID(),file,1,null,at); store.close();
    return { id, file };
  };
  const merged = judge(answered,Date.now()-2000,'low',[{url:'https://github.com/org/repo/pull/31',merge:'c'.repeat(40),checks:'passed'}]), plain = judge(call('add',{text:'Judged without a PR',tag:'app'}),Date.now()-1000,'low',[]);
  await writeFile(merged.file,''); // Its session is closed, the other one is gone.
  const archiveButton = count => page.getByRole('button',{name:'Archive'+(count ? ` · ${count} finished by agent, not checked` : ''),exact:true});
  await archiveButton(2).click(); await archive().getByRole('button',{name:'Finished by agent · 2 not checked',exact:true}).click();
  await until(async()=>(await listed()).join()===[plain.id,merged.id].join(),'Only tasks finished by the agent');
  assert.deepEqual(await archive().locator('.archive-day').allTextContents(),['Not checked · 2']);
  await row(merged.id).getByRole('button',{name:'Show details',exact:true}).click();
  const card = row(merged.id).getByRole('region',{name:'Judge',exact:true}); await shot('judged');
  assert.equal(await card.locator('.judge-facts').innerText().then(text=>text.replace(/\s+/g,' ')),'Merged #31 as ccccccc · checks passed Sent back Never Judge astra · low thinking · 1 verdict · $0.020');
  assert.equal(await card.getByRole('link',{name:'ccccccc',exact:true}).getAttribute('href'),'https://github.com/org/repo/commit/'+'c'.repeat(40));
  await card.getByRole('button',{name:'Looks good',exact:true}).click(); await archiveButton(1).waitFor();
  assert.deepEqual(await archive().locator('.archive-day').allTextContents(),['Not checked · 1','Checked · 1']);
  assert.equal(await page.evaluate(()=>document.activeElement.closest('[data-task]')?.dataset.task),String(plain.id),'The next one to check');
  await archive().getByRole('button',{name:'Undo',exact:true}).click(); await archiveButton(2).waitFor(); assert.ok(await card.getByRole('button',{name:'Looks good',exact:true}).evaluate(node=>node===document.activeElement));
  // Its tag has no folder, so nothing can open the session: the task stays, with the text.
  const changes = card.getByRole('textbox',{name:'Requested changes',exact:true});
  await card.getByRole('button',{name:'Request changes',exact:true}).click(); assert.equal(await changes.inputValue(),'','An answer is no change to this report'); await changes.fill('Keep the old order'); await page.keyboard.press('Tab'); await page.keyboard.press('Escape'); await changes.waitFor({state:'detached'});
  await card.getByRole('button',{name:'Request changes',exact:true}).click(); assert.equal(await changes.inputValue(),'Keep the old order'); await changes.press('Control+Enter');
  await card.getByRole('alert').getByText('Not sent: Its tag has no folder. The task stays in the archive, and your text is kept.',{exact:true}).waitFor(); await shot('judged-failed');
  assert.equal(call('snapshot',{view:'archive'}).notes.some(note=>note.id===merged.id),true); assert.equal(await changes.inputValue(),'Keep the old order');
  // An open session takes them.
  LocalStore.openTask(database,'0190a0a0-0000-7000-8000-000000000001',merged.file,merged.id); LocalStore.openTask(database,'0190a0a0-0000-7000-8000-000000000001',merged.file,null);
  { const store = openStore(database+'.local.db'); store.prepare("DELETE FROM task_sessions WHERE file=? AND session<>'0190a0a0-0000-7000-8000-000000000001'").run(merged.file); store.close(); }
  await card.getByText(/^Reopens the task and sends this to its Pi session\./).waitFor(); await changes.press('Control+Enter');
  await archive().getByText('Reopened “Judged with a PR”. Its Pi session gets your text.',{exact:true}).waitFor(); await archiveButton(1).waitFor();
  assert.deepEqual(LocalStore.requestedChanges(database,merged.file),{task:merged.id,text:'Keep the old order'});
  await archive().getByRole('button',{name:'Go to task',exact:true}).click(); await page.locator(`.task-row.progress[data-id="${merged.id}"]`).waitFor();
  // A failed save puts the row back, before Settings copies it.
  await rowItems().click(); await app.evaluate(({ipcMain})=>{ ipcMain.removeHandler('save-state'); ipcMain.handle('save-state',async()=>{ await new Promise(done=>setTimeout(done,300)); throw new Error('disk full'); }); });
  await item('preview').click(); await item('actions').click(); await page.getByText(/disk full/).first().waitFor(); await same(full,'Unsaved switches are undone');
  await item('preview').click(); await page.locator('#toolbar').getByRole('button',{name:'Settings',exact:true}).click(); await page.locator('.settings-page').waitFor();
  assert.deepEqual(await elements(),full);
  // Pinote stays open while saves fail.
  await app.evaluate(({ipcMain})=>{ ipcMain.removeHandler('save-state'); ipcMain.handle('save-state',()=>undefined); });
  passed = true;
} finally {
  if (!passed && app) await saveFailure(app, root).catch(()=>{});
  if (app) await closeApp(app).catch(()=>{});
  if (passed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true}); else console.error('Artifacts: ' + root);
}
console.log('Archive passed.');
