import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectEngine } from './host.ts';

test('an unsupported note is rejected until upgraded; a supported one is checked once until replaced', async (t) => {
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
  const task = () => client.callTool({ name: 'get_task', arguments: { task_id: 1 },
    _meta: { 'native-ui/context': { conversationId: 'conversation', piSessionId: '12345678-1234-4234-8234-123456789012', state: {} } } });
  await writeFile(version, 'pinote 0.24.9');
  const rejected = await task();
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /Pinote requires note 0\.25\.0\+/);
  await writeFile(version, 'pinote 0.25.0');
  for (let call = 0; call < 2; call++) assert.equal((await task()).content[0].text, '[]');
  const calls = ['--version', '--version', '--no-notify agent get 1', '--no-notify agent get 1'];
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), calls);
  // A replaced executable is checked again before it receives any command.
  await install(join(dir, 'older'), `'pinote 0.24.9'`);
  await rename(join(dir, 'older'), command);
  assert.match((await task()).content[0].text, /Pinote requires note 0\.25\.0\+/);
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), [...calls, '--version']);
  // So is another one that a bare name finds first on PATH.
  await install(command, `'pinote 0.25.0'`);
  Object.assign(process.env, { PINOTE_NOTE_COMMAND: 'note', PATH: `${dir}:${process.env.PATH}` });
  await writeFile(log, '');
  for (let call = 0; call < 2; call++) assert.equal((await task()).content[0].text, '[]');
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['--version', '--no-notify agent get 1', '--no-notify agent get 1']);
  await mkdir(join(dir, 'first'));
  await install(join(dir, 'first', 'note'), `'pinote 0.24.9'`);
  process.env.PATH = `${join(dir, 'first')}:${process.env.PATH}`;
  assert.match((await task()).content[0].text, /Pinote requires note 0\.25\.0\+/);
});

test('task creation uses the command the CLI supports and never retries uncertain creation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-create-'));
  const env = process.env;
  // Like backend/bin/note, the wrapper stays in place when the CLI behind it changes.
  process.env = { ...env, PINOTE_NOTE_COMMAND: join(dir, 'note'), PI_CODING_AGENT_DIR: dir, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir };
  t.after(async () => { process.env = env; await rm(dir, { recursive: true, force: true }); });
  const log = join(dir, 'log');
  await writeFile(join(dir, 'note'), `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
const log = ${JSON.stringify(log)};
if (args[0] === '--version') {
  console.log('pinote ' + process.env.TEST_VERSION);
} else if (args[1] === 'list') {
  console.log('[]');
} else {
  if (args[1] === 'add') {
    fs.appendFileSync(log, args.slice(1).join(' ') + '\\n');
    if (process.env.FAIL_CREATE) process.exit(2);
  } else if (args[2] === 'add') {
    fs.appendFileSync(log, args.slice(2).join(' ') + '\\n');
  }
  console.log(JSON.stringify({ id: 1, text: 'Work', state: 'in_progress', updated_at: 'now', agent_notes: {}, 'pi-sessions': [] }));
}
`, { mode: 0o700 });
  const client = connectEngine();
  t.after(() => client.close());
  const meta = { 'native-ui/context': { conversationId: 'fork', piSessionId: 'starter', state: {} } };
  const read = async () => JSON.parse(await client.readView(meta));
  for (const version of ['0.51.0', '0.52.0']) {
    process.env.TEST_VERSION = version;
    const { revision } = await read();
    await client.act({ revision, action: 'add', value: '--help', _meta: meta });
    assert.equal(await readFile(log, 'utf8'), version === '0.51.0' ? 'add --text=--help\n' : 'add --json -- --help\n');
    await rm(log);
  }
  process.env.FAIL_CREATE = '1';
  const { revision } = await read();
  await assert.rejects(client.act({ revision, action: 'add', value: 'Once', _meta: meta }), /add/);
  assert.equal(await readFile(log, 'utf8'), 'add --json -- Once\n');
});

test('delegation before or during selection prevents selecting the task', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pinote-select-'));
  const env = process.env;
  const command = join(dir, 'note');
  process.env = { ...env, PINOTE_NOTE_COMMAND: command, PI_CODING_AGENT_DIR: dir, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir };
  t.after(async () => { process.env = env; await rm(dir, { recursive: true, force: true }); });
  await writeFile(command, `#!${process.execPath}
const args = process.argv.slice(2), task = { id: 1, text: 'Existing task', tag: null, state: 'active' };
if (args[0] === '--version') console.log('pinote 0.47.0');
else if (args[1] === 'list') console.log(JSON.stringify([task, { ...task, id: 2, agent_status: 'assigned' }]));
else if (args[2] === 'get') console.log(JSON.stringify({ ...task, agent_status: 'assigned', updated_at: 'new' }));
else process.exit(1);
`, { mode: 0o700 });
  const client = connectEngine();
  t.after(() => client.close());
  const meta: { 'native-ui/context': { conversationId: string; state: object } } = { 'native-ui/context': { conversationId: 'test', state: {} } };
  const read = async () => JSON.parse(await client.readView(meta));
  const { controls, revision } = await read();
  assert.deepEqual(controls.map((c: { id: string }) => c.id).filter((id: string) => id.startsWith('select:')), ['select:1']);
  await assert.rejects(client.act({ revision, action: 'select:1', _meta: meta }), /changed/);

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
  assert.equal((await call('get_task', { task_id: 1 })).content[0].text, '[]');
});
