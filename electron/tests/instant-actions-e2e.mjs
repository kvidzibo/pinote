// Task actions respond at once, with chosen backend writes held or failed in the main process: the composer clears on
// Enter and gets an unsaved text back, a start shows before the refresh, and saving is visible.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { saveFailure } from './diagnostics.mjs';
import { launchApp } from './launch.mjs';
import { closeApp } from './close-app.mjs';
import { selectTaskAction } from './task-actions.mjs';

assert.match(process.env.XAUTHORITY || '', /xvfb-run\./, 'Use xvfb-run with a private dbus-run-session');
assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS && !process.env.DBUS_SESSION_BUS_ADDRESS.includes('/run/user/'), 'Use a private D-Bus session');
const root = await mkdtemp(join(tmpdir(), 'pinote-instant-e2e-'));
const env = { ...process.env, PINOTE_BRIDGE_COMMAND: resolve('../backend/bin/pinote-electron-backend'), PINOTE_NOTE_COMMAND: resolve('../backend/bin/note'),
  HOME: join(root,'home'), XDG_DATA_HOME: join(root,'data'), XDG_STATE_HOME: join(root,'state'), XDG_CONFIG_HOME: join(root,'config'), XDG_CACHE_HOME: join(root,'cache'),
  XDG_RUNTIME_DIR: join(root,'runtime'), PI_CODING_AGENT_DIR: join(root,'pi-agent'), NO_AT_BRIDGE:'1', GIO_USE_VFS:'local', GSETTINGS_BACKEND:'memory' };
for (const name of ['WAYLAND_DISPLAY','I3SOCK','SWAYSOCK','KITTY_LISTEN_ON','KITTY_WINDOW_ID','ELECTRON_RUN_AS_NODE','PI_SESSION_ID']) delete env[name];
for (const name of ['HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_RUNTIME_DIR','PI_CODING_AGENT_DIR']) await mkdir(env[name], {recursive:true,mode:0o700});
// A fixed size: the saved geometry disables the content-height fit.
const stateDir = join(env.XDG_DATA_HOME,'pinote/electron');
await mkdir(stateDir,{recursive:true,mode:0o700});
await writeFile(join(stateDir,'window.json'),JSON.stringify({width:760,height:640}));
const note = (...args) => JSON.parse(execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify',...args],{env,encoding:'utf8'}));
const until = async (check, text) => { for (let i=0;i<100;i++) { if (await check()) return; await new Promise(r=>setTimeout(r,50)); } assert.fail(text); };
const first = note('add','--json','--','First task'), second = note('add','--json','--','Second task');
const get = id => note('agent','get',String(id));

let app, passed = false; const errors = [];
try {
  app = await launchApp({ env });
  const page = await app.firstWindow();
  page.on('pageerror',e=>errors.push(String(e)));
  const ready = async () => { await page.locator('#draft[aria-readonly="false"]').waitFor(); await page.locator('.task-row').first().waitFor(); await page.waitForLoadState('load'); };
  await ready();
  // `hold(op)` keeps the next call of a backend operation waiting until `release()`; with `code` it then fails unsent.
  await app.evaluate(({ipcMain}) => {
    const gate = globalThis.__gate = { hold:new Map(), held:[] }, original = ipcMain._invokeHandlers.get('backend');
    ipcMain.removeHandler('backend');
    ipcMain.handle('backend', async (event, ...args) => {
      if (!gate.hold.has(args[0])) return original(event, ...args);
      const code = gate.hold.get(args[0]); gate.hold.delete(args[0]);
      await new Promise(resolve => gate.held.push(resolve));
      return code ? { ok:false, error:{ code, message:'Injected failure' } } : original(event, ...args);
    });
  });
  const hold = (op, code = '') => app.evaluate((_electron, [op, code]) => { globalThis.__gate.hold.set(op, code); }, [op, code]);
  const held = (count = 1) => until(() => app.evaluate((_electron, count) => globalThis.__gate.held.length === count, count), 'The held call was dispatched');
  const release = () => app.evaluate(() => { for (const resume of globalThis.__gate.held.splice(0)) resume(); });
  const saved = async () => JSON.parse(await readFile(join(stateDir,'state.json'),'utf8')).draft;
  const composer = page.locator('#draft');
  const lines = () => composer.evaluate(node => node.querySelector('.cm-placeholder') ? '' : [...node.querySelectorAll('.cm-line')].map(line => line.textContent).join('\n'));
  const row = id => page.locator(`.task-row[data-id="${id}"]`), busy = id => page.locator(`.task-row[data-id="${id}"][aria-busy="true"]`);
  const settled = async id => { await release(); await busy(id).waitFor({state:'detached'}); };

  // Slow add: cleared at once and free for the next task, while the saved draft keeps both texts.
  await hold('add'); await composer.click(); await page.keyboard.type('Slow add'); await page.keyboard.press('Enter');
  assert.equal(await lines(), '', 'Enter clears the composer before the add is saved');
  await held(); await page.keyboard.type('Typed next');
  await until(async () => await saved() === 'Slow add\n\nTyped next', 'The saved draft keeps the unconfirmed text');
  await release(); await page.getByText('Slow add',{exact:true}).waitFor();
  await until(async () => await saved() === 'Typed next', 'A confirmed add leaves the saved draft');
  assert.equal(await lines(), 'Typed next', 'Text typed meanwhile stays');

  // Failed add: the text returns above newer text, with the caret where it was.
  await hold('add','invalid'); await page.keyboard.press('Enter'); await held();
  await page.keyboard.type('Newer'); await release();
  await until(async () => await lines() === 'Typed next\n\nNewer', 'A failed add returns its text');
  await page.getByText(/invalid: Injected failure/).waitFor();
  await page.keyboard.type(' text');
  assert.equal(await lines(), 'Typed next\n\nNewer text', 'Typing goes on in the newer text');

  // Overlapping failed adds return in the order they were submitted, and only then turn assigning back on.
  const assign = page.getByRole('button',{name:'Assign next task to agent',exact:true});
  const clear = async () => { await page.keyboard.press('Control+A'); await page.keyboard.press('Delete'); };
  await page.getByRole('button',{name:'Dismiss notice',exact:true}).click(); await composer.click();
  await clear(); await page.keyboard.type('One'); await assign.click(); await composer.click(); await hold('add','invalid'); await page.keyboard.press('Enter'); await held();
  await page.keyboard.type('Two'); await hold('add','invalid'); await page.keyboard.press('Enter'); await held(2);
  await app.evaluate(() => globalThis.__gate.held.shift()()); await page.getByText(/invalid: Injected failure/).waitFor();
  assert.equal(await assign.getAttribute('aria-pressed'), 'false', 'Another task is not assigned in its place');
  await page.keyboard.type('Three'); await release();
  await until(async () => await lines() === 'One\n\nTwo\n\nThree', 'Failed adds return in order');
  assert.equal(await assign.getAttribute('aria-pressed'), 'true'); await assign.click(); await composer.click();
  // Indentation typed meanwhile counts as text.
  await clear(); await page.keyboard.type('Failed'); await hold('add','invalid'); await page.keyboard.press('Enter'); await held();
  await page.keyboard.type('    '); await release();
  await until(async () => await lines() === 'Failed\n\n    ', 'Leading spaces of the next task stay');

  // A text that fails while the next task waits for its image comes back alone. Only that task gets its image, and nothing typed since.
  await clear(); await page.keyboard.type('Before'); await hold('add','invalid'); await page.keyboard.press('Enter'); await held();
  await page.keyboard.type('leftright'); for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowLeft');
  const pastePicture = () => composer.evaluate(async node => {
    const canvas = new OffscreenCanvas(8,8); canvas.getContext('2d').fillRect(0,0,8,8);
    const data = new DataTransfer(); data.items.add(new File([await canvas.convertToBlob({type:'image/png'})],'dot.png',{type:'image/png'}));
    node.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
  });
  await hold('image_add'); await pastePicture();
  await held(2); await page.keyboard.press('Enter');
  assert.equal(await lines(), '', 'Enter takes the text at once'); await page.keyboard.type('Third');
  await app.evaluate(() => globalThis.__gate.held.shift()());
  await release();
  const draft = async () => (await page.evaluate(() => window.pinote.loadState())).draft;
  await until(async () => await draft() === 'Before\n\nThird', 'The failed text comes back above the newer one');
  assert.equal(await page.locator('.task-row').filter({hasText:'Before'}).count(), 0);
  const notes = await page.evaluate(async () => (await window.pinote.snapshot({ view: 'active' })).result.notes.map(note => note.text));
  assert.equal(notes.filter(text => /^left\n+!\[image\]\(pinote:sha256-[0-9a-f]+\)\n+right$/.test(text)).length, 1, 'The task with the image holds its own text');

  // A picture that cannot be stored brings its text back above newer text, without one only the notice. The task entered after it waits its turn.
  const lost = page.getByText('Not added: a picture could not be stored. Paste it again, or press Enter to add the task without it.',{exact:true});
  for (const [text, back] of [['Broken ', 'Broken \n\nNewest'], ['', 'Newest']]) {
    await clear(); await page.keyboard.type(text); await hold('image_add','invalid'); await pastePicture(); await held(); await page.keyboard.press('Enter');
    const good = `After ${text || 'nothing'}`; await page.keyboard.type(good); await page.keyboard.press('Enter'); await page.keyboard.type('Newest');
    await page.waitForTimeout(300); assert.equal(await page.locator('.task-row').filter({hasText:good}).count(), 0, 'Tasks keep their order');
    await release(); await lost.waitFor(); await page.locator('.task-row').filter({hasText:good}).waitFor();
    await until(async () => await lines() === back, 'The text returns above the newer one'); await until(async () => await draft() === back, 'It is saved there');
    await page.getByRole('button',{name:'Dismiss notice',exact:true}).click(); await composer.click();
  }

  // A reload while an add is unconfirmed restores its text.
  await page.keyboard.press('Control+A'); await page.keyboard.type('Interrupted');
  await hold('add','invalid'); await page.keyboard.press('Enter'); await held();
  await page.reload(); await ready(); await release();
  assert.equal(await lines(), 'Interrupted', 'An interrupted add returns after a restart');

  // Unknown outcome: the text is back in the locked composer and in the saved draft.
  await composer.click(); await hold('add','unknown'); await page.keyboard.press('Enter'); await held();
  assert.equal(await lines(), ''); await release();
  await page.locator('#draft[aria-readonly="true"]').waitFor();
  assert.equal(await lines(), 'Interrupted'); await until(async () => await saved() === 'Interrupted', 'An unknown add stays in the saved draft');
  await page.getByRole('button',{name:'I checked, unlock Pinote',exact:true}).click(); await ready();
  await composer.click(); await page.keyboard.press('Control+A'); await page.keyboard.press('Delete');

  // A start shows once it is written, before the list is read again.
  await hold('transition'); await row(first.id).getByRole('checkbox').click(); await held();
  await busy(first.id).waitFor(); await page.screenshot({path:join(root,'row-busy.png')});
  await hold('snapshot'); await release(); await held();
  await page.locator(`.task-row.progress[data-id="${first.id}"]`).waitFor();
  await settled(first.id); assert.equal(get(first.id).state, 'in_progress');

  // Tag, reminder, assign, accept and reply show that they are being saved; a failure frees them again.
  await selectTaskAction(page, second.id, 'Change tag…');
  const tags = page.getByRole('dialog',{name:'Task tag',exact:true});
  await tags.getByRole('searchbox').fill('fresh'); await tags.getByRole('button',{name:/^Create tag/}).click();
  const create = page.getByRole('button',{name:'Create tag',exact:true});
  await hold('create_tag'); await create.click(); await held();
  await busy(second.id).waitFor(); assert.equal(await create.getAttribute('aria-busy'), 'true');
  await settled(second.id); assert.equal(get(second.id).tag, 'fresh');
  assert.ok(await row(second.id).evaluate(node => node.contains(document.activeElement)), 'Focus returns to the row');
  const third = note('add','--json','--tag','fresh','--','Third task'); await row(third.id).waitFor();
  await selectTaskAction(page, third.id, 'Open task');
  const preview = page.getByRole('dialog',{name:/^Task \d+$/}), badge = preview.locator('header .badge');
  await hold('transition'); await preview.getByRole('button',{name:'Start',exact:true}).click(); await held();
  assert.ok(await badge.isDisabled()); await release();
  await until(() => badge.isEnabled(), 'The tag can be changed again after a start'); await page.keyboard.press('Escape');
  await selectTaskAction(page, second.id, 'Change tag…');
  const none = tags.locator('[data-tag=""]');
  await hold('tag','invalid'); await none.click(); await held(); await busy(second.id).waitFor();
  assert.equal(await none.getAttribute('aria-busy'), 'true'); await page.screenshot({path:join(root,'tag-busy.png')});
  await settled(second.id); assert.equal(await none.getAttribute('aria-busy'), null);
  await hold('tag'); await none.click(); await held(); await settled(second.id); assert.equal(get(second.id).tag, null);
  assert.ok(await row(second.id).evaluate(node => node.contains(document.activeElement)), 'Focus returns to the row');
  await selectTaskAction(page, second.id, 'Change tag…');
  await hold('tag'); await tags.locator('[data-tag="fresh"]').click(); await held();
  await page.keyboard.press('Escape'); await composer.click(); await settled(second.id);
  assert.ok(await composer.evaluate(node => node === document.activeElement), 'A dismissed menu leaves focus where it went');

  await selectTaskAction(page, second.id, 'Later or reminder…');
  const remind = page.locator('.reminder-footer .primary');
  await hold('schedule','invalid'); await remind.click(); await held(); await busy(second.id).waitFor();
  assert.equal(await remind.getAttribute('aria-busy'), 'true'); await page.screenshot({path:join(root,'reminder-busy.png')});
  await settled(second.id); assert.equal(await remind.getAttribute('aria-busy'), null); await page.keyboard.press('Escape');

  // Agent actions: from the row, then in the preview, where a failed one keeps focus on its button.
  await hold('agent_action'); await selectTaskAction(page, second.id, 'Assign to agent'); await held();
  await busy(second.id).waitFor(); await settled(second.id); assert.equal(get(second.id).agent_status, 'assigned');
  const review = page.getByRole('dialog',{name:/^Task \d+$/}), saving = review.locator('.controls[aria-busy="true"]');
  const button = name => review.getByRole('button',{name,exact:true});
  const worker = (command, message) => execFileSync(env.PINOTE_NOTE_COMMAND,['--no-notify','agent',command,String(second.id),'--expected-updated-at',get(second.id).updated_at,...(message ? ['--message',message] : [])],{env,encoding:'utf8'});
  worker('work'); await row(second.id).locator('.task-status[data-status=work]').waitFor();
  await row(second.id).locator('.task-title').press('Enter');
  await button('Reset to Assigned').click();
  const reset = page.getByRole('dialog',{name:'Reset to Assigned?',exact:true}).getByRole('button',{name:'Reset to Assigned',exact:true});
  await hold('agent_action','invalid'); await reset.click(); await held();
  assert.equal(await reset.getAttribute('aria-busy'), 'true'); await page.screenshot({path:join(root,'confirm-busy.png')});
  await release(); await reset.waitFor({state:'detached'}); await saving.waitFor({state:'detached'});
  worker('needs-input','Which one?');
  const answer = review.getByRole('textbox',{name:'Your answer',exact:true}), send = button('Send reply');
  await answer.fill('This one');
  await hold('agent_action','invalid'); await send.click(); await held(); await saving.waitFor();
  assert.ok(await send.isDisabled()); await page.screenshot({path:join(root,'reply-busy.png')});
  await release(); await saving.waitFor({state:'detached'}); assert.equal(await answer.inputValue(), 'This one');
  await send.click(); await review.waitFor({state:'detached'}); assert.equal(get(second.id).agent_feedback, 'This one');
  worker('complete','Finished'); await row(second.id).locator('.task-status[data-status=review]').click();
  const accept = button('Accept & mark Done');
  await hold('agent_action','invalid'); await accept.click(); await held(); await saving.waitFor();
  assert.equal(await accept.getAttribute('aria-busy'), 'true'); await page.screenshot({path:join(root,'accept-busy.png')});
  await release(); await saving.waitFor({state:'detached'});
  assert.ok(await accept.evaluate(node => node === document.activeElement), 'A failed action keeps focus on its button');
  await accept.click(); await review.waitFor({state:'detached'}); await until(() => get(second.id).state === 'done', 'The report is accepted');

  // Own tasks open on the same page. Starting one there keeps a draft that failed to save, still editable.
  const own = note('add','--json','--','Own task'); await row(own.id).locator('.task-title').click();
  const ownPage = page.getByRole('dialog',{name:`Task ${own.id}`,exact:true}), text = ownPage.getByRole('textbox',{name:'Task text',exact:true});
  await page.keyboard.press('Control+e'); await text.waitFor(); await page.keyboard.press('Control+End');
  await hold('edit','invalid'); await page.keyboard.type(' kept'); await held(); await release();
  await ownPage.getByRole('button',{name:'Retry saving changes (Ctrl+S)',exact:true}).waitFor(); await page.keyboard.press('Escape');
  await ownPage.getByRole('button',{name:'Continue editing',exact:true}).waitFor();
  await ownPage.getByRole('button',{name:'Start',exact:true}).click(); await until(() => get(own.id).state === 'in_progress', 'The task starts beside its draft');
  await until(() => ownPage.getByRole('button',{name:'Change tag: No tag',exact:true}).isEnabled(), 'A task without a tag can get one after a start');
  await ownPage.getByRole('button',{name:'Continue editing',exact:true}).click(); await text.getByText('Own task kept').waitFor();
  await ownPage.getByRole('button',{name:'Retry saving changes (Ctrl+S)',exact:true}).click();
  await until(() => get(own.id).text === 'Own task kept', 'The draft can still be saved');
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await ownPage.waitFor({state:'detached'});
  assert.ok(await row(own.id).locator('.task-title').evaluate(node => node === document.activeElement), 'Leaving returns to the task');

  // A tag picked after its save failed in the editor replaces that one, instead of being undone by a later retry.
  await row(own.id).locator('.task-title').click(); await page.keyboard.press('Control+e'); await text.waitFor();
  await ownPage.getByRole('button',{name:'Change tag: No tag',exact:true}).click();
  await hold('tag','invalid'); await tags.locator('[data-tag="fresh"]').click(); await held(); await release();
  await page.getByText('Not saved — retry',{exact:true}).waitFor(); await page.keyboard.press('Escape'); await tags.waitFor({state:'detached'});
  await ownPage.getByRole('button',{name:'Retry saving changes (Ctrl+S)',exact:true}).waitFor(); await page.keyboard.press('Escape');
  await ownPage.getByRole('button',{name:'Continue editing',exact:true}).waitFor();
  await ownPage.getByRole('button',{name:'Change tag: No tag',exact:true}).click();
  await tags.getByRole('searchbox').fill('newer'); await tags.getByRole('button',{name:/^Create tag/}).click(); await create.click();
  await until(() => get(own.id).tag === 'newer', 'The newer tag is saved');
  await ownPage.getByRole('button',{name:'Continue editing',exact:true}).waitFor({state:'hidden'});
  await page.keyboard.press('Escape'); await ownPage.waitFor({state:'detached'});

  // Editing starts at the line being read, and reading goes on at the edited line, also inside one long block.
  const numbered = Array.from({length:120}, (_, i) => 'Line ' + (i + 1)), fenced = ['~~~', ...numbered, '~~~'];
  for (const body of [numbered, fenced]) {
    const long = note('add','--json','--',['# Long', '', ...body].join('\n')); await row(long.id).locator('.task-title').click();
    const report = page.locator('.review-report'), line = () => page.evaluate(() => {
      const top = document.querySelector('.review-content').getBoundingClientRect().top, texts = document.createTreeWalker(document.querySelector('.review-task'), NodeFilter.SHOW_TEXT), range = document.createRange();
      while (texts.nextNode()) for (const match of texts.currentNode.data.matchAll(/Line (\d+)/g)) {
        range.setStart(texts.currentNode, match.index); range.setEnd(texts.currentNode, match.index + 4);
        if (range.getBoundingClientRect().top >= top) return Number(match[1]);
      }
    });
    await report.evaluate(node => { node.scrollTop = node.parentElement.scrollTop = 1000; });
    const reading = await line(); assert.ok(reading > 20, `Scrolled to line ${reading}`);
    await page.keyboard.press('Control+e'); await page.keyboard.press('Home'); await page.keyboard.type('>');
    await until(() => get(long.id).text.includes('>'), 'The typed character is saved');
    const edited = Number(/>Line (\d+)/.exec(get(long.id).text)[1]); assert.ok(Math.abs(edited - reading) <= 2, `Reading line ${reading}, editing line ${edited}`);
    await page.keyboard.press('Escape'); await page.waitForTimeout(300);
    const back = await line(); assert.ok(Math.abs(back - edited) <= 2, `Edited line ${edited}, reading line ${back}`);
    await page.keyboard.press('Escape'); await page.locator('.review-page').waitFor({state:'detached'});
  }

  // Typing in the task editor leaves its other controls alone.
  await selectTaskAction(page, first.id, 'Edit text…');
  const editor = page.getByRole('dialog',{name:`Task ${first.id}`,exact:true});
  await editor.locator('.cm-content').click(); await page.keyboard.press('End'); await page.keyboard.type(' a');
  await editor.evaluate(panel => {
    const text = panel.querySelector('.cm-editor'); globalThis.__writes = [];
    new MutationObserver(records => { for (const r of records) if (!text.contains(r.target)) globalThis.__writes.push(`${r.target.className || r.target.nodeName}:${r.attributeName ?? r.type}`); })
      .observe(panel, { subtree:true, childList:true, characterData:true, attributes:true });
  });
  await page.keyboard.type('b');
  assert.deepEqual(await page.evaluate(() => globalThis.__writes), [], 'A key rewrites no unchanged control');
  await page.keyboard.press('Escape');
  assert.deepEqual(errors,[]);
  console.log('Instant actions e2e passed'); passed = true;
} catch (error) {
  await saveFailure(app, root);
  console.error(`Instant actions e2e failed; artifacts in ${root}`);
  throw error;
} finally {
  await app?.evaluate(() => { const gate = globalThis.__gate; if (gate) { gate.hold.clear(); for (const resume of gate.held.splice(0)) resume(); } }).catch(()=>{});
  const closed = await closeApp(app);
  if (passed && closed && !process.env.PINOTE_E2E_KEEP) await rm(root,{recursive:true,force:true});
}
