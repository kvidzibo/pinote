// Phone link in the running desktop: the opt-in confirmation, pairing, and a phone adding and listing tasks.
// The phone below implements docs/phone-link.md on its own, as the Android app does.
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
// A task saved beforehand shows when the window has loaded its tasks: until then it refuses a phone's note.
execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','add','On the computer'],{env});
// While the fault file exists, the window's backend commits an add but loses its reply.
const faultFile = join(root,'lose-add-reply'), realBackend = env.PINOTE_BRIDGE_COMMAND;
env.PINOTE_BRIDGE_COMMAND = join(root,'backend.mjs');
await writeFile(env.PINOTE_BRIDGE_COMMAND, `#!${process.execPath}
import { existsSync } from 'node:fs'; import { spawnSync } from 'node:child_process';
let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  const run = spawnSync(${JSON.stringify(realBackend)}, [], { input, encoding: 'utf8' });
  if (!(existsSync(${JSON.stringify(faultFile)}) && JSON.parse(input).operation === 'add')) process.stdout.write(run.stdout);
  process.exitCode = run.status ?? 1;
});
`);
await chmod(env.PINOTE_BRIDGE_COMMAND, 0o700);

// One sealed request: nonce | ciphertext | tag, the reply bound to the request's nonce. Resolves to the reply, or the HTTP status.
const phone = async ({ key, port }, payload) => {
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', Buffer.from(key,'base64url'), nonce);
  cipher.setAAD(Buffer.from('pinote-phone/1 request'));
  const body = Buffer.concat([nonce, cipher.update(JSON.stringify({ v:1, ts:Date.now(), ...payload })), cipher.final(), cipher.getAuthTag()]);
  const response = await fetch(`http://127.0.0.1:${port}/v1`, { method:'POST', body });
  if (response.status !== 200) return response.status;
  const frame = Buffer.from(await response.arrayBuffer()), decipher = createDecipheriv('aes-256-gcm', Buffer.from(key,'base64url'), frame.subarray(0,12));
  decipher.setAAD(Buffer.concat([Buffer.from('pinote-phone/1 response'), nonce])); decipher.setAuthTag(frame.subarray(frame.length-16));
  return JSON.parse(Buffer.concat([decipher.update(frame.subarray(12,frame.length-16)), decipher.final()]).toString());
};
// `app` is set at once, so a launch that never becomes ready is still closed.
const launch = async (recover = false) => {
  app = await _electron.launch({ executablePath:createRequire(import.meta.url)('electron'), args:['--class=pinote-electron',resolve('dist/main.cjs')], env, chromiumSandbox:true, timeout:20000 });
  const page = await app.firstWindow();
  page.on('pageerror',e=>errors.push(String(e)));
  // After a lost window the next one starts in recovery, which is acknowledged here.
  if (recover) { await answer(app, 1); await page.getByRole('button',{name:'I checked saved tasks; enable writes',exact:true}).click(); }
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
  assert.deepEqual(Object.keys(pairing).sort(), ['key','port','seen']); assert.equal((await stat(phoneFile)).mode & 0o777, 0o600);
  const status = await page.evaluate(() => window.pinote.phoneLink());
  assert.ok(status.listening && status.port === pairing.port && !JSON.stringify(status).includes(pairing.key));
  // The code is drawn whenever this computer has an address to put in it.
  assert.equal(await pane.locator('.phone-code path').count(), status.hosts.length ? 1 : 0);
  if (status.hosts.length) await page.screenshot({ path: join(root,'phone-link.png') });

  // A phone adds a note once, however often it sends it, and reads the open tasks and tags.
  assert.equal((await phone(pairing,{op:'list'})).ok, true);
  const note = { op:'add', id:randomUUID(), text:'# From the phone\n- sent over Wi-Fi ☘', tag:null };
  const added = await phone(pairing,note);
  assert.ok(added.ok && added.task > 0 && added.duplicate === false, JSON.stringify(added));
  assert.deepEqual(await phone(pairing,note), { ok:true, task:added.task, duplicate:true });
  const listed = await phone(pairing,{op:'list'});
  assert.deepEqual(listed.tasks.at(-1), { id:added.task, text:note.text, state:'active', tag:null }); assert.deepEqual(listed.tags, []);
  assert.deepEqual(listed.tasks.map(task => task.text), ['On the computer', note.text]);
  assert.deepEqual((await saved()).seen, [[note.id, added.task]]);
  // The backend's own refusal reaches the phone; nothing is added.
  assert.equal((await phone(pairing,{op:'add',id:randomUUID(),text:'   ',tag:null})).ok, false);
  // A tag the computer does not have is refused instead of created.
  assert.deepEqual(await phone(pairing,{op:'add',id:randomUUID(),text:'Stale tag',tag:'Gone'}), { ok:false, error:'This tag no longer exists on the computer.' });
  assert.deepEqual((await phone(pairing,{op:'list'})).tags, []);
  assert.equal(await phone({ ...pairing, key:randomBytes(32).toString('base64url') },{op:'list'}), 404);
  await page.getByRole('button',{name:'Back',exact:true}).click();
  await page.getByText('From the phone').first().waitFor();

  // A new pairing code retires the old key and port.
  ({ pane, toggle } = await openPhone(page));
  const old = pairing;
  await pane.getByRole('button',{name:'New pairing code',exact:true}).click();
  // The saved port is final only once the change has been reported: a port in use is replaced first.
  const renew = pane.getByRole('button',{name:'New pairing code',exact:true});
  for (let i=0;;i++) {
    pairing = await saved(); const status = await page.evaluate(() => window.pinote.phoneLink());
    if (pairing.key !== old.key && status.listening && status.port === pairing.port && await renew.isEnabled()) break;
    assert.ok(i < 100, 'The pairing code was not replaced'); await new Promise(r=>setTimeout(r,100));
  }
  assert.equal((await phone(pairing,{op:'list'})).ok, true);
  assert.notEqual(pairing.port, old.port); await assert.rejects(phone(old,{op:'list'}));
  assert.equal(await phone({ ...old, port:pairing.port },{op:'list'}), 404);
  assert.deepEqual(pairing.seen, [[note.id, added.task]]);

  // The application starts with the port closed. Switched on again, it serves the same pairing.
  assert.ok(await closeApp(app)); page = await launch();
  await assert.rejects(phone(pairing,{op:'list'}));
  const again = await switchOn(page);
  assert.deepEqual(await saved(), pairing);
  // Off and on again in the same session is confirmed again.
  await again.toggle.click(); await again.pane.locator('.phone-address').waitFor({ state:'hidden' });
  await assert.rejects(phone(pairing,{op:'list'}));
  await switchOn(page, again);
  // Ten minutes without a request, here by a clock moved on as when a suspended computer wakes: the port closes and Settings shows it.
  await app.evaluate(() => { globalThis.__realNow = Date.now; Date.now = () => globalThis.__realNow() + 11 * 60 * 1000; });
  await again.toggle.and(page.locator(':not(:checked)')).waitFor();
  await assert.rejects(phone(pairing,{op:'list'}));
  await app.evaluate(() => { Date.now = globalThis.__realNow; });
  await switchOn(page, again);
  assert.deepEqual(await phone(pairing,note), { ok:true, task:added.task, duplicate:true });
  // The window is lost after it saved a note, before main hears of it: the note is remembered as unconfirmed.
  await app.evaluate(({ipcMain}) => { ipcMain.removeHandler('phone-added'); ipcMain.handle('phone-added', () => { globalThis.__phoneAnswerHeld = true; return new Promise(() => {}); }); });
  const dropped = { op:'add', id:randomUUID(), text:'Window lost', tag:null }, cut = phone(pairing,dropped).then(() => 'answered', () => 'cut off');
  for (let i=0; !await app.evaluate(() => globalThis.__phoneAnswerHeld === true); i++) { assert.ok(i < 200, 'The window did not answer'); await new Promise(r=>setTimeout(r,50)); }
  const lostWindow = app.waitForEvent('close');
  await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer());
  await lostWindow; assert.equal(await cut, 'cut off');
  assert.deepEqual((await saved()).seen.at(-1), [dropped.id, 0]);
  page = await launch(true);
  await assert.rejects(phone(pairing,{op:'list'}));
  ({ pane, toggle } = await switchOn(page));
  const unconfirmed = { ok:false, uncertain:true, error:'This note may already be on the computer. Check there before sending it again.' };
  assert.deepEqual(await phone(pairing,dropped), unconfirmed);
  assert.deepEqual((await phone(pairing,{op:'list'})).tasks.map(task => task.text), ['On the computer', note.text, dropped.text]);
  // An add whose reply is lost puts the window into recovery. The phone is told the outcome is unknown, and the same
  // note sent again is refused instead of added twice.
  await writeFile(faultFile,'');
  const lost = { op:'add', id:randomUUID(), text:'Reply lost', tag:null };
  for (let i=0;i<2;i++) assert.deepEqual(await phone(pairing,lost), unconfirmed);
  await rm(faultFile);
  assert.deepEqual((await phone(pairing,{op:'list'})).tasks.map(task => task.text), ['On the computer', note.text, dropped.text, lost.text]);
  assert.deepEqual((await saved()).seen.at(-1), [lost.id, 0]);
  // Recovery refuses further notes and a new code, but the link can still be switched off.
  // A note refused in recovery was never submitted: it is a plain failure, and its ID is not remembered.
  const refused = { op:'add', id:randomUUID(), text:'During recovery', tag:null };
  assert.deepEqual(await phone(pairing,refused), { ok:false, error:'Pinote on the computer could not save this note; its window shows why.' });
  assert.ok(!(await saved()).seen.some(entry => entry[0] === refused.id));
  await pane.getByRole('button',{name:'New pairing code',exact:true}).and(page.locator(':disabled')).waitFor();
  await toggle.click();
  await pane.locator('.phone-address').waitFor({ state:'hidden' });
  await assert.rejects(phone(pairing,{op:'list'}));
  assert.equal((await saved()).key, pairing.key);
  assert.deepEqual(errors, []);
  passed = true;
  console.log('Phone link E2E passed');
} catch (error) { await saveFailure(app, root); throw error; }
finally {
  const closed = await closeApp(app);
  // A failure keeps its artifacts for inspection and CI upload.
  if (passed && closed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true}); else console.error(`Artifacts kept in ${root}`);
}
