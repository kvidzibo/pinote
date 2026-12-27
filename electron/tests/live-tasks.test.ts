import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  assert.deepEqual(plugin.take(token), { body: reply.text, images: [] });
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

test('an overlapping retry of a live start neither imports nor launches a second time', async t => {
  const root = mkdtempSync(join(tmpdir(), 'live-overlap-'));
  mkdirSync(join(root, 'electron'));
  const store = await LiveStore.open(join(root, 'notes.db'));
  const task = { id: 45, text: 'Task', tag: 'Project', state: 'in_progress', updated_at: 'a' };
  const calls: string[] = [];
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const grant = new LiveTasks(store, randomUUID(), async op => {
    calls.push(op);
    if (op === 'snapshot') return { result: { notes: [task], tags: [{ name: task.tag, folder: root, available: true }] } };
    if (op === 'phone_transfer') { await held; return { result: { report: { added: [{ id: task.id }] } } }; }
    return { result: { changed: true } };
  });
  t.after(() => { grant.close(); rmSync(root, { recursive: true, force: true }); });
  const request = { run: randomUUID(), after: 0, start: { id: 77, text: task.text, tag: task.tag } };
  const first = grant.handle(request);
  const retry = grant.handle(request);
  release();
  assert.equal((await retry).ok, false);
  assert.equal((await first).ok, true);
  assert.deepEqual(calls.filter(op => op !== 'snapshot'), ['phone_transfer', 'kitty']);
});

test('live replies negotiate referenced images and queue the whole reply once', async t => {
  const root = mkdtempSync(join(tmpdir(), 'live-images-'));
  mkdirSync(join(root, 'electron'));
  const path = join(root, 'notes.db');
  const store = await LiveStore.open(path);
  const plugin = await LiveStore.open(path);
  const key = randomUUID(), run = randomUUID(), peer = createHash('sha256').update(key).digest('hex');
  const grant = new LiveTasks(store, key, async op => {
    assert.equal(op, 'completions', 'a reply never calls a task-writing backend operation');
    return { result: [] };
  });
  t.after(() => { grant.close(); plugin.close(); rmSync(root, { recursive: true, force: true }); });
  const token = store.reserve(peer, run, 'signature', 45, 'a', 'Original task');
  plugin.claim(token, 45, 'a', 'pi-session');
  const attachment = (bytes: Buffer) => {
    const hash = createHash('sha256').update(bytes).digest('hex');
    return { hash, data: bytes.toString('base64'), ref: `![image](pinote:sha256-${hash})` };
  };
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64');
  const image = attachment(png);
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const second = attachment(gif);
  const reply = { id: randomUUID(), text: `${image.ref}\n${second.ref}\n${image.ref}` };
  const offer = { [image.hash]: null, [second.hash]: null };
  const send = (images: unknown, value = reply) => grant.handle({ run, after: 0, reply: value, images });
  const missing = { ok: true, missing: [image.hash, second.hash] };
  assert.deepEqual(await send(offer), missing);
  // Malformed or partial deliveries must not queue anything or populate the cache.
  assert.deepEqual(await send({ ...offer, [image.hash]: image.data }), { ok: true, missing: [second.hash] });
  assert.equal((await send({ ...offer, [image.hash]: 'AAAA!' })).ok, false);
  assert.equal((await send({ ...offer, [image.hash]: second.data })).ok, false);
  assert.equal((await send({ ...offer, ['0'.repeat(64)]: null })).ok, false);
  assert.equal((await send([])).ok, false);
  assert.equal((await grant.handle({ run, after: 0, images: offer })).ok, false);
  assert.equal((await grant.handle({ run: randomUUID(), after: 0, reply, images: offer })).ok, false);
  const wide = Buffer.from(png);
  wide.writeUInt32BE(4097, 16);
  for (const bad of [wide, Buffer.from('<svg/>'), Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024)])]) {
    const file = attachment(bad);
    assert.equal((await send({ [file.hash]: file.data }, { ...reply, text: file.ref })).ok, false);
  }
  assert.deepEqual(await send(offer), missing);
  assert.equal(plugin.page(peer, run, 0)!.queued, false);
  assert.equal(plugin.take(token), undefined);

  const data = { [image.hash]: image.data, [second.hash]: second.data };
  const accepted = await Promise.all([send(data), send(data)]);
  assert.ok(accepted.every(r => r.ok && !r.missing));
  const taken = plugin.take(token)!;
  assert.equal(taken.body, reply.text);
  assert.deepEqual(taken.images.map(i => [i.mime, Buffer.from(i.bytes)]), [['image/png', png], ['image/gif', gif]]);
  assert.equal((await send(offer)).ok, true, 'retry after Pi took the reply');
  assert.equal((await send(offer, { ...reply, text: image.ref })).ok, false, 'same ID cannot change text');
  assert.equal(plugin.take(token), undefined);
  assert.equal((await send(offer, { ...reply, id: randomUUID() })).ok, true, 'same run reuses bytes without sending them');
  assert.equal(plugin.take(token)?.images.length, 2);

  const otherRun = randomUUID();
  const otherToken = store.reserve(peer, otherRun, 'signature', 46, 'a', 'Another task');
  plugin.claim(otherToken, 46, 'a', 'pi-session');
  assert.deepEqual(await grant.handle({ run: otherRun, after: 0, reply, images: offer }), missing, 'bytes are private to the run');
  const large = attachment(Buffer.concat([png, Buffer.alloc(3 * 1024 * 1024)]));
  const alsoLarge = attachment(Buffer.concat([gif, Buffer.alloc(3 * 1024 * 1024)]));
  const combined = { id: randomUUID(), text: `${large.ref}\n${alsoLarge.ref}` };
  const tooLarge = { ok: false, error: 'Reply images must total at most 6 MiB.' };
  assert.deepEqual(await send({ [large.hash]: large.data, [alsoLarge.hash]: alsoLarge.data }, combined), tooLarge);
  assert.equal((await send({ [large.hash]: large.data }, { id: randomUUID(), text: large.ref })).ok, true);
  assert.ok(plugin.take(token));
  assert.deepEqual(await send({ [large.hash]: null, [alsoLarge.hash]: alsoLarge.data }, combined), tooLarge, 'cached images count toward the limit');
  assert.equal(plugin.take(token), undefined);
  // A session claimed by the old extension has no image capability.
  const legacyRun = randomUUID();
  const legacyToken = store.reserve(peer, legacyRun, 'signature', 47, 'a', 'Legacy task');
  const db = new DatabaseSync(join(root, 'electron', 'live.db'));
  t.after(() => db.close());
  db.prepare("UPDATE runs SET status='working' WHERE token=?").run(legacyToken);
  assert.match(String((await grant.handle({ run: legacyRun, after: 0, reply, images: offer }) as { error: string }).error), /Update .* Pi extension/);
  assert.equal(plugin.take(legacyToken), undefined);

  plugin.end(token);
  assert.ok((await send(offer)).ok, 'a delivered reply ID survives close and cache removal');
  assert.equal((await send(offer, { ...reply, id: randomUUID() })).ok, false);
  assert.deepEqual(db.prepare('SELECT hash FROM reply_images WHERE token=?').all(token), []);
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
