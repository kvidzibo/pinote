import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { LiveStore } from '../../pi/extension/live-store.ts';
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { saveFailure } from './diagnostics.mjs';
import { launchApp, skipUndo } from './launch.mjs';
import { seenSettings } from './seen-settings.mjs';
import { closeApp } from './close-app.mjs';
import { bridgeCaller } from './bridge-call.mjs';
import { setAutosave, settingsSaved } from './autosave.mjs';
import { selectTaskAction } from './task-actions.mjs';
import { defaultToolbar } from '../src/protocol.ts';

const sourceValue = locator => locator.evaluate(node => node.querySelector('.cm-placeholder') ? '' : Array.from(node.querySelectorAll('.cm-line'), line => { const copy = line.cloneNode(true); copy.querySelector(".argument-hint")?.remove(); return copy.textContent; }).join('\n'));

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const handoffOnly = process.argv.includes('--handoff-only');
// Each part checks one area, in an application of its own.
const PARTS = ['rows', 'settings', 'queue', 'tasks', 'editor', 'tags', 'recovery'];
const part = process.argv.find(arg => arg.startsWith('--part='))?.slice('--part='.length);
assert.ok(handoffOnly ? part === undefined : PARTS.includes(part), `Use --part=${PARTS.join('|')} or --handoff-only`);
const runs = (...parts) => parts.includes(part);
const root = await mkdtemp(join(tmpdir(), 'pinote-electron-e2e-'));
const backend = process.env.PINOTE_BRIDGE_COMMAND || resolve('../backend/bin/pinote-electron-backend');
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: backend, HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'), XDG_RUNTIME_DIR: join(root,'runtime'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_LISTEN_ON','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE','PI_SESSION_ID']) delete env[name];
// The desktop's watcher scheduler must use this checkout's CLI and temporary data.
env.PINOTE_NOTE_COMMAND=resolve('../backend/bin/note');
env.PI_CODING_AGENT_DIR=join(root,'pi-agent');
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR']) await mkdir(env[name], {recursive:true,mode:0o700});
const reviewPR = 'https://github.com/example/pinote/pull/350';
const forgejoPR = 'https://forgejo.example/Owner/Repo/pulls/43';
// These parts use shared Pi settings.
if (runs('rows','settings','queue','editor')) {
  // Local stand-ins for both providers, without credentials or network access.
  const fieldWatchers = [];
  await mkdir(env.PI_CODING_AGENT_DIR,{recursive:true});
  for (const [name,item] of [['github',{url:reviewPR,state:'pending',diff:{additions:128,deletions:43}}],['forgejo',{url:forgejoPR,state:'passing'}]]) {
    const path = join(root,name+'-pr.mjs');
    await writeFile(path,`#!${process.execPath}
import fs from 'node:fs';
fs.readFileSync(0);
const item = ${JSON.stringify(item)};
if (fs.existsSync(${JSON.stringify(join(root,'merged'))})) item.state = 'merged';
console.log(JSON.stringify({items:[item],recheckAfterSeconds:item.state==='merged'?null:10}));
`,{mode:0o700});
    fieldWatchers.push({path,enabled:true,fields:['PRs']});
  }
  await writeFile(join(env.PI_CODING_AGENT_DIR,'pi-note.json'),JSON.stringify({fieldWatchers}));
}
// A saved filter and tag selector stay as they are; the layout and queue checks rely on this one.
await mkdir(join(env.XDG_DATA_HOME,'pinote/electron'),{recursive:true,mode:0o700});
// Content fits can otherwise restore the startup width during a layout check.
if (runs('rows','settings','queue','editor','tags')) await writeFile(join(env.XDG_DATA_HOME,'pinote/electron/window.json'),JSON.stringify({width:420,height:360}));
await writeFile(join(env.XDG_DATA_HOME,'pinote/electron/state.json'),JSON.stringify({draft:'',seenSettings,filters:[''],read:{},edits:{},warning:'',toolbar:defaultToolbar(),
  // Saved by versions with a separate Light worker or automatic duplicate detection; must not make the state unreadable.
  lightModel:'example/light',clearedLaunch:{lightThinking:'low'},duplicateDetection:true,decisionModel:'example/decide',judgeFollowUps:true,judgeAcceptsTasks:true}));
const faultFile=join(root,'backend-fault');
const slowAddMarker=join(root,'slow-add-dispatched');
const completeMarker=join(root,'completion-committed');
const editMarker=join(root,'edit-committed');
const createTagMarker=join(root,'create-tag-committed');
const frontendBackend=join(root,'backend.mjs');
await writeFile(frontendBackend,`#!${process.execPath}\nimport {readFileSync,writeFileSync} from 'node:fs';import {spawnSync} from 'node:child_process';let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',s=>input+=s);process.stdin.on('end',()=>{const op=JSON.parse(input).operation;let fault='';try{fault=readFileSync(${JSON.stringify(faultFile)},'utf8');}catch{}if(fault==='slow-add'&&op==='add'){writeFileSync(${JSON.stringify(slowAddMarker)},'dispatched');setTimeout(()=>process.stdout.write(JSON.stringify({protocol:1,ok:false,error:{code:'unknown',message:'Injected delayed add failure'}})),1000);return;}if(fault==='slow-busy-edit'&&op==='edit'){writeFileSync(${JSON.stringify(editMarker)},JSON.parse(input).params.text);setTimeout(()=>process.stdout.write(JSON.stringify({protocol:1,ok:false,error:{code:'busy',message:'Injected delayed edit failure'}})),1500);return;}if((fault==='busy-tag'&&op==='tag')||(fault==='busy-create-tag'&&op==='create_tag')){process.stdout.write(JSON.stringify({protocol:1,ok:false,error:{code:'busy',message:'Injected edit failure'}}));return;}if(op==='snapshot'&&fault==='busy-snapshot-once'){writeFileSync(${JSON.stringify(faultFile)},'busy-snapshot-sent');process.stdout.write(JSON.stringify({protocol:1,ok:false,error:{code:'busy',message:'Injected brief contention'}}));return;}if(op==='snapshot'&&fault==='busy-snapshot-sent')writeFileSync(${JSON.stringify(faultFile)},'busy-snapshot-recovered');if(op===fault){process.stdout.write(JSON.stringify({protocol:1,ok:false,error:{code:op==='snapshot'?'busy':'unknown',message:'Injected rapid failure'}}));return;}const r=spawnSync(${JSON.stringify(backend)},[],{input,encoding:'utf8',env:process.env});const reply=()=>{process.stdout.write(r.stdout||'');process.stderr.write(r.stderr||'');process.exitCode=r.status??1;};if(fault==='slow-create-tag'&&op==='create_tag'){writeFileSync(${JSON.stringify(createTagMarker)},'committed');setTimeout(reply,1200);return;}if(fault==='slow-edit'&&op==='edit'){writeFileSync(${JSON.stringify(editMarker)},JSON.parse(input).params.text);setTimeout(reply,1200);return;}if(fault==='slow-complete'&&op==='transition'&&JSON.parse(input).params.action==='done'){writeFileSync(${JSON.stringify(completeMarker)},'committed');setTimeout(reply,1000);return;}reply();});`,{mode:0o700});
env.PINOTE_BRIDGE_COMMAND=frontendBackend;
const call = bridgeCaller(backend, [], env);
call('create_tag',{name:'Work',folder:null});
call('create_tag',{name:'Empty filter',folder:null});
const first = call('add',{ text:'Ship optional Electron frontend\n\nKeep **CLI** available. [Safe preview link](https://example.org/task393)\n\n<script>window.compromised=true</script>\n\n![no network](https://example.org/track.svg)',tag:null }).id;
const sessions = ['a1234567-89ab-4cde-8fab-0123456789ab', 'session_' + '0123456789abcdef'.repeat(15)];
const handoffFields = { Summary: 'Saved **summary**', Next: 'Run the focused checks', Risks: '<script>window.compromised=true</script>' };
const cli = args => {
  const result = spawnSync(env.PINOTE_NOTE_COMMAND, ['--no-notify', ...args], { env, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
// Keep agent rows visible under the No tag filter used by the layout and queue checks.
const untaggedAgentTask = (text, ...args) => {
  const task = cli(['agent','create','--text',text,'--tag=Work','--pi-session-id',sessions[0],...args]);
  return cli(['agent','tag',String(task.id),'--expected-updated-at',task.updated_at,'--clear']).id;
};
if (handoffOnly) {
  for (const session of sessions) {
    const task = call('snapshot', { view: 'active' }).notes.find(n => n.id === first);
    cli(['agent', 'start', String(first), '--expected-updated-at', task.updated_at, '--pi-session-id', session]);
  }
  const task = call('snapshot', { view: 'active' }).notes.find(n => n.id === first);
  cli(['agent', 'update', String(first), '--expected-updated-at', task.updated_at, '--set-json', JSON.stringify(handoffFields)]);
}
const progress = call('add',{text:'Check X11, CLI and Pi coexistence',tag:'Work'}).id;
let t = call('snapshot',{view:'active'}).notes.find(n => n.id === progress);
call('transition',{id:t.id,revision:t.updated_at,state:t.state,action:'start'});
call('add',{text:'Review drafts, reminders and archive',tag:null});
if (!handoffOnly) {
  // Filler rows through the backend's own store in this process: one bridge process per row took seconds.
  const { Store } = await import('../../backend/src/store.ts');
  const store = new Store(join(env.XDG_DATA_HOME, 'pinote/notes.db'));
  try { for(let index=0;index<100;index++) store.add(`Benchmark task ${index}`,{tag:'Work'}); } finally { store.close(); }
}
let wm, app;
const logs=[]; const pageErrors=[];
// Observe the real main-process menu without replacing native popup behavior.
const installNativeMenuProbe = async () => app.evaluate(({Menu, ipcMain}) => {
  const original = Menu.prototype.popup;
  globalThis.__e2eMenu = {serial:0, pending:false};
  Menu.prototype.popup = function(options) {
    const probe = globalThis.__e2eMenu;
    probe.menu = this; probe.options = {x:options.x,y:options.y};
    probe.serial++; probe.pending = true; probe.selected = null;
    for(const item of this.items) {
      const click=item.click;
      item.click=(...args)=>{probe.selected=item.id;return click?.apply(item,args);};
    }
    return original.call(this, {...options, callback:() => {
      probe.pending = false; options.callback?.();
    }});
  };
  const handler = ipcMain._invokeHandlers.get('popup-menu');
  if (typeof handler !== 'function') throw new Error('Missing popup-menu handler');
  ipcMain.removeHandler('popup-menu');
  ipcMain.handle('popup-menu', (event, request) => {
    globalThis.__e2eMenu.request = request;
    return handler(event, request);
  });
});
const menuState = () => app.evaluate(() => {
  const p = globalThis.__e2eMenu;
  return {serial:p.serial,pending:p.pending,request:p.request,options:p.options,
    selected:p.selected, items:p.menu?.items.map(i=>({id:i.id,enabled:i.enabled,type:i.type,hasIcon:!!i.icon && !i.icon.isEmpty()}))};
});
const waitMenu = async (predicate, message) => {
  for(let i=0;i<200;i++) { const state=await menuState(); if(predicate(state)) return state; await new Promise(r=>setTimeout(r,10)); }
  assert.fail(message);
};
const openNativeMenu = async opener => {
  const serial=(await menuState()).serial;
  await opener();
  return waitMenu(s=>s.serial>serial && s.pending,'Native Menu.popup must open');
};
const nativeKey = (...keys) => {
  const result=spawnSync('xdotool',['key','--clearmodifiers',...keys],{env,encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
};
const dismissNativeMenu = async () => {
  nativeKey('Escape');
  await waitMenu(s=>!s.pending,'Escape must dismiss the native menu');
};
// Settings sections are tabs of one page; a save keeps it open.
const settingsPage = page => page.getByRole('dialog',{name:'Settings',exact:true});
const openSettingsTab = async (page, id) => { await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.locator(`#settings-tab-${id}`).click(); await page.locator(`#settings-pane-${id}`).waitFor(); };
const resetActions = async (settings, name) => {
  await settings.getByRole('button',{name:`Restore default actions for ${name}…`,exact:true}).click();
  await settings.page().getByRole('dialog',{name:`Reset ${name}`,exact:true}).getByRole('button',{name:`Reset ${name}`,exact:true}).click();
};
const closeSettings = async (page, discard=false) => {
  await page.keyboard.press('Escape');
  if (discard) await page.getByRole('dialog',{name:'Discard changes?',exact:true}).getByRole('button',{name:'Discard changes',exact:true}).click();
  await settingsPage(page).waitFor({state:'detached'});
};
// Existing workflow tests select the captured native item, not a DOM imitation.
const selectNativeMenu = async (opener, id) => {
  await openNativeMenu(opener);
  await app.evaluate(({BrowserWindow}, id) => {
    const menu=globalThis.__e2eMenu.menu, item=menu.getMenuItemById(id);
    if(!item || !item.enabled) throw new Error(`Unavailable native menu item: ${id}`);
    item.click(item,BrowserWindow.getAllWindows()[0],{});
    menu.closePopup();
  }, id);
  await waitMenu(s=>!s.pending,'Selected native menu must close');
};

// Polls an asynchronous page check: page.waitForFunction tests its predicate synchronously, so a promise always passes.
// The search and its list are used from the keyboard. In a manager, Enter only focuses and typing in the list does nothing.
const searchListKeys = async (page, search, list, manager) => {
  const buttons = list.getByRole('button').or(list.locator('button[role="checkbox"]')), focused = async (node, message) => assert.ok(await node.evaluate(n=>n===document.activeElement),message);
  await search.fill(''); await search.press('ArrowDown'); await focused(buttons.first(),'Down enters the list');
  await page.keyboard.press('ArrowUp'); await focused(buttons.last(),'Up wraps to the last row');
  await page.keyboard.press('ArrowDown'); await focused(buttons.first(),'Down wraps to the first row');
  await search.press('ArrowUp'); await focused(manager ? search : buttons.last(),'Up from the search');
  await search.press('ArrowDown'); await page.keyboard.press('q');
  if (manager) {
    await page.keyboard.press('Backspace'); await focused(buttons.first(),'Typing stays in the list'); assert.equal(await search.inputValue(),'');
    const pressed = () => buttons.evaluateAll(nodes=>nodes.map(n=>n.getAttribute('aria-pressed'))), before = await pressed();
    await search.press('Enter'); await focused(buttons.first(),'Enter only focuses'); assert.deepEqual(await pressed(),before);
  } else {
    await focused(search,'Typing returns to the search'); assert.equal(await search.inputValue(),'q');
    // In one step: a background refresh between the two redraws the list for "qw", without the focused row.
    await search.fill(''); await search.press('ArrowDown'); await search.evaluate(node=>{
      node.value='qw'; document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Backspace',bubbles:true,cancelable:true}));
    });
    await focused(search,'Backspace returns to the search'); assert.equal(await search.inputValue(),'q');
  }
  if (manager) {
    await search.fill('no-such-row'); await buttons.first().waitFor({state:'detached'});
    for (const key of ['ArrowDown','Enter']) { await search.press(key); await focused(search,`${key} with an empty list`); }
  }
  await search.fill(''); await buttons.first().waitFor();
};
const untilInPage = async (page, check, arg, text) => {
  for(let i=0;i<200;i++) { if(await page.evaluate(check,arg)) return; await page.waitForTimeout(10); }
  assert.fail(text);
};

try {
  const socket = join(root,'i3.sock');
  const config = join(root,'i3.conf');
  // i3 floats utility windows automatically. Start borderless: removing decorations
  // after placement can shift a restored window by the border and title-bar sizes.
  await writeFile(config,`font pango:monospace 9\nipc-socket ${socket}\ndefault_floating_border none\n`);
  wm = spawn('i3',['-a','-c',config],{env,stdio:'ignore'});
  for(let i=0;i<100;i++) { if(spawnSync('i3-msg',['-s',socket,'-t','get_tree'],{env,stdio:'ignore'}).status===0) break; await new Promise(r=>setTimeout(r,30)); }
  env.I3SOCK = socket;
  app = await launchApp({ env });
  app.process().stderr.on('data',b=>logs.push(b.toString()));
  const page = await app.firstWindow();
  page.on('pageerror',e=>pageErrors.push(String(e)));
  page.on('console',m=>{if(m.type()==='error') logs.push(m.text());});
  const outgoing=[]; page.on('request',req=>{if(/^https?:/.test(req.url()))outgoing.push(req.url());});
  const openPreview = async opener => {
    await opener();
    const preview = page.getByRole('dialog',{name:/^Task \d+$/});
    await preview.waitFor();
    return preview;
  };
  const dismissPreview = async preview => {
    await page.keyboard.press('Escape');
    await preview.waitFor({state:'detached'});
    assert.equal(page.isClosed(), false, 'Escape closes only the preview');
  };
  const checkAgentQueue = async () => {
    const resize = async width => {
      await app.evaluate(({BrowserWindow}, w) => BrowserWindow.getAllWindows()[0].setSize(w,360), width);
      await page.waitForFunction(w => innerWidth === w && innerHeight === 360, width);
    };
    const draft = page.locator('#draft[aria-readonly="false"]');
    await draft.waitFor();
    await openSettingsTab(page,'actions');
    const pane = page.locator('#settings-pane-actions');
    await pane.getByRole('tab',{name:'Not started',exact:true}).click();
    // Row-only Start and Complete must not move managed actions out of the menu.
    const startMenu = pane.getByRole('checkbox',{name:'Show Start in menu',exact:true});
    const doneMenu = pane.getByRole('checkbox',{name:'Show Complete in menu',exact:true});
    const doneRow = pane.getByRole('checkbox',{name:'Show Complete in row',exact:true});
    await startMenu.uncheck();
    await doneRow.check();
    await doneMenu.uncheck();
    await pane.getByRole('button',{name:'Apply to all states…',exact:true}).click();
    await page.getByRole('dialog',{name:'Apply to all states',exact:true}).getByRole('button',{name:'Apply to all states',exact:true}).click();
    await pane.getByRole('tab',{name:'Not started',exact:true}).click();
    await startMenu.check();
    await doneRow.uncheck();
    await doneMenu.check();
    await pane.getByRole('tab',{name:'Assigned to manager',exact:true}).click();
    await pane.getByRole('button',{name:'Reorder Status in row'}).press('ArrowLeft'); // Past the title.
    await pane.getByRole('checkbox',{name:'Show Copy note in row'}).check();
    await pane.getByRole('checkbox',{name:'Show Edit text… in menu'}).uncheck();
    await pane.getByRole('tab',{name:'In progress',exact:true}).click();
    await pane.getByRole('checkbox',{name:'Show Reset progress in menu'}).check();
    await doneMenu.check();
    await pane.getByRole('checkbox',{name:'Show Edit text… in row'}).check();
    await page.keyboard.press('Control+s'); await settingsSaved(page,'Actions'); await closeSettings(page);
    await resize(360);
    const row = id => page.locator(`.task-row[data-id="${id}"]`);
    const checkBadge = async (id, status, icon, why) => {
      const badge = row(id).locator('button.agent-status');
      if (why) {
        const title = await badge.getAttribute('title'); assert.ok(new RegExp(`^${status}( for \\S+)?: ${why}\n(.*\n)*Click: opens the task page$`).test(title),title);
        assert.equal(await badge.getAttribute('aria-label'),`Task ${id}: ${title.replaceAll('\n','. ')}`); assert.match(await badge.textContent(),new RegExp(`^${status}( · \\S+)?$`));
      } else {
        assert.equal(await badge.getAttribute('aria-label'),`${status}: task ${id}`); assert.equal(await badge.getAttribute('title'),`${status}: task ${id}`); assert.equal(await badge.textContent(),'');
      }
      assert.equal(await badge.getAttribute('aria-haspopup'),'dialog');
      // Look up and measure in one step: a refresh can replace the row in between, and a detached badge has no styles.
      const mask = await page.evaluate(id => {
        const style = getComputedStyle(document.querySelector(`.task-row[data-id="${id}"] button.agent-status`),'::before');
        return style.display !== 'none' && style.maskImage;
      },id);
      assert.ok(mask && mask.includes(`/lucide-${icon}.svg`),mask);
    };
    const task = id => call('snapshot',{view:'active'}).notes.find(n => n.id === id);
    const worker = (id, action, message) => cli(['agent',action,String(id),'--expected-updated-at',task(id).updated_at,...(message ? ['--message',message] : [])]);
    const create = async text => {
      await draft.fill(text);
      await draft.press('Enter');
      const created = page.locator('.task-row').filter({has:page.getByText(text,{exact:true})});
      return Number(await created.getAttribute('data-id'));
    };
    const filter = async value => {
      await page.locator('#toolbar button').filter({has:page.locator('img[src*="view-filter-symbolic"]')}).click();
      await page.locator('#agent-filter').selectOption(value);
      await page.keyboard.press('Escape');
      await page.locator('#agent-filter').waitFor({state:'hidden'});
    };

    // Assignment applies to one submission; creation by an agent is independent of assignment.
    await draft.waitFor();
    await page.locator('#assign-agent').click();
    const review = await create('Review the patch for jumping to the last line when typing');
    const follow = await create('Check the build');
    assert.equal(task(review).agent_status,'assigned');
    assert.equal(task(review).agent_origin,null);
    assert.equal(task(follow).agent_status,null);
    await checkBadge(review,'Waiting','clock','it waits for the Manager');
    const copy = id => row(id).locator('[data-row-element="copy"]');
    const checkManagerRow = async id => {
      assert.ok(await row(id).locator('.agent-status + .task-title').isVisible());
      assert.equal(await copy(id).count(),1);
      assert.equal(await row(id).locator('[data-row-element="edit"], [data-row-element="start"], [data-row-element="done"]').count(),0);
    };
    const checkManagerMenu = async (id, canReset) => {
      await row(id).locator('[data-row-element="actions"]').click();
      const bar = row(id).locator('.task-actions');
      await bar.waitFor();
      assert.equal(await bar.getByRole('button',{name:'Edit text…'}).count(),0);
      assert.equal(await bar.getByRole('button',{name:'Reset to Assigned'}).isVisible(),canReset);
      const force = bar.getByRole('button',{name:'Force complete',exact:true});
      assert.ok(await force.isVisible());
      assert.ok(await force.isEnabled());
      assert.equal(await bar.getByRole('button',{name:'Complete',exact:true}).count(),0);
      await page.keyboard.press('Escape');
    };
    await checkManagerRow(review);
    await checkManagerMenu(review,false);
    assert.equal(await copy(follow).count(),0);
    assert.equal(await row(follow).locator('.agent-status').count(),0);
    await row(follow).locator('.task-title').click();
    const details = page.getByRole('dialog',{name:/^Task \d+$/});
    const back = details.getByRole('button',{name:'Back to tasks'});
    await page.getByRole('region',{name:'Task '+follow+' text and details',exact:true}).waitFor(); await page.keyboard.press('Escape'); await details.waitFor({state:'detached'});
    const suggested = untaggedAgentTask('Suggested follow-up','--related-task-id',String(review));
    await row(suggested).waitFor();
    const origin = task(suggested);
    assert.deepEqual([origin.agent_origin,origin.creator_session,origin.related_task_id,origin.agent_status],['agent',sessions[0],review,null]);
    await checkBadge(suggested,'Agent origin','bot');
    await openSettingsTab(page,'actions');
    await pane.getByRole('tab',{name:'Not started',exact:true}).click();
    const shownRow = pane.locator('.layout-preview[data-state]:not([inert])');
    const showOrigin = pane.getByRole('checkbox',{name:'Show Agent origin in row'});
    assert.ok(await showOrigin.isChecked());
    await showOrigin.uncheck();
    assert.equal(await shownRow.locator('.agent-status').count(),0);
    await pane.getByRole('tab',{name:'In progress',exact:true}).click();
    assert.ok(await showOrigin.isChecked());
    await showOrigin.uncheck();
    assert.equal(await shownRow.locator('.agent-status:not(.task-status)').count(),0);
    await pane.getByRole('tab',{name:'Marked for deletion',exact:true}).click();
    await showOrigin.uncheck();
    await pane.getByRole('button',{name:'Reorder Status in row'}).press('ArrowLeft'); // Past the title.
    assert.ok(await shownRow.locator('.task-status + .task-title').isVisible());
    await page.keyboard.press('Control+s'); await settingsSaved(page,'Actions'); await closeSettings(page);
    assert.equal(await row(suggested).locator('.agent-status').count(),0);
    await row(suggested).locator('.task-title').click({modifiers:['Control']});
    await row(suggested).locator('.bulk-task').waitFor();
    assert.equal(await row(suggested).locator('.agent-status').count(),0);
    await page.keyboard.press('Escape');
    await row(suggested).locator('.task-title').press('Enter');
    await details.getByText('Pi session: '+sessions[0]).waitFor();
    await details.getByText('Related task: #'+review,{exact:true}).waitFor();
    assert.ok(await page.getByRole('region',{name:'Task '+suggested+' text and details',exact:true}).evaluate(n=>n===document.activeElement),'The text is focused, so it scrolls and Enter edits it');
    await page.keyboard.press('Escape');
    assert.equal(await details.count(),0);
    assert.ok(await row(suggested).locator('.task-title').evaluate(n=>n===document.activeElement));
    await filter('unassigned');
    await row(suggested).waitFor();
    assert.equal(await row(review).count(),0);
    await selectTaskAction(page,suggested,'Assign to agent');
    await row(suggested).waitFor({state:'detached'});
    await filter('wait');
    await row(review).waitFor();
    await copy(suggested).waitFor();
    await checkBadge(suggested,'Waiting','clock','it waits for the Manager');
    await selectTaskAction(page,suggested,'Unassign');
    await row(suggested).waitFor({state:'detached'});
    const unassigned = task(suggested);
    assert.deepEqual([unassigned.agent_status,unassigned.creator_session],[null,sessions[0]]);
    await filter('all');
    await row(suggested).waitFor();
    assert.equal(await copy(suggested).count(),0);
    assert.equal(await row(suggested).locator('.agent-status').count(),0);
    await selectTaskAction(page,follow,'Assign to agent');
    await row(follow).locator('.agent-status').waitFor();

    // Status filtering must include matching pinned work but exclude unrelated in-progress rows.
    // Row positions are deliberately frozen until the pointer leaves the window.
    await page.mouse.move(-20,-20);
    worker(follow,'work');
    await page.locator(`#pinned .task-row[data-id="${follow}"]`).waitFor();
    await checkManagerRow(follow);
    await checkManagerMenu(follow,true);
    const prompt = id => page.getByRole('dialog',{name:`Mark task #${id} Done now?`,exact:true});
    const before = task(follow).updated_at;
    await selectTaskAction(page,follow,'Force complete');
    const warning = await prompt(follow).innerText();
    for (const text of ['Check the build','worker slot','cleanup','Pi stays open','still change files']) assert.ok(warning.includes(text));
    await page.keyboard.press('Escape');
    await prompt(follow).waitFor({state:'detached'});
    assert.equal(task(follow).updated_at,before);
    await filter('agent');
    await page.locator(`#ordinary .task-row[data-id="${review}"]`).waitFor();
    assert.deepEqual(await page.locator('#pinned .task-row').evaluateAll(rows => rows.map(r => Number(r.dataset.id))),[follow]);
    await checkBadge(follow,'Working','orbit','its agent works on it');
    await page.screenshot({path:join(root,'agent-queue.png')});
    await row(follow).locator('.task-title').click({modifiers:['Control']});
    const bulkStatus = row(follow).getByRole('img',{name:/^Task \d+: Working/});
    await bulkStatus.waitFor();
    assert.match(await bulkStatus.textContent(),/^Working · /);
    await page.keyboard.press('Escape');
    await filter('work');
    assert.equal(await row(review).count(),0);
    await row(follow).waitFor();
    worker(follow,'needs-input','Which build target?');
    await row(follow).waitFor({state:'detached'});
    await filter('turn');
    await checkBadge(follow,'Your turn','message-square','its agent needs your answer');
    await checkManagerRow(follow);
    await checkManagerMenu(follow,true);
    await selectTaskAction(page,follow,'Force complete');
    await prompt(follow).getByRole('button',{name:'Cancel',exact:true}).click();
    await row(follow).locator('.agent-status').click();
    await details.filter({hasText:'Which build target?'}).waitFor();
    await back.click();
    assert.ok(await row(follow).locator('.agent-status').evaluate(n=>n===document.activeElement));
    await page.keyboard.press('Enter');
    // The answer is written below the question, which stays readable; a background edit keeps the text and focus.
    const reply = details.getByRole('textbox',{name:'Your answer',exact:true}), send = details.getByRole('button',{name:'Send reply',exact:true});
    assert.ok(await reply.evaluate(n=>n===document.activeElement));
    assert.ok(await send.isDisabled());
    assert.ok((await reply.boundingBox()).y>(await details.getByText('Which build target?').boundingBox()).y);
    await page.keyboard.type('Lin');
    cli(['agent','update',String(follow),'--expected-updated-at',task(follow).updated_at,'--set-json',JSON.stringify({Next:'Build target pending'})]);
    await details.getByText('Build target pending').waitFor();
    assert.ok(await reply.evaluate(n=>n===document.activeElement));
    await page.screenshot({path:join(root,'agent-reply.png')});
    // Leaving keeps the unsent draft; Ctrl+Enter sends it.
    await page.keyboard.press('Escape'); await details.waitFor({state:'detached'});
    await row(follow).locator('.agent-status').click();
    assert.equal(await reply.inputValue(),'Lin');
    assert.equal(await details.locator('.controls button.primary').count(),1);
    // Another question keeps the text, but sends it only after an edit. The page stays while the filter hides the Working task.
    call('agent_action',{id:follow,revision:task(follow).updated_at,action:'reply',message:'Answered elsewhere'});
    await details.getByRole('button',{name:'Reset to Assigned',exact:true}).waitFor();
    assert.equal(await row(follow).count(),0); assert.ok(await reply.isHidden());
    worker(follow,'needs-input','Which distribution?');
    await details.getByText('Which distribution?').waitFor(); await details.getByText('The question changed since you began writing',{exact:false}).waitFor();
    assert.equal(await reply.inputValue(),'Lin'); assert.ok(await send.isDisabled());
    assert.ok(await reply.evaluate(n=>n===document.activeElement),'The returning answer box takes focus');
    await reply.press('Control+Enter'); assert.equal(task(follow).agent_status,'needs_input');
    await reply.press('End'); await page.keyboard.type('ux');
    await details.getByText('Ctrl+Enter sends',{exact:false}).waitFor(); await page.keyboard.press('Control+Enter');
    await details.waitFor({state:'detached'});
    await untilInPage(page,async id=>!(await window.pinote.loadState()).replies?.[id],follow,'A sent answer leaves no draft');
    assert.equal(task(follow).agent_feedback,'Linux');
    assert.equal(task(follow).agent_status,'working');

    // An ordinary task keeps its page too. With its row hidden, closing the page focuses the composer.
    await filter('unassigned');
    const plain = await create('Water the plants'), openPlain = row(plain).locator('[data-row-element="preview"]');
    // Opening an unread task redraws its row, which drops the focused button.
    cli(['agent','update',String(plain),'--expected-updated-at',task(plain).updated_at,'--set-json',JSON.stringify({Next:'Check the soil'})]);
    await row(plain).getByRole('button',{name:'Unread agent update — click to view.',exact:true}).waitFor();
    const reassign = action => call('agent_action',{id:plain,revision:task(plain).updated_at,action});
    await openPlain.click(); await details.getByText('Check the soil').waitFor();
    reassign('assign');
    await details.getByRole('button',{name:'Unassign',exact:true}).waitFor();
    assert.equal(await row(plain).count(),0);
    await back.click(); await details.waitFor({state:'detached'});
    assert.ok(await draft.evaluate(n=>n===document.activeElement));
    // Finishing a task from its page offers Undo even when the filter hides its row.
    await filter('wait');
    await openPlain.click();
    reassign('unassign');
    await details.getByRole('button',{name:'Assign to agent',exact:true}).waitFor();
    assert.equal(await row(plain).count(),0);
    await details.getByRole('button',{name:'Start',exact:true}).click();
    await details.getByRole('button',{name:'Complete',exact:true}).click();
    await details.waitFor({state:'detached'});
    assert.equal(task(plain),undefined);
    await row(plain).getByRole('button',{name:`Undo: restore task ${plain}`,exact:true}).click();
    await row(plain).waitFor({state:'detached'});
    // Undo restores the task, then starts it again. A refresh between the two writes already hides the row.
    for(let i=0;i<200 && task(plain).state!=='in_progress';i++) await page.waitForTimeout(10);
    assert.equal(task(plain).state,'in_progress');
    // Only a task that is gone closes its page by itself.
    await filter('unassigned');
    await openPlain.click(); await details.waitFor();
    call('transition',{id:plain,revision:task(plain).updated_at,state:'in_progress',action:'rm'});
    await details.waitFor({state:'detached'});
    assert.ok(await draft.evaluate(n=>n===document.activeElement));

    const database = call('handshake',{}).database;
    const { Store } = await import('../../backend/src/store.ts');
    const { LocalStore } = await import('../../pi/extension/local-store.ts');
    const store = new Store(database), inbox = LocalStore.open(database,true);
    const key = { launch_id: randomUUID(), worker_session: sessions[0] };
    const revision = task(review).updated_at;
    store.reserveDispatch(BigInt(review),revision,key.launch_id);
    store.close();
    inbox.reserve(key.launch_id,review,revision,'',true);
    assert.ok(inbox.bind(key,review,revision));
    cli(['agent','work',String(review),'--expected-updated-at',revision,'--pi-session-id',sessions[0],'--launch-id',key.launch_id]);
    const usage = {light:0,standard:0,cost:null,partial:true};
    inbox.recordUsage(key,{...usage,review:'none',rounds:0});
    const children = usd => LocalStore.recordChildren(database,review,'run',[1,2].map(child=>({child,usd,partial:true})));
    children(null);
    await filter('agent');
    await row(review).locator('.task-title').click();
    const metrics = details.locator('.review-metrics');
    await metrics.getByRole('img',{name:'Pi Child tasks: 2'}).waitFor();
    assert.ok(await metrics.locator('.review-round').isHidden(),'A metric without a value is left out');
    assert.ok(await metrics.locator('.task-total').isHidden());
    const chip = metrics.locator('.review-round + .task-total > span');
    const tip = metrics.locator('[role=tooltip]'), amounts = tip.locator('dd');
    assert.equal(await chip.textContent(), 'Task total —');
    assert.equal(await amounts.nth(3).textContent(), '—');
    const clock = metrics.locator('.run-time.live');
    const initialTime = await clock.textContent();
    children(0.1948);
    inbox.recordUsage(key,{...usage,review:'running',rounds:2});
    await metrics.getByRole('img',{name:'Review in progress · Round 2'}).waitFor();
    await clock.filter({hasNotText:initialTime}).waitFor();
    assert.equal(await amounts.nth(3).textContent(), '≥$0.389');
    assert.equal(await chip.textContent(), 'Task total ≥$0.389', 'a known Pi Child price is a lower bound');
    await back.click();
    inbox.recordUsage(key,{...usage,review:'clean',rounds:2});
    inbox.finish(key,'response','Verified',revision,1.25);
    inbox.close();
    const worktree = '/tmp/pinote-review';
    cli(['agent','update',String(review),'--expected-updated-at',task(review).updated_at,'--set-json',
      JSON.stringify({PRs:['- '+reviewPR,forgejoPR],Next:'Review the release branch',Worktrees:[worktree]})]);
    const reportTable = '| Contributor | Average present per turn | New across sessions |\n|---|---:|---:|\n' +
      '| Tool output | 11,150 (26.1%) | 108,517 (31.1%) |\n| Total | 42,666 | 348,432 |';
    const afterTable = 'Ran **tests** | tee log | build | all passed\n\n```\nA | B\n---|---\n1 | 2\n```';
    worker(review,'complete','Patch verified on Linux. **Results**\n\n'+reportTable+'\n'+afterTable+'\n\n'+reviewPR.replace('https://github.com','HTTPS://GitHub.com')+'\n'+
      forgejoPR.replace('https://forgejo.example','HTTPS://Forgejo.Example')+'\n\n- Nested\n\n  | A | B |\n  |---|---|\n  | 1 | 2 |\n  | 3 | 4 | extra cell |\n\n> | C | D |\n> |---|---|\n> 5 | 6 | quoted cell');
    await row(review).locator('.task-status[data-status=wait]').waitFor(); await checkBadge(review,'Waiting','clock','its agent has reported, and the report comes once its PRs are merged');
    await row(review).locator('.agent-status').click();
    // FieldAutomation backs off for 30s after a failed read. Allow one retry
    // plus the usual 15s for both providers to publish their initial results.
    await Promise.all([
      details.locator('aside li[data-color=warning]').getByText('Pending').waitFor({timeout:45000}),
      details.locator('aside li[data-color=success]').getByText('Passing').waitFor({timeout:45000}),
    ]);
    assert.equal(task(review).agent_report,null);
    assert.equal(await details.getByText('Patch verified on Linux.',{exact:false}).count(),0);
    assert.equal(await details.getByRole('button',{name:'Accept & mark Done'}).count(),0);
    await back.click();
    await writeFile(join(root,'merged'),''); // Read at the next check of the PRs, 10 seconds after the last one: meanwhile, another task.
    await filter('all');
    const accept = details.getByRole('button',{name:'Accept & mark Done',exact:true});
    // A sidecar settlement alone (no task edit) must refresh the open page.
    const workerStore = new Store(database), workerInbox = LocalStore.open(database, true);
    const checkWorkerEstimate = async () => {
      const id = workerStore.add('Check worker estimate', { assign: true }), rev = () => workerStore.get(id).updated_at;
      const target = row(Number(id));
      const children = (child, usd) => LocalStore.recordChildren(database, Number(id), 'estimate', [{ child, usd, partial: false }]);
      const checkCost = async total => {
        await chip.filter({ hasText: 'Task total ' + total }).waitFor({ state: total === '—' ? 'attached' : 'visible' });
        assert.equal(await amounts.last().textContent(), total);
        assert.doesNotMatch(await details.innerText(), /Estimated worker cost:/);
      };
      for (const manager of ['original', 'replacement']) {
        const key = { launch_id: randomUUID(), worker_session: randomUUID() };
        workerStore.reserveDispatch(id, rev(), key.launch_id, manager);
        workerInbox.reserve(key.launch_id, Number(id), rev(), manager, true);
        assert.ok(workerInbox.bind(key, Number(id), rev()));
        workerStore.agentAction(id, 'work', rev(), undefined, { launchId: key.launch_id, piSessionId: key.worker_session, boundManager: manager });
        const first = manager === 'original';
        if (first) {
          await target.locator('.task-status[data-status=work]').waitFor();
          await target.locator('.task-title').click();
        }
        await details.locator('.task-status[data-status=work]').waitFor();
        await checkCost(first ? '—' : '≥$1.000');
        const revision = rev();
        if (first) {
          children(1, 0.125);
          workerInbox.finish(key, 'response', 'Progress', rev(), 0.25);
          await checkCost('≥$0.375');
          workerInbox.recordManagerCost(Number(id), randomUUID(), 0.125);
          await back.hover();
          await details.getByRole('button',{name:'Edit text (Ctrl+E)',exact:true}).focus();
          await page.keyboard.press('Tab');
          await tip.waitFor();
          assert.ok(await chip.evaluate(n => document.activeElement === n && n.getAttribute('aria-describedby') === n.nextSibling.id));
          await checkCost('≈$0.500');
          assert.deepEqual(await amounts.allTextContents(), ['$0.125','—','$0.250','$0.125','≈$0.500']);
          await page.screenshot({path:join(root,'worker-review-progress.png')});
          assert.ok(workerInbox.beginWatcher(key));
          await checkCost('≥$0.250');
        } else {
          children(2, 0.25);
          workerInbox.recordManagerCost(Number(id), randomUUID(), 0.25);
        }
        workerInbox.finish(key, 'response', 'Finished', rev(), first ? 0.75 : 0.5);
        const total = first ? '≈$1.000' : '≈$2.000';
        await checkCost(total);
        assert.equal(rev(), revision);
        const summary = first ? 'Done. Estimated worker cost: $0.25 USD' : 'Done.';
        workerInbox.settle(key.launch_id, true, () => workerStore.agentAction(id, 'complete', rev(), summary + '\n\nPreview: Open it.', { manager }));
        await details.locator('.task-status[data-status=review]').waitFor();
        await checkCost(total);
        if (!first) {
          await resize(Math.min(997,await page.evaluate(()=>screen.width)));
          await chip.hover();
          await tip.waitFor();
          assert.deepEqual(await tip.locator('dt').allTextContents(), ['Manager','Earlier workers','Latest worker','Pi Child','Task total']);
          assert.deepEqual(await amounts.allTextContents(), ['$0.375','$0.750','$0.500','$0.375','≈$2.000']);
          await page.screenshot({path:join(root,'task-cost-all-runs.png')});
          await resize(420);
        }
        if (first) {
          await accept.waitFor();
          assert.ok(await tip.isVisible(), 'settling and report updates preserve focus');
          await page.keyboard.press('Escape');
          await tip.waitFor({state:'hidden'});
          assert.ok(await chip.evaluate(n => n === document.activeElement));
          await page.keyboard.press('Shift+Tab');
          await page.screenshot({path:join(root,'worker-review-complete.png')});
          await back.click();
          await target.locator('.task-title').click();
          await accept.waitFor();
          await checkCost(total);
          workerStore.agentAction(id, 'changes', rev(), 'Try again');
          await details.locator('.task-status[data-status=wait]').waitFor();
          await checkCost(total); // Queued changes still belong to the original worker.
          workerInbox.finish(key, 'exited');
          workerStore.executions(undefined, workerInbox);
          await amounts.nth(1).filter({hasText:'$0.750'}).waitFor({state:'attached'});
          await checkCost(total);
        }
      }
      await back.click();
      workerStore.agentAction(id, 'accept', rev());
      await target.waitFor({ state: 'detached' });
    };
    try {
      // Force complete from Review must not use acceptance Undo.
      const forced = workerStore.add('Keep the report',{assign:true}), id = Number(forced);
      const working = workerStore.agentAction(forced,'work',workerStore.get(forced).updated_at);
      workerStore.agentAction(forced,'complete',working.updated_at,'Ready to ship');
      await row(id).locator('.task-status[data-status=review]').waitFor();
      await selectTaskAction(page,id,'Force complete');
      await prompt(id).getByRole('button',{name:'Force complete',exact:true}).click();
      await row(id).getByRole('button',{name:`Undo: restore task ${id}`}).click();
      await page.locator(`.task-row.progress[data-id="${id}"]`).waitFor();
      const restored = task(id);
      assert.deepEqual([restored.agent_status,restored.agent_report],[null,'Ready to ship']);
      workerStore.transition(forced,'done');
      await row(id).waitFor({state:'detached'});
      workerStore.transition(forced,'restore');
      await row(id).waitFor();
      await selectTaskAction(page,id,'Assign to agent');
      const assign = page.getByRole('dialog',{name:'Assign to agent?'});
      await assign.getByText('Clear the agent report and feedback. Queue this task for an agent.',{exact:true}).waitFor();
      await assign.getByRole('button',{name:'Cancel'}).click();
      assert.equal(task(id).agent_report,'Ready to ship');
      workerStore.transition(forced,'done');
      await row(id).waitFor({state:'detached'});
      await checkWorkerEstimate();
    } finally { workerInbox.close(); workerStore.close(); }
    await filter('review');
    await row(review).waitFor({timeout:30000});
    await checkBadge(review,'Review','eye','its agent reports it as finished');
    await checkManagerRow(review);
    await checkManagerMenu(review,true);
    await selectTaskAction(page,review,'Force complete');
    assert.match(await prompt(review).innerText(),/without accepting the report/);
    await page.keyboard.press('Escape');
    await prompt(review).waitFor({state:'detached'});
    assert.equal(task(review).agent_status,'complete');
    await resize(420);
    const expand = async () => {
      await row(review).locator('.agent-status').waitFor();
      if (!await details.isVisible()) await row(review).locator('.agent-status').click();
      await details.filter({hasText:'Patch verified on Linux'}).waitFor();
    };
    await expand();
    await metrics.getByRole('img',{name:'Review clean · 2 rounds'}).waitFor();
    const duration = await metrics.locator('.run-time.final').textContent();
    assert.match(duration,/^\d+:\d\d:\d\d$/);
    assert.deepEqual(await metrics.locator(':scope > span:not([hidden])').allTextContents(),[duration,'2','×2']);
    assert.equal(await amounts.nth(3).textContent(), '≥$0.389');
    assert.equal(await draft.isVisible(),false);
    assert.equal(await row(review).isVisible(),false);
    const pr = details.locator(`aside li[data-pr="${reviewPR}"][data-color=accent]`);
    await pr.getByText('Merged').waitFor({timeout:15000});
    assert.equal(await pr.locator('a').getAttribute('href'),reviewPR);
    assert.equal(await pr.locator('a').textContent(),'#350 +128 −43');
    const table = details.locator('.report-body > .table-scroll table');
    assert.deepEqual(await table.locator('th').allTextContents(),['Contributor','Average present per turn','New across sessions']);
    assert.deepEqual(await table.locator('td').allTextContents(),['Tool output','11,150 (26.1%)','108,517 (31.1%)','Total','42,666','348,432']);
    const paragraphs = details.locator('.agent-review p');
    assert.ok((await paragraphs.first().textContent()).includes('Patch verified on Linux. Results'));
    assert.deepEqual(await details.locator('.report-body strong').allTextContents(),['Results','tests'],'The whole report is Markdown');
    assert.equal(await paragraphs.nth(1).textContent(),'Ran tests | tee log | build | all passed','A row that does not fit its table keeps its text');
    assert.equal((await details.locator('.report-body pre').first().textContent()).trim(),'A | B\n---|---\n1 | 2');
    assert.deepEqual(await details.locator('.report-body li td').allTextContents(),['1','2']);
    assert.match(await details.locator('.report-body li p').last().textContent(),/^\| 3 \| 4 \| extra cell \|$/,'An uneven row inside a list keeps its text');
    assert.equal(await details.locator('.report-body blockquote p').textContent(),'5 | 6 | quoted cell');
    const reportLinks = details.locator('.agent-review a');
    assert.deepEqual(await reportLinks.evaluateAll(links=>links.map(a=>[a.href,a.dataset.color])),[[reviewPR,'accent'],[forgejoPR,'accent']]);
    for (const [name,value] of [['Copy worktree path',worktree],['Copy Pi session',sessions[0]]]) {
      await details.getByRole('button',{name,exact:true}).click();
      assert.equal(await app.evaluate(({clipboard})=>clipboard.readText()),value);
    }
    await back.focus();
    await details.locator('.review-content').evaluate(n=>n.scrollTop=0);
    for (const width of [280,420,Math.min(1024,await page.evaluate(()=>screen.width))]) {
      await resize(width);
      assert.deepEqual(await details.boundingBox(),{x:0,y:0,width,height:360});
      assert.ok(await details.evaluate(n=>[n,...n.querySelectorAll('.controls,.review-content,aside,.review-report')].every(el=>el.scrollWidth<=el.clientWidth)));
      const sidebar = await details.locator('aside').boundingBox(), report = await details.locator('.review-report').boundingBox();
      assert.equal(sidebar.x > report.x,width>=720);
      const shown = await accept.boundingBox();
      assert.ok(shown.y > 0 && shown.y + shown.height <= 360,'Actions stay pinned');
      assert.ok(await details.locator('header').evaluate(h => h.scrollWidth <= h.clientWidth));
      const title = details.locator('header h2'), heading = await title.boundingBox();
      assert.ok((await metrics.boundingBox()).y >= heading.y + heading.height,'Metrics below the title');
      if (width >= 720) assert.ok(await title.evaluate(t => t.scrollWidth <= t.clientWidth),'Full title fits');
      if (width >= 420) assert.ok(await metrics.evaluate(m => m.offsetHeight < 40),'One row of metrics');
      await page.screenshot({path:join(root,`agent-complete-${width}.png`)});
      await chip.hover();
      await tip.waitFor();
      const card = await tip.locator(':scope > div').boundingBox(), trigger = await chip.boundingBox();
      assert.ok(card.x >= 0 && card.x + card.width <= width && card.y >= trigger.y + trigger.height && card.y + card.height <= 360);
      assert.ok(await tip.evaluate(n => n.firstChild.scrollWidth <= n.firstChild.clientWidth));
      await page.screenshot({path:join(root,`task-cost-${width}.png`)});
      await back.hover();
      await tip.waitFor({state:'hidden'});
    }
    const gui = join(env.XDG_CONFIG_HOME,'pinote','config.toml');
    await mkdir(join(env.XDG_CONFIG_HOME,'pinote'),{recursive:true});
    await writeFile(gui,'[gui]\nmarkdown_preview = false\n');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await table.waitFor({state:'detached'});
    assert.ok((await paragraphs.first().textContent()).includes(reportTable+'\n'+afterTable));
    await rm(gui);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await table.waitFor();
    // The task revision stays the same when a watcher is disabled. Never leave stale counts behind.
    const settingsPath = join(env.PI_CODING_AGENT_DIR,'pi-note.json');
    const config = await readFile(settingsPath,'utf8');
    await writeFile(settingsPath,JSON.stringify({...JSON.parse(config),fieldWatchers:[]}));
    await details.locator('aside li[data-color=muted]').first().waitFor();
    assert.deepEqual(await details.locator('aside .pr-diff').allTextContents(),['','']);
    assert.deepEqual(await reportLinks.evaluateAll(links=>links.map(a=>a.dataset.color)),['muted','muted']);
    // A text definition can still hold watched PRs. Its configured format distinguishes it from the list.
    await writeFile(settingsPath,JSON.stringify({...JSON.parse(config),footer:{fields:[{name:'PRs',type:'text',format:'PR <number>'}]}}));
    await resize(420);
    await back.click();
    await row(review).locator('.task-title').click();
    await pr.getByText('PR 350 +128 −43').waitFor({timeout:15000});
    assert.equal(await metrics.locator('.run-time.final').textContent(),duration);
    await details.locator('aside .agent').getByText('Review the release branch',{exact:true}).waitFor();
    await writeFile(settingsPath,config);
    assert.equal(await row(follow).count(),0);
    await accept.click();
    const undo = page.getByRole('button',{name:`Undo: restore task ${review}`,exact:true});
    await undo.waitFor();
    assert.equal(call('snapshot',{view:'archive'}).notes.find(n => n.id === review).state,'done');
    await undo.click();
    await expand();
    assert.equal(task(review).agent_status,'complete');
    await details.getByRole('button',{name:'Request changes',exact:true}).click();
    const changes = details.getByRole('textbox',{name:'Requested changes',exact:true}), sendChanges = details.getByRole('button',{name:'Send changes',exact:true});
    assert.ok(await changes.evaluate(n=>n===document.activeElement));
    assert.equal(await sendChanges.isDisabled(),true);
    await changes.fill('Also verify macOS');
    await details.getByRole('button',{name:'Cancel',exact:true}).click();
    assert.equal(await changes.count(),0);
    await details.getByRole('button',{name:'Accept & mark Done',exact:true}).waitFor();
    await details.getByRole('button',{name:'Request changes',exact:true}).click();
    assert.equal(await changes.inputValue(),'Also verify macOS');
    await sendChanges.click();
    await row(review).waitFor({state:'detached'});
    await filter('wait');
    await page.locator(`#ordinary .task-row[data-id="${review}"]`).waitFor();
    await copy(review).waitFor();
    assert.equal(task(review).agent_feedback,'Also verify macOS');
    await filter('all');
    await row(follow).locator('.agent-status').click();
    await details.getByRole('button',{name:'Unassign',exact:true}).click();
    await details.waitFor({state:'detached'});
    await row(follow).locator('[data-row-element="edit"]').waitFor();
    const manual = task(follow);
    assert.deepEqual([manual.state,manual.agent_status,manual.agent_feedback],['in_progress',null,null]);
    assert.equal(await copy(follow).count(),0);
    worker(review,'work');
    await row(review).locator('.task-status[data-status=work]').waitFor();
    await selectTaskAction(page,review,'Force complete');
    await prompt(review).getByRole('button',{name:'Force complete',exact:true}).click();
    await undo.waitFor(); await skipUndo(page);
    await row(review).waitFor({state:'detached'});
    assert.equal(task(review),undefined);
    assert.equal(call('snapshot',{view:'archive'}).notes.find(n=>n.id===review).state,'done');
  };
  await page.locator('.task-row').first().waitFor();
  if (handoffOnly) {
    const saved = call('snapshot', { view: 'active' }).notes.find(n => n.id === first);
    assert.deepEqual(saved.pi_sessions, sessions);
    assert.deepEqual(saved.agent_notes, handoffFields);
    const preview = await openPreview(() => page.locator(`[data-id="${first}"]`).getByRole('button', { name: 'Unread agent update — click to view.', exact: true }).click());
    assert.deepEqual(await preview.locator('.sessions pre').allTextContents(), sessions);
    assert.deepEqual(await preview.locator('.agent h4').allTextContents(), Object.keys(saved.agent_notes));
    await preview.locator('.agent strong').getByText('summary', { exact: true }).waitFor();
    assert.ok((await preview.locator('.agent').textContent()).includes(handoffFields.Risks));
    assert.equal(await page.evaluate(() => window.compromised), undefined);
    assert.equal(await preview.locator('.sessions a, .sessions strong, .sessions script').count(), 0);
    const wrapping = await preview.locator('.sessions pre').last().evaluate(node => ({
      fits: node.scrollWidth <= node.clientWidth + 1, height: node.getBoundingClientRect().height,
      lineHeight: parseFloat(getComputedStyle(node).lineHeight),
    }));
    assert.ok(wrapping.fits && wrapping.height > wrapping.lineHeight, 'Full long session ID must wrap without horizontal clipping');
    assert.deepEqual(outgoing, []);
    assert.deepEqual(pageErrors, []);
    const screenshot = join(root, 'handoff-preview.png');
    await page.screenshot({ path: screenshot });
    console.log(`Handoff preview screenshot: ${screenshot}`);
    await dismissPreview(preview);
  } else {
  await installNativeMenuProbe();
  await page.waitForTimeout(350);
  const tree = spawnSync('i3-msg',['-s',socket,'-t','get_tree'],{env,encoding:'utf8'}).stdout;
  await writeFile(join(root,'i3-tree.json'),tree);
  const geometry = await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getBounds());
  console.log('Window bounds', geometry);
  assert.ok(geometry.width <= 420 && geometry.height <= 400, 'Checklist must float compactly, not tile');
  assert.equal(await page.evaluate(()=>typeof window.require),'undefined');
  assert.ok(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences().sandbox));
  assert.equal(await page.locator('#pinned .task-row').count(),1);
  assert.equal(await page.locator('#ordinary .task-row').count(),2);
  assert.ok(await page.locator('img[src]').evaluateAll(images=>images.every(i=>i.complete&&i.naturalWidth>0)),'Bundled icons must load');
  await page.screenshot({path:join(root,'checklist.png')});
  assert.equal(await page.locator('#ordinary .badge').count(),0);
  assert.equal(await page.locator('#pinned .badge').getAttribute('aria-label'),'Change tag: Work: 1 in progress');
  assert.equal(await page.locator('#pinned .tag-progress').textContent(),'1');
  assert.equal(await page.locator('#toolbar .filter-active').textContent(),'3/103');
  await page.getByRole('button',{name:'New-task tag: No tag',exact:true}).click();
  assert.deepEqual(await page.locator('.tag-choice').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('aria-label'))),['Work: 101 tasks, 1 in progress','Empty filter: 0 tasks','No tag: 2 tasks']);
  await page.keyboard.press('Escape');
  if (runs('rows')) {
  // Waits for `count` observed idle refreshes (each one renders the rows, then rewrites the toolbar count),
  // so a check that polling keeps something spans real redraws, not an assumed sleep duration.
  const refreshes = async count => {
    await page.evaluate(()=>{
      window.__e2eRefreshes=0;
      window.__e2eRefreshObserver=new MutationObserver(()=>{window.__e2eRefreshes++;});
      window.__e2eRefreshObserver.observe(document.querySelector('#toolbar img[src*="view-filter-symbolic"]').closest('button').querySelector('span'),{childList:true});
    });
    await page.waitForFunction(count=>window.__e2eRefreshes>=count,count);
    await page.evaluate(()=>{window.__e2eRefreshObserver.disconnect();delete window.__e2eRefreshObserver;delete window.__e2eRefreshes;});
  };
  // task393: allocation and keyboard focus with the complete benchmark dataset.
  {
    const filter = page.locator('#toolbar button').filter({has:page.locator('img[src*="view-filter-symbolic"]')});
    const draft = page.locator('#draft');
    const resize = async (width, height) => {
      const target = await app.evaluate(({BrowserWindow, screen}, {width,height}) => {
        const win = BrowserWindow.getAllWindows()[0];
        const area = screen.getDisplayMatching(win.getBounds()).workArea;
        const size = {width,height:Math.min(height,area.height)};
        win.setBounds({x:area.x,y:area.y,...size});
        return size;
      }, {width,height});
      await page.waitForFunction(({width,height}) => innerWidth === width && innerHeight === height, target);
      await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))); // The toolbar fits itself a frame later.
    };
    await resize(580,620);
    await filter.click();
    await page.getByRole('button',{name:'Select all tags',exact:true}).click();
    const filters = page.getByRole('group',{name:'Tag filters',exact:true});
    const work = filters.getByRole('checkbox').filter({hasText:'Work'});
    assert.equal(await work.getAttribute('aria-checked'),'true');
    await work.focus();
    await page.keyboard.press('Space');
    assert.equal(await work.getAttribute('aria-checked'),'false');
    assert.ok(await work.evaluate(node=>node===document.activeElement),'Space redraw must retain the filter checkbox focus');
    await page.keyboard.press('Space');
    assert.equal(await work.getAttribute('aria-checked'),'true');
    assert.ok(await work.evaluate(node=>node===document.activeElement));
    const emptyFilter = filters.getByRole('checkbox').filter({hasText:'Empty filter'});
    await emptyFilter.focus();
    await page.keyboard.press('Space');
    assert.equal(await emptyFilter.count(),1,'A focused empty tag must not disappear on deselection');
    assert.equal(await emptyFilter.getAttribute('aria-checked'),'false');
    assert.ok(await emptyFilter.evaluate(node=>node===document.activeElement),'An empty saved tag must remain focused after deselection');
    await page.keyboard.press('Space');
    assert.equal(await emptyFilter.getAttribute('aria-checked'),'true');
    await page.keyboard.press('Escape');
    assert.ok(await filter.evaluate(node=>node===document.activeElement),'Escape must return focus to the toolbar opener');
    assert.equal(await page.locator('.task-row').count(),103);
    assert.equal(await page.locator('#ordinary .task-row').count(),102);
    assert.equal(await page.locator('#pinned .task-row').count(),1);
    assert.equal(await filter.textContent(),'103');

    // Each idle refresh writes the toolbar count, even when its value is unchanged.
    // Observe actual redraws instead of assuming two refreshes from a sleep duration.
    await filter.evaluate(node=>{
      window.__task393Refreshes=0;
      window.__task393FocusKept=true;
      window.__task393Observer=new MutationObserver(()=>{
        window.__task393Refreshes++;
        window.__task393FocusKept &&= document.activeElement===node;
      });
      window.__task393Observer.observe(node.querySelector('span'),{childList:true});
    });
    await page.waitForFunction(()=>window.__task393Refreshes>=2);
    assert.ok(await page.evaluate(()=>window.__task393FocusKept),'Toolbar focus must survive at least two observed refreshes');
    await page.evaluate(()=>{window.__task393Observer.disconnect();delete window.__task393Observer;delete window.__task393Refreshes;delete window.__task393FocusKept;});

    const layout = () => page.evaluate(()=>{
      const box=id=>{const r=document.getElementById(id).getBoundingClientRect();return {top:r.top,bottom:r.bottom,height:r.height,left:r.left,right:r.right};};
      const ordinary=document.getElementById('ordinary');
      return {ordinary:box('ordinary'),pinned:box('pinned'),composer:box('composer'),checklist:box('checklist'),toolbar:box('toolbar'),draft:box('draft'),scrollHeight:ordinary.scrollHeight,scrollTop:ordinary.scrollTop,width:innerWidth,height:innerHeight};
    });
    const assertAllocation = box => {
      assert.ok(box.ordinary.height>170,'Ordinary list must use available height, not the old 170px cap');
      assert.ok(Math.abs(box.ordinary.top-box.checklist.top)<=1);
      assert.ok(Math.abs(box.pinned.top-box.ordinary.bottom-4)<=1,'Pinned list must follow ordinary list without wasted space');
      assert.ok(Math.abs(box.composer.top-box.pinned.bottom-5)<=1,'Pinned row must sit immediately above composer');
      assert.ok(Math.abs(box.composer.bottom-(box.height-6))<=1,'Composer must stay at the bottom');
      assert.ok(box.scrollHeight>box.ordinary.height,'All seeded ordinary tasks must overflow');
    };
    const tall = await layout();
    assertAllocation(tall);
    assert.equal(Math.round(tall.pinned.height),34,'One progress row must retain its content height with 100 ordinary tasks');
    const benchmark=call('snapshot',{view:'active'}).notes.find(n=>n.text==='Benchmark task 0').id;
    const transition=(id,action)=>{
      const task=call('snapshot',{view:'active'}).notes.find(n=>n.id===id);
      call('transition',{id,revision:task.updated_at,state:task.state,action});
    };
    await page.mouse.move(-20,-20);
    transition(benchmark,'start');
    await page.waitForFunction(()=>document.querySelectorAll('#pinned .task-row').length===2);
    assert.equal(Math.round((await layout()).pinned.height),67,'Progress must grow when another task starts');
    assert.deepEqual(await page.locator('#pinned .tag-progress').allTextContents(),['2','2']);
    assert.equal(await page.locator('#ordinary .tag-progress').first().textContent(),'2');
    transition(benchmark,'reset');
    await page.waitForFunction(()=>document.querySelectorAll('#pinned .task-row').length===1);
    assert.deepEqual((await layout()).pinned,tall.pinned,'Progress must shrink again after reset');

    // Find hides the running task. Its transitions still update the matching row in place.
    await page.keyboard.press('Control+f');
    await page.getByRole('textbox',{name:'Find in tasks',exact:true}).fill('Benchmark task 0');
    const peer=page.locator(`[data-id="${benchmark}"]`);
    assert.equal(await peer.locator('.tag-progress').textContent(),'1');
    await peer.locator('[data-row-element="actions"]').click();
    transition(progress,'reset');
    await peer.locator('.tag-progress').waitFor({state:'detached'});
    assert.equal(await peer.locator('.badge').getAttribute('title'),'Change tag: Work');
    assert.ok(await peer.getByRole('toolbar').isVisible());
    transition(progress,'start');
    await peer.getByRole('button',{name:'Change tag: Work: 1 in progress',exact:true}).waitFor();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.locator('#pinned .tag-progress').waitFor();
    await selectTaskAction(page,progress,'Later or reminder…');
    await page.getByRole('button',{name:'Move to Later',exact:true}).click();
    await page.locator(`[data-id="${progress}"]`).waitFor({state:'detached'});
    assert.equal(await peer.locator('.tag-progress').count(),0,'Later tasks do not count even when still in progress');
    await page.getByRole('button',{name:'Undo move to Later',exact:true}).click();
    await peer.locator('.tag-progress').waitFor();
    await page.locator('#ordinary').hover();
    await page.mouse.wheel(0,700);
    await page.waitForFunction(()=>document.getElementById('ordinary').scrollTop>0);
    const scrolled = await layout();
    assert.deepEqual(scrolled.pinned,tall.pinned,'Ordinary scrolling must not move the pinned row');
    assert.deepEqual(scrolled.composer,tall.composer,'Ordinary scrolling must not move the composer');
    await page.screenshot({path:join(root,'task393-expanded.png')});

    await draft.fill('One\nTwo\nThree\nFour\nFive\nSix');
    const grown = await layout();
    await draft.fill('Short');
    const shortened = await layout();
    assert.ok(shortened.draft.height<grown.draft.height,'Shortening the draft must shrink its accessible textbox');
    assert.ok(shortened.composer.height<grown.composer.height,'Shortening the draft must shrink the composer');
    assert.ok(shortened.ordinary.height>grown.ordinary.height,'The list must reclaim the released composer space');
    await draft.fill('');
    await resize(280,620);
    const narrow = await layout();
    assertAllocation(narrow);
    assert.ok(narrow.toolbar.left>=0 && narrow.toolbar.right<=narrow.width,'Compact toolbar must fit horizontally');
    assert.ok(await page.locator('#toolbar button').evaluateAll(nodes=>nodes.every(node=>{const r=node.getBoundingClientRect();return r.left>=0 && r.right<=innerWidth;})),'Every compact toolbar control must fit');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),280);
    assert.ok(await page.locator('#pinned .badge').evaluate(badge=>{
      const label=badge.querySelector('span'), count=badge.nextElementSibling;
      const name=label.textContent, original=count.textContent;
      label.textContent='pinote'; count.textContent='100';
      const fits=label.scrollWidth<=label.clientWidth && count.matches('.tag-progress') && count.scrollWidth<=count.clientWidth;
      label.textContent=name; count.textContent=original;
      return fits;
    }),'A short tag must fit beside a three-digit progress count in the compact layout');
    await page.screenshot({path:join(root,'task393-compact.png')});

    // Tab to a real Markdown link without activating it (and thus without network I/O).
    await resize(580,620);
    const preview = await openPreview(() => page.locator(`[data-id="${first}"]`).getByRole('button',{name:'Open task',exact:true}).click());
    const link = preview.getByRole('link',{name:'Safe preview link',exact:true});
    await link.waitFor();
    let reachedLink=false;
    for(let tab=0;tab<12;tab++) {
      await page.keyboard.press('Tab');
      if(await link.evaluate(node=>node===document.activeElement)) { reachedLink=true; break; }
    }
    assert.ok(reachedLink,'Dialog Tab order must reach the preview Markdown link');
    assert.equal(outgoing.length,0,'Tab must not request remote resources');
    await dismissPreview(preview);

    // Restore the original No tag view and compact geometry for the existing workflow.
    await filter.click();
    await page.getByRole('button',{name:'Clear selection (in-progress only)',exact:true}).click();
    await page.locator('#ordinary .empty').filter({hasText:'No other tasks match this filter'}).waitFor({state:'attached'});
    const filterBar = page.locator('.filter-bar');
    assert.equal(await filterBar.locator('> span').textContent(),'Showing In progress only · 102 tasks hidden');
    assert.equal(await filter.textContent(),'1/103');
    await filters.getByRole('checkbox',{name:/^No tag:/}).click();
    await page.keyboard.press('Escape');
    // The bar names the filter and undoes it.
    assert.equal(await filterBar.locator('> span').textContent(),'Showing No tag · 100 tasks hidden');
    await page.screenshot({path:join(root,'filter-bar.png')});
    await filterBar.getByRole('button',{name:'Show all tasks',exact:true}).click();
    assert.ok(await filterBar.isHidden());
    assert.equal(await page.locator('.task-row').count(),103);
    await filter.click();
    await page.getByRole('button',{name:'Clear selection (in-progress only)',exact:true}).click();
    await filters.getByRole('checkbox',{name:/^No tag:/}).click();
    await page.keyboard.press('Escape');
    await resize(geometry.width,geometry.height);
    await app.evaluate(({BrowserWindow},bounds)=>BrowserWindow.getAllWindows()[0].setBounds(bounds),geometry);
    await page.locator('#ordinary').evaluate(node=>{node.scrollTop=0;});
    await page.locator('#pinned').evaluate(node=>{node.scrollTop=0;});
    assert.equal(await sourceValue(draft),'');
    assert.equal(await page.locator('#ordinary .task-row').count(),2);
    assert.equal(await page.locator('#pinned .task-row').count(),1);
    assert.match(await filter.getAttribute('aria-label'),/^Filter by tag: No tag /);
  }
  // State changes immediately, but both directions retain placement until window exit.
  {
    const row=page.locator(`[data-id="${first}"]`);
    const placement=()=>row.evaluate(node=>({parent:node.parentElement.id,index:Array.from(node.parentElement.children).indexOf(node)}));
    const before=await placement();
    await row.locator('[data-row-element="start"]').click();
    await page.waitForFunction(id=>document.querySelector(`[data-id="${id}"]`)?.classList.contains('progress'),first);
    assert.deepEqual(await placement(),before,'Starting must update the row without moving it');
    await page.locator('#draft').hover();
    await page.evaluate(()=>window.dispatchEvent(new Event('blur')));
    await refreshes(1);
    assert.deepEqual(await placement(),before,'Leaving the row or losing focus must not release ordering');
    await page.screenshot({path:join(root,'task462-start-held.png')});
    const ordinaryOrder=()=>page.locator('#ordinary .task-row').evaluateAll(nodes=>nodes.map(node=>Number(node.dataset.id)));
    const heldOrder=await ordinaryOrder();
    const appended=call('add',{text:'New task during held ordering',tag:null}).id;
    await page.locator(`[data-id="${appended}"]`).waitFor();
    assert.deepEqual(await ordinaryOrder(),[...heldOrder,appended],'New tasks append without reordering existing rows');
    const appendedTask=call('snapshot',{view:'active'}).notes.find(n=>n.id===appended);
    call('transition',{id:appended,revision:appendedTask.updated_at,state:appendedTask.state,action:'start'});
    await page.waitForFunction(id=>document.querySelector(`[data-id="${id}"]`)?.classList.contains('progress'),appended);
    assert.deepEqual(await ordinaryOrder(),[...heldOrder,appended],'External state changes also preserve relative ordering');
    await page.mouse.move(-20,-20);
    await page.waitForFunction(id=>document.querySelector(`#pinned [data-id="${id}"]`),first);
    await page.screenshot({path:join(root,'task462-start-reordered.png')});
    const pinnedPlacement=await placement();
    await selectTaskAction(page,first,'Reset progress');
    await page.waitForFunction(id=>!document.querySelector(`[data-id="${id}"]`)?.classList.contains('progress'),first);
    assert.deepEqual(await placement(),pinnedPlacement,'Reset must update controls without moving the row');
    await row.locator('[data-row-element="start"]').waitFor();
    await refreshes(1);
    assert.deepEqual(await placement(),pinnedPlacement,'Polling must preserve the pending reset placement');
    await page.screenshot({path:join(root,'task462-reset-held.png')});
    await page.mouse.move(-20,-20);
    await page.waitForFunction(id=>document.querySelector(`#ordinary [data-id="${id}"]`),first);
    const cleanup=call('snapshot',{view:'active'}).notes.find(n=>n.id===appended);
    call('transition',{id:appended,revision:cleanup.updated_at,state:cleanup.state,action:'rm'});
    await page.locator(`[data-id="${appended}"]`).waitFor({state:'detached'});
  }
  // Inline row actions: real pointer/keyboard input, stable layout and polling.
  {
    const row=page.locator(`[data-id="${first}"]`), title=row.locator('.task-title');
    const actions=page.getByRole('button',{name:`Actions for task ${first}`,exact:true});
    const bar=page.getByRole('toolbar',{name:new RegExp(`^Actions for task ${first}:`)});
    const bottom=page.getByRole('button',{name:'Menu',exact:true});
    const focusReturns=async locator => {
      assert.ok(await locator.evaluate(node=>node===document.activeElement),'Dismissal must return focus to the opener');
    };
    // Measure only after resizing and scrolling the title into view.
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(420,360));
    await page.waitForFunction(()=>window.innerWidth===420 && window.innerHeight===360);
    await row.scrollIntoViewIfNeeded();
    const expectClipboard = async text => {
      for(let i=0;i<100;i++) {
        if(await app.evaluate(({clipboard})=>clipboard.readText())===text) return;
        await page.waitForTimeout(10);
      }
      assert.fail('The clipboard did not receive the expected text');
    };
    // A title selection auto-copies and stays selected for an explicit Ctrl+C.
    const firstWord={position:{x:12,y:9}}, editor=page.getByRole('dialog',{name:/^Task \d+$/});
    const wordBox=await title.boundingBox();
    await page.mouse.move(wordBox.x+2,wordBox.y+9); await page.mouse.down();
    await page.mouse.move(wordBox.x+60,wordBox.y+9,{steps:4}); await page.mouse.up();
    const dragged=await page.evaluate(()=>window.getSelection().toString());
    assert.ok(dragged.startsWith('Ship'),dragged);
    await expectClipboard(dragged);
    await app.evaluate(({clipboard})=>clipboard.writeText('other text'));
    await page.keyboard.press('Control+c');
    await expectClipboard(dragged);
    assert.equal(await editor.count(),0,'Dragging selects text instead of opening the task');
    // A click, also one inside that selection, and Enter open the editor; a double click must not close it again.
    const edges=await row.evaluate((node,x)=>{ const box=node.getBoundingClientRect(); return [box.top+2,box.bottom-3].map(y=>({x,y})); },wordBox.x+12);
    for (const open of [...edges.map(({x,y})=>()=>page.mouse.click(x,y)),()=>title.click(firstWord),()=>title.press('Enter'),()=>title.dblclick(firstWord)]) {
      await open(); await editor.waitFor();
      await page.waitForTimeout(100); assert.equal(await editor.count(),1);
      await page.keyboard.press('Escape'); await editor.waitFor({state:'detached'});
    }
    await title.click({button:'right',trial:true});
    const rowBox=await row.boundingBox();
    const serial=(await menuState()).serial;
    await title.click({button:'right'});
    assert.equal((await menuState()).serial,serial,'Task actions must not open a native menu');
    assert.deepEqual(await bar.getByRole('button').evaluateAll(nodes=>nodes.filter(n=>n.checkVisibility()).map(n=>n.getAttribute('aria-label'))),['Edit text…','Change tag…','Later or reminder…','Pin to top','Complete','Start in Kitty…','Launch options…','Link tasks…','Assign to agent','Copy note','Duplicate task','Export to Markdown…','Delete'],'Start and Preview are already in the row');
    assert.ok(await bar.getByRole('button').evaluateAll(nodes=>nodes.every(n=>n.getAttribute('aria-label') && n.querySelector('img'))),'Every action needs an icon and accessible name');
    assert.ok(await bar.getByRole('button').evaluateAll(nodes=>nodes.filter(n=>n.checkVisibility()).every(n=>{ const text=n.querySelector('span'); return text.textContent===n.getAttribute('aria-label').replace(/…$/,'') && text.checkVisibility() && text.scrollWidth<=text.clientWidth; })),'Every action shows its name');
    assert.ok(await bar.evaluate(n=>n.scrollWidth<=n.clientWidth),'Actions wrap instead of scrolling');
    await page.screenshot({path:join(root,'inline-actions-archive.png')}); await page.mouse.move(-20,-20);
    assert.equal(await title.isVisible(),true,'The task stays readable above its actions');
    const actingBox=await row.boundingBox(), barBox=await bar.boundingBox(), titleBox=await title.boundingBox();
    assert.deepEqual([actingBox.x,actingBox.width],[rowBox.x,rowBox.width]);
    assert.ok(barBox.y>=titleBox.y+titleBox.height && barBox.y+barBox.height<=actingBox.y+actingBox.height+1,'Actions open under the task text, inside its row');
    await page.screenshot({path:join(root,'inline-actions.png')});
    // Unchanged polling must retain the toolbar and its focused button.
    await bar.getByRole('button',{name:'Copy note',exact:true}).focus();
    await refreshes(2);
    await focusReturns(bar.getByRole('button',{name:'Copy note',exact:true}));
    await page.keyboard.press('Escape'); await focusReturns(title);
    assert.deepEqual(await row.boundingBox(),rowBox);
    await page.keyboard.press('Shift+F10');
    await page.keyboard.press('End'); await focusReturns(bar.getByRole('button',{name:'Delete',exact:true}));
    await page.keyboard.press('ArrowRight'); await focusReturns(bar.getByRole('button',{name:'Edit text…',exact:true}));
    await page.keyboard.press('ArrowLeft'); await page.keyboard.press('Home');
    for(let i=0;i<9;i++) await page.keyboard.press('ArrowRight');
    await focusReturns(bar.getByRole('button',{name:'Copy note',exact:true})); await page.keyboard.press('Enter');
    const expectedCopy=call('snapshot',{view:'active'}).notes.find(n=>n.id===first).text;
    await expectClipboard(expectedCopy);
    await focusReturns(title);
    await page.keyboard.press('ContextMenu'); await bar.waitFor();
    await page.keyboard.press('Escape'); await focusReturns(title);
    // The Actions button closes the actions it opened.
    await actions.click(); await bar.waitFor();
    await actions.click(); await bar.waitFor({state:'detached'});
    await actions.click();
    await page.keyboard.press('Tab');
    assert.equal(await bar.count(),0,'Tab out must restore the row');
    await actions.click();
    await page.locator('#draft').click();
    assert.equal(await bar.count(),0,'Outside click must restore the row');
    assert.ok(await page.locator('#draft').evaluate(n=>n===document.activeElement));
    await actions.click();
    // Playwright emulates perpetual page focus; disable it for actual X11 blur.
    const focusSession=await page.context().newCDPSession(page);
    await focusSession.send('Emulation.setFocusEmulationEnabled',{enabled:false});
    // Another top-level window takes the X11 focus, as another application would.
    await app.evaluate(async({BrowserWindow})=>{
      const other=new BrowserWindow({width:200,height:100,title:'pinote-e2e-focus-target'});
      if(!other.isVisible()) await new Promise(resolve=>other.once('show',resolve));
    });
    let otherWindow;
    for(let i=0;i<100;i++) {
      otherWindow=spawnSync('xdotool',['search','--all','--onlyvisible','--name','^pinote-e2e-focus-target$'],{env,encoding:'utf8'});
      if(otherWindow.status===0 && otherWindow.stdout.trim()) break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.equal(otherWindow.status,0,otherWindow.stderr);
    const activate=spawnSync('xdotool',['windowactivate','--sync',otherWindow.stdout.trim().split('\n')[0]],{env,encoding:'utf8'});
    assert.equal(activate.status,0,activate.stderr);
    await bar.waitFor({state:'detached'});
    await app.evaluate(({BrowserWindow})=>{
      const windows=BrowserWindow.getAllWindows();
      const main=windows.find(w=>w.webContents.getURL().endsWith('/index.html'));
      windows.find(w=>w.getTitle()==='pinote-e2e-focus-target').destroy();
      main.focus();
    });
    await page.waitForFunction(()=>document.hasFocus());
    await focusSession.send('Emulation.setFocusEmulationEnabled',{enabled:true});
    await focusSession.detach();
    await actions.click();
    await page.locator(`[data-id="${progress}"] .task-title`).click({button:'right'});
    assert.equal(await page.getByRole('toolbar').count(),1,'Only one row may show actions');
    assert.equal(await title.isVisible(),true);
    await page.getByRole('button',{name:'Reset progress',exact:true}).click();
    await page.waitForFunction(id=>!document.querySelector(`[data-id="${id}"]`)?.classList.contains('progress'),progress);
    // The reset Work task is filtered out; restore its state through the shared backend.
    const reset=call('snapshot',{view:'active'}).notes.find(n=>n.id===progress);
    assert.equal(reset.state,'active');
    await page.mouse.move(-20,-20);
    call('transition',{id:progress,revision:reset.updated_at,state:reset.state,action:'start'});
    await page.waitForFunction(id=>document.querySelector(`#pinned [data-id="${id}"]`),progress);
    await actions.click();
    const current=call('snapshot',{view:'active'}).notes.find(n=>n.id===first);
    call('edit',{id:first,revision:current.updated_at,text:current.text+'\nExternal update'});
    await bar.waitFor({state:'detached'});
    await focusReturns(title);
    // Resizing an open toolbar wraps its controls inside the row.
    await actions.click();
    for(const width of [280,580,420]) {
      await app.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows()[0].setSize(width,360),width);
      await page.waitForFunction(w=>innerWidth===w,width);
      const clipped = await bar.getByRole('button').evaluateAll(nodes=>nodes.flatMap(n=>{
        const r=n.getBoundingClientRect(),p=n.closest('.task-row').getBoundingClientRect();
        return r.left>=p.left && r.right<=p.right && r.top>=p.top && r.bottom<=p.bottom ? []
          : [{label:n.getAttribute('aria-label'),button:r.toJSON(),row:p.toJSON()}];
      }));
      assert.deepEqual(clipped,[],`Every inline action must fit without clipping at ${width}px`);
      if(width===280) await page.screenshot({path:join(root,'inline-actions-narrow.png')});
    }
    await page.keyboard.press('Escape'); await focusReturns(actions);
    await app.evaluate(({BrowserWindow},bounds)=>BrowserWindow.getAllWindows()[0].setBounds(bounds),geometry);
    // The bottom menu still uses the native popup at its opener.
    const point=await bottom.evaluate(n=>{const r=n.getBoundingClientRect();return {x:Math.round(r.left),y:Math.round(r.bottom)};});
    const state=await openNativeMenu(()=>bottom.click());
    assert.equal(state.request.kind,'app');
    assert.deepEqual({x:state.request.x,y:state.request.y},point);
    const bounds=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getContentBounds());
    assert.deepEqual(state.options,{x:Math.min(point.x,bounds.width-1),y:Math.min(point.y,bounds.height-1)});
    assert.deepEqual(state.items.filter(i=>i.type!=='separator').map(i=>i.id),['select','find','filter','later','archive','commands','usage','collapse','phoneOn','drafts','close']);
    assert.ok(state.items.every(i=>i.type==='separator' || i.hasIcon),'Every native menu item needs a bundled icon');
    await dismissNativeMenu(); await focusReturns(bottom);
    // An in-progress task bypasses the tag filter, but its unstarted duplicate does not.
    await selectTaskAction(page,progress,'Duplicate task');
    await page.getByRole('button',{name:'Show task (select all tags)',exact:true}).waitFor();
    const duplicate=call('snapshot',{view:'active'}).notes.find(n=>n.id!==progress && n.text===reset.text);
    assert.deepEqual([duplicate.state,duplicate.tag],['active','Work']);
    assert.equal(await page.locator(`[data-id="${duplicate.id}"]`).count(),0);
    await page.getByRole('button',{name:'Dismiss notice',exact:true}).click();
    call('transition',{id:duplicate.id,revision:duplicate.updated_at,state:duplicate.state,action:'rm'});
  }
  // Row and menu settings are one draft, independent for each task state.
  {
    const settings = page.locator('#settings-pane-actions');
    // Actions opens on All states; most checks here are of one state. This low window shows one preview.
    const openSettings = async () => { await openSettingsTab(page,'actions'); await tab('Not started').click(); };
    // The preview is the row order; the list under it is the menu order, with a Row and a Menu checkbox per action.
    const rowOrder = () => settings.locator('.layout-preview .task-content > [data-row-element]').evaluateAll(nodes=>nodes.map(n=>n.dataset.rowElement));
    const menuOrder = () => settings.locator('.action-settings-list [data-element]').evaluateAll(nodes=>nodes.map(n=>n.dataset.element));
    const tab = name => settings.getByRole('tab',{name,exact:true});
    const save = async () => { await settings.getByRole('button',{name:'Save task actions',exact:true}).click(); await settingsSaved(page,'Actions'); await closeSettings(page); };
    const inRow = label => settings.getByRole('checkbox',{name:`Show ${label} in row`,exact:true});
    const add = label => inRow(label).check(), remove = label => inRow(label).uncheck();
    // Migration inserts the actions added since; the old default order becomes the grouped one.
    const original = ['kitty','copy','start','done','archive','edit','schedule','tag'], current = ['edit','tag','schedule','pin','start','done','kitty','focus','launch','link','resume','delegate','copy','duplicate','export','preview','archive'];
    const fields = ['field:Worktrees','field:PRs'], defaultRow = primary => [primary,'preset','task-id','task-tag','progress','task-text','status','slash','origin','more-lines',...fields,'preview','pin','judge','actions'], when = {pin:'active'};
    // A preview leaves out what is switched off, and what its state or its sample task does not have.
    const absent = {active:['status'],assigned:['start','origin','judge'],in_progress:[],marked:['judge']};
    const previewRow = (primary, state='active') => defaultRow(primary).filter(id=>!['preset','task-id',...fields,...absent[state]].includes(id)), idle = row => row.filter(id=>!['preset','task-id',...fields,...absent.active].includes(id));
    // A new button joins before what ends the row.
    const joined = (row, id) => row.toSpliced(row.indexOf(row.includes('judge') ? 'judge' : 'actions'),0,id);
    const defaults = {
      active:{order:current,hidden:[],row:defaultRow('start'),when},
      assigned:{order:current,hidden:[],row:defaultRow('start'),when},
      in_progress:{order:current,hidden:[],row:defaultRow('done'),when},
      marked:{order:['unmark',...current],hidden:[],row:defaultRow('unmark'),when},
    };
    const load = () => page.evaluate(async()=> (await window.pinote.loadState()).taskActions);
    const row = page.locator(`[data-id="${first}"]`);
    const action = id => row.locator(`[data-row-element="${id}"]`);
    const checkRowDecoration = async target => {
      await page.mouse.move(0,0);
      const measure = () => target.evaluate(node => {
        const box=node.getBoundingClientRect(), style=getComputedStyle(node), line=getComputedStyle(node,'::after');
        const fields=Array.from(node.querySelectorAll('.task-title, .badge'),field=>field.getBoundingClientRect());
        return {height:box.height,width:box.width,background:style.backgroundColor,image:style.backgroundImage,border:style.borderColor,
          left:parseFloat(line.left),right:parseFloat(line.right),lineHeight:line.height,pointerEvents:line.pointerEvents,
          expectedLeft:Math.min(...fields.map(r=>r.left))-box.left-node.clientLeft,
          expectedRight:box.right-Math.max(...fields.map(r=>r.right))-node.clientLeft,
          whiteSpace:getComputedStyle(node.querySelector('.task-title')).whiteSpace};
      });
      const before=await measure();
      assert.equal(before.height,33,'Separators must not increase row height');
      assert.equal(before.whiteSpace,'nowrap');
      assert.equal(before.lineHeight,'1px'); assert.equal(before.pointerEvents,'none');
      assert.ok(Math.abs(before.left-before.expectedLeft)<0.1 && Math.abs(before.right-before.expectedRight)<0.1,'Separator must follow the configured text/tag span, not action positions');
      assert.equal(before.image,'none');
      await target.locator('.task-title').hover();
      const hover=await measure();
      assert.match(hover.image,/rgba\(255, 255, 255, 0\.04\)/);
      for(const key of ['height','width','background','border','left','right']) assert.equal(hover[key],before[key],`Hover must preserve ${key}`);
      await page.mouse.move(0,0);
    };
    const bar = page.getByRole('toolbar',{name:new RegExp(`^Actions for task ${first}:`)});
    const resize = async width => {
      await app.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows()[0].setSize(width,751),width);
      await page.waitForFunction(width=>innerWidth===width,width);
      // Chromium exposes the new viewport before dispatching its resize/reflow callbacks.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    // These Settings workflows use Save buttons: Autosave is off until the Autosave checks below.
    await setAutosave(page,false);
    // Shared legacy preferences migrate to rows, with preview appended to menus.
    await page.evaluate(async order => {
      // Settings queued a save of the whole state (180 ms), which would replace this one if the reload is slow.
      await new Promise(resolve => setTimeout(resolve,200));
      const state=await window.pinote.loadState();
      await window.pinote.saveState({...state,taskActions:{order,hidden:[],primary:'start'}});
    },original);
    await page.reload(); await row.waitFor(); await resize(580);
    await openSettings();
    assert.deepEqual(await rowOrder(),previewRow('start'));
    await tab('Not started').focus(); await page.keyboard.press('ArrowRight');
    assert.equal(await tab('Assigned to manager').getAttribute('aria-selected'),'true');
    // Before Status, these had their badge after the command.
    const badgeLast = row => row.toSpliced(row.indexOf('status'),2,'slash','status');
    assert.deepEqual(await rowOrder(),badgeLast(previewRow('start','assigned')));
    assert.ok(await settings.locator('.layout-preview .task-status[data-status=wait]').isVisible());
    assert.equal(await inRow('Unassign').count(),1);
    assert.equal(await inRow('Start').count(),0);
    await page.keyboard.press('ArrowRight');
    assert.equal(await tab('In progress').getAttribute('aria-selected'),'true');
    assert.deepEqual(await rowOrder(),previewRow('done','in_progress'));
    await tab('In progress').click(); await page.keyboard.press('ArrowRight');
    assert.equal(await tab('Marked for deletion').getAttribute('aria-selected'),'true','A chosen state keeps the focus');
    assert.deepEqual(await rowOrder(),badgeLast(previewRow('unmark','marked')));
    await tab('Tasks').click();
    assert.equal(await tab('Marked for deletion').getAttribute('aria-selected'),'true','Tasks chosen again keeps the state');
    await page.keyboard.press('End');
    assert.equal(await tab('Multi-select').getAttribute('aria-selected'),'true');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await tab('Archive').getAttribute('aria-selected'),'true');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await tab('Status').getAttribute('aria-selected'),'true');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await tab('All states').getAttribute('aria-selected'),'true');
    // An edit in All states reaches each state that supports it, and a move back restores the order each had.
    await tab('In progress').click(); await settings.getByRole('button',{name:'Reorder Copy note',exact:true}).press('ArrowUp'); await add('Edit text…');
    await tab('All states').click();
    assert.equal(await inRow('Edit text…').evaluate(input=>input.indeterminate),true);
    const saveOpen = async () => { await settings.getByRole('button',{name:'Save task actions',exact:true}).click(); await settingsSaved(page,'Actions'); return load(); };
    const before = await saveOpen(), copy = settings.getByRole('button',{name:'Reorder Copy note',exact:true});
    assert.notDeepEqual(before.in_progress.order,before.active.order);
    await copy.press('ArrowUp'); await copy.press('ArrowUp');
    assert.notDeepEqual((await saveOpen()).active.order,before.active.order);
    await copy.press('ArrowDown'); await copy.press('ArrowDown');
    assert.deepEqual(await saveOpen(),before);
    await add('Edit text…'); await add('Complete');
    const reached = await saveOpen();
    for (const state of ['active','assigned','in_progress','marked']) assert.ok(reached[state].row.includes('edit'),state);
    assert.equal(reached.assigned.row.includes('done'),false,'Assigned cannot show Complete');
    // A taller window shows the row of every state, and one of them chooses its state.
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(720,860));
    if (await page.waitForFunction(()=>innerHeight>765,undefined,{timeout:2000}).catch(()=>false)) {
      await page.waitForFunction(()=>document.querySelectorAll('#settings-pane-actions .state-rows .layout-preview').length===4);
      await page.screenshot({path:join(root,'task-actions-all-states.png')});
      assert.ok(await settings.locator('.state-rows').evaluate(n=>n.scrollWidth<=n.clientWidth && n.scrollHeight<=n.clientHeight),'Ordinary rows fit without scrolling');
      await settings.locator('.state-line',{has:page.locator('[data-state="marked"]')}).getByRole('tab').click();
      assert.equal(await settings.locator('.layout-preview[data-state]:not([inert])').getAttribute('data-state'),'marked');
    }
    await resize(580); await tab('All states').click();
    // Cancel deletion mark moves in the menu of Marked, the only one with it. An item moves in every row.
    await settings.getByRole('button',{name:'Reorder Cancel deletion mark',exact:true}).press('ArrowDown');
    const unmarked = await saveOpen(); assert.deepEqual(unmarked.marked.order.slice(0,2),['edit','unmark']); assert.deepEqual(unmarked.active,reached.active);
    await tab('Marked for deletion').click(); for (let i=0;i<2;i++) await settings.getByRole('button',{name:'Reorder Change tag…',exact:true}).press('ArrowUp');
    await tab('All states').click(); await settings.getByRole('button',{name:'Reorder Cancel deletion mark',exact:true}).press('ArrowDown');
    assert.deepEqual((await saveOpen()).marked.order.slice(0,3),['tag','unmark','edit'],'It moves as shown, also where Marked has another order');
    await tab('Marked for deletion').click(); for (let i=0;i<2;i++) await settings.getByRole('button',{name:'Reorder Change tag…',exact:true}).press('ArrowDown'); await tab('All states').click();
    await settings.getByRole('button',{name:'Reorder Tag',exact:true}).press('ArrowDown');
    for (const [state, { row }] of Object.entries(await saveOpen())) assert.equal(row.indexOf('task-tag'),row.indexOf('progress')+1,state);
    const orderNote = settings.locator('.headings:has(+ .action-settings-list)').getByText(/^Order differs in/); assert.equal(await orderNote.textContent(),'Order differs in In progress');
    await settings.getByRole('button',{name:'Restore default actions for all states…',exact:true}).click();
    await page.getByRole('dialog',{name:'Reset all states',exact:true}).getByRole('button',{name:'Reset all states',exact:true}).click();
    await orderNote.waitFor({state:'detached'});
    await save(); assert.deepEqual(await load(),defaults);
    // A trailing command shows its name and arguments, unless the settings keep only its icon or hide it.
    const commandTask = call('add',{text:'Check changes\n/review src/main.ts',tag:null});
    const commandRow = page.locator(`[data-id="${commandTask.id}"]`), chip = commandRow.locator('.command-chip');
    await chip.waitFor();
    assert.equal(await chip.textContent(),'review src/main.ts');
    assert.equal(await chip.getAttribute('title'),'/review src/main.ts');
    await openSettings(); await tab('Not started').click();
    const commandStyle = settings.getByRole('combobox',{name:'Slash command style',exact:true}), sampleChip = settings.locator('.layout-preview:not([inert]) .command-chip');
    assert.equal(await commandStyle.inputValue(),'both');
    await commandStyle.selectOption({label:'Icon only'}); assert.equal(await sampleChip.textContent(),'');
    const drawn = () => sampleChip.evaluate(node=>getComputedStyle(node,'::before').display!=='none');
    assert.ok(await drawn()); await commandStyle.selectOption({label:'Text only'}); assert.equal(await sampleChip.textContent(),'review src/main.ts'); assert.equal(await drawn(),false);
    await save(); assert.deepEqual((await load()).active.styles,{slash:'text'}); assert.equal(await chip.textContent(),'review src/main.ts');
    await openSettings(); await tab('Not started').click(); await settings.locator('.row-items-list').getByText('Slash command',{exact:true}).click();
    assert.equal(await inRow('Slash command').isChecked(),false,'A click on the name switches its checkbox');
    assert.equal(await sampleChip.count(),0);
    await save(); await page.reload(); await commandRow.waitFor();
    assert.equal(await chip.count(),0);
    const commandRevision = call('snapshot',{view:'active'}).notes.find(n=>n.id===commandTask.id).updated_at;
    call('transition',{id:commandTask.id,revision:commandRevision,state:'active',action:'rm'});
    // Per-state legacy migration preserves each primary and hidden list too.
    await page.evaluate(async ({original}) => {
      const state=await window.pinote.loadState();
      await window.pinote.saveState({...state,taskActions:{
        active:{order:original,hidden:['start'],primary:'copy'},
        in_progress:{order:original,hidden:[],primary:'start'},
        marked:{order:[...original,'unmark'],hidden:['done'],primary:'unmark'},
      }});
    },{original});
    await page.reload(); await row.waitFor(); await openSettings();
    assert.deepEqual(await rowOrder(),previewRow('copy'));
    await tab('In progress').click(); assert.deepEqual(await rowOrder(),previewRow('start','in_progress'));
    await tab('Marked for deletion').click();
    assert.deepEqual(await menuOrder(),['unmark',...current]);
    assert.equal(await settings.getByRole('checkbox',{name:'Show Complete in menu',exact:true}).isChecked(),false);
    const stateTabs = ['Not started','Assigned to manager','In progress','Marked for deletion'];
    for(const name of stateTabs) {
      await tab(name).click(); await resetActions(settings,name);
    }
    await save(); assert.deepEqual(await load(),defaults);
    await openSettings(); await tab('Not started').click();
    // The task ID is optional: it joins before the tag, shows in both list modes and gives way on narrow rows.
    assert.equal(await inRow('Task ID').isChecked(),false);
    await add('Task ID');
    assert.deepEqual(await rowOrder(),['start','task-id',...previewRow('start').slice(1)]);
    await page.screenshot({path:join(root,'task-id-settings.png')});
    await save();
    assert.equal(await action('task-id').textContent(),`#${first}`);
    await page.screenshot({path:join(root,'task-id-row.png')});
    await row.locator('.task-title').click({modifiers:['Control']});
    assert.equal(await row.locator('.bulk-task .task-id').textContent(),`#${first}`);
    await page.getByRole('button',{name:'Cancel selection',exact:true}).click();
    await row.locator('.task-content').evaluate(n=>n.style.maxWidth='110px'); await resize(280);
    await action('task-id').waitFor({state:'hidden'});
    await row.locator('.task-content').evaluate(n=>n.style.maxWidth=''); await resize(580);
    await action('task-id').waitFor();
    await openSettings(); await tab('Not started').click(); await remove('Task ID');
    await save(); assert.deepEqual(await load(),defaults); await openSettings(); await tab('Not started').click();
    assert.deepEqual(await rowOrder(),previewRow('start'));
    // The task text cannot leave the row. Row elements are dragged in the preview, or moved with the arrow keys there or on their handle in the list.
    assert.equal(await inRow('Task text').count(),0);
    await settings.getByRole('button',{name:'Reorder Tag in row',exact:true}).dragTo(settings.locator('.layout-preview [data-row-element="start"]'),{targetPosition:{x:2,y:10}});
    const rest = previewRow('start').slice(4);
    assert.deepEqual(await rowOrder(),['task-tag','start','progress','task-text',...rest]);
    await settings.getByRole('button',{name:'Reorder Task text in row',exact:true}).focus();
    for(let i=0;i<3;i++) await page.keyboard.press('ArrowLeft');
    assert.deepEqual(await rowOrder(),['task-text','task-tag','start','progress',...rest]);
    assert.ok(await settings.getByRole('button',{name:'Reorder Task text in row',exact:true}).evaluate(n=>n===document.activeElement));
    const itemOrder = () => settings.locator('.row-items-list [data-element]').evaluateAll(nodes=>nodes.map(n=>n.dataset.element));
    assert.deepEqual((await itemOrder()).slice(0,4),['task-text','task-tag','preset','task-id'],'The list follows the preview, with the items that are off');
    await settings.getByRole('button',{name:'Reorder Agent origin',exact:true}).focus();
    for(let i=0;i<7;i++) await page.keyboard.press('ArrowUp');
    assert.deepEqual((await itemOrder()).slice(0,2),['origin','task-text']);
    const count = settings.getByRole('button',{name:'Reorder Body character count in row'});
    assert.equal(await count.textContent(),'+19');
    for(let i=0;i<3;i++) await count.press('ArrowLeft');
    await remove('Open task'); await remove('Pin to top'); await remove('Actions button');
    for(const label of ['Copy note','Duplicate task','Export to Markdown…','Start in Kitty…','Assign to agent','Complete','Delete','Edit text…','Later or reminder…','Change tag…','Open task','Pin to top']) await add(label);
    await add('Actions button');
    await settings.getByRole('button',{name:'Reorder Copy note',exact:true}).dragTo(settings.locator('.action-settings-list [data-element="kitty"]'),{targetPosition:{x:50,y:2}});
    await settings.getByRole('button',{name:'Reorder Change tag…',exact:true}).focus();
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown');
    const customMenu=['edit','schedule','pin','tag','start','done','copy','kitty','launch','link','resume','delegate','duplicate','export','preview','archive'];
    assert.deepEqual(await menuOrder(),customMenu,'Go to Kitty tab is not offered for tasks not started');
    // Hide every menu action; overflowing row actions must still be reachable.
    for(const checkbox of await settings.getByRole('checkbox',{name:/ in menu$/}).all()) await checkbox.uncheck();
    const customRow=await rowOrder();
    assert.deepEqual(customRow,['origin','task-text','task-tag','more-lines','start','progress','slash','copy','duplicate','export','kitty','delegate','done','archive','edit','schedule','tag','preview','pin','judge','actions']);
    // The preview shows every element, wrapping instead of hiding what does not fit, and its buttons run nothing.
    assert.equal(await settings.locator('.layout-preview [data-row-element]:visible').count(),customRow.length);
    await settings.locator('.layout-preview [data-row-element="start"]').click();
    assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.id===first).state,'active');
    await page.screenshot({path:join(root,'task-actions-settings.png')});
    // Failed persistence must not apply the draft to the actual row or disk.
    await app.evaluate(({ipcMain})=>{
      const original=ipcMain._invokeHandlers.get('save-state');
      ipcMain.removeHandler('save-state'); ipcMain.handle('save-state',(...args)=>{
        ipcMain.removeHandler('save-state'); ipcMain.handle('save-state',original);
        throw new Error('Injected task-action save failure');
      });
    });
    await settings.getByRole('button',{name:'Save task actions',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#notice')?.textContent.includes('Injected task-action save failure'));
    assert.ok(await settings.isVisible()); assert.deepEqual(await load(),defaults);
    assert.equal(await row.locator('.checkbox').count(),1);
    await page.getByRole('button',{name:'Dismiss notice',exact:true}).click();
    await save(); await page.reload(); await row.waitFor();
    const persisted=await load();
    assert.deepEqual({...persisted.active,row:idle(persisted.active.row)},{order:customMenu.toSpliced(customMenu.indexOf('launch'),0,'focus'),hidden:customMenu,row:customRow,when});
    assert.deepEqual(persisted.assigned,defaults.assigned);
    assert.deepEqual(persisted.in_progress,defaults.in_progress); assert.deepEqual(persisted.marked,defaults.marked);
    assert.deepEqual(JSON.parse(await readFile(join(env.XDG_DATA_HOME,'pinote','electron','state.json'),'utf8')).taskActions,persisted);
    await resize(1100);
    const liveOrder = () => row.locator('.task-content > [data-row-element]').evaluateAll(nodes=>nodes.filter(n=>!n.hidden).map(n=>n.dataset.rowElement));
    const untagged = customRow.filter(id=>!['task-tag','progress','slash','origin','judge','pin'].includes(id));
    assert.deepEqual(await liveOrder(),untagged);
    const body = '🚀  launch\n' + 'x'.repeat(2110);
    const suggested = untaggedAgentTask(`Suggested task\n\n${body}`);
    const suggestion = page.locator(`.task-row[data-id="${suggested}"]`);
    const movedBadge = suggestion.locator('[data-row-element="origin"]');
    await movedBadge.waitFor();
    const characterCount = suggestion.locator('.agent-status + .task-title + .character-count');
    assert.equal(await characterCount.textContent(),'+2.1k');
    assert.equal(await characterCount.getAttribute('title'),'2120 characters below the title');
    await movedBadge.click();
    await page.getByRole('dialog',{name:/^Task \d+$/}).waitFor();
    assert.equal(await suggestion.isVisible(),false);
    await page.keyboard.press('Escape');
    await characterCount.waitFor();
    // Reserve space for a wide tag and status badge at minimum window width.
    const content = suggestion.locator('.task-content');
    await content.evaluate(n=>n.style.maxWidth='130px');
    await resize(280);
    await characterCount.waitFor({state:'hidden'});
    assert.ok(await content.evaluate(n=>n.scrollWidth<=n.clientWidth),'The character count must not push the menu offscreen');
    await content.evaluate(n=>n.style.maxWidth='');
    await resize(1100);
    await characterCount.waitFor();
    const note = call('snapshot',{view:'active'}).notes.find(n=>n.id===suggested);
    call('transition',{id:suggested,revision:note.updated_at,state:note.state,action:'rm'});
    await suggestion.waitFor({state:'detached'});
    await checkRowDecoration(row);
    await page.screenshot({path:join(root,'task-actions-custom-row.png')});
    const expected=call('snapshot',{view:'active'}).notes.find(n=>n.id===first);
    await action('copy').click();
    for(let i=0;i<100;i++) {
      if(await app.evaluate(({clipboard})=>clipboard.readText())===expected.text) break;
      await page.waitForTimeout(10);
    }
    assert.equal(await app.evaluate(({clipboard})=>clipboard.readText()),expected.text);
    assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.id===first).updated_at,expected.updated_at);
    await app.evaluate(({dialog})=>{
      globalThis.__originalFolderDialog=dialog.showOpenDialog; globalThis.__folderCalls=0;
      dialog.showOpenDialog=()=>{globalThis.__folderCalls++; return new Promise(resolve=>{globalThis.__cancelFolder=()=>resolve({canceled:true,filePaths:[]});});};
    });
    await action('kitty').click({clickCount:2});
    await page.waitForFunction(id=>document.querySelector(`[data-id="${id}"] [data-row-element="kitty"]`)?.disabled,first);
    // The main process reads the task before it asks for a folder.
    for(let i=0;i<100 && await app.evaluate(()=>globalThis.__folderCalls)===0;i++) await page.waitForTimeout(20);
    await page.waitForTimeout(100);
    assert.equal(await app.evaluate(()=>globalThis.__folderCalls),1,'Busy Kitty action must not dispatch twice');
    await app.evaluate(({dialog})=>{globalThis.__cancelFolder(); dialog.showOpenDialog=globalThis.__originalFolderDialog;});
    await page.waitForFunction(id=>!document.querySelector(`[data-id="${id}"] [data-row-element="kitty"]`)?.disabled,first);
    // A right-click opens options for that task instead of marking it for deletion.
    assert.match(await action('kitty').getAttribute('title'),/; right-click for launch options$/);
    await action('kitty').click({button:'right'});
    const startOptions=page.getByRole('dialog',{name:'Launch options for this task'});
    await startOptions.locator('.launch-task').getByText(`#${first}`).waitFor(); await startOptions.getByRole('button',{name:'Start in Kitty',exact:true}).waitFor();
    await startOptions.getByRole('button',{name:'Cancel',exact:true}).click(); await startOptions.waitFor({state:'detached'});
    assert.ok(await action('kitty').isVisible(),'The task is not marked');
    assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.id===first).updated_at,expected.updated_at);
    await resize(280);
    const hidden=await row.locator('.row-action').evaluateAll(nodes=>nodes.filter(n=>n.hidden).map(n=>n.dataset.rowElement));
    assert.ok(hidden.length>0);
    await checkRowDecoration(row);
    await action('actions').click();
    const labels={kitty:'Start in Kitty…',copy:'Copy note',duplicate:'Duplicate task',export:'Export to Markdown…',start:'Start',delegate:'Assign to agent',done:'Complete',archive:'Delete',edit:'Edit text…',schedule:'Later or reminder…',tag:'Change tag…',preview:'Open task'};
    for(const id of hidden) assert.equal(await bar.getByRole('button',{name:labels[id],exact:true}).count(),1,`Overflow ${id} must remain reachable`);
    await page.screenshot({path:join(root,'task-actions-row-narrow.png')});
    // The same reflow runs when a live tag count changes the available width.
    await resize(1100);
    assert.equal(await bar.getByRole('button').count(),1,'Only Close remains when all actions fit inline');
    assert.ok(await bar.getByRole('button',{name:'Close task actions'}).evaluate(b=>b===document.activeElement));
    await resize(280);
    for(const id of hidden) assert.ok(await bar.getByRole('button',{name:labels[id],exact:true}).isVisible());
    await page.keyboard.press('Escape');
    await openSettings();
    assert.ok(await settings.evaluate(n=>n.scrollWidth<=n.clientWidth),'280px settings must not clip horizontally');
    await page.screenshot({path:join(root,'task-actions-settings-narrow.png')});
    await remove('Actions button'); await save();
    await row.locator('[data-overflow-menu]').click(); assert.ok(await bar.isVisible()); await page.keyboard.press('Escape');
    await resize(1100); assert.deepEqual(await liveOrder(),untagged.filter(id=>id!=='actions'));
    assert.equal(await row.locator('[data-overflow-menu]').isVisible(),false);
    await row.locator('.task-title').click({button:'right'}); assert.ok(await bar.isVisible());
    assert.deepEqual(await bar.getByRole('button').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('aria-label'))),['Close task actions']);
    await page.keyboard.press('Escape');
    // Changes on every tab discard together, and resets remain state-local.
    await openSettings();
    for(const name of stateTabs) {
      await tab(name).click(); await resetActions(settings,name);
      await remove('Open task');
    }
    await closeSettings(page,true);
    assert.deepEqual((await load()).in_progress,defaults.in_progress);
    assert.deepEqual((await load()).marked,defaults.marked);
    assert.deepEqual(idle((await load()).active.row),customRow); assert.deepEqual((await load()).active.shown,{actions:false});
    assert.deepEqual((await load()).assigned,defaults.assigned);
    await openSettings();
    for(const name of stateTabs) {
      await tab(name).click(); await resetActions(settings,name);
    }
    await tab('In progress').click(); await add('Reset progress');
    await settings.getByRole('checkbox',{name:'Show Start in Kitty… in menu',exact:true}).uncheck();
    await tab('Marked for deletion').click(); await add('Copy note');
    await settings.getByRole('checkbox',{name:'Show Complete in menu',exact:true}).uncheck();
    await tab('Not started').click(); assert.deepEqual(await rowOrder(),previewRow('start')); await save();
    assert.deepEqual((await load()).in_progress.row,joined(defaultRow('done'),'start'));
    const progressRow=page.locator(`[data-id="${progress}"]`);
    await checkRowDecoration(progressRow);
    assert.match(await progressRow.locator('[data-row-element="start"]').getAttribute('title'),/: Reset progress;/);
    const completeId=call('add',{text:'Complete with the in-progress row button',tag:null}).id;
    const completeTask=call('snapshot',{view:'active'}).notes.find(n=>n.id===completeId);
    call('transition',{id:completeId,revision:completeTask.updated_at,state:'active',action:'start'});
    const completeRow=page.locator(`[data-id="${completeId}"]`); await completeRow.waitFor();
    // At rest the button shows a ring for "started"; its checkmark appears on hover or keyboard focus.
    const complete=completeRow.locator('[data-row-element="done"]'), ring=()=>complete.locator('img').evaluate(n=>getComputedStyle(n).content.includes('task-ring-symbolic.svg'));
    await page.mouse.move(0,0); assert.equal(await ring(),true);
    assert.equal(await complete.getAttribute('aria-checked'),'mixed'); assert.match(await complete.getAttribute('title'),/: Complete; right-click reset$/);
    await complete.focus(); await page.keyboard.press('Shift+Tab'); assert.equal(await ring(),true);
    await page.keyboard.press('Tab'); assert.ok(await complete.evaluate(n=>n===document.activeElement)); assert.equal(await ring(),false);
    await complete.evaluate(n=>n.blur()); assert.equal(await ring(),true);
    await complete.hover(); assert.equal(await ring(),false);
    await complete.click(); await completeRow.and(page.locator('.undoable')).waitFor();
    await skipUndo(page); await completeRow.waitFor({state:'detached'});
    // A task completed elsewhere leaves with a checkmark, not the ring.
    const elsewhere=call('add',{text:'Complete elsewhere',tag:null}).id, revision=()=>call('snapshot',{view:'active'}).notes.find(n=>n.id===elsewhere).updated_at;
    call('transition',{id:elsewhere,revision:revision(),state:'active',action:'start'});
    await page.locator(`[data-id="${elsewhere}"] .in-progress-check`).first().waitFor(); await page.mouse.move(0,0);
    const leaving=page.waitForFunction(id=>{
      const button=document.querySelector(`[data-id="${id}"] [data-row-element="done"][aria-checked="true"]`);
      return button && getComputedStyle(button.querySelector('img')).content;
    },elsewhere);
    call('transition',{id:elsewhere,revision:revision(),state:'in_progress',action:'done'});
    assert.doesNotMatch(await (await leaving).jsonValue(),/task-ring-symbolic/);
    assert.equal(call('snapshot',{view:'archive'}).notes.find(n=>n.id===completeId).state,'done');
    await action('start').click({button:'right'});
    assert.ok(await row.evaluate(n=>n.classList.contains('marked')));
    await checkRowDecoration(row);
    assert.match(await action('unmark').getAttribute('title'),/: Cancel deletion mark;/);
    await action('copy').click(); assert.ok(await row.evaluate(n=>n.classList.contains('marked')),'Copy must not confirm deletion');
    await action('actions').click();
    assert.equal(await bar.getByRole('button',{name:'Complete',exact:true}).count(),0);
    assert.equal(await bar.getByRole('button',{name:'Cancel deletion mark',exact:true}).count(),1);
    await page.keyboard.press('Escape');
    await page.screenshot({path:join(root,'task-actions-marked-row.png')});
    await action('unmark').click(); assert.equal(await row.evaluate(n=>n.classList.contains('marked')),false);
    await openSettings();
    // One state's row and menu apply to the others, which keep their own first button; Reset all restores every state.
    await tab('Not started').click(); await add('Copy note');
    await settings.getByRole('checkbox',{name:'Show Edit text… in menu',exact:true}).uncheck();
    await settings.getByRole('button',{name:'Apply to all states…',exact:true}).click();
    await page.getByRole('dialog',{name:'Apply to all states',exact:true}).getByRole('button',{name:'Apply to all states',exact:true}).click();
    await tab('Assigned to manager').click(); assert.deepEqual(await rowOrder(),joined(previewRow('start','assigned'),'copy'));
    assert.equal(await settings.getByRole('checkbox',{name:'Show Edit text… in menu',exact:true}).isChecked(),false);
    await tab('In progress').click(); assert.deepEqual(await rowOrder(),joined(previewRow('done','in_progress'),'copy'));
    assert.equal(await settings.getByRole('checkbox',{name:'Show Start in Kitty… in menu',exact:true}).isChecked(),true);
    await tab('Marked for deletion').click(); assert.deepEqual(await rowOrder(),joined(previewRow('unmark','marked'),'copy'));
    assert.equal(await settings.getByRole('checkbox',{name:'Show Edit text… in menu',exact:true}).isChecked(),false);
    await page.screenshot({path:join(root,'task-actions-applied.png')});
    await settings.getByRole('button',{name:'Restore default actions for all states…',exact:true}).click();
    await page.getByRole('dialog',{name:'Reset all states',exact:true}).getByRole('button',{name:'Reset all states',exact:true}).click();
    await save(); assert.deepEqual(await load(),defaults);
    await app.evaluate(({BrowserWindow},bounds)=>BrowserWindow.getAllWindows()[0].setBounds(bounds),geometry);
  }
  {
    const preview = await openPreview(() => page.locator(`[data-id="${first}"]`).getByRole('button',{name:'Open task',exact:true}).click());
    assert.equal(await page.evaluate(()=>window.compromised),undefined);
    assert.equal(await preview.locator('img[src^="http"]').count(),0);
    await page.screenshot({path:join(root,'preview.png')});
    await dismissPreview(preview);
  }
  }
  if (runs('settings')) {
  await setAutosave(page,false); // The Save buttons come first.
  // Composer preference: native settings, new-draft lifecycle, source styling and recovery.
  {
    const composer = page.getByRole('textbox',{name:'Add a task…',exact:true});
    const settings = page.locator('#settings-pane-editor');
    const open = () => openSettingsTab(page,'editor');
    // Saved from the keyboard: the button is disabled meanwhile, and focus must stay in the page.
    const save = async () => {
      await settings.getByRole('button',{name:'Save new task editor settings',exact:true}).focus(); await page.keyboard.press('Enter'); await settingsSaved(page,'Editor');
      await page.waitForFunction(()=>document.querySelector('.settings-page')?.contains(document.activeElement));
      await closeSettings(page);
    };
    const waitSavedDraft = async text => {
      for(let i=0;i<200;i++) {
        if((await page.evaluate(()=>window.pinote.loadState())).draft===text) return;
        await page.waitForTimeout(10);
      }
      assert.fail('Composer draft did not reach the saved state');
    };
    const geometry = await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getBounds());
    await composer.fill('Existing plain draft');
    await open(); assert.equal(await settings.getByRole('checkbox',{name:'Start as Markdown',exact:true}).isChecked(),false);
    await settings.getByRole('checkbox',{name:'Start as Markdown',exact:true}).check();
    // An unsaved change marks its tab and survives a visit to another one.
    await page.locator('#settings-tab-kitty').click(); assert.equal(await settings.isHidden(),true);
    await page.locator('#settings-tab-editor').click();
    assert.equal(await settings.getByRole('checkbox',{name:'Start as Markdown',exact:true}).isChecked(),true);
    assert.equal(await page.locator('#settings-tab-editor').getAttribute('aria-label'),'Editor, unsaved changes');
    await closeSettings(page,true);
    assert.equal((await page.evaluate(()=>window.pinote.loadState())).composerStartAsMarkdown,undefined,'Closing settings discards unsaved changes');
    await open(); await settings.getByRole('checkbox',{name:'Start as Markdown',exact:true}).check(); await save();
    assert.equal(await sourceValue(composer),'Existing plain draft','Enabling must preserve unfinished text');
    await composer.fill(''); await open(); await save();
    assert.equal(await sourceValue(composer),'# ');
    await composer.press('Enter');
    assert.equal(await sourceValue(composer),'# ','A starter-only draft must not submit');
    await page.keyboard.type('Markdown from the first character');
    assert.equal(await sourceValue(composer),'# Markdown from the first character','Typing starts after the marker');
    await composer.locator('.source-heading').first().waitFor();
    await composer.press('Shift+Enter'); await page.keyboard.type('A first bullet');
    assert.equal(await sourceValue(composer),'# Markdown from the first character\n- A first bullet');
    await page.screenshot({path:join(root,'composer-markdown.png')});
    await composer.press('Enter');
    await page.locator('.task-title').filter({hasText:/^Markdown from the first character$/}).waitFor();
    await page.waitForFunction(()=>document.querySelector('#draft')?.textContent==='# ');
    const created = call('snapshot',{view:'active'}).notes.find(n=>n.text.startsWith('# Markdown from the first character'));
    assert.equal(created.text,'# Markdown from the first character\n- A first bullet');
    await waitSavedDraft('# ');
    await page.reload(); await composer.waitFor();
    assert.equal(await sourceValue(composer),'# ','The setting and fresh starter survive reload');
    await open(); assert.equal(await settings.getByRole('checkbox',{name:'Start as Markdown',exact:true}).isChecked(),true);
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setBounds({x:20,y:20,width:280,height:300}));
    await page.waitForFunction(()=>innerWidth===280);
    assert.ok(await settings.evaluate(n=>n.scrollWidth<=n.clientWidth),'Input settings must fit narrow windows');
    assert.deepEqual(await settings.locator('.toolbar-settings-list .action-name > span').evaluateAll(names=>names.filter(({firstChild:text})=>{
      const range=document.createRange();
      return [...text.data.matchAll(/\S+/g)].some(({0:word,index})=>{ range.setStart(text,index); range.setEnd(text,index+word.length); return range.getClientRects().length>1; });
    }).map(name=>name.textContent)),[],'Toolbar item names wrap only between words in narrow windows');
    const sidebar = page.getByRole('tablist',{name:'Settings sections'});
    assert.equal(await sidebar.getAttribute('aria-orientation'),'vertical');
    assert.ok(await sidebar.evaluate(n=>n.scrollHeight>n.clientHeight && n.getBoundingClientRect().right<=document.querySelector('#settings-pane-editor').getBoundingClientRect().left));
    assert.ok(await sidebar.locator('#settings-tab-editor span').isHidden());
    assert.equal(await page.getByRole('heading',{name:'Settings',exact:true}).count(),1,'Keep the Settings heading accessible in the icon-only sidebar');
    await sidebar.getByRole('tab',{name:'Editor',exact:true}).press('End');
    for (const [key,id] of [['ArrowDown','tags'],['ArrowUp','phone']]) {
      await page.keyboard.press(key);
      assert.ok(await sidebar.locator(`#settings-tab-${id}[aria-selected="true"]`).evaluate(tab=>{
        const box=tab.getBoundingClientRect(), list=tab.parentElement.getBoundingClientRect();
        return tab===document.activeElement && box.top>=list.top && box.bottom<=list.bottom;
      }),`The ${id} tab should be focused and scrolled into view`);
    }
    await sidebar.getByRole('tab',{name:'Editor',exact:true}).click();
    await page.screenshot({path:join(root,'composer-settings-narrow.png')});
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setBounds({x:20,y:20,width:520,height:400}));
    await page.screenshot({path:join(root,'composer-settings.png')});
    const handles = settings.locator('.toolbar-settings-list .action-drag');
    const style = settings.getByLabel('New-task tag style',{exact:true});
    for (const [width,height,pinned] of [[399,480,false],[400,986,true],[520,400,false]]) {
      await app.evaluate(({BrowserWindow},size)=>BrowserWindow.getAllWindows()[0].setBounds({x:20,y:20,...size}),{width,height});
      await page.waitForFunction(size=>innerWidth===size.width&&innerHeight===size.height,{width,height});
      assert.equal(await style.evaluate(node=>{
        const name=node.closest('.action-setting').querySelector('.action-name').getBoundingClientRect();
        return node.getBoundingClientRect().top>=name.bottom;
      }),width<400,`Style below the name at ${width} px`);
      await handles.last().evaluate(node=>node.scrollIntoView({block:'end'}));
      assert.equal(await settings.evaluate(pane=>{
        const frame=pane.getBoundingClientRect(), preview=pane.querySelector('.toolbar-preview').getBoundingClientRect();
        return preview.top>=frame.top && preview.bottom<=frame.bottom;
      }),pinned,`Toolbar preview above a scrolled list at ${width} × ${height}`);
      assert.ok(await handles.first().evaluate(node=>{
        node.scrollIntoView();
        const {x,y,width,height}=node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(x+width/2,y+height/2));
      }),`Toolbar item clear of the preview at ${width} × ${height}`);
    }
    await settings.getByRole('checkbox',{name:'Start as Markdown',exact:true}).uncheck(); await save();
    assert.equal(await sourceValue(composer),'','Disabling clears only the untouched starter');
    await waitSavedDraft('');
    await page.reload(); await composer.waitFor();
    assert.equal((await page.evaluate(()=>window.pinote.loadState())).composerStartAsMarkdown,false);
    assert.equal(await sourceValue(composer),'');
    await page.waitForFunction(()=>document.activeElement?.id==='draft');
    // Editor at top: editor and toolbar, in-progress tasks, then the rest; kept across a reload.
    const order = () => page.evaluate(()=>[...document.querySelectorAll('#checklist,.filter-bar,#ordinary,#pinned,#composer')].map(n=>n.id||n.className).join());
    const atTop = settings.getByRole('checkbox',{name:'Editor at top',exact:true});
    assert.equal(await order(),'checklist,filter-bar,ordinary,pinned,composer');
    await open(); await atTop.check(); await save();
    assert.equal(await order(),'composer,checklist,filter-bar,pinned,ordinary');
    // Start-up focuses the editor last: Settings opened earlier would lose the focus to it.
    await page.reload(); await page.waitForFunction(()=>document.activeElement?.id==='draft');
    assert.equal(await order(),'composer,checklist,filter-bar,pinned,ordinary','The position survives reload');
    await page.screenshot({path:join(root,'composer-top.png')});
    await open(); await atTop.uncheck(); await save();
    assert.equal(await order(),'checklist,filter-bar,ordinary,pinned,composer');
    await composer.fill('Current plain behavior'); await composer.press('Shift+Enter');
    assert.equal(await sourceValue(composer),'# Current plain behavior\n- ','Off preserves the existing first-newline behavior');
    await composer.fill(''); await waitSavedDraft('');
    call('transition',{id:created.id,revision:created.updated_at,state:created.state,action:'rm'});
    await page.locator(`[data-id="${created.id}"]`).waitFor({state:'detached'});
    await app.evaluate(({BrowserWindow},bounds)=>BrowserWindow.getAllWindows()[0].setBounds(bounds),geometry);
    // Keep this preference workflow's draft history out of the existing undo regression.
    await page.reload(); await page.locator('.task-row').first().waitFor();
  }
  // Templates: created in Settings, picked from the toolbar into the composer, then updated and deleted.
  {
    const composer = page.getByRole('textbox',{name:'Add a task…',exact:true});
    const pane = page.locator('#settings-pane-templates'), list = pane.getByRole('group',{name:'Templates',exact:true});
    const text = pane.getByRole('textbox',{name:'Template text',exact:true});
    const menu = page.getByRole('dialog',{name:'Template',exact:true}), replace = page.getByRole('dialog',{name:'Replace draft?',exact:true});
    const saved = async () => (await page.evaluate(()=>window.pinote.loadState())).templates;
    const bug = {name:'Bug report',text:'# Bug report\n- Steps to reproduce\n- Expected'};
    assert.equal(await sourceValue(composer),'');
    await page.getByRole('button',{name:'Insert template',exact:true}).click();
    await menu.getByText('No templates yet.',{exact:true}).waitFor();
    await menu.getByRole('button',{name:'New template…',exact:true}).click();
    await pane.getByRole('heading',{name:'New template',exact:true}).waitFor();
    assert.ok(await text.evaluate(n=>n===document.activeElement),'New template… focuses the title');
    assert.equal(await sourceValue(text),'# ');
    await page.keyboard.type(bug.name); await page.keyboard.press('Enter');
    await page.keyboard.type('Steps to reproduce'); await page.keyboard.press('Enter');
    await page.keyboard.type('Expected'); await page.keyboard.press('Enter');
    assert.equal(await sourceValue(text),bug.text+'\n- ','Enter starts and continues the list');
    await page.keyboard.press('Enter');
    assert.equal(await sourceValue(text),bug.text+'\n','Enter on an empty bullet ends the list');
    await page.keyboard.press('Backspace');
    assert.equal(await page.locator('#settings-tab-templates').getAttribute('aria-label'),'Templates, unsaved changes');
    await text.press('Control+s'); await settingsSaved(page,'Templates');
    assert.deepEqual(await saved(),[bug],'Ctrl+S uses the task title as the template name');
    await pane.getByRole('heading',{name:bug.name,exact:true}).waitFor();
    await searchListKeys(page,pane.getByRole('searchbox',{name:'Find template',exact:true}),list,true);
    assert.equal(await page.locator('#settings-tab-templates').getAttribute('aria-label'),'Templates');
    // Invalid input is reported and not saved; unsaved edits ask before another template replaces them.
    await pane.getByRole('button',{name:'New template',exact:true}).click();
    await text.fill('# BUG REPORT ');
    await pane.getByRole('button',{name:'Save template',exact:true}).click();
    await pane.getByText('A template named “BUG REPORT” already exists.',{exact:true}).waitFor();
    assert.deepEqual(await saved(),[bug]);
    await list.getByRole('button',{name:bug.name,exact:true}).click();
    await page.getByRole('dialog',{name:'Discard changes?',exact:true}).getByRole('button',{name:'Discard changes',exact:true}).click();
    await pane.getByRole('heading',{name:bug.name,exact:true}).waitFor();
    assert.equal(await list.getByRole('button',{name:bug.name,exact:true}).getAttribute('aria-pressed'),'true');
    assert.equal(await sourceValue(text),bug.text);
    await closeSettings(page);
    // An empty composer is prefilled silently, with the cursor at the end of the first line.
    await page.getByRole('button',{name:'Insert template',exact:true}).click();
    await menu.getByRole('group',{name:'Templates',exact:true}).getByRole('button',{name:bug.name,exact:true}).click();
    await menu.waitFor({state:'detached'});
    assert.equal(await sourceValue(composer),bug.text);
    await page.keyboard.type(' crash');
    const edited = '# Bug report crash\n- Steps to reproduce\n- Expected';
    assert.equal(await sourceValue(composer),edited);
    // Other text asks first, from the keyboard: Cancel keeps it, Replace swaps it.
    for (const [choice, expected] of [['Cancel',edited],['Replace draft',bug.text]]) {
      await page.getByRole('button',{name:'Insert template',exact:true}).click();
      await page.keyboard.type('bug'); await page.keyboard.press('Enter');
      await replace.getByText('The input already has text. Replace it with “Bug report”?',{exact:true}).waitFor();
      await replace.getByRole('button',{name:choice,exact:true}).click();
      await replace.waitFor({state:'detached'});
      assert.equal(await sourceValue(composer),expected);
      assert.ok(await composer.evaluate(n=>n===document.activeElement),'Focus returns to the composer');
    }
    assert.equal(call('snapshot',{view:'active'}).notes.some(n=>n.text.startsWith('# Bug')),false,'Templates create nothing until submitted');
    // With a new-task tag, a template shows when its title was last added with that tag.
    {
      const row = menu.getByRole('group',{name:'Templates',exact:true}).getByRole('button',{name:bug.name,exact:true});
      const uses = row.locator('.template-used'), open = () => page.getByRole('button',{name:'Insert template',exact:true}).click();
      const tagButton = page.locator('#toolbar .creation-tag');
      const {id} = call('add',{text:bug.text,tag:'Work'});
      await tagButton.click({button:'right'}); await open(); await row.waitFor();
      assert.equal(await uses.count(),0,'No tag shows no use'); await page.keyboard.press('Escape');
      await tagButton.click(); await page.locator('.tag-choice[data-tag="Work"]').click();
      await open(); await uses.waitFor(); await page.waitForTimeout(100);
      assert.match(await uses.innerText(),/^(just now|1m ago)$/); assert.equal(await uses.count(),1);
      assert.match(await row.getAttribute('title'),/^Bug report\nLast used for Work: /);
      if (process.env.TEMPLATE_SHOT) await page.screenshot({path:process.env.TEMPLATE_SHOT});
      await page.keyboard.type('bug'); assert.equal(await uses.count(),1,'Searching keeps the time');
      await page.keyboard.press('Escape'); await menu.waitFor({state:'detached'});
      await tagButton.click({button:'right'});
      const task = call('snapshot',{view:'active'}).notes.find(n=>n.id===id);
      call('transition',{id,revision:task.updated_at,state:'active',action:'rm'});
      await page.locator(`[data-id="${id}"]`).waitFor({state:'detached'});
    }
    // A hand-edited CRLF template is inserted with the editor's line endings.
    await composer.fill('');
    for(let i=0;i<200&&(await page.evaluate(()=>window.pinote.loadState())).draft!=='';i++) await page.waitForTimeout(10);
    const legacy = {name:'Bug report',text:'# Bug:\r\n- Steps to reproduce'};
    await page.evaluate(async template=>{ const state=await window.pinote.loadState(); await window.pinote.saveState({...state,templates:[template]}); },legacy);
    await page.reload(); await page.waitForFunction(()=>document.querySelector('#draft')?.getAttribute('aria-readonly')==='false');
    await page.getByRole('button',{name:'Insert template',exact:true}).click(); await page.keyboard.press('Enter');
    await menu.waitFor({state:'detached'}); await page.keyboard.type(' crash');
    assert.equal(await sourceValue(composer),'# Bug: crash\n- Steps to reproduce');
    // Right-click opens Settings on that template: update, then delete after confirming.
    await page.getByRole('button',{name:'Insert template',exact:true}).click();
    await menu.getByRole('button',{name:bug.name,exact:true}).click({button:'right'});
    await pane.getByRole('heading',{name:bug.name,exact:true}).waitFor();
    assert.equal(await sourceValue(text),'# Bug:\n- Steps to reproduce');
    await text.press('Control+s'); await settingsSaved(page,'Templates');
    assert.deepEqual(await saved(),[legacy],'Saving without edits preserves the old name and line endings');
    await text.press('Control+End'); await text.press('Enter'); await page.keyboard.type('Expected');
    await pane.getByRole('button',{name:'Save template',exact:true}).click();
    await settingsSaved(page,'Templates');
    assert.deepEqual(await saved(),[{name:'Bug:',text:'# Bug:\n- Steps to reproduce\n- Expected'}],'Editing an older template adopts its title');
    await pane.getByRole('button',{name:'Delete template…',exact:true}).click();
    await page.getByRole('dialog',{name:'Delete template?',exact:true}).getByRole('button',{name:'Delete template',exact:true}).click();
    await list.getByText('No templates. Use + to add one.',{exact:true}).waitFor();
    await page.getByRole('dialog',{name:'Delete template?',exact:true}).waitFor({state:'detached'});
    assert.ok(await pane.getByRole('button',{name:'New template',exact:true}).evaluate(n=>n===document.activeElement),'Deleting the last template focuses +');
    assert.deepEqual(await saved(),[]);
    await closeSettings(page); await menu.waitFor({state:'detached'});
    await composer.fill('');
  }
  // A real persisted start precedes a deliberately held Kitty launch.
  {
    const id = call('add',{text:'Immediate Kitty progress',tag:null}).id;
    const row = page.locator(`[data-id="${id}"]`); await row.waitFor();
    const before = call('snapshot',{view:'active'}).notes.find(n=>n.id===id);
    await app.evaluate(({ipcMain,dialog},directory)=>{
      const original = ipcMain._invokeHandlers.get('backend'), run = ipcMain._invokeHandlers.get('run-action'), folder = dialog.showOpenDialog;
      const probe = globalThis.__kittyStartProbe = {original,run,folder,requests:[],blockStart:true};
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[directory]});
      ipcMain.removeHandler('backend');
      ipcMain.handle('backend',(event,operation,params)=>{
        if(operation==='transition' && probe.blockStart) return {protocol:1,ok:false,error:{code:'busy',message:'Injected start rejection'}};
        return original(event,operation,params);
      });
      // Start in Kitty runs as an action of the main process: its launch is held here.
      ipcMain.removeHandler('run-action');
      ipcMain.handle('run-action',(_event,_action,target)=>{ probe.requests.push(target); return new Promise(resolve=>{probe.resolve=resolve;}); });
    },root);
    await selectTaskAction(page,id,'Start in Kitty…');
    await page.getByText('busy: Injected start rejection',{exact:true}).waitFor();
    assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.id===id).updated_at,before.updated_at);
    assert.equal(await app.evaluate(()=>globalThis.__kittyStartProbe.requests.length),0,'A failed start must not launch Kitty');
    await page.getByRole('button',{name:'Dismiss notice',exact:true}).click();
    await app.evaluate(()=>{globalThis.__kittyStartProbe.blockStart=false;});
    await selectTaskAction(page,id,'Start in Kitty…');
    for(let i=0;i<100;i++) { if(await app.evaluate(()=>globalThis.__kittyStartProbe.requests.length)===1) break; await page.waitForTimeout(20); }
    const started = call('snapshot',{view:'active'}).notes.find(n=>n.id===id);
    assert.equal(started.state,'in_progress'); assert.notEqual(started.updated_at,before.updated_at);
    assert.equal(await app.evaluate(()=>globalThis.__kittyStartProbe.requests[0].revision),started.updated_at,'Launch uses the committed revision');
    assert.ok(await row.evaluate(n=>n.classList.contains('progress')),'Progress styling must precede launch completion');
    assert.equal(await row.locator('[data-row-element="done"]').count(),1,'In-progress actions must precede launch completion');
    assert.equal(await row.locator('[data-row-element="start"]').count(),0);
    await row.scrollIntoViewIfNeeded();
    await page.screenshot({path:join(root,'kitty-started-before-launch.png')});
    await app.evaluate(()=>globalThis.__kittyStartProbe.resolve({protocol:1,ok:true,result:{changed:true}}));
    await page.waitForFunction(id=>!document.querySelector(`[data-id="${id}"] [data-row-element="done"]`)?.disabled,id);
    // A tab name and draft prompt are saved here; custom-actions-e2e.mjs follows them to the launch.
    {
      const kitty = page.locator('#settings-pane-kitty'), name = kitty.getByRole('textbox',{name:'Tab name',exact:true});
      const prompt = kitty.getByRole('textbox',{name:'Draft prompt',exact:true});
      const save = kitty.getByRole('button',{name:'Save Pi settings',exact:true});
      await openSettingsTab(page,'kitty');
      await name.waitFor(); for(let i=0;i<200 && await name.isDisabled();i++) await page.waitForTimeout(10);
      assert.equal(await name.inputValue(),'{tag}{title:30}');
      assert.equal(await prompt.inputValue(),'is task clear?');
      // A placeholder chip inserts at the cursor; Discard returns to what is saved.
      await name.press('End'); await kitty.getByRole('button',{name:'Insert {id}',exact:true}).first().click();
      assert.equal(await name.inputValue(),'{tag}{title:30}{id}');
      await kitty.getByRole('button',{name:'Discard unsaved Pi changes',exact:true}).click();
      assert.equal(await name.inputValue(),'{tag}{title:30}');
      await name.fill('  '); assert.equal(await save.isDisabled(),true,'A blank tab name cannot be saved');
      await name.fill('{tag}{title}'); await prompt.fill('\u202e'); assert.equal(await save.isDisabled(),true,'A prompt with terminal controls cannot be saved');
      const shared = join(env.PI_CODING_AGENT_DIR,'pi-note.json'), before = await readFile(shared,'utf8').catch(()=>null);
      await prompt.fill('Check scope\nthen wait'); await save.click(); await settingsSaved(page,'Kitty'); await closeSettings(page);
      const saved = await page.evaluate(()=>window.pinote.loadState());
      assert.equal(saved.kittyTabTitle,'{tag}{title}'); assert.equal(saved.kittyStartPrompt,'Check scope\nthen wait');
      assert.equal(await readFile(shared,'utf8').catch(()=>null),before,'Saving Electron-only values leaves the file shared with Pi untouched');
    }
    await selectTaskAction(page,id,'Start in Kitty…');
    for(let i=0;i<100;i++) { if(await app.evaluate(()=>globalThis.__kittyStartProbe.requests.length)===2) break; await page.waitForTimeout(20); }
    assert.equal(await app.evaluate(()=>globalThis.__kittyStartProbe.requests.length),2);
    assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.id===id).updated_at,started.updated_at,'An already-started task is not started again');
    await app.evaluate(()=>globalThis.__kittyStartProbe.resolve({protocol:1,ok:false,error:{code:'busy',message:'Injected launch failure'}}));
    await page.getByText('busy: Injected launch failure',{exact:true}).waitFor();
    assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.id===id).state,'in_progress','Launch failure must not roll back progress');
    await app.evaluate(({ipcMain,dialog})=>{
      const probe=globalThis.__kittyStartProbe; ipcMain.removeHandler('backend'); ipcMain.handle('backend',probe.original); ipcMain.removeHandler('run-action'); ipcMain.handle('run-action',probe.run); dialog.showOpenDialog=probe.folder;
    });
    await page.getByRole('button',{name:'Dismiss notice',exact:true}).click();
    call('transition',{id,revision:started.updated_at,state:'in_progress',action:'rm'});
    await row.waitFor({state:'detached'});
  }
  // Autosave (Settings → Editor, default on) applies live: tabs save after a pause without Save buttons and
  // leaving saves first, asking only about what could not be saved. Off, the task editor writes only on Save.
  {
    const kitty = page.locator('#settings-pane-kitty'), name = kitty.getByRole('textbox',{name:'Tab name',exact:true});
    const prompt = kitty.getByRole('textbox',{name:'Draft prompt',exact:true}), kittySave = kitty.getByRole('button',{name:'Save Pi settings',exact:true});
    const editorPane = page.locator('#settings-pane-editor'), kittyTab = page.locator('#settings-tab-kitty');
    const autosaveBox = editorPane.getByRole('checkbox',{name:'Autosave',exact:true}), editorSave = editorPane.getByRole('button',{name:'Save new task editor settings',exact:true});
    const discard = page.getByRole('dialog',{name:'Discard changes?',exact:true}), load = () => page.evaluate(()=>window.pinote.loadState());
    const stateHas = (key, value, text) => untilInPage(page, async ({key, value}) => JSON.stringify((await window.pinote.loadState())[key]) === JSON.stringify(value), {key, value}, text);
    const openKitty = async () => { await openSettingsTab(page,'kitty'); for(let i=0;i<200 && await name.isDisabled();i++) await page.waitForTimeout(10); };
    // Off, a change waits for Save; turning Autosave on saves it and hides every Save button without reopening.
    await openKitty(); assert.ok(await kittySave.isVisible());
    await name.fill('{title}');
    await page.locator('#settings-tab-editor').click(); await autosaveBox.check(); await editorSave.click();
    await stateHas('kittyTabTitle','{title}','Turning Autosave on saves the other tabs');
    assert.equal((await load()).autosave,undefined,'On is the default and is not stored');
    await page.locator('#settings-tab-watchers').click();
    assert.ok(await page.locator('#settings-pane-watchers').getByRole('button',{name:'Save watcher settings…',exact:true}).isVisible(),'Watchers saves only after its confirmation');
    await kittyTab.click(); assert.equal(await kittySave.isVisible(),false,'No Save button with Autosave');
    await page.waitForFunction(()=>document.querySelector('#settings-tab-kitty').getAttribute('aria-label')==='Pi');
    // On, typing saves after a pause.
    await prompt.fill('Autosaved prompt'); await stateHas('kittyStartPrompt','Autosaved prompt','Typing saves after a pause');
    // An invalid value is not saved and says why; other tabs still save.
    await name.fill('  ');
    await kitty.getByText('Not saved: the tab name needs text on one line, at most 256 characters.',{exact:true}).waitFor();
    await page.waitForTimeout(900);
    assert.equal((await load()).kittyTabTitle,'{title}','An invalid value is not saved');
    assert.equal(await kittyTab.getAttribute('aria-label'),'Pi, unsaved changes');
    const markdown = editorPane.getByRole('checkbox',{name:'Start as Markdown',exact:true});
    await page.locator('#settings-tab-editor').click(); await markdown.check(); await stateHas('composerStartAsMarkdown',true,'Another tab still saves');
    await markdown.uncheck(); await stateHas('composerStartAsMarkdown',false,'A checkbox saves at once');
    // Leaving asks only about what could not be saved, then saves a pending edit instead of asking.
    await page.keyboard.press('Escape');
    await discard.getByText('Changes in Pi are not saved and will be lost.',{exact:true}).waitFor();
    await discard.getByRole('button',{name:'Discard changes',exact:true}).click(); await settingsPage(page).waitFor({state:'detached'});
    assert.equal((await load()).kittyTabTitle,'{title}');
    await openKitty(); await name.fill('{tag}{title}'); await page.keyboard.press('Escape');
    await settingsPage(page).waitFor({state:'detached'});
    assert.equal(await discard.count(),0,'A valid pending edit is not discarded');
    assert.equal((await load()).kittyTabTitle,'{tag}{title}','Leaving saves a pending edit');
    // Off, the task editor writes nothing until Save or Ctrl+S, and Escape asks before discarding.
    await setAutosave(page,false);
    const id = call('add',{text:'Saved only on request',tag:null}).id, task = () => call('snapshot',{view:'active'}).notes.find(n=>n.id===id);
    const editDialog = page.getByRole('dialog',{name:`Task ${id}`,exact:true}), text = editDialog.getByRole('textbox',{name:'Task text',exact:true});
    const saveChanges = editDialog.getByRole('button',{name:'Save changes (Ctrl+S)',exact:true});
    await page.locator(`[data-id="${id}"]`).waitFor(); await selectTaskAction(page,id,'Edit text…');
    // Short windows hide the footer hint, so its text is read.
    const hint = text => untilInPage(page, text => document.querySelector('.review-page .edit-hint')?.textContent === text, text, `The footer hint reads ${text}`);
    await editDialog.waitFor(); await hint('Ctrl+S: save · Esc: stop editing');
    assert.equal(await saveChanges.isDisabled(),true,'Nothing to save yet');
    await text.fill('Typed, not saved'); await editDialog.getByText('Unsaved changes',{exact:true}).waitFor();
    await page.waitForTimeout(900);
    assert.equal(task().text,'Saved only on request','Typing writes nothing without Autosave');
    await saveChanges.click(); await editDialog.locator('.edit-status:empty:not([data-pending])').waitFor({state:'attached'});
    assert.equal(task().text,'Typed, not saved');
    await text.fill('Saved with Ctrl+S'); await page.keyboard.press('Control+s');
    await editDialog.locator('.edit-status:empty:not([data-pending])').waitFor({state:'attached'});
    assert.equal(task().text,'Saved with Ctrl+S');
    await editDialog.getByRole('button',{name:'Change tag: No tag',exact:true}).click();
    await page.getByRole('dialog',{name:'Task tag',exact:true}).locator('[data-tag="Work"]').click();
    await editDialog.getByRole('button',{name:'Change tag: Work (not saved)',exact:true}).waitFor();
    assert.equal(task().tag,null,'A tag pick waits for Save too');
    await text.fill('Discarded text'); await page.keyboard.press('Escape');
    await discard.getByRole('button',{name:'Cancel',exact:true}).click(); await discard.waitFor({state:'detached'});
    assert.equal(await sourceValue(text),'Discarded text','Cancel returns to the editor');
    await page.keyboard.press('Escape'); await discard.getByRole('button',{name:'Discard changes',exact:true}).click();
    await editDialog.waitFor({state:'detached'});
    assert.deepEqual([task().text,task().tag],['Saved with Ctrl+S',null],'Discarding leaves the task unchanged');
    await untilInPage(page, async id => !(await window.pinote.loadState()).edits[String(id)], id, 'Discarding drops the private draft');
    // Turning Autosave on with the editor open applies at once and saves what it holds.
    await selectTaskAction(page,id,'Edit text…'); await text.fill('Saved once Autosave is on');
    await editDialog.getByRole('button',{name:'Change tag: No tag',exact:true}).click();
    await page.getByRole('dialog',{name:'Task tag',exact:true}).locator('[data-tag="Work"]').click({button:'right'});
    await page.locator('#settings-tab-editor').click(); await autosaveBox.check(); await editorSave.click();
    await settingsSaved(page,'Editor'); await closeSettings(page);
    await page.keyboard.press('Escape'); await page.getByRole('dialog',{name:'Task tag',exact:true}).waitFor({state:'detached'});
    for(let i=0;i<100 && task().text!=='Saved once Autosave is on';i++) await page.waitForTimeout(20);
    assert.equal(task().text,'Saved once Autosave is on','Turning Autosave on saves the open editor');
    await hint('Autosave · Esc: stop editing');
    assert.equal(await saveChanges.isVisible(),false,'No Save button with Autosave');
    await page.keyboard.press('Escape'); await editDialog.waitFor({state:'detached'});
    call('transition',{id,revision:task().updated_at,state:'active',action:'rm'});
    await page.locator(`[data-id="${id}"]`).waitFor({state:'detached'});
  }
  // task720: Settings → Editor chooses the toolbar's items, their order and which drop their text.
  {
    const names = () => page.locator('#toolbar > *').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')?.replace(/:.*/,'') ?? node.className));
    const pane = page.locator('#settings-pane-editor');
    const store = async () => {
      const save = pane.getByRole('button',{name:'Save new task editor settings',exact:true});
      if (await save.isVisible()) await save.click();
      await settingsSaved(page,'Editor'); await closeSettings(page);
    };
    const before = await names();
    assert.deepEqual(before,['New-task tag','Insert template','Assign next task to agent','Enter adds and starts in Kitty','Launch options · Default and presets','Recent tags','toolbar-space','Start manager','Claude usage','Filter by tag','Menu','Settings']);
    assert.equal(await page.locator('#toolbar > .toolbar-space').evaluate(node => getComputedStyle(node).getPropertyValue('app-region') || getComputedStyle(node).getPropertyValue('-webkit-app-region')),'drag','The empty space moves the window');
    await openSettingsTab(page,'editor');
    await pane.getByLabel('New-task tag style',{exact:true}).selectOption('compact');
    assert.ok(await pane.getByLabel('New-task tag style',{exact:true}).evaluate(node => node === document.activeElement),'A changed style keeps the keyboard');
    await pane.getByLabel('When to show Scheduled reminders',{exact:true}).selectOption('always');
    await pane.getByLabel('When to show Queue manager',{exact:true}).selectOption('hidden');
    await pane.getByRole('button',{name:'Reorder Scheduled reminders',exact:true}).focus();
    // From after Settings to just before the flexible space: the left group.
    for(let i=0;i<9;i++) await page.keyboard.press('ArrowUp');
    const expected = before.filter(name => name !== 'Start manager'); expected.splice(expected.indexOf('toolbar-space'),0,'Scheduled reminders');
    assert.deepEqual(await pane.getByLabel('Input and toolbar while Enter adds',{exact:true}).locator('.toolbar-preview > *').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')?.replace(/:.*/,'') ?? node.className)),expected,'The preview follows the draft');
    await store();
    assert.deepEqual(await names(),expected,'The toolbar follows the saved order and visibility');
    const stored = JSON.parse(await readFile(join(env.XDG_DATA_HOME,'pinote/electron/state.json'),'utf8')).toolbar;
    assert.deepEqual([stored.hidden.includes('manager'),stored.hidden.includes('scheduled'),stored.compact,stored.order.indexOf('scheduled')<stored.order.indexOf('space')],[true,false,['template','tag'],true],'The layout is in the state file');
    assert.equal(await page.locator('#toolbar .creation-tag > span').first().isVisible(),false);
    await page.getByRole('button',{name:'Scheduled reminders',exact:true}).click();
    const later = page.getByRole('dialog',{name:'Later',exact:true});
    await later.waitFor(); assert.ok(await later.getByRole('radio',{name:'Scheduled'}).isChecked());
    await later.getByRole('radio',{name:'No date'}).check();
    await page.getByRole('button',{name:'Scheduled reminders',exact:true,includeHidden:true}).evaluate(button=>button.click());
    assert.ok(await later.getByRole('radio',{name:'Scheduled'}).isChecked());
    await page.keyboard.press('Escape'); await later.waitFor({state:'detached'});
    await openSettingsTab(page,'editor');
    const resetToolbar = page.getByRole('dialog',{name:'Reset layout',exact:true}), previewed = () => pane.getByLabel('Input and toolbar while Enter adds',{exact:true}).locator('.toolbar-preview > *').count(), customized = await previewed();
    await pane.getByRole('button',{name:'Restore default layout…',exact:true}).click();
    await resetToolbar.getByRole('button',{name:'Cancel',exact:true}).click();
    assert.equal(await previewed(),customized,'Cancel keeps the customized toolbar');
    await pane.getByRole('button',{name:'Restore default layout…',exact:true}).click();
    await resetToolbar.getByRole('button',{name:'Reset layout',exact:true}).click();
    await store();
    assert.deepEqual(await names(),before,'Restoring the default brings the toolbar back');
    assert.equal(await page.locator('#toolbar .compact').count(),1,'Only Template has no text by default');
  }
  }
  if (runs('queue')) await checkAgentQueue();
  if (runs('tasks','editor','tags','recovery')) {
  await page.getByRole('textbox',{name:'Add a task…',exact:true}).fill('Electron lifecycle ☘\nsecond line');
  await page.keyboard.press('Enter');
  await page.locator('.task-title').filter({hasText:/^Electron lifecycle ☘$/}).waitFor();
  assert.equal(call('snapshot',{view:'active'}).notes.filter(n=>n.text==='Electron lifecycle ☘\nsecond line').length,1);
  const added = call('snapshot',{view:'active'}).notes.find(n=>n.text.startsWith('Electron lifecycle'));
  // One integrated Markdown source regression: real textbox keys, undo, paste,
  // storage, compact title, reload and explicit draft copy.
  if (runs('tasks')) {
    const checkBulletIndent = async textbox => {
      const source = '# Indentation\n- Parent\n- Child';
      await textbox.fill(source); await textbox.press('Control+End');
      await textbox.press('Tab'); await textbox.press('Tab');
      assert.equal(await sourceValue(textbox),'# Indentation\n- Parent\n    - Child');
      assert.equal(await textbox.evaluate(node=>node===document.activeElement),true,'Indenting must retain editor focus');
      await textbox.press('Control+z');
      assert.equal(await sourceValue(textbox),'# Indentation\n- Parent\n  - Child','Each indentation level is independently undoable');
      await textbox.press('Control+y');
      await textbox.press('Backspace');
      assert.equal(await sourceValue(textbox),'# Indentation\n- Parent\n    - Chil','Backspace inside text deletes normally');
      for(let i=0;i<4;i++) await textbox.press('ArrowLeft');
      await textbox.press('Backspace');
      assert.equal(await sourceValue(textbox),'# Indentation\n- Parent\n  - Chil');
      await textbox.press('Backspace');
      assert.equal(await sourceValue(textbox),'# Indentation\n- Parent\n- Chil','Outdenting must preserve the bullet');
      await textbox.press('Backspace');
      assert.equal(await sourceValue(textbox),'# Indentation\n- Parent\nChil','Only the top-level Backspace removes the marker');
      await textbox.press('Control+z');
      assert.equal(await sourceValue(textbox),'# Indentation\n- Parent\n- Chil','Marker removal is undoable');
      await textbox.fill('  - '); await textbox.press('Control+End');
      await textbox.press('Backspace'); assert.equal(await sourceValue(textbox),'- ');
      await textbox.press('Backspace'); assert.equal(await sourceValue(textbox),'');
      await textbox.fill('\t- Imported');
      assert.equal(await sourceValue(textbox),'\t- Imported','Loading preserves existing tabs');
      await textbox.press('Control+End'); await textbox.press('Tab');
      assert.equal(await sourceValue(textbox),'    - Imported','Indent commands use two spaces, never tabs');
      await textbox.press('Shift+Tab');
      assert.equal(await textbox.evaluate(node=>node===document.activeElement),false,'Shift+Tab remains available for focus navigation');
      await textbox.fill('# Colon\n- Parent:  '); await textbox.press('Control+End');
      await textbox.press('Shift+Enter'); await page.keyboard.type('Child');
      await textbox.press('Shift+Enter'); await textbox.press('Shift+Enter');
      assert.equal(await sourceValue(textbox),'# Colon\n- Parent:\n  - Child\n- ','A colon nests the next bullet without trailing spaces; an empty nested bullet steps out one level');
      await textbox.press('Shift+Enter'); await page.keyboard.type('Plain:'); await textbox.press('Shift+Enter');
      assert.equal(await sourceValue(textbox),'# Colon\n- Parent:\n  - Child\nPlain:\n- ','A plain line ending with a colon starts a list');
      await textbox.fill('```\nkey:'); await textbox.press('Control+End'); await textbox.press('Shift+Enter');
      assert.equal(await sourceValue(textbox),'```\nkey:\n','Fenced code keeps plain newlines');
      await textbox.fill('# Bullet indentation\n- Parent\n- Child');
      await textbox.press('Control+End'); await textbox.press('Tab');
      await textbox.press('Shift+Enter'); await page.keyboard.type('Grandchild');
      await textbox.press('Tab');
      assert.equal(await sourceValue(textbox),'# Bullet indentation\n- Parent\n  - Child\n    - Grandchild');
    };
    const composer = page.getByRole('textbox',{name:'Add a task…',exact:true});
    await composer.press('Control+z');
    assert.equal(await sourceValue(composer),'','Undo must not resurrect a submitted task');
    await composer.fill('Plain heading');
    await composer.press('End');
    await composer.press('Shift+Enter');
    assert.equal(await sourceValue(composer),'# Plain heading\n- ');
    await composer.press('Control+z');
    assert.equal(await sourceValue(composer),'Plain heading','Auto-prefix must undo with its newline');
    await composer.press('Control+y');
    assert.equal(await sourceValue(composer),'# Plain heading\n- ');
    await page.keyboard.type('first');
    await composer.press('Shift+Enter');
    assert.equal(await sourceValue(composer),'# Plain heading\n- first\n- ');
    await composer.press('Shift+Enter');
    assert.equal(await sourceValue(composer),'# Plain heading\n- first\n');
    await page.keyboard.type('ordinary');
    await composer.press('Shift+Enter');
    assert.equal(await sourceValue(composer),'# Plain heading\n- first\nordinary\n');
    await composer.fill('**Bold heading**');
    await composer.press('End'); await composer.press('Shift+Enter');
    assert.equal(await sourceValue(composer),'# **Bold heading**\n- ');
    await composer.fill('# Title\n  - first tail');
    await composer.press('Control+End');
    for (let i=0;i<4;i++) await composer.press('ArrowLeft');
    await composer.press('Shift+Enter');
    assert.equal(await sourceValue(composer),'# Title\n  - first \n  - tail','Splitting an indented bullet retains its marker and tail');
    await composer.fill('# Title\n  - first\nplain'); await composer.press('Control+End'); await composer.press('Home');
    await page.keyboard.type('#');
    assert.equal(await sourceValue(composer),'# Title\n  - first\n## plain','# at a line start makes a second-level heading');
    await page.keyboard.type('##'); await composer.press('Backspace');
    assert.equal(await sourceValue(composer),'# Title\n  - first\n### plain','# adds a heading level and Backspace removes one');
    await composer.press('ArrowRight'); await composer.press('ArrowRight');
    await composer.press('Tab'); await composer.press('Home'); await composer.press('Tab');
    assert.equal(await sourceValue(composer),'# Title\n  - first\n##### plain','Tab anywhere on a heading line adds a level');
    await composer.press('Tab'); await composer.press('Tab'); await page.keyboard.type('x');
    assert.equal(await sourceValue(composer),'# Title\n  - first\nx###### plain','Tab stops at six levels, keeps focus and leaves a caret at the line start there');
    for (let i=0;i<4;i++) await composer.press('Control+z');
    assert.equal(await sourceValue(composer),'# Title\n  - first\n### plain','Each Tab level is undoable');
    await composer.fill('# Title\n<!--\n## draft\n-->\n> ## quote'); await composer.press('Control+End'); await composer.press('Tab');
    await composer.press('ArrowUp'); await composer.press('ArrowUp'); await composer.press('Tab');
    assert.equal(await sourceValue(composer),'# Title\n<!--\n## draft\n-->\n> ### quote','Tab follows the parser: a quoted heading gains a level, heading-like text in an HTML comment does not');
    await composer.fill('# Title\n  - first\n### plain');
    await composer.press('ArrowUp'); await composer.press('Home'); await page.keyboard.type('#x');
    assert.equal(await sourceValue(composer),'# Title\n## xfirst\n### plain','# before a bullet replaces it, at any indent');
    await composer.press('Control+End'); await composer.press('Shift+Enter'); await page.keyboard.type('#');
    assert.equal(await sourceValue(composer),'# Title\n## xfirst\n### plain\n### ','# in an empty bullet makes a heading at the level of the heading above');
    await page.keyboard.type('-');
    assert.equal(await sourceValue(composer),'# Title\n## xfirst\n### plain\n- ','- in an empty heading makes a bullet');
    await page.keyboard.type('#');
    await composer.press('Backspace'); await composer.press('Backspace');
    assert.equal(await sourceValue(composer),'# Title\n## xfirst\n### plain\n','Backspace after ## removes the marker');
    await composer.press('Control+z'); await composer.press('Control+z'); await composer.press('Control+z');
    assert.equal(await sourceValue(composer),'# Title\n## xfirst\n### plain\n- ','Each heading step is undoable');
    await page.keyboard.type('5'); await composer.press('ArrowLeft'); await page.keyboard.type('#');
    assert.equal(await sourceValue(composer),'# Title\n## xfirst\n### plain\n- #5','# before bullet text is typed as it is');
    await composer.fill('# Title\n```\nx'); await composer.press('Control+End'); await composer.press('Home'); await page.keyboard.type('#');
    await composer.press('ArrowUp'); await composer.press('Home'); await page.keyboard.type('#');
    assert.equal(await sourceValue(composer),'# Title\n#```\n#x','Fenced code keeps a typed #');
    await composer.fill('# Title'); await composer.press('Control+End'); await composer.press('Shift+Enter');
    // User-configured prompt folders need not be under the Pi agent directory.
    const prompts = join(root,'my-prompts');
    await mkdir(prompts);
    await mkdir(join(env.PI_CODING_AGENT_DIR,'prompts'),{recursive:true});
    await writeFile(join(env.PI_CODING_AGENT_DIR,'settings.json'),JSON.stringify({prompts:[prompts]}));
    await writeFile(join(env.PI_CODING_AGENT_DIR,'prompts','audit.md'),'Audit the diff');
    for (const [name,text] of [['go','Private template text'],['guide','---\nargument-hint: "[--short] [topic]"\n---\nPrivate template text']]) await writeFile(join(prompts,name+'.md'),text);
    // Run times follow the selected tag (including No tag), not the global order of saved prompts.
    const { LocalStore } = await import('../../pi/extension/local-store.ts');
    const database = call('handshake',{}).database;
    for (const [task,command,hours,queued] of [[added.id,'go',6,false],[added.id,'go',3,false],[progress,'go',1,false],[added.id,'audit',2,true]]) {
      LocalStore.recordCommand(database,{id:'prompt-'+hours,task,command,args:'',started:Date.now()-hours*3600e3,queued});
    }
    const menu = page.getByRole('listbox',{name:'Completions'}), options = menu.getByRole('option').locator('.cm-completionLabel');
    call('create_tag',{name:'Prompts',folder:null});
    await page.getByRole('button',{name:'New-task tag: No tag',exact:true}).click();
    await page.getByRole('dialog',{name:'New-task tag',exact:true}).locator('[data-tag="Prompts"]').click();
    await composer.press('Control+End'); await page.keyboard.type('/');
    await menu.getByRole('option',{name:'/go No run recorded'}).waitFor();
    // Another client can clear the tag while the same completion list is still open.
    call('delete_tag',{name:'Prompts'});
    await page.getByRole('button',{name:'New-task tag: No tag',exact:true}).waitFor();
    for (const name of ['/audit May have run ~2h ago','/go Last run 3h ago','/guide [--short] [topic] No run recorded']) {
      await menu.getByRole('option',{name}).waitFor();
    }
    assert.deepEqual(await options.allTextContents(),['/audit','/go','/guide']);
    await page.keyboard.type('g');
    assert.deepEqual(await options.allTextContents(),['/go','/guide']);
    await composer.press('ArrowDown'); await composer.press('Tab');
    await menu.waitFor({state:'hidden'});
    assert.equal(await sourceValue(composer),'# Title\n/guide','Tab completes the command in place of an automatic bullet');
    const hint = composer.locator('.argument-hint');
    assert.equal(await hint.textContent(),' [--short] [topic]','A chosen command shows its arguments');
    await page.keyboard.type(' '); assert.equal(await hint.textContent(),'[--short] [topic]');
    await page.keyboard.type('x'); assert.equal(await hint.count(),0,'Arguments hide once one is typed');
    await composer.press('Backspace'); await composer.press('Backspace');
    await composer.press('Control+z');
    assert.equal(await sourceValue(composer),'# Title\n/g','Undo just the completion');
    await page.keyboard.type('o');
    assert.equal(await sourceValue(composer),'# Title\n/go','A command replaces the automatic bullet');
    await menu.waitFor(); await composer.press('Escape'); await menu.waitFor({state:'hidden'});
    assert.equal(await sourceValue(composer),'# Title\n/go','Escape dismisses suggestions without changing the draft');
    await composer.fill('/'); await composer.press('Control+End'); await page.keyboard.type('g');
    await composer.blur(); await page.waitForTimeout(200);
    assert.equal(await menu.count(),0,'A late result must not appear in a blurred editor');
    for (const source of ['# Title\n```\n', '# Title\nSee ', '# Title\n/go src']) {
      await composer.fill(source); await composer.press('Control+End'); await page.keyboard.type('/g');
      await page.waitForTimeout(200); // Past the completion debounce.
      assert.equal(await menu.count(),0,'No suggestions in code, ordinary text or command arguments');
    }
    for (const prefix of ['  - [ ] ', '## ', '> 1. ', '>> ', '>', '   ']) {
      await composer.fill('# Title\n'+prefix+'go'); await composer.press('Control+End');
      await composer.press('ArrowLeft'); await composer.press('ArrowLeft'); await page.keyboard.type('/');
      assert.equal(await sourceValue(composer),'# Title\n/go');
      await composer.press('Control+z');
      assert.equal(await sourceValue(composer),'# Title\n'+prefix+'go');
    }
    for (const source of ['# ', '# Title\n- path', '# Title\n```\n- ']) {
      await composer.fill(source); await composer.press('Control+End'); await page.keyboard.type('/');
      assert.equal(await sourceValue(composer),source+'/');
    }
    await checkBulletIndent(composer);
    const composerSource = await sourceValue(composer);
    await composer.press('Control+End'); await composer.press('Shift+Enter');
    await page.keyboard.type('/g'); await menu.waitFor();
    await composer.press('ArrowDown'); await composer.press('Enter');
    await menu.waitFor({state:'hidden'});
    assert.equal(await sourceValue(composer),composerSource+'\n/guide','Enter accepts the highlighted suggestion without submitting');
    await page.keyboard.press('Enter');
    await page.locator('.task-title').filter({hasText:/^Bullet indentation$/}).waitFor();
    assert.deepEqual(call('snapshot',{view:'active'}).notes.filter(n=>n.text.startsWith(composerSource)).map(n=>n.text),
      [composerSource+'\n/guide'],'The second Enter submits the bullets and completed command exactly once');
    await composer.fill('# Title'); await composer.press('Control+End'); await composer.press('Shift+Enter');
    await page.keyboard.type('/'); await menu.waitFor();
    assert.deepEqual(await options.allTextContents(),['/guide','/audit','/go'],'The last used command comes first');
    await page.keyboard.type('g');
    assert.deepEqual(await options.allTextContents(),['/guide','/go']);
    await composer.press('Escape'); await menu.waitFor({state:'hidden'});
    await composer.fill('Selected text'); await composer.press('Control+a');
    await app.evaluate(({clipboard})=>clipboard.writeText('https://example.org/source'));
    await composer.press('Control+v');
    assert.equal(await sourceValue(composer),'https://example.org/source','Pasting a URL replaces selected source without creating a Markdown link');
    await composer.fill('');

    const source='# Markdown source **bold** *italic* `code`\n- saved bullet';
    await selectTaskAction(page, added.id, 'Edit text…');
    const editor=page.getByRole('textbox',{name:'Task text',exact:true});
    // Without a completion menu, one Escape still closes an editor with a selection.
    await editor.press('Control+a'); await editor.press('Escape');
    await page.getByRole('dialog').waitFor({state:'detached'});
    await selectTaskAction(page, added.id, 'Edit text…');
    await editor.fill('# Title\n### '); await editor.press('Control+End'); await page.keyboard.type('/go');
    assert.equal(await sourceValue(editor),'# Title\n/go');
    await checkBulletIndent(editor);
    await editor.press('Control+Enter');
    await page.getByRole('dialog').waitFor({state:'detached'});
    assert.equal(call('snapshot',{view:'active'}).notes.find(note=>note.id===added.id).text,composerSource,'Saving preserves two-space nesting');
    await page.locator(`[data-id="${added.id}"] .task-title`).filter({hasText:/^Bullet indentation$/}).waitFor();
    // task1174: opt into writing commands on the last line in both editors.
    const setSlash = async (before, after) => {
      await openSettingsTab(page,'editor');
      const slash = page.locator('#settings-pane-editor').getByRole('combobox',{name:'Slash behavior',exact:true});
      assert.equal(await slash.inputValue(),before);
      await slash.selectOption(after); await settingsSaved(page,'Editor'); await closeSettings(page);
      assert.equal((await page.evaluate(()=>window.pinote.loadState())).slashOnLastLine,after==='last');
    };
    await setSlash('current','last');
    const body = '# Title\nKeep this line\n';
    for (const marker of ['', '   ', '  - ', '# ', '## ']) {
      await composer.fill(body+marker); await composer.press('Control+Home');
      await composer.press('ArrowDown');
      await composer.press('ArrowRight'); await page.keyboard.type('/');
      assert.equal(await sourceValue(composer),body+'/');
      await composer.press('Control+z');
      assert.equal(await sourceValue(composer),body+marker,'Undo restores the original last line');
    }
    for (const title of ['# Title', '#', '']) {
      await composer.fill(title); await composer.press('Control+End'); await page.keyboard.type('/go');
      assert.equal(await sourceValue(composer),title+'/go','Slash stays on the first line, even in an empty draft');
    }
    await composer.fill('# Title\n```\n- '); await composer.press('Control+End'); await page.keyboard.type('/');
    assert.equal(await sourceValue(composer),'# Title\n```\n- /','Fenced code still takes a literal slash');
    for (const tail of ['~~~', '~~~\nlog output', '~~~\nlog output\n', '~~~\nlog output\n~~~']) {
      await composer.fill(body+tail); await composer.press('Control+Home'); await composer.press('ArrowDown');
      await composer.press('End'); await page.keyboard.type('/');
      assert.equal(await sourceValue(composer),tail.endsWith('\n~~~') ? body+tail+'\n/' : body.trimEnd()+'/\n'+tail,
        'Jump past a closed fence but never into an unclosed one');
    }
    await composer.fill('# Title\nSee '); await composer.press('Control+End'); await page.keyboard.type('https://example.org/docs');
    assert.equal(await sourceValue(composer),'# Title\nSee https://example.org/docs');
    await composer.fill('');
    await selectTaskAction(page, added.id, 'Edit text…');
    assert.equal(await sourceValue(editor),composerSource,'Reload preserves nesting');
    await editor.press('Control+Home'); await page.keyboard.type('/');
    assert.equal(await sourceValue(editor),'/'+composerSource,'Slash stays at the title cursor even with body text');
    await editor.press('Backspace'); await editor.press('ArrowDown');
    await page.keyboard.type('/a'); await menu.waitFor();
    await editor.press('Escape'); await menu.waitFor({state:'hidden'});
    assert.equal(await sourceValue(editor),composerSource+'\n/a','Escape keeps the task editor open');
    await page.keyboard.type('u');
    await options.filter({hasText:'/audit'}).click();
    assert.equal(await sourceValue(editor),composerSource+'\n/audit','Click completes a command after the last-line jump');
    await editor.fill(composerSource); await editor.press('Control+Home'); await editor.press('ArrowDown');
    await page.keyboard.type('/review src/main.ts');
    assert.equal(await sourceValue(editor),composerSource+'\n/review src/main.ts','Preserve the occupied last line and slashes in command arguments');
    await editor.fill(source);
    await editor.press('Control+End');
    await editor.press('Enter');
    assert.equal(await sourceValue(editor),source+'\n- ');
    await editor.press('Backspace');
    await page.keyboard.type('plain'); await editor.press('Enter');
    assert.equal(await sourceValue(editor),source+'\nplain\n','Deleting a bullet must allow plain following lines');
    await editor.fill(source);
    for(const selector of ['.source-heading','.source-strong','.source-emphasis','.source-code']) {
      await editor.locator(selector).first().waitFor();
    }
    assert.equal(await sourceValue(editor),source,'Styling must retain all Markdown markers');
    await editor.press('Control+Home');
    await editor.press('Tab');
    const undoEditor = page.getByRole('button',{name:'Undo text edit (Ctrl+Z)',exact:true});
    assert.equal(await undoEditor.evaluate(node=>node===document.activeElement),true,'Tab from the editor reaches footer actions');
    await undoEditor.press('Shift+Tab');
    assert.equal(await editor.evaluate(node=>node===document.activeElement),true,'Shift+Tab returns to the source editor');
    await editor.press('Control+Enter');
    await page.getByRole('dialog').waitFor({state:'detached'});
    assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.id===added.id).text,source);
    await setSlash('last','current');
    await page.locator(`[data-id="${added.id}"] .task-title`).filter({hasText:/^Markdown source/}).waitFor();
    assert.equal(await page.locator(`[data-id="${added.id}"] .task-title`).textContent(),'Markdown source **bold** *italic* `code`');
    await selectTaskAction(page, added.id, 'Edit text…');
    assert.equal(await sourceValue(editor),source,'Loading source must not normalize it');
    await page.getByRole('button',{name:'Copy draft',exact:true}).click();
    assert.equal(await app.evaluate(({clipboard})=>clipboard.readText()),source);
    await editor.fill('Electron lifecycle ☘\nsecond line');
    await editor.press('Control+Enter');
    await page.getByRole('dialog').waitFor({state:'detached'});
    await page.locator(`[data-id="${added.id}"] .task-title`).filter({hasText:/^Electron lifecycle ☘$/}).waitFor();
  }
  await selectTaskAction(page, added.id, 'Edit text…');
  await page.getByRole('textbox',{name:'Task text',exact:true}).fill('Edited from Electron ☘\nkeeps ID and history');
  await page.keyboard.press('Control+Enter');
  await page.locator('.task-title').filter({hasText:/^Edited from Electron ☘$/}).waitFor();
  assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.id===added.id).text,'Edited from Electron ☘\nkeeps ID and history');
  // Autosave owns a revision chain across typing, tag changes and detached editors.
  if (runs('editor')) {
    const original='Edited from Electron ☘\nkeeps ID and history';
    const snapshot=()=>call('snapshot',{view:'active'}).notes.find(n=>n.id===added.id);
    const editDialog=page.getByRole('dialog',{name:`Task ${added.id}`,exact:true});
    const text=editDialog.getByRole('textbox',{name:'Task text',exact:true});
    const saved=async()=>editDialog.locator('.edit-status:empty:not([data-pending])').waitFor({state:'attached'});
    await selectTaskAction(page, added.id, 'Edit text…');
    await text.fill('Autosaved without a shortcut\n- Keep Markdown');
    assert.equal(snapshot().text,original,'Typing debounce must not dispatch immediately');
    await saved();
    assert.equal(snapshot().text,'Autosaved without a shortcut\n- Keep Markdown');
    assert.ok(await editDialog.isVisible(),'Autosave keeps the editor open');
    await editDialog.getByRole('button',{name:'Undo text edit (Ctrl+Z)',exact:true}).click();
    await saved(); assert.equal(snapshot().text,original,'Undo after autosave writes the reverted source');
    await text.fill('');
    await editDialog.getByText('Not saved — text is empty',{exact:true}).waitFor();
    await page.waitForTimeout(900);
    assert.equal(snapshot().text,original,'Cleared text is not saved');
    await text.fill('Rewritten after clearing');
    await saved(); assert.equal(snapshot().text,'Rewritten after clearing','Autosave continues after the text was cleared');
    const delayedEditReady=async value=>{
      for(let i=0;i<200;i++) {
        if(await readFile(editMarker,'utf8').catch(()=>null)===value) return;
        await new Promise(r=>setTimeout(r,20));
      }
      assert.fail('Delayed edit must reach its injected wait');
    };
    await writeFile(faultFile,'slow-edit');
    await text.fill('First delayed autosave');
    await delayedEditReady('First delayed autosave');
    assert.ok(await editDialog.getByRole('button',{name:'Change tag: No tag',exact:true}).isEnabled(),'The tag control must not flash disabled during autosave');
    await text.fill('Newer typing during save');
    await writeFile(faultFile,'');
    await saved(); assert.equal(snapshot().text,'Newer typing during save','In-flight typing must chain from the exact acknowledged revision');
    await writeFile(faultFile,'slow-busy-edit');
    await text.fill('Retry only when asked');
    await editDialog.getByRole('button',{name:'Change tag: No tag',exact:true}).click();
    await delayedEditReady('Retry only when asked');
    await page.getByRole('dialog',{name:'Task tag',exact:true}).getByRole('button',{name:/^Work:/}).click();
    await editDialog.getByText('Not saved — retry',{exact:true}).waitFor();
    await page.keyboard.press('Escape');
    await writeFile(faultFile,'');
    await page.waitForTimeout(900);
    assert.equal(snapshot().text,'Newer typing during save','Failed edits must never replay on a later poll');
    assert.equal(snapshot().tag,null);
    assert.equal((await page.evaluate(()=>window.pinote.loadState())).edits[String(added.id)].pendingTag,'Work','The tag accepted during an in-flight failed write must be retained');
    await page.getByRole('button',{name:'Dismiss notice',exact:true}).evaluate(node=>node.click());
    await page.keyboard.press('Escape'); await editDialog.waitFor({state:'detached'});
    await page.getByText(/^Editor closed with unsaved local changes/).waitFor();
    await selectTaskAction(page, added.id, 'Edit text…');
    await editDialog.getByRole('button',{name:'Change tag: Work (not saved)',exact:true}).waitFor();
    await editDialog.getByRole('button',{name:'Retry saving changes (Ctrl+S)',exact:true}).click();
    await saved(); assert.equal(snapshot().text,'Retry only when asked');
    assert.equal(snapshot().tag,'Work','Explicit retry must save text and its pending tag');
    // Tag-only failure, including clearing a tag, survives closing and reopening.
    for(const pendingTag of [null,'Work']) {
      await writeFile(faultFile,'busy-tag');
      await editDialog.getByRole('button',{name:`Change tag: ${snapshot().tag ?? 'No tag'}`,exact:true}).click();
      await page.getByRole('dialog',{name:'Task tag',exact:true}).getByRole('button',{name:new RegExp(`^${pendingTag ?? 'No tag'}:`)}).click();
      await editDialog.getByText('Not saved — retry',{exact:true}).waitFor();
      await page.keyboard.press('Escape');
      await untilInPage(page,async({id,tag})=>(await window.pinote.loadState()).edits[String(id)]?.pendingTag===tag,{id:added.id,tag:pendingTag},'The pending tag must reach the saved state');
      const disk=JSON.parse(await readFile(join(env.XDG_DATA_HOME,'pinote/electron/state.json'),'utf8'));
      assert.equal(disk.edits[String(added.id)].pendingTag,pendingTag,'Pending tag must reach durable recovery storage');
      await page.keyboard.press('Escape');
      await editDialog.waitFor({state:'detached'});
      await writeFile(faultFile,'');
      // The saved tag may hide this row under the current filter; recovery must still open it.
      if (!await page.getByRole('dialog',{name:'Recover edit drafts',exact:true}).count()) await selectNativeMenu(()=>page.getByRole('button',{name:'Menu',exact:true}).click(),'drafts');
      await page.getByText(pendingTag === null ? 'Pending change: remove tag' : `Pending tag: ${pendingTag}`,{exact:true}).waitFor();
      await page.getByRole('button',{name:'Open revision-bound editor',exact:true}).click();
      await editDialog.getByText('Not saved — retry',{exact:true}).waitFor();
      await page.waitForTimeout(900);
      assert.notEqual(snapshot().tag,pendingTag,'Reopening must not replay the failed tag selection');
      await editDialog.getByRole('button',{name:`Change tag: ${pendingTag ?? 'No tag'} (not saved)`,exact:true}).waitFor();
      await editDialog.getByRole('button',{name:'Retry saving changes (Ctrl+S)',exact:true}).click();
      await saved(); assert.equal(snapshot().tag,pendingTag);
    }
    await editDialog.getByRole('button',{name:'Change tag: Work',exact:true}).click();
    await page.getByRole('dialog',{name:'Task tag',exact:true}).getByRole('button',{name:/^No tag:/}).click();
    await saved();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await selectTaskAction(page, added.id, 'Edit text…');
    await writeFile(faultFile,'slow-edit');
    await text.fill('Own pending acknowledgement');
    await delayedEditReady('Own pending acknowledgement');
    await text.fill('Local text after external race');
    const beforeExternal=snapshot();
    call('edit',{id:added.id,revision:beforeExternal.updated_at,text:'External client wins'});
    await writeFile(faultFile,'');
    await page.waitForFunction(()=>document.querySelector('.cm-content[aria-label="Task text"]')?.getAttribute('aria-readonly')==='true');
    assert.equal(snapshot().text,'External client wins','A late acknowledgement must never adopt an external revision');
    assert.equal(await sourceValue(text),'Local text after external race');
    await editDialog.getByRole('button',{name:'Copy draft',exact:true}).click();
    assert.equal(await app.evaluate(({clipboard})=>clipboard.readText()),'Local text after external race');
    await page.keyboard.press('Escape');
    await selectNativeMenu(()=>page.getByRole('button',{name:'Menu',exact:true}).click(),'drafts');
    await page.getByRole('button',{name:'Discard private draft',exact:true}).click();
    await page.getByRole('button',{name:'Discard draft',exact:true}).click();
    await page.keyboard.press('Escape');
    await page.getByRole('button',{name:'Dismiss notice',exact:true}).click();
    // The base folder stays set through the editor's tag-creation checks below.
    const tagBase=join(root,'editor-tag-base'); await mkdir(tagBase);
    const baseFolder=async(action)=>{
      await openSettingsTab(page,'tags');
      const manage=page.locator('#settings-pane-tags');
      await manage.getByRole('button',{name:'Defaults',exact:true}).click();
      await manage.getByRole('button',{name:action,exact:true}).click();
      await manage.locator('.tag-editor .folder-path').filter({hasText:action==='Clear base folder' ? 'No base folder' : tagBase}).waitFor();
      await closeSettings(page);
    };
    await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},tagBase);
    await baseFolder('Choose base folder for new tags');
    await selectTaskAction(page, added.id, 'Edit text…');
    await text.fill('Text and tag saved together');
    await editDialog.getByRole('button',{name:'Change tag: No tag',exact:true}).click();
    await page.getByRole('dialog',{name:'Task tag',exact:true}).getByRole('button',{name:/^Work:/}).click();
    await editDialog.getByRole('button',{name:'Change tag: Work',exact:true}).waitFor();
    await saved(); assert.equal(snapshot().tag,'Work'); assert.equal(snapshot().text,'Text and tag saved together');
    assert.equal(await text.getAttribute('aria-readonly'),'false','Own tag updates must not stale the editor');
    await editDialog.getByRole('button',{name:'Change tag: Work',exact:true}).click();
    await page.getByRole('searchbox',{name:'Search tags',exact:true}).fill('Editor tag');
    await page.getByRole('button',{name:'Create tag “Editor tag”…',exact:true}).click();
    await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},root);
    await page.getByRole('button',{name:'Choose project folder',exact:true}).click();
    await page.getByText('Folder already exists',{exact:true}).waitFor();
    await writeFile(faultFile,'busy-create-tag');
    await page.getByRole('button',{name:'Create tag',exact:true}).click();
    await editDialog.getByText('Not saved — retry',{exact:true}).waitFor();
    await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
    const pendingCreate=(await page.evaluate(()=>window.pinote.loadState())).edits[String(added.id)];
    assert.equal(pendingCreate.pendingTag,'Editor tag'); assert.equal(pendingCreate.pendingTagFolder,root,'Failed creation must retain its chosen folder');
    await writeFile(faultFile,'');
    await editDialog.getByRole('button',{name:'Retry saving changes (Ctrl+S)',exact:true}).click();
    await editDialog.getByRole('button',{name:'Change tag: Editor tag',exact:true}).waitFor();
    assert.equal(snapshot().tag,'Editor tag');
    assert.equal(call('snapshot',{view:'active'}).tags.find(t=>t.name==='Editor tag').folder,root);
    await page.getByRole('button',{name:'Dismiss notice',exact:true}).click();
    await editDialog.getByRole('button',{name:'Change tag: Editor tag',exact:true}).click();
    await page.getByRole('dialog',{name:'Task tag',exact:true}).getByRole('button',{name:/^No tag:/}).click();
    await editDialog.getByRole('button',{name:'Change tag: No tag',exact:true}).waitFor();
    assert.equal(snapshot().tag,null);
    call('delete_tag',{name:'Editor tag'});
    // The editor journals the automatic folder, which a retry still applies.
    await editDialog.getByRole('button',{name:'Change tag: No tag',exact:true}).click();
    await page.getByRole('searchbox',{name:'Search tags',exact:true}).fill('Auto tag');
    await page.getByRole('button',{name:'Create tag “Auto tag”…',exact:true}).click();
    await writeFile(faultFile,'busy-create-tag');
    await page.getByRole('button',{name:'Create tag',exact:true}).click();
    await editDialog.getByText('Not saved — retry',{exact:true}).waitFor();
    await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
    assert.equal((await page.evaluate(()=>window.pinote.loadState())).edits[String(added.id)].pendingTagFolderIfNew,join(tagBase,'Auto tag'));
    await writeFile(faultFile,'');
    await editDialog.getByRole('button',{name:'Retry saving changes (Ctrl+S)',exact:true}).click();
    await editDialog.getByRole('button',{name:'Change tag: Auto tag',exact:true}).waitFor();
    assert.equal(call('snapshot',{view:'active'}).tags.find(t=>t.name==='Auto tag').folder,join(tagBase,'Auto tag'));
    await page.getByRole('button',{name:'Dismiss notice',exact:true}).click();
    await editDialog.getByRole('button',{name:'Change tag: Auto tag',exact:true}).click();
    await page.getByRole('dialog',{name:'Task tag',exact:true}).getByRole('button',{name:/^No tag:/}).click();
    await editDialog.getByRole('button',{name:'Change tag: No tag',exact:true}).waitFor();
    call('delete_tag',{name:'Auto tag'});
    // A folder that cannot be created fails the tag change; clearing the folder corrects it.
    await writeFile(join(tagBase,'Blocked tag'),'');
    await editDialog.getByRole('button',{name:'Change tag: No tag',exact:true}).click();
    await page.getByRole('searchbox',{name:'Search tags',exact:true}).fill('Blocked tag');
    await page.getByRole('button',{name:'Create tag “Blocked tag”…',exact:true}).click();
    await page.getByRole('button',{name:'Create tag',exact:true}).click();
    await editDialog.getByText('Not saved — retry',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Clear project folder',exact:true}).click();
    await page.getByRole('button',{name:'Create tag',exact:true}).click();
    await editDialog.getByRole('button',{name:'Change tag: Blocked tag',exact:true}).waitFor();
    assert.equal(call('snapshot',{view:'active'}).tags.find(t=>t.name==='Blocked tag').folder,null);
    await page.getByRole('button',{name:'Dismiss notice',exact:true}).click();
    await editDialog.getByRole('button',{name:'Change tag: Blocked tag',exact:true}).click();
    await page.getByRole('dialog',{name:'Task tag',exact:true}).getByRole('button',{name:/^No tag:/}).click();
    await editDialog.getByRole('button',{name:'Change tag: No tag',exact:true}).waitFor();
    call('delete_tag',{name:'Blocked tag'});
    await text.fill('# Redesign the task editor\n\nKeep writing focused.\n\n- Save after a typing pause\n- Change tags in the header\n- Keep local text on failure');
    await saved();
    const bounds=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getBounds());
    for(const [width,height] of [[720,540],[320,480],[280,260]]) {
      await app.evaluate(({BrowserWindow},size)=>BrowserWindow.getAllWindows()[0].setBounds({x:20,y:20,...size}),{width,height});
      await text.press('Control+Home');
      assert.equal(await editDialog.evaluate(panel=>panel.scrollWidth<=panel.clientWidth),true,'Editor must not clip horizontally');
      for(const name of ['Change tag: No tag','Undo text edit (Ctrl+Z)','Copy draft','Back to tasks']) {
        const control=editDialog.getByRole('button',{name,exact:true});
        await control.scrollIntoViewIfNeeded();
        assert.equal(await control.evaluate(node=>{const r=node.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight;}),true,`${name} remains reachable at ${width}x${height}`);
      }
      await page.screenshot({path:join(root,`editor-autosave-${width}.png`)});
    }
    await app.evaluate(({BrowserWindow},bounds)=>BrowserWindow.getAllWindows()[0].setBounds(bounds),bounds);
    await text.fill('Close flushes the debounce');
    await page.keyboard.press('Escape');
    await editDialog.waitFor({state:'detached'});
    await baseFolder('Clear base folder');
    await page.locator(`[data-id="${added.id}"] .task-title`).filter({hasText:/^Close flushes the debounce$/}).waitFor();
    // Fields configured in Pi are editable before any agent has set them.
    await writeFile(join(env.PI_CODING_AGENT_DIR,'pi-note.json'),JSON.stringify({footer:{fields:[{name:'PRs',type:'text'},{name:'Worktree'},'constructor']}}));
    await selectTaskAction(page, added.id, 'Edit text…');
    await saved(); assert.equal(await sourceValue(text),'Close flushes the debounce');
    assert.equal(snapshot().text,'Close flushes the debounce');
    const prs='  indented Markdown\nhttps://example.test/pulls/2';
    const worktree=editDialog.getByRole('textbox',{name:'Agent field Worktree',exact:true});
    await editDialog.getByRole('textbox',{name:'Agent field PRs',exact:true}).fill(prs);
    await worktree.fill('/tmp/work');
    await saved(); assert.deepEqual(snapshot().agent_notes,{PRs:prs,Worktree:'/tmp/work'});
    await page.screenshot({path:join(root,'editor-agent-fields.png')});
    await worktree.fill(' ');
    await saved(); assert.deepEqual(snapshot().agent_notes,{PRs:prs},'Clearing a value removes the field');
    await page.waitForTimeout(900);
    assert.equal(await page.locator(`[data-id="${added.id}"]`).getByRole('button',{name:'Unread agent update — click to view.',exact:true}).count(),0,'Your own field edit is not an unread agent update');
    await text.fill(original); await saved();
    await page.keyboard.press('Escape');
  }
  if (runs('tasks')) {
  await selectTaskAction(page, added.id, 'Start');
  await page.waitForFunction(id => document.querySelector(`[data-id="${id}"]`)?.classList.contains('progress'), added.id);
  // Queue a refresh behind completion so clearing busy renders the old snapshot.
  await writeFile(faultFile,'slow-complete');
  await selectTaskAction(page, added.id, 'Complete');
  let completionCommitted=false;
  for(let i=0;i<2000;i++) {
    try { completionCommitted=await readFile(completeMarker,'utf8')==='committed'; } catch(error) { if(error.code!=='ENOENT') throw error; }
    if(completionCommitted) break;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.ok(completionCommitted,'Completion must commit before the overlapping refresh');
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(id=>document.querySelector(`[data-id="${id}"]`)?.classList.contains('undoable'),added.id);
  await page.screenshot({path:join(root,'completion-refresh.png')});
  await page.locator(`[data-id="${added.id}"]`).waitFor({state:'detached'});
  await writeFile(faultFile,'');
  assert.ok(call('snapshot',{view:'archive'}).notes.some(n=>n.id===added.id));
  await selectNativeMenu(() => page.getByRole('button',{name:'Menu',exact:true}).click(), 'archive');
  const archiveSearch = page.getByRole('searchbox',{name:'Find in archive',exact:true});
  await archiveSearch.fill('no such task'); await page.getByText('No archived tasks match.',{exact:true}).waitFor();
  await archiveSearch.fill('from electron');
  // Duplicating an archived task shows its copy in the checklist and keeps the source archived.
  const archivedSource = call('snapshot',{view:'archive'}).notes.find(n=>n.id===added.id);
  const beforeCopy = new Set(call('snapshot',{view:'active'}).notes.map(n=>n.id));
  await page.screenshot({path:join(root,'archive-duplicate.png')});
  await page.getByRole('article').filter({hasText:'Edited from Electron ☘'}).getByRole('button',{name:'Duplicate task without its fields',exact:true}).click();
  await archiveSearch.waitFor({state:'detached'});
  const archivedCopy = call('snapshot',{view:'active'}).notes.find(n=>!beforeCopy.has(n.id));
  assert.deepEqual([archivedCopy.text,archivedCopy.tag,archivedCopy.agent_notes],[archivedSource.text,archivedSource.tag,{}]);
  assert.ok(call('snapshot',{view:'archive'}).notes.some(n=>n.id===added.id));
  await page.locator(`[data-id="${archivedCopy.id}"]`).waitFor();
  call('transition',{id:archivedCopy.id,revision:archivedCopy.updated_at,state:archivedCopy.state,action:'rm'});
  await page.locator(`[data-id="${archivedCopy.id}"]`).waitFor({state:'detached'});
  await selectNativeMenu(() => page.getByRole('button',{name:'Menu',exact:true}).click(), 'archive');
  await archiveSearch.fill('from electron');
  const archivedRow = page.getByRole('article').filter({hasText:'Edited from Electron ☘',has:page.getByRole('img',{name:/^Completed/})});
  await archivedRow.waitFor(); assert.equal(await archivedRow.getByRole('button',{name:/restore/i}).count(),0);
  // The Archive only duplicates; the backend still restores, as for the command line.
  call('transition',{id:added.id,revision:archivedSource.updated_at,state:archivedSource.state,action:'restore'});
  await page.keyboard.press('Escape');
  await page.locator('.task-title').filter({hasText:/^Edited from Electron ☘$/}).waitFor();
  // An archived task keeps its row with Undo, which restores it.
  await selectTaskAction(page, added.id, 'Delete');
  const undo = page.getByRole('button',{name:`Undo: restore task ${added.id}`,exact:true});
  await undo.waitFor();
  assert.equal(call('snapshot',{view:'archive'}).notes.find(n=>n.id===added.id).state,'removed');
  await undo.click();
  await page.locator(`[data-id="${added.id}"]:not(.undoable) .task-title`).filter({hasText:/^Edited from Electron ☘$/}).waitFor();
  assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.id===added.id).state,'active');
  // Find tasks keeps the rows holding the text, and Escape brings the others back.
  const listedRows = await page.locator('#checklist .task-row').count();
  await page.keyboard.press('Control+f');
  await page.getByRole('textbox',{name:'Find in tasks',exact:true}).fill('from electron');
  await page.waitForFunction(id=>{ const rows=[...document.querySelectorAll('#checklist .task-row')]; return rows.length===1 && rows[0].dataset.id===String(id) && rows[0].querySelector('mark')?.textContent==='from Electron'; },added.id);
  await page.keyboard.press('Escape');
  await page.waitForFunction(count=>document.querySelectorAll('#checklist .task-row').length===count,listedRows);
  // Collapsing closes the search, as does adding a task it would hide.
  const find = page.getByRole('textbox',{name:'Find in tasks',exact:true});
  await page.keyboard.press('Control+f'); await find.fill('from electron');
  await selectNativeMenu(() => page.getByRole('button',{name:'Menu',exact:true}).click(), 'collapse');
  await find.waitFor({state:'detached'});
  await page.getByRole('button',{name:'Expand checklist',exact:true}).click();
  await page.waitForFunction(count=>document.querySelectorAll('#checklist .task-row').length===count,listedRows);
  await page.keyboard.press('Control+f'); await find.fill('from electron');
  await page.locator('#draft').click(); await page.keyboard.type('Hidden by the search'); await page.keyboard.press('Enter');
  await find.waitFor({state:'detached'});
  await page.locator('.task-title').filter({hasText:/^Hidden by the search$/}).waitFor();
  const hiddenBySearch = call('snapshot',{view:'active'}).notes.find(n=>n.text==='Hidden by the search');
  call('transition',{id:hiddenBySearch.id,revision:hiddenBySearch.updated_at,state:hiddenBySearch.state,action:'rm'});
  await page.locator(`[data-id="${hiddenBySearch.id}"]`).waitFor({state:'detached'});
  // Filter and search do what was typed.
  {
    for (const name of ['infra','infra-later']) call('create_tag',{name,folder:null});
    const infra = call('add',{text:'Rotate the certificates\nFirst line\nAsk before the zebra gateway restarts',tag:'infra'}).id;
    const later = call('add',{text:'Zebra cleanup',tag:'infra-later'}).id;
    const shown = () => page.locator('#checklist .task-row').evaluateAll(rows=>rows.map(row=>Number(row.dataset.id)).sort((a,b)=>a-b));
    const until = async (check, text) => { for (let i=0;i<100;i++) { if (await check()) return; await page.waitForTimeout(50); } assert.fail(text); };
    const row = id => page.locator(`#checklist [data-id="${id}"]`), bar = page.locator('.filter-bar > span');
    await row(infra).waitFor(); await row(later).waitFor();
    if (await bar.isVisible()) await page.getByRole('button',{name:'Show all tasks',exact:true}).click();
    const all = await shown(), others = call('snapshot',{view:'active'}).notes.filter(note=>note.state==='in_progress').map(note=>note.id);
    await page.getByRole('button',{name:/^Filter by tag:/}).click();
    const box = page.getByRole('group',{name:'Tag filters',exact:true}).getByRole('checkbox',{name:/^infra:/});
    await box.click();
    assert.equal(await bar.textContent(),'All except infra · 1 hidden');
    await box.click(); assert.ok(await page.locator('.filter-bar').isHidden());
    // The newer tag "infra-later" is listed first, yet the typed one counts.
    await page.keyboard.type('infra'); await page.keyboard.press('Enter');
    assert.deepEqual(await shown(),[...others,infra].sort((a,b)=>a-b));
    assert.match(await bar.textContent(),/^Showing infra · /);
    await page.keyboard.press('Escape');
    await page.getByRole('button',{name:'Show all tasks',exact:true}).click();
    // A match below the title shows its line; the search stays while its results are selected.
    await page.keyboard.press('Control+f'); await find.fill('zebra');
    assert.deepEqual(await shown(),[infra,later].sort((a,b)=>a-b));
    assert.equal(await row(infra).locator('.task-match').textContent(),'Ask before the zebra gateway restarts');
    assert.equal(await row(later).locator('.task-match').count(),0);
    await page.screenshot({path:join(root,'find-body.png')});
    await row(infra).locator('.task-title').click({modifiers:['Control'],position:{x:5,y:8}});
    await page.getByRole('checkbox',{name:'Select all visible tasks'}).click();
    assert.match(await page.locator('.bulk-bar [role="status"]').innerText(),/^2 selected\s*· “zebra”$/);
    await page.screenshot({path:join(root,'find-selection.png')});
    await page.keyboard.press('Escape');
    assert.deepEqual(await shown(),all); assert.equal(await find.count(),0);
    // The pointer holds a started task in place until the search changes.
    await page.mouse.move(100,100); await row(infra).hover();
    const task = call('snapshot',{view:'active'}).notes.find(note=>note.id===infra);
    call('transition',{id:infra,revision:task.updated_at,state:task.state,action:'start'});
    await page.locator(`#ordinary .task-row.progress[data-id="${infra}"]`).waitFor();
    await page.keyboard.press('Control+f'); await find.fill('zebra');
    await until(()=>page.locator(`#pinned [data-id="${infra}"]`).count(),'A search restores the usual order');
    await page.keyboard.press('Escape');
    for (const id of [infra,later]) { const { updated_at: revision, state } = call('snapshot',{view:'active'}).notes.find(note=>note.id===id); call('transition',{id,revision,state,action:'rm'}); await row(id).waitFor({state:'detached'}); }
    for (const name of ['infra','infra-later']) call('delete_tag',{name});
  }
  // Ctrl+Z outside a text field takes back a completion, and a task that was in progress starts again.
  await selectTaskAction(page, added.id, 'Start');
  await page.locator(`[data-id="${added.id}"].progress`).waitFor();
  await selectTaskAction(page, added.id, 'Complete');
  await page.locator(`[data-id="${added.id}"].undoable`).waitFor();
  await page.evaluate(()=>document.activeElement?.blur());
  await page.keyboard.press('Control+z');
  await page.locator(`[data-id="${added.id}"].progress:not(.undoable)`).waitFor();
  assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.id===added.id).state,'in_progress');
  // Removing a started task records it as failed, in red until it leaves.
  await selectTaskAction(page, added.id, 'Mark as failed');
  await page.locator(`[data-id="${added.id}"].undoable.failed[aria-label="Failed"]`).waitFor();
  assert.ok(call('snapshot',{view:'archive'}).failed.includes(added.id));
  await page.screenshot({path:join(root,'failed-row.png')});
  await page.getByRole('button',{name:`Undo: restore task ${added.id}`,exact:true}).click();
  await page.locator(`[data-id="${added.id}"].progress:not(.undoable)`).waitFor();
  // No date affects only the Electron list, including pinned tasks and Find.
  const park = async () => {
    await selectTaskAction(page, added.id, 'Later or reminder…');
    await page.getByRole('button',{name:'Move to Later',exact:true}).click();
    await page.locator(`[data-id="${added.id}"]`).waitFor({state:'detached'});
  };
  const openLater = () => selectNativeMenu(() => page.getByRole('button',{name:'Menu',exact:true}).click(), 'later');
  const later = page.getByRole('dialog',{name:'Later',exact:true});
  const parked = later.getByRole('article').filter({hasText:'Edited from Electron ☘'});
  const beforeLater = call('snapshot',{view:'active'}).notes.find(n=>n.id===added.id);
  await park();
  assert.deepEqual(call('snapshot',{view:'active'}).notes.find(n=>n.id===added.id),beforeLater);
  assert.ok(JSON.parse(await readFile(join(env.XDG_DATA_HOME,'pinote/electron/state.json'),'utf8')).later[added.id]);
  await page.reload(); await page.locator('#draft[aria-readonly="false"]').waitFor(); await page.locator('#checklist .task-row').first().waitFor();
  await page.keyboard.press('Control+f'); await find.fill('from electron');
  assert.equal(await page.locator(`[data-id="${added.id}"]`).count(),0);
  await page.keyboard.press('Escape'); await openLater();
  assert.equal(await page.locator('#checklist').isVisible(),false,'Later opens as a page');
  await page.screenshot({path:join(root,'later.png')});
  assert.ok(await later.getByRole('radio',{name:'No date'}).isChecked());
  await parked.getByRole('button',{name:'Bring back to checklist'}).click();
  await page.locator(`[data-id="${added.id}"].progress`).waitFor();
  await selectTaskAction(page, added.id, 'Reset progress');
  await page.waitForFunction(id=>!document.querySelector(`[data-id="${id}"]`)?.classList.contains('progress'),added.id);
  // Electron never sees the scheduled snapshot between these external writes.
  await park();
  // Xvfb does not reliably change document.hidden on BrowserWindow.hide().
  await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});});
  const activeTask = call('snapshot',{view:'active'}).notes.find(n=>n.id===added.id);
  call('schedule',{id:added.id,revision:activeTask.updated_at,when:'2099-02-01T12:00'});
  const reminder = call('snapshot',{view:'scheduled'}).notes.find(n=>n.id===added.id);
  call('transition',{id:added.id,revision:reminder.updated_at,state:'scheduled',action:'restore'});
  await page.evaluate(()=>{delete document.hidden; window.dispatchEvent(new Event('focus'));});
  await page.locator(`[data-id="${added.id}"]`).waitFor();
  // The picker opens on tomorrow 09:00, with that preset marked and the button saying so.
  const localMinute = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}T${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
  const tomorrow = () => { const d = new Date(); return localMinute(new Date(d.getFullYear(),d.getMonth(),d.getDate()+1,9)); };
  const tomorrowBefore = tomorrow();
  await selectTaskAction(page, added.id, 'Later or reminder…');
  const when = page.getByLabel('When (local time)',{exact:true});
  assert.equal(await when.getAttribute('type'),'datetime-local');
  assert.ok([tomorrowBefore,tomorrow()].includes(await when.inputValue()));
  assert.ok(await page.getByRole('button',{name:'Tomorrow 09:00',exact:true,pressed:true}).isVisible());
  const remind = page.getByRole('button',{name:/^Remind /});
  assert.equal(await remind.textContent(),'Remind tomorrow 09:00');
  await page.screenshot({path:join(root,'reminder.png')});
  await when.fill('2020-01-01T12:00'); assert.ok(await remind.isDisabled(),'A past time cannot be set');
  await when.fill('2099-01-01T12:00');
  await remind.click();
  await page.locator(`[data-id="${added.id}"]`).waitFor({state:'detached'});
  assert.ok(call('snapshot',{view:'scheduled'}).notes.some(n=>n.id===added.id));
  await selectNativeMenu(() => page.getByRole('button',{name:'Menu',exact:true}).click(), 'later');
  await later.getByRole('radio',{name:'Scheduled'}).check();
  // Drop a date, then put the same task back on the schedule.
  await parked.getByRole('button',{name:'Change reminder time'}).click();
  assert.equal(await when.inputValue(),'2099-01-01T12:00','An existing reminder keeps its time');
  await page.getByRole('button',{name:'Move to Later',exact:true}).click();
  await page.getByRole('button',{name:'Move to Later',exact:true}).waitFor({state:'detached'});
  await later.getByRole('radio',{name:'No date'}).check();
  await parked.getByRole('button',{name:'Set reminder…',exact:true}).click();
  await when.fill('2099-01-02T12:00');
  await remind.click();
  await parked.waitFor({state:'detached'});
  await later.getByRole('radio',{name:'Scheduled'}).check();
  await parked.getByRole('button',{name:'Release reminder now',exact:true}).click();
  await later.getByRole('button',{name:'Back to tasks',exact:true}).click(); await later.waitFor({state:'detached'});
  await page.locator('.task-title').filter({hasText:/^Edited from Electron ☘$/}).waitFor();
  await page.getByRole('button',{name:'New-task tag: No tag',exact:true}).click();
  await searchListKeys(page,page.getByRole('searchbox',{name:'Search tags',exact:true}),page.getByRole('dialog',{name:'New-task tag',exact:true}).locator('.tag-list'),false);
  await page.getByRole('searchbox',{name:'Search tags',exact:true}).fill('Side project');
  await page.getByRole('button',{name:'Create tag “Side project”…',exact:true}).click();
  await page.getByRole('button',{name:'Create tag',exact:true}).click();
  await page.getByRole('button',{name:'New-task tag: Side project',exact:true}).waitFor();
  await page.getByRole('textbox',{name:'Add a task…',exact:true}).fill('Tagged Electron task'); await page.keyboard.press('Enter');
  await page.locator('.task-title').filter({hasText:/^Tagged Electron task$/}).waitFor();
  assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.text==='Tagged Electron task').tag,'Side project');
  await page.getByRole('button',{name:'New-task tag: Side project',exact:true}).click();
  assert.deepEqual(await page.locator('.tag-choice').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('aria-label'))),['Side project: 1 task','Work: 101 tasks, 1 in progress','Empty filter: 0 tasks','No tag: 4 tasks']);
  await page.screenshot({path:join(root,'recent-tags.png')});
  await page.keyboard.press('Escape');
  {
    // Escape hides a notice, then resets the creation tag, not the filter or existing tasks, and never quits.
    const {id}=call('add',{text:'Escape and row focus',tag:null}), row=page.locator(`[data-id="${id}"]`);
    await row.waitFor();
    await selectTaskAction(page,id,'Later or reminder…');
    await page.getByRole('button',{name:'Move to Later',exact:true}).click();
    await page.locator('#notice').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#notice').waitFor({state:'hidden',timeout:2000}); // before it hides by itself
    await page.getByRole('button',{name:'New-task tag: Side project',exact:true}).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('button',{name:'New-task tag: No tag',exact:true}).waitFor();
    await page.keyboard.press('Escape');
    await selectNativeMenu(() => page.getByRole('button',{name:'Menu',exact:true}).click(), 'later');
    await page.getByRole('dialog',{name:'Later',exact:true}).getByRole('article').filter({hasText:'Escape and row focus'}).getByRole('button',{name:'Bring back to checklist'}).click();
    if(await page.getByRole('dialog',{name:'Later',exact:true}).count()) await page.keyboard.press('Escape');
    await row.waitFor();
    // Start keeps focus on the row's button, where a held Enter does not complete the task; Complete moves it to Undo.
    const focused=selector=>page.waitForFunction(([id,selector])=>document.activeElement===document.querySelector(`[data-id="${id}"]${selector}`),[id,selector]);
    const pointer=type=>page.evaluate(type=>document.documentElement.dispatchEvent(new PointerEvent(type)),type);
    await pointer('pointerenter'); // rows keep their place while the pointer is inside
    await row.locator('[data-row-element="start"]').focus();
    await page.keyboard.down('Enter');
    await focused('.progress [data-row-element="done"]');
    await pointer('pointerleave'); await page.locator(`#pinned [data-id="${id}"]`).waitFor();
    await focused('.progress [data-row-element="done"]');
    await page.keyboard.down('Enter'); await page.keyboard.up('Enter'); await page.waitForTimeout(300);
    assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.id===id)?.state,'in_progress');
    await row.locator('[data-row-element="actions"]').focus(); await page.keyboard.press('Enter');
    await row.getByRole('toolbar').getByRole('button',{name:'Reset progress',exact:true}).focus(); await page.keyboard.press('Enter');
    await focused(':not(.progress) [data-row-element="actions"]');
    await row.locator('[data-row-element="start"]').focus(); await page.keyboard.press('Enter');
    await focused('.progress [data-row-element="done"]'); await page.keyboard.press('Enter');
    await focused('.undoable button');
    await skipUndo(page); await row.waitFor({state:'detached'});
  }
  const tagged=call('snapshot',{view:'active'}).notes.find(n=>n.text==='Tagged Electron task');
  {
    // Clicking a task's tag, in its row or on its page, opens the tag picker.
    const picker = page.getByRole('dialog',{name:'Task tag',exact:true}), row = page.locator(`[data-id="${tagged.id}"]`);
    const details = page.getByRole('dialog',{name:/^Task \d+$/});
    await row.getByRole('button',{name:'Change tag: Side project',exact:true}).click();
    const focused = tag => untilInPage(page, ([id,tag]) => document.activeElement?.matches(`[data-id="${id}"] [aria-label^="Change tag: ${tag}"]`), [tagged.id,tag], `${tag} has focus`);
    await picker.locator('[data-tag="Work"]').click(); await picker.waitFor({state:'detached'}); await focused('Work');
    await row.locator('.badge').click(); await picker.getByRole('searchbox').fill('Clicked');
    await picker.getByRole('button',{name:'Create tag “Clicked”…',exact:true}).click();
    await page.getByRole('button',{name:'Create tag',exact:true}).click(); await picker.waitFor({state:'detached'}); await focused('Clicked');
    assert.equal(await details.count(),0,'The tag does not open the task');
    await selectTaskAction(page, tagged.id, 'Open task');
    await details.getByRole('button',{name:'Change tag: Clicked',exact:true}).click();
    await picker.getByRole('button',{name:/^No tag:/}).click(); await picker.waitFor({state:'detached'});
    await details.locator('.badge').waitFor({state:'detached'});
    await page.keyboard.press('Escape'); await details.waitFor({state:'detached'});
  }
  assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.id===tagged.id).tag,null);
  }
  const stateDir=join(env.XDG_DATA_HOME,'pinote/electron'), closedText='Private draft before failed close — still writable; app close flushes';
  if (runs('tags')) {
  call('create_tag',{name:'Side project',folder:null}); call('add',{text:'Tagged Electron task',tag:null});
  const tagged=call('snapshot',{view:'active'}).notes.find(n=>n.text==='Tagged Electron task');
  // Settings → Data: read-only counts from the shared database, below the export folder; viewing them never marks the tab unsaved.
  {
    const data = page.locator('#settings-pane-data'), stats = call('stats',{});
    await openSettingsTab(page,'data');
    assert.equal(await data.locator('.data-path').first().textContent(),'Documents folder');
    const location = data.locator('.data-path').filter({hasText:stats.database.path});
    await location.waitFor();
    assert.equal(await location.getAttribute('title'),stats.database.path);
    await data.getByText(`${stats.tasks.active} active · ${stats.tasks.in_progress} in progress ·`).waitFor();
    assert.equal(await page.locator('#settings-tab-data').getAttribute('aria-label'),'Data');
    await closeSettings(page);
  }
  // Manage tags: one searchable list/editor workflow, with real shared-backend refreshes.
  {
    const geometry = await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getBounds());
    const manage = page.locator('#settings-pane-tags');
    // A tag's context menu opens Settings on that tag, whatever tab was used last; arrow keys move between tabs.
    await openSettingsTab(page,'window'); await closeSettings(page);
    await page.getByRole('button',{name:/^New-task tag:/}).click();
    await page.getByRole('dialog',{name:'New-task tag',exact:true}).locator('.tag-choice[data-tag="Work"]').click({button:'right'});
    await manage.getByRole('heading',{name:'Work',exact:true}).waitFor();
    assert.equal(await page.locator('#settings-tab-tags').getAttribute('aria-selected'),'true');
    await page.keyboard.press('ArrowLeft');
    assert.ok(await page.locator('#settings-tab-phone[aria-selected="true"]').evaluate(n=>n===document.activeElement));
    await page.keyboard.press('Home'); assert.equal(await manage.isVisible(),true);
    await closeSettings(page); await page.keyboard.press('Escape');
    await page.getByRole('dialog',{name:'New-task tag',exact:true}).waitFor({state:'detached'});
    await openSettingsTab(page,'tags');
    await manage.getByRole('button',{name:'Create saved tag',exact:true}).click();
    const create = page.getByRole('dialog',{name:'New tag',exact:true});
    await create.getByRole('textbox',{name:'Name',exact:true}).fill('pinote');
    // Enter in the name creates the tag, like its button.
    await page.keyboard.press('Enter');
    await create.waitFor({state:'detached'});
    await manage.getByRole('heading',{name:'pinote',exact:true}).waitFor();
    const search = manage.getByRole('searchbox',{name:'Find saved tag',exact:true});
    const list = manage.getByRole('group',{name:'Saved tags',exact:true});
    await search.fill('PiNoTe');
    assert.deepEqual(await list.getByRole('button').allTextContents(),['pinote']);
    await search.press('ArrowDown');
    assert.equal(await list.getByRole('button',{name:'pinote',exact:true}).evaluate(n=>n===document.activeElement),true);
    await page.keyboard.press('Enter');
    assert.equal(await list.getByRole('button',{name:'pinote',exact:true}).getAttribute('aria-pressed'),'true');
    const current = call('snapshot',{view:'active'}).notes.find(n=>n.id===tagged.id);
    call('tag',{id:current.id,revision:current.updated_at,tag:'pinote'});
    const name = manage.getByRole('textbox',{name:'Tag name',exact:true});
    await name.fill('pinote-app');
    call('tag_folder',{name:'pinote',folder:root});
    call('create_tag',{name:'docs',folder:null});
    await page.waitForFunction(folder=>document.querySelector('.tag-editor .folder-path')?.textContent===folder,root);
    assert.equal(await name.inputValue(),'pinote-app','External folder updates must preserve the unfinished name');
    assert.equal(await name.evaluate(n=>n===document.activeElement),true,'Polling must preserve editor focus');
    // A typed name waits for Rename: leaving it asks first.
    const dropName = page.getByRole('dialog',{name:'Discard changes?',exact:true}), footer = manage.locator('.settings-footer [role="status"]');
    assert.equal(await footer.textContent(),'New name not saved. Press Rename or Enter.');
    assert.equal(await page.locator('#settings-tab-tags').getAttribute('aria-label'),'Tags, unsaved changes');
    const query = await search.inputValue(); await search.fill('');
    for(const go of [()=>page.keyboard.press('Escape'),()=>list.getByRole('button',{name:'docs',exact:true}).click(),()=>manage.getByRole('button',{name:'Defaults',exact:true}).click()]) {
      await go(); await dropName.getByRole('button',{name:'Cancel',exact:true}).click();
      assert.equal(await name.inputValue(),'pinote-app','Cancel keeps the typed name');
    }
    await list.getByRole('button',{name:'docs',exact:true}).click();
    await dropName.getByRole('button',{name:'Discard changes',exact:true}).click();
    await manage.getByRole('heading',{name:'docs',exact:true}).waitFor();
    assert.ok(await settingsPage(page).evaluate(n=>n.contains(document.activeElement)),'Focus stays in Settings');
    assert.equal(await footer.textContent(),'Changes here apply at once.');
    await list.getByRole('button',{name:'pinote',exact:true}).click();
    await name.fill('pinote-app'); await page.screenshot({path:join(root,'tag-name-unsaved.png')});
    await search.fill(query);
    await manage.getByRole('button',{name:'Rename tag',exact:true}).click();
    await manage.getByRole('heading',{name:'pinote-app',exact:true}).waitFor();
    assert.equal(await search.inputValue(),'','The renamed selection must remain visible');
    assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.id===tagged.id).tag,'pinote-app');
    const chooseFolder = manage.getByRole('button',{name:'Choose project folder',exact:true}), clearFolder = manage.getByRole('button',{name:'Clear project folder',exact:true});
    await clearFolder.click();
    await manage.locator('.folder-path').filter({hasText:'No project folder'}).waitFor();
    await chooseFolder.click({trial:true}); // The change has settled.
    assert.equal(await clearFolder.isDisabled(),true,'Without a folder there is nothing to clear');
    assert.equal(call('snapshot',{view:'active'}).tags.find(t=>t.name==='pinote-app').folder,null);
    await app.evaluate(({dialog},folder)=>{
      globalThis.__manageFolderDialog=dialog.showOpenDialog;
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});
    },root);
    try {
      await chooseFolder.click();
      await page.waitForFunction(folder=>document.querySelector('.tag-editor .folder-path')?.textContent===folder,root);
    } finally { await app.evaluate(({dialog})=>{dialog.showOpenDialog=globalThis.__manageFolderDialog;}); }
    assert.equal(call('snapshot',{view:'active'}).tags.find(t=>t.name==='pinote-app').folder,root);
    // A folder deleted while the page is open is reported until another one is set.
    const gone = join(root,'deleted-project'), missing = manage.getByText('This folder no longer exists or can’t be opened.',{exact:true});
    assert.equal(await missing.isVisible(),false);
    await mkdir(gone); call('tag_folder',{name:'pinote-app',folder:gone}); await rmdir(gone);
    await missing.waitFor();
    call('tag_folder',{name:'pinote-app',folder:root}); await missing.waitFor({state:'hidden'});
    for (const [width,height] of [[760,560],[420,560],[280,360]]) {
      await app.evaluate(({BrowserWindow},{width,height})=>BrowserWindow.getAllWindows()[0].setSize(width,height),{width,height});
      await page.waitForFunction(width=>innerWidth===width,width);
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      assert.equal(await manage.evaluate(n=>n.scrollWidth<=n.clientWidth),true,`No horizontal overflow at ${width}px`);
      if (width===760) {
        // The lists and the template editor fill the height: only their hints are between them and the footer.
        const templates = page.locator('#settings-pane-templates');
        const fills = (pane,part,most) => pane.evaluate((n,{part,most})=>{
          const below = n.querySelector('.settings-footer').getBoundingClientRect().top-n.querySelector(part).getBoundingClientRect().bottom;
          return below>=0 && below<most;
        },{part,most});
        assert.ok(await fills(manage,'.tag-list',50),'The tag list fills the height');
        await page.locator('#settings-tab-templates').click(); await templates.getByRole('button',{name:'New template',exact:true}).click();
        assert.ok(await fills(templates,'.tag-list',20),'The template list fills the height');
        assert.ok(await fills(templates,'.cm-editor',80),'The template editor fills the height');
        await page.locator('#settings-tab-tags').click();
      }
      assert.equal(await list.evaluate(n=>{
        const row=n.querySelector('.chosen').getBoundingClientRect(), box=n.getBoundingClientRect();
        return row.top>=box.top-1 && row.bottom<=box.bottom+1;
      }),true,'The selected tag stays visible when the list becomes shorter');
      await manage.evaluate(n=>{n.scrollTop=0;});
      await page.screenshot({path:join(root,`manage-tags-${width}.png`)});
      const remove = manage.getByRole('button',{name:'Delete saved tag…',exact:true});
      await remove.scrollIntoViewIfNeeded();
      const box=await remove.boundingBox(), viewport=await page.evaluate(()=>({width:innerWidth,height:innerHeight}));
      assert.ok(box.x>=0 && box.x+box.width<=viewport.width && box.y>=0 && box.y+box.height<=viewport.height,'Delete remains reachable after resizing');
      if(width===280) await page.screenshot({path:join(root,'manage-tags-narrow-editor.png')});
    }
    await search.fill('no-such-saved-tag');
    await list.getByText('No matching tags.',{exact:true}).waitFor();
    assert.equal(await list.getByRole('button').count(),0);
    assert.equal(await name.inputValue(),'pinote-app','Search must not discard the selected editor');
    await search.fill('');
    await searchListKeys(page,search,list,true);
    await manage.getByRole('button',{name:'Delete saved tag…',exact:true}).click();
    const confirm = page.getByRole('dialog',{name:/^Delete tag “.*”\?$/});
    await confirm.getByText('1 task loses this tag. Tasks and history are kept.').waitFor();
    await confirm.getByRole('button',{name:'Cancel',exact:true}).click();
    assert.ok(call('snapshot',{view:'active'}).tags.some(t=>t.name==='pinote-app'));
    await manage.getByRole('button',{name:'Delete saved tag…',exact:true}).click();
    await confirm.getByRole('button',{name:'Delete tag',exact:true}).click();
    await confirm.waitFor({state:'detached'});
    await list.getByRole('button',{name:'pinote-app',exact:true}).waitFor({state:'detached'});
    const after = call('snapshot',{view:'active'});
    assert.equal(after.tags.some(t=>t.name==='pinote-app'),false);
    assert.equal(after.notes.find(n=>n.id===tagged.id).tag,null,'Deleting a tag keeps its tasks');
    // The confirmation's checkbox also archives the tag's open tasks.
    const swept = call('add',{text:'Swept with its tag',tag:'sweep'});
    await list.getByRole('button',{name:'sweep',exact:true}).click();
    await manage.getByRole('button',{name:'Delete saved tag…',exact:true}).click();
    const sweep = confirm.getByRole('checkbox',{name:'Also move its open task to the archive as deleted, or as failed if started',exact:true});
    assert.equal(await sweep.isChecked(),false,'Archiving the tasks is opt-in');
    await sweep.check();
    await page.screenshot({path:join(root,'delete-tag-archive.png')});
    await confirm.getByRole('button',{name:'Delete tag',exact:true}).click();
    await confirm.waitFor({state:'detached'});
    await list.getByRole('button',{name:'sweep',exact:true}).waitFor({state:'detached'});
    assert.equal(call('snapshot',{view:'active'}).notes.some(n=>n.id===swept.id),false);
    assert.deepEqual((({state,tag})=>[state,tag])(call('snapshot',{view:'archive'}).notes.find(n=>n.id===swept.id)),['removed',null]);
    await list.getByRole('button',{name:'docs',exact:true}).click();
    await manage.getByRole('heading',{name:'docs',exact:true}).waitFor();
    call('delete_tag',{name:'docs'});
    await manage.getByRole('textbox',{name:'Tag name',exact:true}).waitFor({state:'detached'});
    // Base folder: a new tag's folder follows its name and is created with the tag.
    const base=join(root,'tag-base'), basePath=manage.locator('.tag-editor .folder-path');
    await mkdir(base); await writeFile(join(base,'blocked'),'');
    await manage.getByRole('button',{name:'Defaults',exact:true}).click();
    await app.evaluate(({dialog},folder)=>{globalThis.__baseFolderDialog=dialog.showOpenDialog; dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},base);
    try { await manage.getByRole('button',{name:'Choose base folder for new tags',exact:true}).click(); await basePath.filter({hasText:base}).waitFor(); }
    finally { await app.evaluate(({dialog})=>{dialog.showOpenDialog=globalThis.__baseFolderDialog;}); }
    // The path shows as soon as it is chosen, before it is saved.
    await untilInPage(page,async base=>(await window.pinote.loadState()).tagBaseFolder===base,base,'The base folder must reach the saved state');
    // A failed write restores every setting that applies only once saved, unless a newer save replaced it.
    {
      const settings=({tagBaseFolder,composerAtTop,exportFolder,toolbar,bulkActions,taskActions})=>({tagBaseFolder,composerAtTop,exportFolder,toolbar,bulkActions,taskActions});
      const load=()=>page.evaluate(()=>window.pinote.loadState());
      const save=(...states)=>page.evaluate(states=>Promise.all(states.map(state=>window.pinote.saveState(state).then(()=>'saved',()=>'failed'))),states);
      const failNextWrite=()=>app.evaluate(()=>{
        const fs=process.getBuiltinModule('node:fs/promises'), rename=fs.rename;
        fs.rename=async(from,to)=>{ if(!String(to).endsWith('state.json')) return rename(from,to); fs.rename=rename; throw new Error('Injected write failure'); };
      });
      const original=await load(), before={...original}; delete before.taskActions; // The whole suite has saved some by now, a part has not.
      assert.deepEqual(await save(before),['saved']);
      const changed={...before,composerAtTop:!before.composerAtTop,exportFolder:root,toolbar:{...before.toolbar,order:[...before.toolbar.order].reverse()},
        bulkActions:{order:['phone','edit','later','done','archive'],hidden:['phone']},
        taskActions:{order:['kitty','copy','start','done','archive','edit','schedule','tag'],hidden:[],primary:'start'}};
      assert.equal(before.tagBaseFolder,base); delete changed.tagBaseFolder; // One restored, one removed.
      await failNextWrite(); assert.deepEqual(await save(changed),['failed']);
      assert.deepEqual(settings(await load()),settings(before),'A failed write restores all six settings');
      await failNextWrite(); assert.deepEqual(await save(before,changed),['failed','saved']);
      assert.deepEqual(settings(await load()),settings(changed),'A failed write keeps a newer save');
      assert.deepEqual(await save(original),['saved']);
    }
    const tagName=create.getByRole('textbox',{name:'Name',exact:true}), tagFolder=create.locator('.folder-path');
    await manage.getByRole('button',{name:'Create saved tag',exact:true}).click();
    await tagName.fill('web/app');
    assert.equal(await tagFolder.textContent(),join(base,'web-app'),'"/" in a tag name cannot nest folders');
    const status=create.getByRole('status'), willCreate=status.filter({hasText:'Folder will be created with the tag'});
    await willCreate.waitFor();
    assert.deepEqual(await readdir(base),['blocked'],'Previewing a new folder must not create it');
    assert.equal(await page.evaluate(path=>window.pinote.tagFolderStatus('web/app',path),root),'unknown','A different path must not be probed');
    assert.equal(await page.evaluate(path=>window.pinote.tagFolderStatus(' '.repeat(20000)+'web/app',path),join(base,'web-app')),'unknown');
    await page.screenshot({path:join(root,'new-tag-base-folder.png')});
    await chmod(base,0o500);
    try { await status.filter({hasText:'Couldn’t check this folder'}).waitFor(); }
    finally { await chmod(base,0o700); }
    // The folder can appear or disappear while the dialog remains open.
    await mkdir(join(base,'web-app'));
    await status.filter({hasText:'Folder already exists'}).waitFor();
    await rmdir(join(base,'web-app'));
    await willCreate.waitFor();
    await create.getByRole('button',{name:'Create tag',exact:true}).click();
    await create.waitFor({state:'detached'});
    assert.equal(call('snapshot',{view:'active'}).tags.find(t=>t.name==='web/app').folder,join(base,'web-app'));
    // An existing tag keeps its folder; a name the backend rejects creates no folder.
    call('tag_folder',{name:'web/app',folder:root});
    await page.waitForFunction(folder=>document.querySelector('.tag-editor .folder-path')?.textContent===folder,root);
    await manage.getByRole('button',{name:'Create saved tag',exact:true}).click();
    await tagName.fill('Web/App');
    assert.equal(await tagFolder.textContent(),root);
    assert.equal(await status.isVisible(),false,'An existing tag keeps its saved folder');
    await create.getByRole('button',{name:'Create tag',exact:true}).click();
    await create.waitFor({state:'detached'});
    assert.equal(call('snapshot',{view:'active'}).tags.find(t=>t.name==='web/app').folder,root);
    await manage.getByRole('button',{name:'Create saved tag',exact:true}).click();
    await tagName.fill('x'.repeat(65));
    assert.equal(await tagFolder.textContent(),'No project folder');
    await create.getByRole('button',{name:'Create tag',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#notice')?.textContent.includes('cannot exceed 64'));
    assert.deepEqual((await readdir(base)).sort(),['blocked','web-app']);
    await page.keyboard.press('Escape'); await create.waitFor({state:'detached'});
    await page.getByRole('button',{name:'Dismiss notice',exact:true}).click();
    // Full case folding, and a tag created elsewhere while the dialog is open, keep the existing folder.
    call('create_tag',{name:'Straße',folder:root});
    await list.getByRole('button',{name:'Straße',exact:true}).waitFor({state:'attached'});
    for (const typed of ['STRASSE','race']) {
      await manage.getByRole('button',{name:'Create saved tag',exact:true}).click();
      await tagName.fill(typed);
      if (typed==='race') call('create_tag',{name:'race',folder:root});
      else {
        assert.equal(await tagFolder.textContent(),root,'A full case-fold match keeps its saved path');
        assert.equal(await status.isVisible(),false);
      }
      await create.getByRole('button',{name:'Create tag',exact:true}).click();
      await create.waitFor({state:'detached'});
    }
    assert.equal(call('snapshot',{view:'active'}).tags.find(t=>t.name==='Straße').folder,root);
    assert.equal(call('snapshot',{view:'active'}).tags.find(t=>t.name==='race').folder,root);
    await manage.getByRole('button',{name:'Create saved tag',exact:true}).click();
    await tagName.fill('blocked');
    await status.filter({hasText:'A file is using this name'}).waitFor();
    await create.getByRole('button',{name:'Create tag',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#notice')?.textContent.includes('exists but is not a folder'));
    assert.equal(call('snapshot',{view:'active'}).tags.some(t=>t.name==='blocked'),false,'A failed folder must not create the tag');
    await create.getByRole('button',{name:'Clear project folder',exact:true}).click();
    await tagFolder.filter({hasText:'No project folder'}).waitFor();
    assert.equal(await status.isVisible(),false,'Clearing the path clears its status');
    assert.equal(await create.getByRole('button',{name:'Clear project folder',exact:true}).isDisabled(),true);
    assert.ok(await create.getByRole('button',{name:'Choose project folder',exact:true}).evaluate(n=>n===document.activeElement),'Focus stays in the dialog');
    await create.getByRole('button',{name:'Create tag',exact:true}).click();
    await create.waitFor({state:'detached'});
    assert.equal(call('snapshot',{view:'active'}).tags.find(t=>t.name==='blocked').folder,null);
    await page.getByRole('button',{name:'Dismiss notice',exact:true}).click();
    await manage.getByRole('button',{name:'Defaults',exact:true}).click();
    for (const [width,height] of [[760,560],[280,360]]) {
      await app.evaluate(({BrowserWindow},{width,height})=>BrowserWindow.getAllWindows()[0].setSize(width,height),{width,height});
      await page.waitForFunction(width=>innerWidth===width,width);
      assert.equal(await manage.evaluate(n=>n.scrollWidth<=n.clientWidth),true,`No horizontal overflow at ${width}px`);
      await basePath.scrollIntoViewIfNeeded();
      await page.screenshot({path:join(root,`manage-tags-base-folder-${width}.png`)});
    }
    await manage.getByRole('button',{name:'Clear base folder',exact:true}).click();
    await basePath.filter({hasText:'No base folder'}).waitFor();
    assert.equal((await page.evaluate(()=>window.pinote.loadState())).tagBaseFolder,undefined);
    for (const name of ['web/app','blocked','Straße','race']) call('delete_tag',{name});
    await closeSettings(page);
    await app.evaluate(({BrowserWindow},bounds)=>BrowserWindow.getAllWindows()[0].setBounds(bounds),geometry);
  }
  // A Pi session saves handoff notes through the CLI on the same temporary data.
  const agentUpdate=(revision,next)=>{
    const p=spawnSync(resolve('../backend/bin/note'),['--no-notify','agent','update',String(first),'--expected-updated-at',revision,'--set-json',JSON.stringify({Next:next})],{env,encoding:'utf8',timeout:10000});
    assert.equal(p.status,0,p.stderr);
  };
  const task=call('snapshot',{view:'active'}).notes.find(n=>n.id===first);
  agentUpdate(task.updated_at,'Shared update from Pi\n\n' + 'Long preview paragraph.\n\n'.repeat(60));
  await page.getByRole('button',{name:'Unread agent update — click to view.',exact:true}).waitFor();
  await page.screenshot({path:join(root,'agent-update.png')});
  // The page keeps its scroll position through live updates and closes when its task is done.
  {
    const opener = page.locator(`[data-id="${first}"] [data-row-element="preview"]`), content = page.locator('.review-content');
    const preview = await openPreview(()=>opener.click());
    const openedEvent = call('snapshot',{view:'active'}).notes.find(n=>n.id===first).agent_event_id;
    await untilInPage(page,async ({id,event})=>(await window.pinote.loadState()).read[String(id)]===event,{id:first,event:openedEvent},'Opening the preview must mark the agent event read');
    assert.ok(await content.evaluate(node=>node.scrollTop)>0,'An unread update opens at the fields');
    await content.evaluate(node=>{node.scrollTop=100;});
    const latest = call('snapshot',{view:'active'}).notes.find(n=>n.id===first);
    agentUpdate(latest.updated_at,'Live preview update\n\n'+'Long preview paragraph.\n\n'.repeat(60));
    await preview.getByText('Live preview update',{exact:true}).waitFor();
    assert.equal(await content.evaluate(node=>node.scrollTop),100);
    assert.equal((await page.evaluate(()=>window.pinote.loadState())).read[String(first)],openedEvent,'Live updates must not acknowledge a later agent event');
    await dismissPreview(preview);
    assert.ok(await opener.evaluate(node=>node===document.activeElement),'Focus returns to the row button');
    await page.keyboard.press('Enter');
    await preview.getByRole('button',{name:'Copy note',exact:true}).click();
    assert.equal(await app.evaluate(({clipboard})=>clipboard.readText()),latest.text);
    await preview.getByRole('button',{name:'Edit text (Ctrl+E)',exact:true}).click();
    const editor = preview.getByRole('textbox',{name:'Task text',exact:true});
    await editor.waitFor(); await page.keyboard.press('Escape'); await editor.waitFor({state:'detached'});
    assert.ok(await preview.isVisible(),'Escape stops editing and keeps the page');
    const cli=spawnSync(resolve('../backend/bin/note'),['--no-notify','done',String(first)],{env,encoding:'utf8'}); assert.equal(cli.status,0,cli.stderr);
    await preview.waitFor({state:'detached'});
    await page.locator(`[data-id="${first}"]`).waitFor({state:'detached'});

    // An ordinary task is started and completed from its page, which shows its title once: in the text, then in the header after scrolling.
    const plain = call('add',{text:'Water the beds\n\nTwice a week.',tag:null}), row = page.locator(`[data-id="${plain.id}"]`);
    const heading = preview.locator('.review-title'), primary = preview.locator('.controls button.primary');
    await row.waitFor(); await openPreview(()=>row.locator('[data-row-element="preview"]').click());
    assert.equal(await heading.textContent(),'Water the beds'); await preview.locator('header h2').waitFor({state:'hidden'});
    assert.equal(await preview.locator('.agent-review, .agent, aside > *').count(),0);
    await preview.locator('.controls').getByText('Not started',{exact:true}).waitFor();
    await preview.getByRole('button',{name:'Assign to agent',exact:true}).waitFor();
    assert.equal(await primary.getAttribute('aria-label'),'Start');
    const saved = call('snapshot',{view:'active'}).notes.find(n=>n.id===plain.id);
    call('edit',{id:plain.id,revision:saved.updated_at,text:'Water the beds '.repeat(20)+'\n\nTwice a week.'});
    await heading.getByText('Water the beds Water the beds').waitFor();
    // A saved edit shows without waiting for the next poll, which a hidden document skips.
    await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});});
    await preview.getByRole('button',{name:'Edit text (Ctrl+E)',exact:true}).click();
    const plainEditor = page.getByRole('dialog',{name:`Task ${plain.id}`,exact:true}).getByRole('textbox',{name:'Task text'});
    await plainEditor.fill('Water the pots\n\nTwice a week.'); await plainEditor.press('Control+Enter');
    await heading.getByText('Water the pots',{exact:true}).waitFor({timeout:5000});
    await page.evaluate(()=>{delete document.hidden;});
    // Literal text keeps whitespace that the header collapses.
    const gui = join(env.XDG_CONFIG_HOME,'pinote','config.toml');
    await mkdir(join(env.XDG_CONFIG_HOME,'pinote'),{recursive:true}); await writeFile(gui,'[gui]\nmarkdown_preview = false\n');
    call('edit',{id:plain.id,revision:call('snapshot',{view:'active'}).notes.find(n=>n.id===plain.id).updated_at,text:"printf 'a    b'"});
    await preview.locator('.review-task > .literal').getByText("printf 'a    b'").waitFor();
    await rm(gui);
    await primary.click();
    await preview.locator('.controls').getByText('In progress',{exact:true}).waitFor();
    await preview.getByRole('button',{name:'Complete',exact:true}).click();
    await preview.waitFor({state:'detached'});
    assert.equal(call('snapshot',{view:'archive'}).notes.find(n=>n.id===plain.id).state,'done');
  }
  // Reach a real failed launch: nonexistent folders are now rejected before effects.
  const kittyBin=join(root,'failed-kitty-bin'), kittyMarker=join(root,'kitty-launch-attempted');
  await mkdir(kittyBin);
  await writeFile(join(kittyBin,'kitty'),`#!/bin/sh\nprintf attempted > '${kittyMarker}'\nexit 1\n`,{mode:0o700});
  await writeFile(join(kittyBin,'pi'),'#!/bin/sh\nexit 0\n',{mode:0o700});
  const originalPath=await app.evaluate(()=>process.env.PATH);
  await app.evaluate(({dialog},{directory,path})=>{process.env.PATH=path;dialog.showOpenDialog=async()=>({canceled:false,filePaths:[directory]});},{directory:root,path:`${kittyBin}:${originalPath}`});
  await selectTaskAction(page, added.id, 'Start in Kitty…');
  await page.getByRole('button',{name:'I checked, unlock Pinote',exact:true}).click();
  assert.equal(await readFile(kittyMarker,'utf8'),'attempted','The failure must follow an actual external launch');
  await app.evaluate((_,path)=>{process.env.PATH=path;},originalPath);
  assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.id===added.id).state,'in_progress','A real failed Kitty launch retains the saved start');
  await page.waitForFunction(()=>document.querySelector('#draft').getAttribute('aria-readonly')==='false');
  await page.getByRole('textbox',{name:'Add a task…',exact:true}).fill('Unfinished draft preserved');
  // The debounced state save reaches disk before its directory is made read-only.
  for(let i=0;JSON.parse(await readFile(join(env.XDG_DATA_HOME,'pinote/electron/state.json'),'utf8').catch(()=>'{}')).draft!=='Unfinished draft preserved';i++) { assert.ok(i<200,'The draft must reach the saved state'); await page.waitForTimeout(10); }
  // A failed close must preserve the window/draft and allow a later successful close.
  await selectTaskAction(page, added.id, 'Edit text…');
  const failedCloseEditor=page.locator('.cm-content[aria-label="Task text"]');
  await failedCloseEditor.fill('Private draft before failed close');
  await chmod(stateDir,0o500);
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close());
  await page.getByText(/Could not finish closing:/).waitFor();
  assert.equal(await page.evaluate(()=>document.body.inert),false,'Failed close must restore interaction');
  assert.equal(await failedCloseEditor.evaluate(input=>input.getAttribute('aria-readonly')==='true'),false,'Failed close must restore the editor');
  await failedCloseEditor.focus();
  await page.keyboard.press('End');
  await page.keyboard.type(' — still writable');
  assert.equal(await sourceValue(failedCloseEditor),'Private draft before failed close — still writable');
  await chmod(stateDir,0o700);
  await page.getByRole('button',{name:'Retry saving changes (Ctrl+S)',exact:true}).click();
  await page.locator('.edit-status:empty:not([data-pending])').waitFor({state:'attached'});
  await failedCloseEditor.fill(closedText);
  await page.getByRole('button',{name:'Change tag: No tag',exact:true}).click();
  await page.getByRole('searchbox',{name:'Search tags',exact:true}).fill('Created at app close');
  await page.getByRole('button',{name:'Create tag “Created at app close”…',exact:true}).click();
  await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},root);
  await page.getByRole('button',{name:'Choose project folder',exact:true}).click();
  await writeFile(faultFile,'slow-create-tag');
  await page.getByRole('button',{name:'Create tag',exact:true}).click();
  let creationCommitted=false;
  // The edit and refreshes queued before it can take seconds on a busy machine.
  for(let i=0;i<1000;i++) { if(await readFile(createTagMarker,'utf8').catch(()=>null)==='committed') {creationCommitted=true;break;} await new Promise(r=>setTimeout(r,10)); }
  assert.ok(creationCommitted,'Tag creation must commit while its acknowledgement is delayed');
  const closed = app.waitForEvent('close');
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close());
  await closed; app=undefined;
  const saved = JSON.parse(await readFile(join(env.XDG_DATA_HOME,'pinote/electron/state.json'),'utf8'));
  assert.equal(saved.draft,'Unfinished draft preserved');
  const afterClose=call('snapshot',{view:'active'});
  const savedAtClose=afterClose.notes.find(n=>n.id===added.id);
  assert.equal(savedAtClose.text,closedText,'App close must drain a fresh edit before quitting');
  assert.equal(savedAtClose.tag,'Created at app close','App close must retain the accepted tag assignment, not just create a registry tag');
  assert.equal(afterClose.tags.find(t=>t.name==='Created at app close').folder,root);
  assert.equal(saved.edits[String(added.id)],undefined);
  }
  if (runs('recovery')) {
  // Submit in the same event-loop turn as paste: no debounce may be required for safety.
  const reopen=async(collapsed=false)=>{app=await launchApp({args:[],env});const p=await app.firstWindow();await p.locator(collapsed?'#draft':'.task-row').first().waitFor();await installNativeMenuProbe();return p;};
  const close=async()=>{const done=app.waitForEvent('close');await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close());await done;app=undefined;};
  // Instead of a sleep: the renderer has the new size and main reports the requested bounds.
  const setBounds=async b=>{
    // The app ignores a resize while it places its new window, and one within 150 ms of its own that a window manager could have made: let it settle first.
    for(let i=0,same=0,last='';same<30;i++) {
      const now=JSON.stringify(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getBounds()));
      same=now===last?same+1:0; last=now;
      assert.ok(i<1000,`The window must stop resizing itself: ${now}`); await reopened.waitForTimeout(10);
    }
    await app.evaluate(({BrowserWindow},b)=>BrowserWindow.getAllWindows()[0].setBounds(b),b);
    await reopened.waitForFunction(({width,height})=>innerWidth===width && innerHeight===height,b);
    for(let i=0;;i++) {
      const now=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getBounds());
      if(now.x===b.x && now.y===b.y && now.width===b.width && now.height===b.height) return;
      assert.ok(i<200,`The window must take the requested bounds: ${JSON.stringify(now)}`); await reopened.waitForTimeout(10);
    }
  };
  // The renderer has handled the scroll and main holds the state the next close saves.
  const scrollSaved=()=>untilInPage(reopened,async()=>(await window.pinote.loadState()).scroll?.ordinary===document.getElementById('ordinary').scrollTop,undefined,'The scroll position must reach the saved state');
  const {revision}=call('edit',{id:added.id,revision:call('snapshot',{view:'active'}).notes.find(n=>n.id===added.id).updated_at,text:closedText});
  call('transition',{id:added.id,revision,state:'active',action:'start'}); await close();
  let reopened=await reopen();
  // Restore working state together, not just text: the draft must retain its tag.
  {
    const composer = () => reopened.getByRole('textbox',{name:'Add a task…',exact:true});
    await reopened.getByRole('button',{name:/^New-task tag:/}).click();
    await reopened.getByRole('dialog',{name:'New-task tag',exact:true}).locator('[data-tag="Work"]').click();
    await composer().fill('Restart keeps the draft and its tag');
    await reopened.getByRole('button',{name:/^Filter by tag:/}).click();
    await reopened.getByRole('button',{name:'Clear selection (in-progress only)',exact:true}).click();
    await reopened.getByRole('searchbox',{name:'Search tags',exact:true}).fill('Work');
    await reopened.getByRole('dialog',{name:'Filter by tag',exact:true}).locator('[data-tag="Work"]').click();
    await reopened.keyboard.press('Escape');
    await setBounds({x:110,y:90,width:420,height:360});
    await reopened.locator('#ordinary').evaluate(node=>{node.scrollTop=420;});
    await scrollSaved();
    const scroll=await reopened.locator('#ordinary').evaluate(node=>node.scrollTop);
    assert.ok(scroll>0);
    const expanded=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getBounds());
    const before=await reopened.evaluate(()=>window.pinote.loadState());
    await selectNativeMenu(() => reopened.getByRole('button',{name:'Menu',exact:true}).click(), 'collapse');
    await reopened.getByRole('button',{name:'Expand checklist',exact:true}).waitFor(); // Shown while collapsed, though the toolbar leaves it out.
    await close(); // Flushes even changes made inside the debounce period.
    // A collapsed restart intentionally has no visible task rows.
    reopened=await reopen(true);
    await reopened.getByRole('button',{name:'Expand checklist',exact:true}).waitFor();
    await reopened.waitForTimeout(350);
    assert.equal(await reopened.locator('#checklist').isVisible(),false);
    assert.equal(await reopened.evaluate(()=>innerHeight),await reopened.evaluate(()=>document.querySelector('#composer').offsetHeight+12),'A collapsed window fits the editor and toolbar');
    // Later is a page that makes room for itself, also when collapsed.
    const collapsedHeight=await reopened.evaluate(()=>innerHeight), later=reopened.getByRole('dialog',{name:'Later',exact:true});
    for(const leave of [()=>later.getByRole('button',{name:'Back to tasks',exact:true}).click(),()=>reopened.keyboard.press('Escape')]) {
      await selectNativeMenu(() => reopened.getByRole('button',{name:'Menu',exact:true}).click(), 'later');
      await reopened.waitForFunction(()=>innerHeight===325+document.querySelector('#composer').offsetHeight);
      const box=await later.boundingBox();
      assert.deepEqual([box.width,box.height],[await reopened.evaluate(()=>document.querySelector('.overlay').clientWidth),(await reopened.locator('#composer').boundingBox()).y-5],'Later fills the window above the editor');
      await reopened.screenshot({path:join(root,'later-collapsed.png')});
      await leave(); await later.waitFor({state:'detached'});
      await reopened.waitForFunction(height=>innerHeight===height,collapsedHeight);
    }
    assert.equal(await sourceValue(composer()),'Restart keeps the draft and its tag');
    assert.equal(await reopened.getByRole('button',{name:'New-task tag: Work',exact:true}).count(),1);
    const restored=await reopened.evaluate(()=>window.pinote.loadState());
    assert.deepEqual(restored.filters,['Work']);
    for(const key of ['edits','read','taskActions']) assert.deepEqual(restored[key],before[key]);
    await reopened.screenshot({path:join(root,'restart-collapsed.png')});
    await reopened.getByRole('button',{name:'Expand checklist',exact:true}).click();
    await reopened.waitForTimeout(350);
    assert.deepEqual(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getBounds()),expanded);
    assert.equal(await reopened.locator('#ordinary').evaluate(node=>node.scrollTop),scroll);
    await reopened.screenshot({path:join(root,'restart-restored.png')});
    await composer().press('Enter');
    await reopened.locator('.task-title').filter({hasText:'Restart keeps the draft and its tag'}).waitFor();
    const addedAfterRestart=call('snapshot',{view:'active'}).notes.find(n=>n.text==='Restart keeps the draft and its tag');
    assert.equal(addedAfterRestart?.tag,'Work');
    // Moving the collapsed window to the top must not clamp its hidden expanded rectangle.
    await selectNativeMenu(() => reopened.getByRole('button',{name:'Menu',exact:true}).click(), 'collapse');
    await reopened.waitForTimeout(200);
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setPosition(110,0));
    await close(); reopened=await reopen(true);
    await reopened.getByRole('button',{name:'Expand checklist',exact:true}).waitFor();
    await reopened.waitForTimeout(350);
    assert.equal((await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getBounds())).y,0);
    await reopened.getByRole('button',{name:'Expand checklist',exact:true}).click();
    await reopened.locator('.task-row').first().waitFor(); // The first list returns to the saved scroll position.
    // Clearing the creation tag and selecting All must survive another restart too.
    await reopened.getByRole('button',{name:'New-task tag: Work',exact:true}).click({button:'right'});
    await reopened.getByRole('button',{name:/^Filter by tag:/}).click();
    await reopened.getByRole('button',{name:'Select all tags',exact:true}).click();
    await reopened.keyboard.press('Escape');
    await reopened.locator('#ordinary').evaluate(node=>{node.scrollTop=210;});
    await scrollSaved();
    await close(); reopened=await reopen();
    assert.equal(await reopened.getByRole('button',{name:'New-task tag: No tag',exact:true}).count(),1);
    assert.equal((await reopened.evaluate(()=>window.pinote.loadState())).filters,null);
    assert.equal(await reopened.locator('#ordinary').evaluate(node=>node.scrollTop),210);
    // Window settings: fixed start-up position and size replace the last ones; Remember last restores them.
    {
      const settings=()=>reopened.locator('#settings-pane-window');
      const group=name=>settings().getByRole('radiogroup',{name,exact:true}), sort=name=>settings().getByRole('group',{name:'Sort tasks',exact:true}).getByRole('combobox',{name,exact:true});
      const open=async()=>{await openSettingsTab(reopened,'window');await settings().locator('input[name="window-size"]:checked').waitFor();};
      const save=async()=>{await settings().getByRole('button',{name:'Save window settings',exact:true}).click();await settingsSaved(reopened,'Window');await closeSettings(reopened);};
      const bounds=()=>app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getBounds());
      const last={x:150,y:120,width:430,height:330}, original=await bounds();
      const restart=async()=>{await setBounds(last);await close();reopened=await reopen();await reopened.waitForTimeout(350);};
      // Saved with its Save button: Autosave is off until this workflow ends.
      await setAutosave(reopened,false);
      await open();
      for(const name of ['Starting position','Starting size']) assert.equal(await group(name).getByRole('radio',{name:'Remember last',exact:true}).isChecked(),true);
      assert.equal(await settings().getByRole('spinbutton',{name:'X',exact:true}).isHidden(),true,'Fixed values show only when they apply');
      assert.equal(await group('Open images in').getByRole('radio',{name:'Image window',exact:true}).isChecked(),true,'Images open in the image window by default');
      await group('Open images in').getByRole('radio',{name:'System viewer',exact:true}).check();
      assert.equal(await group('Pinned tasks position').getByRole('radio',{name:'Above tasks',exact:true}).isChecked(),true);
      await group('Pinned tasks position').getByRole('radio',{name:'Top of window',exact:true}).check();
      assert.deepEqual([await sort('Not started').inputValue(),await sort('In progress').inputValue()],['oldest','oldest']);
      await sort('Not started').selectOption('newest'); await sort('In progress').selectOption('turn');
      await settings().getByRole('checkbox',{name:'Group by tag',exact:true}).check();
      await group('Starting position').getByRole('radio',{name:'Fixed',exact:true}).check();
      await reopened.waitForFunction(()=>document.querySelector('[data-key="y"]')?.value!=='');
      assert.equal(await settings().getByRole('spinbutton',{name:'X',exact:true}).inputValue(),String(original.x),'Fixed values start from the current window');
      await settings().getByRole('spinbutton',{name:'X',exact:true}).fill('40');
      await settings().getByRole('spinbutton',{name:'Y',exact:true}).fill('60');
      await group('Starting size').getByRole('radio',{name:'Fixed',exact:true}).check();
      await settings().getByRole('spinbutton',{name:'Width',exact:true}).fill('100');
      await settings().getByRole('button',{name:'Save window settings',exact:true}).click();
      await reopened.waitForFunction(()=>!document.querySelector('#settings-pane-window [data-key=width]').disabled);
      assert.deepEqual(await reopened.evaluate(async()=>{const {taskSort,progressSort}=await window.pinote.loadState();return [taskSort,progressSort];}),['newest','turn']);
      assert.equal(await settings().getByRole('button',{name:'Save window settings',exact:true}).isDisabled(),true,'Sizes below the window minimum are rejected, but do not hold up the task order');
      await settings().getByRole('spinbutton',{name:'Width',exact:true}).fill('360');
      await settings().getByRole('spinbutton',{name:'Height',exact:true}).fill('300');
      await reopened.screenshot({path:join(root,'window-settings.png')});
      await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setBounds({x:20,y:20,width:280,height:300}));
      await reopened.waitForFunction(()=>innerWidth===280);
      assert.ok(await settings().evaluate(n=>n.scrollWidth<=n.clientWidth),'Window settings must fit narrow windows');
      await reopened.screenshot({path:join(root,'window-settings-narrow.png')});
      await save(); await restart();
      assert.deepEqual(await bounds(),{x:40,y:60,width:360,height:300},'Fixed start-up geometry replaces the last one');
      await open();
      assert.equal(await settings().getByRole('spinbutton',{name:'Height',exact:true}).inputValue(),'300');
      assert.equal(await group('Open images in').getByRole('radio',{name:'System viewer',exact:true}).isChecked(),true,'The image setting survives a restart');
      assert.equal(await group('Pinned tasks position').getByRole('radio',{name:'Top of window',exact:true}).isChecked(),true,'The pinned tasks position survives a restart');
      {
        assert.deepEqual([await sort('Not started').inputValue(),await sort('In progress').inputValue()],['newest','turn'],'The task orders survive a restart');
        await closeSettings(reopened);
        const shown=()=>reopened.locator('#ordinary [data-id]').evaluateAll(rows=>rows.map(row=>Number(row.dataset.id)));
        const wanted=(ids,byTag)=>{
          const tag=new Map(call('snapshot',{view:'active'}).notes.map(n=>[n.id,n.tag]));
          return [...ids].sort((a,b)=>(byTag?Number(!tag.get(a))-Number(!tag.get(b))||(tag.get(a)??'').localeCompare(tag.get(b)??''):0)||(byTag?b-a:a-b));
        };
        const grouped=await shown(); assert.ok(grouped.length>2); assert.deepEqual(grouped,wanted(grouped,true),'Tags A to Z, the newest task of each first');
        // The pointer holds the rows, but a new task joins its place among them.
        await reopened.locator('#ordinary [data-id]').first().hover();
        call('add',{text:'Joins its tag',tag:'Work'});
        await reopened.locator('#ordinary').getByText('Joins its tag',{exact:true}).waitFor();
        const joined=await shown(); assert.equal(joined.length,grouped.length+1); assert.deepEqual(joined,wanted(joined,true));
        await open();
        await sort('Not started').selectOption('oldest'); await sort('In progress').selectOption('oldest'); await settings().getByRole('checkbox',{name:'Group by tag',exact:true}).uncheck();
        await save(); assert.deepEqual(await shown(),wanted(joined,false)); await open();
      }
      assert.equal(await reopened.locator('#app.pins-top').count(),1);
      await group('Open images in').getByRole('radio',{name:'Image window',exact:true}).check();
      for(const name of ['Starting position','Starting size']) await group(name).getByRole('radio',{name:'Remember last',exact:true}).check();
      await save(); await restart();
      assert.deepEqual(await bounds(),last,'Remember last restores the last geometry');
      // A fixed position keeps its requested top after the content fit shrinks a tall remembered size,
      // unless the fitted height needs the room.
      const area=await app.evaluate(({BrowserWindow,screen})=>screen.getDisplayMatching(BrowserWindow.getAllWindows()[0].getBounds()).workArea);
      const top=area.y+area.height-150;
      await close();
      await writeFile(join(env.XDG_DATA_HOME,'pinote/electron/window.json'),JSON.stringify({x:20,y:20,width:420,height:800,manualSize:false,startup:{position:{x:40,y:top}}}));
      reopened=await reopen(); await reopened.waitForTimeout(700);
      const fitted=await bounds();
      assert.equal(fitted.x,40);
      assert.equal(fitted.y,Math.min(top,area.y+area.height-fitted.height),'Fitted windows keep the fixed top while they fit on screen');
      assert.ok(fitted.height<Math.min(800,area.height),'The content fit still applies');
      // Resizes while a fit settles: one the window manager could have made keeps the fit, any other is the user's and stays.
      const fitThenResize=async size=>{
        await app.evaluate(({BrowserWindow},[width,height])=>{const win=BrowserWindow.getAllWindows()[0];win.once('resize',()=>setImmediate(()=>win.setSize(width,height)));},size);
        await reopened.evaluate(height=>window.pinote.fit(height),fitted.height+60);
        await reopened.waitForTimeout(350);
        await reopened.evaluate(height=>window.pinote.fit(height),fitted.height);
        const {width,height}=await bounds(); return [width,height];
      };
      assert.deepEqual(await fitThenResize([fitted.width,fitted.height+30]),[fitted.width,fitted.height],'An adjusted fit does not count as a resize by the user');
      assert.deepEqual(await fitThenResize([600,450]),[600,450],'A resize just after a fit is kept');
      await open();
      await group('Starting position').getByRole('radio',{name:'Remember last',exact:true}).check();
      await save(); await setAutosave(reopened,true);
      await app.evaluate(({BrowserWindow},b)=>BrowserWindow.getAllWindows()[0].setBounds(b),original);
      await reopened.waitForTimeout(350);
    }
    // A tag removed while closed must not leave a restored draft using a stale tag.
    call('create_tag',{name:'Restart-only tag',folder:null});
    await reopened.getByRole('button',{name:'New-task tag: No tag',exact:true}).click();
    await reopened.getByRole('dialog',{name:'New-task tag',exact:true}).locator('[data-tag="Restart-only tag"]').click();
    await close(); call('delete_tag',{name:'Restart-only tag'}); reopened=await reopen();
    assert.equal(await reopened.getByRole('button',{name:'New-task tag: No tag',exact:true}).count(),1);
  }
  // Unchanged tasks are read again only after 8.5 seconds, or when the window takes focus and no read is under way.
  const polls=async(count=8)=>{for(let i=0;i<count;i++) {await reopened.evaluate(()=>window.dispatchEvent(new Event('focus')));await reopened.waitForTimeout(250);}};
  // One busy poll recovers by itself. The next poll records its recovery after the busy reply was handled.
  await writeFile(faultFile,'busy-snapshot-once'); await polls(1);
  for(let i=0;await readFile(faultFile,'utf8')!=='busy-snapshot-recovered';i++) { assert.ok(i<750,'Polling must continue after a busy reply'); await new Promise(r=>setTimeout(r,20)); }
  assert.equal(await reopened.getByText('busy: Injected brief contention').count(),0,'One busy poll must not leave a notice');
  // A lasting refresh error is shown once, and goes away with the next successful refresh.
  const refreshError=reopened.getByText('busy: Injected rapid failure',{exact:true});
  await writeFile(faultFile,'snapshot'); await polls(2); await refreshError.waitFor();
  await reopened.getByRole('button',{name:'Dismiss notice',exact:true}).click();
  await polls(); assert.equal(await reopened.locator('#notice').isHidden(),true,'A dismissed refresh error must not return');
  await writeFile(faultFile,''); await polls(4);
  await writeFile(faultFile,'snapshot'); await polls(2); await refreshError.waitFor();
  await writeFile(faultFile,''); await polls(1); await refreshError.waitFor({state:'hidden'});
  // Before the first load, adding keeps the text and says to try again.
  await close(); await writeFile(faultFile,'snapshot'); reopened=await reopen(true);
  await reopened.getByText('Loading tasks…',{exact:true}).waitFor();
  const early=reopened.getByRole('textbox',{name:'Add a task…',exact:true});
  await reopened.waitForFunction(()=>document.querySelector('#draft').getAttribute('aria-readonly')==='false');
  await early.fill('Typed before loading'); await early.press('Enter');
  const stillLoading=reopened.getByText('Tasks are still loading, so nothing was saved. Try again in a moment.',{exact:true}); await stillLoading.waitFor();
  assert.equal(await sourceValue(early),'Typed before loading');
  await reopened.screenshot({path:join(root,'loading.png')});
  await writeFile(faultFile,''); await reopened.locator('.task-row').first().waitFor(); await stillLoading.waitFor({state:'hidden'});
  assert.equal(await reopened.getByText('Loading tasks…',{exact:true}).count(),0);
  await writeFile(faultFile,'add');
  await reopened.evaluate(()=>{const input=document.querySelector('#draft');input.focus();window.getSelection().selectAllChildren(input);const data=new DataTransfer();data.setData('text/plain','Rapid uncertain add draft');input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:13,bubbles:true}));});
  await reopened.getByRole('button',{name:'I checked, unlock Pinote',exact:true}).waitFor();
  await writeFile(faultFile,'snapshot'); await polls(2);
  await reopened.getByText('busy: Injected rapid failure',{exact:true}).waitFor();
  assert.equal(await reopened.getByRole('button',{name:'I checked, unlock Pinote',exact:true}).count(),1);
  assert.equal(await reopened.getByRole('button',{name:'Dismiss notice',exact:true}).count(),0);
  await reopened.screenshot({path:join(root,'recovery.png')});
  // The new-task field says why it is locked, and a short window shows the whole warning.
  await reopened.getByText('Locked: check the warning above, then unlock',{exact:true}).waitFor();
  const openBounds=await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getBounds());
  await setBounds({...openBounds,width:300,height:180});
  assert.ok(await reopened.locator('#notice').evaluate(n=>n.scrollHeight<=n.clientHeight),'A short window must not cut off the warning');
  assert.ok(await reopened.locator('#checklist').evaluate(n=>n.offsetHeight>=100),'Tasks to check must stay reachable in a short window');
  await reopened.screenshot({path:join(root,'recovery-short.png')});
  await setBounds(openBounds);
  // Recovery keeps copy, export and private editing available, but disables all write actions.
  const readonlyActions=reopened.getByRole('button',{name:`Actions for task ${added.id}`,exact:true});
  await readonlyActions.click();
  const readonlyBar=reopened.getByRole('toolbar');
  for(const name of ['Start in Kitty…','Duplicate task','Reset progress','Complete','Mark as failed','Change tag…','Later or reminder…']) {
    assert.equal(await readonlyBar.getByRole('button',{name,exact:true}).isDisabled(),true,`${name} must be disabled during recovery`);
  }
  for(const name of ['Copy note','Export to Markdown…','Edit text…']) assert.equal(await readonlyBar.getByRole('button',{name,exact:true}).isEnabled(),true);
  assert.ok(await readonlyBar.getByRole('button',{name:'Edit text…',exact:true}).evaluate(n=>n===document.activeElement));
  await reopened.keyboard.press('ArrowRight');
  assert.ok(await readonlyBar.getByRole('button',{name:'Go to Kitty tab',exact:true}).evaluate(n=>n===document.activeElement));
  await reopened.keyboard.press('ArrowRight');
  assert.ok(await readonlyBar.getByRole('button',{name:'Copy note',exact:true}).evaluate(n=>n===document.activeElement));
  await reopened.keyboard.press('ArrowRight');
  assert.ok(await readonlyBar.getByRole('button',{name:'Export to Markdown…',exact:true}).evaluate(n=>n===document.activeElement));
  await reopened.keyboard.press('ArrowRight');
  assert.ok(await readonlyBar.getByRole('button',{name:'Edit text…',exact:true}).evaluate(n=>n===document.activeElement),'Arrow navigation must skip disabled actions');
  await reopened.keyboard.press('Escape');
  await readonlyActions.click();
  await writeFile(faultFile,''); await close();
  assert.equal(JSON.parse(await readFile(join(stateDir,'state.json'),'utf8')).draft,'Rapid uncertain add draft');
  reopened=await reopen();
  await reopened.getByRole('button',{name:'I checked, unlock Pinote',exact:true}).click();
  // Enabling writes re-renders the rows, which would close an action bar opened before it applies.
  await reopened.waitForFunction(()=>document.querySelector('#draft').getAttribute('aria-readonly')==='false');
  await selectTaskAction(reopened, added.id, 'Edit text…');
  await writeFile(faultFile,'edit');
  await reopened.evaluate(()=>{const input=document.querySelector('.cm-content[aria-label="Task text"]');input.focus();window.getSelection().selectAllChildren(input);const data=new DataTransfer();data.setData('text/plain','Rapid uncertain edit draft');input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:13,ctrlKey:true,bubbles:true}));});
  await reopened.getByRole('button',{name:'I checked, unlock Pinote',exact:true}).waitFor();
  await close();
  const submitted=JSON.parse(await readFile(join(stateDir,'state.json'),'utf8'));
  assert.equal(submitted.edits[String(added.id)].text,'Rapid uncertain edit draft');
  assert.ok(!call('snapshot',{view:'active'}).notes.some(n=>n.text==='Rapid uncertain add draft'));
  assert.equal(call('snapshot',{view:'active'}).notes.find(n=>n.id===added.id).text,closedText);
  await writeFile(faultFile,''); reopened=await reopen();
  // A renderer crash cannot wait forever for a reply from the dead renderer or replay its draft.
  const crashed=app.waitForEvent('close');
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer());
  await crashed; app=undefined;
  const recovered=JSON.parse(await readFile(join(stateDir,'state.json'),'utf8'));
  assert.equal(recovered.draft,'Rapid uncertain add draft'); assert.equal(recovered.edits[String(added.id)].text,'Rapid uncertain edit draft'); assert.match(recovered.warning,/previous operation may have succeeded/);
  // Hold only finish-close, after the renderer's final persistence, to expose late input deterministically.
  reopened=await reopen();
  await reopened.getByRole('button',{name:'I checked, unlock Pinote',exact:true}).click();
  // Enabling writes re-renders the rows, which would close an action bar opened before it applies.
  await reopened.waitForFunction(()=>document.querySelector('#draft').getAttribute('aria-readonly')==='false');
  await selectTaskAction(reopened, added.id, 'Edit text…');
  const closingText='Private editor draft frozen at final close';
  const closingEditor=reopened.locator('.cm-content[aria-label="Task text"]');
  await closingEditor.fill(closingText);
  await app.evaluate(({ipcMain})=>{
    const original=ipcMain._invokeHandlers.get('finish-close');
    if(typeof original!=='function') throw new Error('Missing finish-close IPC handler');
    ipcMain.removeHandler('finish-close');
    ipcMain.handle('finish-close',async(...args)=>{
      globalThis.__e2eFinishCloseWaiting=true;
      await new Promise(resolve=>setTimeout(resolve,1000));
      return original(...args);
    });
  });
  const frozenClose=app.waitForEvent('close');
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close());
  let finishCloseWaiting=false;
  for(let i=0;i<100;i++) {
    finishCloseWaiting=await app.evaluate(()=>globalThis.__e2eFinishCloseWaiting===true);
    if(finishCloseWaiting) break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.ok(finishCloseWaiting,'Final persistence must reach the delayed finish-close handler');
  assert.equal(await reopened.evaluate(()=>document.body.inert),true,'Closing must freeze all UI interaction');
  assert.equal(await closingEditor.evaluate(input=>input.getAttribute('aria-readonly')==='true'),true,'Closing must freeze the open editor');
  await reopened.keyboard.press('End');
  await reopened.keyboard.type(' LATE INPUT MUST NOT ENTER');
  assert.equal(await sourceValue(closingEditor),closingText,'Actual keyboard input must not change the closing draft');
  await frozenClose; app=undefined;
  assert.equal(JSON.parse(await readFile(join(stateDir,'state.json'),'utf8')).edits[String(added.id)].text,closingText);
  reopened=await reopen();
  assert.equal((await reopened.evaluate(()=>window.pinote.loadState())).edits[String(added.id)].text,closingText,'Recovered drafts stay paused on reopen and close, without automatic replay');

  // Warning metadata has its own budget: a valid near-capacity cache must survive crash recovery.
  const contentLimit=1024*1024, warningExpansionLimit=6*4096;
  const capacityState=await reopened.evaluate(()=>window.pinote.loadState());
  capacityState.draft=''; capacityState.read={}; capacityState.edits={}; capacityState.warning='';
  delete capacityState.promptHistory; delete capacityState.seenSettings; // Dropped, not rejected, when space runs out.
  for(let id=1;id<=16;id++) capacityState.edits[String(id)]={text:'a'.repeat(65536),revision:'capacity-revision'};
  const targetBytes=contentLimit-16;
  const excess=Buffer.byteLength(JSON.stringify(capacityState))-targetBytes;
  assert.ok(excess>0 && excess<65536);
  capacityState.edits['16'].text=capacityState.edits['16'].text.slice(0,65536-excess);
  assert.equal(Buffer.byteLength(JSON.stringify(capacityState)),targetBytes);
  await reopened.evaluate(state=>window.pinote.saveState(state),capacityState);
  const acceptedCache=await readFile(join(stateDir,'state.json'),'utf8');
  assert.equal(Buffer.byteLength(acceptedCache),targetBytes,'Near-capacity content must be accepted');
  const overCapacity=structuredClone(capacityState);
  overCapacity.edits['16'].text+='b'.repeat(32);
  assert.ok(overCapacity.edits['16'].text.length<=65536,'Oversized case must still satisfy the per-entry bound');
  assert.ok(Buffer.byteLength(JSON.stringify(overCapacity))>contentLimit);
  await assert.rejects(()=>reopened.evaluate(state=>window.pinote.saveState(state),overCapacity));
  assert.equal(await readFile(join(stateDir,'state.json'),'utf8'),acceptedCache,'Rejected oversized content must not alter the cache');
  const capacityCrash=app.waitForEvent('close');
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer());
  await capacityCrash; app=undefined;
  const crashCache=await readFile(join(stateDir,'state.json'),'utf8');
  assert.ok(Buffer.byteLength(crashCache)>contentLimit,'Recovery warning must push this fixture past the old loader cap');
  assert.ok(Buffer.byteLength(crashCache)<=contentLimit+warningExpansionLimit,'Stored cache must respect the combined budget');
  const crashState=JSON.parse(crashCache);
  assert.deepEqual(crashState.edits,capacityState.edits);
  assert.ok(crashState.warning.length<=4096);
  assert.match(crashState.warning,/previous operation may have succeeded/);
  reopened=await reopen();
  const loadedCapacity=await reopened.evaluate(()=>window.pinote.loadState());
  assert.deepEqual(loadedCapacity.edits,capacityState.edits,'Crash recovery must preserve every near-capacity draft');
  assert.equal(loadedCapacity.warning,crashState.warning,'Load must return the actual persisted recovery warning');
  assert.doesNotMatch(loadedCapacity.warning,/cannot be read safely/);
  await reopened.screenshot({path:join(root,'capacity-recovery.png')});
  await close();

  // A rejected recovery save must not let close discard newer text in read-only mode.
  reopened=await reopen();
  await reopened.getByRole('button',{name:'I checked, unlock Pinote',exact:true}).click();
  await reopened.waitForFunction(()=>document.querySelector('#draft').getAttribute('aria-readonly')==='false');
  const tinyDraft='x', newerDraft='Newer unsaved draft: '+'z'.repeat(4096);
  const newerCapacity=structuredClone(capacityState);
  newerCapacity.draft=newerDraft;
  assert.ok(newerDraft.length<=65536,'Newer text must satisfy the per-draft bound');
  assert.ok(Buffer.byteLength(JSON.stringify(newerCapacity))>contentLimit,'Newer text must exceed the aggregate content budget');
  await writeFile(faultFile,'slow-add');
  const capacityComposer=reopened.getByRole('textbox',{name:'Add a task…',exact:true,includeHidden:true});
  await capacityComposer.fill(tinyDraft);
  await capacityComposer.press('Enter');
  let addDispatched=false;
  for(let i=0;i<2000;i++) {
    try { addDispatched=await readFile(slowAddMarker,'utf8')==='dispatched'; } catch(error) { if(error.code!=='ENOENT') throw error; }
    if(addDispatched) break;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.ok(addDispatched,'Tiny valid draft must flush and dispatch before newer input');
  assert.equal(await capacityComposer.evaluate(input=>input.getAttribute('aria-readonly')==='true'),false,'Delayed add must still be pending when newer input arrives');
  await capacityComposer.fill(newerDraft);
  // An unrelated editor opened during the pending add must freeze immediately on recovery.
  await selectTaskAction(reopened, added.id, 'Edit text…');
  const recoveryEditor=reopened.locator('.cm-content[aria-label="Task text"]');
  const recoveryText=await sourceValue(recoveryEditor);
  await reopened.waitForFunction(()=>document.querySelector('#draft').getAttribute('aria-readonly')==='true');
  assert.equal(await recoveryEditor.evaluate(input=>input.getAttribute('aria-readonly')==='true'),true,'Unknown outcome must freeze already-open editors');
  await reopened.keyboard.type(' MUST NOT BE ACCEPTED');
  assert.equal(await sourceValue(recoveryEditor),recoveryText);
  await reopened.getByText(/Draft cache could not be saved:/).waitFor();
  const bothDrafts=`${tinyDraft}\n\n${newerDraft}`;
  assert.equal(await sourceValue(capacityComposer),bothDrafts,'Unknown outcome must retain the submitted and the newer draft');
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close());
  await reopened.getByText(/Could not finish closing:/).waitFor();
  assert.equal(app.process().exitCode,null,'Rejected read-only recovery save must keep the app alive');
  assert.equal(reopened.isClosed(),false,'Rejected read-only recovery save must keep the window open');
  assert.equal(await reopened.evaluate(()=>document.body.inert),false,'Failed recovery close must restore interaction');
  assert.equal(await sourceValue(capacityComposer),bothDrafts,'Failed recovery close must preserve both texts');
  assert.equal(await capacityComposer.evaluate(input=>input.getAttribute('aria-readonly')==='true'),true,'Unknown outcome must still require explicit acknowledgement');
  await reopened.getByRole('button',{name:'I checked, unlock Pinote',exact:true}).click();
  await reopened.waitForFunction(()=>document.querySelector('#draft').getAttribute('aria-readonly')==='false');
  assert.equal(await recoveryEditor.evaluate(input=>input.getAttribute('aria-readonly')==='true'),false,'Acknowledgement must immediately restore eligible editors');
  await reopened.keyboard.press('Escape');
  await capacityComposer.fill('');
  await writeFile(faultFile,'');
  await close();
  assert.equal(JSON.parse(await readFile(join(stateDir,'state.json'),'utf8')).draft,'','Reducing the draft to fit must allow a successful close');
  // A renderer failure must retain state adopted by main even when its disk save failed.
  reopened=await reopen();
  // Keep a Pi connection alive across the crash, with an undelivered phone reply.
  assert.ok((await reopened.evaluate(()=>window.pinote.setPhoneLink(true,false))).listening);
  assert.ok((await reopened.evaluate(()=>window.pinote.setLiveTasks(true))).live);
  const {key}=JSON.parse(await readFile(join(stateDir,'phone.json'),'utf8'));
  const peer=createHash('sha256').update(key).digest('hex'), run=randomUUID();
  const client=await LiveStore.open(call('handshake',{}).database);
  const token=client.reserve(peer,run,'signature',added.id,'revision','prompt');
  assert.equal(client.claim(token,added.id,'revision','session'),'prompt');
  assert.equal(client.beat(token,'working','partial answer'),true);
  client.append(token,'pi','Before crash');
  assert.equal(client.enqueue(peer,run,randomUUID(),'Pending reply'),undefined);
  assert.equal(client.page(peer,run,0).queued,true);
  const failedSaveDraft='New draft retained after renderer failure';
  const failedSaveState=await reopened.evaluate(()=>window.pinote.loadState());
  failedSaveState.edits={}; failedSaveState.draft=failedSaveDraft;
  assert.ok(Buffer.byteLength(JSON.stringify(failedSaveState))<contentLimit);
  const beforeFailedSave=await readFile(join(stateDir,'state.json'),'utf8');
  await app.evaluate(({dialog})=>{
    globalThis.__e2eRecoveryPromptCount=0;
    dialog.showMessageBox=(_window,options)=>{
      globalThis.__e2eRecoveryPromptOptions=options;
      globalThis.__e2eRecoveryPromptCount++;
      return new Promise(resolve=>{globalThis.__e2eRecoveryPromptResolve=resolve;});
    };
  });
  await chmod(stateDir,0o500);
  await assert.rejects(()=>reopened.evaluate(state=>window.pinote.saveState(state),failedSaveState));
  assert.equal((await reopened.evaluate(()=>window.pinote.loadState())).draft,failedSaveDraft,'Main must adopt valid state before the disk save fails');
  assert.equal(await readFile(join(stateDir,'state.json'),'utf8'),beforeFailedSave);
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer());
  const waitForRecoveryPrompt=async count=>{
    let reached=false;
    for(let i=0;i<600;i++) {
      reached=await app.evaluate((_electron,expected)=>globalThis.__e2eRecoveryPromptCount>=expected,count);
      if(reached) break;
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    assert.ok(reached,`Native recovery prompt ${count} must appear`);
  };
  await waitForRecoveryPrompt(1);
  assert.equal(app.process().exitCode,null,'Failed crash recovery save must keep main alive');
  // Check revocation while recovery is still waiting for the user, not after quit.
  assert.equal(client.beat(token,'idle',''),false);
  client.append(token,'pi','After crash');
  assert.equal(client.take(token),undefined);
  const livePage=client.page(peer,run,0);
  assert.equal(livePage.status,'closed');
  assert.equal(livePage.queued,false);
  assert.deepEqual(livePage.events.filter(event=>event.kind==='pi').map(event=>event.text),['Before crash']);
  client.close();
  assert.equal(await readFile(join(stateDir,'state.json'),'utf8'),beforeFailedSave,'Failed crash recovery must not change disk state');
  const recoveryOptions=await app.evaluate(()=>globalThis.__e2eRecoveryPromptOptions);
  assert.deepEqual(recoveryOptions.buttons,['Retry saving','Copy recovered state','Quit without saving']);
  assert.equal(recoveryOptions.defaultId,0);
  assert.equal(recoveryOptions.cancelId,0);
  await app.evaluate(()=>globalThis.__e2eRecoveryPromptResolve({response:1,checkboxChecked:false}));
  await waitForRecoveryPrompt(2);
  const copiedRecovery=JSON.parse(await app.evaluate(({clipboard})=>clipboard.readText()));
  assert.equal(copiedRecovery.draft,failedSaveDraft);
  assert.match(copiedRecovery.warning,/previous operation may have succeeded/);
  assert.equal(app.process().exitCode,null,'Copying recovered state must return to the prompt, not quit');
  assert.equal(await readFile(join(stateDir,'state.json'),'utf8'),beforeFailedSave);
  await chmod(stateDir,0o700);
  const recoveryClosed=app.waitForEvent('close');
  const recoveryExited=new Promise(resolve=>app.process().once('exit',resolve));
  await app.evaluate(()=>globalThis.__e2eRecoveryPromptResolve({response:0,checkboxChecked:false}));
  await Promise.all([recoveryClosed,recoveryExited]); app=undefined;
  const retriedRecovery=JSON.parse(await readFile(join(stateDir,'state.json'),'utf8'));
  assert.equal(retriedRecovery.draft,failedSaveDraft);
  assert.equal(retriedRecovery.warning,copiedRecovery.warning);
  reopened=await reopen();
  const loadedRecovery=await reopened.evaluate(()=>window.pinote.loadState());
  assert.equal(loadedRecovery.draft,failedSaveDraft,'Reopen must recover the exact draft adopted before the failed save');
  assert.equal(loadedRecovery.warning,retriedRecovery.warning);
  assert.doesNotMatch(loadedRecovery.warning,/cannot be read safely/);
  await close();
  // Unreadable drafts are protected, but best-effort geometry must not trap recovery on close.
  await writeFile(join(stateDir,'state.json'),'corrupt draft JSON — preserve me');
  await chmod(stateDir,0o500);
  try {
    reopened=await reopen();
    await reopened.getByText(/Electron state\/drafts cannot be read safely/).first().waitFor();
    await reopened.waitForTimeout(350);
    await close();
    assert.equal(await readFile(join(stateDir,'state.json'),'utf8'),'corrupt draft JSON — preserve me');
  } finally { await chmod(stateDir,0o700); }
  }
  }
  assert.equal(outgoing.length,0,`Unexpected remote resources: ${outgoing}`);
  assert.deepEqual(pageErrors,[]);
  console.log(`Electron UI validation artifacts: ${root}`);
  }
} catch(error) { console.error(logs.join('\n')); await saveFailure(app, root); console.error(`Failure artifacts: ${root}`); throw error; }
finally {
  if(app) {
    // A held native recovery prompt must not deadlock cleanup after an assertion fails.
    await app.evaluate(({dialog})=>{
      if(globalThis.__e2eRecoveryPromptCount===undefined) return;
      dialog.showMessageBox=async()=>({response:2,checkboxChecked:false});
      globalThis.__e2eRecoveryPromptResolve?.({response:2,checkboxChecked:false});
    }).catch(()=>{});
    await closeApp(app);
  }
  wm?.kill('SIGTERM');
}
