// Settings → Editor and Settings → Actions change the icons of the toolbar, the task rows, their menus and badges.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { saveFailure } from './diagnostics.mjs';
import { launchApp } from './launch.mjs';
import { closeApp } from './close-app.mjs';
import { settingsSaved } from './autosave.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-icons-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_LISTEN_ON','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name], {recursive:true,mode:0o700});
// A fixed size: the saved geometry disables the content-height fit.
const stateDir = join(env.XDG_DATA_HOME,'pinote/electron');
await mkdir(stateDir,{recursive:true,mode:0o700});
await writeFile(join(stateDir,'window.json'),JSON.stringify({width:1000,height:860}));
const note = (...args) => JSON.parse(execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify',...args],{env,encoding:'utf8'}));
const until = async (check, text) => { for (let i=0;i<100;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,50)); } assert.fail(text); };
const own = join(root,'own.svg');
await writeFile(own,'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#f38ba8"/></svg>');
const waiting = note('agent','create','--text=Not started','--tag=work'), started = note('add','--json','--','Started');
execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','start',String(started.id)],{env});

let app, passed = false; const errors = [];
try {
  app = await launchApp({ env });
  const page = await app.firstWindow();
  page.on('pageerror',e=>errors.push(String(e)));
  await app.evaluate(({dialog},file)=>{ dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]}); dialog.showMessageBox=async()=>({response:1,checkboxChecked:false}); },own);
  const ready = async () => { await page.locator('#draft[aria-readonly="false"]').waitFor(); await page.locator('.task-row').first().waitFor(); };
  await ready();
  const icons = async () => JSON.parse(await readFile(join(stateDir,'state.json'),'utf8')).icons;
  const shot = name => page.screenshot({path:join(root,`${name}.png`)});
  /** The icon an image shows: a chosen one replaces its source. */
  const shown = image => image.evaluate(node => { const { content } = getComputedStyle(node); return (content === 'normal' ? node.src : content).match(/[^/]+\.(?:svg|png)/)?.[0]; });
  // A node may be redrawn while it is read.
  const shows = async (image, file, text = `${file} is shown`) => until(async()=>file===await shown(image).catch(()=>undefined),text);
  const badge = node => node.evaluate(node => getComputedStyle(node, '::before').maskImage.match(/[^/]+\.svg/)[0]);
  const row = id => page.locator(`.task-row[data-id="${id}"]`), picker = page.getByRole('dialog',{name:'Icon',exact:true});
  const change = async (pane, item, icon) => {
    await pane.getByRole('button',{name:`Change icon: ${item}`,exact:true}).click();
    await picker.getByRole('button',{name:icon,exact:true}).click(); await picker.waitFor({state:'detached'});
    assert.ok(await pane.getByRole('button',{name:`Change icon: ${item}`,exact:true}).evaluate(node=>node===document.activeElement),`${item} keeps the focus`);
  };
  const open = async tab => { await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:tab,exact:true}).click(); return page.locator(`#settings-pane-${tab.toLowerCase()}`); };
  const leave = async () => { await page.getByRole('button',{name:'Back',exact:true}).click(); await page.locator('.settings-page').waitFor({state:'detached'}); };

  // Editor: a toolbar item, also in its preview, and an own file.
  const settingsIcon = page.locator('#toolbar').getByRole('button',{name:'Settings',exact:true}).locator('img');
  await shows(settingsIcon,'settings-symbolic.svg');
  const editor = await open('Editor');
  await change(editor,'Settings','wrench'); await change(editor,'New-task tag','Use an SVG or PNG file…'); await change(editor,'Launch model','rocket');
  await shows(editor.locator('.toolbar-preview').first().getByRole('button',{name:'Settings',exact:true,includeHidden:true}).locator('img'),'lucide-wrench.svg','The preview shows the choice');
  await shot('editor'); await until(async()=>Object.keys(await icons() ?? {}).length===3,'The toolbar icons are saved');
  await leave();
  await shows(settingsIcon,'lucide-wrench.svg');
  assert.match(await shown(page.locator('#toolbar .creation-tag img')),/^[0-9a-f]{64}\.svg$/);

  // Actions: row and menu icons, those of single states, and the badges drawn as masks.
  const actions = await open('Actions');
  for (const [item, icon] of [['Start','rocket'],['Reset progress','bug'],['Complete','trophy'],['Started task','flame'],['Actions button','star'],['Tag','flag'],['Copy note','code'],['Agent origin','cat']]) await change(actions,item,icon);
  await shot('actions');
  await actions.getByRole('tab',{name:'Multi-select',exact:true}).click(); await change(actions,'Edit','hammer'); await shot('multi');
  await actions.getByRole('tab',{name:'Archive',exact:true}).click(); await change(actions,'Status: Deleted','bug'); await change(actions,'Tag','globe'); await shot('archive');
  await until(async()=>Object.keys(await icons()).length===14,'The icons of both tabs are saved');
  await leave();
  const check = async () => {
    await shows(row(waiting.id).locator('[data-row-element="start"] img'),'lucide-rocket.svg');
    await shows(row(waiting.id).locator('.badge img'),'lucide-flag.svg');
    assert.equal(await badge(row(waiting.id).locator('.agent-status.origin')),'lucide-cat.svg');
    const done = row(started.id).locator('[data-row-element="done"]'); await page.mouse.move(0,0);
    await shows(done.locator('img'),'lucide-flame.svg'); await done.hover();
    await shows(done.locator('img'),'lucide-trophy.svg'); await page.mouse.move(0,0);
    await shows(row(started.id).locator('[data-row-element="actions"] img'),'lucide-star.svg');
    await row(started.id).locator('[data-row-element="actions"]').click();
    await shows(row(started.id).locator('.task-actions').getByRole('button',{name:'Reset progress'}).locator('img'),'lucide-bug.svg');
    await page.keyboard.press('Escape');
  };
  await check(); await shot('list');
  // The task page follows too.
  await row(waiting.id).locator('.task-title').click();
  await shows(page.getByRole('button',{name:'Copy note',exact:true}).locator('img'),'lucide-code.svg');
  await page.keyboard.press('Escape'); await page.getByRole('button',{name:'Copy note',exact:true}).waitFor({state:'detached'});
  // The selection toolbar takes its order from the preview, and the style of each button. Text beside icons makes room before a button wraps.
  const multi = await open('Actions'), bulkPreview = multi.locator('.bulk-bar'), bulkButton = name => page.locator('.bulk-bar').getByRole('button',{name,exact:true});
  await multi.getByRole('tab',{name:'Multi-select',exact:true}).click();
  await bulkPreview.getByRole('button',{name:'Reorder Edit in selection toolbar',exact:true}).press('ArrowLeft');
  assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('aria-label')),'Reorder Edit in selection toolbar','The moved button keeps the focus');
  await multi.getByRole('combobox',{name:'Move to Later style',exact:true}).selectOption({label:'Text only'});
  for (const name of ['Complete','Delete']) await multi.getByRole('checkbox',{name:`Show ${name} in selection toolbar`,exact:true}).check();
  for (const name of ['Edit','Complete','Delete','Send to Phone']) await multi.getByRole('combobox',{name:`${name} style`,exact:true}).selectOption({label:'Icon + text'});
  await settingsSaved(page,'Actions'); await shot('multi-styles'); await leave();
  await row(waiting.id).locator('.task-title').click({modifiers:['Control']});
  assert.deepEqual(await page.locator('.bulk-bar button').evaluateAll(nodes=>nodes.slice(0,3).map(node=>[node.textContent,!!node.querySelector('img')])),[['Edit',true],['Link',true],['Move to Later',false]]);
  const width = await page.evaluate(()=>innerWidth), resize = async to => { await app.evaluate(({BrowserWindow},to)=>{ const window = BrowserWindow.getAllWindows()[0]; window.setSize(to,window.getSize()[1]); },to); await page.waitForFunction(to=>innerWidth===to,to); };
  assert.ok(await bulkButton('Send to Phone').locator('span').isVisible()); await resize(560);
  assert.equal(await bulkButton('Send to Phone').locator('span').isVisible(),false); assert.ok(await bulkButton('Move selected tasks to Later').getByText('Move to Later').isVisible());
  assert.ok(await page.locator('.bulk-bar').evaluate(bar=>bar.clientHeight<45),'The buttons stay on one line'); await shot('multi-560');
  await resize(width); assert.ok(await bulkButton('Send to Phone').locator('span').isVisible()); await page.keyboard.press('Escape');
  // They are read back, with the file still there.
  await page.reload(); await ready(); await check();
  // Back to one shipped icon, then to all of a tab.
  const again = await open('Actions');
  await change(again,'Start','Default icon');
  await until(async()=>!('action-start' in await icons()),'The choice is gone');
  await again.getByRole('button',{name:'Restore default actions for all states…',exact:true}).click(); await page.getByRole('button',{name:'Reset all states',exact:true}).click();
  await until(async()=>Object.keys(await icons()).sort().join()==='archive-deleted,archive-tag,bulk-edit,toolbar-launchModel,toolbar-settings,toolbar-tag','Only the rows’ icons are reset');
  // The icon of a custom action, Start in Kitty included, is saved in its editor.
  await again.getByRole('button',{name:'Change icon: Start in Kitty',exact:true}).click();
  await picker.getByRole('button',{name:'rocket',exact:true}).click(); await again.getByRole('button',{name:'Save custom action',exact:true}).click();
  await shows(again.getByRole('button',{name:'Change icon: Start in Kitty',exact:true}).locator('img'),'lucide-rocket.svg');
  await leave();
  await shows(row(waiting.id).locator('[data-row-element="start"] img'),'media-playback-start-symbolic.svg');
  assert.deepEqual(errors,[]);
  console.log('Icons e2e passed'); passed = true;
} catch (error) {
  await saveFailure(app, root);
  console.error(`Icons e2e failed; artifacts in ${root}`);
  throw error;
} finally {
  const closed = await closeApp(app);
  if (passed && closed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true});
}
