import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, readFileSync, unlinkSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync, execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../../src/store.ts';
import { entry, fixture } from './fixture.ts';
test('bigint output is exact and save precedes notifier failure',t=>{
  const f=fixture(t); f.ok('--no-notify','seed');
  const db=new DatabaseSync(f.database); try{db.exec("UPDATE sqlite_sequence SET seq=9223372036854775805 WHERE name='notes'");}finally{db.close();}
  assert.equal(f.ok('--no-notify','large'),'Added note 9223372036854775806.\n');
  assert.match(f.ok('list','--json'),/"id":9223372036854775806/);
  assert.match(f.ok('agent','get','9223372036854775806'),/"id":9223372036854775806/);
  assert.match(f.ok('agent','open'),/"id":9223372036854775806/);
  writeFileSync(join(f.bin,'dunstify'),'#!/bin/sh\nprintf "test: desktop unavailable" >&2\nexit 1\n',{mode:0o700});
  const result=f.cli('saved despite failure'); assert.equal(result.status,0);assert.match(result.stdout,/Added note 9223372036854775807/); assert.match(result.stdout,/Notes saved, but desktop refresh failed/);
  assert.match(f.ok(),/saved despite failure/); assert.equal(f.cli('show').status,1);
  assert.match(readFileSync(join(f.root,'state/pinote/app.log'),'utf8'),/desktop unavailable/);
});
test('changes from an agent shell leave the desktop reminder alone', t=>{
  const f=fixture(t);
  f.env.PI_SESSION_ID='agent-session';
  f.ok('add','From agent'); f.ok('edit','1','Edited by agent'); f.ok('schedule','1','2099-04-10 12:30');
  assert.equal(existsSync(f.capture),false);
  f.ok('show'); assert.equal(existsSync(f.capture),true);
  rmSync(f.capture);
  f.env.PI_SESSION_ID=undefined;
  f.ok('add','From user'); assert.match(readFileSync(f.capture,'utf8'),/From user/);
});
test('parallel saves and desktop renders are serialized, with literal escaping', async t=>{
  const f=fixture(t);
  writeFileSync(join(f.bin,'dunstify'),'#!/bin/sh\nsleep 0.03\nfor arg do last="$arg"; done\nprintf "%s\\n" "$last" >> "$CAPTURE"\n',{mode:0o700});
  const exec=promisify(execFile);
  await Promise.all(Array.from({length:8},(_,i)=>exec(process.execPath,['--experimental-strip-types',entry,`parallel-${i} <&> \\074b\\076`],{env:f.env})));
  const bodies=readFileSync(f.capture,'utf8').trimEnd().split('\n');
  assert.equal(bodies.length,8);
  const last=bodies.at(-1)!;
  for(let i=0;i<8;i++) assert.ok(last.includes(`parallel-${i}`));
  assert.ok(last.includes('&lt;&amp;&gt; \\\\074b\\\\076'));
  const db=new DatabaseSync(f.database);
  try {
    assert.equal(db.prepare('SELECT count(*) AS count FROM notes').get()!.count,8);
    assert.equal(db.prepare('SELECT count(*) AS count FROM events').get()!.count,8);
    assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok');
  } finally { db.close(); }
});
test('SQLite contention cannot unblock and commit a terminated mutation', async t=>{
  const f=fixture(t); f.ok('--no-notify','seed');
  const holder=new DatabaseSync(f.database); holder.exec('BEGIN IMMEDIATE');
  const child=spawn(process.execPath,['--experimental-strip-types',entry,'--no-notify','must not save after cancellation'],{env:f.env,stdio:'ignore'});
  const closed=new Promise<number|null>((resolve,reject)=>{child.once('close',resolve);child.once('error',reject);});
  try {
    await new Promise(resolve=>setTimeout(resolve,200)); child.kill('SIGTERM');
    await new Promise(resolve=>setTimeout(resolve,200)); holder.exec('ROLLBACK');
    assert.notEqual(await closed,0);
    assert.equal(holder.prepare('SELECT count(*) AS count FROM notes').get()!.count,1);
  } finally { child.kill('SIGKILL'); holder.close(); }
});
test('a read waiting for a locked database ends at once on SIGTERM', async t=>{
  const f=fixture(t); f.ok('--no-notify','seed');
  const log=join(f.root,'state/pinote/app.log'); rmSync(log);
  const holder=new DatabaseSync(f.database); holder.exec('BEGIN EXCLUSIVE');
  const child=spawn(process.execPath,['--experimental-strip-types',entry,'list'],{env:f.env,stdio:'ignore'});
  const closed=new Promise<NodeJS.Signals|null>((resolve,reject)=>{child.once('close',(_code,signal)=>resolve(signal));child.once('error',reject);});
  try {
    // The log is created just before the database is opened.
    const deadline=Date.now()+10000;
    while(!existsSync(log)&&child.exitCode===null&&Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,5));
    assert.ok(existsSync(log),'the read has started');
    await new Promise(resolve=>setTimeout(resolve,200));
    const stopped=Date.now(); child.kill('SIGTERM');
    assert.equal(await closed,'SIGTERM');
    assert.ok(Date.now()-stopped<2000,'it did not wait for the database');
  } finally { child.kill('SIGKILL'); holder.close(); }
});
test('cancellation during a large synchronous import rolls back every imported note', async t=>{
  const f=fixture(t); f.ok('--no-notify','seed');
  const source=join(f.root,'large.md'); writeFileSync(source,Array.from({length:30000},(_,i)=>`- [ ] imported ${i}\n`).join(''));
  const child=spawn(process.execPath,['--experimental-strip-types',entry,'--no-notify','import',source],{env:f.env,stdio:'ignore'});
  const closed=new Promise<number|null>((resolve,reject)=>{child.once('close',resolve);child.once('error',reject);});
  try {
    const deadline=Date.now()+10000;
    while(!existsSync(f.database+'-journal')&&child.exitCode===null&&Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,5));
    assert.ok(existsSync(f.database+'-journal'),'import transaction has started');
    child.kill('SIGTERM'); assert.equal(await closed,143);
    const db=new DatabaseSync(f.database); try { assert.equal(db.prepare('SELECT count(*) AS count FROM notes').get()!.count,1); assert.equal(db.prepare('SELECT count(*) AS count FROM imports').get()!.count,0); } finally {db.close();}
  } finally {child.kill('SIGKILL');}
});
const previewPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAABmJLR0QA/wD/AP+gvaeTAAAAFklEQVQYlWOcbfaJgRTARJLqUQ1EAgC8oQHTVrbvYwAAAABJRU5ErkJggg==', 'base64');
test('add attaches images after the text in order and saves nothing if one is invalid', t => {
  const f = fixture(t), png = join(f.root, 'before [1].png'), gif = join(f.root, 'after.gif'), bad = join(f.root, 'bad.png'), cut = join(f.root, 'cut.png'), cutGif = join(f.root, 'cut.gif'), cutJpeg = join(f.root, 'cut.jpg');
  const gifBytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  writeFileSync(png, previewPng); writeFileSync(gif, gifBytes); writeFileSync(bad, 'text');
  writeFileSync(cut, previewPng.subarray(0, 40)); writeFileSync(cutGif, gifBytes.subarray(0, 20));
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  // Metadata holding a complete thumbnail, then a frame header but no scan.
  writeFileSync(cutJpeg, Buffer.from('ffd8ffe10008ffd8ffd90000ffc0000b080001000101011100', 'hex'));
  for (const file of [bad, cut, cutGif, cutJpeg, join(f.root, 'missing.png')]) assert.equal(f.cli('add', '--json', '--image', png, '--image', file, 'Broken').status, 1);
  assert.equal(f.cli('add', '--image', png).status, 2);
  assert.equal(f.cli('add', ...Array(21).fill(`--image=${png}`), 'Too many').status, 2);
  const note = JSON.parse(f.ok('add', '--json', '--image', png, `--image=${gif}`, 'Fix', 'overlap'));
  assert.equal(note.id, 1);
  assert.equal(note.text, `Fix overlap\n\n![before  1](pinote:sha256-${hash(previewPng)})\n\n![after](pinote:sha256-${hash(gifBytes)})`);
  assert.deepEqual(JSON.parse(f.ok('agent', 'image', hash(gifBytes))), { mime: 'image/gif', data: gifBytes.toString('base64') });
});
test('add attaches Markdown files as escaped links, keeps them while referenced and saves nothing if one is invalid', t => {
  const f = fixture(t), report = join(f.root, 'audit_2026 [v1].md'), png = join(f.root, 'shot.png'), content = '# Audit\n\nžalia\n';
  const write = (name: string, bytes: string | Buffer) => { const path = join(f.root, name); writeFileSync(path, bytes); return path; };
  writeFileSync(report, content); writeFileSync(png, previewPng);
  for (const [file, error] of [[write('audit.txt', content), /Only \.md files/], [write('empty.md', ''), /nonempty Markdown file of at most 1 MiB/],
    [write('big.md', 'a'.repeat(1024 * 1024 + 1)), /at most 1 MiB/], [write('latin.md', Buffer.from([0x23, 0xe9])), /Not a UTF-8 text file: latin\.md/],
    [write('nul.md', 'a\0b'), /Not a UTF-8/], [join(f.root, 'missing.md'), /ENOENT/]] as const) {
    const result = f.cli('add', '--json', '--file', report, '--file', file, 'Broken');
    assert.equal(result.status, 1); assert.match(JSON.parse(result.stdout).error, error);
  }
  mkdirSync(join(f.root, 'folder.md')); assert.equal(f.cli('add', '--file', join(f.root, 'folder.md'), 'Broken').status, 1);
  assert.equal(f.cli('add', ...Array(11).fill(`--file=${report}`), 'Too many').status, 2);
  const hash = createHash('sha256').update(content).digest('hex'), shot = createHash('sha256').update(previewPng).digest('hex');
  const note = JSON.parse(f.ok('add', '--json', '--file', report, '--image', png, `--file=${report}`, 'Read', 'it'));
  assert.equal(note.id, 1);
  assert.equal(note.text, `Read it\n\n![shot](pinote:sha256-${shot})\n\n[audit_2026 \\[v1\\].md](pinote:sha256-${hash})`);
  assert.deepEqual(JSON.parse(f.ok('agent', 'image', hash)), { mime: 'text/markdown', data: Buffer.from(content).toString('base64') });
  const store = new Store(f.database);
  try {
    assert.deepEqual(store.prune_images([]), []);
    const { images, files } = store.stats();
    assert.deepEqual({ images, files }, { images: { count: 1, bytes: previewPng.length }, files: { count: 1, bytes: Buffer.byteLength(content) } });
    store.edit(1n, 'Read it', { expected_updated_at: store.get(1n).updated_at });
    assert.deepEqual(store.prune_images([]).sort(), [hash, shot].sort());
  } finally { store.close(); }
});
test('agent previews survive pruning and source removal; retries preserve the task and history', t => {
  const f = fixture(t), file = join(f.root, 'option 1.png');
  writeFileSync(file, previewPng);
  const agent = (...args:string[]) => JSON.parse(f.ok('agent', ...args));
  const hash = createHash('sha256').update(previewPng).digest('hex');
  const text = 'Implement Option 1\n\nKeep **all** details from #1.';
  const source = agent('create', '--tag=Project', '--text=Compare designs');
  const task = agent('create', '--related-task-id=1', '--tag=Project', '--text', text);
  const updated = agent('update', '2', '--set-json={"Next":"Check"}', '--expected-updated-at', task.updated_at);
  const attach = ['agent', 'attach', '2', '--preview', file];
  assert.equal(f.cli(...attach).status, 2);
  assert.equal(f.cli(...attach, '--expected-updated-at=').status, 2);
  assert.match(f.cli(...attach, '--expected-updated-at', task.updated_at).stdout, /changed elsewhere/);
  assert.deepEqual(agent('get', '2'), updated);
  const saved = JSON.parse(f.ok(...attach, '--alt=Option 1', '--expected-updated-at', updated.updated_at));
  assert.equal(saved.text, `${text}\n\n![Option 1](pinote:sha256-${hash} "pinote:preview")`);
  assert.equal(saved.related_task_id, source.id);
  assert.equal(saved.tag, 'Project');
  assert.deepEqual(saved.agent_notes, updated.agent_notes);
  assert.notEqual(saved.updated_at, updated.updated_at);
  const history = f.ok('history', '2');
  assert.match(history, /edit .*Option 1/);
  assert.deepEqual(JSON.parse(f.ok(...attach, '--expected-updated-at', saved.updated_at)), saved);
  assert.equal(f.ok('history', '2'), history);
  assert.match(f.cli(...attach, '--expected-updated-at', updated.updated_at).stdout, /changed elsewhere/);
  const created = agent('create', '--tag=Project', '--text', text, '--related-task-id=1', '--preview', file, '--alt=Option 1');
  assert.equal(created.text, saved.text);
  assert.equal(created.related_task_id, source.id);
  const request = ['create', '--tag=Project', '--text', text, '--follow-up-to=1', '--preview', file, '--request-id', randomUUID()];
  const followUp = agent(...request);
  assert.deepEqual(agent(...request), followUp);
  assert.match(f.cli('agent', ...request, '--alt=Changed').stdout, /different follow-up/);
  assert.equal(followUp.related_task_id, source.id);
  assert.ok(followUp.text.endsWith(`![Preview](pinote:sha256-${hash} "pinote:preview")`));
  unlinkSync(file);
  const store = new Store(f.database);
  try {
    assert.deepEqual(store.prune_images([]), []);
    assert.equal(store.query('SELECT hash FROM images').length, 1);
  } finally { store.close(); }
  assert.deepEqual(agent('image', hash), { mime: 'image/png', data: previewPng.toString('base64') });
  assert.deepEqual(agent('get', '1'), source);
});
test('only visible Markdown images count as duplicates and unfinished fences stay outside the preview', t => {
  const f = fixture(t), file = join(f.root, 'design.png');
  writeFileSync(file, previewPng);
  const hash = createHash('sha256').update(previewPng).digest('hex');
  const example = `![image](pinote:sha256-${hash})`;
  const text = 'Implement\n\nExample: `' + example + '`\n\n~~~~md\n' + example;
  const task = JSON.parse(f.ok('agent', 'create', '--tag=Project', '--text', text, '--preview', file));
  assert.equal(task.text, `${text}\n~~~~\n\n![Preview](pinote:sha256-${hash} "pinote:preview:fence")`);
  assert.deepEqual(JSON.parse(f.ok('agent', 'attach', String(task.id), '--preview', file,
    '--expected-updated-at', task.updated_at)), task);
  const titled = `Existing\n\n![selected](pinote:sha256-${hash} "Option 1")`;
  const existing = JSON.parse(f.ok('agent', 'create', '--tag=Project', '--text', titled));
  assert.deepEqual(JSON.parse(f.ok('agent', 'attach', String(existing.id), '--preview', file,
    '--expected-updated-at', existing.updated_at)), existing);
  const encoded = JSON.parse(f.ok('agent', 'create', '--tag=Project', '--text', example.replace(':', '&#58;')));
  const result = f.cli('agent', 'attach', String(encoded.id), '--preview', file, '--expected-updated-at', encoded.updated_at);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /encoded URL/);
  assert.deepEqual(JSON.parse(f.ok('agent', 'get', String(encoded.id))), encoded);
});
test('invalid previews and text overflow leave no partial writes', t => {
  const f = fixture(t), file = join(f.root, 'image.png');
  const create = ['agent', 'create', '--tag=Project', '--text=Task', '--preview', file];
  assert.equal(f.cli(...create).status, 1);
  // Make the old sync inflater's false success deterministic: zeroed rows
  // happen to look like valid scanlines even though this PNG has no IDAT.
  Object.assign(f.env, { NODE_OPTIONS: '--zero-fill-buffers' });
  const noPixels = Buffer.concat([previewPng.subarray(0, 33), previewPng.subarray(-12)]);
  for (const data of ['not a PNG', previewPng.subarray(0, 24), noPixels, Buffer.alloc(4 * 1024 * 1024 + 1)]) {
    writeFileSync(file, data);
    const result = f.cli(...create);
    assert.equal(result.status, 1, `Invalid preview (${data.length} bytes): ${result.stdout}${result.stderr}`);
  }
  writeFileSync(file, previewPng);
  assert.equal(f.cli(...create, '--alt=broken](url)').status, 1);
  assert.equal(f.cli('agent', 'create', '--tag=Project', '--text=Task', '--alt=Option').status, 2);
  const svg = join(f.root, 'design.svg');
  writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
  // A renderer in a relative PATH directory must not run.
  writeFileSync(join(f.bin, 'rsvg-convert'), '#!/bin/sh\necho unsafe > "$CAPTURE"\n', {mode:0o700});
  f.env.PATH = relative(process.cwd(), f.bin);
  assert.match(f.cli('agent', 'create', '--tag=Project', '--text=Task', '--preview', svg).stdout, /rsvg-convert/);
  assert.equal(existsSync(f.capture), false);
  assert.equal(existsSync(f.database), false);
  const long = 'x'.repeat(32768);
  const task = JSON.parse(f.ok('agent', 'create', '--tag=Project', '--text', long));
  assert.match(f.cli('agent', 'attach', '1', '--preview', file, '--expected-updated-at', task.updated_at).stdout, /32768/);
  assert.match(f.cli('agent', 'create', '--tag=Project', '--text', long, '--preview', file).stdout, /32768/);
  assert.deepEqual(JSON.parse(f.ok('agent', 'get', '1')), task);
  const store = new Store(f.database);
  try {
    assert.equal(store.image(createHash('sha256').update(previewPng).digest('hex')), null);
    assert.equal(store.query('SELECT id FROM notes').length, 1);
  } finally { store.close(); }
});
test('agent image returns stored bytes as base64 JSON, null when missing, and rejects other hashes',t=>{
  const f=fixture(t);
  f.ok('agent','create','--tag=Project','--text=Task');
  // A full-size image exceeds the pipe buffer several times over; the output must still arrive whole.
  const png=Buffer.alloc(3*1024*1024,7); Buffer.from('\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x02\0\0\0\x03','latin1').copy(png);
  const store=new Store(f.database); const {hash}=store.add_image(png); store.close();
  const read=spawnSync(process.execPath,['--experimental-strip-types',entry,'agent','image',hash],{env:f.env,encoding:'utf8',maxBuffer:8*1024*1024});
  assert.equal(read.status,0,read.stderr);
  const image=JSON.parse(read.stdout);
  assert.equal(image.mime,'image/png'); assert.ok(Buffer.from(image.data,'base64').equals(png));
  assert.equal(f.ok('agent','image','0'.repeat(64)),'null\n');
  for(const args of [['agent','image'],['agent','image','1'],['agent','image',hash.toUpperCase()],['agent','image',hash,'extra']]) assert.equal(f.cli(...args).status,2);
});
test('edit replaces the text of a live note and records history',t=>{
  const f=fixture(t); f.ok('--no-notify','first draft');
  assert.equal(f.ok('edit','1','final','text','--no-notify'),'Note 1 edited.\n');
  assert.equal(f.ok(),'1. final text\n'); assert.match(f.ok('history','1'),/edit  active -> active  'first draft' -> 'final text'/);
  assert.equal(f.ok('edit','1','final text','--no-notify'),'Note 1 is unchanged.\n');
  assert.equal(f.cli('edit','1').status,2); assert.equal(f.cli('edit','1',' ','--no-notify').status,1);
  const missing=f.cli('edit','2','x','--no-notify'); assert.equal(missing.status,1); assert.match(missing.stdout+missing.stderr,/No note with ID 2/);
  f.ok('rm','1','--no-notify'); const removed=f.cli('edit','1','x','--no-notify');
  assert.equal(removed.status,1); assert.match(removed.stdout+removed.stderr,/Note 1 is removed; restore it first/);
});
