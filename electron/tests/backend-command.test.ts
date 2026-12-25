import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backendCommand, backendEnvironment, supportsDelegation } from '../src/backend-command.ts';

test('backend overrides must support delegated tasks', () => {
  for (const version of [undefined, '0.41.0', '0.44.0', '0.45.0', '0.46.0', '0.46.99', '0.47', '0.47.0', '0.49.99', '0.50.0', '0.50.99', '0.51.0', '0.54.99', '0.55.0', '0.55.99', '0.56.0', '0.57.99', '0.58.99', '0.59.0', '0.60.99', '0.61.0', '0.64.99']) assert.equal(supportsDelegation(version),false);
  for (const version of ['0.65.0', '0.65.1', '0.100.0', '1.0.0']) assert.equal(supportsDelegation(version),true);
});

test('bundled backend uses supported trusted Node without injection or another fallback', () => {
  const root = mkdtempSync(join(tmpdir(),'pinote-node-command-'));
  try {
    const bundle=join(root,'bridge.mjs'); writeFileSync(bundle,'');
    assert.deepEqual(backendCommand(bundle,{PINOTE_NODE:process.execPath,NODE_OPTIONS:'--require=/missing'}),{executable:process.execPath,args:[bundle]});
    assert.throws(()=>backendCommand(bundle,{PATH:'.:relative',PINOTE_NODE:'node'}),/Install Node/);
    assert.throws(()=>backendCommand(bundle,{PINOTE_NODE:join(root,'missing')}),/Install Node/);
    const old=join(root,'old-node'); writeFileSync(old,'#!/bin/sh\necho v22.18.0\n',{mode:0o700});
    assert.throws(()=>backendCommand(bundle,{PINOTE_NODE:old}),/22.19/);
    assert.throws(()=>backendCommand(bundle,{PINOTE_BRIDGE_COMMAND:'relative'}),/Install Pinote/);
    assert.deepEqual(backendCommand(bundle,{PINOTE_BRIDGE_COMMAND:old}),{executable:old,args:[]});
    // An earlier desktop launcher's override no longer selects a backend.
    assert.deepEqual(backendCommand(bundle,{PINOTE_NODE:process.execPath,PINOTE_ELECTRON_BACKEND:old}),{executable:process.execPath,args:[bundle]});
    assert.deepEqual(backendEnvironment({PATH:'/usr/bin',NODE_OPTIONS:'bad',NODE_PATH:'bad',ELECTRON_RUN_AS_NODE:'1'}),{PATH:'/usr/bin'});
  } finally { rmSync(root,{recursive:true,force:true}); }
});
