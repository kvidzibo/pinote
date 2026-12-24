import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backendCommand, backendEnvironment, supportsActionProjects } from '../src/backend-command.ts';

test('backend overrides must support committed Start revisions and project checks', () => {
  for (const version of [undefined, '0.41.0', '0.44.0', '0.44.99', '0.45']) assert.equal(supportsActionProjects(version),false);
  for (const version of ['0.45.0', '0.45.1', '0.100.0', '1.0.0']) assert.equal(supportsActionProjects(version),true);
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
