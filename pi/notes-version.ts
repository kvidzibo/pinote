import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { LAST_START } from './extension/local-store.ts';

// Shared with the backend. Resolve symlinks before '..', including on first use
// when the final directories or notes.db itself may not exist yet.
export function resolveAbsolutePath(absolute: string, decodeIdentity: (bytes: Uint8Array, source: string) => string): string {
  let resolved = parse(absolute).root;
  let parts = absolute.slice(resolved.length).split('/'); let links = 0;
  while (parts.length) {
    const part = parts.shift()!;
    if (!part || part === '.') continue;
    if (part === '..') { resolved = dirname(resolved); continue; }
    const candidate = join(resolved, part);
    try {
      if (lstatSync(candidate).isSymbolicLink()) {
        if (++links > 40) throw new Error('Too many symbolic links');
        const target = decodeIdentity(readlinkSync(candidate, { encoding: 'buffer' }), 'Symbolic link target');
        if (isAbsolute(target)) resolved = parse(target).root;
        parts = [...target.split('/'), ...parts];
      } else resolved = candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error;
      resolved = candidate;
    }
  }
  return resolved;
}

export function profileDatabase() {
  const dataHome = process.env.XDG_DATA_HOME;
  const home = dataHome && isAbsolute(dataHome) ? dataHome : `${homedir()}/.local/share`;
  // As in backend xdgPath, let the filesystem resolve through the last '..'
  // before join normalizes the rest of the path for existing Kitty records.
  const parts = home.split('/'), parent = parts.lastIndexOf('..');
  if (parent < 0) return join(home, 'pinote/notes.db');
  const prefix = realpathSync.native(parts.slice(0, parent + 1).join('/') + '/', { encoding: 'buffer' });
  return join(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(prefix), parts.slice(parent + 1).join('/'), 'pinote/notes.db');
}

/** In-process change detector for notes.db, so idle polling starts no CLI process.
 * read() changes after any other connection commits or the file is replaced;
 * undefined means it cannot tell and the caller must read through the CLI.
 * close() while idle: an open connection can block journal-mode changes. */
export function notesVersion(path?: string) {
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const currentDatabase = () => resolveAbsolutePath(profileDatabase(), bytes => utf8.decode(bytes));
  const database = path ?? currentDatabase();
  let db: DatabaseSync | undefined, inode: number | undefined, opened = 0;
  // Schema 17 only added task chains.
  const supported = () => !!db && [16, 17].includes(Number(db.prepare('PRAGMA user_version').get()!.user_version));
  const close = () => { try { db?.close(); } catch { /* Already closed. */ } db = undefined; };
  return {
    database,
    assertProfile() {
      if (currentDatabase() !== database) throw new Error('Watcher database changed; restart Pinote.');
    },
    read(): string | undefined {
      try {
        const current = statSync(database).ino;
        if (current !== inode) close();
        if (!db) { db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(database, { readOnly: true }); opened++; }
        inode = current;
        // data_version is only comparable on one connection.
        return `${opened}:${db.prepare('PRAGMA data_version').get()!.data_version}`;
      } catch { close(); return undefined; }
    },
    /** Whether the next CLI read would activate a scheduled task; undefined means it cannot tell. */
    reminderDue(): boolean | undefined {
      if (!db || !supported()) return;
      return !!db.prepare(`SELECT 1 FROM notes WHERE state='scheduled' AND remind_at<=? LIMIT 1`).get(new Date().toISOString().replace('Z', '000+00:00'));
    },
    /** The last event and each open task's committed fields; undefined means the caller must read history.
     * Editor drafts are left out: undoing one emits no event. */
    openFields() {
      if (!db || !supported()) return;
      // Read first, so that a change committed in between is delivered again rather than missed.
      const cursor = Number(db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM events').get()!.id);
      const tasks = db.prepare(`SELECT e.id,e.note_id,f.value FROM notes n
        JOIN events e ON e.id=(SELECT MAX(id) FROM events WHERE note_id=n.id)
        JOIN field_versions f ON f.id=e.fields_id WHERE n.state IN ('active','in_progress') ORDER BY e.id`).all()
        .map(row => ({ eventId: Number(row.id), taskId: Number(row.note_id), fields: JSON.parse(String(row.value)) as Record<string, string | string[]> }));
      return { cursor, tasks };
    },
    /** Started tasks, and whether one is being edited. None that a CLI before 0.136.0 has assigned. */
    ownTasks() {
      if (!db || !supported()) return [];
      return db.prepare(`SELECT id,created_at,updated_at,tag,text,agent_notes,${LAST_START} AS started,EXISTS (SELECT 1 FROM pending_edits WHERE note_id=notes.id) AS editing
        FROM notes WHERE state='in_progress' AND agent_status IS NULL`).all().map(row => ({ editing: !!row.editing, started: String(row.started), tag: row.tag as string | null,
        id: Number(row.id), created_at: String(row.created_at), updated_at: String(row.updated_at), text: String(row.text), agent_notes: JSON.parse(String(row.agent_notes)) as Record<string, string | string[]> }));
    },
    /** Started tasks whose agent can act on a watcher alert: none that a CLI before 0.136.0 has assigned. */
    startedTasks() {
      if (!db || !supported()) return [];
      return db.prepare(`SELECT id,state,updated_at,agent_notes,
        (SELECT default_folder FROM tags WHERE name=notes.tag) AS folder
        FROM notes WHERE state='in_progress' AND agent_status IS NULL`).all().map(row => ({ id: Number(row.id), state: String(row.state), updated_at: String(row.updated_at),
        agent_notes: JSON.parse(String(row.agent_notes)) as Record<string, string | string[]>,
        ...(row.folder ? { folder: String(row.folder) } : {}) }));
    },
    close,
  };
}
/** Unchanged databases are still re-read this often, in case a change was not observable. */
export const RECHECK_MS = 60_000;
