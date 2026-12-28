import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectEngine } from './host.ts';
import { footerCatalog, footerDisplayFields, hiddenFields, parseFooterConfig, saveFooterConfig } from '../footer-config.ts';
import { fieldItems, fieldType } from '../field-values.ts';
import { fieldTools } from '../extension/tools.ts';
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
  for (const type of ['array', '', null, 1]) assert.throws(() => parseFooterConfig({ footer: { fields: [{ name: 'Notes', type }] } }), /type must be text, list or unique-list/);
  const notes = { ...fields![2], instructions: 'Keep notes.' };
  assert.deepEqual(fieldTools([notes]).tools.map(({ name, type }) => [name, type]), [['pinote_set_notes', 'text']]);
  assert.deepEqual(fieldTools([{ ...notes, instructions: ' ' }]).tools, [], 'A field without instructions gets no tool');
  assert.deepEqual(fieldTools(footerCatalog(parseFooterConfig({}))).tools, [], 'A preset not added gets no tool');
  assert.deepEqual(fieldItems(' a \r\n\nb\na '), ['a', 'b', 'a']);
  assert.deepEqual(fieldItems(['a\nb', ' a '], true), ['a', 'b']);
});

test('settings with removed field types and flags still load, keeping hidden fields private and unmaintained ones without a tool', async (t) => {
  const path = join(await profile(t), 'pi-note.json'), stored = async () => JSON.parse(await readFile(path, 'utf8')).footer;
  const config = parseFooterConfig({ footer: { fields: [
    { name: 'Model', type: 'choice', options: ['a'], composer: true, internal: true },
    { name: 'Child', type: 'checkbox', checkedValue: '--child', composer: true, disabled: true, instructions: 'Check.' },
    { name: 'PR', enabled: true, disabled: true }, { name: 'Notes', disabled: false, internal: false },
    { name: 'Owner', enabled: false, instructions: 'Set it.' }, { name: 'Next', enabled: true, instructions: 'Save it.' }] } });
  const plain = { link: true, format: '<value>' };
  assert.deepEqual(config.fields, [
    { name: 'Notes', label: 'Notes', ...plain },
    { name: 'Owner', label: 'Owner', instructions: '', ...plain },
    { name: 'Next', label: 'Next', instructions: 'Save it.', ...plain }]);
  assert.deepEqual([...hiddenFields(config)].sort(), ['Child', 'Model', 'PR', 'PRs']);
  const catalog = footerCatalog(config);
  assert.deepEqual(fieldTools(catalog).tools.map(({ name }) => name), ['pinote_set_next']);
  assert.deepEqual(footerDisplayFields(config, catalog).map(({ name }) => name), ['Notes', 'Next']);
  let { raw } = saveFooterConfig(config, null);
  assert.deepEqual(parseFooterConfig({ footer: await stored() }), config, 'Saved, it loads the same');
  assert.deepEqual((await stored()).fields.slice(3), ['Model', 'Child', 'PRs'].map((name) => ({ name, internal: true })), 'Earlier versions still running keep them hidden');
  // Adding a hidden field again shows it to agents.
  raw = saveFieldSettings({ ...config, fields: [{ name: 'PRs' }, { name: 'Model' }] }, raw);
  assert.deepEqual(parseFooterConfig(JSON.parse(raw)).hidden, ['Child']);
  assert.throws(() => saveFieldSettings({ hidden: [' '], fields: [] }, raw), /invalid field name/);
  assert.throws(() => saveFieldSettings({ hidden: ['Model'], fields: Array.from({ length: 64 }, (_, i) => `F${i}`) }, raw), /at most 64 fields/);
  // A disabled flag that cannot be read never makes a field public.
  for (const disabled of ['true', 0, null]) assert.throws(() => parseFooterConfig({ footer: { fields: [{ name: 'Notes', disabled }] } }), /disabled must be a boolean/);
  for (const fields of [[{ name: 'PRs' }, { name: 'PR', disabled: true }], [{ name: 'PR' }, { name: 'PRs', disabled: true }]]) {
    const saved = parseFooterConfig({ footer: { fields, bar: ['PRs', 'Model'] } });
    assert.deepEqual([saved.fields, saved.bar], [[], ['PRs', 'Model']], 'The bar can still show a hidden preset');
    raw = saveFooterConfig(saved, raw).raw;
    assert.deepEqual([...hiddenFields(parseFooterConfig(JSON.parse(raw)))], ['PRs', 'PR'], 'Either spelling keeps both hidden once saved');
  }
});

test('the desktop reads every definition with effective values and saves only the footer', async (t) => {
  const dir = await profile(t), path = join(dir, 'pi-note.json');
  await writeFile(path, JSON.stringify({ handoffPrompt: 'Keep', footer: { maxFields: 2, fields: [{ name: 'Notes', enabled: false }] } }));
  const settings = fieldSettings();
  assert.deepEqual(settings.footer.fields.map(({ name, type, saved }) => [name, type, saved]),
    [['Notes', 'text', true], ['Worktrees', 'unique-list', false], ['PRs', 'unique-list', false]]);
  assert.match(settings.footer.fields[1].instructions, /worktree root/);
  assert.deepEqual([settings.footer.maxFields, settings.footer.bar, settings.footer.fieldsDefined], [2, [], true]);
  const footer = { ...settings.footer, bar: ['Links'], fields: [{ name: 'Links', label: 'Links', type: 'list', link: true, format: '<value>', instructions: '' }] };
  assert.throws(() => saveFieldSettings({ ...footer, fields: [{ name: 'Links', type: 'set' }] }, settings.raw), /type must be/);
  const raw = saveFieldSettings(footer, settings.raw);
  assert.equal(await readFile(path, 'utf8'), raw);
  assert.deepEqual(JSON.parse(raw), { handoffPrompt: 'Keep', footer: { titleWidth: 60, fieldWidth: 60, maxFields: 2, fields: footer.fields, bar: ['Links'] } });
  assert.throws(() => saveFieldSettings(footer, settings.raw), /changed while settings were open/);
  assert.equal(fieldSettings().footer.fields[0].type, 'list');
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
  state = {};
  assert.match(await field('Notes', 'unique-list', 'd'), /No task is selected/);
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

test('a list entry added after a concurrent edit keeps the other writer\'s entry', async (t) => {
  const dir = await profile(t), command = join(dir, 'note'), notes = join(dir, 'notes.json');
  await writeFile(join(dir, 'pi-note.json'), JSON.stringify({ footer: { fields: [{ name: 'Links', type: 'list' }] } }));
  await writeFile(notes, JSON.stringify({ revision: 'r0', Links: ['A'] }));
  await writeFile(command, `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2), notes = ${JSON.stringify(notes)};
if (args[0] === '--version') { console.log('pinote 0.31.0'); process.exit(0); }
if (args[2] === 'update') {
  if (args[5] === 'r0') {
    fs.writeFileSync(notes, JSON.stringify({ revision: 'r1', Links: ['A', 'B'] }));
    console.error('ERROR: This task changed elsewhere. Read it again before updating.'); process.exit(1);
  }
  fs.writeFileSync(notes, JSON.stringify({ revision: 'r2', ...JSON.parse(args[7]) }));
}
const { revision, ...fields } = JSON.parse(fs.readFileSync(notes, 'utf8'));
console.log(JSON.stringify({ id: 1, text: 'Task', state: 'in_progress', tag: null, updated_at: revision, agent_notes: fields, 'pi-sessions': [] }));
`, { mode: 0o700 });
  process.env.PINOTE_NOTE_COMMAND = command;
  const client = connectEngine();
  t.after(() => client.close());
  const result = await client.callTool({ name: 'update_field', arguments: { task_id: 1, field: 'Links', type: 'list', value: 'C' },
    _meta: { 'native-ui/context': { conversationId: 'conversation', piSessionId: '12345678-1234-4234-8234-123456789012', state: { selectedId: 1 } } } });
  assert.notEqual(result.isError, true);
  assert.deepEqual(JSON.parse(await readFile(notes, 'utf8')).Links, ['A', 'B', 'C']);
});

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
