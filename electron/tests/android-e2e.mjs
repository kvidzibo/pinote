// The Android app in a running emulator against the real Pinote window: it pairs and transfers copies both ways.
// Local only, from `electron/` after `npm run build`, with JAVA_HOME and ANDROID_HOME set and ANDROID_SERIAL naming the
// booted emulator (see docs/development.md):
//   xvfb-run -a dbus-run-session -- node tests/android-e2e.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { saveFailure } from './diagnostics.mjs';
import { _electron } from 'playwright';
import { closeApp } from './close-app.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
// Never a phone that happens to be connected: the test installs and removes the app.
assert.match(process.env.ANDROID_SERIAL || '', /^emulator-\d+$/, 'Set ANDROID_SERIAL to the emulator, for example emulator-5554');
const root = await mkdtemp(join(tmpdir(), 'pinote-android-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_LISTEN_ON','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name], {recursive:true,mode:0o700});
await mkdir(join(env.PI_CODING_AGENT_DIR,'prompts'));
await writeFile(join(env.PI_CODING_AGENT_DIR,'prompts','review.md'), 'Only the name should reach the phone.');
const dataDir = join(env.XDG_DATA_HOME,'pinote/electron');
await mkdir(dataDir,{recursive:true,mode:0o700});
await writeFile(join(dataDir,'window.json'),JSON.stringify({width:520,height:640}));
// A task saved beforehand shows when the window has loaded its tasks, and is what the phone must list.
const task = 'On the computer', note = `From the emulator ${randomUUID().slice(0,8)}`;
const notes = () => JSON.parse(execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','list','--all','--json'],{env,encoding:'utf8'}));
const bridge = (operation, params) => JSON.parse(execFileSync(env.PINOTE_BRIDGE_COMMAND, [], {
  env, input: JSON.stringify({ protocol:1, operation, params }), encoding:'utf8', maxBuffer: 6 * 1024 * 1024,
})).result;
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
assert.equal(bridge('create_tag', { name:'PC tag', folder:null }).tag, 'PC tag');
const {hash} = bridge('image_add', { data: png });
const original = task + '\n![image](pinote:sha256-' + hash + ')';
execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','add',original],{env});
// Gradle and adb use the caller's own home, where the SDK, the debug key and the adb key are.
const android = (command, args) => execFileSync(command, args, { cwd: resolve('../android'), encoding: 'utf8', stdio: ['ignore','pipe','inherit'] });

let app, passed = false; const errors = [], installed = [];
try {
  for (const [task, name] of [['installDebug','io.github.kvidzibo.pinote'],['installDebugAndroidTest','io.github.kvidzibo.pinote.test']]) {
    android('./gradlew', ['-q',task]);
    installed.unshift(name);
  }
  const live = process.argv.includes('--live') ? await (await import('./live-fixture.mjs')).liveFixture(root, env, bridge) : undefined;
  app = await _electron.launch({ executablePath:createRequire(import.meta.url)('electron'), args:['--class=pinote-electron',resolve('dist/main.cjs')], env, chromiumSandbox:true, timeout:20000 });
  const page = await app.firstWindow();
  page.on('pageerror',e=>errors.push(String(e)));
  await page.locator('#draft[aria-readonly="false"]').waitFor(); await page.getByText(task).first().waitFor();
  await page.getByRole('button',{name:'Settings',exact:true}).click(); await page.getByRole('tab',{name:'Phone',exact:true}).click();
  const pane = page.locator('#settings-pane-phone'), toggle = pane.getByRole('checkbox',{name:'Allow a paired phone to connect',exact:true});
  await toggle.and(page.locator(':enabled')).waitFor();
  await app.evaluate(({dialog}) => { dialog.showMessageBox = async () => ({ response:1, checkboxChecked:false }); });
  await toggle.click();
  await pane.getByText(/:\d+$|^Port \d+$/).waitFor();
  if (live) await live(page, dataDir, '/sdcard/Android/media/io.github.kvidzibo.pinote');
  // The code's modules as the window computes them: the app reads the pairing from a picture of them as from a scan.
  const { qr } = await page.evaluate(() => window.pinote.phoneLink());
  assert.ok(qr?.length, 'This computer has no address to put in a pairing code');
  await page.keyboard.press('Escape');
  await page.locator('.task-row',{hasText:task}).locator('.task-title').click({modifiers:['Control']});
  await page.getByRole('button',{name:'Send to Phone'}).click();
  await page.getByText('Open Pinote on your phone to connect.').waitFor();
  // `adb shell` hands its arguments to a shell on the device: each value is quoted for it.
  const quoted = value => `'${value.replaceAll("'", "'\\''")}'`;
  const output = android('adb', ['shell','am','instrument','-w','-e','class','io.github.kvidzibo.pinote.EndToEndTest','-e','additionalTestOutputDir','/sdcard/Android/media/io.github.kvidzibo.pinote',
    '-e','qr',quoted(qr.join(',')),'-e','note',quoted(note),'-e','task',quoted(task),'io.github.kvidzibo.pinote.test/androidx.test.runner.AndroidJUnitRunner']);
  assert.match(output, /^OK \(1 test\)$/m, output);

  // The computer's side: the phone's task was added once, under the tag it brought, and completion stayed on the phone.
  const all = notes(), mine = all.filter(entry => entry.text.startsWith(`# ${note}\n![image]`));
  assert.deepEqual(mine.map(entry => [entry.tag, entry.state]), [['Phone tag','active']]);
  const sent = mine[0].text.match(/pinote:sha256-([a-f0-9]{64})/)[1];
  assert.notEqual(sent, hash);
  assert.equal(bridge('image', { hash: sent }).mime, 'image/webp');
  assert.equal(all.find(entry => entry.text === original).state, 'active');
  // The window reports the delivery and offers a folder for the new tag.
  const report = page.getByRole('dialog',{name:'Received from phone'});
  await report.getByText(note).first().waitFor();
  await report.getByRole('button',{name:'Choose a folder for Phone tag',exact:true}).waitFor();
  await page.getByText('Sent 1 task to phone.').waitFor();
  await page.screenshot({ path: join(root,'android-e2e.png') });
  execFileSync('adb', ['pull','/sdcard/Android/media/io.github.kvidzibo.pinote/transfer-report.png',join(root,'android-transfer-report.png')], { stdio:'ignore' });
  assert.deepEqual(errors, []);
  passed = true;
  console.log('Android E2E passed');
} catch (error) { await saveFailure(app, root); throw error; }
finally {
  const closed = await closeApp(app);
  // Only what this run installed: an app it could not replace is left as it was.
  for (const name of installed) try { android('adb', ['uninstall',name]); } catch {}
  if (passed && closed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true}); else console.error(`Artifacts kept in ${root}`);
}
