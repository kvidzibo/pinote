import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, realpathSync, statSync, writeFileSync, existsSync, readFileSync, symlinkSync, unlinkSync, rmSync, chmodSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync, execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { arguments_, positive_id, event_cursor, event_limit } from '../../src/cli.ts';
import { Backups } from '../../src/backups.ts';
import { Store } from '../../src/store.ts';
import { LocalStore } from '../../../pi/extension/local-store.ts';
import { entry, fixture } from './fixture.ts';
test('backup skips unchanged days and prunes only reviewed automatic copies', async t => {
  const f = fixture(t);
  f.ok('--no-notify', 'add', 'Keep me');
  // Backup names use the CLI's canonical database path, even when TMPDIR is a symlink on macOS.
  const backups = new Backups(realpathSync(f.database)), defaults = await backups.settings();
  assert.equal(defaults.cleanup || defaults.automatic, false);
  const settings = { ...defaults, folder: join(f.root, 'copies'), daily: 1, weekly: 1, automatic: true };
  await backups.save(settings);
  const desktop = join(f.root, 'data/pinote/electron'); mkdirSync(desktop);
  const draft = join(desktop, 'state.json'); writeFileSync(draft, '{}');
  const manual = f.ok('backup').trim();
  const db = new DatabaseSync(join(manual, 'notes.db'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT text FROM notes').get()!.text, 'Keep me'); } finally { db.close(); }
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const first = (await backups.create(settings, true))!;
  assert.equal(readFileSync(join(first, 'state.json'), 'utf8'), '{}');
  t.mock.timers.tick(86400000);
  assert.equal(await backups.create(settings, true), undefined);
  for (const n of [1, 2]) {
    writeFileSync(draft, JSON.stringify({ draft: String(n) }));
    assert.ok(await backups.create(settings, true));
    assert.equal(await backups.create(settings, true), undefined);
    t.mock.timers.tick(86400000 * 7);
  }
  const preview = JSON.parse(f.ok('backup', 'cleanup'));
  assert.equal(preview.remove.length, 1);
  assert.equal(join(settings.folder, preview.remove[0].name), first);
  assert.ok(existsSync(first));
  f.ok('backup', 'cleanup', '--yes');
  assert.ok(!existsSync(first) && existsSync(manual));
  assert.equal(JSON.parse(f.ok('backup', 'stats')).count, 3);
});
test('restoring a snapshot never gives a new task the history of a discarded one', async t => {
  const f = fixture(t), database = f.database, run = (id: string, task: number) =>
    LocalStore.recordRun(database, { id, task, file: join(f.root, 'session.jsonl'), started: 1000, finished: 2000, usd: 12 });
  const add = (text: string) => { const store = new Store(database); try { return Number(store.add(text)); } finally { store.close(); } };
  const kept = add('Kept');
  const backups = new Backups(realpathSync(database)), settings = await backups.settings();
  const older = (await backups.create(settings))!;
  assert.ok(!existsSync(join(older, 'notes.db.local.db')));
  run('kept', kept);
  const snapshot = (await backups.create(settings))!;
  assert.equal((await backups.list(settings)).length, 2);
  const discarded = add('Discarded'); run('discarded', discarded);
  // Only the tasks restored, with the newer history left in place.
  copyFileSync(join(older, 'notes.db'), database);
  chmodSync(database + '.local.db', 0o644);
  assert.throws(() => add('Unchecked'), /chmod 600/);
  chmodSync(database + '.local.db', 0o600);
  assert.equal(add('New'), discarded + 1);
  assert.equal(add('Next'), discarded + 2);
  // Restored as documented.
  for (const suffix of ['', '-wal', '-shm']) rmSync(database + '.local.db' + suffix, { force: true });
  for (const name of ['notes.db', 'notes.db.local.db']) copyFileSync(join(snapshot, name), name === 'notes.db' ? database : database + '.local.db');
  assert.equal(add('New'), discarded);
  assert.deepEqual(Object.keys(LocalStore.taskRuns(database)), [String(kept)]);
});
test('automatic backups notice a change in only the local history', async t => {
  const f = fixture(t), task = Number(f.ok('--no-notify', 'add', 'Keep me').match(/\d+/)![0]);
  const run = (id: string) => LocalStore.recordRun(f.database, { id, task, file: join(f.root, 'session.jsonl'), started: 1000, finished: 2000, usd: 1 });
  run('one');
  const local = LocalStore.open(f.database)!; // Keeps later writes in the WAL.
  t.after(() => local.close());
  const backups = new Backups(realpathSync(f.database)), settings = await backups.settings();
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  assert.ok(await backups.create(settings, true));
  t.mock.timers.tick(86400000);
  for (let n = 0; n < 2; n++) assert.equal(await backups.create(settings, true), undefined);
  run('two');
  const saved = (await backups.create(settings, true))!;
  const db = new DatabaseSync(join(saved, 'notes.db.local.db'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM task_runs').get()!.n, 2); } finally { db.close(); }
});
async function weeklyBackups(t: import('node:test').TestContext) {
  const f = fixture(t);
  f.ok('--no-notify', 'add', 'Keep me');
  const backups = new Backups(realpathSync(f.database));
  const settings = { ...await backups.settings(), daily: 1, weekly: 1, automatic: true };
  await backups.save(settings);
  const desktop = join(f.root, 'data/pinote/electron'); mkdirSync(desktop);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const save = async (n: number, cleanup = false) => {
    t.mock.timers.tick(7 * 86400000);
    writeFileSync(join(desktop, 'state.json'), JSON.stringify({ n }));
    return (await backups.create({ ...settings, cleanup }, true))!;
  };
  return { f, backups, settings, save };
}
test('damaged copies cannot displace intact backups during reviewed, CLI or automatic cleanup', async t => {
  const { f, backups, settings, save } = await weeklyBackups(t);
  const first = await save(1), second = await save(2), third = await save(3);
  const manual = (await backups.create(settings))!;
  const reviewed = JSON.parse(f.ok('backup', 'cleanup')).remove;
  assert.equal(reviewed.length, 1);
  for (const dir of [second, third]) {
    const file = join(dir, 'notes.db');
    writeFileSync(file, Buffer.alloc(statSync(file).size, 1));
  }
  await backups.cleanup(settings, reviewed);
  assert.ok(existsSync(first), 'stale approval cannot delete the last intact automatic copy');
  for (const flags of [[], ['--yes']]) {
    const plan = JSON.parse(f.ok('backup', 'cleanup', ...flags));
    assert.deepEqual(plan.remove, []);
    assert.equal(plan.remaining, 4);
  }
  // A new valid daily copy still needs the intact older weekly copy.
  assert.ok(await save(4, true));
  for (const dir of [first, manual]) {
    const db = new DatabaseSync(join(dir, 'notes.db'), { readOnly: true });
    try { assert.equal(db.prepare('SELECT text FROM notes').get()!.text, 'Keep me'); } finally { db.close(); }
  }
  assert.ok(existsSync(second) && existsSync(third));
});
test('an unreadable snapshot file does not block new backups or pruning healthy copies', { skip: !process.getuid?.() }, async t => {
  const { backups, settings, save } = await weeklyBackups(t);
  const first = await save(1), second = await save(2), unreadable = await save(3);
  const file = join(unreadable, 'notes.db');
  chmodSync(file, 0);
  assert.deepEqual((await backups.planCleanup(settings)).remove, []);
  const latest = await save(4, true);
  assert.ok(existsSync(file) && existsSync(second) && existsSync(latest));
  assert.ok(!existsSync(first));
});
test('automatic checks recover from destination damage without restarting or changing the source', async t => {
  const f = fixture(t);
  f.ok('--no-notify', 'add', 'Keep me');
  const backups = new Backups(realpathSync(f.database)), settings = await backups.settings();
  const desktop = join(f.root, 'data/pinote/electron'); mkdirSync(desktop);
  writeFileSync(join(desktop, 'window.json'), '{"x":1}');
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const first = (await backups.create(settings, true))!;
  t.mock.timers.tick(86400000);
  assert.equal(await backups.create(settings, true), undefined);
  assert.equal(await backups.create(settings, true), undefined);
  writeFileSync(join(first, 'window.json'), '{"x":2}');
  const replacement = await backups.create(settings, true);
  assert.ok(replacement);
  assert.equal(readFileSync(join(replacement, 'window.json'), 'utf8'), '{"x":1}');
  t.mock.timers.tick(15 * 60000);
  writeFileSync(join(replacement, 'notes.db'), 'damaged');
  const repaired = await backups.create(settings, true);
  assert.ok(repaired);
  assert.deepEqual(readFileSync(join(repaired, 'notes.db')), readFileSync(join(first, 'notes.db')));
  assert.equal(await backups.create(settings, true), undefined);
});
test('argument validation is exact for bigint IDs and bounded event cursors',()=>{
  assert.equal(positive_id('9223372036854775807'),9223372036854775807n);
  assert.equal(positive_id(' +١_٢ '),12n);
  for(const id of ['0','-1','9223372036854775808','no']) assert.throws(()=>positive_id(id));
  assert.equal(event_cursor('9007199254740991'),9007199254740991n);
  for(const id of ['+1','-1','9007199254740992','1.0']) assert.throws(()=>event_cursor(id));
  for(const limit of ['0','1001']) assert.throws(()=>event_limit(limit));
  assert.deepEqual(arguments_(['add','--','--literal']).text,['--literal']);
});
test('help/version/invalid input are side effect free',t=>{
  const f=fixture(t);
  assert.equal(f.ok('--version'),'pinote 0.128.1\n');
  const help = f.ok('agent', '--help');
  assert.doesNotMatch(help, /,add,|add --text/);
  const removed = f.cli('agent', 'add', '--text=x');
  assert.equal(removed.status, 2);
  assert.match(removed.stderr, /use pinote agent create/);
  f.ok('--help');
  for (const args of [['agent', 'show', '1'], ['agent', 'show']]) {
    const read = f.cli(...args);
    assert.equal(read.status, 2);
    assert.match(read.stderr, /to read a task use show ID or agent get ID/);
  }
  const missingId=f.cli('done');
  assert.equal(missingId.status,2);
  for(const args of [['done','0'],['show','--json'],['list','--agent-status','unknown'],['show','unexpected'],['agent','update','1']]) assert.equal(f.cli(...args).status,2);
  for(const args of [['--no-notify','add',' '],['schedule','1','2000-01-01T00:00:00Z'],['agent','create','--text','ok','--tag','\n'],['agent','update','1','--expected-updated-at','x','--set-json','{"Next":false}']]) assert.equal(f.cli(...args).status,1);
  const malformed=join(f.root,'malformed.md'); writeFileSync(malformed,'- [ ] \n');
  assert.equal(f.cli('--no-notify','import',malformed).status,1);
  for(const session of ['', '-bad', 'a'.repeat(257)]) assert.equal(f.cli('agent','start','1','--expected-updated-at','x','--pi-session-id',session).status,1);
  assert.ok(!existsSync(f.database)); assert.ok(!existsSync(join(f.root,'state/pinote/app.log'))); assert.ok(!existsSync(join(f.root,'data/pinote/display.lock')));
  f.ok('--no-notify','due reminder');
  const db=new DatabaseSync(f.database);
  try {
    db.exec("UPDATE notes SET state='scheduled',remind_at='2000-01-01T00:00:00.000000+00:00' WHERE id=1");
    const before=db.prepare('SELECT count(*) AS n FROM events').get()!.n;
    assert.equal(f.cli('agent','start','1','--expected-updated-at','x','--pi-session-id','bad/id').status,1);
    assert.equal(f.cli('--no-notify','import',malformed).status,1);
    assert.equal(db.prepare('SELECT state FROM notes WHERE id=1').get()!.state,'scheduled');
    assert.equal(db.prepare('SELECT count(*) AS n FROM events').get()!.n,before);
  } finally {db.close();}
});
test('show ID reads one note without the reminder, and list filters by tag', t => {
  const f = fixture(t);
  f.ok('--no-notify', 'add', '--tag', 'Work', 'First');
  f.ok('--no-notify', 'add', '--tag', 'Home', 'Second');
  f.ok('--no-notify', 'add', '--tag', 'Work', 'Third');
  f.ok('--no-notify', 'done', '3');
  assert.equal(f.ok('show', '1'), f.ok('agent', 'get', '1'));
  assert.equal(existsSync(f.capture), false);
  const missing = f.cli('show', '9');
  assert.equal(missing.status, 1);
  assert.match(JSON.parse(missing.stdout).error, /No note with ID 9/);
  const ids = (...args: string[]) => JSON.parse(f.ok('list', '--json', ...args)).map((note: { id: number }) => note.id);
  assert.equal(f.ok('list', '--tag', 'work'), '1. First\n');
  assert.deepEqual(ids('--tag=Work'), [1]);
  assert.deepEqual(ids('--tag=Work', '--all').sort(), [1, 3]);
  assert.deepEqual(ids('--tag=Unknown'), []);
  assert.equal(f.cli('list', '--tag', ' ').status, 1);
});
test('Markdown import with or without a UTF-8 BOM imports tagged children and the final bullet once', t => {
  const markdown = '- Work\r\n  - [ ] first\r\n  - [~] next\r\n- [x] last\r\n';
  for (const prefix of ['', '\ufeff']) {
    const f = fixture(t), source = join(f.root, 'notes.md');
    writeFileSync(source, prefix + markdown);
    f.ok('--no-notify', 'import', source);
    f.ok('--no-notify', 'import', source);
    const store = new Store(f.database);
    try {
      assert.deepEqual(store.notes({ all_states: true }).map(({ text, state, tag }) => [text, state, tag]), [
        ['first', 'active', 'Work'], ['next', 'in_progress', 'Work'], ['last', 'done', null],
      ]);
    } finally { store.close(); }
  }
});
test('lifecycle, scheduling, import/export and bounded event scans',t=>{
  const f=fixture(t);
  assert.equal(f.ok('--no-notify','check backups'),'Added note 1.\n');
  f.ok('--no-notify','another'); assert.equal(f.ok(),'1. check backups\n2. another\n');
  f.ok('start','1','--no-notify'); assert.match(f.ok(),/\[in progress\]/);
  f.ok('done','1','--no-notify'); f.ok('rm','2','--no-notify');
  assert.equal(f.ok(),'No active notes.\n');
  assert.equal(JSON.parse(f.ok('events')).cursor,5);
  const page=JSON.parse(f.ok('events','--after','0','--limit','3')); assert.equal(page.cursor,3); assert.deepEqual(page.events,[]);
  assert.equal(JSON.parse(f.ok('events','--after','3')).events[0].task_id,1);
  f.ok('restore','1','--no-notify');
  assert.match(f.ok('schedule','1','2099-04-10 12:30','--no-notify'),/scheduled for 2099-04-10 12:30:00 UTC/);
  assert.equal(f.ok(),'No active notes.\n'); assert.match(f.ok('reminders'),/check backups/);
  assert.match(f.ok('history','1'),/reminder none -> 2099/);
  assert.equal(f.ok('export','--all'),'# Reminders\n\n');
  f.ok('restore','1','--no-notify');
  mkdirSync(join(f.root,'physical/sub'),{recursive:true}); symlinkSync('physical/sub',join(f.root,'link'));
  const source=join(f.root,'physical/notes.md');writeFileSync(source,'- Work\n  - [~] job\n      detail\n- [x] old\n');
  assert.equal(f.ok('import','~/link/../notes.md','--no-notify'),'Imported 2 notes. Tags created: 1.\n');
  symlinkSync(source,join(f.root,'alias.md'));
  assert.match(f.ok('import',join(f.root,'alias.md'),'--no-notify'),/already imported/);
  assert.match(f.ok('export','--all'),/- \[~\] job\n    detail/);
  const db=new DatabaseSync(f.database); try {db.exec("UPDATE notes SET state='scheduled',remind_at='2000-01-01T00:00:00.000000+00:00' WHERE id=1");} finally{db.close();}
  assert.match(f.ok(),/check backups/); assert.equal(f.ok('reminders'),'No scheduled reminders.\n');
});
test('unsupported time zones reject wall times before saves and display explicit instants in UTC',t=>{
  const f=fixture(t), env:NodeJS.ProcessEnv=f.env;
  for(const [tz,tzdir] of [
    ['EST5EDT,M3.2.0,M11.1.0'], ['UTC-3'], [':/etc/localtime'], ['Europe/NotInstalled'], ['Europe/Prague',f.root],
    ['CST'], // ICU alias, not an IANA zone
  ]) {
    env.TZ=tz;
    if(tzdir===undefined) delete env.TZDIR; else env.TZDIR=tzdir;
    const result=f.cli('schedule','1','2030-06-01 12:00','--no-notify');
    assert.equal(result.status,1,result.stdout+result.stderr);
    assert.match(result.stdout,/Unsupported local time zone.*explicit UTC offset/);
    assert.equal(existsSync(f.env.XDG_DATA_HOME),false);
    assert.equal(existsSync(f.env.XDG_STATE_HOME),false);
  }
  f.ok('--no-notify','reminder');
  assert.equal(f.ok('schedule','1','2099-06-01 12:00-04:00','--no-notify'),'Note 1 scheduled for 2099-06-01 16:00:00 UTC.\n');
  f.env.TZ='EST5EDT,M3.2.0,M11.1.0';
  assert.equal(f.ok('reminders'),'1. 2099-06-01 16:00:00 UTC reminder\n');
  assert.equal(f.ok('schedule','1','2099-06-01T17:00:00Z','--no-notify'),'Note 1 scheduled for 2099-06-01 17:00:00 UTC.\n');
});
test('CLI tag creation uses the saved Electron base folder, not the selection directory', t => {
  const f = fixture(t), base = join(f.root, 'projects'), desktop = join(f.root, 'data/pinote/electron');
  f.ok('agent', 'create', '--text=before setup', '--tag=Straße');
  mkdirSync(desktop); mkdirSync(base);
  const state = JSON.stringify({ draft: 'untouched', tagBaseFolder: base + '/' });
  writeFileSync(join(desktop, 'state.json'), state);

  const task = JSON.parse(f.ok('agent', 'create', '--text=Task', '--tag= cafe\u0301/web ', '--cwd', f.root));
  assert.equal(task.tag, 'café/web');
  assert.equal(JSON.parse(f.ok('agent', 'selected', '--cwd', f.root)).id, task.id);
  assert.ok(statSync(join(base, 'café-web')).isDirectory());
  mkdirSync(join(base, 'Work'));
  f.ok('agent', 'tag', String(task.id), '--expected-updated-at', task.updated_at, '--tag=Work');

  const source = join(f.root, 'notes.md');
  writeFileSync(source, '- STRASSE\n  - reused\n- work\n  - existing\n- New\n  - imported\n');
  f.ok('--no-notify', 'import', source);
  assert.ok(statSync(join(base, 'New')).isDirectory());
  assert.ok(!existsSync(join(base, 'STRASSE')));
  f.ok('agent', 'create', '--text=dots', '--tag=..');
  const store = new Store(f.database);
  try {
    assert.deepEqual(store.tag_folders(), { Straße: null, 'café/web': join(base, 'café-web'), Work: join(base, 'Work'), New: join(base, 'New'), '..': null });
  } finally { store.close(); }
  assert.equal(readFileSync(join(desktop, 'state.json'), 'utf8'), state);
});
test('--folder overrides the base only when agent create or tag inserts a tag', t => {
  const f = fixture(t), desktop = join(f.root, 'data/pinote/electron');
  const custom = join(f.root, 'custom folder'), unused = join(f.root, 'unused');
  mkdirSync(desktop, { recursive: true });
  writeFileSync(join(desktop, 'state.json'), JSON.stringify({ tagBaseFolder: f.root }));
  const task = JSON.parse(f.ok('agent', 'create', '--text=task', '--tag=Work', '--folder', custom, '--cwd', f.root));
  assert.ok(statSync(custom).isDirectory());
  assert.equal(task.state, 'in_progress');
  const tag = ['agent', 'tag', String(task.id), '--expected-updated-at', task.updated_at];
  f.ok(...tag, '--tag=WORK', '--folder', unused);
  f.ok(...tag, '--tag=Next', '--folder=~/bin');
  assert.ok(!existsSync(unused) && !existsSync(join(f.root, 'Work')) && !existsSync(join(f.root, 'Next')));
  const store = new Store(f.database);
  try { assert.deepEqual(store.tag_folders(), { Work: realpathSync(custom), Next: realpathSync(f.bin) }); }
  finally { store.close(); }
});
test('CLI tags use only a valid base next to the resolved database', t => {
  const f = fixture(t), desktop = join(f.root, 'profile/electron');
  mkdirSync(desktop, { recursive: true });
  mkdirSync(join(f.root, 'data/pinote'), { recursive: true });
  const database = join(f.root, 'profile/notes.db');
  new Store(database).close();
  symlinkSync(database, f.database);
  const state = join(desktop, 'state.json');
  for (const [tag, content] of [['Malformed', '{'], ['Relative', '{"tagBaseFolder":"."}'], ['Valid', JSON.stringify({ tagBaseFolder: f.root })]]) {
    writeFileSync(state, content);
    f.ok('agent', 'create', '--text=test', '--tag', tag);
  }
  const store = new Store(f.database);
  try { assert.deepEqual(store.tag_folders(), { Malformed: null, Relative: null, Valid: join(f.root, 'Valid') }); }
  finally { store.close(); }
});
test('failed or stale CLI tag creation leaves the task and tags unchanged', t => {
  const f = fixture(t), desktop = join(f.root, 'data/pinote/electron');
  const task = JSON.parse(f.ok('--no-notify', 'add', '--json', 'original'));
  mkdirSync(desktop);
  writeFileSync(join(desktop, 'state.json'), JSON.stringify({ tagBaseFolder: f.root }));
  writeFileSync(join(f.root, 'Blocked'), 'not a directory');
  const tag = ['agent', 'tag', String(task.id), '--expected-updated-at'];
  assert.equal(f.cli(...tag, 'stale', '--tag=Stale').status, 1);
  assert.ok(!existsSync(join(f.root, 'Stale')));
  for (const args of [[...tag, task.updated_at], ['agent', 'create', '--text=blocked']]) {
    const failed = f.cli(...args, '--tag=Blocked');
    assert.equal(failed.status, 1);
    assert.match(failed.stdout + failed.stderr, /exists but is not a folder/);
  }
  assert.deepEqual(JSON.parse(f.ok('agent', 'tags')), []);
  assert.deepEqual(JSON.parse(f.ok('agent', 'get', '1')), task);
  assert.equal(JSON.parse(f.ok('list', '--json')).length, 1);
});
test('agent revisions, selection, prototype-safe fields, sessions and field pagination',t=>{
  const f=fixture(t);
  let task=JSON.parse(f.ok('agent','create','--text=Task','--tag=Work','--cwd',f.root));
  assert.equal(task.state,'in_progress'); assert.deepEqual(JSON.parse(f.ok('agent','tags')),['Work']);
  assert.equal(JSON.parse(f.ok('agent','selected','--cwd',f.root)).id,task.id);
  task=JSON.parse(f.ok('agent','start','1','--expected-updated-at',task.updated_at,'--pi-session-id','session-1'));
  assert.deepEqual(task['pi-sessions'],['session-1']);
  const old=task.updated_at;
  task=JSON.parse(f.ok('agent','update','1','--expected-updated-at',old,'--set-json','{"__proto__":"literal","PR":"#1"}'));
  assert.equal(task.agent_notes.__proto__,'literal'); assert.match(task.markdown,/## Agent/);
  assert.equal(f.cli('agent','done','1','--expected-updated-at',old).status,1);
  const events=JSON.parse(f.ok('field-events','--after','0')); assert.equal(events.events.length,2);
  assert.equal(events.events[0].field,'PR');
  const created=JSON.parse(f.ok('task-events','--after','0')).events[0];
  assert.deepEqual([created.taskId,created.event,created.fields],[1,'created',{}]);
  task=JSON.parse(f.ok('agent','tag','1','--expected-updated-at',task.updated_at,'--clear'));
  assert.equal(task.tag,null);
  f.ok('agent','done','1','--expected-updated-at',task.updated_at);
  assert.equal(f.ok('agent','selected','--cwd',f.root),'null\n');
  task=JSON.parse(f.ok('agent','create','--text=Failing','--tag=Work','--cwd',f.root));
  assert.equal(f.cli('agent','rm','2','--expected-updated-at',old).status,1);
  assert.equal(JSON.parse(f.ok('agent','rm','2','--expected-updated-at',task.updated_at)).state,'removed');
  assert.equal(f.ok('agent','selected','--cwd',f.root),'null\n');
});
test('add --json returns only the saved task without refreshing unrelated notes', t => {
  const f = fixture(t);
  f.ok('add', '--json', 'Older task');
  assert.ok(!existsSync(f.capture));
  const db = new DatabaseSync(f.database);
  try { db.exec("UPDATE notes SET pi_sessions='invalid' WHERE id=1"); } finally { db.close(); }
  const task = JSON.parse(f.ok('add', '--json', 'Saved once'));
  assert.equal(task.id, 2);
  assert.deepEqual(task, JSON.parse(f.ok('agent', 'get', '2')));
  assert.ok(!existsSync(f.capture));
});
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
