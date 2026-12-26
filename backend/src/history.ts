import type { DatabaseSync } from 'node:sqlite';
import { checkCancelled } from './runtime.ts';

export type CompletionKind = 'normal' | 'accepted' | 'forced';

type Event = {
  id?: bigint; note_id: bigint; action: string; previous_state: string | null; state: string; occurred_at: string;
  text: string; previous_text?: string | null; tag: string | null; previous_tag?: string | null;
  remind_at?: string | null; previous_remind_at?: string | null; agent_notes: string; previous_agent_notes: string;
  completion_kind?: CompletionKind | null;
};

// Only events own versions. A new value reuses the preceding reference when
// unchanged; no text index, hashing or search through older versions needed.
export function eventWriter(db: DatabaseSync, withCompletionKind = true) {
  const prepare = (sql: string) => {
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    return statement;
  };
  const latest = prepare(`SELECT e.text_id, e.fields_id, t.value AS text, f.value AS agent_notes
    FROM events e JOIN text_versions t ON t.id=e.text_id JOIN field_versions f ON f.id=e.fields_id
    WHERE e.note_id=? ORDER BY e.id DESC LIMIT 1`);
  const text = prepare('INSERT INTO text_versions(value) VALUES (?)');
  const fields = prepare('INSERT INTO field_versions(value) VALUES (?)');
  const insert = prepare(`INSERT INTO events(id,note_id,action,previous_state,state,occurred_at,
    text_id,previous_text_id,tag,previous_tag,remind_at,previous_remind_at,fields_id,previous_fields_id,editor${withCompletionKind ? ',completion_kind' : ''})
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?${withCompletionKind ? ',?' : ''})`);
  return (event: Event, editor = false) => {
    const last = latest.get(event.note_id);
    const beforeText = event.previous_text == null ? null : event.previous_text === last?.text
      ? last.text_id : text.run(event.previous_text).lastInsertRowid;
    const beforeFields = event.previous_agent_notes === last?.agent_notes
      ? last.fields_id : fields.run(event.previous_agent_notes).lastInsertRowid;
    const textId = event.text === last?.text ? last.text_id : event.text === event.previous_text
      ? beforeText : text.run(event.text).lastInsertRowid;
    const fieldsId = event.agent_notes === event.previous_agent_notes ? beforeFields : fields.run(event.agent_notes).lastInsertRowid;
    insert.run(event.id ?? null, event.note_id, event.action, event.previous_state, event.state, event.occurred_at,
      textId, beforeText, event.tag, event.previous_tag ?? null, event.remind_at ?? null, event.previous_remind_at ?? null,
      fieldsId, beforeFields, Number(editor), ...(withCompletionKind ? [event.completion_kind ?? null] : []));
  };
}

export function createEventHistoryView(db: DatabaseSync, withCompletionKind: boolean) {
  db.exec(`
    CREATE VIEW event_history AS
      SELECT e.id,e.note_id,e.action,e.previous_state,e.state,e.occurred_at,t.value AS text,p.value AS previous_text,
        e.tag,e.previous_tag,e.remind_at,e.previous_remind_at,f.value AS agent_notes,b.value AS previous_agent_notes${withCompletionKind ? ',e.completion_kind' : ''}
      FROM events e JOIN text_versions t ON t.id=e.text_id LEFT JOIN text_versions p ON p.id=e.previous_text_id
      JOIN field_versions f ON f.id=e.fields_id JOIN field_versions b ON b.id=e.previous_fields_id;
  `);
}

// Called inside the schema upgrade transaction. Preserve sparse IDs and the
// AUTOINCREMENT high-water mark, including for an emptied event log.
export function migrateHistory(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE events RENAME TO legacy_events;
    CREATE TABLE text_versions(id INTEGER PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE field_versions(id INTEGER PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE events(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      note_id INTEGER NOT NULL REFERENCES notes(id),
      action TEXT NOT NULL CHECK(action IN ('add','start','reset','done','rm','restore','import','edit','tag','schedule','remind','agent')),
      previous_state TEXT, state TEXT NOT NULL, occurred_at TEXT NOT NULL,
      text_id INTEGER NOT NULL REFERENCES text_versions(id), previous_text_id INTEGER REFERENCES text_versions(id),
      tag TEXT, previous_tag TEXT, remind_at TEXT, previous_remind_at TEXT,
      fields_id INTEGER NOT NULL REFERENCES field_versions(id), previous_fields_id INTEGER NOT NULL REFERENCES field_versions(id),
      editor INTEGER NOT NULL
    );
    CREATE INDEX task_history ON events(note_id);
    CREATE TABLE pending_edits(note_id INTEGER PRIMARY KEY REFERENCES notes(id), saved_at INTEGER NOT NULL,
      text TEXT NOT NULL, agent_notes TEXT NOT NULL);
  `);
  createEventHistoryView(db, false);
  const append = eventWriter(db, false);
  const old = db.prepare('SELECT * FROM legacy_events ORDER BY id');
  old.setReadBigInts(true);
  for (const row of old.iterate()) {
    checkCancelled();
    append(row as Event);
  }
  db.exec(`
    DELETE FROM sqlite_sequence WHERE name='events' AND EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='legacy_events');
    UPDATE sqlite_sequence SET name='events' WHERE name='legacy_events';
    DROP TABLE legacy_events;
    PRAGMA user_version=9;
  `);
}
