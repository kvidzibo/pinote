// Pasted images in the running desktop: real clipboard paste, conversion, preview, Backspace deletion and pruning.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readdir, readFile, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { saveFailure } from './diagnostics.mjs';
import { _electron } from 'playwright';
import { closeApp } from './close-app.mjs';
import { bridgeCaller } from './bridge-call.mjs';
import { setAutosave } from './autosave.mjs';
import { selectTaskAction } from './task-actions.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-images-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_LISTEN_ON','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name], {recursive:true,mode:0o700});
// The system image viewer is a stub recording the file it was asked to open.
await mkdir(join(root,'bin')); await writeFile(join(root,'bin','xdg-open'), `#!/bin/sh\nprintf %s "$1" > '${join(root,'opened')}'\n`); await chmod(join(root,'bin','xdg-open'), 0o755);
env.PATH = `${join(root,'bin')}:${env.PATH}`;
const call = bridgeCaller(env.PINOTE_BRIDGE_COMMAND, [], env);
const images = () => {
  const db = new DatabaseSync(join(env.XDG_DATA_HOME,'pinote','notes.db'), { readOnly:true, timeout:2000 });
  try { return db.prepare("SELECT name FROM sqlite_master WHERE name='images'").get() ? db.prepare('SELECT hash,mime,width,height,length(bytes) AS size FROM images ORDER BY created_at').all() : []; } finally { db.close(); }
};
const until = async (check, text) => { for (let i=0;i<150;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };

// An image left by an interrupted paste: nothing references it, so start-up removes it.
const orphan = call('image_add', { data: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64').toString('base64') }).hash;
const missing = call('add', { text:`Old screenshot\n![image](pinote:sha256-${'0'.repeat(64)})`, tag:null }).id;
for (const text of ['Review the release notes','Update the README screenshots','Check the nightly backup','Reply to the design review','Plan the next sprint']) call('add', { text, tag:null });

let wm, app; const errors = [];
try {
  const socket = join(root,'i3.sock'), config = join(root,'i3.conf');
  await writeFile(config,`font pango:monospace 9\nipc-socket ${socket}\nfor_window [class="^pinote-electron$"] floating enable, border none\n`);
  wm = spawn('i3',['-a','-c',config],{env,stdio:'ignore'});
  for (let i=0;i<100;i++) { if (spawnSync('i3-msg',['-s',socket,'-t','get_tree'],{env,stdio:'ignore'}).status===0) break; await new Promise(r=>setTimeout(r,30)); }
  env.I3SOCK = socket;
  app = await _electron.launch({ executablePath:createRequire(import.meta.url)('electron'), args:['--class=pinote-electron',resolve('dist/main.cjs')], env, chromiumSandbox:true, timeout:20000 });
  const page = await app.firstWindow();
  page.on('pageerror',e=>errors.push(String(e)));
  await page.locator('.task-row').first().waitFor();
  await until(() => !images().some(i => i.hash===orphan), 'Start-up prunes an unreferenced image');

  // A wide screenshot, copied to the real clipboard as a screenshot tool does.
  const screenshot = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(3200,1600), g = canvas.getContext('2d');
    g.fillStyle = '#f4f6fb'; g.fillRect(0,0,3200,1600);
    g.fillStyle = '#3b6fd8'; g.fillRect(0,0,3200,180);
    g.fillStyle = '#ffffff'; g.font = 'bold 96px sans-serif'; g.fillText('Build failed: 3 tests', 80, 125);
    g.fillStyle = '#d94848'; g.fillRect(80,300,1400,120); g.fillStyle = '#2b9348'; g.fillRect(80,480,2100,120); g.fillStyle = '#e0a526'; g.fillRect(80,660,900,120);
    g.fillStyle = '#222'; g.font = '72px monospace'; for (let i=0;i<6;i++) g.fillText(`error TS2345 at src/main.ts:${200+i}`, 80, 950+i*100);
    const blob = await canvas.convertToBlob({ type:'image/png' });
    return `data:image/png;base64,${btoa(Array.from(new Uint8Array(await blob.arrayBuffer()), b => String.fromCharCode(b)).join(''))}`;
  });
  const copy = () => app.evaluate(({clipboard,ClipboardItem},url) => clipboard.write([new ClipboardItem({ 'image/png': new Blob([Buffer.from(url.slice(url.indexOf(',')+1),'base64')],{type:'image/png'}) })]), screenshot);
  const composer = page.locator('#draft-host .cm-content');
  await copy();
  await composer.click(); await page.keyboard.type('Fix the failing build');
  await page.keyboard.press('Control+V');
  const thumbnail = page.locator('#draft-host .cm-image img');
  await thumbnail.waitFor();
  await until(() => thumbnail.evaluate(image => image.complete && image.naturalWidth > 0), 'The composer shows the pasted image');
  const [stored] = images();
  assert.deepEqual({ mime:stored.mime, width:stored.width, height:stored.height }, { mime:'image/webp', width:2560, height:1280 }, 'Large screenshots become 2560-pixel WebP');
  assert.ok(stored.size < 512 * 1024, `Converted screenshot is small (${stored.size} bytes)`);
  console.log(`Pasted ${Math.round(screenshot.length * 3 / 4 / 1024)} KiB PNG (3200×1600), stored ${Math.round(stored.size / 1024)} KiB WebP (2560×1280)`);
  await page.screenshot({ path:join(root,'composer.png') });
  await page.keyboard.press('Enter');
  // The composer shows the same text until the add commits: wait for the saved task, then its row.
  const added = () => call('snapshot',{view:'active'}).notes.find(n => n.text.startsWith('Fix the failing build'));
  await until(added, 'The task is added');
  const task = added();
  await page.locator(`[data-id="${task.id}"]`).getByText('Fix the failing build',{exact:true}).waitFor();
  assert.equal(task.text, `Fix the failing build\n![image](pinote:sha256-${stored.hash})`);
  assert.equal(images().length, 1, 'The submitted task keeps its image');

  // The preview loads the stored image.
  await page.locator(`[data-id="${task.id}"]`).getByRole('button',{name:'Open task',exact:true}).click();
  const preview = page.getByRole('dialog',{name:/^Task \d+$/});
  const shown = preview.locator('.note-image img');
  await shown.waitFor();
  await until(() => shown.evaluate(image => image.complete && image.naturalWidth === 2560), 'The preview shows the stored image');
  await page.screenshot({ path:join(root,'preview.png') });
  // A click opens Pinote's image window at the image's size, scaled down to the screen; Escape returns to the preview.
  const windowBounds = url => app.evaluate(({BrowserWindow}, url) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith(url))?.getBounds(), url);
  const area = await app.evaluate(({BrowserWindow,screen}) => screen.getDisplayMatching(BrowserWindow.getAllWindows()[0].getBounds()).workArea);
  const viewerOpened = app.waitForEvent('window');
  await shown.click();
  const viewer = await viewerOpened; await viewer.waitForURL(`pinote-app://ui/image.html#${stored.hash}`);
  await until(() => viewer.locator('img').evaluate(image => image.complete && image.naturalWidth === 2560), 'The image window shows the stored image');
  const scale = Math.min(1, area.width / 2560, area.height / 1280), expected = { width:Math.round(2560 * scale), height:Math.round(1280 * scale) };
  await until(async () => { const b = await windowBounds('pinote-app://ui/image.html'); return b?.width === expected.width && b.height === expected.height; }, 'The image window fits the image to the screen');
  await viewer.waitForTimeout(200);
  await viewer.screenshot({ path:join(root,'image-window.png') });
  const viewerClosed = viewer.waitForEvent('close'); await viewer.keyboard.press('Escape').catch(() => {}); await viewerClosed;
  await page.waitForTimeout(300);
  assert.equal(await app.evaluate(({BrowserWindow}) => BrowserWindow.getFocusedWindow()?.webContents.getURL()), 'pinote-app://ui/index.html', 'Closing the image returns to Pinote');
  assert.ok(await preview.isVisible());
  // Selecting Pinote under the image window closes only the image.
  const again = app.waitForEvent('window');
  await shown.click();
  const second = await again; await until(() => windowBounds('pinote-app://ui/image.html').then(b => b?.width === expected.width), 'The image window opens again');
  const secondClosed = second.waitForEvent('close');
  await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === 'pinote-app://ui/index.html').focus());
  await secondClosed; await page.waitForTimeout(300);
  assert.ok(await preview.isVisible(), 'Selecting Pinote keeps the preview open');
  // "This window" shows the image over the preview; Escape closes only the image.
  await page.evaluate(() => window.pinote.saveWindowSettings({}, 'overlay', 'above', 'red', { show: [], models: 2, minutes: 30 }));
  await shown.click();
  const overPreview = page.getByRole('dialog',{name:'Image',exact:true});
  await overPreview.locator('img').waitFor();
  await page.screenshot({ path:join(root,'image-overlay-preview.png') });
  await page.keyboard.press('Shift+Tab');
  assert.equal(await overPreview.evaluate(node => node === document.activeElement), true, 'Tab stays on the image');
  await page.keyboard.press('Escape');
  await overPreview.waitFor({ state:'detached' });
  assert.ok(await preview.isVisible(), 'Escape closes the image, not the preview');
  // "System viewer" opens a private temporary copy of the stored bytes.
  await page.evaluate(() => window.pinote.saveWindowSettings({}, 'system', 'above', 'red', { show: [], models: 2, minutes: 30 }));
  await shown.click();
  let copyPath; await until(async () => (copyPath = await readFile(join(root,'opened'),'utf8').catch(() => '')), 'The system viewer is asked to open the image');
  assert.match(copyPath, new RegExp(`/pinote-images-[^/]+/${stored.hash}\\.webp$`));
  assert.equal((await readFile(copyPath)).length, stored.size, 'The temporary copy holds the stored image');
  await page.evaluate(() => window.pinote.saveWindowSettings({}, 'overlay', 'above', 'red', { show: [], models: 2, minutes: 30 }));
  await page.keyboard.press('Escape'); await preview.waitFor({ state:'detached' });

  // Backspace deletes the whole image; undo restores it while the editor is open; closing prunes it.
  await selectTaskAction(page, task.id, 'Edit text…');
  const dialog = page.getByRole('dialog',{name:`Task ${task.id}`,exact:true});
  const editorImage = dialog.locator('.cm-image img');
  await until(() => editorImage.evaluate(image => image.complete && image.naturalWidth > 0).catch(() => false), 'The editor shows the image');
  await page.screenshot({ path:join(root,'editor.png') });
  // In an editor one click places the cursor; a double click opens the image, here over the checklist window.
  await editorImage.click();
  const overEditor = page.getByRole('dialog',{name:'Image',exact:true});
  assert.equal(await overEditor.count(), 0, 'One click in an editor does not open the image');
  await editorImage.dblclick();
  await overEditor.locator('img').waitFor();
  await page.screenshot({ path:join(root,'image-overlay-editor.png') });
  await page.keyboard.press('Escape');
  await overEditor.waitFor({ state:'detached' });
  await dialog.waitFor();
  const text = () => call('snapshot',{view:'active'}).notes.find(n => n.id === task.id).text;
  await dialog.getByRole('textbox',{name:'Task text',exact:true}).click(); await page.keyboard.press('Control+End');
  await page.keyboard.press('Backspace');
  await until(() => text() === 'Fix the failing build', 'One Backspace deletes the image reference');
  assert.equal(await editorImage.count(), 0);
  assert.equal(images().length, 1, 'An open editor keeps a deleted image for undo');
  await page.keyboard.press('Control+z');
  await until(() => text() === task.text, 'Undo restores the image');
  await until(() => editorImage.evaluate(image => image.naturalWidth > 0).catch(() => false), 'The restored image shows');
  await page.keyboard.press('Backspace');
  await until(() => text() === 'Fix the failing build', 'Backspace deletes it again');
  await dialog.locator('.edit-status:empty:not([data-pending])').waitFor({state:'attached'});
  await page.keyboard.press('Escape');
  await until(() => images().length === 0, 'Closing the editor deletes the unused image');

  // In the composer, a deleted image is pruned once the composer loses focus.
  await copy(); await composer.click(); await page.keyboard.press('Control+V');
  await thumbnail.waitFor(); await until(() => images().length === 1, 'The pasted image is stored');
  await page.keyboard.press('Backspace');
  assert.equal(await thumbnail.count(), 0);
  await page.locator(`[data-id="${task.id}"]`).getByRole('button',{name:'Open task',exact:true}).focus();
  await until(() => images().length === 0, 'Leaving the composer deletes the unused image');
  // A reference to a deleted image shows a placeholder.
  await page.locator(`[data-id="${missing}"]`).getByRole('button',{name:'Open task',exact:true}).click();
  await preview.locator('.image-missing').getByText('Image unavailable',{exact:true}).waitFor();
  await page.screenshot({ path:join(root,'missing.png') });
  await page.keyboard.press('Escape'); await preview.waitFor({ state:'detached' });
  // Enter right after a paste waits for the image to be stored, so it belongs to the task.
  await copy(); await composer.click(); await page.keyboard.type('Submitted while storing');
  await page.keyboard.press('Control+V'); await page.keyboard.press('Enter');
  const submitted = () => call('snapshot',{view:'active'}).notes.find(n => n.text.startsWith('Submitted while storing'));
  await until(submitted, 'The task is added once its image is stored');
  assert.equal(images().length, 1);
  assert.equal(submitted().text, `Submitted while storing\n![image](pinote:sha256-${images()[0].hash})`);
  // A picture that cannot be stored keeps the task in the editor, also when Enter was pressed twice before that showed.
  await app.evaluate(({ipcMain}) => {
    const original = ipcMain._invokeHandlers.get('backend'), gate = globalThis.__images = { fail:0, release:undefined };
    ipcMain.removeHandler('backend');
    ipcMain.handle('backend', async (event, ...args) => {
      if (args[0] !== 'image_add' || !gate.fail) return original(event, ...args);
      gate.fail--; await new Promise(resolve => { gate.release = resolve; });
      return { ok:false, error:{ code:'invalid', message:'This image cannot be stored.' } };
    });
  });
  const failPaste = async () => {
    await app.evaluate(() => { globalThis.__images.fail = 1; }); await copy(); await page.keyboard.press('Control+V');
    await until(() => app.evaluate(() => !!globalThis.__images.release), 'The picture is being stored');
  };
  const failNow = () => app.evaluate(() => { globalThis.__images.release(); globalThis.__images.release = undefined; });
  const notAdded = page.locator('#notice').getByText('Not added: a picture could not be stored. Paste it again, or press Enter to add the task without it.',{exact:true});
  const withText = text => call('snapshot',{view:'active'}).notes.filter(n => n.text.startsWith(text));
  await composer.click(); await page.keyboard.type('Lost while storing'); await failPaste();
  await page.keyboard.press('Enter'); await page.keyboard.press('Enter'); await failNow();
  await notAdded.waitFor(); await page.waitForTimeout(300);
  assert.equal(withText('Lost while storing').length, 0); assert.equal((await composer.innerText()).trim(), 'Lost while storing', 'The text stays');
  await page.screenshot({ path:join(root,'picture-lost.png') });
  await page.keyboard.press('Enter'); await until(() => withText('Lost while storing').length === 1, 'Enter again adds the task without it');
  // It failed before Enter: the task waits as well, also after another picture. The same one pasted again needs no further Enter.
  await failPaste(); await failNow(); await page.locator('#notice').getByText(/This image cannot be stored/).waitFor();
  await page.keyboard.type('Lost before Enter'); await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(20, 20); canvas.getContext('2d').fillRect(0, 0, 20, 20);
    const data = new DataTransfer(); data.items.add(new File([await canvas.convertToBlob()], 'other.png', { type:'image/png' }));
    document.querySelector('#draft').dispatchEvent(new ClipboardEvent('paste', { clipboardData:data, bubbles:true, cancelable:true }));
  });
  await thumbnail.waitFor(); await page.keyboard.press('Enter'); await notAdded.waitFor();
  assert.equal(withText('Lost before Enter').length, 0);
  await page.keyboard.press('Backspace'); await thumbnail.waitFor({ state:'detached' });
  await failPaste(); await failNow(); await page.locator('#notice').getByText(/This image cannot be stored/).waitFor();
  await copy(); await page.keyboard.press('Control+V'); await thumbnail.waitFor(); await page.keyboard.press('Enter');
  await until(() => withText('Lost before Enter').length === 1, 'The picture pasted again goes with the task');
  assert.match(withText('Lost before Enter')[0].text, /pinote:sha256-/);
  // An image pasted into an empty bullet takes its line; the bullet continues below.
  await copy(); await composer.click(); await page.keyboard.type('# Bullets'); await page.keyboard.press('Shift+Enter');
  // Text typed while the image is stored stays in the continued bullet.
  await page.keyboard.press('Control+V'); await page.keyboard.type('after'); await thumbnail.waitFor();
  await page.screenshot({ path:join(root,'bullet-paste.png') });
  await page.keyboard.press('Enter');
  const bullets = () => call('snapshot',{view:'active'}).notes.find(n => n.text.startsWith('# Bullets'));
  await until(bullets, 'The bullet task is added');
  assert.equal(bullets().text, `# Bullets\n![image](pinote:sha256-${images()[0].hash})\n- after`);

  // Duplicate reuses the stored picture without touching the clipboard or the composer.
  const source = bullets();
  await composer.click(); await page.keyboard.type('Unsubmitted draft');
  await app.evaluate(({clipboard}) => clipboard.writeText('keep this'));
  await selectTaskAction(page, source.id, 'Duplicate task');
  const copies = () => call('snapshot',{view:'active'}).notes.filter(n => n.id !== source.id && n.text === source.text);
  await until(() => copies().length === 1, 'Duplicate creates a second task with the saved Markdown');
  const duplicate = copies()[0];
  assert.equal(duplicate.state, 'active');
  assert.equal(await app.evaluate(({clipboard}) => clipboard.readText()), 'keep this');
  assert.equal(await composer.textContent(), 'Unsubmitted draft');
  assert.equal(images().length, 1);

  // Opening a missing image in the editor shows a placeholder without changing the saved reference.
  const missingText = call('snapshot',{view:'active'}).notes.find(n => n.id === missing).text;
  await selectTaskAction(page, missing, 'Edit text…');
  const missingDialog = page.getByRole('dialog',{name:`Task ${missing}`,exact:true});
  await missingDialog.locator('.cm-image.image-missing').getByText('Image unavailable').waitFor();
  await page.waitForTimeout(1200);
  await missingDialog.locator('.edit-status:empty:not([data-pending])').waitFor({state:'attached'});
  assert.equal(call('snapshot',{view:'active'}).notes.find(n => n.id === missing).text, missingText, 'The placeholder is not saved as text');
  await page.screenshot({ path:join(root,'missing-editor.png') });
  await page.keyboard.press('Escape');
  await missingDialog.waitFor({ state:'detached' });

  // Export: Settings → Data sets the folder the save dialog starts in; a task's actions and its editor write Markdown with the image.
  const exports = join(root,'exports'); await mkdir(exports);
  await app.evaluate(({dialog}, folder) => {
    dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[folder] });
    dialog.showSaveDialog = async (_window, options) => { globalThis.__saveOffered = options.defaultPath; return { canceled:false, filePath:globalThis.__saveAs ?? options.defaultPath }; };
  }, exports);
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  await page.locator('#settings-tab-data').click();
  const data = page.locator('#settings-pane-data');
  assert.equal(await data.getByRole('button',{name:'Clear default export folder',exact:true}).isDisabled(), true);
  await data.getByRole('button',{name:'Choose default export folder',exact:true}).click();
  await data.getByText(exports,{exact:true}).waitFor();
  await until(async () => (await page.evaluate(() => window.pinote.loadState())).exportFolder === exports, 'The export folder is saved');
  await page.screenshot({ path:join(root,'export-settings.png') });
  await page.keyboard.press('Escape'); await page.getByRole('dialog',{name:'Settings',exact:true}).waitFor({ state:'detached' });
  const note = submitted(), image = images().find(i => note.text.includes(i.hash)), stem = `${note.id}-submitted-while-storing`;
  const front = `---\nid: ${note.id}\nstate: ${note.state}\ncreated: ${note.created_at}\nupdated: ${note.updated_at}\n---\n\n`;
  await page.getByRole('button',{name:`Actions for task ${note.id}`,exact:true}).click();
  const noteBar = page.getByRole('toolbar',{name:new RegExp(`^Actions for task ${note.id}:`)});
  await noteBar.getByRole('button',{name:'Export to Markdown…',exact:true}).click();
  const read = path => readFile(path,'utf8').catch(() => '');
  await until(() => read(join(exports,`${stem}.md`)), 'The task is exported');
  assert.equal(await app.evaluate(() => globalThis.__saveOffered), join(exports,`${stem}.md`), 'The save dialog starts in the default export folder');
  assert.equal(await read(join(exports,`${stem}.md`)), `${front}Submitted while storing\n![image](${stem}.assets/${image.hash.slice(0,16)}.webp)`);
  assert.equal((await readFile(join(exports,`${stem}.assets`,`${image.hash.slice(0,16)}.webp`))).length, image.size, 'The image is exported beside the file');
  // Exporting again replaces the Markdown file, keeps its permissions and reuses the image file.
  await writeFile(join(exports,`${stem}.md`), 'old'); await chmod(join(exports,`${stem}.md`), 0o600);
  const exportedImage = join(exports,`${stem}.assets`,`${image.hash.slice(0,16)}.webp`);
  await utimes(exportedImage, 1e9, 1e9); const kept = await stat(exportedImage);
  await selectTaskAction(page, note.id, 'Export to Markdown…');
  await until(async () => (await read(join(exports,`${stem}.md`))).startsWith(front), 'The task is exported again');
  assert.equal((await stat(join(exports,`${stem}.md`))).mode & 0o777, 0o600);
  assert.deepEqual([await readdir(exports), await readdir(join(exports,`${stem}.assets`))], [[`${stem}.assets`,`${stem}.md`], [`${image.hash.slice(0,16)}.webp`]]);
  assert.deepEqual([(await stat(exportedImage)).ino, (await stat(exportedImage)).mtimeMs], [kept.ino, kept.mtimeMs], 'The image file is reused, not replaced or rewritten');
  // The editor exports what it shows, before it is saved, to the file picked in the dialog.
  await setAutosave(page,false);
  await app.evaluate((_electron, path) => { globalThis.__saveAs = path; }, join(exports,'draft (1).md'));
  await selectTaskAction(page, note.id, 'Edit text…');
  const noteDialog = page.getByRole('dialog',{name:`Task ${note.id}`,exact:true});
  await noteDialog.getByRole('textbox',{name:'Task text',exact:true}).click(); await page.keyboard.press('Control+Home'); await page.keyboard.type('Draft: ');
  await noteDialog.getByRole('button',{name:'Export draft to Markdown…',exact:true}).click();
  await until(() => read(join(exports,'draft (1).md')), 'The edit draft is exported');
  assert.equal(await app.evaluate(() => globalThis.__saveOffered), join(exports,`${note.id}-draft-submitted-while-storing.md`));
  assert.equal(await read(join(exports,'draft (1).md')), `${front}Draft: Submitted while storing\n![image](draft%20%281%29.assets/${image.hash.slice(0,16)}.webp)`);
  assert.equal(submitted().text, note.text, 'Exporting does not save the edit');
  assert.equal((await readFile(join(exports,'draft (1).assets',`${image.hash.slice(0,16)}.webp`))).length, image.size);
  await page.keyboard.press('Control+s'); await noteDialog.locator('.edit-status:empty:not([data-pending])').waitFor({state:'attached'});
  await page.keyboard.press('Escape');
  // The Manager attaches just the chosen design, not a path to its temporary source.
  const agent = (...args) => {
    const result = spawnSync(env.PINOTE_NOTE_COMMAND, ['agent', ...args], { env:{ ...env, PI_SESSION_ID:'test-manager' }, encoding:'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const comparison = agent('create', '--text=Compare options', '--tag=Design');
  const implementation = agent('create', '--checked', '--text=Implement Option 1\n\nKeep the sidebar.\n\n```css\nwidth: 80px;', '--tag=Design', '--related-task-id', String(comparison.id));
  const file = join(root, 'option 1.svg');
  await writeFile(file, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200">
        <rect width="400" height="200" fill="#f4f6fb"/><rect width="80" height="200" fill="#367be2"/>
        <text x="110" y="60" font-family="sans-serif" font-size="24">Option 1</text>
        <path stroke="#c0cbe0" stroke-width="12" d="M110 100H350M110 128H280"/>
      </svg>`);
  const attach = task => agent('attach', String(task.id), '--expected-updated-at', task.updated_at, '--preview', file, '--alt=Option 1');
  const attached = attach(implementation);
  assert.deepEqual(attach(attached), attached);
  await unlink(file);
  assert.equal(attached.related_task_id, comparison.id);
  const hash = attached.text.match(/pinote:sha256-([0-9a-f]{64})/)[1];
  await page.locator(`[data-id="${attached.id}"]`).getByRole('button',{name:'Open task',exact:true}).click();
  const selected = preview.locator('.note-image img[alt="Option 1"]');
  await selected.waitFor();
  await until(() => selected.evaluate(img => img.complete && img.naturalWidth > 0), 'The selected design is visible');
  assert.deepEqual(await selected.evaluate(img => [img.naturalWidth, img.naturalHeight]), [2048, 1024]);
  await preview.getByText('Keep the sidebar.', {exact:true}).waitFor();
  const worker = agent('image', hash);
  assert.equal(worker.mime, 'image/png');
  assert.equal(await selected.getAttribute('src'), `images/${hash}`);
  assert.equal(createHash('sha256').update(Buffer.from(worker.data, 'base64')).digest('hex'), hash);
  await page.screenshot({ path:join(root,'selected-preview.png') });
  await page.keyboard.press('Escape'); await preview.waitFor({ state:'detached' });

  // An attached Markdown file opens read-only from the task preview.
  const report = join(root,'audit [1].md'), content = '# Audit\n\nSee [the site](https://example.org/) and [a file](other.md).\n\n| Check | Result |\n|---|---|\n| Links | ok |\n\n<b id="raw">raw</b>\n\n![remote](https://example.org/x.png)\n\n' + Array.from({length:60}, (_, i) => `- Finding ${i + 1}`).join('\n') + '\n';
  await writeFile(report, content);
  const add = spawnSync(env.PINOTE_NOTE_COMMAND, ['--no-notify','add','--checked','--json','--file',report,'Read the audit'], { env, encoding:'utf8' });
  assert.equal(add.status, 0, add.stdout + add.stderr);
  await unlink(report);
  const reportTask = JSON.parse(add.stdout), reportHash = createHash('sha256').update(content).digest('hex');
  await page.locator(`[data-id="${reportTask.id}"]`).getByRole('button',{name:'Open task',exact:true}).click();
  await preview.getByRole('link',{name:'audit [1].md',exact:true}).click();
  const opened = page.getByRole('dialog',{name:'audit [1].md',exact:true});
  await opened.getByRole('heading',{name:'Audit',exact:true}).waitFor();
  await page.waitForTimeout(300); await page.screenshot({ path:join(root,'attached-file.png') });
  await opened.getByRole('cell',{name:'ok',exact:true}).waitFor();
  assert.equal(await opened.locator('#raw, .file-content img, textarea, [contenteditable="true"]').count(), 0, 'Only plain rendered Markdown');
  assert.deepEqual(await opened.locator('a').evaluateAll(links => links.map(a => a.getAttribute('href'))), ['https://example.org/', null]);
  await page.keyboard.press('End');
  await until(() => opened.locator('.file-content').evaluate(body => body.scrollTop > 0), 'The keyboard scrolls the file');
  assert.equal(await page.evaluate(hash => new Promise(done => { const image = new Image(); image.onload = () => done('shown'); image.onerror = () => done('refused'); image.src = `images/${hash}`; }), reportHash), 'refused');
  assert.equal(await app.evaluate(async ({net}, hash) => (await net.fetch(`pinote-app://ui/images/${hash}`)).status, reportHash), 404, 'The image address does not serve Markdown');
  await page.keyboard.press('Escape'); await opened.waitFor({ state:'detached' });
  assert.ok(await preview.isVisible(), 'Escape closes the file, not the preview');
  // Exported beside the task like a picture.
  const exportedPath = join(exports,'audit.md');
  await app.evaluate((_electron, path) => { globalThis.__saveAs = path; }, exportedPath);
  await page.evaluate(({ id, text, tag, state, created_at, updated_at }) => window.pinote.exportNote({ id, text, tag, state, created_at, updated_at }), call('snapshot',{view:'active'}).notes.find(n => n.id === reportTask.id));
  assert.ok((await read(exportedPath)).endsWith(`[audit \\[1\\].md](audit.assets/${reportHash.slice(0,16)}.md)`));
  assert.equal(await read(join(exports,'audit.assets',`${reportHash.slice(0,16)}.md`)), content);
  await page.keyboard.press('Escape'); await preview.waitFor({ state:'detached' });
  // A file that is gone reports an error.
  const lost = call('add', { text:`Lost audit\n\n[gone.md](pinote:sha256-${'1'.repeat(64)})`, tag:null }).id;
  await page.locator(`[data-id="${lost}"]`).getByRole('button',{name:'Open task',exact:true}).click();
  await preview.getByRole('link',{name:'gone.md',exact:true}).click();
  await page.locator('#notice').getByText('This attached file was deleted or cannot be loaded.',{exact:true}).waitFor();
  assert.deepEqual(errors, []);
  console.log(`Image validation screenshots: ${root}`);
} catch (error) { await saveFailure(app, root); console.error(`Failure artifacts: ${root}`); throw error; }
finally { await closeApp(app); wm?.kill('SIGTERM'); }
