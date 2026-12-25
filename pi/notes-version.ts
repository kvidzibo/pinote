import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

/** In-process change detector for notes.db, so idle polling starts no CLI process.
 * read() changes after any other connection commits or the file is replaced;
 * undefined means it cannot tell and the caller must read through the CLI.
 * close() while idle: an open connection can block journal-mode changes. */
export function notesVersion() {
  const dataHome = process.env.XDG_DATA_HOME;
  // Not join(): like the CLI, a '..' after a symlink must be resolved by the filesystem.
  const database = `${dataHome && isAbsolute(dataHome) ? dataHome : `${homedir()}/.local/share`}/pinote/notes.db`;
  let db: DatabaseSync | undefined, inode: number | undefined, opened = 0;
  const close = () => { try { db?.close(); } catch { /* Already closed. */ } db = undefined; };
  return {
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
    // Read only the fields needed to check the gate, never the private report.
    // Wait for any editor draft to be checkpointed before freezing it for review.
    pendingReviews() {
      if (!db || db.prepare('PRAGMA user_version').get()!.user_version !== 16) return [];
      return db.prepare(`SELECT n.id,n.updated_at,n.agent_notes FROM pending_reviews p
        JOIN notes n ON n.id=p.note_id WHERE n.agent_status='working'
        AND NOT EXISTS (SELECT 1 FROM pending_edits WHERE note_id=n.id)`).all() as
        { id: number; updated_at: string; agent_notes: string }[];
    },
    close,
  };
}
/** Unchanged databases are still re-read this often, in case a change was not observable. */
export const RECHECK_MS = 60_000;
