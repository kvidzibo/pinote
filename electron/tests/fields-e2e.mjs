// Fields settings and typed fields in the running desktop: types, list entries saved as arrays, preview chips.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { saveFailure } from './diagnostics.mjs';
import { _electron } from 'playwright';
import { closeApp } from './close-app.mjs';
import { setAutosave, settingsSaved } from './autosave.mjs';
import { selectTaskAction } from './task-actions.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-fields-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_LISTEN_ON','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name], {recursive:true,mode:0o700});
// A fixed size: the saved geometry disables the content-height fit.
await mkdir(join(env.XDG_DATA_HOME,'pinote/electron'),{recursive:true,mode:0o700});
await writeFile(join(env.XDG_DATA_HOME,'pinote/electron/window.json'),JSON.stringify({width:760,height:640}));
const settingsFile = join(env.PI_CODING_AGENT_DIR,'pi-note.json');
const saved = async () => JSON.parse(await readFile(settingsFile,'utf8'));
const note = (...args) => JSON.parse(execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify',...args],{env,encoding:'utf8'}));
const until = async (check, text) => { for (let i=0;i<100;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,100)); } assert.fail(text); };

await writeFile(settingsFile, JSON.stringify({ handoffPrompt:'Keep me', footer:{ fields:[{name:'Notes'},{name:'Links',type:'list'},{name:'PRs'}] } }));
// Text saved before PRs was a list: one URL per line.
const pulls = [1,2,3].map(number => `https://github.com/owner/repo/pull/${number}`);
let task = note('add','--json','--','Typed fields');
task = note('agent','update',String(task.id),'--expected-updated-at',task.updated_at,'--set-json',JSON.stringify({ PRs:`${pulls[0]}\n${pulls[1]}`, Notes:'Free **text**' }));
const notes = () => note('agent','get',String(task.id)).agent_notes;

let app, passed = false; const errors = [];
try {
  app = await _electron.launch({ executablePath:createRequire(import.meta.url)('electron'), args:['--class=pinote-electron',resolve('dist/main.cjs')], env, chromiumSandbox:true, timeout:20000 });
  const page = await app.firstWindow();
  page.on('pageerror',e=>errors.push(String(e)));
  await page.locator('#draft[aria-readonly="false"]').waitFor();
  // The Settings checks use Save; the task editor below autosaves.
  await setAutosave(page,false);
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Fields',exact:true}).click();
  const dialog = page.locator('#settings-pane-fields'), list = dialog.getByRole('group',{name:'Fields',exact:true});
  const save = dialog.getByRole('button',{name:'Save field settings',exact:true}), status = dialog.getByRole('status');
  const saveAll = async () => { await save.click(); await settingsSaved(page,'Fields'); assert.equal(await status.textContent(),'No unsaved changes.'); };
  const type = dialog.getByRole('combobox',{name:'Type',exact:true});
  const resize = async width => {
    for (let stable=0; stable<2;) {
      if (await page.evaluate(()=>innerWidth)===width) stable++;
      else { stable=0; await app.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows()[0].setSize(width,640),width); }
      await new Promise(r=>setTimeout(r,250));
    }
  };
  const capture = async name => {
    assert.equal(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth),true,`No horizontal overflow in ${name}`);
    const box = await save.boundingBox(), height = await page.evaluate(()=>innerHeight);
    assert.ok(box.y>=0 && box.y+box.height<=height,'Save stays visible');
    await page.screenshot({path:join(root,`${name}.png`)});
  };

  // Definitions with their effective types; unsaved presets follow the saved ones.
  await list.getByRole('button',{name:/^Notes: text, enabled$/}).waitFor();
  assert.deepEqual(await list.locator('.tag-choice').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('aria-label'))),
    ['Notes: text, enabled','Links: list, enabled','PRs: unique list, enabled','Worktrees: unique list, not maintained by agents, preset','Model: choice, hidden from agents, preset']);
  assert.equal(await save.isDisabled(),true,'Nothing to save before a change');
  await capture('fields-760');
  await list.getByRole('button',{name:/^Links:/}).click();
  assert.equal(await type.inputValue(),'list');
  const hiddenFromAgents = dialog.getByRole('checkbox',{name:'Hide from agents',exact:true});
  await type.selectOption('checkbox');
  assert.ok(await hiddenFromAgents.isChecked(),'Checkbox defaults to hidden');
  const hidden = list.getByRole('button',{name:'Links: checkbox, hidden from agents',exact:true});
  assert.ok(await hidden.locator('.watcher-dot.off').isVisible(),'Hidden overrides agent maintenance without disabling the default Pi bar');
  assert.ok(await dialog.getByRole('checkbox',{name:'Visible in Pi',exact:true}).isChecked());
  const format = dialog.getByRole('textbox',{name:'Format',exact:true});
  assert.equal(await format.isVisible(),false);
  await dialog.getByText('Display options',{exact:true}).click();
  assert.ok(await format.isVisible());
  await type.selectOption('list');
  assert.equal(await hiddenFromAgents.isChecked(),false,'Trying Checkbox does not hide the original field');
  assert.ok(await list.getByRole('button',{name:'Links: list, enabled'}).locator('.watcher-dot.on').isVisible());
  assert.ok(await save.isDisabled(),'Switching back leaves no changes');
  await type.selectOption('unique-list');
  await status.getByText('Unsaved changes.',{exact:true}).waitFor();
  await list.getByRole('button',{name:'Links: unique list, enabled',exact:true}).waitFor();
  await saveAll();
  assert.deepEqual(await saved(),{ handoffPrompt:'Keep me', footer:{ titleWidth:60, fieldWidth:60, maxFields:4, fields:[
    { name:'Notes', label:'Notes', link:true, format:'<value>', type:'text', enabled:true, instructions:'' },
    { name:'Links', label:'Links', link:true, format:'<value>', type:'unique-list', enabled:true, instructions:'' },
    { name:'PRs', label:'PRs', link:true, format:'#<number>', type:'unique-list', enabled:true, instructions:(await saved()).footer.fields[2].instructions }] } },
    'Only the footer changes, and the unchanged preset stays out of the file');
  assert.match((await saved()).footer.fields[2].instructions,/Append each PR URL/);

  // A new field, an invalid one, and the footer layout.
  // + names a new field in its own dialog; the box beside it searches the list.
  const creating = page.getByRole('dialog',{name:'New field',exact:true}), newName = creating.getByRole('textbox',{name:'Name',exact:true});
  const addField = async name => { await dialog.getByRole('button',{name:'Add field',exact:true}).click(); await newName.fill(name); await newName.press('Enter'); };
  await addField('Links');
  await creating.getByText('Links already exists.',{exact:true}).waitFor();
  await newName.fill('Owner'); await newName.press('Enter'); await creating.waitFor({state:'detached'});
  await dialog.getByRole('searchbox',{name:'Find field',exact:true}).fill('own');
  assert.deepEqual(await list.locator('.tag-choice:visible').evaluateAll(nodes=>nodes.map(node=>node.dataset.field)),['Owner'],'The search narrows the list');
  // The arrow keys step over the rows a search hides.
  await dialog.getByRole('searchbox',{name:'Find field',exact:true}).fill('o');
  await list.locator('.tag-choice[data-field="Notes"]').focus(); await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.field),'Owner','Links and PRs are hidden');
  await dialog.getByRole('searchbox',{name:'Find field',exact:true}).fill('');
  await list.getByRole('button',{name:'Owner: text, enabled',exact:true}).waitFor();
  await type.selectOption('list');
  await dialog.getByRole('textbox',{name:'Format',exact:true}).fill('<owner>');
  await status.getByText('Owner: the format supports only <value>, <number> and <url>.',{exact:true}).waitFor();
  assert.equal(await save.isDisabled(),true,'An invalid format cannot be saved');
  const diff = dialog.getByRole('button',{name:'Insert <diff>',exact:true});
  assert.equal(await diff.count(),0);
  await format.fill('<value> <diff>');
  await status.getByText('Owner: the format supports only <value>, <number> and <url>.',{exact:true}).waitFor();
  assert.ok(await save.isDisabled());
  await format.fill('@<value>');
  await dialog.getByRole('button',{name:'Reorder Owner',exact:true}).press('ArrowUp');
  await list.getByRole('button',{name:/^PRs:/}).click();
  await dialog.getByText(/<diff> shows lines added and removed in Pi's footer only/).waitFor();
  await format.fill('#<number> '); await diff.click();
  assert.equal(await format.inputValue(),'#<number> <diff>');
  await dialog.getByRole('button',{name:'Pi footer layout',exact:true}).click();
  await dialog.getByRole('spinbutton',{name:'Max fields',exact:true}).fill('6');
  await dialog.getByRole('checkbox',{name:'Icons instead of labels',exact:true}).check();
  await dialog.getByRole('checkbox',{name:'Custom bar order',exact:true}).check();
  const bar = dialog.getByRole('group',{name:'Bar order',exact:true});
  await bar.getByRole('button',{name:'Hide Notes from the bar',exact:true}).click();
  await bar.getByRole('button',{name:'Reorder PRs',exact:true}).press('ArrowUp');
  await capture('fields-layout-760');
  await saveAll();
  const footer = (await saved()).footer;
  assert.deepEqual([footer.maxFields,footer.fieldIcons,footer.bar,footer.fields.map(field=>[field.name,field.type,field.format])],
    [6,true,['Links','PRs','Owner'],[['Notes','text','<value>'],['Links','unique-list','<value>'],['Owner','list','@<value>'],['PRs','unique-list','#<number> <diff>']]]);
  await list.getByRole('button',{name:/^Owner:/}).click();
  const visible = dialog.getByRole('checkbox',{name:'Visible in Pi',exact:true});
  assert.equal(await visible.isChecked(),true,'A field in the bar is visible in Pi');
  await visible.uncheck(); await saveAll();
  assert.deepEqual((await saved()).footer.bar,['Links','PRs'],'Hiding a field takes it out of the bar');
  await list.getByRole('button',{name:/^Notes:/}).click();
  await visible.check(); await saveAll();
  assert.deepEqual((await saved()).footer.bar,['Links','PRs','Notes'],'Showing a field adds it after the others');
  await list.getByRole('button',{name:/^Owner:/}).click();
  await resize(420); await capture('fields-420');
  await resize(760);
  // Another program changed the file: a stale save is refused, not merged.
  await type.selectOption('text');
  await writeFile(settingsFile,JSON.stringify({ ...(await saved()), handoffPrompt:'Changed elsewhere' }));
  await save.click();
  await status.getByText(/changed while settings were open/).waitFor();
  assert.equal((await saved()).footer.fields[2].type,'list','The stale change is not written');
  // The refused change is still unsaved: leaving asks first.
  assert.equal(await page.locator('#settings-tab-fields').getAttribute('aria-label'),'Fields, unsaved changes');
  await page.keyboard.press('Escape'); await page.getByRole('dialog',{name:'Discard changes?',exact:true}).getByRole('button',{name:'Confirm',exact:true}).click(); await dialog.waitFor({state:'detached'});
  await setAutosave(page,true);

  // Before any edit the value is still text; the preview already shows it as the list its type says.
  const openPreview = async () => {
    const opened = app.waitForEvent('window');
    await page.locator(`[data-id="${task.id}"]`).getByRole('button',{name:/^(Preview full task|Unread agent update — click to view\.)$/}).click();
    const preview = await opened;
    await preview.waitForURL('pinote-app://ui/preview.html');
    await preview.locator('.field-chips').first().waitFor();
    return preview;
  };
  const chips = preview => preview.locator('.agent h4:text-is("PRs") + .field-chips');
  {
    const preview = await openPreview(), closed = preview.waitForEvent('close');
    assert.deepEqual(await chips(preview).locator('li').allTextContents(),['#1','#2']);
    await preview.keyboard.press('Escape').catch(error => { if (!preview.isClosed()) throw error; });
    await closed;
  }
  // The task editor: a list is one entry per row and saves as an array.
  await selectTaskAction(page, task.id, 'Edit text…');
  const editor = page.getByRole('dialog',{name:`Edit task ${task.id}`,exact:true});
  const allSaved = () => editor.locator('.edit-status:empty:not([data-pending])').waitFor({state:'attached'});
  const group = name => editor.getByRole('group',{name:`Agent field ${name}`,exact:true});
  const entries = name => group(name).locator('.field-item:not(.field-add) input').evaluateAll(nodes=>nodes.map(node=>node.value));
  const add = async (name, value) => { const input = group(name).getByRole('textbox',{name:`Add ${name} entry`,exact:true}); await input.fill(value); await input.press('Enter'); };
  await group('PRs').waitFor();
  assert.deepEqual(await entries('PRs'),pulls.slice(0,2),'Saved lines become entries');
  assert.equal(await editor.getByRole('textbox',{name:'Agent field Notes',exact:true}).inputValue(),'Free **text**','A text field stays one value');
  assert.deepEqual(notes().PRs,`${pulls[0]}\n${pulls[1]}`,'Opening the editor rewrites nothing');
  await add('PRs',pulls[1]);
  await group('PRs').getByRole('status').getByText(`Already in this list: ${pulls[1]}`,{exact:true}).waitFor();
  assert.deepEqual(await entries('PRs'),pulls.slice(0,2),'A unique list refuses a repeat');
  await add('PRs',pulls[2]);
  await until(() => Array.isArray(notes().PRs) && notes().PRs.length === 3,'The list saves as an array');
  await allSaved();
  assert.deepEqual(notes(),{ Notes:'Free **text**', PRs:pulls });
  // Editing an entry into a repeat keeps the entry: nothing is saved over it.
  const second = group('PRs').getByRole('textbox',{name:'PRs entry 2',exact:true});
  await second.fill(''); await second.pressSequentially(pulls[0]);
  await group('PRs').getByRole('status').getByText(`Already in this list: ${pulls[0]}`,{exact:true}).waitFor();
  await second.blur();
  assert.deepEqual(await entries('PRs'),pulls,'The entry returns to its value');
  await page.waitForTimeout(900);
  assert.deepEqual(notes().PRs,pulls,'A repeat deletes nothing');
  // Several pasted lines are several entries.
  await group('Owner').getByRole('textbox',{name:'Add Owner entry',exact:true}).evaluate(input => {
    // The selection is replaced, as a paste does.
    input.value = 'old'; input.select();
    const clipboardData = new DataTransfer(); clipboardData.setData('text/plain','ana\nana');
    input.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
  });
  await add('Links','https://example.test/a'); await add('Links','https://example.test/a');
  await until(() => notes().Owner?.length === 2 && notes().Links?.length === 1,'A list keeps repeats; a unique list does not');
  await allSaved();
  await group('PRs').getByRole('button',{name:'Remove PRs entry 1',exact:true}).click();
  await until(() => notes().PRs.length === 2,'Removing an entry saves');
  await allSaved();
  assert.deepEqual(notes(),{ Links:['https://example.test/a'], Notes:'Free **text**', Owner:['ana','ana'], PRs:pulls.slice(1) });
  assert.equal(await editor.evaluate(node=>node.scrollWidth<=node.clientWidth),true,'The editor does not clip horizontally');
  await page.screenshot({path:join(root,'editor-typed-fields.png')});
  await group('Owner').getByRole('button',{name:'Remove Owner entry 2',exact:true}).click();
  await group('Owner').getByRole('button',{name:'Remove Owner entry 1',exact:true}).click();
  await until(() => !Object.hasOwn(notes(),'Owner'),'An emptied list removes its field');
  await allSaved();
  await page.keyboard.press('Escape'); await editor.waitFor({state:'detached'});

  // The preview shows list entries as chips in the field's format, linked.
  const preview = await openPreview();
  assert.deepEqual((await preview.locator('.agent h4').allTextContents()).sort(),['Links','Notes','PRs']);
  assert.deepEqual(await chips(preview).locator('li').allTextContents(),['#2','#3']);
  assert.deepEqual(await chips(preview).locator('a').evaluateAll(nodes=>nodes.map(node=>node.href)),pulls.slice(1));
  assert.equal(await preview.locator('.agent strong').textContent(),'text','Text fields stay Markdown');
  await preview.screenshot({path:join(root,'preview-chips.png')});
  {
    const closed = preview.waitForEvent('close');
    await preview.keyboard.press('Escape').catch(error => { if (!preview.isClosed()) throw error; });
    await closed;
  }

  // A choice field: options with labels, a picker beside the new-task input, a dropdown in the task editor.
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Fields',exact:true}).click();
  await addField('Engine');
  await type.selectOption('choice');
  const options = dialog.getByRole('group',{name:'Options',exact:true});
  const addOption = async (label, value) => {
    await options.getByRole('textbox',{name:'New option label',exact:true}).fill(label);
    await options.getByRole('textbox',{name:'New option value',exact:true}).fill(value);
    await options.getByRole('button',{name:'Add option',exact:true}).click();
  };
  await addOption('Opus high','opus:high'); await addOption('haiku:off',''); await addOption('Sonnet','opus:high');
  await status.getByText('Not saved: Engine: option values must differ.',{exact:true}).waitFor();
  await options.getByRole('textbox',{name:'Option 3 value',exact:true}).fill('sonnet:medium');
  await options.getByRole('button',{name:'Reorder option 3',exact:true}).press('ArrowUp');
  await dialog.getByRole('checkbox',{name:'Show in composer',exact:true}).check();
  const model = async () => (await saved()).footer.fields.find(field => field.name === 'Engine');
  await until(async () => (await model())?.composer === true,'The choice field saves');
  assert.deepEqual(await model(),{ name:'Engine', label:'Engine', enabled:true, instructions:'', link:true, format:'<value>', type:'choice',
    options:[{ value:'opus:high', label:'Opus high' },{ value:'sonnet:medium', label:'Sonnet' },{ value:'haiku:off' }], composer:true });
  // An icon goes before the name: only a shipped one, as Pi shares the definition. The Model preset has sparkles.
  await dialog.getByRole('button',{name:'Choose icon…',exact:true}).click();
  const icons = page.getByRole('dialog',{name:'Icon',exact:true});
  assert.equal(await icons.getByRole('button',{name:'Use an SVG or PNG file…',exact:true}).count(),0,'No own image for a field');
  await icons.getByRole('searchbox',{name:'Search icons',exact:true}).fill('brain circuit');
  await icons.getByRole('button',{name:'brain circuit',exact:true}).click();
  await until(async () => (await model())?.icon === 'brain-circuit','The icon saves');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),'Choose icon…','Focus returns to the icon button');
  const iconOf = locator => locator.locator('img.field-icon').getAttribute('src');
  assert.match(await iconOf(list.getByRole('button',{name:/^Engine:/})),/icons\/lucide-brain-circuit\.svg$/);
  assert.match(await iconOf(list.getByRole('button',{name:/^Model:/})),/icons\/lucide-sparkles\.svg$/);
  assert.equal(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth),true,'No horizontal overflow with options');
  // An already open Actions pane picks up the field as soon as its definition saves.
  await page.getByRole('tab',{name:'Actions',exact:true}).click();
  const actions = page.locator('#settings-pane-actions'), previewRow = actions.getByRole('group',{name:'Row order'});
  const engineStyle = actions.getByRole('combobox',{name:'Engine field style'});
  assert.equal(await engineStyle.count(),0);
  await page.getByRole('tab',{name:'Fields',exact:true}).click();
  await dialog.getByRole('checkbox',{name:'Show in task list',exact:true}).check();
  assert.ok(await dialog.getByRole('checkbox',{name:'Small size',exact:true}).isChecked());
  await dialog.getByRole('checkbox',{name:'Show icon',exact:true}).check();
  await until(async () => (await model())?.taskListIcon === true,'Task list settings save');
  await page.screenshot({path:join(root,'fields-choice-760.png')});
  await page.getByRole('tab',{name:'Actions',exact:true}).click();
  const rowEngine = previewRow.getByRole('button',{name:'Reorder Engine in row'});
  await rowEngine.waitFor();
  await until(async () => (await engineStyle.inputValue()) === 'both','Actions inherits Show icon');
  await page.keyboard.press('Escape'); await page.getByRole('dialog',{name:'Settings',exact:true}).waitFor({state:'detached'});
  // The picker sets the value on each new task and remembers it.
  await page.getByRole('button',{name:'Engine for the new task: Not set',exact:true}).click();
  const picker = page.getByRole('dialog',{name:'Engine',exact:true});
  assert.deepEqual(await picker.getByRole('button').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('aria-label'))),['Close Engine','Not set','Opus high','Sonnet','haiku:off']);
  await page.screenshot({path:join(root,'composer-choice-menu.png')});
  await picker.getByRole('button',{name:'Opus high',exact:true}).click();
  const picked = page.getByRole('button',{name:'Engine for the new task: Opus high',exact:true});
  await picked.waitFor();
  assert.match(await picked.locator('img').getAttribute('src'),/icons\/lucide-brain-circuit\.svg$/,'The picker shows the field icon');
  await page.locator('#draft').click(); await page.keyboard.type('Choice task'); await page.keyboard.press('Enter');
  const row = page.locator('.task-row',{hasText:'Choice task'});
  await row.waitFor();
  const chosen = Number(await row.getAttribute('data-id')), chosenNotes = () => note('agent','get',String(chosen)).agent_notes;
  await until(() => chosenNotes().Engine === 'opus:high','A new task gets the picked value');
  await picked.waitFor();
  const chip = row.locator('.task-field.small');
  assert.equal(await chip.textContent(),'Opus high');
  assert.match(await iconOf(chip),/icons\/lucide-brain-circuit\.svg$/);
  assert.equal(await page.locator('.task-field').count(),1,'Empty values are omitted');
  await page.screenshot({path:join(root,'composer-choice.png')});
  await resize(420);
  assert.equal(await page.locator('#toolbar').evaluate(node=>node.scrollWidth<=node.clientWidth),true,'The picker fits a narrow toolbar');
  await page.screenshot({path:join(root,'composer-choice-420.png')});
  await resize(760);
  assert.equal(await row.getByRole('button',{name:'Unread agent update — click to view.',exact:true}).count(),0,'Your own pick is not an unread agent update');
  // Disabling a field masks even stored values. Its picker, row and definition return intact.
  const beforeDisable = await model();
  const enableEngine = async enabled => {
    await page.getByRole('button',{name:'Settings',exact:true}).click();
    await page.getByRole('tab',{name:'Fields',exact:true}).click();
    await list.getByRole('button',{name:/^Engine:/}).click();
    await dialog.getByRole('checkbox',{name:'Enabled',exact:true}).setChecked(enabled);
    await settingsSaved(page,'Fields');
    if (!enabled) await list.getByRole('button',{name:'Engine: choice, disabled',exact:true}).waitFor();
    assert.deepEqual(await model(),enabled ? beforeDisable : {...beforeDisable,disabled:true});
    await page.keyboard.press('Escape');
    await page.getByRole('dialog',{name:'Settings',exact:true}).waitFor({state:'detached'});
  };
  await enableEngine(false);
  await picked.waitFor({state:'detached'});
  await chip.waitFor({state:'detached'});
  await selectTaskAction(page, chosen, 'Edit text…');
  const disabledEditor = page.getByRole('dialog',{name:`Edit task ${chosen}`,exact:true});
  await disabledEditor.waitFor();
  assert.equal(await disabledEditor.getByRole('combobox',{name:'Agent field Engine',exact:true}).count(),0);
  await page.keyboard.press('Escape'); await disabledEditor.waitFor({state:'detached'});
  {
    const opened = app.waitForEvent('window');
    await row.getByRole('button',{name:'Preview full task',exact:true}).click();
    const view = await opened;
    await view.getByText('Choice task',{exact:true}).waitFor();
    assert.equal(await view.locator('.agent').count(),0);
    const closed = view.waitForEvent('close');
    await view.keyboard.press('Escape').catch(error => { if (!view.isClosed()) throw error; });
    await closed;
  }
  assert.equal(chosenNotes().Engine,'opus:high');
  await row.locator('.task-title').click({modifiers:['Control']});
  await page.getByRole('button',{name:'Edit selected tasks'}).click();
  const disabledName = page.getByPlaceholder('New text field name');
  await disabledName.fill('Engine'); await disabledName.press('Enter');
  await page.getByText('Re-enable Engine in Settings → Fields before adding it.',{exact:true}).waitFor();
  assert.equal(await disabledName.inputValue(),'Engine');
  assert.ok(await disabledName.evaluate(node => node === document.activeElement));
  await page.keyboard.press('Escape'); await disabledName.waitFor({state:'detached'});
  await page.keyboard.press('Escape'); await row.waitFor();
  await enableEngine(true);
  await picked.waitFor(); await chip.waitFor();
  // The task editor offers the options; a value whose option was removed is kept until changed.
  await selectTaskAction(page, chosen, 'Edit text…');
  const choiceEditor = page.getByRole('dialog',{name:`Edit task ${chosen}`,exact:true}), select = choiceEditor.getByRole('combobox',{name:'Agent field Engine',exact:true});
  assert.equal(await select.inputValue(),'opus:high');
  assert.match(await select.locator('xpath=..').locator('img.field-icon').getAttribute('src'),/icons\/lucide-brain-circuit\.svg$/);
  assert.deepEqual(await select.locator('option').allTextContents(),['Not set','Opus high','Sonnet','haiku:off']);
  await select.selectOption('haiku:off');
  await until(() => chosenNotes().Engine === 'haiku:off','A picked option saves');
  await page.screenshot({path:join(root,'editor-choice.png')});
  await page.keyboard.press('Escape'); await choiceEditor.waitFor({state:'detached'});
  // Bulk changes are explicit even with autosave. A choice stores its value, not its label.
  const other = note('agent','create','--text=Review keyboard shortcuts','--tag=Pinote');
  const otherTask = () => note('agent','get',String(other.id)), untouched = notes();
  await page.locator('.task-row',{hasText:other.text}).waitFor();
  await row.locator('.task-title').click({modifiers:['Control']});
  await page.locator('.bulk-task',{hasText:other.text}).click({modifiers:['Shift']});
  await page.getByText('2 selected',{exact:true}).waitFor();
  await page.screenshot({path:join(root,'bulk-selection.png')});
  // Move the selection in one step. Undo restores both rows, not just the last one.
  const laterIds = async () => Object.keys(JSON.parse(await readFile(join(env.XDG_DATA_HOME,'pinote/electron/state.json'),'utf8')).later ?? {}).map(Number);
  await page.getByRole('button',{name:'Move selected tasks to Later'}).click();
  const undoLater = page.getByRole('button',{name:'Undo move to Later'});
  await undoLater.waitFor();
  assert.deepEqual(await laterIds(), [chosen, other.id]);
  assert.deepEqual(await page.locator('.task-row').evaluateAll(rows=>rows.map(r=>Number(r.dataset.id))), [task.id]);
  await page.screenshot({path:join(root,'bulk-later.png')});
  await undoLater.click();
  await row.waitFor(); await page.locator('.task-row',{hasText:other.text}).waitFor();
  assert.deepEqual(await laterIds(), []);
  await row.locator('.task-title').click({modifiers:['Control']});
  await page.locator('.bulk-task',{hasText:other.text}).click();
  await page.getByRole('button',{name:'Edit selected tasks'}).click();
  const bulk = page.getByRole('dialog',{name:'Edit 2 tasks'}), engine = bulk.getByRole('combobox',{name:'Agent field Engine'});
  assert.equal(await engine.locator('option:checked').textContent(),'Mixed values');
  await engine.selectOption({label:'Opus high'});
  await bulk.getByRole('combobox',{name:'Tag',exact:true}).selectOption('Pinote');
  await bulk.getByRole('textbox',{name:'Agent field Notes',exact:true}).fill('Keep existing notes');
  await bulk.getByRole('checkbox',{name:'Change Notes'}).uncheck();
  assert.equal(chosenNotes().Engine,'haiku:off');
  await page.screenshot({path:join(root,'bulk-editor.png')});
  await bulk.getByPlaceholder('New text field name').fill('Priority');
  await bulk.getByRole('button',{name:'Add field',exact:true}).click();
  await bulk.getByRole('textbox',{name:'Agent field Priority'}).fill('High');
  await bulk.getByRole('button',{name:'Apply to 2 tasks'}).click();
  await bulk.waitFor({state:'detached'});
  assert.equal(note('agent','get',String(chosen)).tag,'Pinote');
  assert.equal(chosenNotes().Engine,'opus:high');
  assert.deepEqual(otherTask().agent_notes,{Engine:'opus:high',Priority:'High'});
  assert.deepEqual(notes(),untouched);
  // A stale second task stops the batch without undoing the first or touching the third.
  const firstId = task.id;
  await row.locator('.task-title').click({modifiers:['Control']});
  await page.getByRole('checkbox',{name:'Select all visible tasks'}).click();
  await page.getByRole('button',{name:'Edit selected tasks'}).click();
  const batch = page.getByRole('dialog',{name:'Edit 3 tasks'});
  await batch.getByRole('checkbox',{name:'Change Priority'}).check();
  await batch.getByPlaceholder('Clear on apply').waitFor();
  assert.equal(await batch.getByRole('button',{name:'Apply to 3 tasks'}).isEnabled(),true);
  await batch.getByRole('textbox',{name:'Agent field Notes',exact:true}).fill('Batch update');
  task = note('agent','get',String(chosen));
  note('agent','update',String(chosen),'--expected-updated-at',task.updated_at,'--set-json',JSON.stringify({ Engine:'gone' }));
  await batch.getByRole('button',{name:'Apply to 3 tasks'}).click();
  await batch.waitFor({state:'detached'});
  assert.match(await page.locator('#notice').innerText(),new RegExp('Stopped at task ' + chosen));
  assert.equal(note('agent','get',String(firstId)).agent_notes.Notes,'Batch update');
  assert.equal(chosenNotes().Engine,'gone');
  assert.deepEqual(otherTask().agent_notes,{Engine:'opus:high',Priority:'High'});
  await page.getByRole('button',{name:'Dismiss notice'}).click();
  await row.getByRole('button',{name:'Unread agent update — click to view.',exact:true}).waitFor();
  await selectTaskAction(page, chosen, 'Edit text…');
  assert.equal(await select.inputValue(),'gone');
  assert.deepEqual(await select.locator('option:disabled').allTextContents(),['gone (removed option)']);
  await select.selectOption('');
  await until(() => !Object.hasOwn(chosenNotes(),'Engine'),'Not set removes the value');
  // Definitions changed outside the window are read when it regains focus: the picker forgets a removed option,
  // and the open editor no longer offers it.
  const changed = await saved(); changed.footer.fields.find(field => field.name === 'Engine').options.shift();
  await writeFile(settingsFile,JSON.stringify(changed));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByRole('button',{name:'Engine for the new task: Not set',exact:true}).waitFor();
  // Picked by keyboard without a new focus, the removed option is refused; the open editor then shows it disabled.
  await select.evaluate(node => { node.value = 'opus:high'; node.dispatchEvent(new Event('change',{bubbles:true})); });
  assert.equal(await select.inputValue(),'','A removed option returns to the saved value');
  assert.deepEqual(await select.locator('option:disabled').allTextContents(),['Opus high','gone (removed option)']);
  await page.waitForTimeout(900);
  assert.equal(Object.hasOwn(chosenNotes(),'Engine'),false,'A removed option is not written');
  await page.keyboard.press('Escape'); await choiceEditor.waitFor({state:'detached'});
  // Place the field before the title and show only icons, independently for this state.
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  await page.getByRole('tab',{name:'Actions',exact:true}).click();
  await engineStyle.selectOption({label:'Text only'});
  assert.equal(await rowEngine.locator('img').count(),0);
  await engineStyle.selectOption({label:'Icon only'});
  await actions.getByRole('combobox',{name:'Tag style'}).selectOption({label:'Icon only'});
  await rowEngine.dragTo(previewRow.locator('[data-row-element="task-tag"]'),{targetPosition:{x:2,y:10}});
  await rowEngine.press('ArrowRight');
  assert.deepEqual(await previewRow.locator('[data-row-element]').evaluateAll(nodes=>nodes.map(n=>n.dataset.rowElement)),
    ['start','task-tag','field:Engine','task-text','agent-status','more-lines','preview','actions']);
  await settingsSaved(page,'Actions');
  await resize(420);
  await page.screenshot({path:join(root,'task-row-styles.png')});
  await page.getByRole('tab',{name:'In progress'}).click();
  assert.equal(await engineStyle.inputValue(),'both','Other states keep their own styles');
  // A saved selection toolbar survives reload and only acts on the confirmed selection.
  await page.getByRole('tab',{name:'Multi-select'}).click();
  await actions.getByRole('checkbox',{name:'Show Move to Later in selection toolbar'}).uncheck();
  await actions.getByRole('button',{name:'Reorder Move to Later',exact:true}).press('ArrowDown');
  await actions.getByRole('checkbox',{name:'Show Complete in selection toolbar'}).check();
  await actions.getByRole('checkbox',{name:'Show Archive in selection toolbar'}).check();
  await actions.getByRole('checkbox',{name:'Show Send to Phone in selection toolbar'}).uncheck();
  await actions.getByRole('button',{name:'Reorder Complete',exact:true}).press('ArrowUp');
  await settingsSaved(page,'Actions');
  await resize(420);
  await page.screenshot({path:join(root,'multi-select-settings.png')});
  // Two long list values share the original field budget, even when placed before the title.
  for (const field of changed.footer.fields) if (['Links','PRs'].includes(field.name)) field.taskList = true;
  await writeFile(settingsFile,JSON.stringify(changed));
  await page.reload(); await page.locator('#draft[aria-readonly="false"]').waitFor();
  const lists = page.locator(`[data-id="${firstId}"] .task-content`);
  await lists.locator('.task-field').nth(1).waitFor();
  assert.ok(await lists.evaluate(content => {
    const fields = content.querySelectorAll('.task-field');
    return fields[1].getBoundingClientRect().right - fields[0].getBoundingClientRect().left <= content.clientWidth * .32 + 1 &&
      content.querySelector('.task-title').clientWidth > content.clientWidth * .4;
  }), 'Long fields leave space for the title');
  const styled = page.locator('.task-row',{hasText:other.text});
  const fieldIcon = styled.locator('.badge + .task-field:has(+ .task-title)');
  await fieldIcon.waitFor();
  assert.equal(await fieldIcon.textContent(),'');
  assert.match(await iconOf(fieldIcon),/icons\/lucide-brain-circuit\.svg$/);
  assert.equal(await fieldIcon.getAttribute('title'),'Engine: opus:high','Removed option still has a tooltip');
  assert.equal(await styled.locator('.badge').textContent(),'');
  assert.equal(await styled.getByRole('img',{name:'Pinote',exact:true}).getAttribute('title'),'Pinote');
  assert.equal(await row.locator('.task-field').count(),0,'An unset field shows no icon');
  await page.screenshot({path:join(root,'icon-only-row.png')});
  const first = note('agent','get',String(firstId));
  note('agent','update',String(firstId),'--expected-updated-at',first.updated_at,'--set-json',JSON.stringify({ Links:['a'] }));
  await lists.getByText('a',{exact:true}).waitFor();
  assert.ok(await lists.evaluate(content => content.querySelector('[data-row-element="field:PRs"]').clientWidth > content.clientWidth * .24),
    'The longer field uses space left by a short value');
  await row.locator('.task-title').click({modifiers:['Control']});
  await page.locator('.bulk-task',{hasText:other.text}).click();
  assert.deepEqual(await page.locator('.bulk-bar button').evaluateAll(nodes=>nodes.map(b=>b.title)),
    ['Complete selected tasks','Edit selected tasks','Archive selected tasks','Cancel selection']);
  await page.screenshot({path:join(root,'multi-select.png')});
  await page.getByRole('button',{name:'Archive selected tasks'}).click();
  await page.getByRole('dialog',{name:'Archive 2 selected tasks?'}).getByText('Cancel',{exact:true}).click();
  await page.getByRole('button',{name:'Complete selected tasks'}).click();
  await page.getByRole('dialog',{name:'Complete 2 selected tasks?'}).getByText('Complete',{exact:true}).click();
  await row.waitFor({state:'detached'});
  assert.equal(otherTask().state,'done');
  assert.equal(note('agent','get',String(chosen)).state,'done');
  assert.equal(note('agent','get',String(firstId)).state,'active');

  // F21: the task stays unchanged while each external setting invalidates its expanded preview.
  await resize(760);
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  await page.locator('#settings-tab-editor').click();
  for (const name of ['Later','Archive']) await page.getByLabel(`Show ${name} in the toolbar`,{exact:true}).check();
  await settingsSaved(page,'Editor');
  await page.keyboard.press('Escape');
  const sample = note('add','--json','--',`Refresh preview\n\n**Formatted**\n\n${'Long paragraph.\n\n'.repeat(40)}`);
  note('agent','update',String(sample.id),'--expected-updated-at',sample.updated_at,'--set-json',JSON.stringify({Notes:'External field'}));
  const config = join(env.XDG_CONFIG_HOME,'pinote','config.toml');
  await mkdir(join(env.XDG_CONFIG_HOME,'pinote'),{recursive:true});
  const definitions = await saved(), disabled = structuredClone(definitions);
  disabled.footer.fields.find(field => field.name === 'Notes').disabled = true;
  const refocus = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const auxList = page.locator('.aux-list');
  const article = auxList.getByRole('article').filter({hasText:'Refresh preview'});
  const checkRefresh = async view => {
    const body = article.locator('.preview'), formatted = body.locator('strong:text-is("Formatted")');
    const field = body.getByText('External field',{exact:true});
    await formatted.waitFor(); await field.waitFor();
    await auxList.evaluate(node => { node.scrollTop = 80; });
    const checkScroll = async () => assert.equal(await auxList.evaluate(node => node.scrollTop),80,`${view} keeps its scroll position`);
    await checkScroll();
    await writeFile(settingsFile,JSON.stringify(disabled)); await refocus();
    await field.waitFor({state:'detached'});
    assert.ok(await formatted.isVisible(),`${view} stays expanded with Markdown`);
    await checkScroll();
    await writeFile(config,'[gui]\nmarkdown_preview = false\n'); await refocus();
    await body.locator('pre.literal').filter({hasText:'**Formatted**'}).waitFor();
    assert.equal(await field.count(),0);
    await checkScroll();
    await writeFile(settingsFile,JSON.stringify(definitions)); await rm(config); await refocus();
    await formatted.waitFor(); await field.waitFor();
  };
  await selectTaskAction(page,sample.id,'Later or reminder…');
  await page.getByRole('button',{name:'Move to Later',exact:true}).click();
  await page.getByRole('button',{name:'Later',exact:true}).click();
  await article.getByRole('button',{name:'Expand/collapse full text'}).click();
  await checkRefresh('No date');
  await article.getByRole('button',{name:'Set reminder…'}).click();
  await page.getByLabel('When (local time)',{exact:true}).fill('2099-01-02T12:00');
  await page.getByRole('button',{name:'Set reminder',exact:true}).click();
  await article.waitFor({state:'detached'});
  await page.getByRole('radio',{name:'Scheduled',exact:true}).check();
  // Later retains the expanded task across its two tabs.
  await checkRefresh('Scheduled');
  await article.getByRole('button',{name:'Release reminder now'}).click();
  await article.waitFor({state:'detached'}); await page.keyboard.press('Escape');
  await selectTaskAction(page,sample.id,'Complete');
  await page.locator(`.task-row[data-id="${sample.id}"]`).waitFor({state:'detached'});
  await page.getByRole('button',{name:'Archive',exact:true}).click();
  await article.getByRole('button',{name:'Expand/collapse full text'}).click();
  await checkRefresh('Archive');
  assert.deepEqual(errors,[]);
  console.log(process.env.PINOTE_E2E_KEEP ? `Fields e2e passed; screenshots in ${root}` : 'Fields e2e passed'); passed = true;
} catch (error) {
  await saveFailure(app, root);
  console.error(`Fields e2e failed; artifacts in ${root}`);
  throw error;
} finally {
  const closed = await closeApp(app);
  // A failure keeps its artifacts for inspection and CI upload.
  if (passed && closed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true});
}
