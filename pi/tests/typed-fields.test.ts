import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectEngine } from './host.ts';
import { defaultFooterConfig, disabledFieldNames, effectiveFooterFields, footerCatalog, footerDisplayFields, parseFooterConfig } from '../footer-config.ts';
import { fieldItems, fieldText, fieldType, optionLabel } from '../field-values.ts';
import { fieldTools } from '../extension/tools.ts';
import { menuView } from '../extension/navigation.ts';
import { fieldSettings, saveFieldSettings } from '../watcher-host.ts';

async function profile(t: { after(fn: () => unknown): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-typed-fields-'));
  const names = ['PINOTE_NOTE_COMMAND', 'PI_CODING_AGENT_DIR', 'XDG_DATA_HOME', 'XDG_STATE_HOME'], previous = names.map((name) => process.env[name]);
  Object.assign(process.env, { PINOTE_NOTE_COMMAND: fileURLToPath(new URL('../../backend/bin/note', import.meta.url)), PI_CODING_AGENT_DIR: dir, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir });
  t.after(async () => {
    names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('a field type is validated, kept, and defaults by name', () => {
  const { fields } = parseFooterConfig({ footer: { fields: ['PRs', 'Worktrees', 'Notes', { name: 'Links', type: 'list' }, { name: 'PR', type: 'text' }] } });
  assert.deepEqual(fields!.map((field) => [field.type, fieldType(field)]),
    [[undefined, 'unique-list'], [undefined, 'unique-list'], [undefined, 'text'], ['list', 'list'], ['text', 'text']]);
  for (const type of ['array', '', null, 1]) assert.throws(() => parseFooterConfig({ footer: { fields: [{ name: 'Notes', type }] } }), /type must be text, list, unique-list, choice or checkbox/);
  // A choice field's options: distinct values, each with an optional label; a bare string is a value.
  const choice = (options: unknown) => parseFooterConfig({ footer: { fields: [{ name: 'Model', type: 'choice', composer: true, options }] } }).fields![0];
  assert.deepEqual(choice([' a ', { value: 'b', label: ' B ' }, { value: 'c', label: '' }]),
    { name: 'Model', label: 'Model', link: true, format: '<value>', type: 'choice', options: [{ value: 'a' }, { value: 'b', label: 'B' }, { value: 'c' }], composer: true });
  for (const options of ['a', ['a', 'a'], [''], ['a\nb'], ['a\u2028b'], ['\ud800'], [{ label: 'A' }], [{ value: 'a', label: 1 }], [{ value: 'a', label: 'A\u2028B' }], Array(65).fill(0).map((_, index) => String(index))]) assert.throws(() => choice(options), /option/);
  const checkbox = (checkedValue: unknown) => parseFooterConfig({ footer: { fields: [{ name: 'Child', type: 'checkbox', checkedValue, composer: true }] } }).fields![0];
  assert.equal(checkbox(' --pi-child ').checkedValue, '--pi-child');
  for (const value of [undefined, null, true, 1, '', ' ', 'a\nb', 'a\u2028b', '\ud800', 'a'.repeat(257)]) assert.throws(() => checkbox(value), /checkedValue/);
  assert.equal(optionLabel([{ value: 'b', label: 'B' }], 'b'), 'B');
  assert.equal(optionLabel([{ value: 'b', label: 'B' }], 'gone'), 'gone');
  // Its tool sets one option; without options there is nothing to set.
  const tool = (options: string[]) => ({ ...choice(options), instructions: 'Pick one.' });
  assert.deepEqual(fieldTools([tool(['a']), { ...tool([]), name: 'Empty' }]).tools.map(({ name, type }) => [name, type]), [['pinote_set_model', 'choice']]);
  assert.deepEqual(fieldTools([{ ...tool(['a']), internal: true }]).tools, [], 'An internal field gets no tool');
  assert.deepEqual(fieldTools([{ ...tool(['a']), disabled: true }]).tools, [], 'A globally disabled field gets no tool');
  for (const disabled of ['true', 0, null]) assert.throws(() => parseFooterConfig({ footer: { fields: [{ name: 'Notes', disabled }] } }), /disabled must be a boolean/);
  const legacy = effectiveFooterFields(defaultFooterConfig, { Bar: 'Model\nOther' }).find((field) => field.name === 'Model')!;
  assert.deepEqual([legacy.internal, legacy.composer, legacy.options?.length], [true, true, 4], 'A Bar naming Model keeps the preset when its fields are saved');
  assert.deepEqual(fieldItems(' a \r\n\nb\na '), ['a', 'b', 'a']);
  assert.deepEqual(fieldItems(['a\nb', ' a '], true), ['a', 'b']);
  assert.equal(fieldText(['a', 'b']), 'a\nb');
});

test('a disabled legacy PR definition also hides PRs from the footer and tools', () => {
  const config = parseFooterConfig({ footer: { bar: ['PRs'], fields: [{ name: 'PRs' }, { name: 'PR', disabled: true }] } });
  const catalog = footerCatalog(config);
  assert.deepEqual([...disabledFieldNames(config)].sort(), ['PR', 'PRs']);
  assert.equal(catalog.find(({ name }) => name === 'PRs')?.disabled, true);
  assert.deepEqual(footerDisplayFields(config, catalog), []);
  assert.deepEqual(fieldTools(catalog).tools, []);
});

test('the desktop reads every definition with effective values and saves only the footer', async (t) => {
  const dir = await profile(t), path = join(dir, 'pi-note.json');
  await writeFile(path, JSON.stringify({ handoffPrompt: 'Keep', footer: { maxFields: 2, fields: [{ name: 'Notes', enabled: false, disabled: true }] } }));
  const settings = fieldSettings();
  assert.equal(settings.footer.fields[0].disabled, true);
  assert.deepEqual(settings.disabledFields, ['Notes']);
  assert.deepEqual(settings.footer.fields.map(({ name, type, enabled, saved }) => [name, type, enabled, saved]),
    [['Notes', 'text', false, true], ['Worktrees', 'unique-list', false, false], ['PRs', 'unique-list', false, false], ['Model', 'choice', false, false]]);
  assert.match(settings.footer.fields[1].instructions, /worktree root/);
  assert.deepEqual([settings.footer.maxFields, settings.footer.bar, settings.footer.fieldsDefined], [2, null, true]);
  const footer = { ...settings.footer, bar: ['Links'], fields: [{ name: 'Links', label: 'Links', type: 'list', enabled: true, disabled: true, link: true, format: '<value>', instructions: '' }] };
  assert.throws(() => saveFieldSettings({ ...footer, fields: [{ name: 'Links', type: 'set' }] }, settings.raw), /type must be/);
  const raw = saveFieldSettings(footer, settings.raw);
  assert.equal(await readFile(path, 'utf8'), raw);
  assert.deepEqual(JSON.parse(raw), { handoffPrompt: 'Keep', footer: { titleWidth: 60, fieldWidth: 60, maxFields: 2, fields: footer.fields, bar: ['Links'] } });
  assert.throws(() => saveFieldSettings(footer, settings.raw), /changed while settings were open/);
  assert.equal(fieldSettings().footer.fields[0].type, 'list');
  assert.equal(fieldSettings().footer.fields[0].disabled, true);
});

test('field tools add one list entry or set text, skip existing unique entries and convert saved text', async (t) => {
  const dir = await profile(t);
  await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ footer: { fields: [{ name: 'Notes' }, { name: 'Links', type: 'list' }, { name: 'PRs' }] } }));
  const client = connectEngine();
  t.after(() => client.close());
  let state: Record<string, unknown> = {};
  const meta = () => ({ 'native-ui/context': { conversationId: 'conversation', piSessionId: '12345678-1234-4234-8234-123456789012', state } });
  const view = JSON.parse(await client.readView(meta()));
  state = (await client.act({ revision: view.revision, action: 'add', value: 'Typed task', _meta: meta() })).view.state;
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args, _meta: meta() });
    return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
  };
  // Each call carries the type its tool was registered with and the task the model was shown.
  const id = state.selectedId;
  const field = (name: string, type: string, value: string, task_id: unknown = id) => tool('update_field', { task_id, field: name, type, value });
  const notes = async () => (await tool('get_current')).agent_notes;
  const before = await tool('get_current');
  // No revision argument: the engine writes against the task it reads.
  assert.equal(await field('Notes', 'text', 'first\nsecond'), 'first\nsecond');
  assert.notEqual((await tool('get_current')).updated_at, before.updated_at);
  assert.equal(await field('Notes', 'text', 'replaced'), 'replaced');
  assert.match(await field('Notes', 'list', 'third'), /Field "Notes" is now text/);
  // A list keeps duplicates; a unique list skips an entry it already has.
  assert.deepEqual(await field('Links', 'list', ' a '), ['a']);
  assert.deepEqual(await field('Links', 'list', 'a'), ['a', 'a']);
  assert.match(await field('Links', 'text', 'a'), /Field "Links" is now list/);
  assert.match(await field('Links', 'unique-list', 'b'), /Field "Links" is now list/);
  assert.deepEqual(await field('PRs', 'unique-list', 'one'), ['one']);
  assert.deepEqual(await field('PRs', 'unique-list', 'two'), ['one', 'two']);
  const unchanged = await tool('get_current');
  assert.deepEqual(await field('PRs', 'unique-list', 'one'), ['one', 'two'], 'An existing entry is skipped, not an error');
  assert.equal((await tool('get_current')).updated_at, unchanged.updated_at, 'A skipped entry writes nothing');
  for (const value of ['', '  ', 'a\nb', 'a\r']) assert.match(await field('PRs', 'unique-list', value), /one nonblank line/);
  // A tool registered for one task never writes another.
  assert.match(await field('PRs', 'unique-list', 'three', Number(id) + 1000), /active Pinote task changed/);
  assert.match(await field('PRs', 'unique-list', 'three', null), /task_id/, 'The task is required');
  assert.deepEqual(await notes(), { Notes: 'replaced', Links: ['a', 'a'], PRs: ['one', 'two'] });
  // A tool registered as a unique list keeps its semantics: after the setting becomes a list it is refused, not applied as one.
  await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ footer: { fields: [{ name: 'PRs', type: 'list' }] } }));
  assert.match(await field('PRs', 'unique-list', 'one'), /Field "PRs" is now list; reload Pi to refresh its tools/);
  assert.deepEqual((await notes()).PRs, ['one', 'two'], 'No duplicate entry');
  // Text saved before the field was a list becomes an array on the next write.
  await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ footer: { fields: [{ name: 'Notes', type: 'unique-list' }] } }));
  assert.deepEqual(await field('Notes', 'unique-list', 'c'), ['replaced', 'c']);
  // A choice replaces the value with one of the options saved now.
  await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ footer: { fields: [{ name: 'Notes', type: 'unique-list' }, { name: 'Model', type: 'choice', options: ['fast', { value: 'deep', label: 'Deep' }] }] } }));
  assert.equal(await field('Model', 'choice', 'deep'), 'deep');
  assert.equal(await field('Model', 'choice', 'fast'), 'fast');
  assert.match(await field('Model', 'choice', 'Deep'), /must be one of the options of "Model"/);
  assert.equal((await notes()).Model, 'fast');
  await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ footer: { fields: [{ name: 'Notes', type: 'unique-list' }, { name: 'Flag', type: 'checkbox', checkedValue: 'yes' }] } }));
  assert.match(await field('Flag', 'checkbox', 'other'), /must match the checked value/);
  assert.equal(await field('Flag', 'checkbox', 'yes'), 'yes');
  state = {};
  assert.match(await field('Notes', 'unique-list', 'd'), /No task is selected/);
});

test('Pi global disable retains the definition, explicit footer slot and saved task value', async (t) => {
  const dir = await profile(t), path = join(dir, 'pi-note.json');
  await writeFile(path, JSON.stringify({ autostart: 'never', footer: { bar: ['Notes'], fields: [{ name: 'Notes', enabled: true, instructions: 'Keep notes.' }, 'Other'] } }));
  const client = connectEngine();
  t.after(() => client.close());
  let state: Record<string, unknown> = {};
  const meta = () => ({ 'native-ui/context': { conversationId: 'conversation', state } });
  const view = async () => JSON.parse(await client.readView(meta()));
  const act = async (action: string, value?: string | boolean) => {
    const result = await client.act({ revision: (await view()).revision, action, value, _meta: meta() });
    state = result.view.state;
    return result;
  };
  await act('add', 'A task with notes');
  const write = (value: string) => client.callTool({ name: 'update_field', arguments: { task_id: state.selectedId, field: 'Notes', type: 'text', value }, _meta: meta() });
  assert.equal((await write('saved handoff')).isError, undefined);
  await act('screen:settings');
  await act('field:Notes');
  assert.ok(menuView(await view(), 'field').controls.some(({ id }) => id === 'disabled'));
  await act('disabled', true);
  assert.match((await write('overwrite')).content[0].text, /now hidden from agents/);
  assert.doesNotMatch(await client.readContext(meta()), /saved handoff/);
  await act('screen:tasks');
  assert.doesNotMatch((await act('preview')).preview!, /saved handoff/);
  await act('screen:settings');
  assert.ok(!(await view()).controls.some(({ id }: { id: string }) => id === 'bar:Notes'));
  await act('bar:Other');
  const document = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(document.footer.bar, ['Notes', 'Other']);
  assert.equal(document.footer.fields[0].instructions, 'Keep notes.');
  assert.equal(document.footer.fields[0].enabled, true);
  assert.equal(document.autostart, 'never');
  assert.doesNotMatch(JSON.stringify((await view()).footer), /saved handoff/);
  await act('field:Notes');
  await act('disabled', false);
  assert.match(JSON.stringify((await view()).footer), /saved handoff/);
  assert.match(await client.readContext(meta()), /saved handoff/);
});

test('Field icons shows a field\'s icon glyph in place of its label', async (t) => {
  const dir = await profile(t);
  await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ footer: { fields: [{ name: 'Notes', icon: 'sparkles' }, { name: 'Links', icon: 'not-shipped' }, { name: 'Plain' }] } }));
  const client = connectEngine();
  t.after(() => client.close());
  let state: Record<string, unknown> = {};
  const meta = () => ({ 'native-ui/context': { conversationId: 'conversation', piSessionId: '12345678-1234-4234-8234-123456789012', state } });
  const view = async () => JSON.parse(await client.readView(meta()));
  state = (await client.act({ revision: (await view()).revision, action: 'add', value: 'Icon task', _meta: meta() })).view.state;
  for (const name of ['Notes', 'Links', 'Plain']) await client.callTool({ name: 'update_field', arguments: { task_id: state.selectedId, field: name, type: 'text', value: name.toLowerCase() }, _meta: meta() });
  const texts = async () => (await view()).footer.map((item: { text: string }) => item.text).filter((text: string) => text.startsWith(' · '));
  assert.deepEqual(await texts(), [' · Notes: notes', ' · Links: links', ' · Plain: plain']);
  const settings = (await client.act({ revision: (await view()).revision, action: 'screen:settings', _meta: meta() })).view;
  state = settings.state;
  assert.ok(menuView(settings, 'footer').controls.some((control) => control.id === 'fieldIcons'), 'Footer layout offers the toggle');
  await client.act({ revision: (await view()).revision, action: 'fieldIcons', value: true, _meta: meta() });
  assert.equal(JSON.parse(await readFile(join(dir, 'pi-note.json'), 'utf8')).footer.fieldIcons, true);
  // Sparkles keeps its code point in the Pinote Icons font; an icon the font lacks keeps the label.
  assert.deepEqual(await texts(), [' · \u{100124} notes', ' · Links: links', ' · Plain: plain']);
  assert.throws(() => parseFooterConfig({ footer: { fieldIcons: 'yes' } }), /fieldIcons must be a boolean/);
});

for (const timing of ['initial read', 'retry read after a revision conflict']) {
  test(`a stale text tool cannot replace a list created during the ${timing}`, async (t) => {
    const dir = await profile(t), command = join(dir, 'note'), updates = join(dir, 'updates');
    await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ footer: { fields: [{ name: 'Notes', type: 'text' }] } }));
    await writeFile(updates, '');
    await writeFile(command, `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
if (args[0] === '--version') { console.log('pinote 0.31.0'); process.exit(0); }
const notes = __dirname + '/notes.json';
function changeToList() {
  fs.writeFileSync(__dirname + '/pi-note.json', JSON.stringify({ footer: { fields: [{ name: 'Notes', type: 'list' }] } }));
  fs.writeFileSync(notes, JSON.stringify({ Notes: ['first', 'second'] }));
}
const updates = __dirname + '/updates';
if (args[2] === 'get' && (${timing === 'initial read'} || fs.statSync(updates).size > 0) && !fs.existsSync(notes)) changeToList();
if (args[2] === 'update') {
  fs.appendFileSync(updates, args[5] + '\\n');
  if (!fs.existsSync(notes)) {
    console.error('ERROR: This task changed elsewhere. Read it again before updating.'); process.exit(1);
  }
  fs.writeFileSync(notes, args[7]);
}
const changed = fs.existsSync(notes);
console.log(JSON.stringify({ id: 1, text: 'Task', state: 'in_progress', tag: null, updated_at: changed ? 'r1' : 'r0',
  agent_notes: changed ? JSON.parse(fs.readFileSync(notes, 'utf8')) : { Notes: 'first' }, 'pi-sessions': [] }));
`, { mode: 0o700 });
    process.env.PINOTE_NOTE_COMMAND = command;
    const client = connectEngine();
    t.after(() => client.close());
    const result = await client.callTool({ name: 'update_field', arguments: { task_id: 1, field: 'Notes', type: 'text', value: 'stale' },
      _meta: { 'native-ui/context': { conversationId: 'conversation', piSessionId: '12345678-1234-4234-8234-123456789012', state: { selectedId: 1 } } } });
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'notes.json'), 'utf8')), { Notes: ['first', 'second'] });
    assert.equal(await readFile(updates, 'utf8'), timing === 'initial read' ? '' : 'r0\n', 'No update targets the list revision');
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Field "Notes" is now list; reload Pi/);
  });
}

test('field updates need a note CLI that keeps lists, and retry once after a concurrent edit', async (t) => {
  const dir = await profile(t), command = join(dir, 'note'), counter = join(dir, 'gets');
  await writeFile(command, `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
const version = fs.existsSync(${JSON.stringify(join(dir, 'version'))}) ? fs.readFileSync(${JSON.stringify(join(dir, 'version'))}, 'utf8') : 'pinote 0.30.0';
if (args[0] === '--version') { console.log(version); process.exit(0); }
const gets = fs.existsSync(${JSON.stringify(counter)}) ? Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8')) : 0;
const task = (revision, notes = {}) => JSON.stringify({ id: 1, text: 'Task', state: 'in_progress', tag: null, updated_at: revision, agent_notes: notes, 'pi-sessions': [] });
if (args[2] === 'get') { fs.writeFileSync(${JSON.stringify(counter)}, String(gets + 1)); console.log(task('r' + gets)); process.exit(0); }
if (args[2] === 'update') {
  fs.appendFileSync(${JSON.stringify(join(dir, 'updates'))}, args[5] + '\\n');
  // Another writer changed the task after the first read.
  if (['r0', 'r2', 'r3'].includes(args[5])) { console.error('ERROR: This task changed elsewhere. Read it again before updating.'); process.exit(1); }
  console.log(task('saved', JSON.parse(args[7]))); process.exit(0);
}
console.log('[]');
`, { mode: 0o700 });
  process.env.PINOTE_NOTE_COMMAND = command;
  const client = connectEngine();
  t.after(() => client.close());
  const call = (value: string) => client.callTool({ name: 'update_field', arguments: { task_id: 1, field: 'Notes', type: 'text', value },
    _meta: { 'native-ui/context': { conversationId: 'conversation', piSessionId: '12345678-1234-4234-8234-123456789012', state: { selectedId: 1 } } } });
  const result = await call('text only');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Updating fields requires note 0\.31\.0\+/);
  await writeFile(join(dir, 'version'), 'pinote 0.31.0');
  assert.equal((await call('retried')).content[0].text, '"retried"');
  assert.equal(await readFile(join(dir, 'updates'), 'utf8'), 'r0\nr1\n', 'A rejected revision is read again and retried once');
  const twice = await call('rejected twice');
  assert.equal(twice.isError, true, 'A second conflict is not retried again');
  assert.equal(await readFile(join(dir, 'updates'), 'utf8'), 'r0\nr1\nr2\nr3\n');
});
