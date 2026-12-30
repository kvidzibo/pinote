// Phone link in the running desktop: pairing, live task access, and a phone transferring selected tasks, with the report that follows.
// The phone below implements docs/phone-link.md on its own, as a phone client must.
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { link, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { saveFailure } from './diagnostics.mjs';
import { _electron } from 'playwright';
import { closeApp } from './close-app.mjs';
import { setAutosave } from './autosave.mjs';
import { selectTaskAction } from './task-actions.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-phone-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_LISTEN_ON','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name], {recursive:true,mode:0o700});
// A fixed size: the saved geometry disables the content-height fit.
const dataDir = join(env.XDG_DATA_HOME,'pinote/electron'), phoneFile = join(dataDir,'phone.json');
await mkdir(dataDir,{recursive:true,mode:0o700});
await writeFile(join(dataDir,'window.json'),JSON.stringify({width:520,height:640}));
// A toolbar with the optional phone switch shown.
const toolbar = { order:['tag','template','assign','manager','startCommand','launchModel','launchThinking','addStart','space','phone','filter','collapse','move','menu','settings','scheduled','archive','drafts','find','later'], hidden:['startCommand','launchModel','launchThinking','scheduled','archive','drafts','find','later'], compact:[] };
await writeFile(join(dataDir,'state.json'),JSON.stringify({draft:'',filters:null,read:{},edits:{},warning:'',toolbar}));
const saved = async () => JSON.parse(await readFile(phoneFile,'utf8'));
// Tasks saved beforehand: the first shows when the window has loaded its tasks.
const list = join(root,'list.md'); await writeFile(list,'# List\n');
for (const [text, ...options] of [['On the computer'], ['Collect the parcel','--file',list], ['Keep on this PC']]) execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','add',...options,text],{env});

// One sealed request: nonce | ciphertext | tag, the reply bound to the request's nonce. Resolves to the reply, or the HTTP status.
const phone = async ({ key, port }, payload) => {
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', Buffer.from(key,'base64url'), nonce);
  cipher.setAAD(Buffer.from('pinote-phone/2 request'));
  const body = Buffer.concat([nonce, cipher.update(JSON.stringify({ v:2, ts:Date.now(), ...payload })), cipher.final(), cipher.getAuthTag()]);
  const response = await fetch(`http://127.0.0.1:${port}/v1`, { method:'POST', body });
  if (response.status !== 200) return response.status;
  const frame = Buffer.from(await response.arrayBuffer()), decipher = createDecipheriv('aes-256-gcm', Buffer.from(key,'base64url'), frame.subarray(0,12));
  decipher.setAAD(Buffer.concat([Buffer.from('pinote-phone/2 response'), nonce])); decipher.setAuthTag(frame.subarray(frame.length-16));
  return JSON.parse(Buffer.concat([decipher.update(frame.subarray(12,frame.length-16)), decipher.final()]).toString());
};
// `app` is set at once, so a launch that never becomes ready is still closed.
const launch = async () => {
  app = await _electron.launch({ executablePath:createRequire(import.meta.url)('electron'), args:['--class=pinote-electron',resolve('dist/main.cjs')], env, chromiumSandbox:true, timeout:20000 });
  const page = await app.firstWindow();
  page.on('pageerror',e=>errors.push(String(e)));
  await page.locator('#draft[aria-readonly="false"]').waitFor({state:'attached'}); await page.getByText('On the computer').first().waitFor();
  return page;
};
const openPhone = async page => {
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Phone',exact:true}).click();
  const pane = page.locator('#settings-pane-phone');
  const toggle = pane.getByRole('checkbox',{name:'Allow a paired phone to connect',exact:true,description:/pairing code can send and receive selected tasks/});
  // Enabled once the saved status has arrived.
  await toggle.and(page.locator(':enabled')).waitFor();
  return { pane, toggle };
};
// Enabling the link needs no native dialog, including when reusing a saved pairing.
const switchOn = async (page, opened) => {
  opened ??= await openPhone(page);
  assert.equal(await opened.toggle.isChecked(), false);
  await answer(app, 1);
  await opened.toggle.click();
  await opened.pane.getByText(/:\d+$|^Port \d+$/).waitFor();
  assert.deepEqual(await app.evaluate(() => globalThis.__phoneDialogs), []);
  return opened;
};
let app, passed = false; const errors = [];
const answer = (app, response) => app.evaluate(({dialog},response)=>{globalThis.__phoneDialogs = []; dialog.showMessageBox=async(_window,options)=>{globalThis.__phoneDialogs.push(options.message); return {response,checkboxChecked:false};};},response);

try {
  let page = await launch();
  const opened = await openPhone(page);
  // Off until allowed: nothing is saved and nothing listens.
  await assert.rejects(stat(phoneFile));
  assert.ok(await opened.pane.locator('.phone-code').isHidden());
  const hint = opened.pane.getByText('Turn on Allow connection first.', {exact:true});
  assert.ok(await opened.pane.getByRole('checkbox',{name:'Allow live tasks'}).isDisabled());
  assert.ok(await hint.isVisible());
  const { pane, toggle } = await switchOn(page, opened);
  assert.ok(await hint.isHidden());
  assert.equal(await toggle.isChecked(), true);
  let pairing = await saved();
  assert.deepEqual(Object.keys(pairing).sort(), ['key','port']); assert.equal((await stat(phoneFile)).mode & 0o777, 0o600);
  const status = await page.evaluate(() => window.pinote.phoneLink());
  assert.ok(status.listening && status.port === pairing.port && !JSON.stringify(status).includes(pairing.key));
  // The code is drawn whenever this computer has an address to put in it.
  assert.equal(await pane.locator('.phone-code path').count(), status.hosts.length ? 1 : 0);
  if (status.hosts.length) await page.screenshot({ path: join(root,'phone-link.png') });

  assert.deepEqual(await phone(pairing,{op:'tags'}), {ok:true, tags:[]});

  // The ordinary link exposes personal slash names, not templates or paths.
  const prompts = join(env.PI_CODING_AGENT_DIR, 'prompts');
  await mkdir(prompts);
  await writeFile(join(prompts, 'review.md'), 'Private template');
  await writeFile(join(env.PI_CODING_AGENT_DIR, 'extra.md'), 'Another private template');
  await writeFile(join(env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({prompts:['extra.md']}));
  assert.deepEqual(await phone(pairing,{op:'prompts'}), {ok:true, prompts:['extra','review']});

  // Explicit files can take discovery past its directory-entry budget.
  await writeFile(join(env.PI_CODING_AGENT_DIR, 'check.md'), 'Private');
  await writeFile(join(env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({prompts:['extra.md','check.md']}));
  for (let i = 0; i < 4094; i++) await link(join(prompts, 'review.md'), join(prompts, `p${i}.md`));
  const capped = await phone(pairing,{op:'prompts'});
  assert.equal(capped.prompts.length, 4096);
  assert.deepEqual(capped.prompts.slice(0,2), ['check','extra']);
  assert.ok(!capped.prompts.includes('review'));

  // Pairing alone cannot run Pi. The separate Live tasks switch grants access immediately.
  const live = pane.getByRole('checkbox', {name:'Allow live tasks',description:/pairing code can run Pi with your permissions/});
  const action = {op:'live',run:'2955e788-a81b-4a7e-9889-ed40b79beab2',after:0};
  assert.match((await phone(pairing,action)).error, /Enable Live tasks/);
  assert.equal(await live.isChecked(), false);
  await live.click(); await live.and(page.locator(':enabled:checked')).waitFor();
  assert.deepEqual(await app.evaluate(() => globalThis.__phoneDialogs), []);
  assert.match((await phone(pairing,action)).error, /Unknown live task/);
  await live.click(); await live.and(page.locator(':enabled:not(:checked)')).waitFor();
  assert.match((await phone(pairing,action)).error, /Enable Live tasks/);
  const poll = (at = pairing) => phone(at,{op:'transfer',tasks:[]});
  assert.deepEqual(await poll(), {ok:true});
  assert.equal((await phone(pairing,{op:'sync',tasks:[]})).ok,false);
  const mine = { id:1, text:'# From the phone\n- sent over Wi-Fi ☘', tag:'Garden', state:'open' };
  const send = {op:'transfer',batch:'5f0c2c0e-8f0e-4a43-9d0b-0d0c4b8d2f11',tasks:[mine]};
  assert.equal((await phone(pairing,{...send,tasks:[mine,{...mine,id:2,text:'   '}]})).ok,false);
  assert.deepEqual(await phone(pairing,send), {ok:true});
  const report = page.getByRole('dialog',{name:'Received from phone',exact:true});
  await report.getByText('new tag from the phone, no folder').waitFor();
  assert.deepEqual(await report.locator('h3').allTextContents(), ['Needs attention · 1','Added from phone · 1']);
  await page.screenshot({ path: join(root,'phone-report.png') });
  // The new tag gets its folder from the report.
  await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[folder] }); }, env.HOME);
  await report.getByRole('button',{name:'Choose a folder for Garden',exact:true}).click();
  await report.getByText('new tag from the phone, no folder').waitFor({ state:'detached' });
  assert.deepEqual((await page.evaluate(() => window.pinote.snapshot({ view:'active' }))).result.tags.map(tag => [tag.name, tag.folder]), [['Garden', env.HOME]]);
  assert.deepEqual(await phone(pairing,{op:'tags'}), {ok:true, tags:['Garden']});
  assert.deepEqual(await phone(pairing,send), {ok:true});
  const open = await page.evaluate(() => window.pinote.snapshot({ view:'active' }));
  assert.deepEqual(open.result.notes.map(note => note.text.replace(/\n\n\[list.*/, '')), ['On the computer','Collect the parcel','Keep on this PC',mine.text]);
  await page.getByRole('button',{name:'Close Received from phone',exact:true}).click();
  assert.equal(await phone({ ...pairing, key:randomBytes(32).toString('base64url') },{op:'transfer'}), 404);
  // Cancel keeps the old pairing usable. Only confirmation retires the key and port.
  const old = pairing;
  const renew = pane.getByRole('button',{name:'New pairing code',exact:true});
  const confirm = page.getByRole('dialog',{name:'Replace pairing code?'});
  await renew.click();
  await confirm.getByText(/disconnects all paired phones/).waitFor();
  await confirm.getByRole('button',{name:'Cancel'}).click();
  assert.deepEqual(await poll(old), {ok:true});
  await renew.click();
  await confirm.getByRole('button',{name:'Replace code',exact:true}).click();
  // The saved port is final only once the change has been reported: a port in use is replaced first.
  for (let i=0;;i++) {
    pairing = await saved(); const status = await page.evaluate(() => window.pinote.phoneLink());
    if (pairing.key !== old.key && status.listening && status.port === pairing.port && await renew.isEnabled()) break;
    assert.ok(i < 100, 'The pairing code was not replaced'); await new Promise(r=>setTimeout(r,100));
  }
  assert.deepEqual(await poll(), {ok:true});
  assert.notEqual(pairing.port, old.port); await assert.rejects(poll(old));
  assert.equal(await poll({ ...old, port:pairing.port }), 404);

  // The application starts with the port closed. Switched on again, it serves the same pairing.
  assert.ok(await closeApp(app));
  // Lose the first live import's response after commit, then simulate a lost Kitty response
  // without starting any external program. Count every attempt, including accidental retries.
  const attempts = join(root,'attempts'), bridge = join(root,'bridge.mjs');
  await writeFile(bridge, `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const input = readFileSync(0), {operation, params} = JSON.parse(input);
if (operation === 'phone_transfer' || operation === 'kitty') appendFileSync(${JSON.stringify(attempts)}, operation + '\\n');
if (operation !== 'kitty') {
  const result = execFileSync(${JSON.stringify(env.PINOTE_BRIDGE_COMMAND)}, [], {input});
  if (params.batch !== ${JSON.stringify(action.run)}) process.stdout.write(result);
}
`, {mode:0o700});
  env.PINOTE_BRIDGE_COMMAND = bridge;
  page = await launch();
  await assert.rejects(poll());
  const enabled = await switchOn(page);
  // The pairing is as saved, with the time of the last request taken under it.
  const kept = await saved();
  assert.deepEqual([kept.key, kept.port, kept.latest > 0], [pairing.key, pairing.port, true]);
  const allow = enabled.pane.getByRole('checkbox',{name:'Allow live tasks'});
  await allow.click(); await allow.and(page.locator(':enabled:checked')).waitFor();
  await page.keyboard.press('Escape');
  await setAutosave(page, false);
  const composer = page.locator('#draft'), editor = page.locator('.cm-content[aria-label="Task text"]');
  await composer.fill('Keep this new draft');
  const id = open.result.notes[0].id;
  await selectTaskAction(page, id, 'Edit text…');
  const acknowledge = page.getByRole('button',{name:'I checked, unlock Pinote'});
  for (const [run, text] of [[action.run, 'Unknown import'], ['cb2461d2-8c17-46ae-832d-b81c1cbe7503', 'Unknown Kitty']]) {
    const edit = 'Unsaved edit during ' + text;
    await editor.fill(edit);
    const request = {...action, run, start:{id:2, tag:'Garden', text}};
    const reply = await phone(pairing,request);
    if (run === action.run) assert.match(reply.error, /may have succeeded/);
    else assert.equal(reply.live.status, 'failed');
    await acknowledge.waitFor({timeout:5000});
    assert.equal(await composer.getAttribute('aria-readonly'),'true');
    assert.equal(await editor.getAttribute('aria-readonly'),'true');
    await acknowledge.click();
    await page.locator('#draft[aria-readonly="false"]').waitFor({state:'attached'});
    assert.equal(await editor.getAttribute('aria-readonly'),'false');
    const state = JSON.parse(await readFile(join(dataDir,'state.json'),'utf8'));
    assert.equal(state.warning,''); assert.equal(state.draft,'Keep this new draft'); assert.equal(state.edits[id].text,edit);
    if (run !== action.run) assert.deepEqual(await phone(pairing,request),reply);
  }
  assert.equal(await readFile(attempts,'utf8'),'phone_transfer\nphone_transfer\nkitty\n');
  await page.keyboard.press('Escape');
  await page.getByRole('dialog',{name:'Discard changes?'}).getByRole('button',{name:'Discard changes',exact:true}).click();
  const again = await openPhone(page);
  // Off and on again in the same session.
  await again.toggle.click(); await again.pane.locator('.phone-address').waitFor({ state:'hidden' });
  await assert.rejects(poll());
  await switchOn(page, again);
  const shortcut = page.locator('#toolbar').getByRole('button',{name:'Allow phone connection',exact:true});
  const shows = on => page.waitForFunction(on => document.querySelector('#toolbar #phone-connection').getAttribute('aria-pressed') === String(on), on);
  await shows(true);
  // The idle timeout can close the link while replacement is awaiting confirmation.
  await again.pane.getByRole('button',{name:'New pairing code',exact:true}).click();
  const replace = page.getByRole('dialog',{name:'Replace pairing code?'}).getByRole('button',{name:'Replace code',exact:true});
  await replace.waitFor();
  await app.evaluate(() => { globalThis.__realNow = Date.now; Date.now = () => globalThis.__realNow() + 11 * 60 * 1000; });
  await again.toggle.and(page.locator(':not(:checked)')).waitFor();
  await assert.rejects(poll());
  await shows(false);
  await app.evaluate(() => { Date.now = globalThis.__realNow; });
  await replace.click();
  await page.getByText(/The old code may still work/).waitFor();
  // Sending with the link off starts it without a native dialog.
  await answer(app, 1);
  await page.keyboard.press('Escape');
  // The toolbar switches the same saved pairing on and off.
  await shortcut.click(); await shows(true);
  assert.deepEqual(await poll(), {ok:true});
  assert.match(await shortcut.getAttribute('title'), /^Allow phone connection: (On|This computer has no local network address\.) · Pair/);
  await page.screenshot({path:join(root,'phone-toolbar.png')});
  await shortcut.click(); await shows(false);
  await assert.rejects(poll());
  await page.locator('.task-row',{hasText:'On the computer'}).locator('.task-title').click({modifiers:['Control']});
  await page.locator('.bulk-task',{hasText:'Collect the parcel'}).click();
  await page.screenshot({path:join(root,'phone-selection.png')});
  await page.getByRole('button',{name:'Send to Phone'}).click();
  await page.getByText('Open Pinote on your phone to connect.').waitFor();
  assert.deepEqual(await app.evaluate(() => globalThis.__phoneDialogs), []);
  await page.screenshot({path:join(root,'phone-waiting.png')});
  // The attached file is read before the delivery is ready.
  let queued; for (let i=0;i<100 && !(queued = await poll()).delivery;i++) await new Promise(r=>setTimeout(r,50));
  assert.deepEqual(queued.delivery.tasks.map(t => t.text.split('\n')[0]),['On the computer','Collect the parcel']);
  assert.match(queued.delivery.tasks[1].text, /\n\n\[list\.md\]\(pinote:sha256-[0-9a-f]{64}\)$/);
  assert.deepEqual(queued.delivery.hashes, [], 'An attached Markdown file is left out');
  assert.deepEqual(await poll(),queued);
  assert.deepEqual(await phone(pairing,{op:'transfer',tasks:[],ack:queued.delivery.batch}),{ok:true});
  await page.getByText('Sent 2 tasks to phone. Attached Markdown files are not sent (1); they stay on this computer.',{exact:true}).waitFor();
  assert.deepEqual(await poll(),{ok:true});
  await page.getByRole('button',{name:'Send to Phone'}).click();
  await page.getByText('Open Pinote on your phone to connect.').waitFor();
  await page.keyboard.press('Escape');
  await page.getByText('Delivery not confirmed.',{exact:false}).waitFor();
  assert.deepEqual(await poll(),{ok:true});
  // With "Turn off after receiving", polls keep the link and one import ends it; the pairing stays.
  await page.keyboard.press('Escape');
  const single = await openPhone(page);
  await single.pane.getByLabel('Turn off after receiving').click();
  await single.pane.getByText('On · switches off after receiving tasks or 10 minutes',{exact:false}).waitFor();
  await page.screenshot({path:join(root,'phone-once.png')});
  // A failed change keeps the saved choice, even when another settings save is queued behind it.
  await app.evaluate(({ipcMain}) => {
    const original = ipcMain._invokeHandlers.get('save-state'); let held = false;
    globalThis.__stateSaves = 0;
    ipcMain.removeHandler('save-state'); ipcMain.handle('save-state', async (...args) => {
      if (held) { await original(...args); globalThis.__stateSaves++; return; }
      held = true; await new Promise(done => { globalThis.__failSave = done; }); throw new Error('Choice not saved');
    });
  });
  await single.pane.getByLabel('Turn off after receiving').click();
  for (let i=0; !await app.evaluate(() => !!globalThis.__failSave); i++) { assert.ok(i < 100, 'The choice was not saved'); await new Promise(r=>setTimeout(r,50)); }
  await page.getByRole('tab',{name:'Phone',exact:true}).press('ArrowUp'); await page.getByRole('tab',{name:'Phone',exact:true}).click();
  await new Promise(r=>setTimeout(r,400));
  await app.evaluate(() => globalThis.__failSave());
  for (let i=0; !await app.evaluate(() => globalThis.__stateSaves); i++) { assert.ok(i < 100, 'The queued save did not run'); await new Promise(r=>setTimeout(r,50)); }
  assert.equal((await page.evaluate(() => window.pinote.loadState())).phoneOnce, true);
  assert.equal(await single.pane.getByLabel('Turn off after receiving').isChecked(), true);
  assert.deepEqual(await poll(),{ok:true});
  await shows(true);
  const once = {op:'transfer',batch:'7d0f8a52-6a0e-4d4e-9a53-0f3f5f0f7a11',tasks:[{id:71,text:'Sent once',tag:null,state:'open'}]};
  assert.deepEqual(await phone(pairing,once),{ok:true});
  // A lost reply can be asked for again, but no other batch is taken.
  assert.deepEqual(await phone(pairing,once),{ok:true});
  assert.match((await phone(pairing,{...once,batch:'7d0f8a52-6a0e-4d4e-9a53-0f3f5f0f7a12'})).error,/one transfer at a time/);
  await shows(false);
  await assert.rejects(poll());
  // Close the arrival report, then Settings.
  await page.getByRole('dialog',{name:'Received from phone'}).waitFor();
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
  await page.locator('.task-row',{hasText:'Sent once'}).waitFor();
  await shortcut.click(); await shows(true);
  assert.deepEqual(await poll(),{ok:true});
  // Of two overlapping batches one is saved. The link waits for a pending delivery, takes nothing else, and ends once that is cancelled.
  await page.locator('.task-row',{hasText:'On the computer'}).locator('.task-title').click({modifiers:['Control']});
  await page.getByRole('button',{name:'Send to Phone'}).click();
  for (let i=0;i<100 && !(await poll()).delivery;i++) await new Promise(r=>setTimeout(r,50));
  const batches = ['7d0f8a52-6a0e-4d4e-9a53-0f3f5f0f7a21','7d0f8a52-6a0e-4d4e-9a53-0f3f5f0f7a22'], at = Date.now();
  const answers = await Promise.all(batches.map((batch,i) => phone(pairing,{...once,batch,ts:at+i})));
  assert.equal(answers.filter(reply => reply.ok).length, 1);
  assert.match(answers.find(reply => !reply.ok).error,/one transfer at a time|older than one/);
  await new Promise(r=>setTimeout(r,2500));
  assert.ok((await poll()).delivery);
  assert.match((await phone(pairing,{...once,batch:'7d0f8a52-6a0e-4d4e-9a53-0f3f5f0f7a23'})).error,/one transfer at a time/);
  await page.getByRole('dialog',{name:'Received from phone'}).waitFor();
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
  await page.getByText('Delivery not confirmed.',{exact:false}).last().waitFor();
  await shows(false);
  await page.keyboard.press('Escape');
  await shortcut.click(); await shows(true);
  // Unused tags precede Garden in the snapshot. Sort names before applying the cap.
  const db = new DatabaseSync(join(env.XDG_DATA_HOME,'pinote','notes.db'), {timeout:2000});
  try {
    db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4096)
      INSERT INTO tags(name) SELECT printf('Work%04d',i) FROM n`);
  } finally { db.close(); }
  const names = await phone(pairing,{op:'tags'});
  assert.equal(names.tags.length, 4096);
  assert.deepEqual(names.tags.slice(0,2), ['Garden','Work0001']);
  assert.equal(names.tags.at(-1), 'Work4095');
  assert.deepEqual(errors, []);
  passed = true;
  console.log('Phone link E2E passed');
} catch (error) { await saveFailure(app, root); throw error; }
finally {
  const closed = await closeApp(app);
  // A failure keeps its artifacts for inspection and CI upload.
  if (passed && closed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true}); else console.error(`Artifacts kept in ${root}`);
}
