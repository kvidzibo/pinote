import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/store.ts';

test('phone batches import independent copies atomically and only once',t=>{
  const dir=mkdtempSync(join(tmpdir(),'pinote-phone-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=new Store(join(dir,'notes.db')); t.after(()=>store.close());
  const original=store.add('local',{tag:'Work'});
  const batch='5f0c2c0e-8f0e-4a43-9d0b-0d0c4b8d2f11';
  const task={id:1,text:'first',state:'done' as const,tag:'Garden'};
  assert.throws(()=>store.phone_transfer({batch,tasks:[task,{...task,id:2,text:'  '}]}));
  assert.deepEqual(store.tags(),['Work']);
  const request={batch,tasks:[task,{...task,id:2,tag:'work',text:'second',state:'in_progress' as const}]};
  const {report}=store.phone_transfer(request);
  assert.deepEqual(report,{tags:['Garden'],added:[{id:2n,text:'first'},{id:3n,text:'second'}]});
  assert.equal(store.get(original).text,'local');
  assert.equal(store.get(2n).state,'done');
  assert.deepEqual(store.history(2n).map(e=>[e.action,e.completion_kind]),[['add',null],['done','normal']]);
  assert.equal(store.get(3n).tag,'Work');
  assert.equal(store.get(3n).state,'in_progress');
  assert.equal(store.phone_transfer(request).report,null);
  assert.equal(store.add('next'),4n);
});

test('a phone image offer requests only missing bytes and a bad hash rolls back the batch',t=>{
  const dir=mkdtempSync(join(tmpdir(),'pinote-phone-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=new Store(join(dir,'notes.db')); t.after(()=>store.close());
  const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const hash=createHash('sha256').update(Buffer.from(data,'base64')).digest('hex');
  const request={batch:'5f0c2c0e-8f0e-4a43-9d0b-0d0c4b8d2f11',
    tasks:[{id:1,text:'![image](pinote:sha256-'+hash+')',state:'open' as const,tag:null}],images:{[hash]:null}};
  assert.deepEqual(store.phone_transfer(request),{report:null,missing:[hash]});
  assert.throws(()=>store.phone_transfer({...request,images:{[hash]:data.slice(0,-4)+'AAAA'}}),/Damaged phone image/);
  assert.equal(store.stats().images.count,0);
  assert.equal(store.phone_transfer({...request,images:{[hash]:data}}).report?.added[0].id,1n);
  assert.equal(store.phone_transfer({...request,batch:'5f0c2c0e-8f0e-4a43-9d0b-0d0c4b8d2f12'}).report?.added[0].id,2n);
  assert.equal(store.stats().images.count,1);
});
