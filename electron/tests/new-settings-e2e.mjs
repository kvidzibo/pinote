// A new setting stays counted until it has been in sight, also over a restart.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { saveFailure } from './diagnostics.mjs';
import { launchApp } from './launch.mjs';
import { closeApp } from './close-app.mjs';
import { initialState } from '../src/protocol.ts';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-new-settings-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_WINDOW_ID','KITTY_LISTEN_ON','ELECTRON_RUN_AS_NODE','PINOTE_LAUNCH_TASK','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name],{recursive:true,mode:0o700});
const saved = join(env.XDG_DATA_HOME,'pinote/electron'), stateFile = join(saved,'state.json'), id = 'judge-sends-back';
await mkdir(saved,{recursive:true}); await writeFile(join(saved,'window.json'),JSON.stringify({width:780,height:560}));
const initial = initialState(); assert.ok(initial.seenSettings.includes(id),'A first install has seen everything');
await writeFile(stateFile,JSON.stringify({...initial,seenSettings:[...initial.seenSettings.filter(seen=>seen!==id),'no-longer-listed']}),{mode:0o600});
const seen = async () => JSON.parse(await readFile(stateFile,'utf8')).seenSettings;
const until = async (check, text) => { for (let i=0;i<100;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };

let app, page, passed = false;
try {
  const open = async () => {
    app = await launchApp({ env }); page = await app.firstWindow();
    await page.locator('#draft[aria-readonly="false"]').waitFor();
    await page.getByRole('button',{name:'Settings',exact:true}).first().click(); await page.locator('#settings-tab-kitty').click();
    await page.getByRole('tab',{name:/^Agent tasks/}).click();
  };
  const names = () => Promise.all(['#settings-tab-kitty','#settings-pane-kitty [role="tab"]:nth-child(4)'].map(tab=>page.locator(tab).getAttribute('aria-label')));
  const mark = () => page.locator('#settings-pane-kitty .new-mark');
  await open(); await until(()=>page.evaluate(()=>document.hasFocus()),'The window has the focus');
  await page.waitForTimeout(1600);
  assert.deepEqual(await names(),['Pi, 1 new or changed','Agent tasks, 1 new or changed'],'Opening the tab is not enough');
  await mark().scrollIntoViewIfNeeded(); assert.equal(await mark().textContent(),'New'); await mark().evaluate(node=>node.scrollIntoView({block:'center'}));
  await until(async()=>JSON.stringify(await names())===JSON.stringify(['Pi','Agent tasks']),'A second in sight is');
  assert.equal(await mark().count(),1,'The mark stays until Settings closes');
  await until(async()=>(await seen()).includes(id),'It is saved as seen'); assert.ok(!(await seen()).includes('no-longer-listed'));
  await closeApp(app); await open();
  assert.deepEqual(await names(),['Pi','Agent tasks']); assert.equal(await mark().count(),0);
  passed = true;
} finally {
  if (!passed) await saveFailure(app,root).catch(()=>{});
  if (app) await closeApp(app).catch(()=>{});
  if (passed && !process.env.E2E_KEEP) await rm(root,{recursive:true,force:true}); else console.log(`New settings e2e artifacts: ${root}`);
}
console.log('New settings passed.');
