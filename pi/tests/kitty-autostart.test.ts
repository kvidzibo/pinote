import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { kittySession } from './kitty-session.ts';

test('Kitty autostart settings distinguish title and text endings, and invalid settings draft', async (t) => {
  const { cli, open, temp, clients } = kittySession(t);
  const request = (text: string) => {
    const task = cli('agent', 'add', '--text=' + text);
    cli('agent', 'start', String(task.id), '--expected-updated-at', task.updated_at);
    return { task_id: task.id, updated_at: cli('agent', 'get', String(task.id)).updated_at, prompt: 'is task clear?' };
  };
  const ask = request('# How hard would it be\n- to start at once?\n');
  const current = request('Kitty launch target');
  const configure = (value: object) => writeFileSync(join(temp, 'agent', 'pi-note.json'), JSON.stringify(value));
  configure({ autostartPrompt: 'Check scope\nthen wait' });
  assert.deepEqual((await open({ ...ask, prompt: '' })).sent, ['Check scope\nthen wait after pinote-startup-task'], 'An empty draft does not disable autostart');
  for (const [config, questionSent, otherSent] of [[{ autostartPrompt: '' }, false, false], [{ autostartPrompt: '\x1b' }, false, false],
    [{ autostart: 'never' }, false, false], [{ autostart: 'always' }, true, true],
    [{ autostartSuffix: 'at once?' }, true, false], [{ autostartSuffix: '!' }, false, false], [{ autostart: 'sometimes' }, false, false],
    [{ autostart: 'title-ends-with' }, false, false], [{ autostart: 'title-ends-with', autostartSuffix: 'would it be' }, true, false],
    [{ autostart: 'text-ends-with', autostartSuffix: 'would it be' }, false, false],
    [{ autostart: 'title-or-text-ends-with', autostartSuffix: 'would it be' }, true, false], [{ autostart: 'title-or-text-ends-with' }, true, false]] as const) {
    configure(config);
    const again = await open(ask), plain = await open({ ...current, prompt: 'go' });
    assert.equal(again.sent.length, +questionSent, JSON.stringify(config));
    assert.deepEqual(again.editor.writes, questionSent ? [] : ['is task clear?'], JSON.stringify(config));
    assert.equal(plain.sent.length, +otherSent, JSON.stringify(config));
  }
  assert.ok(!JSON.stringify(clients.map(client => client.entries)).includes('is task clear?'));
});
