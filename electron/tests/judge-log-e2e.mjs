// The judge log: a judgement followed live from its first thought to its verdict, what the judge got, earlier verdicts and tries, and the ways to the page.
// And a check the user asks for with a click on the crossed-out gavel.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { launchApp } from './launch.mjs';
import { saveFailure } from './diagnostics.mjs';
import { closeApp } from './close-app.mjs';
import { bridgeCaller } from './bridge-call.mjs';
import { initialState } from '../src/protocol.ts';
import { judgedContent, LAST_START, LocalStore } from '../../pi/extension/local-store.ts';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
// About noon here, whenever it runs: the headings depend on the day. Before any date is read.
const ahead = 12-new Date().getUTCHours(); process.env.TZ = `Etc/GMT${ahead>0?'-':'+'}${Math.abs(ahead)}`;
const root = await mkdtemp(join(tmpdir(), 'pinote-judge-log-e2e-')), bin = join(root,'bin');
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory', PATH: bin + ':' + process.env.PATH, TEST_ROOT: root };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_WINDOW_ID','KITTY_LISTEN_ON','ELECTRON_RUN_AS_NODE','PINOTE_LAUNCH_TASK','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name],{recursive:true,mode:0o700});
await mkdir(bin);
// Pi thinks and answers once the test lets it, and writes its session as the real one does.
await writeFile(join(bin,'pi'),`#!${process.execPath}
const fs = require('node:fs'), { join } = require('node:path'), args = process.argv.slice(2), root = process.env.TEST_ROOT;
if (args[0] !== '--mode') process.exit(0);
const input = fs.readFileSync(0,'utf8'), dir = args[args.indexOf('--session-dir')+1], id = '0199f3c2-7d1e-7a40-8000-' + String(Date.now()).padStart(12,'0'), file = join(dir, '2026-01-01T00-00-00-000Z_' + id + '.jsonl');
const say = event => console.log(JSON.stringify(event)), save = message => fs.appendFileSync(file, JSON.stringify({ type:'message', timestamp:new Date().toISOString(), message }) + '\\n');
const gate = name => { while (!fs.existsSync(join(root,name))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50); };
const part = (type, delta) => say({ type:'message_update', assistantMessageEvent:{ type, delta } });
fs.appendFileSync(file, JSON.stringify({ type:'session', version:3, id }) + '\\n'); say({ type:'session', version:3, id });
save({ role:'system', content:'', sections:{ preamble:args[args.indexOf('--system-prompt')+1] } }); save({ role:'user', content:[{ type:'text', text:input }] });
if (/"task": ?"READ ONLY/.test(input)) {
  const tasks = [['Keep a webhook whose retry fails during a restart',true],['Stop retrying after a 410 response',true],['Show the next retry time',false]].map(([title,important]) => ({ title, text:'The review says why.', important }));
  say({ type:'message_end', message:{ role:'assistant', stopReason:'stop', usage:{ cost:{ total:0.01 } }, content:[{ type:'text', text:JSON.stringify({ reason:'Nothing is left but to read the review.', verdict:'finished', to_read:true, follow_ups:tasks }) }] } }); process.exit(0);
}
if (JSON.parse(input).task.startsWith('Rotate')) process.exit(1);
say({ type:'message_start', message:{ role:'assistant' } });
gate('think'); part('thinking_start'); part('thinking_delta','The task asks for a progress bar. '); gate('think-more'); part('thinking_delta','The agent says that it is there.');
gate('answer'); const text = '{"reason":"The bar is there and nothing is left.","verdict":"finished","to_read":false,"worth_knowing":["Uploads over 2 GB show no progress."],"follow_ups":[{"title":"Show the speed","text":"Uploads can stall.","important":true},{"title":"Add a sound","text":"Only if people ask.","important":false}]}'; part('text_delta', text);
const message = { role:'assistant', stopReason:'stop', usage:{ input:2300, output:142, cacheRead:10, cacheWrite:0, cost:{ total:0.015 } }, content:[{ type:'thinking', thinking:'The task asks for a progress bar. The agent says that it is there.' }, { type:'text', text }] };
save(message); say({ type:'message_end', message });
`,{mode:0o700});
await writeFile(join(bin,'gh'),'#!/bin/sh\nexit 1\n',{mode:0o700}); // No request leaves the test.
const allow = name => writeFile(join(root,name),'');
await mkdir(join(env.XDG_DATA_HOME,'pinote/electron'),{recursive:true}); await writeFile(join(env.XDG_DATA_HOME,'pinote/electron/window.json'),JSON.stringify({width:880,height:860}));
const stateFile = join(env.XDG_DATA_HOME,'pinote/electron/state.json'), initial = initialState();
initial.toolbar.hidden = initial.toolbar.hidden.filter(id => !['archive','judgeLog'].includes(id));
await writeFile(stateFile,JSON.stringify({...initial,judgeModel:'example/large',judgeMarksDone:true,launchJudge:true}));
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env), database = call('handshake',{}).database;
const until = async (check, text) => { for (let i=0;i<150;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };
call('create_tag',{name:'app',folder:null}); call('create_tag',{name:'docs',folder:null});
const find = id => call('snapshot',{view:'active'}).notes.find(note=>note.id===id);
const started = (text, tag) => { const { id } = call('add',{text,tag}); call('transition',{id,revision:find(id).updated_at,state:'active',action:'start'}); return id; };
const now = Date.now(), minute = 60_000, day = 24*60*minute, url = 'https://github.com/acme/app/pull/415', head = 'a'.repeat(40);
const stop = (run, task, finished) => { LocalStore.recordRun(database,{id:run,task,file:join(root,task+'.jsonl'),started:finished-minute,finished,usd:null}); LocalStore.recordStop(database,task,run,finished); };
const change = (sql, ...values) => { const db = new DatabaseSync(database+'.local.db'); db.exec('PRAGMA busy_timeout=2000'); db.prepare(sql).run(...values); db.close(); };
const about = task => { const db = new DatabaseSync(database), row = db.prepare(`SELECT tag,text,agent_notes,${LAST_START} AS started FROM notes WHERE id=?`).get(task); db.close(); return judgedContent({...row,agent_notes:JSON.parse(row.agent_notes)}); };
/** A verdict from before, `at` a time; as a logged try unless `steps` is missing. */
const judged = (run, task, at, verdict, reason, commits = {}, steps, answers, worthKnowing) => {
  stop(run,task,at-5000); assert.ok(LocalStore.recordVerdict(database,task,run,{verdict,reason,model:'example/large',thinking:'low',usd:0.015,commits,answers,worthKnowing},'')); change('UPDATE task_verdicts SET at=? WHERE run=?',at,run); change('UPDATE verdict_acts SET content=? WHERE run=?',about(task),run);
  if (steps) LocalStore.saveTry(database,{run,task,stopped:at-5000,started:at-4000,ended:at+10,model:'example/large',thinking:'low',usd:0.015,session:null,verdict,reason,failure:null,
    steps:[{at:at-4000,step:'checked',prs:Object.keys(commits).map(url=>({url,state:'open',checks:'passed'})),worktrees:[{path:'/tmp/wt-app-415',merged:false}]},{at:at-3000,step:'sent'},{at,step:'answered',verdict,why:reason},...steps]});
};
const retry = started('Retry failed uploads','app'), compare = started('Compare queue libraries','docs'), live = started('Show upload progress\n\nAdd a bar.','app'), dark = started('Add dark mode','app'), keys = started('Rotate the API keys','docs');
call('agent',{id:dark,revision:find(dark).updated_at,fields:{PRs:['https://github.com/acme/app/pull/420']}});
call('agent',{id:retry,revision:find(retry).updated_at,fields:{PRs:[url]}});
judged('old',compare,now-day,'needs_user','You have to choose a library.');
judged('first',retry,now-20*minute,'send_back','The test that the task asks for is missing.',{[url]:head},[{at:now-20*minute+1000,step:'sent_back',count:1,of:3,why:'open',asks:true,compacts:'120k tokens, idle for 70 min'}]);
change('UPDATE verdict_acts SET sent=?,taken=? WHERE run=?',now-20*minute+1000,now-20*minute+3000,'first');
const docs = {question:'Update the docs in the same PR?',answer:'Yes, as docs/uploads.md still says that nothing is retried.'};
judged('asked',retry,now-12*minute,'send_back','The agent asks about the docs and recommends to update them.',{[url]:head},[{at:now-12*minute+1000,step:'sent_back',count:2,of:3,why:'open',asks:true,answers:[docs]}],[docs]);
change('UPDATE verdict_acts SET sent=?,taken=? WHERE run=?',now-12*minute+1000,now-12*minute+3000,'asked');
const known = ['After the merge, restart the upload server.','It also ends uploads over 2 GB, see https://example.com/limits.'];
judged('second',retry,now-6*minute,'finished','The PR has the retry and its test.',{[url]:head},[],undefined,known);

let app, page, passed = false; const errors = [];
try {
  app = await launchApp({ env }); page = await app.firstWindow(); page.on('pageerror',e=>errors.push(String(e))); await page.locator('#draft[aria-readonly="false"]').waitFor();
  const log = page.getByRole('dialog',{name:'Judge log',exact:true}), shot = name => page.screenshot({path:join(root,`${name}.png`)}), row = title => log.locator('.judge-row',{hasText:title});
  const groups = () => log.locator('h3').allTextContents(), open = async item => { await item.getByRole('button',{name:'Show details',exact:true}).click(); await item.getByText('Agent stopped').waitFor(); };
  const status = (id,text) => until(async()=>await page.locator(`#checklist .task-row[data-id="${id}"] .task-status`).textContent()===text,`The row says ${text}`);
  // The strip above the editor: what the judge does, its last verdict, and the ways to the log.
  const strip = page.getByRole('group',{name:'Judge status',exact:true}), does = strip.locator('.judge-strip-now'), last = strip.locator('.judge-strip-last'), says = async (part,text) => until(async()=>text.test((await part.innerText()).replace(/\s+/g,' ')),`The strip says ${text}`);
  await says(does,/^Idle$/); await says(last,/^Last Finished Retry failed uploads [67] min ago$/); assert.match(await last.getAttribute('title'),/Waits until you merge #415\n/); await shot('judge-strip-idle');
  await last.click(); await row('Retry failed').first().getByText('Judge answered: Finished').waitFor(); assert.ok(await strip.isVisible(),'Also below a page'); await page.keyboard.press('Escape'); await log.waitFor({state:'detached'});
  await does.click(); await row('Retry failed').first().waitFor();
  assert.deepEqual(await groups(),['Today · 3','Yesterday · 1']);
  // Earlier ones: the outcome beside the reason, what followed, and the way to the next judgement.
  assert.equal(await row('Retry failed').first().locator('.judge-reason').textContent(),'Waits until you merge #415 · The PR has the retry and its test.');
  const asked = row('Retry failed').nth(1); await open(asked); assert.equal(await asked.locator('.judge-step').nth(4).textContent(),'Pinote sent the agent back with a yes · 2 of 3');
  await asked.getByRole('button',{name:'Message to the agent',exact:true}).click(); assert.match(await asked.getByRole('region',{name:'Message to the agent',exact:true}).textContent(),/as if the user had said yes[^]*Update the docs in the same PR\?/);
  const back = row('Retry failed').nth(2); await open(back);
  assert.deepEqual(await back.locator('.judge-step').allTextContents(),['Agent stopped','Pinote checked its work','Sent to the judge · large · low thinking','Judge answered: Agent can go on','Pinote sent the agent back · 1 of 3','Agent went on · in its open Pi session']);
  await back.getByRole('button',{name:'Message to the agent',exact:true}).click(); assert.match(await back.getByRole('region',{name:'Message to the agent',exact:true}).textContent(),/The test that the task asks for is missing\./);
  await asked.getByRole('button',{name:/^Show the judgement at/}).click(); await row('Retry failed').first().getByText('Judge answered: Finished').waitFor(); assert.match(await row('Retry failed').first().locator('.judge-steps, ol').first().textContent(),/Worth knowing.*restart the upload server/); await shot('judge-log-history');
  const before = row('Compare queue'); await open(before); await before.getByText('Judged before sessions were saved').waitFor();
  const search = log.getByRole('searchbox',{name:'Find in judge log',exact:true});
  await search.fill('choose a lib'); assert.deepEqual(await groups(),['Yesterday · 1']); await search.fill('');
  await log.getByLabel('Verdict',{exact:true}).selectOption('finished'); assert.deepEqual(await groups(),['Today · 1']); await log.getByLabel('Verdict',{exact:true}).selectOption('');
  // One whose details cannot be read says so, until it is tried again. Those opened after it are read.
  await page.keyboard.press('Escape'); await log.waitFor({state:'detached'});
  await app.evaluate(({ipcMain})=>{ const real = ipcMain._invokeHandlers.get('backend'); let broken; globalThis.repair = () => { ipcMain.removeHandler('backend'); ipcMain.handle('backend',real); }; ipcMain.removeHandler('backend');
    ipcMain.handle('backend',(event,op,params)=>op==='judge_try' && params.try===(broken ??= params.try) ? {protocol:1,ok:false,error:{code:'invalid',message:'Injected failure'}} : real(event,op,params)); });
  await does.click(); const unread = row('Retry failed').first(); await unread.getByRole('button',{name:'Show details',exact:true}).click(); await unread.getByText('The details could not be read.').waitFor();
  await open(row('Retry failed').nth(1)); assert.equal(await unread.getByText('Agent stopped').count(),0); await shot('judge-log-unread');
  await app.evaluate(()=>globalThis.repair()); await unread.getByRole('button',{name:'Try again',exact:true}).click(); await unread.getByText('Judge answered: Finished').waitFor(); assert.equal(await unread.getByRole('button',{name:'Try again',exact:true}).count(),0);
  // One that goes on now opens by itself, first without a thought, then as the model writes.
  await writeFile(join(root,live+'.jsonl'),[{role:'user',content:'go'},{role:'assistant',stopReason:'stop',content:'The bar is in the list.'}].map((message,i)=>JSON.stringify({type:'message',timestamp:new Date(now-1000+i).toISOString(),message})).join('\n')+'\n');
  stop('live',live,Date.now()); const going = row('Show upload'); await going.getByText('Waiting for the answer').waitFor();
  assert.deepEqual((await groups())[0],'Now · 1'); assert.match(await going.locator('.judge-when').textContent(),/^Judging · \d+ s$/); await says(does,/^Judging · \d+ s Show upload progress$/); await status(live,'Judging'); await shot('judge-strip-judging');
  await allow('think'); await until(async()=>await going.locator('.judge-thought.writing').textContent()==='The task asks for a progress bar. ','The first thought');
  await going.getByRole('button',{name:'Messages · 2',exact:true}).click();
  assert.deepEqual(await going.locator('.judge-message').allTextContents(),['Yougo','AgentThe bar is in the list.']); await going.getByText(/^As the judge got them: without tool calls/).waitFor();
  await allow('think-more'); await until(async()=>/says that it is there\.$/.test(await going.locator('.judge-thought').textContent()),'More of it, with the messages still open'); await shot('judge-log-live');
  await allow('answer'); await going.getByText('Judge answered: Finished').waitFor(); await going.getByText('The bar is there and nothing is left.',{exact:true}).first().waitFor();
  const raw = going.getByRole('button',{name:'Raw answer',exact:true}), json = going.getByText('"verdict":"finished"'); assert.equal(await json.count(),0); await raw.click(); await json.waitFor(); await raw.click(); await json.waitFor({state:'hidden'}); await until(async()=>(await groups())[0]==='Today · 4','It moved to today');
  assert.match(await going.locator('footer').textContent(),/^Pi session 0199f3c2-7d1e-7a40 · 2,310 tokens in, 142 out · \$0\.015$/); assert.equal(await going.locator('.judge-message').count(),2,'What was open stays open');
  await going.getByText('Pinote marked the task Done').waitFor(); await shot('judge-log-done');
  // It completed the task, so what it ticked is a task now.
  assert.deepEqual((await going.locator('.judge-step').allTextContents()).slice(-5),['Judge answered: Finished','Worth knowing','Judge suggested follow-ups · 1 of 2 ticked','Pinote created a follow-up · as its task was done','Pinote marked the task Done']);
  await going.getByText('☐ Add a sound').waitFor(); await page.keyboard.press('Escape'); await page.locator('.task-row',{hasText:'Show the speed'}).waitFor(); assert.equal(await page.locator('.task-row',{hasText:'Add a sound'}).count(),0);
  await page.getByRole('button',{name:'Judge log',exact:true}).click(); await going.getByRole('button',{name:'Show details',exact:true}).click(); await going.locator('footer').waitFor();
  await going.getByRole('button',{name:'Copy session path',exact:true}).click(); const path = await app.evaluate(({clipboard})=>clipboard.readText());
  assert.ok(path.startsWith(join(env.XDG_DATA_HOME,'pinote/judge-sessions/'))); assert.match(await readFile(path,'utf8'),/progress bar/); assert.equal((await stat(join(path,'..'))).mode&0o777,0o700); assert.equal((await readdir(join(path,'..'))).length,1);
  // What was created opens where it is, here with a reminder.
  const speed = call('snapshot',{view:'active'}).notes.find(({text})=>text.startsWith('Show the speed')); call('schedule',{id:speed.id,revision:speed.updated_at,when:'2099-01-01T10:00'});
  await page.locator(`.task-row[data-id="${speed.id}"]`).waitFor({state:'detached'}); await going.getByRole('button',{name:'Show the speed',exact:true}).click();
  const scheduled = page.locator(`[data-task="${speed.id}"]`); await scheduled.waitFor(); await page.keyboard.press('Escape'); await scheduled.waitFor({state:'detached'});
  // Others wait, or failed and are tried again: that try stands above until the next one.
  for (const id of [dark,keys]) await writeFile(join(root,id+'.jsonl'),JSON.stringify({type:'message',timestamp:new Date().toISOString(),message:{role:'assistant',stopReason:'stop',content:'Done.'}})+'\n');
  stop('dark',dark,Date.now()+500); stop('keys',keys,Date.now()+500); await row('Rotate the API').locator('.judge-when').filter({hasText:/^Try 2 of 3 in \d+ s$/}).waitFor();
  // Until the log is read again, the failed try can also stand with the others.
  await until(async()=>(await groups()).join()==='Now · 2,Today · 4,Yesterday · 1','Two wait above the others'); await says(does,/^Try 2 of 3 in \d+ s Rotate the API keys \+1 waiting$/); await says(last,/^Last Not judged Rotate the API keys \d+ s ago$/); await status(keys,'Judge · waiting'); assert.match(await does.getAttribute('title'),/Add dark mode: Waits for the checks of .*pull\/420/);
  await log.getByLabel('Verdict',{exact:true}).selectOption('none'); await row('Rotate the API').waitFor(); /* The failed try has no verdict. */ await log.getByLabel('Verdict',{exact:true}).selectOption(''); assert.match(await row('Add dark mode').locator('.judge-reason').textContent(),/^Waits for the checks of #420 \(/);
  await row('Rotate the API').getByText('The judge model did not answer: the request failed.').waitFor(); await row('Rotate the API').getByRole('button',{name:'Instructions',exact:true}).waitFor(); await log.locator('.aux-list').evaluate(list=>{ list.scrollTop = 0; }); await shot('judge-log-waiting');
  // The task and the Archive lead to their judgement.
  await page.keyboard.press('Escape'); await log.waitFor({state:'detached'});
  // What was accepted for the user is there when they review the task, and once it is done.
  assert.ok(LocalStore.finish(database,retry,'second',about(retry),[{url,checks:'passed'}],()=>true,true)); const accepted = page.getByRole('region',{name:'Accepted for you',exact:true}), review = page.locator('.review-page');
  await page.locator(`.task-row[data-id="${retry}"] .task-status[data-status=review]`).click(); await accepted.waitFor(); assert.equal(await review.locator('.judge-card').count(),2);
  assert.match(await accepted.textContent(),/^Accepted for you.*Update the docs in the same PR\?Yes, as docs\/uploads\.md still says that nothing is retried\.$/); assert.match(await review.locator('.judge-card').first().textContent(),/has the retry and its test\..*Worth knowingAfter the merge, restart the upload server\.It also/); await accepted.scrollIntoViewIfNeeded(); await shot('judge-accepted');
  await page.keyboard.press('Escape'); await review.waitFor({state:'detached'});
  await page.getByRole('button',{name:/^Archive/}).click(); const archived = page.getByRole('dialog',{name:'Archive',exact:true}); await archived.locator(`[data-task="${live}"]`).getByRole('button',{name:'Show details',exact:true}).click();
  await archived.locator('.judge-facts').getByRole('button',{name:'Show the speed',exact:true}).waitFor(); await archived.locator('.judge-facts').getByText('Uploads over 2 GB show no progress.').waitFor(); await shot('judge-known-archive'); await archived.getByRole('button',{name:'Show in Judge log',exact:true}).click(); await going.getByText('Judge answered: Finished').waitFor(); await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
  await page.locator(`.task-row[data-id="${compare}"] .task-title`).click(); await page.locator('.review-page').getByRole('button',{name:'Show in Judge log',exact:true}).click();
  await before.getByText('Judged before sessions were saved').waitFor();
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(400,700)); await page.waitForFunction(()=>innerWidth===400); await says(last,/^Last Not judged$/); await shot('judge-log-narrow');
  assert.ok(await log.locator('.aux-list').evaluate(list=>list.scrollWidth<=list.clientWidth),'It fits a narrow window');
  // The menu has it while a judge model is set or something was judged.
  const menu = await app.evaluate(async({Menu,BrowserWindow})=>{ const build = Menu.buildFromTemplate; let items; Menu.buildFromTemplate = template => { items = template.map(({id,icon})=>id&&[id,!icon?.isEmpty()]).filter(Boolean); const made = build(template); made.popup = ({callback}) => callback?.(); return made; };
    try { await BrowserWindow.getAllWindows()[0].webContents.executeJavaScript("window.pinote.popupMenu({kind:'app',x:1,y:1})"); } finally { Menu.buildFromTemplate = build; } return items; });
  assert.deepEqual(menu.find(([id])=>id==='judgeLog'),['judgeLog',true]);
  // A third failure of a stop that had a verdict: the strip leads to that try, not to the verdict.
  await page.keyboard.press('Escape'); await log.waitFor({state:'detached'}); const at = Date.now();
  LocalStore.saveTry(database,{run:'second',task:retry,stopped:now-6*minute-5000,started:at,ended:at+1,model:null,thinking:null,usd:null,session:null,verdict:null,reason:null,failure:'No answer.',steps:[{at,step:'failed',why:'No answer.'},{at,step:'gave_up',count:3}]}); LocalStore.outdateVerdict(database,'second');
  await says(last,/^Last Gave up after 3 tries$/); await last.click(); await row('Retry failed').first().getByText('Pinote gave up').waitFor();
  // Off, only that is saved.
  const saved = async () => JSON.parse(await readFile(stateFile,'utf8')), toggle = page.getByRole('checkbox',{name:/^Show judge status/});
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(880,860)); await page.waitForFunction(()=>innerWidth===880);
  await log.getByRole('button',{name:'Choose the judge model…',exact:true}).click(); await toggle.waitFor(); await until(()=>toggle.isEnabled(),'The settings load'); await shot('judge-strip-setting');
  await toggle.click({force:true}); await page.keyboard.press('Control+s'); await strip.waitFor({state:'hidden'}); await until(async()=>(await saved()).judgeStatusHidden===true,'Off is saved');
  await toggle.click({force:true}); await page.keyboard.press('Control+s'); await strip.waitFor(); await until(async()=>!('judgeStatusHidden' in await saved()),'On is not');
  await page.keyboard.press('Escape'); await page.getByRole('dialog',{name:'Settings',exact:true}).waitFor({state:'detached'}); await until(async()=>{ if (!await page.locator('.review-page, .aux-page').count()) return true; await page.keyboard.press('Escape'); },'Every page closes');
  // A READ ONLY task is not judged, until a click asks for one check. Before its agent stops, that can be taken back.
  const audit = started('READ ONLY: review how webhooks are retried\n\n- what can get lost?','docs'), own = page.locator(`.task-row[data-id="${audit}"]`), gavel = own.locator('button[data-row-element="judge"]'), mark = text => until(async()=>await gavel.count()===1 && await gavel.getAttribute('title')===text,`The gavel says ${text}`);
  const never = 'Will not be judged: it is READ ONLY\nClick to judge it once its agent stops, for its verdict and follow-ups only';
  await mark(never); const idle = started('Judged as always','docs'), plain = page.locator(`.task-row[data-id="${idle}"] .verdict.planned`); await plain.waitFor();
  await until(async()=>(await gavel.boundingBox())?.width===await plain.evaluate(node=>node.getBoundingClientRect().width+parseFloat(getComputedStyle(node).marginLeft)+parseFloat(getComputedStyle(node).marginRight)),'As wide as the gavel'); await shot('judge-mark-before');
  await gavel.click(); await mark('Will be judged once its agent stops, as you asked\nClick to cancel'); assert.ok(await gavel.evaluate(node=>node===document.activeElement),'The focus stays'); await gavel.click(); await mark(never);
  await writeFile(join(root,audit+'.jsonl'),[{role:'user',content:'go'},{role:'assistant',stopReason:'stop',content:'The review. I suggest three tasks.'}].map((message,i)=>JSON.stringify({type:'message',timestamp:new Date(Date.now()-1000+i).toISOString(),message})).join('\n')+'\n'); stop('audit',audit,Date.now());
  await mark('Not judged: it is READ ONLY\nClick to judge it now, for its verdict and follow-ups only'); await shot('judge-mark'); await own.locator('.task-title').click();
  const sheet = page.locator('.review-page'), card = sheet.locator('.judge-card'), complete = text => sheet.getByRole('button',{name:`Complete${text}`,exact:true}); await complete('').waitFor(); await shot('judge-mark-page');
  await sheet.getByRole('button',{name:/^Task \d+: Not judged: it is READ ONLY/}).click(); await card.getByText('Suggested follow-ups').waitFor(); await complete(' + 2 tasks').waitFor();
  assert.match(await card.textContent(),/^Judge: Finished\. Nothing is left but to read the review\.Suggested follow-upsThe judge ticked the important ones\. Completing the task creates what is ticked\./); await shot('judge-advice-page');
  await card.getByRole('checkbox',{name:/^Stop retrying/}).uncheck(); await complete(' + 1 task').waitFor(); await page.keyboard.press('Escape'); await sheet.waitFor({state:'detached'});
  // The verdict is used for nothing but this. The task waits for the user, who creates the ticked ones with it.
  await until(async()=>await own.locator('.task-reason').textContent()==='Finished. Nothing is left but to read the review.','The line has the verdict'); assert.equal(await gavel.count(),0); await own.locator('.task-status[data-status=turn]').waitFor(); await shot('judge-advice');
  await page.waitForTimeout(5500); assert.equal(find(audit).state,'in_progress','Pinote does not complete it');
  await own.getByRole('checkbox',{name:`Task ${audit}: Complete + 1 task; right-click reset`,exact:true}).click(); await page.locator('.task-row',{hasText:'Keep a webhook whose retry'}).waitFor(); assert.equal(await page.locator('.task-row',{hasText:/Stop retrying|Show the next retry/}).count(),0);
  assert.match(await readFile(join(env.XDG_STATE_HOME,'pinote/electron',(await readdir(join(env.XDG_STATE_HOME,'pinote/electron')))[0],'app.log'),'utf8'),new RegExp(`Check of task ${audit} asked for by the user, for its verdict and follow-ups only`));
  const written = await readFile(join(env.XDG_STATE_HOME,'pinote/electron',(await readdir(join(env.XDG_STATE_HOME,'pinote/electron')))[0],'app.log'),'utf8') + await readFile(join(env.XDG_STATE_HOME,'pinote/app.log'),'utf8');
  for (const text of ['progress bar','The bar is']) assert.ok(!written.includes(text),'No conversation in the log');
  assert.deepEqual(errors,[]); passed = true;
} catch (error) { await saveFailure(app, root).catch(()=>{}); throw error; }
finally { if (app) await closeApp(app); if (passed && !process.env.KEEP) await rm(root,{recursive:true,force:true}); else console.log(root); }
console.log('judge log e2e passed');
