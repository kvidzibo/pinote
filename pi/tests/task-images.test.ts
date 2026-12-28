import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createReadTool } from '@earendil-works/pi-coding-agent';
import { requestHash } from '../engine.ts';
import { connectEngine, imageDirectory } from './host.ts';

test('the task message says where to read stored images', { skip: process.platform === 'win32' }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'pinote-images-test-')), original = { ...process.env };
  const note = fileURLToPath(new URL('../../backend/bin/note', import.meta.url));
  Object.assign(process.env, { PINOTE_NOTE_COMMAND: note, PI_CODING_AGENT_DIR: join(temp, 'agent'),
    XDG_DATA_HOME: join(temp, 'data'), XDG_STATE_HOME: join(temp, 'state'), TMPDIR: temp });
  const client = connectEngine();
  t.after(async () => { await client.close(); process.env = original; rmSync(temp, { recursive: true, force: true }); });
  const cli = (...args: string[]) => JSON.parse(execFileSync(note, ['--no-notify', ...args], { encoding: 'utf8' }));
  const read = async (selectedId: number) => JSON.parse(await client.readContext({ 'native-ui/context': { conversationId: 'c', state: { selectedId } } })).task;

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAABmJLR0QA/wD/AP+gvaeTAAAAFklEQVQYlWOcbfaJgRTARJLqUQ1EAgC8oQHTVrbvYwAAAABJRU5ErkJggg==', 'base64');
  const hash = createHash('sha256').update(png).digest('hex'), missing = '0'.repeat(64);
  writeFileSync(join(temp, 'choice.png'), png);
  const { id } = cli('agent', 'create', '--text', `Design ![gone](pinote:sha256-${missing})`, '--tag=Work', '--preview', join(temp, 'choice.png'));
  const plain = cli('agent', 'create', '--text', 'No image', '--tag=Work');
  const directory = imageDirectory(temp), path = join(directory, hash);

  assert.equal((await read(plain.id)).images, undefined);
  assert.throws(() => statSync(directory), { code: 'ENOENT' });
  const task = await read(id);
  assert.equal(task.images, `Read the image pinote:sha256-HASH from ${join(directory, 'HASH')}. If there is no such file, the image is unavailable.`);
  assert.deepEqual(readFileSync(path), png);
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.throws(() => statSync(join(directory, missing)), { code: 'ENOENT' });
  // Pi recognizes the image by its contents, without a file extension.
  const { content } = await createReadTool(temp).execute('read', { path }) as { content: { type: string }[] };
  assert.ok(content.some((block) => block.type === 'image'));
  // A session that saw the task before paths existed gets the full request again.
  assert.notEqual(requestHash(task), requestHash({ ...task, images: undefined }));

  rmSync(path);
  assert.deepEqual(await read(id), task, 'The message stays the same');
  assert.deepEqual(readFileSync(path), png, 'A cleaned-up file is restored');

  const many = cli('agent', 'create', '--text', Array.from({ length: 21 }, (_, i) => `![x](pinote:sha256-${String(i).padStart(64, '0')})`).join('\n'), '--tag=Work');
  assert.match((await read(many.id)).images, /Only the first 20 images are provided\.$/);
  // Markdown files have their own copies, wording and limit.
  writeFileSync(join(temp, 'audit [1].md'), '# Audit\n');
  const report = cli('add', '--json', '--image', join(temp, 'choice.png'), '--file', join(temp, 'audit [1].md'), 'Read it');
  const reportHash = createHash('sha256').update('# Audit\n').digest('hex'), attached = await read(report.id);
  assert.equal(attached.images, task.images);
  assert.equal(attached.files, `Read the attached Markdown file (not an image) linked as pinote:sha256-HASH from ${join(directory, 'HASH.md')}. If there is no such file, the attachment is unavailable.`);
  assert.equal(readFileSync(join(directory, `${reportHash}.md`), 'utf8'), '# Audit\n');
  assert.equal(statSync(join(directory, `${reportHash}.md`)).mode & 0o777, 0o600);
  assert.notEqual(requestHash(attached), requestHash({ ...attached, files: undefined }));
  // The stored type decides, not how the text refers to the file.
  const plainLink = await read(cli('agent', 'create', '--tag=Work', '--text', `See [the design](pinote:sha256-${hash})`).id);
  assert.deepEqual([plainLink.images, plainLink.files], [task.images, undefined]);
  rmSync(join(directory, `${reportHash}.md`));
  const inCode = await read(cli('agent', 'create', '--tag=Work', '--text', `See \`pinote:sha256-${reportHash}\``).id);
  assert.deepEqual([inCode.images, inCode.files], [undefined, attached.files]);
  const referenced = (await read(cli('agent', 'create', '--tag=Work', '--text', `Read\n\n[report][r]\n\n[r]: pinote:sha256-${'9'.repeat(64)}`).id));
  assert.deepEqual([referenced.images, referenced.files], [undefined, attached.files]);
  const reference = (i: number) => `pinote:sha256-${String(i).padStart(64, '0')}`;
  const both = await read(cli('agent', 'create', '--tag=Work', '--text', [...Array.from({ length: 11 }, (_, i) => `[a.md](${reference(i)})`), ...Array.from({ length: 20 }, (_, i) => `![x](${reference(20 + i)})`)].join('\n')).id);
  assert.match(both.files, /Only the first 10 Markdown files are provided\.$/);
  assert.doesNotMatch(both.images, /Only the first/);
  // Another profile must not see this one's files.
  process.env.XDG_DATA_HOME = join(temp, 'data2');
  const other = cli('agent', 'create', '--text', `![gone](pinote:sha256-${hash})`, '--tag=Work');
  assert.ok((await read(other.id)).images);
  assert.notEqual(imageDirectory(temp), directory);
  assert.throws(() => statSync(join(imageDirectory(temp), hash)), { code: 'ENOENT' });
  process.env.XDG_DATA_HOME = join(temp, 'data');

  // Never point the model at a directory that others can write or that leads elsewhere.
  chmodSync(directory, 0o777);
  assert.equal((await read(id)).images, undefined);
  renameSync(directory, join(temp, 'other')); chmodSync(join(temp, 'other'), 0o700); symlinkSync(join(temp, 'other'), directory);
  assert.equal((await read(id)).images, undefined);
  rmSync(directory);

  // An unreadable image does not hide the task.
  mkdirSync(directory, { mode: 0o500 });
  assert.equal((await read(id)).text, task.text);
});
