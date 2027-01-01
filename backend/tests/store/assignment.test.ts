import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/store.ts';
import { migrateToEight, migrateAgentTasks, migrateDispatch, migrateQueue, migrateReviews } from '../../src/schema.ts';
import { migrateHistory } from '../../src/history.ts';

function fixture(t:TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'pinote-assignment-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return join(dir,'notes.db');
}

test('v9 notes, pending edits, fields, sessions and event cursors survive the upgrade',t=>{
  const path=fixture(t), db=new DatabaseSync(path);
  migrateToEight(db,0); migrateHistory(db);
  db.exec(`INSERT INTO notes(id,text,state,created_at,updated_at,pi_sessions,agent_notes)
    VALUES (8,'updated','in_progress','old','old','["selected"]','{"Worktrees":"keep"}');
    INSERT INTO pending_edits VALUES(8,0,'before','{"Worktrees":"keep"}');
    DELETE FROM sqlite_sequence WHERE name='events';
    INSERT INTO sqlite_sequence VALUES ('events',55);`);
  db.close();
  assert.throws(()=>new Store(path,{readOnly:true}),/current version/);
  const s=new Store(path); t.after(()=>s.close());
  const note=s.get(8n);
  assert.equal(note.agent_status,null); assert.equal(note.agent_origin,null);
  assert.deepEqual(note.pi_sessions,['selected']); assert.equal(note.agent_notes.Worktrees,'keep');
  s.recoverEdits();
  assert.equal(s.history()[0].id,56n);
  assert.equal(s.history()[0].previous_text,'before');
  assert.equal(s.add('next'),9n);
  assert.throws(()=>s.connection.exec("UPDATE notes SET agent_status='complete' WHERE id=9"),/CHECK/);
  const reader=new Store(path,{readOnly:true}); t.after(()=>reader.close());
  assert.deepEqual(reader.get(8n),note);
});

test('tasks an older version assigned open as ordinary ones, with their state and report',t=>{
  const path=fixture(t), db=new DatabaseSync(path);
  migrateToEight(db,0); migrateHistory(db); migrateAgentTasks(db); migrateDispatch(db); migrateQueue(db);
  db.exec(`INSERT INTO notes(id,text,state,created_at,updated_at,agent_status,agent_report) VALUES
    (1,'one','active','old','old','assigned',NULL), (2,'two','in_progress','old','old','needs_input','Which OS?'),
    (3,'three','in_progress','old','old','complete','Ready'), (4,'four','done','old','old',NULL,'Summary');
    INSERT INTO agent_dispatches(note_id,launch_id,manager_session,revision,outcome,pi_session_id) VALUES(2,'launch','manager','prior','launched','worker')`);
  db.close();
  const open=()=>{ const s=new Store(path); t.after(()=>s.close()); return s; }, s=open();
  const shown=()=>s.notes({all_states:true}).map(n=>[n.state,n.agent_status,n.agent_report,n.updated_at]);
  const ordinary=[['active',null,null,'old'],['in_progress',null,'Which OS?','old'],['in_progress',null,'Ready','old'],['done',null,'Summary','old']];
  assert.deepEqual(shown(),ordinary);
  // Assigned again by an older version that is still installed, with a report held back for its pull request.
  s.connection.exec("UPDATE notes SET agent_status='assigned' WHERE id=1; UPDATE notes SET agent_status='working',agent_report=NULL WHERE id=2; INSERT INTO pending_reviews VALUES(2,'Which OS?'); INSERT INTO agent_reviews VALUES(4,'accepted','worker')");
  open();
  assert.deepEqual(shown(),ordinary);
  assert.equal(s.row('PRAGMA user_version')!.user_version,17n);
  assert.ok(s.transition(4n,'restore'));
  for(const table of ['pending_reviews','agent_dispatches','agent_reviews']) assert.deepEqual(s.query(`SELECT * FROM ${table}`),[]);
  for(const action of ['done','restore','start']) assert.ok(s.transition(3n,action));
  assert.equal(s.get(3n).agent_report,'Ready'); assert.deepEqual(s.history(3n).map(e=>e.completion_kind),['normal',null,null]);
});

test('v14 completion history stays unknown and retains its event IDs after migration',t=>{
  const path=fixture(t), db=new DatabaseSync(path);
  try {
    migrateToEight(db,0);
    db.exec(`INSERT INTO notes(id,text,state,created_at,updated_at) VALUES(1,'prior','done','old','old');
      INSERT INTO events(id,note_id,action,state,occurred_at,text) VALUES(3,1,'add','active','old','prior');
      INSERT INTO events(id,note_id,action,previous_state,state,occurred_at,text)
        VALUES(8,1,'done','in_progress','done','old','prior');
      UPDATE sqlite_sequence SET seq=20 WHERE name='events';`);
    migrateHistory(db); migrateAgentTasks(db); migrateDispatch(db); migrateQueue(db); migrateReviews(db);
    db.exec('UPDATE notes SET agent_accepted=1 WHERE id=1');
  } finally { db.close(); }
  assert.throws(()=>new Store(path,{readOnly:true}),/current version/);
  const s=new Store(path); t.after(()=>s.close());
  const history=()=>s.history(1n).map(e=>[e.id,e.action,e.completion_kind]);
  assert.deepEqual(history(),[[3n,'add',null],[8n,'done',null]]);
  assert.equal(s.transition(1n,'restore'),true);
  assert.equal(s.transition(1n,'done'),true);
  assert.deepEqual(history(),[[3n,'add',null],[8n,'done',null],[21n,'restore',null],[22n,'done','normal']]);
  const reader=new Store(path,{readOnly:true}); t.after(()=>reader.close());
  assert.deepEqual(reader.history(1n),s.history(1n));
  assert.deepEqual(s.query('PRAGMA foreign_key_check'),[]);
});

test('completion kind is only valid on done events with a done state',t=>{
  const s=new Store(fixture(t)); t.after(()=>s.close());
  const id=s.add('task'); s.transition(id,'done');
  for(const sql of [
    "UPDATE events SET completion_kind='unknown' WHERE action='done'",
    "UPDATE events SET completion_kind='normal', state='done' WHERE action='add'",
    "UPDATE events SET state='active' WHERE action='done'",
  ]) assert.throws(()=>s.connection.exec(sql),/CHECK constraint failed/);
});

test('an incompatible prototype database is refused before any migration',t=>{
  const path=fixture(t), db=new DatabaseSync(path);
  db.exec('PRAGMA user_version=10');
  assert.throws(()=>new Store(path),/Unsupported database version 10/);
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version,10);
  db.close();
});
