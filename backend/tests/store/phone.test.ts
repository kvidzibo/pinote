import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, phoneCopy, type PhoneTask } from '../../src/store.ts';

function fixture(t:any) {
  const dir=mkdtempSync(join(tmpdir(),'pinote-phone-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=new Store(join(dir,'notes.db')); t.after(()=>store.close());
  const first=store.phone_sync({link:null,last:0,tasks:[]});
  assert.deepEqual(first.report,null); assert.equal(first.reply.reset,true);
  const link=first.reply.link as string; let last=0;
  /** A sync whose reply the phone received, unless `lost`. */
  const sync=(tasks:PhoneTask[]=[],lost=false)=>{ const result=store.phone_sync({link,last,tasks}) as {reply:any;report:any}; if(!lost) last=Number(result.reply.seq); return result; };
  return {store,sync,link};
}
const task=(id:number,pc:number|null,text:string,state:PhoneTask['state']='open',tag:string|null=null):PhoneTask=>({id,pc,text,tag,state});

test('first sync sends the active notes and takes the phone\'s tasks with their states and tags',t=>{
  const {store:s,sync}=fixture(t);
  const active=s.add('active',{tag:'Work'}), started=s.add('started'); s.transition(started,'start');
  const {reply,report}=sync([task(1,null,' from phone\r\n','done','Garden'),task(2,null,'gone','deleted'),task(3,null,'')]);
  assert.deepEqual(reply.tasks,[{pc:active,text:'active',tag:'Work',state:'open'},{pc:3n,text:'from phone',tag:'Garden',state:'done'}]);
  assert.deepEqual(reply.ids,[[1,3n]]); assert.deepEqual(reply.refused,[3]); assert.deepEqual(reply.tags,['Garden','Work']);
  assert.deepEqual([s.get(3n).state,s.get(3n).tag,s.history(3n).map(r=>r.action)],['done','Garden',['add','done']]);
  assert.deepEqual(report,{tags:['Garden'],conflicts:[],added:[{id:3n,text:'from phone'}],sent:[{id:active,text:'active'}],changes:[],removed:[],refused:[{text:'',error:'Note text cannot be empty.'}]});
  // Confirmed, nothing is sent again; a started note still does not reach the phone.
  assert.deepEqual(sync().reply.tasks,[]);
  // Another phone starts over.
  assert.equal(s.phone_sync({link:'other',last:0,tasks:[]}).reply.reset,true);
});

test('a value changed on one side is taken, on both the computer\'s stays and the phone\'s text becomes a copy',t=>{
  const {store:s,sync}=fixture(t);
  const [a,b,c,d]=['a','b','# c','d'].map(text=>s.add(text)); sync();
  const edit=(id:bigint,text:string)=>s.edit(id,text,{expected_updated_at:s.get(id).updated_at});
  edit(b,'b computer'); edit(c,'# c computer'); s.transition(d,'start');
  const {reply,report}=sync([task(1,Number(a),'a phone','in_progress','New'),task(3,Number(c),'# c phone'),task(4,Number(d),'d','done')]);
  assert.deepEqual([s.get(a).text,s.get(a).tag,s.get(a).state],['a phone','New','in_progress']);
  assert.deepEqual([s.get(c).text,s.get(d).state,s.get(5n).text,phoneCopy('plain')],['# c computer','in_progress','# [phone] c phone','[phone] plain']);
  assert.deepEqual(reply.tasks,[{pc:b,text:'b computer',tag:null,state:'open'},{pc:c,text:'# c computer',tag:null,state:'open'},{pc:d,text:'d',tag:null,state:'in_progress'},{pc:5n,text:'# [phone] c phone',tag:null,state:'open'}]);
  assert.deepEqual(report.conflicts,[{id:c,text:'# c computer',copy:5n,copyText:'# [phone] c phone'}]); assert.deepEqual(report.tags,['New']); assert.deepEqual(report.sent,[]);
  assert.deepEqual(report.changes.map((x:any)=>[x.id,x.what,x.by,x.state]),[[a,'text','phone','in_progress'],[a,'tag','phone','in_progress'],[a,'state','phone','in_progress'],[d,'state','computer','in_progress'],[b,'text','computer','open']]);
});

test('deletions pass both ways, and a reply that was lost is sent again without the request being applied twice',t=>{
  const {store:s,sync}=fixture(t);
  const [a,b,c]=['a','b','c'].map(text=>s.add(text)); sync();
  s.transition(b,'rm');
  const lost=sync([task(1,Number(a),'','deleted'),task(9,null,'new')],true);
  assert.equal(s.get(a).state,'removed'); assert.deepEqual(lost.report.removed.map((x:any)=>x.id),[a]);
  assert.deepEqual(lost.reply.tasks,[{pc:b,state:'deleted'}]); assert.deepEqual(lost.reply.ids,[[9,4n]]);
  // The phone repeats the request, having edited a task meanwhile: without the lost reply it cannot have seen c's new text.
  s.edit(c,'c computer',{expected_updated_at:s.get(c).updated_at}); sync([],true);
  const again=sync([task(1,Number(a),'','deleted'),task(9,null,'new'),task(3,Number(c),'c phone')]);
  assert.deepEqual(again.reply.ids,[[9,4n]]); assert.equal(s.notes({all_states:true}).length,5); assert.equal(s.get(5n).text,'[phone] c phone');
  assert.deepEqual(again.reply.tasks.map((x:any)=>x.pc),[b,c,5n]);
  // Restored here, the task returns to the phone.
  s.transition(a,'restore'); assert.deepEqual(sync().reply.tasks,[{pc:a,text:'a',tag:null,state:'open'}]);
});

test('a repeated conflict is copied once, and what only the phone changed is taken although a reply was lost',t=>{
  const {store:s,sync,link}=fixture(t);
  const [a,b,c,d]=['a','b','c','d'].map(text=>s.add(text)); sync();
  const edit=(id:bigint,text:string)=>s.edit(id,text,{expected_updated_at:s.get(id).updated_at});
  edit(a,'a computer'); edit(b,'b computer'); s.set_tag(c,'Desk',{expected_updated_at:s.get(c).updated_at}); s.transition(d,'rm');
  // The phone never sees the reply that tells it of these changes, and sends its own twice.
  sync([],true);
  const tasks=[task(1,Number(a),'a phone'),task(2,Number(b),'b','done','Errands'),task(3,Number(c),'c','open','Phone only'),task(4,Number(d),'d phone'),task(5,Number(c)+10,'unknown')];
  const lost=sync(tasks,true), again=sync(tasks);
  assert.deepEqual(s.notes({all_states:true}).map(n=>[n.text,n.state,n.tag]),[['a computer','active',null],['b computer','done','Errands'],['c','active','Desk'],['d phone','removed',null],['[phone] a phone','active',null]]);
  assert.deepEqual(s.tags(),['Desk','Errands','Phone only']); assert.deepEqual(lost.report.tags,['Errands','Phone only']);
  assert.deepEqual(lost.report.changes.map((x:any)=>[x.id,x.what,x.by,x.state]),[[b,'text','computer','done'],[b,'tag','phone','done'],[b,'state','phone','done'],[d,'text','phone','deleted'],[d,'state','computer','deleted']]);
  assert.deepEqual(again.report,{tags:[],conflicts:[],added:[],sent:[],changes:[],removed:[],refused:[]}); assert.deepEqual(again.reply.tasks,lost.reply.tasks);
  // A task that cannot be saved changes nothing, its state included, and gets the computer's text back.
  const refused=sync([task(2,Number(b),' ','open')]);
  assert.deepEqual([s.get(b).state,refused.reply.refused,refused.reply.tasks],['done',[2],[{pc:b,text:'b computer',tag:'Errands',state:'done'}]]);
  // A database older than the phone's last sync starts over.
  assert.equal(s.phone_sync({link,last:99,tasks:[]}).reply.reset,true);
});

test('the phone is told nothing of a task it never received, and a deletion confirms no text',t=>{
  const {store:s,sync}=fixture(t);
  const a=s.add('a',{tag:'Old'}); sync();
  // Never delivered, then removed: there is nothing to delete on the phone. Left open in another state, it arrives whole.
  const [b,c]=['b','c'].map(text=>s.add(text)); sync([],true);
  s.transition(b,'rm'); s.transition(c,'start');
  assert.deepEqual(sync().reply.tasks,[{pc:c,text:'c',tag:null,state:'in_progress'}]);
  // Edited, retagged and removed here: the phone hears only of the removal, so restoring it there brings the new text and tag.
  s.edit(a,'a new',{expected_updated_at:s.get(a).updated_at}); s.rename_tag('Old','New'); s.transition(a,'rm');
  assert.deepEqual(sync().reply.tasks,[{pc:a,state:'deleted'}]);
  const restored=sync([task(1,Number(a),'a','open','Old')]);
  assert.deepEqual([s.get(a).state,s.get(a).text,restored.reply.tasks],['active','a new',[{pc:a,text:'a new',tag:'New',state:'open'}]]);
  // Scheduled here, the task is open to the phone; completed there, it completes as an open task does.
  s.schedule(c,'2999-01-01T00:00:00.000000+00:00'); assert.deepEqual(sync().reply.tasks,[{pc:c,text:'c',tag:null,state:'open'}]);
  const cursor=s.completion_events().cursor; sync([task(3,Number(c),'c','done')]);
  assert.deepEqual([s.get(c).state,s.get(c).remind_at,s.completion_events(cursor).events.map(e=>e.task_id)],['done',null,[c]]);
  // So it does when the phone restored and completed it between two syncs.
  sync([task(3,Number(c),'c','deleted')]); const before=s.completion_events().cursor; sync([task(3,Number(c),'c','done')]);
  assert.deepEqual([s.get(c).state,s.completion_events(before).events.map(e=>e.task_id)],['done',[c]]);
  // The copy of a conflicting text keeps the phone's tag, saved again if it was renamed away here.
  s.edit(a,'a newer',{expected_updated_at:s.get(a).updated_at});
  const conflict=sync([task(1,Number(a),'a phone','open','Old')]);
  assert.deepEqual([s.get(conflict.report.conflicts[0].copy).tag,s.tags(),conflict.report.tags],['Old',['New','Old'],['Old']]);
});

test('a reply too large for one answer is sent in parts',t=>{
  const {store:s,sync}=fixture(t), text='x'.repeat(32768);
  const notes=Array.from({length:1100},()=>s.add(text));
  // What waits is neither reported as sent nor lost: a task of the phone saved in another spelling is still corrected.
  const first=sync([task(1,null,' New ','open')]), rest=sync(), all=[...first.reply.tasks,...rest.reply.tasks];
  assert.deepEqual([first.reply.more,Buffer.byteLength(JSON.stringify(first.reply.tasks,(_,v)=>typeof v==='bigint'?Number(v):v))<=32*1024*1024,first.report.sent.length<1100,rest.reply.more,first.report.sent.length+rest.report.sent.length,rest.report.changes,all.length,all.filter(t=>t.text==='New').length,sync().reply.tasks],
    [true,true,true,undefined,1100,[],1101,1,[]]);
  // So is one that waits behind changes made here.
  for(const id of notes.slice(0,1030)) s.edit(id,'y'.repeat(32768),{expected_updated_at:s.get(id).updated_at});
  const mapped=sync([task(2,null,' Later ','open')]), later=sync();
  assert.deepEqual([mapped.reply.more,mapped.reply.tasks.some((t:any)=>t.text==='Later'),later.reply.tasks.filter((t:any)=>t.text==='Later').length],[true,false,1]);
});
