// Fields settings and typed fields in the running desktop: types, list entries saved as arrays, preview chips.
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { LocalStore } from '../../pi/extension/local-store.ts';
import { bridgeCaller } from './bridge-call.mjs';
import { saveFailure } from './diagnostics.mjs';
import { launchApp } from './launch.mjs';
import { closeApp } from './close-app.mjs';
import { piSection, setAutosave, settingsSaved } from './autosave.mjs';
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
  app = await launchApp({ env });
  const page = await app.firstWindow();
  page.on('pageerror',e=>errors.push(String(e)));
  await page.locator('#draft[aria-readonly="false"]').waitFor();
  // The Settings checks use Save; the task editor below autosaves.
  await setAutosave(page,false);
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Fields',exact:true}).click();
  const dialog = page.locator('#settings-pane-fields'), list = dialog.getByRole('group',{name:'Fields',exact:true});
  const save = dialog.getByRole('button',{name:'Save field settings',exact:true}), status = dialog.getByRole('status');
  const saveAll = async () => { await save.click(); await settingsSaved(page,'Fields'); };
  const type = dialog.getByRole('combobox',{name:'Type',exact:true});
  const resize = async width => {
    for (let stable=0; stable<2;) {
      if (await page.evaluate(()=>innerWidth)===width) stable++;
      else { stable=0; await app.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows()[0].setSize(width,640),width); }
      if (stable<2) await new Promise(r=>setTimeout(r,250));
    }
  };
  const capture = async name => {
    assert.equal(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth),true,`No horizontal overflow in ${name}`);
    const box = await save.boundingBox(), height = await page.evaluate(()=>innerHeight);
    assert.ok(box.y>=0 && box.y+box.height<=height,'Save stays visible');
    await page.screenshot({path:join(root,`${name}.png`)});
  };

  // Definitions with their effective types; unsaved presets follow the saved ones.
  await list.getByRole('button',{name:/^Notes: text, not maintained by agents$/}).waitFor();
  assert.deepEqual(await list.locator('.tag-choice').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('aria-label'))),
    ['Notes: text, not maintained by agents','Links: list, not maintained by agents','PRs: unique list, maintained by agents','Worktrees: unique list, preset, not added']);
  assert.equal(await save.isDisabled(),true,'Nothing to save before a change');
  await capture('fields-760');
  await list.getByRole('button',{name:/^Worktrees:/}).click();
  await dialog.getByRole('button',{name:'Add field Worktrees',exact:true}).waitFor();
  assert.equal(await type.count(),0,'A preset is added before it is edited');
  await capture('fields-preset-760');
  await list.getByRole('button',{name:/^Links:/}).click();
  assert.equal(await type.inputValue(),'list');
  const format = dialog.getByRole('textbox',{name:'Format',exact:true});
  await type.selectOption('unique-list');
  await status.getByText('Unsaved changes.',{exact:true}).waitFor();
  await list.getByRole('button',{name:'Links: unique list, not maintained by agents',exact:true}).waitFor();
  await saveAll();
  assert.deepEqual(await saved(),{ handoffPrompt:'Keep me', footer:{ titleWidth:60, fieldWidth:60, maxFields:4, fields:[
    { name:'Notes', label:'Notes', link:true, format:'<value>', type:'text', instructions:'' },
    { name:'Links', label:'Links', link:true, format:'<value>', type:'unique-list', instructions:'' },
    { name:'PRs', label:'PRs', link:true, format:'#<number>', type:'unique-list', instructions:(await saved()).footer.fields[2].instructions }] } },
    'Only the footer changes, and the unchanged preset stays out of the file');
  assert.match((await saved()).footer.fields[2].instructions,/Append each PR URL/);

  // A new field, an invalid one, and the footer layout in the Pi tab.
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
  await list.getByRole('button',{name:'Owner: text, not maintained by agents',exact:true}).waitFor();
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
  await format.fill('#<number> '); await diff.click();
  assert.equal(await format.inputValue(),'#<number> <diff>');
  await dialog.getByRole('button',{name:'Open Pi footer layout',exact:true}).click();
  const pi = page.locator('#settings-pane-kitty'), maxFields = pi.getByRole('spinbutton',{name:'Max fields',exact:true});
  const piSave = pi.getByRole('button',{name:'Save Pi settings',exact:true}), savePi = async () => { await piSave.click(); await settingsSaved(page,'Kitty'); };
  await pi.locator('section[aria-label="Footer layout"] input[type="number"]:enabled').first().waitFor();
  await page.waitForFunction(() => {
    const pane = document.querySelector('#settings-pane-kitty').getBoundingClientRect(), box = document.querySelector('section[aria-label="Footer layout"]').getBoundingClientRect();
    return box.top >= pane.top && box.top < pane.bottom - 100;
  });
  await maxFields.fill('65'); await pi.getByText('Not saved: Max fields must be a whole number from 0 to 64.',{exact:true}).waitFor();
  assert.equal(await piSave.isDisabled(),true,'An invalid layout cannot be saved');
  await maxFields.fill('6');
  await pi.getByRole('checkbox',{name:'Icons instead of labels',exact:true}).check();
  await pi.getByRole('checkbox',{name:'Fields on a new line',exact:true}).check();
  await pi.getByRole('checkbox',{name:'Custom bar order',exact:true}).check();
  const bar = pi.getByRole('group',{name:'Bar order',exact:true}), barOrder = () => bar.locator('[data-element]').evaluateAll(rows=>rows.map(row=>row.dataset.element));
  await bar.getByRole('button',{name:'Hide Notes from the bar',exact:true}).click();
  await bar.getByRole('button',{name:'Reorder PRs',exact:true}).press('ArrowUp');
  await page.screenshot({path:join(root,'pi-layout-760.png')});
  await savePi();
  const layout = (await saved()).footer;
  assert.deepEqual([layout.maxFields,layout.bar,layout.fields.map(field=>field.name)],[6,['PRs','Links'],['Notes','Links','PRs']],'Unsaved fields stay unsaved');
  await page.locator('#settings-tab-fields').click();
  await saveAll();
  const footer = (await saved()).footer;
  assert.deepEqual([footer.maxFields,footer.fieldIcons,footer.fieldsOnNewLine,footer.bar,footer.fields.map(field=>[field.name,field.type,field.format])],
    [6,true,true,['PRs','Links','Owner'],[['Notes','text','<value>'],['Links','unique-list','<value>'],['Owner','list','@<value>'],['PRs','unique-list','#<number> <diff>']]]);
  await list.getByRole('button',{name:/^Owner:/}).click();
  const visible = dialog.getByRole('checkbox',{name:'Visible in Pi',exact:true});
  assert.equal(await visible.isChecked(),true,'A field in the bar is visible in Pi');
  // Both tabs change the bar before either saves: the order and the hidden field are both kept.
  await page.locator('#settings-tab-kitty').click(); assert.deepEqual(await barOrder(),['PRs','Links','Owner'],'The Pi tab shows the new field');
  await bar.getByRole('button',{name:'Reorder Owner',exact:true}).press('ArrowUp');
  await page.locator('#settings-tab-fields').click(); await list.getByRole('button',{name:/^Links:/}).click();
  await visible.uncheck(); await saveAll();
  assert.deepEqual((await saved()).footer.bar,['PRs','Owner'],'Hiding a field takes it out of the bar');
  await page.locator('#settings-tab-kitty').click(); assert.deepEqual(await barOrder(),['PRs','Owner']);
  await bar.getByRole('button',{name:'Reorder Owner',exact:true}).press('ArrowUp'); await savePi();
  assert.deepEqual((await saved()).footer.bar,['Owner','PRs']);
  // The other way round: a new order saved in Pi first is kept when Fields then shows a field.
  await page.locator('#settings-tab-fields').click(); await visible.check();
  await page.locator('#settings-tab-kitty').click(); await bar.getByRole('button',{name:'Reorder PRs',exact:true}).press('ArrowUp'); await savePi();
  await page.locator('#settings-tab-fields').click(); await saveAll();
  assert.deepEqual((await saved()).footer.bar,['PRs','Owner','Links']);
  // Without a custom bar, one created in Pi takes the fields Fields has not saved yet.
  const customBar = pi.getByRole('checkbox',{name:'Custom bar order',exact:true});
  await page.locator('#settings-tab-kitty').click(); await customBar.uncheck(); await savePi();
  await page.locator('#settings-tab-fields').click(); await list.getByRole('button',{name:/^Worktrees:/}).click();
  await dialog.getByRole('button',{name:'Add field Worktrees',exact:true}).click();
  await page.locator('#settings-tab-kitty').click(); await customBar.check(); await savePi();
  await page.locator('#settings-tab-fields').click(); assert.equal(await visible.isChecked(),true,'A field added before the bar stays visible');
  await dialog.getByRole('button',{name:/^Discard/}).click();
  await list.getByRole('button',{name:/^Owner:/}).click();
  await resize(420); await capture('fields-420');
  await resize(760);
  // Another program changed the file: a stale save is refused, not merged.
  await type.selectOption('text');
  const elsewhere = await saved(); elsewhere.handoffPrompt = 'Changed elsewhere'; elsewhere.footer.maxFields = 7;
  elsewhere.footer.fields[2].label = 'Owned by'; elsewhere.footer.fields.push({name:'External'});
  await writeFile(settingsFile,JSON.stringify(elsewhere));
  const reloadKeep = dialog.getByRole('button',{name:'Reload and keep my edit',exact:true});
  assert.equal(await reloadKeep.count(),0,'Offered only for a stale tab');
  await save.click();
  await status.getByText('Not saved: pi-note.json changed elsewhere.',{exact:true}).waitFor();
  assert.equal((await saved()).footer.fields[2].type,'list','The stale change is not written');
  // The refused change is still unsaved: leaving asks first.
  assert.equal(await page.locator('#settings-tab-fields').getAttribute('aria-label'),'Fields, unsaved changes');
  await page.keyboard.press('Escape'); await page.getByRole('dialog',{name:'Discard changes?',exact:true}).getByRole('button',{name:'Cancel',exact:true}).click();
  await capture('fields-stale-760');
  // The edit goes on top of the file as it is now, down to the other properties of the same field.
  await reloadKeep.click(); await status.getByText('Unsaved changes.',{exact:true}).waitFor();
  assert.equal(await reloadKeep.count(),0); assert.equal(await type.inputValue(),'text');
  assert.equal(await dialog.getByRole('textbox',{name:'Label',exact:true}).inputValue(),'Owned by');
  await saveAll();
  const kept = await saved();
  assert.deepEqual([kept.handoffPrompt,kept.footer.maxFields,kept.footer.fields[2].type,kept.footer.fields[2].label,kept.footer.fields.at(-1).name],['Changed elsewhere',7,'text','Owned by','External']);
  // The same in Pi, which writes two parts of the file.
  await page.locator('#settings-tab-kitty').click(); await piSection(page,'Footer layout'); await maxFields.fill('9');
  await writeFile(settingsFile,JSON.stringify({ ...kept, commandPrefix:'::', footer:{ ...kept.footer, titleWidth:44 } }));
  await piSave.click(); await pi.getByText('Not saved: pi-note.json changed elsewhere.',{exact:true}).waitFor();
  await pi.getByRole('button',{name:'Reload and keep my edit',exact:true}).click(); await pi.getByText('Unsaved changes.',{exact:true}).waitFor();
  assert.equal(await maxFields.inputValue(),'9'); await savePi();
  const merged = await saved(); assert.deepEqual([merged.commandPrefix,merged.footer.titleWidth,merged.footer.maxFields],['::',44,9]);
  // The later checks need the list type back.
  await writeFile(settingsFile,JSON.stringify({ ...merged, footer:{ ...merged.footer, maxFields:6, fields:merged.footer.fields.filter(item=>item.name!=='External').map(item=>item.name==='Owner'?{...item,type:'list',label:'Owner'}:item) } }));
  // A wrong backup count stays on screen, is named, and does not reach the settings.
  await page.locator('#settings-tab-data').click();
  const data = page.locator('#settings-pane-data'), daily = data.getByRole('spinbutton',{name:'Daily copies',exact:true}), wrong = data.getByText('Not saved: Daily copies must be a whole number from 1 to 365.',{exact:true});
  await page.waitForFunction(()=>document.querySelector('[aria-label="Daily copies"]').value);
  await daily.fill('400'); await wrong.waitFor();
  await page.keyboard.press('Escape'); await page.getByRole('dialog',{name:'Discard changes?',exact:true}).getByRole('button',{name:'Cancel',exact:true}).click();
  assert.equal(await daily.inputValue(),'400','Escape asks before it drops a wrong count');
  await daily.focus(); await daily.press('Tab');
  await data.getByRole('button',{name:'Refresh backup statistics',exact:true}).click(); await page.waitForTimeout(300);
  assert.equal(await daily.inputValue(),'400'); assert.equal(await wrong.isVisible(),true);
  await data.getByText('Unsaved changes.',{exact:true}).waitFor(); await page.screenshot({path:join(root,'backup-count.png')});
  const weekly = data.getByRole('spinbutton',{name:'Weekly copies',exact:true}); await weekly.fill('5'); await weekly.press('Tab');
  await page.waitForFunction(()=>!document.querySelector('[aria-label="Weekly copies"]').disabled);
  assert.deepEqual([await daily.inputValue(),await weekly.inputValue()],['400','5'],'Another count saves without dropping the wrong one');
  await daily.fill('9'); await daily.press('Tab'); await wrong.waitFor({state:'detached'}); await data.getByText('Changes here apply at once.',{exact:true}).waitFor();
  await page.keyboard.press('Escape'); await dialog.waitFor({state:'detached'});
  await setAutosave(page,true);

  // Before any edit the value is still text; the preview already shows it as the list its type says.
  const openPreview = async () => {
    await page.locator(`[data-id="${task.id}"]`).getByRole('button',{name:/^(Open task|Unread agent update — click to view\.)$/}).click();
    const preview = page.getByRole('dialog',{name:/^Task \d+$/});
    await preview.locator('.field-chips').first().waitFor();
    return preview;
  };
  const chips = preview => preview.locator('.agent h4:text-is("PRs") + .field-chips');
  {
    const preview = await openPreview();
    assert.deepEqual(await chips(preview).locator('li').allTextContents(),['#1','#2']);
    await page.keyboard.press('Escape'); await preview.waitFor({state:'detached'});
  }
  // The task editor: a list is one entry per row and saves as an array.
  await selectTaskAction(page, task.id, 'Edit text…');
  const editor = page.getByRole('dialog',{name:`Task ${task.id}`,exact:true});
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
  await page.screenshot({path:join(root,'preview-chips.png')});
  await page.keyboard.press('Escape'); await preview.waitFor({state:'detached'});

  // A custom text field, shown in the task list.
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Fields',exact:true}).click();
  await addField('Engine');
  const model = async () => (await saved()).footer.fields.find(field => field.name === 'Engine');
  // An icon goes before the name: only a shipped one, as Pi shares the definition.
  await dialog.getByRole('button',{name:'Choose icon…',exact:true}).click();
  const icons = page.getByRole('dialog',{name:'Icon',exact:true});
  assert.equal(await icons.getByRole('button',{name:'Use an SVG or PNG file…',exact:true}).count(),0,'No own image for a field');
  await icons.getByRole('searchbox',{name:'Search icons',exact:true}).fill('brain circuit');
  await icons.getByRole('button',{name:'brain circuit',exact:true}).click();
  await until(async () => (await model())?.icon === 'brain-circuit','The icon saves');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),'Choose icon…','Focus returns to the icon button');
  const iconOf = locator => locator.locator('img.field-icon').getAttribute('src');
  assert.equal(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth),true,'No horizontal overflow');
  // An already open Actions pane picks up the field as soon as its definition saves.
  await page.getByRole('tab',{name:'Actions',exact:true}).click();
  const actions = page.locator('#settings-pane-actions'), previewRow = actions.locator('.layout-preview[data-state="active"]');
  const engineStyle = actions.getByRole('combobox',{name:'Engine field style'});
  const engineShown = actions.getByRole('checkbox',{name:'Show Engine in row',exact:true}); assert.equal(await engineShown.isChecked(),false);
  await page.getByRole('tab',{name:'Fields',exact:true}).click();
  await dialog.getByRole('checkbox',{name:'Show in task list',exact:true}).check();
  await dialog.getByRole('checkbox',{name:'Show icon',exact:true}).check();
  await until(async () => (await model())?.taskListIcon === true,'Task list settings save');
  await page.screenshot({path:join(root,'fields-custom-760.png')});
  await page.getByRole('tab',{name:'Actions',exact:true}).click();
  const rowEngine = previewRow.getByRole('button',{name:'Reorder Engine in row'});
  await rowEngine.waitFor(); assert.ok(await engineShown.isChecked());
  await until(async () => (await engineStyle.inputValue()) === 'both','Actions inherits Show icon');
  // Actions hides it in one state. The switch in Fields then turns it off, and on again, in every state.
  const listed = dialog.getByRole('checkbox',{name:'Show in task list',exact:true}), perState = async () => { const { taskActions } = JSON.parse(await readFile(join(env.XDG_DATA_HOME,'pinote/electron/state.json'),'utf8')); return ['active','assigned','in_progress','marked'].map(state => taskActions[state].shown?.['field:Engine']); };
  await actions.getByRole('tab',{name:'In progress',exact:true}).click(); await engineShown.uncheck(); await settingsSaved(page,'Actions');
  assert.deepEqual(await perState(),[undefined,undefined,false,undefined]);
  for (const on of [false,true]) {
    await page.getByRole('tab',{name:'Fields',exact:true}).click(); assert.equal(await listed.isChecked(),!on); await listed.setChecked(on);
    await until(async () => !!(await model())?.taskList === on && !(await perState()).some(shown => shown !== undefined),'Every state follows the field');
    await page.getByRole('tab',{name:'Actions',exact:true}).click(); assert.equal(await engineShown.isChecked(),on);
  }
  await actions.getByRole('tab',{name:'All states',exact:true}).click();
  await page.keyboard.press('Escape'); await page.getByRole('dialog',{name:'Settings',exact:true}).waitFor({state:'detached'});
  await page.locator('#draft').click(); await page.keyboard.type('Engine task'); await page.keyboard.press('Enter');
  const row = page.locator('.task-row',{hasText:'Engine task'});
  await row.waitFor();
  const chosen = Number(await row.getAttribute('data-id')), chosenNotes = () => note('agent','get',String(chosen)).agent_notes;
  note('agent','update',String(chosen),'--expected-updated-at',note('agent','get',String(chosen)).updated_at,'--set-json',JSON.stringify({ Engine:'opus:high' }));
  const chip = row.locator('.task-field.small');
  await chip.waitFor();
  assert.equal(await chip.textContent(),'opus:high');
  assert.match(await iconOf(chip),/icons\/lucide-brain-circuit\.svg$/);
  assert.equal(await page.locator('.task-field').count(),1,'Empty values are omitted');
  await selectTaskAction(page, chosen, 'Edit text…');
  const engineEditor = page.getByRole('dialog',{name:`Task ${chosen}`,exact:true}), value = engineEditor.getByRole('textbox',{name:'Agent field Engine',exact:true});
  assert.equal(await value.inputValue(),'opus:high');
  await value.fill('haiku:off');
  await until(() => chosenNotes().Engine === 'haiku:off','An edited value saves');
  await page.keyboard.press('Escape'); await engineEditor.waitFor({state:'detached'});
  // Bulk changes are explicit even with autosave.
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
  const bulk = page.getByRole('dialog',{name:'Edit 2 tasks'}), engine = bulk.getByRole('textbox',{name:'Agent field Engine'});
  assert.equal(await engine.getAttribute('placeholder'),'Mixed values');
  await engine.fill('opus:high');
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
  assert.equal(await value.inputValue(),'gone');
  await value.fill('');
  await until(() => !Object.hasOwn(chosenNotes(),'Engine'),'Clearing removes the value');
  await page.keyboard.press('Escape'); await engineEditor.waitFor({state:'detached'});
  // Place the field before the title and show only icons, independently for this state.
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  await page.getByRole('tab',{name:'Actions',exact:true}).click(); await page.getByRole('tab',{name:'Not started',exact:true}).click();
  await engineStyle.selectOption({label:'Text only'});
  assert.equal(await rowEngine.locator('img').count(),0);
  await engineStyle.selectOption({label:'Icon only'});
  await actions.getByRole('combobox',{name:'Tag style',exact:true}).selectOption({label:'Icon only'});
  await rowEngine.dragTo(previewRow.locator('[data-row-element="task-tag"]'),{targetPosition:{x:2,y:10}});
  await rowEngine.press('ArrowRight'); await rowEngine.press('ArrowRight');
  assert.deepEqual(await previewRow.locator('[data-row-element]').evaluateAll(nodes=>nodes.map(n=>n.dataset.rowElement)),
    ['start','task-tag','progress','field:Engine','task-text','slash','origin','more-lines','preview','pin','judge','actions']);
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
  await actions.getByRole('checkbox',{name:'Show Delete in selection toolbar'}).check();
  await actions.getByRole('checkbox',{name:'Show Send to Phone in selection toolbar'}).uncheck();
  await actions.getByRole('button',{name:'Reorder Complete',exact:true}).press('ArrowUp');
  await settingsSaved(page,'Actions');
  // Two long list values share the original field budget, even when placed before the title.
  const changed = await saved();
  changed.footer.fields.find(field => field.name === 'Links').taskList = true;
  changed.footer.fields.push({name:'Files',type:'list',taskList:true});
  note('agent','update',String(firstId),'--expected-updated-at',note('agent','get',String(firstId)).updated_at,'--set-json',JSON.stringify({ Files:pulls }));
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
  const fieldIcon = styled.locator('.badge + [data-row-element="progress"] + .task-field:has(+ .task-title)');
  await fieldIcon.waitFor();
  assert.equal(await fieldIcon.textContent(),'');
  assert.match(await iconOf(fieldIcon),/icons\/lucide-brain-circuit\.svg$/);
  assert.equal(await fieldIcon.getAttribute('title'),'Engine: opus:high','An icon keeps a tooltip');
  assert.equal(await styled.locator('.badge').textContent(),'');
  assert.equal(await styled.getByRole('button',{name:'Change tag: Pinote',exact:true}).getAttribute('title'),'Change tag: Pinote');
  assert.equal(await row.locator('.task-field').count(),0,'An unset field shows no icon');
  await page.screenshot({path:join(root,'icon-only-row.png')});
  const first = note('agent','get',String(firstId));
  note('agent','update',String(firstId),'--expected-updated-at',first.updated_at,'--set-json',JSON.stringify({ Links:['a'] }));
  await lists.getByText('a',{exact:true}).waitFor();
  assert.ok(await lists.evaluate(content => content.querySelector('[data-row-element="field:Files"]').clientWidth > content.clientWidth * .24),
    'The longer field uses space left by a short value');
  await row.locator('.task-title').click({modifiers:['Control']});
  await page.locator('.bulk-task',{hasText:other.text}).click();
  assert.deepEqual(await page.locator('.bulk-bar button').evaluateAll(nodes=>nodes.map(b=>b.title)),
    ['Link selected tasks','Complete selected tasks','Edit selected tasks','Delete selected tasks; started ones are marked as failed','Cancel selection']);
  await page.screenshot({path:join(root,'multi-select.png')});
  await page.getByRole('button',{name:'Delete selected tasks'}).click();
  const deletion = page.getByRole('dialog',{name:'Delete 2 selected tasks?'});
  await deletion.getByText(/^Started ones are marked as failed\./).waitFor();
  await page.screenshot({path:join(root,'multi-select-delete.png')});
  await deletion.getByText('Cancel',{exact:true}).click();
  await page.getByRole('button',{name:'Complete selected tasks'}).click();
  await page.getByRole('dialog',{name:'Complete 2 selected tasks?'}).getByText('Complete',{exact:true}).click();
  await row.waitFor({state:'detached'});
  assert.equal(otherTask().state,'done');
  assert.equal(note('agent','get',String(chosen)).state,'done');
  assert.equal(note('agent','get',String(firstId)).state,'active');

  // The PRs field counts the PRs that pass, from what a stand-in watcher reports.
  const beforePRs = await readFile(settingsFile,'utf8'), watcher = join(root,'pr-states.mjs'), states = join(root,'pr-states.json');
  const [passing, pending, failed, closed] = [11,12,13,14].map(number => `https://github.com/owner/repo/pull/${number}`);
  const report = values => writeFile(states,JSON.stringify(values));
  await report({[passing]:'passing',[pending]:'pending',[failed]:'failed',[closed]:'closed'});
  await writeFile(watcher,`#!${process.execPath}
import fs from 'node:fs';
const { value } = JSON.parse(fs.readFileSync(0,'utf8')), states = JSON.parse(fs.readFileSync(${JSON.stringify(states)},'utf8'));
console.log(JSON.stringify({items:(value??'').split('\\n').filter(url=>states[url]).map(url=>({url,...(states[url]==='draft'?{state:'pending',summary:'PR #12 is a draft'}:{state:states[url]})})),recheckAfterSeconds:10}));
`,{mode:0o700});
  const withPRs = JSON.parse(beforePRs);
  withPRs.footer.fields.find(field => field.name === 'PRs').taskList = true;
  withPRs.fieldWatchers = [{path:watcher,enabled:true,fields:['PRs']}];
  const { database } = bridgeCaller(env.PINOTE_BRIDGE_COMMAND,[],env)('handshake',{}), turn = name => page.locator('.task-row',{hasText:name}).locator('.run-state').textContent();
  const prTask = (text, urls) => { const made = note('add','--json','--',text); note('agent','update',String(made.id),'--expected-updated-at',made.updated_at,'--set-json',JSON.stringify({PRs:urls})); execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','start',String(made.id)],{env});
    LocalStore.recordRun(database,{id:`run-${made.id}`,task:made.id,file:join(root,`run-${made.id}.jsonl`),started:Date.now()-5*60_000,finished:Date.now(),usd:null}); return page.locator(`.task-row[data-id="${made.id}"] .pr-status`); };
  const waiting = prTask('Pending PR',[passing,pending,closed]), broken = prTask('Failed PR',[pending,failed]);
  await writeFile(settingsFile,JSON.stringify(withPRs));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const colored = async (chip, color, text) => { await chip.and(page.locator(`[data-color="${color}"]`)).waitFor({timeout:30000}); assert.equal(await chip.textContent(),text); };
  await colored(waiting,'warning','1/2'); await colored(broken,'error','0/2');
  // A stopped agent waits for the checks, not for you, unless another one failed.
  assert.equal(await turn('Pending PR'),'CI running'); assert.match(await turn('Failed PR'),/^Your turn · /);
  assert.equal(await waiting.getAttribute('title'),'PRs: 1 of 2 passing or merged\nrepo#11 Passing\nrepo#12 Pending\nrepo#14 Closed, not counted');
  await page.screenshot({path:join(root,'pr-status.png')});
  await report({[passing]:'passing',[pending]:'passing',[failed]:'failed',[closed]:'closed'});
  await colored(waiting,'success','2/2'); await broken.filter({hasText:'1/2'}).waitFor({timeout:30000}); await colored(broken,'error','1/2');
  assert.match(await turn('Pending PR'),/^Your turn · /);
  await report({[passing]:'passing',[pending]:'draft',[closed]:'closed'});
  await colored(waiting,'warning','1/2'); assert.match(await turn('Pending PR'),/^Your turn · /,'A draft is not running checks');
  await writeFile(settingsFile,beforePRs); await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await waiting.waitFor({state:'detached'});

  // F21: the task stays unchanged while each external setting invalidates its expanded preview.
  await resize(760);
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  await page.locator('#settings-tab-editor').click();
  await page.getByLabel('When to show Later',{exact:true}).selectOption('always');
  await settingsSaved(page,'Editor');
  await page.keyboard.press('Escape');
  const sample = note('add','--json','--',`Refresh preview\n\n**Formatted**\n\n${'Long paragraph.\n\n'.repeat(40)}`);
  note('agent','update',String(sample.id),'--expected-updated-at',sample.updated_at,'--set-json',JSON.stringify({Notes:'External field'}));
  // The app may show the task before its field is added. Moving that version would be refused.
  await page.locator(`.task-row[data-id="${sample.id}"]`).getByRole('button',{name:/^Unread agent update/}).waitFor();
  const config = join(env.XDG_CONFIG_HOME,'pinote','config.toml');
  await mkdir(join(env.XDG_CONFIG_HOME,'pinote'),{recursive:true});
  const definitions = await saved(), asList = structuredClone(definitions);
  asList.footer.fields.find(field => field.name === 'Notes').type = 'list';
  const refocus = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const auxList = page.locator('.aux-list');
  const article = auxList.getByRole('article').filter({hasText:'Refresh preview'});
  const checkRefresh = async view => {
    const body = article.locator('.preview'), formatted = body.locator('strong:text-is("Formatted")');
    const field = body.locator('.agent p',{hasText:'External field'}), chip = body.locator('.field-chips li',{hasText:'External field'});
    await formatted.waitFor(); await field.waitFor();
    await auxList.evaluate(node => { node.scrollTop = 80; });
    const checkScroll = async () => assert.equal(await auxList.evaluate(node => node.scrollTop),80,`${view} keeps its scroll position`);
    await checkScroll();
    await writeFile(settingsFile,JSON.stringify(asList)); await refocus();
    await chip.waitFor(); await field.waitFor({state:'detached'});
    assert.ok(await formatted.isVisible(),`${view} stays expanded with Markdown`);
    await checkScroll();
    await writeFile(config,'[gui]\nmarkdown_preview = false\n'); await refocus();
    await body.locator('pre.literal').filter({hasText:'**Formatted**'}).waitFor();
    await chip.waitFor();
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
  await page.getByRole('button',{name:'Remind Fri 2 Jan 2099 12:00',exact:true}).click();
  await article.waitFor({state:'detached'});
  await page.getByRole('radio',{name:'Scheduled',exact:true}).check();
  // Later retains the expanded task across its two tabs.
  await checkRefresh('Scheduled');
  await article.getByRole('button',{name:'Release reminder now'}).click();
  // An invalid footer leaves the other Pi settings editable.
  await article.waitFor({state:'detached'}); await page.keyboard.press('Escape'); await page.locator('#popups .overlay').waitFor({state:'detached'});
  await writeFile(settingsFile,JSON.stringify({footer:{maxFields:65}}));
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.locator('#settings-tab-kitty').click();
  const piPane = page.locator('#settings-pane-kitty'); await piPane.getByText(/^Could not load the footer layout: /).waitFor();
  const oneTask = piPane.getByRole('checkbox',{name:'One task per tab',exact:true});
  await piSection(page,'Sessions'); const tabbed = await oneTask.isChecked(); assert.equal(await oneTask.isEnabled(),true);
  // Also when that file changed elsewhere: the readable part is reloaded alone.
  await writeFile(settingsFile,JSON.stringify({handoffPrompt:'Again',footer:{maxFields:65}})); await oneTask.setChecked(!tabbed);
  await piPane.getByRole('button',{name:'Reload and keep my edit',exact:true}).click();
  await until(async()=>(await saved()).kittyOneTaskPerTab===!tabbed,'The kept edit is saved beside an invalid footer');
  assert.equal((await saved()).handoffPrompt,'Again');
  await piSection(page,'Footer layout');
  assert.equal(await piPane.getByRole('spinbutton',{name:'Max fields',exact:true}).isDisabled(),true);
  // A failed load is a problem, not an empty or loading list, and can be tried again.
  await page.keyboard.press('Escape'); await page.locator('#settings-pane-kitty').waitFor({state:'detached'});
  const backups = join(env.XDG_DATA_HOME,'unreadable'); await mkdir(backups);
  await app.evaluate(({dialog},folder)=>{ dialog.showOpenDialog = async () => ({canceled:false,filePaths:[folder]}); },backups);
  await writeFile(settingsFile,'{');
  await page.getByRole('button',{name:'Settings',exact:true}).click();
  for (const [id,failure,loaded,count] of [['fields',/^Could not load fields: /,'[data-field="Notes"]','Fields could not be loaded.'],['watchers',/^Could not load watchers: /,'[data-watcher]','Watchers could not be loaded.'],['kitty',/^Could not load Pi settings: /,'[role="tabpanel"]:not([hidden]) input:enabled']]) {
    await writeFile(settingsFile,'{'); await page.locator(`#settings-tab-${id}`).click();
    const pane = page.locator(`#settings-pane-${id}`), problem = pane.locator('.settings-footer p.problem').filter({hasText:failure}), again = pane.getByRole('button',{name:'Try again',exact:true});
    await problem.waitFor();
    if (count) await pane.locator('.warning').getByText(count,{exact:true}).waitFor();
    await page.screenshot({path:join(root,`failed-${id}.png`)});
    await again.click(); await page.waitForTimeout(300); assert.equal(await again.isVisible(),true,'Still failing'); assert.equal(await again.isEnabled(),true);
    await writeFile(settingsFile,JSON.stringify({ footer:{ fields:[{name:'Notes'}] } }));
    await again.click(); await pane.locator(loaded).first().waitFor(); await again.waitFor({state:'hidden'}); assert.equal(await pane.locator('.settings-footer p.problem').count(),0);
    assert.equal(await page.evaluate(()=>document.activeElement.id),`settings-tab-${id}`,'The focus stays on the page');
  }
  // Every wrong Pi value is outlined, and its section has a dot. Summaries without a model say so.
  const prefix = piPane.getByRole('textbox',{name:'Command prefix',exact:true}), width = piPane.getByRole('spinbutton',{name:'Title width',exact:true});
  await width.fill('2'); await piSection(page,'Autostart'); await prefix.fill('a');
  assert.deepEqual(await piPane.locator('.section-tabs .wrong').evaluateAll(tabs=>tabs.map(tab=>tab.title)),['Autostart, wrong value','Footer layout, wrong value']);
  assert.deepEqual(await piPane.locator('[aria-invalid="true"]').evaluateAll(inputs=>inputs.map(input=>getComputedStyle(input).borderTopColor)),['rgb(224, 112, 122)','rgb(224, 112, 122)']);
  await page.screenshot({path:join(root,'pi-wrong.png')});
  await piSection(page,'Agent tasks'); const notice = piPane.getByText('No summaries are made until you choose a summary model.',{exact:true}), summaries = piPane.getByRole('checkbox',{name:'Task summaries',exact:true});
  assert.equal(await notice.isVisible(),false); await summaries.check(); await notice.waitFor(); await page.screenshot({path:join(root,'pi-summaries.png')});
  await summaries.uncheck(); assert.equal(await notice.isVisible(),false);
  await piPane.getByRole('tab',{name:'Footer layout, wrong value',exact:true}).click(); await width.fill('44'); await piPane.getByRole('tab',{name:'Autostart, wrong value',exact:true}).click(); await prefix.fill('::'); await settingsSaved(page,'Kitty');
  assert.equal(await piPane.locator('.wrong, [aria-invalid="true"]').count(),0);
  // An unreadable backup folder has no count.
  await page.locator('#settings-tab-data').click(); const dataPane = page.locator('#settings-pane-data');
  await dataPane.getByText(/^0 backups/).waitFor(); await dataPane.getByRole('button',{name:'Choose backup folder',exact:true}).click();
  await dataPane.locator('.data-path').getByText(backups,{exact:true}).waitFor();
  const refresh = dataPane.getByRole('button',{name:'Refresh backup statistics',exact:true});
  await chmod(backups,0); await refresh.click(); await dataPane.locator('.warning').getByText('Backups could not be read.',{exact:true}).waitFor();
  assert.equal(await dataPane.getByText(/^0 backups/).count(),0); await page.screenshot({path:join(root,'backups-unreadable.png')});
  await chmod(backups,0o700); await refresh.click(); await dataPane.getByText(/^0 backups/).waitFor();
  // A read-only window: every footer says so, and Fields and Watchers cannot be edited.
  await writeFile(settingsFile,JSON.stringify({ footer:{ fields:[{name:'Notes'}] } }));
  assert.ok(await closeApp(app)); await writeFile(join(env.XDG_DATA_HOME,'pinote/electron/state.json'),'{');
  app = await launchApp({ env });
  const locked = await app.firstWindow(); locked.on('pageerror',e=>errors.push(String(e)));
  await locked.getByRole('button',{name:'Settings',exact:true}).click();
  for (const id of ['tags','templates','fields','actions','editor','window','data','kitty','watchers','phone']) {
    await locked.locator(`#settings-tab-${id}`).click();
    await locked.locator(`#settings-pane-${id} .settings-footer p`).getByText(/^Read-only: changes cannot be saved\./).waitFor();
    if (id !== 'fields' && id !== 'watchers') continue;
    const editor = locked.locator(`#settings-pane-${id} .watcher-editor`);
    await editor.locator('input').first().waitFor();
    assert.equal(await editor.locator(':is(input,select,textarea,button):enabled').count(),0,`${id} is locked`);
    await locked.screenshot({path:join(root,`readonly-${id}.png`)});
  }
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
