// Agents of ordinary tasks: summaries of their work, the judge, closed Pi sessions, watcher alerts and the alert session.
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { saveFailure } from './diagnostics.mjs';
import { launchApp } from './launch.mjs';
import { closeApp } from './close-app.mjs';
import { bridgeCaller } from './bridge-call.mjs';
import { selectTaskAction } from './task-actions.mjs';
import { judgedContent, LocalStore } from '../../pi/extension/local-store.ts';
import { Store } from '../../backend/src/store.ts';
import { settingsSaved } from './autosave.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-sessions-e2e-'));
const bin = join(root,'bin'), project = join(root,'project'), kittyLog = join(root,'kitty.log');
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory',
  PATH: `${bin}:${process.env.PATH}`, KITTY_LISTEN_ON:'unix:@pinote-e2e', TEST_KITTY_LOG: kittyLog, TEST_KITTY_LS: join(root,'kitty-ls.json') };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE','PINOTE_LAUNCH_TASK','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name], {recursive:true,mode:0o700});
await mkdir(bin); await mkdir(project);
// Kitty only records what it was asked to do.
await writeFile(join(bin,'kitty'), `#!${process.execPath}\nconst args=process.argv.slice(2);require('node:fs').appendFileSync(process.env.TEST_KITTY_LOG,JSON.stringify(args)+'\\n');if(args.includes('launch')&&require('node:fs').existsSync(process.env.TEST_KITTY_LOG+'.refuse')){process.stderr.write('Error: launch failed\\n');process.exit(1);}if(args.includes('launch')||args.includes('kitten'))process.stdout.write('42\\n');if(args.includes('ls'))process.stdout.write(require('node:fs').readFileSync(process.env.TEST_KITTY_LS));\n`,{mode:0o700});
await writeFile(env.TEST_KITTY_LS,'[]');
await writeFile(join(bin,'pi'),`#!/bin/sh
if [ "$1" = "--mode" ]; then echo "$*" > '${join(root,'pi-args')}'; cat > /dev/null; [ -e '${join(root,'answer')}' ] && exec cat '${join(root,'answer')}'; exit 1; fi
[ "$*" = "--list-models" ] || exit 1
echo 'provider   model       context  max-out  thinking  images'
echo 'example    org/astra   200K     32K      yes       no'
`,{mode:0o700});
const iconFile = join(root,'own.svg');
await writeFile(iconFile,'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#f38ba8"/></svg>');
// A narrow fixed size, like the window in use: the saved geometry disables the content-height fit.
await mkdir(join(env.XDG_DATA_HOME,'pinote/electron'),{recursive:true,mode:0o700});
await writeFile(join(env.XDG_DATA_HOME,'pinote/electron/window.json'),JSON.stringify({width:420,height:640}));
const stateFile = join(env.XDG_DATA_HOME,'pinote/electron/state.json');
const saved = async () => JSON.parse(await readFile(stateFile,'utf8'));
await writeFile(join(env.PI_CODING_AGENT_DIR,'pi-note.json'),'{}');
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env);
const note = (...args) => JSON.parse(execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify',...args],{env,encoding:'utf8'}));
const until = async (check, text) => { for (let i=0;i<100;i++) { if (await check().catch(()=>false)) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };
call('create_tag',{name:'work',folder:project});
// Both tasks have been worked on in one session, and one of them in another too.
const one = 'a1234567-89ab-4cde-8fab-0123456789ab', two = 'b1234567-89ab-4cde-8fab-0123456789ab';
const [other,paused] = [[one],[one,two]].map(sessions=>{
  let item = note('agent','create','--text=Resume me','--tag=work');
  for (const session of sessions) item = note('agent','start',String(item.id),'--expected-updated-at',item.updated_at,'--pi-session-id',session);
  call('transition',{id:item.id,revision:item.updated_at,state:item.state,action:'reset'});
  return note('agent','get',String(item.id));
});

let app, passed = false; const errors = [];
try {
  app = await launchApp({ env });
  const page = await app.firstWindow();
  page.on('pageerror',e=>errors.push(String(e)));
  await page.locator('#draft[aria-readonly="false"]').waitFor();
  const shot = name => page.screenshot({path:join(root,`${name}.png`)});
  const kittyPane = page.locator('#settings-pane-kitty');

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
    await details.getByText('Could not summarize the latest work: the request failed.').waitFor();
    // The model would fail other work alike, so that waits until it answers again.
    await rm(join(root,'pi-args')); const waiting = note('agent','create','--text=Summarize me later','--tag=work');
    LocalStore.recordRun(call('handshake',{}).database,{id:'waiting',task:waiting.id,file,started:at-1000,finished:at,usd:0.1});
    call('transition',{id:waiting.id,revision:note('agent','get',String(waiting.id)).updated_at,state:'active',action:'done'});
    await page.waitForTimeout(3000); assert.ok(!existsSync(join(root,'pi-args')),'A model that did not answer is not asked again');
    await writeFile(join(root,'answer'),JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Build fixed.\n\nVerification: tests pass\n'}]}})+'\n');
    await retry.click(); await details.getByText('Build fixed.').waitFor();
    await until(async()=>note('agent','get',String(waiting.id)).agent_report?.startsWith('Build fixed.'),'Waiting work is summarized once the model answers');
    await details.locator('.summary-status').waitFor({state:'detached'});
    assert.match(await readFile(join(root,'pi-args'),'utf8'),/--thinking high/);
    await shot('ordinary-summary');
    await page.keyboard.press('Escape'); await details.waitFor({state:'detached'});
    const { id, updated_at: revision } = note('agent','get',String(worked.id));
    call('transition',{id,revision,state:'active',action:'rm'});
  }
  {
    // A task with Judge on is judged once its agent stopped. What agents did before a start says nothing about it.
    const startedEarlier = () => { const db = new DatabaseSync(join(env.XDG_DATA_HOME,'pinote/notes.db')); db.exec('PRAGMA busy_timeout=5000'); db.prepare("UPDATE events SET occurred_at=? WHERE action='start'").run(new Date(Date.now()-3_600_000).toISOString()); db.close(); };
    await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Pi',exact:true}).click();
    await kittyPane.getByRole('tab',{name:'Judge',exact:true}).click();
    const judgeRow = kittyPane.getByRole('button',{name:'Judge model: None',exact:true});
    const merges = kittyPane.getByRole('checkbox',{name:'Merge approved PRs',exact:true}), ends = name => kittyPane.getByRole('radio',{name,exact:true});
    await until(async()=>!await judgeRow.isDisabled(),'Judge settings load'); assert.ok(await merges.isDisabled(),'Only a judge approves'); await judgeRow.click();
    await page.getByRole('dialog',{name:'Judge model',exact:true}).getByRole('button',{name:'example/org/astra',exact:true}).click();
    await merges.click({force:true});
    // What needs another choice first is out of sight until then.
    const act = name => kittyPane.getByRole('checkbox',{name,exact:true}), most = kittyPane.getByRole('spinbutton',{name:'Most send-backs',exact:true}), sends = ['Accept suggestions','Resume closed session'];
    for (const name of ['Start next chain step',...sends]) assert.equal(await act(name).count(),0,name); assert.equal(await act('Send agent back').isChecked(),false); await act('Send agent back').scrollIntoViewIfNeeded(); await shot('judge-actions-off');
    await ends('Done').press('Space'); for (const name of ['Start next chain step','Start next before review','Link follow-ups','Send agent back',...sends]) { assert.equal(await act(name).isChecked(),false,name); await act(name).click({force:true}); }
    assert.equal(await most.inputValue(),'3'); await most.fill('0'); assert.ok(await kittyPane.getByText('Most send-backs takes a whole number from 1 to 100.').isVisible()); await most.fill('5');
    const size = kittyPane.getByRole('spinbutton',{name:'From size',exact:true}), lifetime = kittyPane.getByRole('spinbutton',{name:'Cache lifetime',exact:true}); assert.ok(await ends('Compact first').isChecked()); assert.equal(await size.inputValue(),'100'); assert.ok(await lifetime.isVisible());
    // Without a judge model it can't be changed, and a wrong number doesn't stay.
    const choose = async (from,to) => { await kittyPane.getByRole('button',{name:`Judge model: ${from}`,exact:true}).click(); await page.getByRole('dialog',{name:'Judge model',exact:true}).getByRole('button',{name:to,exact:true}).click(); };
    await lifetime.fill('0'); await choose('example/org/astra','None'); assert.deepEqual([await lifetime.isVisible(),await lifetime.isDisabled(),await lifetime.inputValue()],[true,true,'60']);
    await choose('None','example/org/astra'); assert.ok(await lifetime.isEnabled());
    await ends('Continue anyway').check({force:true}); assert.deepEqual([await size.count(),await lifetime.isVisible()],[0,false]); await ends('Ask me').check({force:true}); await size.fill('80'); await ends('Short').press('Space'); await most.scrollIntoViewIfNeeded(); await shot('judge-actions-on'); await page.keyboard.press('Control+s');
    await until(async()=>{ const { judgeModel, judgeMergesSince, judgeMarksDone, ...state } = await saved(); return state.judgeStartsNext && state.judgeStartsEarly && state.judgeLinksFollowUps && state.judgeSendsSince>Date.now()-60_000 && state.judgeResumes && state.judgeAccepts && state.judgeReason==='short' && state.judgeSends===5 && state.judgeExpired==='ask' && state.judgeExpiredTokens===80_000 && judgeModel==='example/org/astra' && judgeMergesSince>Date.now()-60_000 && judgeMarksDone; },'Judge settings saved');
    await ends('Agent complete').scrollIntoViewIfNeeded(); await shot('judge-model');
    // One switch turns the judge off for all tasks and keeps what was chosen.
    assert.ok(await act('Judge').isChecked()); await act('Judge').press('Space'); await page.keyboard.press('Control+s');
    await until(async()=>{ const state = await saved(); return state.judgeOff===true && state.judgeModel==='example/org/astra' && state.judgeMarksDone && state.judgeSends===5; },'Judge is off for all tasks'); await act('Judge').scrollIntoViewIfNeeded(); await shot('judge-off');
    for (const name of ['Show judge status','Link follow-ups','Send agent back','Merge approved PRs']) assert.ok(await act(name).isDisabled(),name);
    await page.locator('#judge-strip').waitFor({state:'hidden'});
    assert.deepEqual([await most.isDisabled(),await ends('Done').isDisabled(),await kittyPane.getByRole('button',{name:'Judge model: example/org/astra',exact:true}).isDisabled()],[true,true,true]);
    assert.equal(await kittyPane.locator('.setting-row',{has:page.getByRole('checkbox',{name:'Send agent back',exact:true})}).getAttribute('title'),'Turn Judge back on in Settings → Pi → Judge to use this');
    await act('Judge').press('Space'); await page.keyboard.press('Control+s'); await until(async()=>!('judgeOff' in await saved()),'Judge is on again'); assert.ok(await act('Send agent back').isEnabled());
    await merges.press('Space'); await size.fill('100'); await ends('Compact first').check({force:true}); await most.fill('3'); await ends('Long').press('Space'); for (const name of ['Start next chain step','Start next before review','Link follow-ups',...sends.toReversed(),'Send agent back']) await act(name).press('Space'); await ends('Agent complete').check({force:true}); await page.keyboard.press('Control+s');
    await until(async()=>{ const state = await saved(); return !Object.keys(state).some(key=>key.startsWith('judge') && !['judgeModel','judgeThinking'].includes(key)); },'The defaults are not saved');
    // A save that fails allows no merges, nor does another one that waited for it.
    await app.evaluate(({ipcMain})=>{ const save = ipcMain._invokeHandlers.get('save-state'); ipcMain.removeHandler('save-state'); ipcMain.handle('save-state',async()=>{ ipcMain.removeHandler('save-state'); ipcMain.handle('save-state',save);
      await new Promise(done=>{ globalThis.failSave = done; }); throw new Error('Disk full'); }); });
    await merges.press('Space'); await page.keyboard.press('Control+s'); await until(()=>app.evaluate(()=>!!globalThis.failSave),'The save waits');
    await page.getByRole('tab',{name:'Window',exact:true}).click(); await page.waitForTimeout(400); await app.evaluate(()=>globalThis.failSave()); // The chosen tab is saved, too.
    await until(async()=>(await saved()).settingsTab==='window','The next save worked'); assert.ok(!('judgeMergesSince' in await saved()),'Not allowed');
    await page.getByRole('tab',{name:/^Pi\b/}).click(); assert.ok(await merges.isChecked(),'The choice waits to be saved'); await merges.press('Space'); await act('Link follow-ups').press('Space');
    await kittyPane.getByRole('tab',{name:'Sessions',exact:true}).click(); const closes = kittyPane.getByRole('checkbox',{name:'Accept closes Pi',exact:true});
    assert.equal(await closes.isChecked(),false); await closes.click({force:true}); await page.keyboard.press('Control+s'); await until(async()=>{ const state = await saved(); return state.acceptClosesPi===true && state.judgeLinksFollowUps===true; },'Accept closes Pi and Link follow-ups are saved'); await shot('accept-closes-pi');
    const continues = kittyPane.getByRole('checkbox',{name:'Continue resumed sessions',exact:true}); assert.equal(await continues.isChecked(),false); await continues.click({force:true}); await page.keyboard.press('Control+s'); await until(async()=>(await saved()).resumeContinues===true,'Continue resumed sessions is saved'); await shot('resume-continues');
    await kittyPane.getByRole('tab',{name:'Start in Kitty',exact:true}).click();
    await page.keyboard.press('Escape'); await kittyPane.waitFor({state:'detached'});
    const judged = note('agent','create','--text=Judge me','--tag=work'), file = join(root,'judged.jsonl'), at = Date.now()-60_000, database = call('handshake',{}).database;
    call('transition',{id:judged.id,revision:judged.updated_at,state:'active',action:'start'});
    await writeFile(file, JSON.stringify({type:'message',timestamp:new Date(at).toISOString(),message:{role:'assistant',stopReason:'stop',content:'All fixed.'}})+'\n');
    startedEarlier(); await page.locator(`.task-row.progress[data-id="${judged.id}"]`).waitFor();
    await selectTaskAction(page,judged.id,'Launch options…');
    const own = page.getByRole('dialog',{name:'Launch options for this task',exact:true}), judge = own.getByRole('button',{name:/^Judge: /});
    assert.equal(await judge.getAttribute('aria-label'),'Judge: Use default (Off)');
    await judge.click(); assert.match(await judge.getAttribute('aria-label'),/^Judge: On/);
    await judge.click(); assert.match(await judge.getAttribute('aria-label'),/^Judge: Off/);
    await judge.click(); await shot('judge-switch'); await page.keyboard.press('Escape'); await own.waitFor({state:'detached'});
    await until(async()=>(await saved()).taskLaunch?.[judged.id]?.options.launchJudge===true,'The switch is saved');
    // Without Judge the row shows no gavel; the task page has it, and the verdict.
    const showJudge = async on => {
      await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.locator('#settings-tab-actions').click();
      await page.getByRole('checkbox',{name:'Show Judge in row',exact:true}).setChecked(on); await settingsSaved(page,'Actions');
      await page.keyboard.press('Escape'); await page.getByRole('dialog',{name:'Settings',exact:true}).waitFor({state:'detached'});
    };
    const planned = page.locator(`.task-row[data-id="${judged.id}"] .verdict.planned`); await planned.waitFor(); await showJudge(false); await planned.waitFor({state:'detached'});
    await selectTaskAction(page,judged.id,'Open task'); await page.locator('.review-page .verdict.planned').waitFor();
    await page.keyboard.press('Escape'); await page.locator('.review-page').waitFor({state:'detached'}); await showJudge(true); await planned.waitFor();
    // Pi also tries again while the database is locked.
    const record = run => until(async()=>{ LocalStore.recordRun(database,run); return true; },'The run is recorded');
    const says = text => writeFile(join(root,'answer'),JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',usage:{cost:{total:0.015}},content:[{type:'text',text}]}})+'\n');
    await says('{"reason":"The person has to choose a color.","verdict":"needs_user"}');
    await record({id:'judged',task:judged.id,file,started:at-1000,finished:at,usd:0.1}); await until(async()=>{ LocalStore.recordStop(database,judged.id,'judged'); return true; },'The stop is recorded');
    const mark = (status,text) => page.locator(`.task-row[data-id="${judged.id}"] .task-status[data-status=${status}][title*="${text}"]`), icon = mark('needs','Judge: Needs you. The person has to choose a color.'); await icon.waitFor(); await planned.waitFor({state:'detached'});
    assert.match(await icon.getAttribute('title'),/^Needs you for \S+: .+\nJudge: Needs you\. The person has to choose a color\.\nClick: opens the task page$/);
    await shot('judge-row'); await says('All fixed.');
    // The question is answered in the session: its tab, or the task page for a Pi that is not in Kitty.
    const openIn = task => until(async()=>{ LocalStore.openTask(database,one,file,task); return true; },'The session is recorded'), goes = text => page.locator(`.task-row[data-id="${judged.id}"] .task-status[data-status=needs][title$="Click: ${text}"]`);
    await openIn(judged.id); await openIn(undefined); await goes('resumes its Pi session in Kitty').waitFor();
    // Another session used the task last, but did not ask.
    const local = (sql, ...values) => { const db = new DatabaseSync(database+'.local.db'); db.exec('PRAGMA busy_timeout=2000'); db.prepare(sql).run(...values); db.close(); };
    local('INSERT INTO task_sessions VALUES(?,?,?,?,NULL,0,?)',judged.id,two,iconFile,2147483647,Date.now()+60_000); await until(async()=>(await page.evaluate(()=>window.pinote.snapshot({view:'active'}))).result.lostSessions[judged.id]===two,'The other one was used last');
    await writeFile(kittyLog,''); await goes('resumes its Pi session in Kitty').click(); await until(async()=>(await readFile(kittyLog,'utf8')).includes(`":${one}"`),'The session with the question is resumed'); assert.ok(!(await readFile(kittyLog,'utf8')).includes(two)); local('DELETE FROM task_sessions WHERE session=? AND task_id=?',two,judged.id);
    // Continue resumed sessions is on, but would answer the question.
    await until(async()=>(await page.evaluate(()=>window.pinote.snapshot({view:'active'}))).result.lostSessions[judged.id]===one,'It is the one used last'); await writeFile(kittyLog,''); await until(async()=>{ if ((await readFile(kittyLog,'utf8')).includes('"launch"')) return true; await goes('resumes its Pi session in Kitty').click({timeout:1000}); return false; },'It is resumed again');
    { const { draft, send } = JSON.parse((await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).find(args=>args.includes('launch')).find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length)); assert.deepEqual([draft,send],['continue',undefined]); }
    // The session that asked has the task deselected, and another Pi has it selected.
    await openIn(judged.id); await openIn(null); local('INSERT INTO task_sessions VALUES(?,?,?,?,NULL,1,?)',judged.id,two,iconFile,process.ppid,Date.now()); await writeFile(kittyLog,'');
    await writeFile(env.TEST_KITTY_LS,JSON.stringify([{tabs:[{windows:[{id:5,user_vars:{pinote_task:String(judged.id)},foreground_processes:[{pid:process.ppid,cmdline:['pi']}]},{id:6,user_vars:{},foreground_processes:[{pid:process.pid,cmdline:['pi']}]}]}]}]));
    await goes('goes to its Kitty tab').click(); await until(async()=>(await readFile(kittyLog,'utf8')).includes('"--match=id:6"'),'The one that asked comes to the front'); assert.ok(!(await readFile(kittyLog,'utf8')).includes('"--match=id:5"'));
    local('DELETE FROM task_sessions WHERE session=? AND task_id=?',two,judged.id); await writeFile(env.TEST_KITTY_LS,'[]');
    await goes('goes to its Kitty tab').click(); await page.locator('#notice').getByText(`The Pi session that asked about task #${judged.id} is not open in Kitty.`,{exact:true}).waitFor(); await shot('judge-not-in-kitty');
    const line = page.locator('.review-page .verdict-line'); await line.waitFor();
    assert.equal(await line.textContent(),'Judge: Needs you. The person has to choose a color.');
    assert.match(await line.getAttribute('title'),/^example\/org\/astra · high thinking · \$0\.015 · /); await shot('judge-page');
    assert.equal(note('agent','get',String(judged.id)).state,'in_progress','Needs you leaves it open');
    // The user answers there. The text goes to the session, which is open, or says why it cannot.
    const asked = page.locator('.review-page'), bar = name => asked.getByRole('button',{name,exact:true}), box = asked.getByRole('textbox',{name:'Answer',exact:true}), hint = text => asked.locator('.review-reply [role=status]',{hasText:text});
    await openIn(judged.id); await openIn(undefined); await bar('Resume session').waitFor(); assert.ok(await bar('Answer').evaluate(button=>button.matches('.primary'))); await bar('Complete').waitFor(); await bar('Launch options').waitFor(); await shot('answer-closed');
    await bar('Answer').click(); await box.fill('Take blue'); await hint('Resumes its Pi session in Kitty and sends this').waitFor(); await bar('Cancel').click(); assert.ok(await bar('Answer').evaluate(button=>button===document.activeElement));
    await openIn(other.id); await bar('Answer').click(); await hint('works on another task now').waitFor(); assert.equal(await box.inputValue(),'Take blue','The draft is kept'); assert.ok(await bar('Send answer').isDisabled());
    await openIn(judged.id); await hint('Sends this to its Pi session · Ctrl+Enter sends').waitFor();
    // Another agent's edit that the page does not know yet.
    await app.evaluate(({ipcMain})=>{ const real = ipcMain._invokeHandlers.get('request-changes'); ipcMain.removeHandler('request-changes'); ipcMain.handle('request-changes',(event,request)=>{ ipcMain.removeHandler('request-changes'); ipcMain.handle('request-changes',real); return real(event,{...request,revision:'2026-01-01T00:00:00+00:00'}); }); });
    await box.press('Control+Enter'); await asked.getByText('Not sent: This task changed elsewhere. Refresh before trying again. Your text is kept.',{exact:true}).waitFor(); await shot('answer-failed');
    await box.press('Control+Enter'); await asked.waitFor({state:'detached'});
    assert.deepEqual(LocalStore.requestedChanges(database,file,judged.id),{task:judged.id,text:'Take blue',answer:true});
    await selectTaskAction(page,judged.id,'Open task'); await line.filter({hasText:'Your answer waits until its Pi session takes it'}).waitFor(); assert.equal(await bar('Answer').count(),0,'Not twice'); await shot('answer-sent');
    // Closed before it took the answer, it is resumed with an empty editor: text there would hold the answer up.
    await openIn(undefined); await writeFile(kittyLog,''); await bar('Resume session').click(); await until(async()=>(await readFile(kittyLog,'utf8')).includes('"launch"'),'The session is resumed');
    assert.doesNotMatch((await readFile(kittyLog,'utf8')),/draft/); await page.waitForTimeout(300); if (!await asked.count()) await selectTaskAction(page,judged.id,'Open task');
    await until(async()=>LocalStore.takeChanges(database,judged.id,file),'The session takes it');
    // The runs below ended before the answer.
    { const db = new DatabaseSync(database+'.local.db'); db.exec('PRAGMA busy_timeout=2000'); db.exec('DELETE FROM task_input'); db.close(); }
    await page.keyboard.press('Escape'); await page.locator('.review-page').waitFor({state:'detached'}); await icon.waitFor();
    await record({id:'next',task:judged.id,file,started:at+1000,finished:null,usd:null});
    await planned.waitFor(); await mark('work','its agent works on it').waitFor(); assert.equal(await icon.count(),0,'The judge comes again');
    // With nothing left it waits for the user as Agent complete. Changes go to its session, and it can be accepted.
    const suggests = reason => says(JSON.stringify({reason,verdict:'finished',to_read:false,follow_ups:[{title:'Delete old exports',text:'They hold addresses.',important:true},{title:'Measure it',text:'In two days.',important:true},{title:'Export as XLSX',text:'Dates keep their format.',important:false}]}));
    const draft = 'Export as XLSX\n- Dates stay dates\n- Same filters as CSV\n\n'+'Excel shows the dates of CSV files wrongly. '.repeat(30).trim()+'\n\nReport: audit.md, F1';
    await writeFile(join(root,'export.md'),'# Export'); await suggests('All of it is done.');
    await appendFile(file, JSON.stringify({type:'message',timestamp:new Date(at+1500).toISOString(),message:{role:'assistant',stopReason:'stop',content:`It is blue.\n\n\`\`\`\n${draft}\n\`\`\`\n\n- [export.md](${root}/export.md)\n![Sketch](${root}/sketch.png)`}})+'\n');
    await record({id:'next',task:judged.id,file,started:at+1000,finished:at+2000,usd:null}); await until(async()=>{ LocalStore.recordStop(database,judged.id,'next'); return true; },'The stop is recorded');
    const review = mark('review','Judge: Finished.'); await review.waitFor(); await page.mouse.move(0,0); await shot('judge-complete-row');
    assert.match(await review.getAttribute('title'),/^Review for \S+: the judge found it finished\nJudge: Finished\. All of it is done\.\nSuggested follow-ups: 2 of 3 created when you accept\nClick: opens the task page$/); assert.equal(await page.locator(`.task-row[data-id="${judged.id}"] .verdict`).count(),0,'Review is the only mark');
    await says('It is blue.'); await review.click();
    const pane = page.locator('.review-page'), card = pane.locator('.judge-card'); await card.waitFor(); await shot('judge-complete-page');
    assert.match(await card.textContent(),/^Judge: Finished. All of it is done.MergedNo PR.Sent backNeverJudge/);
    // The judge ticked the important ones. The user's choice stays after a refresh and in the next list.
    const tick = name => card.getByRole('checkbox',{name:new RegExp(`^${name}`)}), accepts = text => pane.getByRole('button',{name:`Accept & mark Done${text}`,exact:true}), ticks = () => card.getByRole('checkbox').evaluateAll(boxes=>boxes.map(box=>box.checked));
    assert.deepEqual(await ticks(),[true,true,false]); await accepts(' + 2 tasks').waitFor(); assert.ok(await card.getByText('Accepting creates what is ticked, linked in this order.').isVisible());
    await tick('Measure it').uncheck(); await accepts(' + 1 task').waitFor(); await tick('Delete old').press('Space'); await accepts('').waitFor(); assert.ok(await tick('Delete old').evaluate(box=>box===document.activeElement),'The focus stays'); await tick('Export as').check();
    await until(async()=>call('snapshot',{view:'active'}).suggested[judged.id].map(({ticked})=>ticked).join()==='false,false,true','The ticks are saved'); await page.waitForTimeout(1500); assert.deepEqual(await ticks(),[false,false,true]); await shot('judge-follow-ups');
    assert.deepEqual(await card.locator('.follow-up-file').allTextContents(),['export.md','sketch.png: not attached. Missing']);
    // A task the agent drafted shows its beginning, and all of it on request.
    const whole = card.locator('.follow-up-draft > p'), cut = () => whole.evaluate(text=>text.scrollHeight>text.clientHeight+1); assert.equal(await whole.textContent(),draft.slice(draft.indexOf('\n')+1)); assert.ok(await cut());
    await card.getByRole('button',{name:'Show details',exact:true}).click(); assert.ok(!await cut()); assert.ok(await card.getByRole('button',{name:'Hide details',exact:true}).evaluate(toggle=>toggle===document.activeElement)); await shot('judge-follow-up-draft');
    await pane.getByRole('button',{name:'Request changes',exact:true}).click(); const changes = pane.locator('.review-reply textarea'); await changes.fill('Make it green'); await shot('judge-complete-changes');
    // Text kept unsent is not about what the agent does after it.
    await page.keyboard.press('Escape'); await pane.waitFor({state:'detached'}); await suggests('It is red now.');
    await appendFile(file, JSON.stringify({type:'message',timestamp:new Date(at+3500).toISOString(),message:{role:'assistant',stopReason:'stop',content:'It is red.'}})+'\n');
    await record({id:'last',task:judged.id,file,started:at+3000,finished:at+4000,usd:null}); await until(async()=>{ LocalStore.recordStop(database,judged.id,'last'); return true; },'The stop is recorded');
    await until(async()=>LocalStore.verdicts(database)[judged.id]?.reason==='It is red now.','It is judged again'); await says('It is red.');
    await review.click(); await card.filter({hasText:'It is red now.'}).waitFor(); assert.equal(await changes.inputValue(),'Make it green');
    assert.match(await pane.locator('.review-reply [role=status]').textContent(),/^The report changed/); assert.ok(await pane.getByRole('button',{name:'Send changes',exact:true}).isDisabled());
    await pane.getByRole('button',{name:'Cancel',exact:true}).click();
    const toPi = pane.getByRole('button',{name:'Go to Kitty tab',exact:true}); assert.equal(await toPi.count(),0,'No Pi has it open');
    await until(async()=>{ LocalStore.openTask(database,one,file,judged.id); return true; },'This process has the task');
    await toPi.waitFor(); await shot('page-kitty'); await toPi.click(); await page.getByText(`Task #${judged.id} is not open in a running Pi in Kitty.`).waitFor();
    // A tick that cannot be saved also stops Accept, which would create something else than it says.
    await app.evaluate(({ipcMain})=>{ const real = ipcMain._invokeHandlers.get('backend'); ipcMain.removeHandler('backend'); ipcMain.handle('backend',async(event,op,...rest)=>{ if (op!=='judge_tick') return real(event,op,...rest);
      ipcMain.removeHandler('backend'); ipcMain.handle('backend',real); await new Promise(done=>setTimeout(done,500)); return {protocol:1,ok:false,error:{code:'busy',message:'Database is busy.'}}; }); });
    await tick('Export as').uncheck(); await accepts('').click(); await accepts(' + 1 task').waitFor(); await page.waitForTimeout(300); assert.equal(note('agent','get',String(judged.id)).state,'in_progress');
    assert.deepEqual(await ticks(),[false,false,true]); await accepts(' + 1 task').click(); await pane.waitFor({state:'detached'});
    const created = page.locator('.task-row',{hasText:'Export as XLSX'}); await created.waitFor(); assert.equal(await page.locator('.task-row',{hasText:/Delete old|Measure it/}).count(),0);
    assert.ok(call('snapshot',{view:'active'}).notes.some(({text})=>text.replace(/sha256-\w{64}/,'HASH')===`${draft}\n\nFollow-up of #${judged.id}: ${judged.text.split('\n')[0]}\n\n[export.md](pinote:HASH)\n\nListed with this draft, but not attached: \`${root}/sketch.png\` (Missing)`),'Created as drafted, with its files');
    // Undo keeps it, and accepting again creates no other one.
    await page.getByRole('button',{name:`Undo: restore task ${judged.id}`,exact:true}).click(); const again = page.locator(`.task-row.progress[data-id="${judged.id}"]`).getByRole('checkbox',{name:/^Task \d+: /}); await again.waitFor(); await again.click();
    await until(async()=>note('agent','get',String(judged.id)).state==='done','Accepted again'); await page.waitForTimeout(500); assert.equal(await created.count(),1); await shot('judge-follow-up-created');
    assert.equal(LocalStore.takeClose(database,one),judged.id,'Its Pi is asked to close');
    assert.equal(note('agent','get',String(judged.id)).state,'done');
    await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.locator('#settings-tab-actions').click(); await page.getByRole('tab',{name:'Multi-select',exact:true}).click();
    await page.getByRole('checkbox',{name:'Show Complete in selection toolbar',exact:true}).check(); await settingsSaved(page,'Actions'); await page.keyboard.press('Escape'); await page.getByRole('dialog',{name:'Settings',exact:true}).waitFor({state:'detached'});
    // The ring of such a task accepts it too, and closes its Pi only if that is chosen.
    for (const closesPi of [true,false]) {
      if (!closesPi) {
        await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.locator('#settings-tab-kitty').click(); await kittyPane.getByRole('tab',{name:'Sessions',exact:true}).click();
        await until(async()=>!await closes.isDisabled(),'Session settings load'); await closes.click({force:true}); await page.keyboard.press('Control+s'); await until(async()=>!(await saved()).acceptClosesPi,'Accept leaves Pi open');
        await page.keyboard.press('Escape'); await kittyPane.waitFor({state:'detached'});
      }
      const { id, updated_at } = note('agent','create','--text=Accept me','--tag=work'), run = `ring-${closesPi}`, row = page.locator(`.task-row.progress[data-id="${id}"]`);
      call('transition',{id,revision:updated_at,state:'active',action:'start'}); startedEarlier(); await row.waitFor();
      const { notes, starts } = call('snapshot',{view:'active'}), { tag, text, agent_notes } = notes.find(note=>note.id===id), now = Date.now();
      await record({id:run,task:id,file,started:now-2000,finished:now-1000,usd:null}); await until(async()=>{ LocalStore.recordStop(database,id,run); return true; },'The stop is recorded');
      const content = judgedContent({started:starts[id],tag,text,agent_notes});
      await until(async()=>LocalStore.recordVerdict(database,id,run,{verdict:'finished',reason:'Nothing is left.',model:'example/org/astra',thinking:'low',usd:0.01,commits:{}},content),'The verdict is recorded');
      if (closesPi) { const store = new Store(database); store.suggest(BigInt(id),run,[{title:'From the ring',text:'It was ticked.',important:true}]); store.close(); }
      await until(async()=>LocalStore.finish(database,id,run,content,[],()=>true,true),'It waits as Agent complete'); await until(async()=>{ LocalStore.openTask(database,one,file,id); return true; },'This process has the task');
      await row.locator('.task-status[data-status=review]').waitFor();
      // Completing it with others says what else that does, which cannot be undone.
      await row.locator('.task-title').click({modifiers:['Control']}); await page.getByRole('button',{name:/^Complete selected/}).click(); const several = page.getByRole('dialog',{name:'Complete 1 selected task?',exact:true}); await several.waitFor();
      assert.equal(await several.locator('p').evaluateAll(lines=>lines.filter(line=>!line.hidden).map(line=>line.textContent).join(' ')),`They move to the archive, where you can duplicate them.${closesPi ? ' This also creates 1 follow-up task and closes 1 Pi session.' : ''}`); await shot(`complete-several-${closesPi}`);
      await several.getByRole('button',{name:'Cancel',exact:true}).click(); await page.keyboard.press('Escape'); await page.locator('.bulk-bar').waitFor({state:'hidden'});
      const ring = row.getByRole('checkbox',{name:`Task ${id}: Accept & mark Done${closesPi ? ' + 1 task' : ''}; right-click reset`,exact:true}); await ring.click();
      await until(async()=>note('agent','get',String(id)).state==='done','The ring completes it'); assert.equal(call('snapshot',{view:'active'}).notes.filter(({text})=>text===`From the ring\n\nIt was ticked.\n\nFollow-up of #${id}: Accept me`).length,closesPi ? 1 : 0);
      assert.equal(LocalStore.takeClose(database,one),closesPi ? id : undefined);
    }
    // Accepting a task in a chain opens the next one that waits for the user, past one that does not.
    const [accepted, notStarted, nextUp] = ['Accept first','Not started','Review next'].map(text=>call('add',{text,tag:'work'}).id); call('save_chain',{steps:[[accepted],[notStarted],[nextUp]]});
    for (const id of [accepted,nextUp]) note('agent','start',String(id),'--expected-updated-at',note('agent','get',String(id)).updated_at);
    startedEarlier();
    for (const id of [accepted,nextUp]) {
      const run = `chain-${id}`;
      const { notes, starts } = call('snapshot',{view:'active'}), { tag, text, agent_notes } = notes.find(note=>note.id===id), now = Date.now(), content = judgedContent({started:starts[id],tag,text,agent_notes});
      await record({id:run,task:id,file,started:now-2000,finished:now-1000,usd:null}); await until(async()=>{ LocalStore.recordStop(database,id,run); return true; },'The stop is recorded');
      await until(async()=>LocalStore.recordVerdict(database,id,run,{verdict:'finished',reason:'Nothing is left.',model:'example/org/astra',thinking:'low',usd:0.01,commits:{}},content),'The verdict is recorded');
      await until(async()=>LocalStore.finish(database,id,run,content,[],()=>true,true),'It waits as Agent complete'); await page.locator(`.task-row.progress[data-id="${id}"] .task-status[data-status=review]`).waitFor();
    }
    await page.locator(`.task-row[data-id="${accepted}"] .task-status`).click(); await pane.getByText(`#${accepted}`,{exact:true}).waitFor(); await accepts('').click();
    await pane.getByText(`#${nextUp}`,{exact:true}).waitFor(); assert.equal(note('agent','get',String(accepted)).state,'done'); await shot('accept-opens-next');
    await accepts('').click(); await pane.waitFor({state:'detached'}); await page.waitForTimeout(500); assert.equal(await pane.count(),0,'Nothing else waits'); call('transition',{id:notStarted,revision:note('agent','get',String(notStarted)).updated_at,state:'active',action:'done'});
  }
  // A started task whose Pi is gone is your turn, and a click resumes its last session without asking which.
  const lostTask = note('agent','start',String(paused.id),'--expected-updated-at',paused.updated_at);
  const carried = 'c1234567-89ab-4cde-8fab-0123456789ab';
  const openTask = (pid,moved=false) => {
    const db = new DatabaseSync(join(env.XDG_DATA_HOME,'pinote/notes.db.local.db'));
    db.exec('PRAGMA busy_timeout=2000');
    db.exec('DELETE FROM task_sessions');
    const now = Date.now(); for (const [session,used] of [[carried,now+2],[one,now+1]]) db.prepare('INSERT OR REPLACE INTO task_sessions VALUES(?,?,?,?,NULL,1,?)').run(lostTask.id,session,iconFile,pid,used);
    if (moved) db.prepare('INSERT INTO task_sessions VALUES(?,?,?,?,NULL,1,?)').run(other.id,carried,iconFile,process.pid,now+3);
    db.close();
  };
  LocalStore.open(join(env.XDG_DATA_HOME,'pinote/notes.db'),true).close();
  openTask(process.pid);
  const lostRow = page.locator(`.task-row.progress[data-id="${lostTask.id}"]`), plug = lostRow.getByRole('button',{name:/: its Pi session is (closed|open without this task)\./});
  await lostRow.waitFor(); assert.equal(await plug.count(),0);
  // A running Pi moved the session to another task: a second copy opens only when confirmed.
  openTask(2147483647,true);
  await plug.and(page.locator('[title*="is open without this task"]')).waitFor();
  await writeFile(kittyLog,'');
  await plug.click();
  const second = page.getByRole('dialog',{name:'Session still open',exact:true});
  await second.getByRole('button',{name:'Open second copy',exact:true}).waitFor();
  await shot('live-session');
  await page.keyboard.press('Escape'); await second.waitFor({state:'detached'});
  assert.doesNotMatch(await readFile(kittyLog,'utf8'),/"launch"/);
  openTask(2147483647);
  await plug.and(page.locator('[title*="session is closed"]')).waitFor();
  assert.equal(await plug.getAttribute('aria-label'),`Task ${lostTask.id}: Your turn: its Pi session is closed. Click: resumes its Pi session in Kitty`);
  assert.ok(await lostRow.locator('.task-content').evaluate(content=>content.scrollWidth<=content.clientWidth),'the status fits a narrow row');
  await shot('lost-session');
  await writeFile(kittyLog,'');
  await plug.click();
  await until(async()=>(await readFile(kittyLog,'utf8')).includes('"launch"'),'the status asked for a tab');
  assert.equal(await page.getByRole('dialog',{name:'Resume in Kitty',exact:true}).count(),0);
  const reopened = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).find(args=>args.includes('launch'));
  assert.deepEqual(reopened.slice(-3),[`:${join(bin,'pi')}`,':--session',':'+carried]);
  { const { draft, send } = JSON.parse(reopened.find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length)); assert.deepEqual([draft,send],['continue',true]); }
  // So does the status on the task's page.
  assert.equal(await lostRow.locator('.task-reason').textContent(),'Its Pi session is closed'); await writeFile(kittyLog,''); await lostRow.locator('.task-title').click({position:{x:5,y:5}});
  const pageStatus = page.locator('.review-page').getByRole('button',{name:`Task ${lostTask.id}: Your turn: its Pi session is closed. Click: resumes its Pi session in Kitty`,exact:true}); await pageStatus.waitFor(); await shot('lost-session-page');
  // A click does nothing until the list was read again after the first resume, which nothing shows: then once more.
  await until(async()=>{ if ((await readFile(kittyLog,'utf8')).includes(':'+carried)) return true; await pageStatus.click({timeout:1000}); return false; },'the status on the page resumes the session'); await page.keyboard.press('Escape'); await page.locator('.review-page').waitFor({state:'detached'});
  openTask(process.pid);
  await plug.waitFor({state:'detached'});
  // A watcher alert waits on the row. Its status hands it to the running Pi, or resumes a closed one without a draft.
  {
    const settingsFile = join(env.PI_CODING_AGENT_DIR,'pi-note.json'), settings = await readFile(settingsFile,'utf8'), script = join(root,'build-status.mjs');
    await writeFile(script,`#!${process.execPath}\nimport {readFileSync} from 'node:fs'; const {value}=JSON.parse(readFileSync(0,'utf8'));\nconsole.log(JSON.stringify({state:'failed',notification:{key:'build'+value,message:'Build failed'}}));\n`,{mode:0o700});
    await writeFile(settingsFile,JSON.stringify({...JSON.parse(settings),fieldWatchers:[{path:script,enabled:true,fields:['Build']}]}));
    const flagged = note('agent','get',String(lostTask.id));
    note('agent','update',String(flagged.id),'--expected-updated-at',flagged.updated_at,'--set-json',JSON.stringify({Build:'queued'}));
    const alertIcon = text => lostRow.getByRole('button',{name:new RegExp(`^Task \\d+: [^:]+: ${text}\\. Build failed\\.`)}), nobody = alertIcon('nobody works on it, choose an agent');
    const choose = async (icon,name) => { await icon.click(); await page.locator('.alert-choice',{hasText:name}).click(); };
    await nobody.waitFor({timeout:45_000}); await shot('watcher-alert');
    // An agent still in its turn may be fixing it already: the alert waits for the turn to end.
    const turn = working => LocalStore.recordTurn(join(env.XDG_DATA_HOME,'pinote/notes.db'),working);
    turn(true); await nobody.waitFor({state:'detached'});
    turn(false); await nobody.waitFor();
    const agentTasks = async change => {
      await page.getByRole('button',{name:'Settings',exact:true}).first().click(); await page.locator('#settings-tab-kitty').click(); await page.locator('#pi-tab-3').click();
      await change(name => page.locator('.setting-row',{hasText:name}).locator('input').first(),name => page.getByRole('radio',{name,exact:true}));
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
    await alertIcon('the alert session needs your answer').waitFor(); await selectTaskAction(page,lostTask.id,'Open task'); await page.locator('.review-page .verdict-line.alerted',{hasText:'Build failed. The alert session needs your answer: Keep which side?'}).waitFor(); await choose(page.locator('.review-page').getByRole('button',{name:'Who fixes this alert',exact:true}),'Wake the task’s own agent'); await page.keyboard.press('Escape'); await page.locator('.review-page').waitFor({state:'detached'});
    await alertIcon('the task’s own agent gets it when it is idle').and(page.locator('[data-status=wait]')).waitFor(); await shot('watcher-alert-waiting');
    assert.doesNotMatch(await readFile(kittyLog,'utf8'),/"launch"/,'A running Pi needs no new tab');
    // The alert can show that before the task list, which then is read again.
    await app.evaluate(({ipcMain})=>{ const real = ipcMain._invokeHandlers.get('backend'); ipcMain.removeHandler('backend'); ipcMain.handle('backend',async(event,op,...rest)=>{
      const result = await real(event,op,...rest); if (op==='snapshot' && result.ok && !globalThis.chosen) delete result.result.lostSessions; return result; }); });
    openTask(2147483647);
    await nobody.click(); const wake = page.locator('.alert-choice',{hasText:'Wake the task’s own agent'}); await wake.waitFor(); await app.evaluate(()=>{ globalThis.chosen = true; }); await wake.click();
    await until(async()=>(await readFile(kittyLog,'utf8')).includes('"launch"'),'the alert resumed the closed session');
    const woken = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).find(args=>args.includes('launch'));
    assert.equal(JSON.parse(woken.find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length)).draft,undefined);
    // 'Alert session' sends a new one without a click, until it is turned off. The one given to the own agent stays there.
    const alertMode = (name,then=()=>{}) => agentTasks(async (_input,radio) => { await radio(name).check({force:true}); await then(); });
    const jobs = () => { const db = new DatabaseSync(join(states,store),{readOnly:true,timeout:5000}); try { return db.prepare('SELECT state FROM fw_alert_jobs').all().map(({state})=>state); } finally { db.close(); } };
    const build = value => { const task = note('agent','get',String(lostTask.id)); note('agent','update',String(task.id),'--expected-updated-at',task.updated_at,'--set-json',JSON.stringify({Build:value})); };
    // Also for a task with Judge on: the judge leaves its problems to the alerts.
    await selectTaskAction(page,lostTask.id,/^Launch options…/);
    const own = page.getByRole('dialog',{name:'Launch options for this task',exact:true}); await own.getByRole('button',{name:/^Judge: /}).click();
    await page.keyboard.press('Escape'); await own.waitFor({state:'detached'});
    await until(async()=>(await saved()).taskLaunch?.[lostTask.id]?.options.launchJudge===true,'The Judge switch is saved');
    await alertMode('Alert session'); assert.equal((await saved()).alertSession.auto,true,'As Send all alerts was saved'); await page.waitForTimeout(2500); assert.deepEqual(jobs(),[]);
    build('second'); await alertIcon('next in the alert session’s queue').waitFor({timeout:45_000});
    await alertMode('Only mark'); build('third'); await nobody.waitFor({timeout:45_000});
    await page.waitForTimeout(2500); assert.deepEqual(jobs(),[],'Nothing is sent once it is off'); assert.equal(await nobody.count(),1);
    // 'Judge decides' resumes the task's own closed session while that is small and its cache lasts.
    const database = join(env.XDG_DATA_HOME,'pinote/notes.db'), file = join(root,'own-session.jsonl'), ended = Date.now()-60_000;
    { const db = new DatabaseSync(database+'.local.db'); db.exec('PRAGMA busy_timeout=2000'); db.prepare('UPDATE task_sessions SET file=? WHERE session=?').run(file,carried); db.close(); }
    await writeFile(file,`{"type":"session","id":"s"}\n${JSON.stringify({type:'message',id:'a',parentId:null,message:{role:'assistant',provider:'example',model:'large',stopReason:'stop',timestamp:ended,usage:{totalTokens:50_000}}})}\n`);
    LocalStore.recordRun(database,{id:'own-run',task:lostTask.id,file,started:ended-60_000,finished:ended,usd:null}); await writeFile(kittyLog,'');
    await alertMode('Judge decides',async()=>{ await page.getByRole('radiogroup',{name:'Watcher alerts',exact:true}).evaluate(group=>group.scrollIntoView({block:'center'})); await shot('alert-judge'); });
    await alertIcon('the task’s own agent gets it next').waitFor({timeout:45_000}); await shot('alert-own-next');
    await until(async()=>(await logged('kitten')).length===1,'its own session was resumed in the background'); assert.deepEqual(jobs(),[],'Not the alert session'); assert.match(await readFile(kittyLog,'utf8'),/:--session/);
    await alertMode('Only mark'); build('fourth'); await nobody.waitFor({timeout:45_000});
    // Of two conflicts that may overlap, 'send all' sends one. Without a clone Git cannot tell, so the other waits for its merge.
    const conflicts = join(root,'pr-conflicts.mjs');
    await writeFile(conflicts,`#!${process.execPath}\nimport {readFileSync} from 'node:fs'; const {value}=JSON.parse(readFileSync(0,'utf8'));\nconsole.log(JSON.stringify({items:value.split('\\n').map(url=>({url,state:'conflict',notification:{key:url,message:'PR has merge conflicts'}}))}));\n`,{mode:0o700});
    await writeFile(settingsFile,JSON.stringify({...JSON.parse(settings),fieldWatchers:[{path:conflicts,enabled:true,fields:['PRs']}]}));
    const pulls = [71,72].map(number => {
      let task = note('agent','create',`--text=Conflict ${number}`,'--tag=work'); task = note('agent','start',String(task.id),'--expected-updated-at',task.updated_at);
      return note('agent','update',String(task.id),'--expected-updated-at',task.updated_at,'--set-json',JSON.stringify({PRs:[`https://github.com/example/repo/pull/${number}`]})).id;
    });
    await page.locator('.alert-part',{hasText:'2 alerts'}).waitFor({timeout:45_000});
    await page.locator('.alert-bar').getByRole('button',{name:/^Send all 2 alerts/}).click();
    const holds = page.getByRole('button',{name:/: Waits for PR #7\d to merge\. PR #7\d has merge conflicts\./}); await holds.waitFor(); await shot('alert-held');
    assert.equal(jobs().length,1); assert.equal(await page.locator('.alert-part',{hasText:'1 held'}).count(),1);
    await holds.click(); await page.locator('.alert-choice',{hasText:'Send to alert session'}).waitFor(); await shot('alert-held-menu');
    await page.locator('.alert-choice',{hasText:'Send to alert session'}).click(); await holds.waitFor({state:'detached'}); assert.equal(jobs().length,2,'Chosen alone, it goes out');
    for (const id of pulls) execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','done',String(id)],{env});
    await until(async()=>await page.getByRole('button',{name:/PR #7\d has merge conflicts/}).count()===0,'done tasks have no alert');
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
    for (const {id,session} of closed) db.prepare('INSERT INTO task_sessions VALUES(?,?,?,?,NULL,1,?)').run(id,session,iconFile,2147483647,Date.now());
    db.close();
    const all = page.getByRole('button',{name:'Resume 3 closed Pi sessions in Kitty',exact:true});
    await all.waitFor(); await shot('resume-all');
    await all.click();
    await page.locator('#notice').getByText(`Not resumed: #${noFolder.id}: no folder chosen`,{exact:true}).waitFor();
    const launches = (await readFile(kittyLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).filter(args=>args.includes('launch'))
      .map(args=>JSON.parse(args.find(arg=>arg.startsWith('--env=PINOTE_LAUNCH_TASK=')).slice('--env=PINOTE_LAUNCH_TASK='.length)));
    assert.deepEqual(launches.map(({task_id,resume,draft,send})=>({task_id,resume,draft,send})).sort((a,b)=>a.task_id-b.task_id),
      [shared,last].map(({id,session})=>({task_id:id,resume:session,draft:'continue',send:true})),'A session shared by two tasks opens once');
    await page.locator('.resume-all').waitFor({state:'detached'});
    // A Pi that opens the session on its task again while the folder is picked keeps it: no second copy.
    await app.evaluate(({dialog},folder)=>{ dialog.showOpenDialog = ()=>new Promise(resolve=>{ globalThis.pickFolder = ()=>resolve({canceled:false,filePaths:[folder]}); }); },project);
    await writeFile(kittyLog,'');
    await page.locator(`.task-row[data-id="${noFolder.id}"] .task-status`).click();
    await until(()=>app.evaluate(()=>!!globalThis.pickFolder),'The folder is asked for');
    const opened = new DatabaseSync(join(env.XDG_DATA_HOME,'pinote/notes.db.local.db'));
    opened.exec('PRAGMA busy_timeout=2000');
    opened.prepare('UPDATE task_sessions SET pid=? WHERE task_id=?').run(process.pid,noFolder.id);
    opened.close();
    await app.evaluate(()=>globalThis.pickFolder());
    await page.locator('#notice').getByText(`conflict: Task #${noFolder.id} not resumed: its session was opened meanwhile`,{exact:true}).waitFor();
    assert.doesNotMatch(await readFile(kittyLog,'utf8'),/"launch"/);
  }
  // A resume Kitty does not confirm locks Pinote, with the name of its task.
  const { id: resumed } = note('agent','get',String(other.id)); await writeFile(kittyLog + '.refuse','');
  await selectTaskAction(page,resumed,'Resume in Kitty…');
  await page.locator('#notice').getByText(`#${resumed} “Resume me” in work may not have started. Kitty did not confirm its tab: launch failed. Look for the tab before you start it again.`,{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
  console.log(process.env.PINOTE_E2E_KEEP ? `Sessions e2e passed; screenshots in ${root}` : 'Sessions e2e passed'); passed = true;
} catch (error) {
  await saveFailure(app, root);
  console.error(`Sessions e2e failed; artifacts in ${root}`);
  throw error;
} finally {
  const closed = await closeApp(app);
  // A failure keeps its artifacts for inspection and CI upload.
  if (passed && closed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true});
}
