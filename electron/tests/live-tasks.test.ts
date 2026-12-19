import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LiveStore } from '../../pi/extension/live-store.ts';
import { LiveTasks } from '../src/live-tasks.ts';
import { idleTimer, parsePhoneRequest } from '../src/phone-link.ts';

test('live operations cannot be smuggled through a copy or addressed to another pairing', async t => {
  const root = mkdtempSync(join(tmpdir(), 'live-tasks-'));
  mkdirSync(join(root, 'electron'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'notes.db'), key = randomUUID(), run = randomUUID(), peer = createHash('sha256').update(key).digest('hex');
  const store = await LiveStore.open(path);
  const plugin = await LiveStore.open(path);
  t.after(() => plugin.close());
  const task = { id: 45, text: '# Test', tag: 'Project', state: 'in_progress', updated_at: 'a' };
  const calls: string[] = [];
  let token = '';
  const grant = new LiveTasks(store, key, async (op, params) => {
    calls.push(op);
    if (op === 'snapshot') return { result: { notes: [task], tags: [{ name: task.tag, folder: root, available: true }] } };
    if (op === 'phone_transfer') {
      assert.deepEqual(params, { batch: run, tasks: [{ id: 77, text: task.text, tag: task.tag, state: 'in_progress' }] });
      return { result: { report: { added: [{ id: task.id }] } } };
    }
    token = (params as { live: string }).live;
    assert.deepEqual(params, { id: task.id, revision: 'a', directory: root, handoff: true, command: ['pi'], live: token });
    return { result: { changed: true } };
  });
  const start = { id: 77, text: task.text + '\n', tag: task.tag };
  const req = { run, after: 0, start };
  assert.equal(typeof parsePhoneRequest({ v: 2, ts: 10, op: 'transfer', live: req }, 10), 'string');
  assert.deepEqual(parsePhoneRequest({ v: 2, ts: 10, op: 'live', ...req }, 10), { live: req });
  for (const invalid of [{ ...req, directory: root }, { ...req, start: { ...start, command: 'other' } },
    { ...req, reply: { id: randomUUID(), text: 'Hi' } }, { ...req, start: { ...start, text: '\u001b[31m' } }])
    assert.equal((await grant.handle(invalid)).ok, false);
  assert.deepEqual(calls, []);
  assert.equal((await grant.handle({ ...req, start: { ...start, tag: 'unknown' } })).ok, false);
  assert.deepEqual(calls, ['snapshot']);
  const first = await grant.handle(req);
  assert.equal(first.ok, true);
  assert.deepEqual(await grant.handle(req), first, 'lost receipt does not import or launch twice');
  assert.equal((await grant.handle({ ...req, start: { ...start, text: 'Changed' } })).ok, false);
  assert.equal(calls.filter(x => x === 'kitty').length, 1);
  assert.equal(plugin.claim(token, 45, 'wrong', 'pi-session'), undefined);
  assert.equal(plugin.claim(token, 45, 'a', 'pi-session'), task.text);
  assert.equal(plugin.claim(token, 45, 'a', 'other-session'), undefined);
  assert.equal(plugin.page('another pairing', run, 0), undefined);
  const reply = { id: randomUUID(), text: 'Go ahead' };
  plugin.startTurn(token);
  const stop = plugin.page(peer, run, 0)!.turn!;
  assert.equal(plugin.requestStop('another pairing', run, stop), false);
  for (const invalid of [{ ...req, stop }, { run, after: 0, stop, reply }, { run, after: 0, stop: true }])
    assert.equal((await grant.handle(invalid)).ok, false);
  assert.equal(plugin.takeStop(token), false);
  assert.equal((await grant.handle({ run, after: 0, stop })).ok, true);
  plugin.finishTurn(token);
  plugin.startTurn(token);
  assert.equal((await grant.handle({ run, after: 0, stop })).ok, false, 'late stop cannot interrupt the next turn');
  assert.equal(plugin.takeStop(token), false);
  const send = () => grant.handle({ run, after: 0, reply });
  assert.equal((await send()).ok, true);
  assert.equal((await send()).ok, true);
  assert.equal(plugin.take(token), reply.text);
  assert.equal((await send()).ok, true);
  assert.equal(plugin.take(token), undefined);
  assert.equal((await grant.handle({ run, after: 0, reply: { ...reply, text: 'other' } })).ok, false);
  for (let i = 0; i < 40; i++) plugin.append(token, 'pi', String(i));
  const page = plugin.page(peer, run, 0)!;
  assert.ok(page.more);
  assert.equal(page.events.length, 32);
  assert.equal(plugin.page(peer, run, Number(page.events.at(-1)!.seq))!.events.length, 8);
  assert.equal(plugin.enqueue(peer, run, randomUUID(), 'stop before delivery'), undefined);
  assert.equal(page.turn, undefined, 'no stop target while catching up on history');
  assert.ok(plugin.requestStop(peer, run, plugin.page(peer, run, Number(page.events.at(-1)!.seq))!.turn!));
  grant.close();
  assert.equal(plugin.takeStop(token), false);
  assert.equal(plugin.take(token), undefined);
  assert.equal(plugin.beat(token, 'idle', ''), false);
  assert.equal(plugin.page(peer, run, 0)?.status, 'closed');
});

test('only the last closed page checks whether the imported desktop task is done', async t => {
  const root = mkdtempSync(join(tmpdir(), 'live-completion-'));
  mkdirSync(join(root, 'electron'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = await LiveStore.open(join(root, 'notes.db'));
  const key = randomUUID(), peer = createHash('sha256').update(key).digest('hex'), run = randomUUID();
  const token = store.reserve(peer, run, 'signature', 45, 'a', 'Task');
  store.claim(token, 45, 'a', 'session');
  let completed: number[] | undefined, checks = 0;
  const grant = new LiveTasks(store, key, async (op, params) => {
    assert.equal(op, 'completions');
    assert.deepEqual(params, { ids: [45] });
    checks++;
    return { result: completed };
  });
  t.after(() => grant.close());
  for (let i = 0; i < 33; i++) store.append(token, 'pi', String(i));
  const after = Number(store.page(peer, run, 0)!.events.at(-1)!.seq);
  assert.equal((await grant.handle({ run, after })).ok, true);
  store.end(token);
  assert.equal((await grant.handle({ run, after: 0 })).ok, true);
  assert.equal(checks, 0);
  assert.equal((await grant.handle({ run, after })).ok, false, 'retry a failed check before ending phone polling');
  const last = store.page(peer, run, after)!;
  completed = [];
  assert.deepEqual(await grant.handle({ run, after }), { ok: true, live: { ...last, taskDone: false } });
  completed = [45];
  assert.deepEqual(await grant.handle({ run, after }), { ok: true, live: { ...last, taskDone: true } });
});

test('live permission holds the port open; the normal idle limit resumes when revoked', () => {
  let now = 0, expired = false, allowed = true;
  const timer = idleTimer(1000, () => { expired = true; }, () => now, () => allowed);
  now = 3000;
  assert.equal(timer.over(), false);
  allowed = false;
  assert.equal(timer.over(), false);
  now = 4001;
  assert.equal(timer.over(), true);
  assert.ok(expired);
});
