import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectEngine } from './host.ts';

test('an unsupported note is rejected until upgraded; a supported absolute one is checked once until replaced', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-version-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const command = join(dir, 'note'), version = join(dir, 'version'), log = join(dir, 'log');
  const install = async (file: string, reported: string) => writeFile(file, `#!${process.execPath}
const fs = require('node:fs'); const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
console.log(args[0] === '--version' ? ${reported} : '[]');
`, { mode: 0o700 });
  await install(command, `fs.readFileSync(${JSON.stringify(version)}, 'utf8')`);
  Object.assign(process.env, { PINOTE_NOTE_COMMAND: command, PI_CODING_AGENT_DIR: dir, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir });
  const client = connectEngine();
  t.after(() => client.close());
  const tags = () => client.callTool({ name: 'tags', arguments: {},
    _meta: { 'native-ui/context': { conversationId: 'conversation', piSessionId: '12345678-1234-4234-8234-123456789012', state: {} } } });
  await writeFile(version, 'pinote 0.24.9');
  const rejected = await tags();
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /Pinote requires note 0\.25\.0\+/);
  await writeFile(version, 'pinote 0.25.0');
  for (let call = 0; call < 2; call++) assert.equal((await tags()).content[0].text, '[]');
  const calls = ['--version', '--version', '--no-notify agent tags', '--no-notify agent tags'];
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), calls);
  // A replaced executable is checked again before it receives any command.
  await install(join(dir, 'older'), `'pinote 0.24.9'`);
  await rename(join(dir, 'older'), command);
  assert.match((await tags()).content[0].text, /Pinote requires note 0\.25\.0\+/);
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), [...calls, '--version']);
  // A name resolved through PATH is not remembered: what it resolves to can change.
  await install(command, `'pinote 0.25.0'`);
  Object.assign(process.env, { PINOTE_NOTE_COMMAND: 'note', PATH: `${dir}:${process.env.PATH}` });
  await writeFile(log, '');
  for (let call = 0; call < 2; call++) assert.equal((await tags()).content[0].text, '[]');
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['--version', '--no-notify agent tags', '--version', '--no-notify agent tags']);
});

test('task creation checks compatibility before consumption and never retries uncertain creation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-proposal-'));
  const env = process.env;
  // Like backend/bin/note, the wrapper stays in place when the CLI behind it changes.
  process.env = { ...env, PINOTE_NOTE_COMMAND: join(dir, 'note'), PI_CODING_AGENT_DIR: dir, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir };
  t.after(async () => { process.env = env; await rm(dir, { recursive: true, force: true }); });
  const log = join(dir, 'log');
  await writeFile(join(dir, 'note'), `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
const log = ${JSON.stringify(log)};
if (args[0] === '--version') {
  if (process.env.FAIL_AFTER_LIST && fs.existsSync(log)) process.exit(1);
  console.log('pinote ' + process.env.TEST_VERSION);
} else if (args[1] === 'list') {
  fs.appendFileSync(log, '');
  console.log('[]');
} else if (args[2] === 'tags') {
  console.log(process.env.NO_TAGS ? '[]' : '["Docs"]');
} else {
  if (args[1] === 'add') {
    fs.appendFileSync(log, args.slice(1).join(' ') + '\\n');
  } else if (['add', 'create'].includes(args[2])) {
    fs.appendFileSync(log, args.slice(2).join(' ') + '\\n');
    if (process.env.FAIL_CREATE) process.exit(2);
  }
  console.log(JSON.stringify({ id: 1, text: 'Work', state: 'in_progress', updated_at: 'now', agent_notes: {}, 'pi-sessions': [] }));
}
`, { mode: 0o700 });
  const client = connectEngine();
  t.after(() => client.close());
  const meta = { 'native-ui/context': { conversationId: 'fork', piSessionId: 'starter', state: {} } };
  const read = async () => JSON.parse(await client.readView(meta));
  const accept = (revision: string) => client.act({ revision, action: 'proposal:accept', _meta: meta });
  for (const version of ['0.51.0', '0.52.0']) {
    process.env.TEST_VERSION = version;
    const { revision } = await read();
    await client.act({ revision, action: 'add', value: '--help', _meta: meta });
    assert.equal(await readFile(log, 'utf8'), version === '0.51.0' ? 'add --text=--help\n' : 'add --json -- --help\n');
    await rm(log);
  }
  const followUp = () => client.callTool({ name: 'create_follow_up', arguments: { task_id: 1, task: { title: 'Follow-up', tag: 'Docs' } },
    _meta: { 'native-ui/context': { conversationId: 'selected', state: { selectedId: 1 } } } });
  process.env.TEST_VERSION = '0.63.1';
  assert.match((await followUp()).content[0].text, /No task created.*0\.64\.0/);
  process.env.TEST_VERSION = 'broken';
  assert.match((await followUp()).content[0].text, /No task created.*CLI version/);
  await assert.rejects(readFile(log), { code: 'ENOENT' }, 'Never fall back to an unchecked creation');
  for (const version of ['0.46.0', '0.72.9', '0.73.0', '1.0.0']) {
    process.env.TEST_VERSION = version;
    const proposed = await client.callTool({ name: 'propose', arguments: { title: 'Work', tag: 'Docs' },
      _meta: { 'native-ui/context': { conversationId: 'original', piSessionId: 'creator' } } });
    meta['native-ui/context'].state = proposed.state!;
    if (version === '0.73.0') delete (proposed.state!.proposal as any).creatorSession; // Legacy state.
    const { revision } = await read();
    await rm(log);
    if (version === '0.46.0' || version === '0.72.9') {
      await assert.rejects(accept(revision), /No task created.*0\.73\.0/);
      assert.ok((await read()).state.proposal, 'An upgrade can be retried without consuming consent');
      assert.equal(await readFile(log, 'utf8'), '');
    } else if (version === '1.0.0') {
      process.env.FAIL_AFTER_LIST = '1';
      await assert.rejects(accept(revision), /--version/);
      delete process.env.FAIL_AFTER_LIST;
      assert.ok((await read()).state.proposal);
      process.env.NO_TAGS = '1';
      await assert.rejects(accept(revision), /tag no longer saved/);
      assert.ok((await read()).state.proposal, 'A removed tag prevents creation without consuming the proposal');
      delete process.env.NO_TAGS;
      process.env.FAIL_CREATE = '1';
      await assert.rejects(accept(revision), /create/);
      assert.equal((await read()).state.proposal, null);
      assert.equal(await readFile(log, 'utf8'), 'create --require-saved-tag --text=Work --tag=Docs --pi-session-id creator\n');
    } else {
      assert.equal((await accept(revision)).view.state.selectedId, 1);
      assert.equal(await readFile(log, 'utf8'), 'create --require-saved-tag --text=Work --tag=Docs\n');
    }
  }
});

test('delegation before or during selection does not consume a pending suggestion', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-select-'));
  const env = process.env;
  const command = join(dir, 'note');
  process.env = { ...env, PINOTE_NOTE_COMMAND: command, PI_CODING_AGENT_DIR: dir, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir };
  t.after(async () => { process.env = env; await rm(dir, { recursive: true, force: true }); });
  await writeFile(command, `#!${process.execPath}
const args = process.argv.slice(2), task = { id: 1, text: 'Existing task', tag: null, state: 'active' };
if (args[0] === '--version') console.log('pinote 0.47.0');
else if (args[1] === 'list') console.log(JSON.stringify([task, { ...task, id: 2, agent_status: 'assigned' }]));
else if (args[2] === 'tags') console.log('["Docs"]');
else if (args[2] === 'get') console.log(JSON.stringify({ ...task, agent_status: 'assigned', updated_at: 'new' }));
else process.exit(1);
`, { mode: 0o700 });
  const client = connectEngine();
  t.after(() => client.close());
  const meta = { 'native-ui/context': { conversationId: 'test', state: {} } };
  const proposal = await client.callTool({ name: 'propose', arguments: { title: 'Keep me', tag: 'Docs' }, _meta: meta });
  meta['native-ui/context'].state = proposal.state!;
  const read = async () => JSON.parse(await client.readView(meta));
  const { controls, revision, state } = await read();
  assert.ok(state.proposal);
  assert.deepEqual(controls.map((c: { id: string }) => c.id).filter((id: string) => id.startsWith('select:')), ['select:1']);
  await assert.rejects(client.act({ revision, action: 'select:1', _meta: meta }), /changed/);
  assert.deepEqual((await read()).state.proposal, state.proposal);

  // An existing selection also becomes unavailable on delegation, including
  // the title double-click, legacy check button and exit confirmation.
  meta['native-ui/context'].state = { selectedId: 1 };
  for (const native of [false, true]) {
    const view = JSON.parse(await client.readView({ ...meta, 'native-ui/features': { footerNativeActions: native, footerDoubleActions: native } }));
    assert.equal(view.state.selectedId, null);
    assert.ok(!view.controls.some((control: { id: string }) => control.id === 'done'));
    assert.ok(!view.footer.some((item: { action?: string; doubleAction?: string }) => item.action === 'done' || item.doubleAction === 'done'));
  }
});

test('a note without image support reports that and keeps working', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-version-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const command = join(dir, 'note');
  await writeFile(command, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('image')) { console.error('usage'); process.exit(2); }
console.log(args[0] === '--version' ? 'pinote 0.29.0' : '[]');
`, { mode: 0o700 });
  Object.assign(process.env, { PINOTE_NOTE_COMMAND: command, PI_CODING_AGENT_DIR: dir, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir });
  const client = connectEngine();
  t.after(() => client.close());
  const call = (name: string, args: unknown) => client.callTool({ name, arguments: args, _meta: { 'native-ui/context': { conversationId: 'conversation', state: {} } } });
  assert.deepEqual(await call('get_image', { hash: 'a'.repeat(64) }), { content: [{ type: 'text', text: '{"unsupported":true}' }] });
  assert.equal((await call('get_image', { hash: 'nope' })).isError, true);
  assert.equal((await call('tags', {})).content[0].text, '[]');
});
