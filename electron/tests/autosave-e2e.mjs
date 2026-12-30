// Autosave in the running desktop, with chosen IPC writes held in the main process: Settings saves run one at a time,
// keep what is being typed and are written on quit; without Autosave a Save writes only what was submitted.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { saveFailure } from './diagnostics.mjs';
import { _electron } from 'playwright';
import { closeApp } from './close-app.mjs';
import { piSection, setAutosave, settingsSaved } from './autosave.mjs';
import { selectTaskAction } from './task-actions.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-autosave-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_LISTEN_ON','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name], {recursive:true,mode:0o700});
// A fixed size: the saved geometry disables the content-height fit.
const stateDir = join(env.XDG_DATA_HOME,'pinote/electron');
await mkdir(stateDir,{recursive:true,mode:0o700});
await writeFile(join(stateDir,'window.json'),JSON.stringify({width:760,height:640}));
const settingsFile = join(env.PI_CODING_AGENT_DIR,'pi-note.json');
const saved = async () => JSON.parse(await readFile(settingsFile,'utf8'));
const note = (...args) => JSON.parse(execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify',...args],{env,encoding:'utf8'}));
const until = async (check, text) => { for (let i=0;i<100;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,50)); } assert.fail(text); };
// A field stored by name only: the file written by a save normalises it differently from the draft.
await writeFile(settingsFile, JSON.stringify({ footer:{ fields:[{name:'Notes'},{name:'Links',type:'list'}] } }));
const task = note('add','--json','--','Autosave task');
const current = () => note('agent','get',String(task.id));
// A second task with a recovered draft: its editor opens paused.
const paused = note('add','--json','--','Paused task');
// A third whose draft holds text for a field that is now a list: left alone, it keeps that text.
const untouched = note('add','--json','--','Untouched task'), untouchedDraft = {text:'Untouched task edited',revision:untouched.updated_at,fields:{Links:'First line\n\n    indented code'}};
await writeFile(join(stateDir,'state.json'),JSON.stringify({draft:'',filters:[''],read:{},warning:'',edits:{[paused.id]:{text:'Paused task edited',revision:paused.updated_at},[untouched.id]:untouchedDraft}}));

let app, passed = false; const errors = [];
try {
  app = await _electron.launch({ executablePath:createRequire(import.meta.url)('electron'), args:['--class=pinote-electron',resolve('dist/main.cjs')], env, chromiumSandbox:true, timeout:20000 });
  const page = await app.firstWindow();
  page.on('pageerror',e=>errors.push(String(e)));
  await page.locator('#draft[aria-readonly="false"]').waitFor();
  // The draft can be editable while icons are still loading. Reloading then aborts boot's loadURL().
  await page.waitForLoadState('load');
  // `hold(key)` keeps the next call of a write or read (an IPC channel, or a backend operation) waiting until `release()`,
  // which also drops holds not used.
  await app.evaluate(({ipcMain}) => {
    const gate = globalThis.__gate = { hold:new Set(), held:[] };
    for (const channel of ['backend','save-state','save-field-settings','save-kitty-settings','field-settings','kitty-settings']) {
      const original = ipcMain._invokeHandlers.get(channel);
      if (typeof original !== 'function') throw new Error(`Missing ${channel} handler`);
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, async (event, ...args) => {
        const key = channel === 'backend' ? args[0] : channel;
        if (gate.hold.delete(key)) await new Promise(resolve => gate.held.push(resolve));
        return original(event, ...args);
      });
    }
  });
  const hold = key => app.evaluate((_electron, key) => { globalThis.__gate.hold.add(key); }, key);
  const held = () => until(() => app.evaluate(() => globalThis.__gate.held.length === 1), 'The held write was dispatched');
  const release = () => app.evaluate(() => { globalThis.__gate.hold.clear(); for (const resume of globalThis.__gate.held.splice(0)) resume(); });
  const writeSettings = async change => { const value = await saved(); change(value); await writeFile(settingsFile, `${JSON.stringify(value,null,2)}\n`); };
  const stale = /Not saved: pi-note.json changed elsewhere/;
  const load = () => page.evaluate(() => window.pinote.loadState());
  const settings = page.getByRole('dialog',{name:'Settings',exact:true}), discard = page.getByRole('dialog',{name:'Discard changes?',exact:true});
  const openTab = async id => {
    if (!await settings.isVisible()) await page.getByRole('button',{name:'Settings',exact:true}).click();
    await page.locator(`#settings-tab-${id}`).click(); await page.locator(`#settings-pane-${id}`).waitFor();
    if (id === 'kitty') await piSection(page,'Sessions');
  };
  const tabLabel = id => page.locator(`#settings-tab-${id}`).getAttribute('aria-label');
  const fields = page.locator('#settings-pane-fields'), label = fields.getByRole('textbox',{name:'Label',exact:true});
  const kitty = page.locator('#settings-pane-kitty'), prompt = kitty.getByRole('textbox',{name:'Draft prompt',exact:true});
  const perTab = kitty.getByRole('checkbox',{name:'One task per tab',exact:true});
  const templates = page.locator('#settings-pane-templates');
  const templateText = templates.getByRole('textbox',{name:'Template text',exact:true});
  const editorPane = page.locator('#settings-pane-editor'), autosaveBox = editorPane.getByRole('checkbox',{name:'Autosave',exact:true});
  const stored = async name => (await load()).templates?.find(t => t.name === name);
  // Exercise the window-close handshake, controlling each native confirmation.
  const quit = () => app.evaluate(({ BrowserWindow, dialog }) => {
    dialog.showMessageBox = (_window, options) => new Promise(resolve => {
      globalThis.__quit = { options, answer: response => { delete globalThis.__quit; resolve({response}); } };
    });
    BrowserWindow.getAllWindows()[0].close();
  });
  const confirmation = async () => {
    await until(() => app.evaluate(() => !!globalThis.__quit), 'Quit waits for confirmation');
    return app.evaluate(() => globalThis.__quit.options);
  };
  const answer = response => app.evaluate((_electron, response) => globalThis.__quit.answer(response), response);
  const confirmQuit = async (tab, discard = false) => {
    const options = await confirmation();
    assert.deepEqual(options.buttons, ['Cancel','Discard and quit']);
    assert.equal(options.defaultId, 0); assert.equal(options.cancelId, 0);
    assert.equal(options.detail, `Unsaved changes in ${tab} will be lost.`);
    await answer(discard ? 1 : 0);
    if (!discard) await page.waitForFunction(() => !document.body.inert);
  };

  // Startup focuses the new-task input only if nothing else took focus before the tasks first loaded.
  // Armed once the reload commits, so the old page's poll cannot take the hold.
  await app.evaluate(({BrowserWindow}) => { BrowserWindow.getAllWindows()[0].webContents.once('did-navigate', () => globalThis.__gate.hold.add('snapshot')); });
  await page.reload(); await page.locator('#draft[aria-readonly="false"]').waitFor(); await held();
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await settings.waitFor();
  assert.equal(await page.locator('.task-title').count(), 0, 'Settings opens before the tasks first load');
  await release(); await page.locator('.task-title').filter({hasText:/^Autosave task$/}).waitFor({state:'attached'});
  assert.equal(await settings.evaluate(n => n.contains(document.activeElement)), true, 'The first task load keeps focus in Settings');
  await page.keyboard.press('Escape'); await settings.waitFor({state:'detached'});

  // Fields, Autosave on: a save whose file differs from the draft keeps the input being typed in, and the tab is saved.
  await openTab('fields');
  await fields.getByRole('group',{name:'Fields',exact:true}).getByRole('button',{name:/^Notes:/}).click();
  await label.click(); await label.evaluate(input => { input.dataset.kept = 'yes'; });
  await page.keyboard.press('End'); await page.keyboard.type(' typed');
  await until(async () => (await saved()).footer.fields[0].label === 'Notes typed', 'The label autosaves');
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.kept), 'yes', 'The focused input is not replaced');
  assert.equal(await tabLabel('fields'), 'Fields', 'The tab is not left marked unsaved');
  await page.keyboard.type(' more');
  await until(async () => (await saved()).footer.fields[0].label === 'Notes typed more', 'Typing on is saved too');
  assert.equal(await label.inputValue(), 'Notes typed more');
  // Removing an autosaved preset brings back its row, as after reopening.
  const fieldList = fields.getByRole('group',{name:'Fields',exact:true});
  await fieldList.getByRole('button',{name:/^Worktrees:/}).click();
  await fields.getByRole('button',{name:'Add field Worktrees',exact:true}).click();
  await until(async () => (await saved()).footer.fields.some(field => field.name === 'Worktrees'), 'The added preset autosaves');
  const removeField = async (name, confirm = 'Remove field') => {
    await fields.getByRole('button',{name:`Remove field ${name}…`,exact:true}).click();
    await page.getByRole('dialog',{name:`Remove field “${name}”?`,exact:true}).getByRole('button',{name:confirm,exact:true}).click();
  };
  await removeField('Worktrees','Cancel');
  assert.ok(await fields.getByRole('button',{name:'Remove field Worktrees…',exact:true}).isVisible(),'Cancel keeps the field');
  await removeField('Worktrees');
  await until(async () => !(await saved()).footer.fields.some(field => field.name === 'Worktrees'), 'The removal autosaves');
  await fieldList.getByRole('button',{name:'Worktrees: unique list, preset, not added',exact:true}).waitFor({timeout:5000});
  assert.equal(await tabLabel('fields'), 'Fields', 'The tab is saved');
  // A preset removed again returns to the suggestions, which have no place in the order.
  await fieldList.getByRole('button',{name:/^PRs:/}).click();
  await fields.getByRole('button',{name:'Add field PRs',exact:true}).click();
  await until(async () => (await saved()).footer.fields.some(field => field.name === 'PRs'), 'The second preset autosaves');
  await removeField('PRs');
  await fieldList.getByRole('button',{name:/^PRs: .*preset, not added$/}).waitFor({timeout:5000});
  assert.deepEqual(await fields.evaluate(pane => {
    const names = (selector) => [...pane.querySelectorAll(selector)].map(row => row.dataset.field);
    return [names('.action-setting [data-field]').at(-1), names('[aria-label="Suggested, not added"] [data-field]'), pane.querySelector('button[aria-label="Reorder PRs"]')];
  }), ['Links', ['Worktrees','PRs'], null]);
  // A change made to pi-note.json elsewhere after an autosave makes the next one stale; it is not written over.
  await fieldList.getByRole('button',{name:/^Notes:/}).click();
  await hold('field-settings'); await label.click(); await page.keyboard.press('End'); await page.keyboard.type(' ext');
  await held();
  assert.equal((await saved()).footer.fields[0].label, 'Notes typed more ext', 'The write is done; its read waits');
  await writeSettings(value => value.footer.fields.push({name:'External'}));
  await release();
  await page.waitForTimeout(300); await page.keyboard.type(' again');
  await fields.getByText(stale).waitFor({timeout:5000});
  assert.ok((await saved()).footer.fields.some(field => field.name === 'External'), 'The external field is kept');
  assert.equal((await saved()).footer.fields[0].label, 'Notes typed more ext');
  await fields.getByRole('button',{name:'Reload and keep my edit',exact:true}).click();
  await until(async () => (await saved()).footer.fields[0].label === 'Notes typed more ext again', 'The kept edit autosaves');
  assert.ok((await saved()).footer.fields.some(field => field.name === 'External'), 'The external field survives the kept edit');
  await page.waitForFunction(() => !document.querySelector('#settings-tab-fields').classList.contains('unsaved'));
  await page.keyboard.press('Escape');
  await settings.waitFor({state:'detached'});

  // Templates, Autosave on.
  await openTab('templates');
  for (const [name, text] of [['Alpha','# Alpha'],['Beta','# Beta'],['Gamma','# Gamma']]) {
    await templates.getByRole('button',{name:'New template',exact:true}).click();
    await templateText.fill(text);
    await until(async () => (await stored(name))?.text === text, `${name} autosaves`);
  }
  const chooseTemplate = name => templates.getByRole('group',{name:'Templates',exact:true}).getByRole('button',{name,exact:true}).click();
  // Delete opened before an autosave deletes the template that autosave wrote.
  await chooseTemplate('Alpha'); await templateText.fill('# Alpha edited');
  await templates.getByRole('button',{name:'Delete template…',exact:true}).click();
  const confirmDelete = page.getByRole('dialog',{name:'Delete template?',exact:true});
  await confirmDelete.waitFor();
  await until(async () => (await stored('Alpha edited'))?.text === '# Alpha edited', 'The rename autosaves while Delete asks');
  await confirmDelete.getByRole('button',{name:'Delete template',exact:true}).click(); await confirmDelete.waitFor({state:'detached'});
  await until(async () => !await stored('Alpha edited'), 'Confirmed deletion deletes the template being edited');
  // Switching template saves what is typed during that save, without asking.
  await chooseTemplate('Beta'); await hold('save-state');
  await templateText.press('Control+End'); await templateText.press('Enter'); await page.keyboard.type('one');
  await chooseTemplate('Gamma');
  await held();
  await templateText.press('End'); await templateText.pressSequentially(' two');
  await release();
  await templates.getByRole('heading',{name:'Gamma',exact:true}).waitFor();
  await page.waitForTimeout(300);
  assert.equal(await discard.count(), 0, 'A valid edit is saved, not discarded');
  await until(async () => (await stored('Beta'))?.text === '# Beta\n- one two', 'The newer edit is saved before switching');
  // Autosave turned off during a template autosave: the completion keeps the name typed meanwhile.
  await hold('save-state');
  await templateText.fill('# Gamma2'); await held();
  await openTab('editor'); await autosaveBox.uncheck(); await page.keyboard.press('Control+s');
  await openTab('templates'); await templateText.fill('# Gamma23');
  await release();
  await until(async () => (await load()).autosave === false, 'Autosave is off');
  await until(async () => (await stored('Gamma2'))?.text === '# Gamma2', 'The submitted title is saved');
  await page.waitForTimeout(300);
  assert.equal(await templateText.textContent(), '# Gamma23', 'Newer typing is kept');
  assert.equal(await tabLabel('templates'), 'Templates, unsaved changes', 'and still marked unsaved');
  await templateText.fill('# Gamma2');

  // Autosave off: Ctrl+S saves the selected tab with the focus on the tab strip.
  await openTab('kitty'); await until(async () => !await perTab.isDisabled(), 'Kitty settings load');
  await piSection(page,'Start in Kitty'); await prompt.fill('Saved from the tab strip');
  await page.locator('#settings-tab-kitty').click();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'settings-tab-kitty');
  await page.keyboard.press('Control+s');
  await settingsSaved(page,'Kitty');
  assert.equal((await load()).kittyStartPrompt, 'Saved from the tab strip');
  // Autosave off: queue a shared Kitty change behind Fields, then quit with a different, unsubmitted edit.
  await openTab('templates'); await templateText.fill('# Not submitted');
  await openTab('fields'); await hold('save-field-settings');
  await label.fill('Manual label'); await page.keyboard.press('Control+s'); await held();
  await openTab('kitty'); await perTab.check();
  await kitty.getByRole('button',{name:'Save Pi settings',exact:true}).click();
  await quit(); await page.locator('body[inert]').waitFor({state:'attached'});
  assert.equal(!!(await saved()).kittyOneTaskPerTab,false,'Kitty waits for Fields');
  await release(); await confirmQuit('Templates');
  assert.equal((await saved()).footer.fields[0].label,'Manual label');
  assert.equal((await saved()).kittyOneTaskPerTab,true);
  assert.equal(await tabLabel('fields'),'Fields'); assert.equal(await tabLabel('kitty'),'Pi');
  assert.equal(await page.getByText(stale).count(),0);
  assert.equal(await stored('Not submitted'),undefined);
  await openTab('templates'); assert.equal(await templateText.textContent(),'# Not submitted');
  await templateText.fill('# Gamma2');
  // Only Fields' own write advances Kitty's revision, not an external edit before the read-back finishes.
  await openTab('fields'); await label.fill('Before external edit'); await hold('field-settings');
  await fields.getByRole('button',{name:'Save field settings',exact:true}).click(); await held();
  await openTab('kitty'); await perTab.uncheck(); await page.keyboard.press('Control+s');
  await writeSettings(value => { value.handoffPrompt = 'Edited elsewhere'; }); await release();
  await kitty.getByText(stale).waitFor({timeout:5000});
  assert.equal((await saved()).handoffPrompt,'Edited elsewhere');
  assert.equal((await saved()).kittyOneTaskPerTab,true);
  await page.keyboard.press('Escape'); await discard.getByRole('button',{name:'Discard changes',exact:true}).click();
  await settings.waitFor({state:'detached'});
  await openTab('kitty'); await perTab.uncheck(); await page.keyboard.press('Control+s');
  await settingsSaved(page,'Kitty');
  // Turning Autosave on saves Fields and Kitty, which share pi-note.json, one after the other.
  await openTab('fields'); await label.fill('Shared label');
  await openTab('kitty'); assert.equal(await perTab.isChecked(), false); await perTab.check();
  await openTab('editor'); await autosaveBox.check();
  await editorPane.getByRole('button',{name:'Save new task editor settings',exact:true}).click();
  await until(async () => (await page.evaluate(() => window.pinote.kittySettings())).oneTaskPerTab === true, 'Kitty saves');
  await until(async () => (await saved()).footer.fields[0].label === 'Shared label', 'Fields saves');
  await until(async () => await tabLabel('kitty') === 'Pi' && await tabLabel('fields') === 'Fields', 'Both tabs are saved');
  // Autosave on: Ctrl+S on Kitty while a Fields autosave is in flight waits for it instead of making it stale.
  const kittyFile = async () => { const value = await saved(); return [value.kittyOneTaskPerTab, value.onTaskComplete]; };
  await openTab('fields'); await hold('save-field-settings');
  await label.fill('Queued label'); await held();
  await openTab('kitty'); await perTab.uncheck(); await page.keyboard.press('Control+s');
  await page.waitForTimeout(300);
  assert.equal((await kittyFile())[0], true, 'Kitty waits for the Fields save');
  await release();
  await until(async () => (await saved()).footer.fields[0].label === 'Queued label' && (await kittyFile())[0] === false, 'Both save');
  await until(async () => await tabLabel('kitty') === 'Pi' && await tabLabel('fields') === 'Fields', 'Both tabs are saved after the queued Ctrl+S');
  // Kitty: a change made to pi-note.json elsewhere after an autosave makes the next one stale; it is not written over.
  const [, action] = await kittyFile(), other = action === 'close-pi' ? 'keep-open' : 'close-pi';
  await hold('kitty-settings'); await perTab.check();
  await until(async () => (await kittyFile())[0] === true, 'Kitty autosaves');
  await page.waitForTimeout(300);
  await writeSettings(value => { value.onTaskComplete = other; });
  await release(); await page.waitForTimeout(300);
  await perTab.uncheck();
  await kitty.getByText(stale).waitFor({timeout:5000});
  assert.deepEqual(await kittyFile(), [true, other], 'The external choice is kept');
  await quit(); await confirmQuit('Pi');
  assert.equal(await perTab.isChecked(),false,'Cancel keeps the rejected change');
  assert.equal(await kitty.getByText(stale).isVisible(),true);
  assert.deepEqual(await kittyFile(), [true, other], 'Quit did not overwrite the external edit');
  await page.keyboard.press('Escape'); await discard.getByRole('button',{name:'Discard changes',exact:true}).click();
  await settings.waitFor({state:'detached'});

  // Task editor, Autosave off: a Save writes what was submitted and holds the editor until it has settled.
  await setAutosave(page,false);
  // Leaving during a rename waits for it, then closes without asking.
  const tags = page.locator('#settings-pane-tags'), newTag = page.getByRole('dialog',{name:'New tag',exact:true});
  await openTab('tags'); await tags.getByRole('button',{name:'Create saved tag',exact:true}).click();
  await newTag.getByRole('textbox',{name:'Name',exact:true}).fill('before-rename'); await page.keyboard.press('Enter');
  await tags.getByRole('heading',{name:'before-rename',exact:true}).waitFor();
  await tags.getByRole('textbox',{name:'Tag name',exact:true}).fill('after-rename'); await hold('rename_tag');
  await page.keyboard.press('Enter'); await held(); await page.keyboard.press('Escape');
  await release(); await settings.waitFor({state:'detached'});
  const edit = page.getByRole('dialog',{name:`Task ${task.id}`,exact:true}), text = edit.getByRole('textbox',{name:'Task text',exact:true});
  const openEditor = async () => {
    await selectTaskAction(page, task.id, 'Edit text…');
    await edit.waitFor();
  };
  await openEditor(); await text.fill('Text A'); await hold('edit');
  await page.keyboard.press('Control+s'); await held();
  await edit.getByText('Saving…',{exact:true}).waitFor();
  assert.equal(await text.getAttribute('aria-readonly'), 'true', 'The text waits for the save');
  assert.equal(await edit.getByRole('textbox',{name:'Agent field Notes',exact:true}).evaluate(input => input.readOnly), true, 'Fields wait too');
  assert.equal(await edit.getByRole('button',{name:/^Change tag:/}).isDisabled(), true, 'The tag waits too');
  await page.keyboard.type(' B');
  await page.keyboard.press('Escape'); await edit.waitFor({state:'detached'});
  assert.equal(await discard.count(), 0, 'Nothing unsaved is left to discard');
  await release();
  await until(() => current().text === 'Text A', 'The submitted text is saved');
  await until(async () => !(await load()).edits[String(task.id)], 'No draft is left');
  await page.waitForTimeout(300);
  assert.equal(current().text, 'Text A', 'Nothing typed after the request is written');
  // Launch options wait for Save like the tag; discarding the edit drops them.
  const launch = edit.getByRole('button',{name:/^Launch options/}), ownDialog = page.getByRole('dialog',{name:'Launch options for this task',exact:true});
  const pickThinking = async level => {
    await launch.click(); await ownDialog.getByRole('button',{name:/^Launch thinking:/}).click();
    await page.getByRole('dialog',{name:'Launch thinking',exact:true}).getByRole('button',{name:level,exact:true}).click();
    await page.keyboard.press('Escape'); await ownDialog.waitFor({state:'detached'});
    assert.equal(await launch.getAttribute('title'), `Launch options · Launch thinking: ${level} (not saved)`);
  };
  await openEditor(); await pickThinking('high');
  await until(async () => (await load()).edits[String(task.id)]?.pendingLaunch?.launchThinking === 'high', 'The choice is kept as a draft');
  assert.equal((await load()).taskLaunch, undefined, 'and not saved yet');
  await page.keyboard.press('Control+s');
  await until(async () => (await load()).taskLaunch?.[task.id]?.options.launchThinking === 'high' && !(await load()).edits[String(task.id)], 'Save saves the launch options');
  await pickThinking('low'); await page.keyboard.press('Escape');
  await discard.getByRole('button',{name:'Discard changes',exact:true}).click(); await edit.waitFor({state:'detached'});
  assert.equal((await load()).taskLaunch[task.id].options.launchThinking, 'high', 'Discarded launch options are not saved');
  // Ctrl+Enter saves and closes from an agent field, and from a list entry once the entry is added.
  await openEditor();
  const notes = edit.getByRole('textbox',{name:'Agent field Notes',exact:true});
  await notes.fill('Field value'); await notes.press('Control+Enter');
  await edit.waitFor({state:'detached'});
  await until(() => current().agent_notes.Notes === 'Field value', 'Ctrl+Enter in a field saves');
  await openEditor();
  const adder = edit.getByRole('textbox',{name:'Add Links entry',exact:true});
  await adder.fill('https://example.test/a'); await adder.press('Enter');
  await edit.getByRole('textbox',{name:'Links entry 1',exact:true}).waitFor();
  await adder.fill('https://example.test/b'); await adder.press('Control+Enter');
  await edit.waitFor({state:'detached'});
  await until(() => JSON.stringify(current().agent_notes.Links) === JSON.stringify(['https://example.test/a','https://example.test/b']), 'Ctrl+Enter adds the entry, then saves');
  // An entry typed but not added is saved by Save and Ctrl+S, and closing asks before discarding it.
  const links = () => current().agent_notes.Links, status = edit.locator('.edit-status');
  await openEditor();
  await adder.fill('https://example.test/c');
  assert.equal(await status.textContent(), 'Unsaved changes');
  await edit.getByRole('button',{name:'Save changes (Ctrl+S)',exact:true}).click();
  await until(() => links().includes('https://example.test/c'), 'Save adds the typed entry');
  await edit.locator('.edit-status:empty:not([data-pending])').waitFor({state:'attached'});
  await adder.fill('https://example.test/d'); await page.keyboard.press('Control+s');
  await until(() => links().includes('https://example.test/d'), 'Ctrl+S adds the typed entry');
  await adder.fill('https://example.test/e'); await page.keyboard.press('Escape');
  await discard.getByRole('button',{name:'Discard changes',exact:true}).click(); await edit.waitFor({state:'detached'});
  await page.waitForTimeout(300);
  assert.equal(links().includes('https://example.test/e'), false, 'A discarded entry is not saved');
  assert.equal((await load()).edits[String(task.id)], undefined, 'nor kept as a draft');
  // A refused entry keeps its reason and the editor open.
  await openEditor(); await adder.fill('x'.repeat(4097));
  const tooLong = edit.getByText('Nothing was added. An entry takes at most 4096 characters.',{exact:true});
  await page.keyboard.press('Escape'); await tooLong.waitFor();
  assert.equal(await edit.isVisible(), true, 'Escape keeps the editor open');
  assert.equal(await discard.count(), 0);
  await page.keyboard.press('Control+s'); await page.waitForTimeout(300);
  assert.equal(await tooLong.isVisible(), true, 'Ctrl+S keeps the reason');
  assert.equal(links().length, 4, 'and saves nothing');
  await adder.fill(''); await page.keyboard.press('Escape'); await edit.waitFor({state:'detached'});
  assert.equal(await discard.count(), 0, 'Nothing is left to discard');
  // A Save requested while an image is being stored holds the editor from the request: later typing is not written.
  const png = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(16,16), g = canvas.getContext('2d'); g.fillStyle = '#3b6fd8'; g.fillRect(0,0,16,16);
    const blob = await canvas.convertToBlob({ type:'image/png' });
    return btoa(Array.from(new Uint8Array(await blob.arrayBuffer()), b => String.fromCharCode(b)).join(''));
  });
  await app.evaluate(({clipboard,ClipboardItem},data) => clipboard.write([new ClipboardItem({ 'image/png': new Blob([Buffer.from(data,'base64')],{type:'image/png'}) })]), png);
  await openEditor(); await text.fill('Image text'); await hold('image_add');
  await page.keyboard.press('Control+V'); await held();
  await page.keyboard.press('Control+s');
  assert.equal(await text.getAttribute('aria-readonly'), 'true', 'The text is held from the request');
  await page.keyboard.type(' later');
  await page.keyboard.press('Escape'); await edit.waitFor({state:'detached'});
  assert.equal(await discard.count(), 0, 'Nothing unsaved is left to discard');
  await release();
  await until(() => /^Image text\s*!\[image\]\(pinote:sha256-[0-9a-f]+\)$/.test(current().text), 'The submitted text is saved with its image');
  await until(async () => !(await load()).edits[String(task.id)], 'No draft is left');
  await page.waitForTimeout(300);
  assert.equal(current().text.includes('later'), false, 'Nothing typed after the request is written');

  // Without Autosave, closing a recovered draft left alone keeps it as it was.
  const openTask = async (id, through = false) => {
    if (!through) await selectTaskAction(page, id, 'Edit text…');
    else {
      await page.getByRole('button',{name:`Actions for task ${id}`,exact:true,includeHidden:true}).dispatchEvent('click');
      await page.getByRole('toolbar',{name:new RegExp(`^Actions for task ${id}:`),includeHidden:true}).getByRole('button',{name:'Edit text…',exact:true,includeHidden:true}).dispatchEvent('click');
    }
    await page.getByRole('dialog',{name:`Task ${id}`,exact:true}).waitFor();
  };
  await openTask(untouched.id);
  await page.keyboard.press('Escape'); await page.getByRole('dialog',{name:`Task ${untouched.id}`,exact:true}).waitFor({state:'detached'});
  await page.waitForTimeout(400);
  assert.deepEqual((await load()).edits[String(untouched.id)], untouchedDraft, 'Closing without Autosave keeps the draft as it was');
  // Even with Autosave on, a Watchers save queued behind Fields needs its own confirmation during quit.
  await setAutosave(page,true);
  await openTab('fields'); await hold('save-field-settings'); await label.fill('Before Watchers'); await held();
  await openTab('watchers');
  const watchers = page.locator('#settings-pane-watchers');
  await watchers.getByRole('button',{name:'Worktree cleanup: disabled',exact:true}).click();
  const limit = watchers.getByRole('spinbutton',{name:'Time limit (seconds)',exact:true});
  await limit.fill('45'); await watchers.getByRole('button',{name:'Save watcher settings…',exact:true}).click();
  await quit(); await page.locator('body[inert]').waitFor({state:'attached'});
  assert.equal(await app.evaluate(() => !!globalThis.__quit),false,'Watchers waits for Fields');
  await release();
  assert.equal((await confirmation()).message,'Save watcher settings?');
  await answer(0); await confirmQuit('Watchers');
  assert.equal(await limit.inputValue(),'45');
  assert.equal((await saved()).fieldWatchers,undefined,'Declining the Watchers confirmation writes no scripts');
  await page.keyboard.press('Escape'); await discard.getByRole('button',{name:'Discard changes',exact:true}).click();
  await settings.waitFor({state:'detached'});

  // Quitting within the debounce writes the pending Settings autosaves, and an entry typed in an open editor.
  // Drive the renderer's long deadlines without delaying the real 650 ms save.
  const edited = () => note('task-events','--after','0').events.filter(e => e.taskId === task.id && e.event === 'edited').length;
  const fieldChanges = () => note('field-events','--after','0').events.filter(e => e.taskId === task.id);
  const before = edited(), previousFields = fieldChanges().length;
  await openEditor();
  await page.evaluate(() => {
    const original = window.setTimeout;
    window.setTimeout = (fn, delay, ...args) => original(fn, window.accelerate && delay === window.accelerate ? 1200 : delay, ...args);
    window.restoreTimers = () => { window.setTimeout = original; };
  });
  await text.fill('Intermediate');
  await until(() => current().text === 'Intermediate', 'Autosave reaches the task');
  assert.equal(edited(),before,'No edit event during typing');
  await page.evaluate(() => { window.accelerate = 30_000; });
  await text.fill('Idle');
  await until(() => edited() === before+1,'Idle checkpoint');
  await page.evaluate(() => { window.accelerate = 300_000; });
  await text.fill('Deadline');
  await until(() => edited() === before+2,'Maximum editing interval checkpoint');
  await page.evaluate(() => window.restoreTimers());
  await notes.fill('Manual checkpoint');
  await until(() => current().agent_notes.Notes === 'Manual checkpoint','Field autosave');
  assert.equal(fieldChanges().length,previousFields);
  await notes.press('Control+s');
  await until(() => fieldChanges().length === previousFields+1,'Ctrl+S publishes the saved field');
  await text.fill('Close checkpoint'); await page.keyboard.press('Escape');
  await edit.waitFor({state:'detached'});
  await until(() => edited() === before+3,'Closing publishes the edit');
  // One editor is paused on its recovered draft, the other saves.
  const type = input => { input.value = 'https://example.test/quit'; input.dispatchEvent(new Event('input',{bubbles:true})); };
  await openTask(paused.id);
  const pausedEdit = page.getByRole('dialog',{name:`Task ${paused.id}`,exact:true});
  await pausedEdit.getByRole('button',{name:'Retry saving changes (Ctrl+S)',exact:true}).waitFor();
  await pausedEdit.getByRole('textbox',{name:'Add Links entry',exact:true}).evaluate(type);
  // Rows under an open editor are clicked through it.
  for (const id of [untouched.id, task.id]) await openTask(id, true);
  await adder.evaluate(type);
  assert.equal(await edit.locator('.edit-status[data-pending]').textContent(), '', 'With Autosave, unsaved changes show nothing');
  await page.getByRole('button',{name:'Settings',exact:true,includeHidden:true}).dispatchEvent('click');
  await openTab('fields'); await label.waitFor();
  await openTab('kitty'); await until(async () => !await perTab.isDisabled(), 'Kitty settings load');
  // An unnamed template survives Cancel. Leave it invalid while making other, valid changes.
  await openTab('templates'); await templates.getByRole('button',{name:'New template',exact:true}).click();
  await templateText.press('Enter'); await page.keyboard.type('Unsaved on quit');
  await quit(); await confirmQuit('Templates');
  assert.deepEqual(await templateText.locator('.cm-line').allTextContents(),['# ','- Unsaved on quit']);
  assert.equal(await templates.getByText(/needs a name/).isVisible(),true);
  await templateText.press('Control+End'); await page.keyboard.type(' still editable');
  // Both edits at once, then quit before their pause ends.
  await page.evaluate(() => {
    const label = document.getElementById([...document.querySelectorAll('#settings-pane-fields label')].find(node => node.textContent === 'Label').htmlFor);
    for (const [input, value] of [[label, 'Quit label'], [document.querySelector('#settings-pane-kitty textarea'), 'Saved on quit']]) {
      input.value = value; input.dispatchEvent(new Event('input',{bubbles:true}));
    }
  });
  const closed = app.waitForEvent('close');
  await quit(); await confirmQuit('Templates',true);
  await closed; app = undefined;
  const final = JSON.parse(await readFile(join(stateDir,'state.json'),'utf8'));
  assert.deepEqual(final.templates.map(t => t.name), ['Beta','Gamma2']);
  assert.equal(final.kittyStartPrompt, 'Saved on quit', 'Kitty is saved on quit');
  assert.equal((await saved()).footer.fields[0].label, 'Quit label', 'Fields is saved on quit');
  assert.equal(current().agent_notes.Links.includes('https://example.test/quit'), true, 'The typed entry is saved on quit');
  assert.ok(fieldChanges().at(-1).value.includes('https://example.test/quit'),'Quit publishes the field');
  const drafts = final.edits, kept = drafts[String(paused.id)];
  assert.deepEqual(drafts[String(untouched.id)], untouchedDraft, 'A paused editor left alone keeps its draft as it was');
  assert.deepEqual([kept.text, kept.fields?.Links], ['Paused task edited', ['https://example.test/quit']], 'A paused editor keeps the typed entry in its draft');
  assert.equal(note('agent','get',String(paused.id)).text, 'Paused task', 'and writes nothing');
  assert.deepEqual(errors,[]);
  console.log('Autosave e2e passed'); passed = true;
} catch (error) {
  await saveFailure(app, root);
  console.error(`Autosave e2e failed; artifacts in ${root}`);
  throw error;
} finally {
  // A failed case may leave a write held: closing waits for it.
  await app?.evaluate(({dialog}) => {
    globalThis.__quit?.answer(1); dialog.showMessageBox = async () => ({response:1});
    const gate = globalThis.__gate; if (gate) { gate.hold.clear(); for (const resume of gate.held.splice(0)) resume(); }
  }).catch(()=>{});
  const closed = await closeApp(app);
  // A failure keeps its artifacts for inspection and CI upload.
  if (passed && closed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true});
}
