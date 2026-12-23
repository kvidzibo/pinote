import { createHash } from 'node:crypto';
import { decodeImage, imageInfo } from '../../backend/src/images.ts';
import { LiveStore, MAX_REPLY_IMAGE_BYTES, replyImageHashes, uuid, type ReplyImage } from '../../pi/extension/live-store.ts';
import type { PhoneReply } from './phone-link.ts';
import type { Operations, Snapshot } from './protocol.ts';

const invalid = 'Invalid live task request.';
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (s: unknown, limit: number): s is string => typeof s === 'string' && s.length <= limit && !!s.trim() &&
  !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(s);
type Call = (op: 'snapshot' | 'phone_transfer' | 'kitty' | 'completions', params: unknown) => Promise<{
  result?: unknown; error?: { message: string };
}>;
const failure = (error: string): PhoneReply => ({ ok: false, error });

/** One explicit desktop grant. Neither a transfer, a renderer action, nor task content
 * may pick a command, pass shell arguments, supply a directory or attach to a session. */
export class LiveTasks {
  private store: LiveStore;
  private peer: string;
  private active = true;
  private starting = new Set<string>();
  private call: Call;

  constructor(store: LiveStore, key: string, call: Call) {
    this.store = store;
    this.peer = createHash('sha256').update(key).digest('hex');
    this.call = call;
  }

  close() {
    this.active = false;
    try { this.store.revoke(this.peer); } finally { this.store.close(); }
  }

  async handle(request: unknown): Promise<PhoneReply> {
    if (!this.active || !record(request)) return failure(invalid);
    const { run, after, start, reply, images, stop } = request;
    if (!uuid(run) || typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0 ||
        Object.keys(request).some(k => !['run','after','start','reply','images','stop'].includes(k))) return failure(invalid);

    if (stop !== undefined) {
      if (!uuid(stop) || start !== undefined || reply !== undefined || images !== undefined) return failure(invalid);
      if (!this.store.requestStop(this.peer, run, stop)) return failure('This turn is no longer available to stop.');
    } else if (start !== undefined) {
      if (after !== 0 || reply !== undefined || !record(start) || Object.keys(start).length !== 3 ||
          typeof start.id !== 'number' || !Number.isSafeInteger(start.id) || start.id < 1 ||
          !text(start.tag, 128) || !text(start.text, 65536) || images !== undefined && !record(images)) return failure(invalid);
      if (this.starting.has(run)) return failure('Launch already in progress. Check the task before retrying.');
      this.starting.add(run);
      try {
        const result = await this.launch(run, start.id, start.tag, start.text, images);
        if (result) return result;
      } finally { this.starting.delete(run); }
    } else if (reply !== undefined) {
      if (!record(reply) || Object.keys(reply).length !== 2 || !uuid(reply.id) || !text(reply.text, 16384) ||
          images !== undefined && !record(images)) return failure(invalid);
      const verified = new Map<string, ReplyImage>();
      if (images !== undefined) {
        const refs = replyImageHashes(reply.text);
        let size = 0;
        for (const [hash, data] of Object.entries(images)) {
          if (!refs.has(hash)) return failure('Unreferenced phone image.');
          if (data === null) continue;
          try {
            const bytes = decodeImage(data);
            const { mime } = imageInfo(bytes);
            if (createHash('sha256').update(bytes).digest('hex') !== hash) return failure('Damaged phone image.');
            size += bytes.byteLength;
            if (size > MAX_REPLY_IMAGE_BYTES) return failure('Reply images must total at most 6 MiB.');
            verified.set(hash, { mime, bytes });
          } catch (error) { return failure(error instanceof Error ? error.message : 'Invalid phone image.'); }
        }
      }
      const result = this.store.enqueue(this.peer, run, reply.id, reply.text, verified);
      if (typeof result === 'string') return failure(result);
      if (result) return { ok: true, missing: result.missing };
    } else if (images !== undefined) return failure(invalid);
    if (!this.active) return failure('Live tasks were switched off.');
    const live = this.store.page(this.peer, run, after);
    if (!live) return failure('Unknown live task for this pairing.');
    if (live.status !== 'closed' || live.more) return { ok: true, live };

    // Leaving Pi also closes a session. Only the imported task's state proves completion.
    const { task } = this.store.find(this.peer, run)!;
    const { result } = await this.call('completions', { ids: [task] });
    if (!this.active) return failure('Live tasks were switched off.');
    // Android stops polling on the final page. Let it retry a failed lookup.
    if (!Array.isArray(result)) return failure('Could not check task completion.');
    return { ok: true, live: { ...live, taskDone: result.includes(task) } };
  }

  private async launch(run: string, id: number, tag: string, prompt: string, images: unknown) {
    // The task store strips trailing blank lines and surrounding whitespace.
    prompt = prompt.replace(/^[\s\u0085]+|[\s\u0085]+$/gu, '');
    const signature = createHash('sha256').update(JSON.stringify([id, tag, prompt])).digest('hex');
    const previous = this.store.find(this.peer, run);
    if (previous) return previous.signature === signature ? undefined : failure('This task already started with different content.');
    const before = (await this.call('snapshot', { view: 'active' })).result as Snapshot | undefined;
    const folder = before?.tags.find(t => t.name === tag && t.available !== false)?.folder;
    if (!folder) return failure('Choose an existing PC tag with an available project folder.');
    if (!this.active) return failure('Live tasks were switched off.');
    const transfer = await this.call('phone_transfer', {
      batch: run, tasks: [{ id, tag, text: prompt, state: 'in_progress' }], ...(images === undefined ? {} : { images }),
    });
    const done = transfer.result as Operations['phone_transfer']['result'] | undefined;
    if (done?.missing) return { ok: true as const, missing: done.missing };
    const task = done?.report?.added[0]?.id;
    if (!task) return failure(transfer.error?.message ?? 'Import already recorded. Check the task on the computer; not launching again.');

    const snapshot = (await this.call('snapshot', { view: 'active' })).result as Snapshot | undefined;
    const note = snapshot?.notes.find(t => t.id === task);
    if (!this.active || !note || note.text !== prompt || note.tag !== tag || note.state !== 'in_progress' ||
        !snapshot?.tags.some(t => t.name === tag && t.folder === folder && t.available !== false))
      return failure('Task or project changed after import. Check the computer; no launch requested.');
    const revision = note.updated_at;
    const token = this.store.reserve(this.peer, run, signature, task, revision, prompt);
    const launch = await this.call('kitty', { id: task, revision, directory: folder, command: ['pi'], handoff: true, live: token });
    if (this.active && !launch.result) this.store.end(token, 'Kitty launch not confirmed. Check the computer before starting another task.');
    return undefined;
  }
}
