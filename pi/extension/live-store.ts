// Shared by the Electron main process and the Pi extension. This is not a task field:
// a transcript must never be interpolated into another agent's context, export or transfer.
import { closeSync, lstatSync, openSync, readlinkSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

type Kind = 'you' | 'pi' | 'tool' | 'error' | 'notice';
type Status = 'starting' | 'working' | 'idle' | 'closed' | 'failed';
type Run = { token: string; task: number; signature: string; status: Status; beat: number; draft: string };
export type ReplyImage = { mime: string; bytes: Uint8Array };
export const MAX_REPLY_IMAGE_BYTES = 6 * 1024 * 1024;
export const replyImageHashes = (body: string) => new Set(Array.from(
  body.matchAll(/!\[[^\]\n]*\]\(pinote:sha256-([0-9a-f]{64})\)/g), match => match[1]));
export const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const active = "status IN ('working','idle')";
const START_MS = 120_000, OFFLINE_MS = 20_000;
const closed = 'Pi is no longer connected. Check the Kitty tab.';

// Electron's handshake names the canonical database. Pi starts from the profile
// path, which may end in a file symlink. Follow those links even on first use
// when the file doesn't exist yet; let the OS resolve directories before '..'.
function databaseDirectory(database: string) {
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let links = 0;
  while (lstatSync(database, { throwIfNoEntry: false })?.isSymbolicLink()) {
    if (++links > 40) throw new Error('Too many symbolic links');
    const target = utf8.decode(readlinkSync(database, { encoding: 'buffer' }));
    database = isAbsolute(target) ? target : `${dirname(database)}/${target}`;
  }
  return utf8.decode(realpathSync.native(dirname(database), { encoding: 'buffer' }));
}

export class LiveStore {
  private db: DatabaseSync;
  private constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`PRAGMA busy_timeout=2000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS runs (
        token TEXT PRIMARY KEY, peer TEXT NOT NULL, run TEXT NOT NULL, signature TEXT NOT NULL,
        task INTEGER NOT NULL, revision TEXT NOT NULL, prompt TEXT NOT NULL, session TEXT,
        status TEXT NOT NULL, beat INTEGER NOT NULL, draft TEXT NOT NULL DEFAULT '', UNIQUE(peer,run));
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY, token TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
        detail TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS timeline ON events(token,seq);
      CREATE TABLE IF NOT EXISTS tool_times (seq INTEGER PRIMARY KEY, durationMs INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS turns (
        token TEXT PRIMARY KEY, turn TEXT NOT NULL, activity TEXT NOT NULL DEFAULT '', stopping INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS inbox (
        token TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, taken INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(token,id));
      CREATE TABLE IF NOT EXISTS image_sessions (token TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS reply_images (
        token TEXT NOT NULL, hash TEXT NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY(token,hash));`);
  }

  static async open(database: string) {
    const path = join(databaseDirectory(database), 'electron', 'live.db');
    try { closeSync(openSync(path, 'wx', 0o600)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error('Unsafe live database');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path);
    try { return new LiveStore(db); } catch (e) { db.close(); throw e; }
  }
  close() { this.db.close(); }

  private write<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  find(peer: string, run: string) {
    return this.db.prepare('SELECT token,task,signature,status,beat,draft FROM runs WHERE peer=? AND run=?').get(peer, run) as Run | undefined;
  }

  // Commit the receipt BEFORE starting Kitty. An uncertain launch is never automatically replayed.
  reserve(peer: string, run: string, signature: string, task: number, revision: string, prompt: string) {
    const token = randomUUID();
    this.db.prepare("INSERT INTO runs(token,peer,run,signature,task,revision,prompt,status,beat) VALUES(?,?,?,?,?,?,?,'starting',?)")
      .run(token, peer, run, signature, task, revision, prompt, Date.now());
    return token;
  }

  claim(token: string, task: number, revision: string, session: string) {
    return this.write(() => {
      const row = this.db.prepare(`UPDATE runs SET session=?, status='working', beat=? WHERE token=? AND task=?
        AND revision=? AND status='starting' AND beat>=? RETURNING prompt`)
        .get(session, Date.now(), token, task, revision, Date.now() - START_MS);
      // Older extensions can claim the run, but would silently consume only the text of an image reply.
      if (row) this.db.prepare('INSERT INTO image_sessions VALUES(?)').run(token);
      return row?.prompt as string | undefined;
    });
  }

  beat(token: string, status: 'working' | 'idle', draft: string) {
    return !!this.db.prepare(`UPDATE runs SET beat=?,status=?,draft=? WHERE token=? AND ${active}`)
      .run(Date.now(), status, draft.slice(-16384), token).changes;
  }

  // A stop must never reach the next prompt, even if it was already queued when the phone tapped.
  startTurn(token: string) {
    this.db.prepare('INSERT OR REPLACE INTO turns(token,turn) VALUES(?,?)').run(token, randomUUID());
  }

  activity(token: string, name: string) {
    this.db.prepare('UPDATE turns SET activity=? WHERE token=?').run(name, token);
  }

  finishTurn(token: string) {
    this.db.prepare('DELETE FROM turns WHERE token=?').run(token);
  }

  requestStop(peer: string, run: string, turn: string) {
    return !!this.db.prepare(`UPDATE turns SET stopping=1 WHERE turn=? AND stopping=0 AND token=(
      SELECT token FROM runs WHERE peer=? AND run=? AND status='working' AND beat>=?)`)
      .run(turn, peer, run, Date.now() - OFFLINE_MS).changes;
  }

  takeStop(token: string) {
    return !!this.db.prepare(`UPDATE turns SET stopping=2 WHERE token=? AND stopping=1
      AND EXISTS(SELECT 1 FROM runs WHERE token=? AND status='working')`).run(token, token).changes;
  }

  append(token: string, kind: Kind, text: string, detail = '', durationMs?: number) {
    // Bound both an individual Android text layout and the largest response frame.
    const insert = this.db.prepare(`INSERT INTO events(token,kind,text,detail,at)
      SELECT token,?,?,?,? FROM runs WHERE token=? AND ${active}`);
    for (let i = 0; i < text.length;) {
      let end = Math.min(text.length, i + 8192);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      const add = () => insert.run(kind, text.slice(i, end), detail.slice(0, 4096), Date.now(), token);
      // A phone can advance its cursor as soon as the event is visible.
      if (durationMs === undefined || i > 0) add();
      else this.write(() => {
        const result = add();
        if (result.changes) this.db.prepare('INSERT INTO tool_times VALUES(?,?)').run(result.lastInsertRowid, Math.round(durationMs));
      });
      i = end;
    }
  }

  end(token: string, error?: string) {
    this.write(() => {
      const changed = this.db.prepare(`UPDATE runs SET status=?,draft='',prompt='' WHERE token=? AND status ${error ? "= 'starting'" : "IN ('working','idle','starting')"}`)
        .run(error ? 'failed' : 'closed', token).changes;
      if (!changed) return;
      this.finishTurn(token);
      this.db.prepare('DELETE FROM reply_images WHERE token=?').run(token);
      this.db.prepare('DELETE FROM image_sessions WHERE token=?').run(token);
      const pending = this.db.prepare('UPDATE inbox SET taken=-1 WHERE token=? AND taken=0').run(token).changes;
      if (error || pending) this.db.prepare("INSERT INTO events(token,kind,text,detail,at) VALUES(?,'error',?,'',?)")
        .run(token, error ?? 'Session ended before all queued replies were delivered.', Date.now());
    });
  }

  revoke(peer: string) {
    for (const row of this.db.prepare("SELECT token FROM runs WHERE peer=? AND status NOT IN ('failed','closed')").all(peer)) this.end(String(row.token));
  }

  enqueue(peer: string, run: string, id: string, body: string, images?: ReadonlyMap<string, ReplyImage>) {
    return this.write(() => {
      const target = this.find(peer, run);
      if (!target) return closed;
      const { token, status, beat } = target;
      const existing = this.db.prepare('SELECT body,taken FROM inbox WHERE token=? AND id=?').get(token, id);
      if (existing) return existing.body !== body ? 'Reply ID already used.' : existing.taken === -1 ? closed : undefined;
      if (!(status === 'working' || status === 'idle') || beat < Date.now() - OFFLINE_MS) return closed;
      const refs = replyImageHashes(body);
      if (refs.size) {
        if (!this.db.prepare('SELECT 1 FROM image_sessions WHERE token=?').get(token))
          return 'Update the Pinote Pi extension on the computer to receive reply images.';
        const cached = this.db.prepare('SELECT length(bytes) AS size FROM reply_images WHERE token=? AND hash=?');
        const missing: string[] = [];
        let size = 0;
        for (const hash of refs) {
          const bytes = images?.get(hash)?.bytes.byteLength ?? cached.get(token, hash)?.size;
          if (bytes === undefined) missing.push(hash); else size += Number(bytes);
        }
        if (size > MAX_REPLY_IMAGE_BYTES) return 'Reply images must total at most 6 MiB.';
        if (missing.length) return { missing };
        const insert = this.db.prepare('INSERT OR IGNORE INTO reply_images VALUES(?,?,?,?)');
        for (const [hash, { mime, bytes }] of images ?? []) insert.run(token, hash, mime, bytes);
      }
      this.db.prepare('INSERT INTO inbox(token,id,body) VALUES(?,?,?)').run(token, id, body);
      return undefined;
    });
  }

  // Hand off at most once. A crash after the claim must not repeat an instruction.
  take(token: string) {
    return this.write(() => {
      const row = this.db.prepare(`UPDATE inbox SET taken=1 WHERE rowid=(
        SELECT rowid FROM inbox WHERE token=? AND taken=0 ORDER BY rowid LIMIT 1)
        AND EXISTS(SELECT 1 FROM runs WHERE token=? AND ${active}) RETURNING body`).get(token, token);
      if (!row) return;
      const body = String(row.body);
      const fetch = this.db.prepare('SELECT mime,bytes FROM reply_images WHERE token=? AND hash=?');
      const images = Array.from(replyImageHashes(body)).flatMap(hash => {
        const image = fetch.get(token, hash) as ReplyImage | undefined;
        return image ? [image] : [];
      });
      return { body, images };
    });
  }

  page(peer: string, run: string, after: number) {
    let row = this.find(peer, run);
    if (!row) return;
    const { token, beat } = row;
    if (row.status === 'starting' && beat < Date.now() - START_MS) {
      this.end(token, 'No live session connected. Check Kitty and update the Pinote Pi extension.');
      row = this.find(peer, run)!;
    }
    // Read status first: a final event committed before 'closed' must be in this or a later page.
    const status = (row.status === 'working' || row.status === 'idle') && beat < Date.now() - OFFLINE_MS ? 'offline' : row.status;
    // Never return a newer stop target than the messages on this page.
    const current = status === 'working' && this.db.prepare('SELECT turn,activity,stopping FROM turns WHERE token=?').get(token);
    const events = this.db.prepare(`SELECT seq,kind,text,detail,at,durationMs FROM events
      LEFT JOIN tool_times USING(seq) WHERE token=? AND seq>? ORDER BY seq LIMIT 33`).all(token, after);
    const queued = !!this.db.prepare('SELECT 1 FROM inbox WHERE token=? AND taken=0 LIMIT 1').get(token);
    return { run, status, events: events.slice(0, 32), more: events.length > 32, queued, draft: row.draft,
      ...(current && events.length <= 32 ? { turn: current.turn as string, activity: current.activity as string, stopping: !!current.stopping } : {}) };
  }
}
