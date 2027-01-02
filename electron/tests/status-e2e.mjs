// Settings → Actions → Status decides what a status is called, how it looks and when it shows.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { LocalStore } from '../../pi/extension/local-store.ts';
import { saveFailure } from './diagnostics.mjs';
import { launchApp } from './launch.mjs';
import { closeApp } from './close-app.mjs';
import { bridgeCaller } from './bridge-call.mjs';
import { settingsSaved } from './autosave.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-status-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_LISTEN_ON','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name],{recursive:true,mode:0o700});
const stateDir = join(env.XDG_DATA_HOME,'pinote/electron'), file = join(stateDir,'state.json');
await mkdir(stateDir,{recursive:true,mode:0o700}); await writeFile(join(stateDir,'window.json'),JSON.stringify({width:1000,height:860}));
// An icon chosen before statuses could be set.
await writeFile(file,JSON.stringify({draft:'',filters:null,read:{},edits:{},warning:'',icons:{'agent-needs_input':'rocket'}}),{mode:0o600});
const checks = join(root,'pr-checks.mjs');
await writeFile(checks,`#!${process.execPath}\nimport {readFileSync} from 'node:fs'; const {value}=JSON.parse(readFileSync(0,'utf8'));\nconsole.log(JSON.stringify({items:value.split('\\n').map(url=>({url,state:'pending'}))}));\n`,{mode:0o700});
await writeFile(join(env.PI_CODING_AGENT_DIR,'pi-note.json'),JSON.stringify({fieldWatchers:[{path:checks,enabled:true,fields:['PRs']}]}),{mode:0o600});
const own = join(root,'own.svg'); await writeFile(own,'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>');
const note = (...args) => JSON.parse(execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','agent',...args],{env,encoding:'utf8'}));
const started = text => { const { id, updated_at } = note('create',`--text=${text}`,'--tag=work'); return note('start',String(id),'--expected-updated-at',updated_at); };
const stopped = started('Agent stopped'), built = started('Checks run');
note('update',String(built.id),'--expected-updated-at',built.updated_at,'--set-json',JSON.stringify({PRs:['https://github.com/example/repo/pull/1']}));
const { database } = bridgeCaller(env.PINOTE_BRIDGE_COMMAND,[],env)('handshake',{});
const file64 = 'action-icons/[0-9a-f]{64}';
const until = async (check, text) => { for (let i=0;i<100;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };
const load = async () => JSON.parse(await readFile(file,'utf8'));

let app, page, passed = false; const errors = [];
const badge = id => page.locator(`#checklist .task-row[data-id="${id}"] .task-status`), shot = name => page.screenshot({path:join(root,`${name}.png`)});
const launch = async () => {
  app = await launchApp({ env }); page = await app.firstWindow(); page.on('pageerror',error=>errors.push(String(error)));
  await page.locator('#draft[aria-readonly="false"]').waitFor(); await badge(built.id).waitFor({timeout:45_000});
};
const shows = async (id, text, icon, ink) => {
  await until(async()=>await badge(id).textContent()===text,`The row says ${text}`);
  assert.match(await badge(id).evaluate(node=>getComputedStyle(node,'::before').maskImage),new RegExp(`/${icon}\\.svg`)); assert.equal(await badge(id).getAttribute('data-ink'),ink);
};
const pane = () => page.locator('#settings-pane-actions'), line = name => pane().getByRole('group',{name,exact:true});
const openStatus = async () => {
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.locator('#settings-tab-actions').click();
  await pane().getByRole('tab',{name:/^Status/}).click(); await pane().getByRole('button',{name:'Restore default statuses…',exact:true}).waitFor();
};
const leave = async () => { await settingsSaved(page,'Actions'); await page.keyboard.press('Escape'); await page.getByRole('dialog',{name:'Settings',exact:true}).waitFor({state:'detached'}); };
try {
  // Both were started an hour ago, and their agents stopped since.
  const ended = Date.now()-12*60_000, db = new DatabaseSync(database,{timeout:5000}); db.prepare("UPDATE events SET occurred_at=? WHERE action='start'").run(new Date(Date.now()-3_600_000).toISOString()); db.close();
  for (const { id } of [stopped,built]) LocalStore.recordRun(database,{id:`run-${id}`,task:id,file:join(root,`${id}.jsonl`),started:ended-60_000,finished:ended,usd:null});
  await launch(); await shows(built.id,'Waiting','lucide-clock','grey'); await shows(stopped.id,'Your turn · 12m','lucide-rocket','amber');
  // The item in the row keeps its place, and links to its own tab.
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.locator('#settings-tab-actions').click();
  await pane().getByRole('button',{name:'Set up statuses in Status',exact:true}).click(); await line('Waiting').waitFor(); await shot('defaults');
  await pane().getByRole('button',{name:'New status',exact:true}).click();
  await page.keyboard.type('Checks'); await line('Checks').getByRole('textbox',{name:'Text',exact:true}).fill('{name}: {cause}');
  await pane().getByRole('alert').filter({hasText:'The text takes only {name}, {reason} and {time}.'}).waitFor();
  await page.waitForTimeout(900); assert.equal((await load()).statuses?.length,7,'A wrong text is not saved, only the icon that was taken over'); await shot('wrong');
  await line('Checks').getByRole('textbox',{name:'Text',exact:true}).fill('{name}: {reason} · {time}');
  await line('Checks').getByRole('combobox',{name:'Colour',exact:true}).selectOption('green');
  await line('Checks').getByRole('button',{name:'Change icon: Checks',exact:true}).click();
  await app.evaluate(({dialog},own)=>{ dialog.showOpenDialog=async()=>({canceled:false,filePaths:[own]}); },own); await page.getByRole('button',{name:'Use an SVG or PNG file…',exact:true}).click();
  await line('Waiting').getByRole('button',{name:'Move CI running to another status',exact:true}).click();
  await page.getByRole('dialog',{name:'Move “CI running” to',exact:true}).getByRole('button',{name:'Checks',exact:true}).click();
  await line('Checks').getByRole('button',{name:'Move CI running to another status',exact:true}).waitFor();
  await line('Checks').getByRole('button',{name:'Reorder Checks',exact:true}).press('ArrowUp');
  await line('Your turn').getByRole('checkbox',{name:'Show Your turn in rows',exact:true}).uncheck(); await shot('own'); await leave();
  await shows(built.id,'Checks: CI · 12m',file64,'green'); await badge(stopped.id).waitFor({state:'detached'}); await shot('row');
  assert.match(await badge(built.id).getAttribute('title'),/^Checks for 12m: the checks of its PRs run/);
  await closeApp(app); app = undefined;
  assert.deepEqual((await load()).statuses.map(({name,hidden,on})=>[name,!!hidden,on.includes('ci')]),[['Your turn',true,false],['Needs you',false,false],['Review',false,false],['Judging',false,false],['Judge · waiting',false,false],['Waiting',false,false],['Checks',false,true],['Working',false,false]]);

  await launch(); await shows(built.id,'Checks: CI · 12m',file64,'green');
  assert.equal((await readdir(join(stateDir,'action-icons'))).length,1,'The start keeps the icon file of a status');
  // The filter and the task page take them too. A deleted status gives its situations to another, and no longer filters.
  await page.locator('#toolbar button').filter({has:page.locator('img[src*="view-filter-symbolic"]')}).click();
  await page.locator('#agent-filter').selectOption({label:'Checks'}); await page.keyboard.press('Escape'); await page.locator(`.task-row[data-id="${stopped.id}"]`).waitFor({state:'detached'});
  await page.locator(`.task-row[data-id="${built.id}"] .task-title`).click(); await page.locator('.review-page .task-status',{hasText:'Checks'}).waitFor(); await page.keyboard.press('Escape');
  await openStatus(); await line('Checks').getByRole('button',{name:'Delete Checks…',exact:true}).click();
  const asks = page.getByRole('dialog',{name:'Delete “Checks”?',exact:true}); await asks.getByText('It shows for: CI running.').waitFor(); await asks.getByRole('combobox',{name:'Show instead',exact:true}).selectOption({label:'Working'}); await shot('delete');
  await asks.getByRole('button',{name:'Delete status',exact:true}).click(); await line('Checks').waitFor({state:'detached'}); await leave();
  await shows(built.id,'Working · 12m','lucide-orbit','blue'); await page.locator(`.task-row[data-id="${stopped.id}"]`).waitFor();
  // Long words are cut off, before the controls beside them are.
  await openStatus(); const turn = line('W'.repeat(64)); await line('Your turn').getByRole('checkbox').check(); await line('Your turn').getByRole('combobox',{name:'Click',exact:true}).selectOption({label:'Task page'}); await pane().getByText('Agent stopped → Your turn · a click opens the task page',{exact:true}).waitFor(); await line('Your turn').getByRole('textbox',{name:'Text',exact:true}).fill('{name} {name}'); await line('Your turn').getByRole('textbox',{name:'Name',exact:true}).fill('W'.repeat(64)); await turn.waitFor(); await leave();
  const resize = async width => { await app.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows()[0].setContentSize(width,760),width); await until(()=>page.evaluate(width=>innerWidth===width,width),`The window is ${width} wide`); };
  const fits = locator => locator.evaluate(node=>node.scrollWidth<=node.clientWidth && [...node.querySelectorAll('button')].every(button=>!button.getClientRects().length || button.getBoundingClientRect().right<=innerWidth));
  await badge(stopped.id).waitFor();
  for (const width of [420,1000]) {
    await resize(width); await until(()=>fits(page.locator(`.task-row[data-id="${stopped.id}"] .task-content`)),'The row keeps its buttons'); await page.locator(`.task-row[data-id="${stopped.id}"] .task-title`).click();
    await page.locator('.review-page .task-status').waitFor(); await until(()=>fits(page.locator('.review-page .controls')),'The task page keeps its buttons'); await page.keyboard.press('Escape'); await page.locator('.review-page').waitFor({state:'detached'});
  }
  // Where a click goes is kept too. The judge has no session to go to here.
  await closeApp(app); app = undefined; assert.deepEqual((await load()).statuses.map(({click})=>click??''),['page','','','','','','']);
  await launch(); assert.match(await badge(stopped.id).getAttribute('title'),/\nClick: opens the task page$/); assert.equal(await badge(stopped.id).getAttribute('aria-haspopup'),'dialog');
  await badge(stopped.id).click(); await page.locator('.review-page .task-status').waitFor(); await page.keyboard.press('Escape'); await page.locator('.review-page').waitFor({state:'detached'});
  // Restoring the defaults asks first, and saves nothing.
  await openStatus(); await pane().getByRole('button',{name:'Restore default statuses…',exact:true}).click();
  await page.getByRole('button',{name:'Reset statuses',exact:true}).click(); await settingsSaved(page,'Actions');
  for (const width of [420,1000]) {
    await resize(width); await shot(`settings-${width}`);
    assert.deepEqual(await pane().evaluate(pane=>[pane,...pane.querySelectorAll('[role=tabpanel], .section-tabs, .status-settings select')].map(node=>node.scrollWidth-node.clientWidth).filter(Boolean)),[],`Nothing is cut off at ${width}px`);
  }
  await leave();
  await shows(built.id,'Waiting','lucide-clock','grey'); await shows(stopped.id,'Your turn · 12m','lucide-message-square','amber'); const saved = await load(); assert.ok(!('statuses' in saved) && !('icons' in saved));
  assert.deepEqual(errors,[]); passed = true;
  console.log('Status e2e passed');
} catch (error) {
  await saveFailure(app, root);
  console.error(`Status e2e failed; artifacts in ${root}`);
  throw error;
} finally {
  const closed = await closeApp(app);
  if (passed && closed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true});
}
