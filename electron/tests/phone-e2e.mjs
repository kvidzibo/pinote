// Phone link in the running desktop: the opt-in confirmation, pairing, and a phone syncing its tasks, with the report that follows.
// The phone below implements docs/phone-link.md on its own, as a phone client must.
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { saveFailure } from './diagnostics.mjs';
import { _electron } from 'playwright';
import { closeApp } from './close-app.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-phone-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_LISTEN_ON','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name], {recursive:true,mode:0o700});
// A fixed size: the saved geometry disables the content-height fit.
const dataDir = join(env.XDG_DATA_HOME,'pinote/electron'), phoneFile = join(dataDir,'phone.json');
await mkdir(dataDir,{recursive:true,mode:0o700});
await writeFile(join(dataDir,'window.json'),JSON.stringify({width:520,height:640}));
const saved = async () => JSON.parse(await readFile(phoneFile,'utf8'));
// Tasks saved beforehand: the first shows when the window has loaded its tasks.
for (const text of ['On the computer', 'Edited on both sides', 'Removed on the phone']) execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','add',text],{env});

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
  await page.locator('#draft[aria-readonly="false"]').waitFor(); await page.getByText('On the computer').first().waitFor();
  return page;
};
const openPhone = async page => {
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Phone',exact:true}).click();
  const pane = page.locator('#settings-pane-phone');
  const toggle = pane.getByRole('checkbox',{name:'Allow a paired phone to connect',exact:true});
  // Enabled once the saved status has arrived.
  await toggle.and(page.locator(':enabled')).waitFor();
  return { pane, toggle };
};
// Every switch-on is confirmed, and reuses the saved pairing.
const switchOn = async (page, opened) => {
  opened ??= await openPhone(page);
  assert.equal(await opened.toggle.isChecked(), false);
  await answer(app, 1);
  const asked = () => app.evaluate(() => globalThis.__phoneDialogs.filter(message => message === 'Allow a paired phone to connect?').length), before = await asked();
  await opened.toggle.click();
  await opened.pane.getByText(/:\d+$|^Port \d+$/).waitFor();
  assert.equal(await asked(), before + 1);
  return opened;
};
let app, passed = false; const errors = [];
const answer = (app, response) => app.evaluate(({dialog},response)=>{globalThis.__phoneDialogs ??= []; dialog.showMessageBox=async(_window,options)=>{globalThis.__phoneDialogs.push(options.message); return {response,checkboxChecked:false};};},response);

try {
  let page = await launch();
  let { pane, toggle } = await openPhone(page);
  // Off until allowed: nothing is saved and nothing listens.
  await assert.rejects(stat(phoneFile));
  assert.equal(await toggle.isChecked(), false);
  assert.ok(await pane.locator('.phone-code').isHidden());
  await answer(app, 0); await toggle.click();
  await page.waitForFunction(() => globalThis.document.querySelector('#settings-pane-phone input').disabled === false);
  assert.equal(await toggle.isChecked(), false);
  await assert.rejects(stat(phoneFile));
  await answer(app, 1); await toggle.click();
  await pane.getByText(/:\d+$|^Port \d+$/).waitFor();
  assert.deepEqual(await app.evaluate(() => globalThis.__phoneDialogs), ['Allow a paired phone to connect?', 'Allow a paired phone to connect?']);
  assert.equal(await toggle.isChecked(), true);
  let pairing = await saved();
  assert.deepEqual(Object.keys(pairing).sort(), ['key','port']); assert.equal((await stat(phoneFile)).mode & 0o777, 0o600);
  const status = await page.evaluate(() => window.pinote.phoneLink());
  assert.ok(status.listening && status.port === pairing.port && !JSON.stringify(status).includes(pairing.key));
  // The code is drawn whenever this computer has an address to put in it.
  assert.equal(await pane.locator('.phone-code path').count(), status.hosts.length ? 1 : 0);
  if (status.hosts.length) await page.screenshot({ path: join(root,'phone-link.png') });

  // A phone that names no link is told to start over under a new one.
  const started = await phone(pairing,{op:'sync',link:null,last:0,tasks:[]});
  assert.deepEqual(Object.keys(started).sort(), ['link','ok','reset']);
  let last = 0;
  const sync = async (tasks = [], at = pairing) => { const reply = await phone(at,{op:'sync',link:started.link,last,tasks}); if (reply?.ok) last = reply.seq; return reply; };
  // Open tasks go to the phone; its own arrive with their tag, one that cannot be saved is refused alone, and the window reports it all.
  const mine = { id:1, pc:null, text:'# From the phone\n- sent over Wi-Fi ☘', tag:'Garden', state:'open' };
  const first = await sync([mine, { id:2, pc:null, text:'   ', tag:null, state:'open' }]);
  assert.deepEqual(first.tasks.map(task => [task.pc, task.text, task.state]), [[1,'On the computer','open'],[2,'Edited on both sides','open'],[3,'Removed on the phone','open']]);
  assert.deepEqual([first.ids, first.refused, first.tags], [[[1,4]], [2], ['Garden']]);
  const report = page.getByRole('dialog',{name:'Phone sync',exact:true});
  await report.getByText('new tag from the phone, no folder').waitFor();
  assert.deepEqual(await report.locator('h3').allTextContents(), ['Needs attention · 2','Added from phone · 1','Sent to phone · 3']);
  await report.getByText('3 open tasks').click(); await report.getByText('Removed on the phone').waitFor();
  await page.screenshot({ path: join(root,'phone-report.png') });
  // The new tag gets its folder from the report.
  await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[folder] }); }, env.HOME);
  await report.getByRole('button',{name:'Choose a folder for Garden',exact:true}).click();
  await report.getByText('new tag from the phone, no folder').waitFor({ state:'detached' });
  assert.deepEqual((await page.evaluate(() => window.pinote.snapshot({ view:'active' }))).result.tags.map(tag => [tag.name, tag.folder]), [['Garden', env.HOME]]);
  // The same request again, as after a lost reply, adds nothing; a further sync adds to the open report.
  const repeated = await phone(pairing,{op:'sync',link:started.link,last:0,tasks:[mine]}); last = repeated.seq;
  assert.deepEqual([repeated.ids, repeated.tasks.length], [[[1,4]], 3]);
  const open = await page.evaluate(() => window.pinote.snapshot({ view:'active' }));
  assert.deepEqual(open.result.notes.map(note => note.text), ['On the computer','Edited on both sides','Removed on the phone',mine.text]);
  await page.evaluate(note => window.pinote.edit({ id:note.id, revision:note.updated_at, text:'Edited on the computer' }), open.result.notes[1]);
  const second = await sync([{ id:1, pc:4, text:mine.text, tag:'Garden', state:'done' }, { id:11, pc:2, text:'Edited on the phone', tag:null, state:'open' }, { id:12, pc:3, text:'', tag:null, state:'deleted' }]);
  assert.deepEqual(second.tasks, [{ pc:2, text:'Edited on the computer', tag:null, state:'open' }, { pc:5, text:'[phone] Edited on the phone', tag:null, state:'open' }]);
  await report.getByText('Text edited on both sides: both are kept.').waitFor();
  await report.getByText('[phone] Edited on the phone').waitFor(); await report.getByText('done on phone').waitFor();
  await page.screenshot({ path: join(root,'phone-report-conflict.png') });
  // A task removed on the phone is restored from the report, and returns to the phone with the next sync.
  await report.getByRole('button',{name:'Restore task #3',exact:true}).click();
  await report.getByText('Removed on phone').waitFor({ state:'detached' });
  assert.deepEqual((await sync()).tasks, [{ pc:3, text:'Removed on the phone', tag:null, state:'open' }]);
  assert.deepEqual((await sync()).tasks, []);
  await page.getByRole('button',{name:'Close Phone sync',exact:true}).click();
  assert.equal(await phone({ ...pairing, key:randomBytes(32).toString('base64url') },{op:'sync'}), 404);

  // A new pairing code retires the old key and port; what was synced stays linked.
  const old = pairing;
  await pane.getByRole('button',{name:'New pairing code',exact:true}).click();
  // The saved port is final only once the change has been reported: a port in use is replaced first.
  const renew = pane.getByRole('button',{name:'New pairing code',exact:true});
  for (let i=0;;i++) {
    pairing = await saved(); const status = await page.evaluate(() => window.pinote.phoneLink());
    if (pairing.key !== old.key && status.listening && status.port === pairing.port && await renew.isEnabled()) break;
    assert.ok(i < 100, 'The pairing code was not replaced'); await new Promise(r=>setTimeout(r,100));
  }
  assert.deepEqual((await sync()).tasks, []);
  assert.notEqual(pairing.port, old.port); await assert.rejects(sync([], old));
  assert.equal(await sync([], { ...old, port:pairing.port }), 404);

  // The application starts with the port closed. Switched on again, it serves the same pairing.
  assert.ok(await closeApp(app)); page = await launch();
  await assert.rejects(sync());
  const again = await switchOn(page);
  // The pairing is as saved, with the time of the last request taken under it.
  const kept = await saved();
  assert.deepEqual([kept.key, kept.port, kept.latest > 0], [pairing.key, pairing.port, true]);
  // Off and on again in the same session is confirmed again.
  await again.toggle.click(); await again.pane.locator('.phone-address').waitFor({ state:'hidden' });
  await assert.rejects(sync());
  await switchOn(page, again);
  // Ten minutes without a request, here by a clock moved on as when a suspended computer wakes: the port closes and Settings shows it.
  await app.evaluate(() => { globalThis.__realNow = Date.now; Date.now = () => globalThis.__realNow() + 11 * 60 * 1000; });
  await again.toggle.and(page.locator(':not(:checked)')).waitFor();
  await assert.rejects(sync());
  await app.evaluate(() => { Date.now = globalThis.__realNow; });
  await switchOn(page, again);
  // Nothing changed: the window only says so.
  assert.deepEqual((await sync()).tasks, []);
  await page.getByText('Phone sync: nothing to change.').waitFor();
  assert.deepEqual(errors, []);
  passed = true;
  console.log('Phone link E2E passed');
} catch (error) { await saveFailure(app, root); throw error; }
finally {
  const closed = await closeApp(app);
  // A failure keeps its artifacts for inspection and CI upload.
  if (passed && closed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true}); else console.error(`Artifacts kept in ${root}`);
}
