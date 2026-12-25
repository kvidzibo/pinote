import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { MAX_PHONE_PENDING, MAX_PHONE_REQUEST, PHONE_CLOCK_SKEW_MS, lanAddresses, newPhoneKey, pairingUri, seal, startPhoneLink, unseal, validPhoneConfig } from '../src/phone-link.ts';
import type { PhoneRequest } from '../src/phone-link.ts';

test('phone link answers only frames sealed with the pairing key', async () => {
  const key = randomBytes(32), now = 1_800_000_000_000, seen: PhoneRequest[] = [], taken: number[] = [];
  // A request whose time cannot be saved is not handled: it could be replayed after a restart.
  const link = await startPhoneLink({ port: 0, key: () => key, now: () => now, latest: now - 5, onTaken: async ts => { if (ts === now - 4) throw new Error('disk'); taken.push(ts); }, handle: async request => { seen.push(request); return { ok: true, tasks: (request.tasks as unknown[] | undefined)?.length ?? 0 }; } });
  const post = (body: Uint8Array, path = '/v1', method = 'POST') => fetch(`http://127.0.0.1:${link.port}${path}`, { method, ...(method === 'POST' ? { body: body as BodyInit } : {}) });
  const call = async (payload: unknown, with_ = key) => {
    const frame = seal(with_, payload), response = await post(frame), bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, bytes, reply: unseal(with_, bytes, frame.subarray(0, 12))?.payload, frame };
  };
  try {
    const params = { batch: '5f0c2c0e-8f0e-4a43-9d0b-0d0c4b8d2f11', tasks: [{ id: 1, text: '# From the phone ☘', tag: null, state: 'open' }] }, note = { v: 2, ts: now, op: 'transfer', ...params };
    assert.deepEqual([((await call({ ...note, ts: now - 5 })).reply as { ok: boolean }).ok, ((await call({ ...note, ts: now - 4 })).reply as { ok: boolean }).ok, seen], [false, false, []]);
    const added = await call(note);
    assert.deepEqual(taken, [now]);
    assert.deepEqual([added.status, added.reply], [200, { ok: true, tasks: 1 }]);
    assert.deepEqual(seen, [params]);
    // A reply opens only as the answer to its own request, and never as a request.
    assert.equal(unseal(key, added.bytes, randomBytes(12)), undefined);
    assert.equal(unseal(key, added.bytes), undefined);
    assert.equal((await post(added.bytes)).status, 404);
    // The request itself is handled once: sent again as captured, or overtaken by a newer one, it is refused.
    const replayed = Buffer.from(await (await post(added.frame)).arrayBuffer());
    assert.equal((unseal(key, replayed, added.frame.subarray(0, 12))?.payload as { ok: boolean }).ok, false);
    assert.equal(((await call({ ...note, ts: now - 1 })).reply as { ok: boolean }).ok, false);

    // Without the key, or outside the one endpoint, the port says nothing and the handler never runs.
    const tampered = Buffer.from(seal(key, note)); tampered[20] ^= 1;
    const refused = [post(seal(randomBytes(32), note)), post(seal(key, note), '/v2'), post(new Uint8Array(), '/v1', 'GET'), post(Buffer.from('{"op":"sync"}')), post(tampered)];
    for (const response of await Promise.all(refused)) assert.deepEqual([response.status, (await response.arrayBuffer()).byteLength], [404, 0]);
    // A correctly sealed request over the size limit is cut off or refused, never handled.
    const large = seal(key, { ...note, link: 'x'.repeat(MAX_PHONE_REQUEST) });
    assert.equal(await post(large).then(response => response.status, () => 404), 404);
    assert.equal(seen.length, 1);

    // Authenticated but unusable requests are answered, sealed, without reaching the handler.
    for (const payload of [{ ...note, ts: now - PHONE_CLOCK_SKEW_MS - 1 }, { ...note, ts: now + PHONE_CLOCK_SKEW_MS + 1 }, { ...note, v: 1 }, { ...note, op: 'list' }, { v: 2, ts: now }, null]) {
      const { status, reply } = await call(payload);
      assert.equal(status, 200); assert.equal((reply as { ok: boolean }).ok, false);
    }
    assert.equal(seen.length, 1);
    for (const [i, op] of ['prompts', 'tags'].entries()) {
      const names = { v: 2, ts: now + i + 1, op };
      assert.equal((await call(names, randomBytes(32))).status, 404);
      for (const extra of [{ tasks: [] }, { live: {} }, { query: 'review' }]) {
        assert.equal(((await call({ ...names, ...extra })).reply as { ok: boolean }).ok, false);
      }
      assert.equal(seen.length, i + 1);
      await call(names);
      assert.deepEqual(seen.at(-1), { op });
      assert.equal(((await call(names)).reply as { ok: boolean }).ok, false);
    }
    assert.deepEqual(taken, [now, now + 1, now + 2]);
    assert.deepEqual((await call({ v: 2, ts: now + PHONE_CLOCK_SKEW_MS, op: 'transfer' })).reply, { ok: true, tasks: 0 });
  } finally { await link.close(); }
  await assert.rejects(post(seal(key, { v: 2, ts: now, op: 'transfer' })));
});

test('phone link answers a bounded number of requests at once', async () => {
  const key = randomBytes(32), waiting: (() => void)[] = []; let sent = 0;
  const link = await startPhoneLink({ port: 0, key: () => key, handle: () => new Promise(resolve => { waiting.push(() => resolve({ ok: true })); }) });
  // Every wait has a deadline, so a wrong limit fails here and the listener still closes.
  const until = async (ready: () => boolean) => { for (let i = 0; !ready(); i++) { assert.ok(i < 500, 'Timed out'); await new Promise(resolve => setTimeout(resolve, 10)); } };
  const call = async () => {
    const frame = seal(key, { v: 2, ts: Date.now() + sent++, op: 'transfer' }), response = await fetch(`http://127.0.0.1:${link.port}/v1`, { method: 'POST', body: frame as BodyInit, signal: AbortSignal.timeout(5000) });
    return unseal(key, Buffer.from(await response.arrayBuffer()), frame.subarray(0, 12))?.payload as { ok: boolean };
  };
  try {
    // Abandoned requests still count: their work stays queued behind the desktop's.
    // One after another: requests are taken in the order of their timestamps.
    const held: ReturnType<typeof call>[] = [];
    for (let i = 0; i < MAX_PHONE_PENDING; i++) { held.push(call()); await until(() => waiting.length > i); }
    assert.equal((await call()).ok, false);
    for (const release of waiting.splice(0)) release();
    assert.ok((await Promise.all(held)).every(reply => reply.ok));
    const next = call(); await until(() => waiting.length > 0);
    waiting[0](); assert.equal((await next).ok, true);
  } finally { for (const release of waiting) release(); await link.close(); }
});

test('phone link reports when no sealed request arrives for the idle time', async () => {
  const key = randomBytes(32); let idle = 0;
  const link = await startPhoneLink({ port: 0, key: () => key, handle: async () => ({ ok: true }), idleMs: 1000, onIdle: () => { idle++; } });
  const send = (with_: Buffer) => fetch(`http://127.0.0.1:${link.port}/v1`, { method: 'POST', body: seal(with_, { v: 2, ts: Date.now(), op: 'transfer' }) as BodyInit });
  const pause = () => new Promise(resolve => setTimeout(resolve, 600));
  try {
    // A sealed request starts the time again; one without the key does not.
    await pause(); await send(key); await pause(); await send(randomBytes(32));
    assert.equal(idle, 0);
    await pause(); assert.equal(idle, 1);
  } finally { await link.close(); }
  // The limit holds by the clock, as when a suspended computer wakes; a request with a stale timestamp does not extend it.
  let clock = Date.now(), late = 0;
  const timed = await startPhoneLink({ port: 0, key: () => key, handle: async () => ({ ok: true }), now: () => clock, idleMs: 60_000, onIdle: () => { late++; } });
  const at = (ts: number) => fetch(`http://127.0.0.1:${timed.port}/v1`, { method: 'POST', body: seal(key, { v: 2, ts, op: 'transfer' }) as BodyInit }).then(response => response.status);
  try {
    clock += 30_000; assert.equal(await at(clock), 200);
    clock += 50_000; assert.equal(await at(clock - PHONE_CLOCK_SKEW_MS - 1), 200);
    clock += 15_000; assert.deepEqual([await at(clock), late], [404, 1]);
  } finally { await timed.close(); }
});

test('phone link settings and pairing code', () => {
  const key = newPhoneKey(), config = { port: 50000, key };
  assert.ok(validPhoneConfig(config) && validPhoneConfig({ ...config, latest: 1765000000000 }));
  for (const bad of [null, { ...config, port: 80 }, { ...config, key: key.slice(1) }, { ...config, key: `${key}=` }, { ...config, enabled: true }, { ...config, extra: 1 }]) assert.ok(!validPhoneConfig(bad));
  const uri = new URL(pairingUri(config, ['192.168.1.20', '10.0.0.5'], 'desk'));
  assert.equal(uri.protocol, 'pinote:');
  assert.deepEqual(Object.fromEntries(uri.searchParams), { v: '2', h: '192.168.1.20,10.0.0.5', p: '50000', k: key, n: 'desk' });
  const net = (address: string, internal = false, family = 'IPv4') => ({ address, internal, family }) as never;
  assert.deepEqual(lanAddresses({ lo: [net('127.0.0.1', true)], eth: [net('fe80::1', false, 'IPv6'), net('192.168.1.20')], vpn: [net('100.64.0.2')], docker0: [net('172.17.0.1')], 'br-0123456789ab': [net('172.18.0.1')], 'br-lan': [net('172.20.3.4')], wan: [net('8.8.8.8')] }), ['192.168.1.20', '172.20.3.4']);
  assert.deepEqual(lanAddresses({ lo: [net('127.0.0.1', true)], docker0: [net('172.17.0.1')], wlan: [net('169.254.7.9')] }), ['169.254.7.9']);
});

test('phone link opens the fixed frames a phone client can be tested against', () => {
  const vectors = JSON.parse(readFileSync(new URL('phone-vectors.json', import.meta.url), 'utf8'));
  const key = Buffer.from(vectors.key, 'base64url'), nonce = Buffer.from(vectors.request.nonce, 'base64');
  const request = Buffer.from(vectors.request.frame, 'base64'), reply = Buffer.from(vectors.reply.frame, 'base64');
  assert.deepEqual(unseal(key, request), { payload: JSON.parse(vectors.request.payload), nonce });
  assert.deepEqual(unseal(key, reply, nonce), { payload: JSON.parse(vectors.reply.payload), nonce: Buffer.from(vectors.reply.nonce, 'base64') });
  assert.equal(unseal(key, reply), undefined);
  assert.equal(unseal(key, reply, Buffer.from(vectors.reply.nonce, 'base64')), undefined);
  assert.equal(unseal(key, request, nonce), undefined);
});
