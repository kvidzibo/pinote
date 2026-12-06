// Phone link: an opt-in listener for one paired phone on the local network. Every request and reply is one
// AES-256-GCM frame under the pairing key, so the port neither reveals nor accepts anything without it.
// The wire format is specified in docs/phone-link.md.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { NetworkInterfaceInfo } from 'node:os';

export const PHONE_PROTOCOL = 1;
/** Sealed request bytes: note text is at most 32768 characters of up to four UTF-8 bytes, six when JSON-escaped. */
export const MAX_PHONE_REQUEST = 256 * 1024;
/** How far a request's clock may differ, which also bounds how long a captured request can be replayed. */
export const PHONE_CLOCK_SKEW_MS = 5 * 60 * 1000;
/** Requests being answered at once, fewer than the connection limit; further ones are told to retry, so neither a phone nor a replayed request can queue unbounded backend work. */
export const MAX_PHONE_PENDING = 4;
/** Sent notes remembered by their phone-side ID, so a retried send adds nothing twice. */
export const MAX_PHONE_SEEN = 1000;
const REQUEST = Buffer.from(`pinote-phone/${PHONE_PROTOCOL} request`), RESPONSE = Buffer.from(`pinote-phone/${PHONE_PROTOCOL} response`);
const NONCE = 12, TAG = 16;

/** `seen` pairs a phone-side note ID with the task it became, or 0 when the add's outcome is unknown; oldest first. */
export type PhoneConfig = { port: number; key: string; seen: [string, number][] };
export type PhoneTask = { id: number; text: string; state: string; tag: string | null };
export type PhoneRequest = { op: 'list' } | { op: 'add'; id: string; text: string; tag: string | null };
/** `uncertain`: the note may have been added; sending the same ID again is refused the same way. */
export type PhoneReply = { ok: true; [key: string]: unknown } | { ok: false; error: string; uncertain?: true };
/** What Settings shows; `qr` is the pairing code as rows of `0` and `1` modules. */
export type PhoneStatus = { enabled: boolean; listening: boolean; port?: number; hosts: string[]; qr?: string[]; problem?: string };

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const noteId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
export const newPhoneKey = () => randomBytes(32).toString('base64url');
const validKey = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v) && Buffer.from(v, 'base64url').length === 32;
export function validPhoneConfig(value: unknown): value is PhoneConfig {
  return record(value) && Object.keys(value).every(k => ['port', 'key', 'seen'].includes(k)) &&
    Number.isInteger(value.port) && (value.port as number) >= 1024 && (value.port as number) <= 65535 && validKey(value.key) &&
    Array.isArray(value.seen) && value.seen.length <= MAX_PHONE_SEEN &&
    value.seen.every(entry => Array.isArray(entry) && entry.length === 2 && noteId(entry[0]) && Number.isSafeInteger(entry[1]) && entry[1] >= 0);
}

/** frame = nonce (12) | ciphertext | tag (16). A reply is bound to its request's nonce, so it answers no other request. */
export function seal(key: Buffer, payload: unknown, requestNonce?: Buffer): Buffer {
  const nonce = randomBytes(NONCE), cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(requestNonce ? Buffer.concat([RESPONSE, requestNonce]) : REQUEST);
  return Buffer.concat([nonce, cipher.update(JSON.stringify(payload), 'utf8'), cipher.final(), cipher.getAuthTag()]);
}
/** The payload and the frame's nonce, or nothing unless the frame was sealed with this key for this direction. */
export function unseal(key: Buffer, frame: Buffer, requestNonce?: Buffer): { payload: unknown; nonce: Buffer } | undefined {
  if (frame.length < NONCE + TAG) return undefined;
  try {
    const nonce = frame.subarray(0, NONCE), decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(requestNonce ? Buffer.concat([RESPONSE, requestNonce]) : REQUEST);
    decipher.setAuthTag(frame.subarray(frame.length - TAG));
    const text = Buffer.concat([decipher.update(frame.subarray(NONCE, frame.length - TAG)), decipher.final()]);
    return { payload: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(text)), nonce: Buffer.from(nonce) };
  } catch { return undefined; }
}

/** An authenticated payload as a request, or why it is not one. */
export function parsePhoneRequest(payload: unknown, now: number): PhoneRequest | string {
  if (!record(payload) || payload.v !== PHONE_PROTOCOL) return 'Unsupported phone link version; update Pinote on the phone or the computer.';
  if (typeof payload.ts !== 'number' || !Number.isFinite(payload.ts) || Math.abs(now - payload.ts) > PHONE_CLOCK_SKEW_MS) return 'The phone and computer clocks differ by more than five minutes.';
  if (payload.op === 'list') return { op: 'list' };
  if (payload.op === 'add' && noteId(payload.id) && typeof payload.text === 'string' && (payload.tag === null || typeof payload.tag === 'string'))
    return !payload.text.trim() ? 'Note text cannot be empty.' : { op: 'add', id: payload.id, text: payload.text, tag: payload.tag };
  return 'Invalid phone link request.';
}

/** IPv4 addresses a phone on the same network can reach, in interface order: the private ones, or failing those any other. Container and VM bridges are skipped, Docker's by its `br-<network id>` name. */
export function lanAddresses(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string[] {
  const all = Object.entries(interfaces).filter(([name]) => !/^(docker|veth|virbr|lxc|vmnet|vboxnet)|^br-[0-9a-f]{12}$/.test(name)).flatMap(([, list]) => list ?? [])
    .filter(info => info.family === 'IPv4' && !info.internal).map(info => info.address);
  const local = all.filter(address => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address));
  return (local.length ? local : all).slice(0, 4);
}
/** What the pairing QR code holds: where to connect and the key. */
export const pairingUri = (config: Pick<PhoneConfig, 'port' | 'key'>, hosts: string[], name: string) =>
  `pinote://pair?${new URLSearchParams({ v: String(PHONE_PROTOCOL), h: hosts.join(','), p: String(config.port), k: config.key, n: name.slice(0, 64) })}`;

/**
 * Calls `then` once when `ms` have passed since the last `again()`. Looked at every second and judged by the clock and
 * by the running time, whichever is over first: the running time stops while the computer is suspended, and the clock
 * can be set back.
 */
export function idleTimer(ms: number, then: () => void, now: () => number = () => Date.now()) {
  let wall = 0, run = 0, done = false;
  const again = () => { wall = now() + ms; run = performance.now() + ms; };
  const over = () => {
    if (!done && now() < wall && performance.now() < run) return false;
    clearInterval(watch); if (!done) { done = true; then(); }
    return true;
  };
  again(); const watch = setInterval(over, Math.min(1000, ms / 10)).unref();
  return { again, over, stop: () => clearInterval(watch) };
}
function body(request: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise(resolve => {
    const chunks: Buffer[] = []; let size = 0;
    request.on('data', (chunk: Buffer) => { size += chunk.length; if (size > MAX_PHONE_REQUEST) { resolve(undefined); request.destroy(); } else chunks.push(chunk); });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', () => resolve(undefined)); request.on('close', () => resolve(undefined));
  });
}
/**
 * Listens on every interface. Anything but a frame sealed with the current key gets an empty 404; a sealed request gets
 * a sealed reply. `port` 0 picks a free port. `onIdle` is called once when `idleMs` have passed without
 * a valid request; from then on nothing is answered.
 */
export function startPhoneLink(options: { port: number; key: () => Buffer; handle: (request: PhoneRequest) => Promise<PhoneReply>; now?: () => number; idleMs?: number; onIdle?: () => void }): Promise<{ port: number; close(): Promise<void> }> {
  const now = options.now ?? (() => Date.now());
  let pending = 0, idle: ReturnType<typeof idleTimer> | undefined;
  const server: Server = createServer((request, response) => {
    const refuse = () => { response.writeHead(404, { 'Content-Length': 0, Connection: 'close' }).end(); };
    void (async () => {
      if (request.method !== 'POST' || request.url !== '/v1') { request.resume(); refuse(); return; }
      const frame = await body(request), key = options.key(), opened = frame && unseal(key, frame);
      if (!opened || idle?.over()) { refuse(); return; }
      const parsed = parsePhoneRequest(opened.payload, now());
      if (typeof parsed !== 'string') idle?.again();
      let reply: PhoneReply;
      if (typeof parsed === 'string') reply = { ok: false, error: parsed };
      else if (pending >= MAX_PHONE_PENDING) reply = { ok: false, error: 'Pinote is busy; try again shortly.' };
      // Counted until answered, even if the phone has gone: the work stays queued.
      else { pending++; reply = await options.handle(parsed).catch((): PhoneReply => ({ ok: false, error: 'Pinote could not complete the request.' })).finally(() => { pending--; }); }
      const sealed = seal(key, reply, opened.nonce);
      // A phone that stops reading its reply is dropped, so it cannot hold a connection.
      request.socket.setTimeout(30000, () => request.socket.destroy());
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': sealed.length, 'Cache-Control': 'no-store', Connection: 'close' }).end(sealed);
    })().catch(() => { if (!response.headersSent) refuse(); else response.destroy(); });
  });
  server.maxConnections = 8; server.headersTimeout = 5000; server.requestTimeout = 15000; server.keepAliveTimeout = 1000; server.maxHeadersCount = 32;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '0.0.0.0', () => {
      server.off('error', reject); server.on('error', () => {});
      if (options.idleMs && options.onIdle) idle = idleTimer(options.idleMs, options.onIdle, now);
      const address = server.address();
      resolve({ port: typeof address === 'object' && address ? address.port : options.port,
        close: () => new Promise<void>(done => { idle?.stop(); server.close(() => done()); server.closeAllConnections(); }) });
    });
  });
}
