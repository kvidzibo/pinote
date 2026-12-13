import { test } from 'node:test';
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
  assert.equal(store.get(3n).tag,'Work');
  assert.equal(store.get(3n).state,'in_progress');
  assert.equal(store.phone_transfer(request).report,null);
  assert.equal(store.add('next'),4n);
});
