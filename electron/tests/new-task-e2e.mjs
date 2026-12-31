// The new-task editor in the running desktop: keys that must not quit or reload Pinote, recent tags in the toolbar,
// what the corner says Enter does, and where a task added and started with Enter shows.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { saveFailure } from './diagnostics.mjs';
import { _electron } from 'playwright';
import { closeApp } from './close-app.mjs';
import { bridgeCaller } from './bridge-call.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-new-task-e2e-'));
const bin = join(root,'bin'), project = join(root,'project');
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory',
  PATH: `${bin}:${process.env.PATH}`, KITTY_LISTEN_ON:'unix:@pinote-e2e' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE','PINOTE_LAUNCH_TASK','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name], {recursive:true,mode:0o700});
await mkdir(bin); await mkdir(project);
await writeFile(join(bin,'kitty'), `#!${process.execPath}\nconst args=process.argv.slice(2);if(args.includes('launch'))process.stdout.write('42\\n');if(args.includes('ls'))process.stdout.write('[]');`, {mode:0o700});
await writeFile(join(bin,'pi'),'#!/bin/sh\nexit 1\n',{mode:0o700});
const stateDir = join(env.XDG_DATA_HOME,'pinote/electron'), stateFile = join(stateDir,'state.json');
await mkdir(stateDir,{recursive:true,mode:0o700});
// A fixed size: the saved geometry disables the content-height fit.
await writeFile(join(stateDir,'window.json'),JSON.stringify({width:880,height:700}));
// Missing until the first save.
const saved = async () => JSON.parse(await readFile(stateFile,'utf8').catch(() => '{}'));
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env);
const until = async (check, text) => { for (let i=0;i<100;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,50)); } assert.fail(text); };
const tasks = () => call('snapshot',{view:'active'}).notes;
for (const name of ['unused','atlas-web','dotfiles','blog','home','harbor','pinboard']) call('create_tag',{name,folder:project});
// Oldest first, so the picker lists them from pinboard to unused.
for (const tag of ['atlas-web','dotfiles','blog','home','harbor','pinboard']) call('add',{text:`About ${tag}`,tag});
const manual = tasks().find(task => task.tag==='blog');
call('transition',{id:manual.id,revision:manual.updated_at,state:manual.state,action:'start'});

let wm, app; const errors = [];
try {
  const socket = join(root,'i3.sock'), config = join(root,'i3.conf');
  await writeFile(config,`font pango:monospace 9\nipc-socket ${socket}\nfor_window [class="^pinote-electron$"] floating enable, border none\n`);
  wm = spawn('i3',['-a','-c',config],{env,stdio:'ignore'});
  await until(() => spawnSync('i3-msg',['-s',socket,'-t','get_tree'],{env,stdio:'ignore'}).status===0, 'i3 starts');
  env.I3SOCK = socket;
  app = await _electron.launch({ executablePath:createRequire(import.meta.url)('electron'), args:['--class=pinote-electron',resolve('dist/main.cjs')], env, chromiumSandbox:true, timeout:20000 });
  const page = await app.firstWindow();
  page.on('pageerror',e=>errors.push(String(e)));
  await page.locator('#draft[aria-readonly="false"]').waitFor(); await page.locator('.task-row').first().waitFor();
  const composer = page.locator('#draft'), toolbar = page.locator('#toolbar'), notice = page.locator('#notice');
  const shot = name => page.screenshot({path:join(root,`${name}.png`)});
  const draft = () => composer.evaluate(node => node.querySelector('.cm-placeholder') ? '' : [...node.querySelectorAll('.cm-line')].map(line => line.textContent).join('\n'));
  const resize = async (width, height) => { await app.evaluate(({BrowserWindow},[width,height])=>BrowserWindow.getAllWindows()[0].setSize(width,height),[width,height]); await page.waitForFunction(width=>innerWidth===width,width); };

  // Real keys: the default menu's shortcuts reach the main process before the page.
  const keys = (...names) => { const result = spawnSync('xdotool',['key','--clearmodifiers',...names],{env,encoding:'utf8'}); assert.equal(result.status,0,result.stderr); };
  await composer.click(); await until(() => page.evaluate(() => document.hasFocus()), 'The window has the keyboard');
  await page.evaluate(() => { window.sameDocument = true; });
  const size = await page.evaluate(() => [innerWidth, innerHeight]);
  await page.keyboard.type('Typed'); keys('ctrl+w','ctrl+r','ctrl+shift+r','ctrl+q','ctrl+m','F11','F5'); keys('End','x');
  await until(async () => await draft() === 'Typedx', 'Ctrl+W, Ctrl+R, Ctrl+Q, Ctrl+M and F11 keep the window, its page and the text');
  assert.deepEqual(await page.evaluate(() => [window.sameDocument, document.visibilityState, innerWidth, innerHeight]), [true,'visible',...size]);
  keys('ctrl+a','ctrl+x'); await until(async () => await draft() === '', 'Ctrl+X cuts');
  keys('ctrl+v'); await until(async () => await draft() === 'Typedx', 'Ctrl+V pastes');
  keys('ctrl+z'); await until(async () => await draft() === '', 'Ctrl+Z undoes');
  const zoomed = () => app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.getZoomLevel());
  keys('ctrl+minus'); await until(async () => await zoomed() < 0, 'Ctrl+- zooms out');
  keys('ctrl+0'); await until(async () => await zoomed() === 0, 'Ctrl+0 restores the zoom');
  keys('ctrl+f'); await page.getByLabel('Find in tasks',{exact:true}).waitFor();
  const strip = page.locator('.recent-tags');
  assert.equal(await strip.count(), 0, 'Find hides the recent tags');
  await page.keyboard.press('Escape'); await strip.waitFor();

  // Recent tags: the picker's order without the picked ones, and one click picks one.
  const shown = () => strip.locator('button:visible').allTextContents();
  await page.mouse.move(-20,-20);
  assert.deepEqual(await shown(), ['pinboard','harbor','home','blog','dotfiles']);
  await composer.click(); await page.keyboard.type('Draft');
  await strip.getByRole('button',{name:'Tag new tasks with home',exact:true}).click();
  assert.ok(await composer.evaluate(node => node === document.activeElement), 'Picking returns to the editor');
  await until(async () => (await saved()).creationTag === 'home', 'The tag is picked');
  assert.deepEqual(await shown(), ['pinboard','harbor','home','blog','dotfiles'], 'The tags keep their places under the pointer');
  assert.equal(await strip.getByRole('button',{name:'Tag new tasks with home',exact:true}).getAttribute('aria-pressed'), 'true');
  await page.mouse.move(-20,-20);
  await until(async () => (await shown()).join() === 'pinboard,harbor,blog,dotfiles,atlas-web', 'The picked tag leaves once the pointer has left');
  await shot('recent-tags');
  // Whole buttons only, and never at the cost of another item.
  const places = () => page.evaluate(() => [...document.querySelectorAll('#toolbar > :not(.recent-tags, .toolbar-space)')].map(node => Math.round(node.getBoundingClientRect().width)));
  for (const [width, height] of [[880,1000],[760,640],[640,480],[560,380],[430,380],[380,300],[280,120]]) {
    await resize(width, height); await page.waitForTimeout(100);
    const cut = await strip.evaluate(node => { const box = node.getBoundingClientRect(); return [...node.children].filter(b => !b.hidden && (b.getBoundingClientRect().right > box.right + 1 || b.getBoundingClientRect().left < box.left)).map(b => b.textContent); });
    assert.deepEqual(cut, [], `Only whole tags at ${width}px`);
    assert.ok(await toolbar.evaluate(node => node.scrollWidth <= node.clientWidth), `The toolbar fits at ${width}px`);
    const widths = await places();
    await strip.evaluate(node => { node.style.display = 'none'; });
    assert.deepEqual(widths, await places(), `The other items keep their width at ${width}px`);
    await strip.evaluate(node => { node.style.display = ''; });
    await shot(`toolbar-${width}`);
  }
  assert.deepEqual(await shown(), [], 'No room, no tags');
  await resize(880,700); await until(async () => (await shown()).length === 5, 'The tags return with the room');

  // The corner says with icons what Enter does.
  await page.evaluate(async () => { document.activeElement?.blur(); });
  const cat = toolbar.getByRole('button',{name:'Enter adds and starts in Kitty',exact:true}), assign = toolbar.getByRole('button',{name:'Assign next task to agent',exact:true});
  await cat.click({button:'right'});
  await page.getByRole('button',{name:/^Launch thinking:/}).click();
  await page.getByRole('dialog',{name:'Launch thinking'}).getByRole('button',{name:'low',exact:true}).click();
  await page.keyboard.press('Escape'); await page.getByRole('dialog',{name:'Launch options',exact:true}).waitFor({state:'detached'});
  const scope = page.locator('.launch-scope'), summary = page.locator('.draft-options .summary');
  const scopeIcons = () => scope.locator('img').evaluateAll(images => images.map(image => image.getAttribute('src').replace(/^.*\/|\.svg$/g,'')));
  const says = async (icon, words) => { assert.deepEqual([await scopeIcons(), await scope.textContent()], [['lucide-corner-down-left',icon],'']); assert.match(await summary.getAttribute('aria-label'), words); };
  await says('list-add-symbolic', /^Launch options · Add only · Enter only adds · /); await shot('corner-adds');
  await assign.click(); await says('lucide-bot', /^Launch options · Agent · Enter adds and assigns to agent · /); await shot('corner-assigns');
  await assign.click(); await cat.dblclick(); await says('kitty', /^Launch options · Default · Enter adds and starts in Kitty · /); await shot('corner-starts');

  // Added and started with the pointer inside, a task shows with the started ones at once; other rows keep their places.
  await page.mouse.move(300,20); await page.evaluate(() => document.documentElement.dispatchEvent(new PointerEvent('pointerenter')));
  await app.evaluate(({ipcMain}) => {
    const original = ipcMain._invokeHandlers.get('action-folder'), gate = globalThis.__folders = { answers:[] };
    ipcMain.removeHandler('action-folder');
    ipcMain.handle('action-folder', async (event, ...args) => await new Promise(resolve => gate.answers.push(resolve)) && original(event, ...args));
  });
  const answer = async go => { await until(() => app.evaluate(() => globalThis.__folders.answers.length === 1), 'The start waits for its folder'); await app.evaluate((_electron, go) => globalThis.__folders.answers.shift()(go), go); };
  const group = id => page.locator(`[data-id="${id}"]`).evaluate(row => row.parentElement.id);
  const ids = list => page.locator(`#${list} > [data-id]`).evaluateAll(rows => rows.map(row => Number(row.dataset.id)));
  const enter = async text => {
    await composer.click(); await page.keyboard.press('Control+A'); await page.keyboard.type(text); await page.keyboard.press('Enter');
    await until(() => tasks().some(task => task.text === text), `Enter adds ${text}`);
    const { id } = tasks().find(task => task.text === text);
    await page.locator(`[data-id="${id}"]`).waitFor(); return id;
  };
  const others = await ids('ordinary');
  const started = await enter('Starts in Kitty');
  assert.equal(await group(started), 'pinned', 'It shows with the started tasks while it starts');
  await shot('starting');
  await answer(true); await page.locator(`#pinned [data-id="${started}"].progress`).waitFor();
  await page.locator(`[data-id="${started}"][aria-busy="true"]`).waitFor({state:'detached'});
  const cancelled = await enter('Cancelled start');
  assert.equal(await group(cancelled), 'pinned');
  await answer(false); await page.locator(`#ordinary [data-id="${cancelled}"]`).waitFor();
  assert.equal(tasks().find(task => task.id === cancelled).state, 'active');
  assert.deepEqual(await ids('ordinary'), [...others, cancelled]); assert.deepEqual(await ids('pinned'), [manual.id, started]);
  await shot('start-ended');
  assert.ok(await notice.isHidden(), await notice.textContent());
  // A filter without its tag shows it while it starts, like other started tasks, and says so once that start is cancelled.
  await toolbar.getByRole('button',{name:/^Filter by tag:/}).click();
  const filter = page.getByRole('dialog',{name:'Filter by tag',exact:true});
  await filter.getByRole('checkbox',{name:/^home:/}).click(); await page.keyboard.press('Escape'); await filter.waitFor({state:'detached'});
  const filtered = await enter('Filtered start');
  assert.equal(await group(filtered), 'pinned'); assert.ok(await notice.isHidden(), 'It is not hidden yet');
  await answer(false); await notice.getByText('Saved task is hidden by the tag filter.',{exact:true}).waitFor();
  assert.equal(await page.locator(`[data-id="${filtered}"]`).count(), 0);
  assert.deepEqual(errors, []);
  console.log(`New task screenshots: ${root}`);
} catch (error) { await saveFailure(app, root); console.error(`Failure artifacts: ${root}`); throw error; }
finally { await closeApp(app); wm?.kill('SIGTERM'); }
