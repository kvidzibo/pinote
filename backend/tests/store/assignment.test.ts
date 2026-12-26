import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, NoteError } from '../../src/store.ts';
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

test('v11 manual work counts without inferring ownership from session history', t=>{
  const path=fixture(t), db=new DatabaseSync(path);
  migrateToEight(db,0); migrateHistory(db); migrateAgentTasks(db);
  db.exec(`INSERT INTO notes(id,text,state,created_at,updated_at,pi_sessions,agent_status)
    VALUES (1,'prior','in_progress','old','old','["prior-session"]','working')`);
  db.close();
  const s=new Store(path); t.after(()=>s.close());
  const snapshot=s.executions(1);
  assert.equal(snapshot.occupied,1n);
  assert.equal(snapshot.tasks[0].pi_session_id,null);
  const id=s.add('another',{assign:true});
  assert.throws(()=>s.reserveDispatch(id,s.get(id).updated_at,'another'),/limit/);
  s.agentAction(1n,'complete','old');
  s.reserveDispatch(id,s.get(id).updated_at,'another');
});

test('v12 dispatches retain ownership without replaying old feedback as a new reply', t=>{
  const path=fixture(t), db=new DatabaseSync(path);
  migrateToEight(db,0); migrateHistory(db); migrateAgentTasks(db); migrateDispatch(db);
  db.exec(`INSERT INTO notes(id,text,state,created_at,updated_at,agent_status,agent_feedback)
    VALUES (1,'prior','in_progress','old','old','working','review');
    INSERT INTO agent_dispatches VALUES(1,'launch','manager','prior','launched','worker')`);
  db.close();
  const s=new Store(path); t.after(()=>s.close());
  const dispatch=()=>s.row('SELECT manager_session,pi_session_id,reply_revision FROM agent_dispatches')!;
  assert.deepEqual({...dispatch()},{manager_session:'manager',pi_session_id:'worker',reply_revision:null});
  const asked=s.agentAction(1n,'needs_input','old','Question?',{manager:'manager'});
  const answered=s.agentAction(1n,'reply',asked.updated_at,'Answer.');
  assert.equal(dispatch().reply_revision,answered.updated_at);
});

test('v13 reviews never acquire shutdown authority from prior Pi sessions', t=>{
  const path=fixture(t), db=new DatabaseSync(path);
  migrateToEight(db,0); migrateHistory(db); migrateAgentTasks(db); migrateDispatch(db); migrateQueue(db);
  db.exec(`INSERT INTO notes(id,text,state,created_at,updated_at,pi_sessions,agent_status)
    VALUES (1,'prior','in_progress','old','old','["worker"]','complete')`);
  db.close();
  const s=new Store(path); t.after(()=>s.close());
  const accepted=s.agentAction(1n,'accept','old');
  assert.equal(accepted.state,'done');
  assert.deepEqual(accepted.pi_sessions,['worker']);
  assert.deepEqual(s.query('SELECT * FROM agent_reviews'),[]);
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

test('interrupted and late launches are fenced across restart and feedback',t=>{
  const path=fixture(t), first=new Store(path);
  const ids=['a','b','c','d'].map(text=>first.add(text,{assign:true}));
  const [a,b,c,d]=ids;
  for(const id of [a,b,c]) first.reserveDispatch(id,first.get(id).updated_at,String(id));
  first.finishDispatch('2','uncertain');
  first.finishDispatch('3','launched');
  first.close();
  const s=new Store(path); t.after(()=>s.close());
  const rev=(id:bigint)=>s.get(id).updated_at;
  const work=(id:bigint,key?:string,session?:string)=>s.agentAction(id,'work',rev(id),undefined,{piSessionId:session,launchId:key});
  assert.deepEqual(s.executions().tasks.map(t=>t.launch_state),['launching','uncertain','launched',null]);
  assert.throws(()=>s.reserveDispatch(a,rev(a),'other'),/already/);
  assert.throws(()=>s.reserveDispatch(d,rev(d),'other'),/limit/);
  assert.throws(()=>work(d),/limit/);
  assert.throws(()=>work(a,'wrong','worker'),/own/);
  assert.throws(()=>work(a,undefined,'worker'),/own/);
  assert.throws(()=>work(a,'1'),/own/);
  assert.equal(work(a,'1','worker').worker_launch_id,'1');
  assert.throws(()=>work(b,'2','worker'),/already/);
  s.finishDispatch('1','failed');
  assert.equal(s.executions().tasks[0].pi_session_id,'worker');
  assert.throws(()=>s.agentAction(a,'release',rev(a),undefined,{launchId:'1'}),/awaiting/);
  s.agentAction(a,'needs_input',rev(a),'Which OS?');
  assert.equal(s.executions().occupied,3n);
  const answered=s.agentAction(a,'reply',rev(a),'Linux');
  assert.equal(answered.worker_launch_id,'1');
  assert.equal(s.executions().tasks[0].agent_feedback,'Linux');
  s.agentAction(a,'complete',rev(a),'Tested on Linux. Preview: open the demo.');
  assert.equal(s.executions().occupied,2n);
  assert.equal(s.get(a).state,'in_progress');
  s.reserveDispatch(d,rev(d),'4');
  assert.equal(s.agentAction(a,'accept',rev(a)).state,'done');
  s.agentAction(b,'release',rev(b),undefined,{launchId:'2'});
  s.reserveDispatch(b,rev(b),'new');
  s.finishDispatch('2','failed');
  assert.throws(()=>work(b,'2','late'),/own/);
  work(b,'new','replacement');
  s.agentAction(b,'requeue',rev(b));
  s.agentAction(c,'unassign',rev(c));
  s.finishDispatch('4','failed');
  assert.equal(s.executions().occupied,0n);
});

test('an incompatible prototype database is refused before any migration',t=>{
  const path=fixture(t), db=new DatabaseSync(path);
  db.exec('PRAGMA user_version=10');
  assert.throws(()=>new Store(path),/Unsupported database version 10/);
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version,10);
  db.close();
});

test('force-finishing a delegated task records a forced done event',t=>{
  const s=new Store(fixture(t)); t.after(()=>s.close());
  for(const status of ['working','needs_input']) {
    const id=s.add(status,{assign:true});
    const owner={launchId:`launch-${id}`,piSessionId:`worker-${id}`};
    const revision=s.get(id).updated_at;
    s.reserveDispatch(id,revision,owner.launchId);
    let note=s.agentAction(id,'work',revision,undefined,owner);
    if(status==='needs_input') note=s.agentAction(id,'needs_input',note.updated_at,'Question?');
    assert.equal(s.agentAction(id,'force_done',note.updated_at,undefined,owner).state,'done');
    assert.deepEqual(s.history(id).map(e=>[e.action,e.completion_kind]),
      [['add',null],['start',null],['done','forced']]);
  }
});

test('ordinary Restore and Undo keep a forced review without reattaching it',t=>{
  const s=new Store(fixture(t)); t.after(()=>s.close());
  const id=s.add('Task',{assign:true}), rev=()=>s.get(id).updated_at;
  const run=(action:string,message?:string)=>s.agentAction(id,action,rev(),message);
  run('work'); run('needs_input','Which OS?'); run('reply','Linux'); run('complete','Passed');
  s.agentAction(id,'force_done',rev(),undefined,{desktop:true});
  assert.throws(()=>run('undo_accept'),NoteError);
  for(const action of ['restore','start','done','restore']) {
    assert.ok(s.transition(id,action));
    const note=s.get(id);
    assert.deepEqual([note.agent_status,note.agent_report,note.agent_feedback],[null,'Passed','Linux']);
    assert.equal(s.executions().occupied,0n);
  }
  const assigned=run('assign');
  assert.equal(assigned.agent_report,null); assert.equal(assigned.agent_feedback,null);
});

test('a stale ordinary Undo cannot restore a later acceptance',t=>{
  const s=new Store(fixture(t)); t.after(()=>s.close());
  const id=s.add('task'), old=s.transition_with_revision(id,'done')!;
  s.transition(id,'restore');
  for(const action of ['assign','work','complete','accept']) s.agentAction(id,action,s.get(id).updated_at);
  assert.equal(s.transition(id,'restore',{expected_states:new Set(['done']),expected_updated_at:old}),false);
  assert.equal(s.get(id).state,'done');
  assert.deepEqual(s.history(id).map(e=>[e.action,e.completion_kind]),
    [['add',null],['done','normal'],['restore',null],['start',null],['done','accepted']]);
});

test('assignment, questions, review and guarded acceptance preserve handoff and origin',t=>{
  const path=fixture(t), s=new Store(path); t.after(()=>s.close());
  const related=s.add('parent');
  const {id}=s.add_note('follow up',{origin:{session:'creator',related}});
  assert.equal(s.get(id).agent_status,null);
  s.select(id,'/project');
  const rev=()=>s.get(id).updated_at;
  s.update_agent(id,{Worktrees:'/tmp/example'},[],{expected_updated_at:rev()});
  const cursor=s.task_events().cursor;
  const run=(action:string,message?:string)=>s.agentAction(id,action,rev(),message);
  const assigned=run('assign');
  assert.equal(assigned.state,'active'); assert.equal(s.selected('/project'),null);
  assert.throws(()=>s.select(id,'/project'),NoteError);
  assert.throws(()=>s.duplicate(id,rev()),NoteError);
  assert.throws(()=>run('complete'),NoteError);
  run('work');
  assert.throws(()=>s.agentAction(id,'complete',assigned.updated_at),/changed/);
  assert.throws(()=>run('needs_input'),NoteError);
  assert.equal(run('needs_input','Question?').agent_report,'Question?');
  assert.equal(run('reply','Yes').agent_feedback,'Yes');
  run('complete','Draft');
  assert.throws(()=>run('changes',' '),NoteError);
  assert.equal(run('changes','Fix tests').state,'active');
  const reader=new Store(path,{readOnly:true}); t.after(()=>reader.close());
  assert.equal(reader.get(id).agent_feedback,'Fix tests');
  assert.equal(reader.get(id).agent_report,null);
  run('work');
  const complete=run('complete','Passed');
  for(const op of ['reset','start','restore','done','rm']) assert.throws(()=>s.transition(id,op,{allow_unchanged:true,pi_session_id:op==='start'?'other':null}),NoteError);
  assert.throws(()=>s.schedule(id,'2099-03-01T12:00:00.000000+00:00'),NoteError);
  assert.throws(()=>s.edit(id,'edited',{expected_updated_at:rev()}),NoteError);
  assert.throws(()=>s.update_agent(id,{Worktrees:'other'},[],{expected_updated_at:rev()}),NoteError);
  assert.deepEqual(reader.get(id),complete);
  assert.equal(complete.state,'in_progress'); assert.equal(complete.agent_event_id,assigned.agent_event_id);
  assert.equal(s.archived_notes().length,0);
  assert.deepEqual(s.field_events(cursor).events,[]);
  assert.deepEqual(s.completion_events(cursor).events,[]);
  assert.deepEqual(s.task_events(cursor).events.map(e=>e.event),['started','started']);
  const first=run('accept');
  assert.equal(first.state,'done'); assert.equal(first.agent_status,null);
  assert.throws(()=>s.agentAction(id,'accept',complete.updated_at),/changed/);
  assert.throws(()=>run('accept'),NoteError);
  assert.equal(s.completion_events(cursor).events.length,1);
  assert.deepEqual(s.task_events(cursor).events.filter(e=>e.event==='completed').map(e=>e.fields),[{Worktrees:'/tmp/example'}]);
  assert.deepEqual(s.field_events(cursor).events.map(e=>e.event),['removed']);
  assert.equal(run('undo_accept').agent_report,'Passed');
  assert.equal(s.get(id).agent_status,'complete');
  run('accept');
  assert.equal(s.completion_events(cursor).events.length,2);
  assert.throws(()=>s.agentAction(id,'undo_accept',first.updated_at),/changed/);
  s.transition(id,'restore');
  const reopened=reader.get(id);
  assert.equal(reopened.state,'active'); assert.equal(reopened.agent_status,null);
  assert.equal(reopened.agent_report,null); assert.equal(reopened.agent_feedback,null);
  assert.equal(reopened.creator_session,'creator'); assert.equal(reopened.related_task_id,related);
  s.transition(id,'done');
  assert.throws(()=>run('undo_accept'),NoteError);
});

test('a pending report keeps its dispatch and slot until every current PR is confirmed merged',t=>{
  const path=fixture(t), first=new Store(path);
  const id=first.add('work',{assign:true});
  const start=first.get(id).updated_at, launchId='run', piSessionId='worker', manager='manager';
  first.reserveDispatch(id,start,launchId,manager);
  const work=first.agentAction(id,'work',start,undefined,{launchId,piSessionId,boundManager:manager});
  const pr='https://github.com/org/repo/pull/353', other='https://forge.example/org/repo/pulls/353';
  const fields=first.update_agent(id,{PRs:[pr,'[fix](https://github.com/ORG/repo/pull/353/)']},[],{expected_updated_at:work.updated_at});
  assert.throws(()=>first.agentAction(id,'complete',fields.updated_at,'wrong manager'),/manager/);
  const waiting=first.agentAction(id,'complete',fields.updated_at,'Ready to preview',{manager});
  assert.equal(waiting.waiting_for_prs,true);
  assert.equal(waiting.worker_launch_id,launchId);
  assert.equal(waiting.agent_status,'working');
  assert.equal(waiting.state,'in_progress');
  assert.equal(waiting.agent_report,null);
  first.close();

  const s=new Store(path); t.after(()=>s.close());
  const snapshot=s.executions();
  assert.equal(snapshot.occupied,1n);
  assert.equal(snapshot.tasks[0].waiting_for_prs,true);
  assert.equal(snapshot.tasks[0].agent_report,null);
  assert.throws(()=>s.agentAction(id,'accept',waiting.updated_at),NoteError);
  const latest=s.update_agent(id,{PR:other},[],{expected_updated_at:waiting.updated_at});
  const publish=(rev:string,...merged:string[])=>s.agentAction(id,'publish_review',rev,undefined,{merged});
  assert.throws(()=>publish(waiting.updated_at,pr),/changed/);
  assert.throws(()=>publish(latest.updated_at,pr),NoteError);
  assert.throws(()=>publish(latest.updated_at,other),NoteError);
  const review=publish(latest.updated_at,pr,other);
  assert.equal(review.agent_status,'complete');
  assert.equal(review.state,'in_progress');
  assert.equal(review.agent_report,'Ready to preview');
  assert.equal(review.review_launch_id,launchId);
  assert.equal(review.worker_launch_id,launchId);
  assert.equal(s.executions().occupied,0n);
  assert.throws(()=>publish(review.updated_at,pr,other),NoteError);
  assert.equal(s.agentAction(id,'accept',review.updated_at,undefined,{launchId,piSessionId}).state,'done');
});

test('unrecognised PR entries cannot bypass the gate alone or alongside known merges',t=>{
  const s=new Store(fixture(t)); t.after(()=>s.close());
  const id=s.add('work',{assign:true}), rev=()=>s.get(id).updated_at;
  s.agentAction(id,'work',rev());
  const merged='https://github.com/org/repo/pull/352', open='https://github.com/org/repo/pull/353';
  for(const entry of [open+'/files',open+'#issuecomment-1','PR: '+open,'* '+open,'#353',merged+' '+open]) {
    s.update_agent(id,{PR:entry},[],{expected_updated_at:rev()});
    const pending=s.agentAction(id,'complete',rev(),'Report');
    assert.equal(pending.waiting_for_prs,true);
    assert.equal(pending.agent_report,null);
    assert.throws(()=>s.agentAction(id,'publish_review',rev(),undefined,{merged:[]}),NoteError);
  }
  s.update_agent(id,{PRs:[merged,open+'/files']},['PR'],{expected_updated_at:rev()});
  assert.throws(()=>s.agentAction(id,'publish_review',rev(),undefined,{merged:[merged]}),NoteError);
  s.update_agent(id,{PRs:[merged,open]},[],{expected_updated_at:rev()});
  assert.equal(s.agentAction(id,'publish_review',rev(),undefined,{merged:[merged,open]}).agent_report,'Report');
});

test('pending reviews never survive a question, requeue or unassignment',t=>{
  const s=new Store(fixture(t)); t.after(()=>s.close());
  const id=s.add('work',{assign:true});
  const run=(action:string,message?:string)=>s.agentAction(id,action,s.get(id).updated_at,message);
  const pr='https://github.com/org/repo/pull/1';
  s.update_agent(id,{PR:pr},[],{expected_updated_at:s.get(id).updated_at});
  run('work');
  for(const action of ['needs_input','requeue','unassign']) {
    assert.equal(run('complete').waiting_for_prs,true);
    if(action==='needs_input') {
      run(action,'Question?'); run('reply','Answer');
    } else {
      run(action);
      if(action==='unassign') run('assign');
      run('work');
    }
    assert.throws(()=>s.agentAction(id,'publish_review',s.get(id).updated_at,undefined,{merged:[pr]}),NoteError);
  }
  s.update_agent(id,{},['PR'],{expected_updated_at:s.get(id).updated_at});
  assert.equal(run('complete','No links').agent_status,'complete');
});

test('unassignment hands off only the current pickup, including from review',t=>{
  const s=new Store(fixture(t)); t.after(()=>s.close());
  const id=s.add('Continue manually',{assign:true});
  const rev=()=>s.get(id).updated_at;
  for(const status of ['needs_input','complete']) {
    s.reserveDispatch(id,rev(),status);
    s.agentAction(id,'work',rev(),undefined,{launchId:status,piSessionId:'worker'});
    s.agentAction(id,status,rev(),'Report');
    const note=s.agentAction(id,'unassign',rev());
    assert.deepEqual({...note.unassigned_worker},{launch:status,session:'worker'});
    assert.equal(note.agent_status,null);
    assert.equal(note.agent_report,null);
    assert.equal(note.worker_launch_id,undefined);
    assert.equal(note.review_launch_id,undefined);
    assert.equal(s.managerCounts().occupied,0);
    s.transition(id,'reset');
    s.transition(id,'start');
    assert.deepEqual(s.get(id).unassigned_worker,note.unassigned_worker);
    if(status==='needs_input') {
      s.transition(id,'done');
      s.transition(id,'restore');
      assert.equal(s.get(id).unassigned_worker,undefined);
    }
    s.agentAction(id,'assign',rev());
  }
  assert.equal(s.agentAction(id,'unassign',rev()).unassigned_worker,undefined);
});

test('requeue, unassignment, pending edits and mixed tag archive rollback',t=>{
  const s=new Store(fixture(t)); t.after(()=>s.close());
  const ordinary=s.add('one',{tag:'tag'}), id=s.add('two',{tag:'tag',assign:true});
  const run=(action:string)=>s.agentAction(id,action,s.get(id).updated_at);
  assert.throws(()=>s.delete_tag('tag',true),NoteError);
  assert.equal(s.get(ordinary).state,'active'); assert.deepEqual(s.tags(),['tag']);
  s.edit(id,'updated',{expected_updated_at:s.get(id).updated_at,autosave:true});
  run('work'); run('complete');
  assert.deepEqual(s.history(id).map(e=>e.action),['add','edit','start']);
  assert.equal(run('requeue').agent_status,'assigned');
  assert.equal(run('unassign').state,'active');
  run('assign'); run('work');
  assert.equal(run('unassign').state,'in_progress');
  assert.equal(s.get(id).agent_status,null);
  assert.equal(s.transition(id,'done'),true);
});
