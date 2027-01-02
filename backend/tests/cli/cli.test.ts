import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, realpathSync, statSync, writeFileSync, existsSync, readFileSync, symlinkSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { arguments_, positive_id, event_cursor, event_limit } from '../../src/cli.ts';
import { Backups } from '../../src/backups.ts';
import { Store } from '../../src/store.ts';
import { LocalStore } from '../../../pi/extension/local-store.ts';
import { fixture } from './fixture.ts';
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
  assert.equal(f.ok('--version'),'pinote 0.138.0\n');
  const help = f.ok('agent', '--help');
  assert.doesNotMatch(help, /,add,|add --text/);
  const removed = f.cli('agent', 'add', '--text=x');
  assert.equal(removed.status, 2);
  assert.match(removed.stderr, /use pinote agent create/);
  // No longer commands, so ordinary text.
  for (const word of ['response', 'message']) assert.deepEqual(arguments_([word, '1']), arguments_(['add', word, '1']));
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
